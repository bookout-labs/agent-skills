#!/usr/bin/env node
// All-model spend ledger (K7): prices Claude and Codex session files from one shared rate table.
// A model missing from the table, or priced null, is reported as "unpriced" with raw tokens, never $0.
import { createReadStream, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

type Bucket = 'input' | 'cache_read' | 'cache_creation' | 'cache_creation_1h' | 'output';
export type Tokens = Record<Bucket, number>;
interface Tier { input: number; cache_read: number; cache_creation: number; cache_creation_1h?: number; output: number }
export interface Rate extends Tier { above_prompt_tokens?: number; long?: Tier }
export type Rates = Record<string, Rate | null>;
interface Row { source: string; model: string; tokens: Tokens; work: string }
interface Window { start: number; end: number }
type Json = any;

const DAY = 86_400_000;
const BUCKETS: Bucket[] = ['input', 'cache_read', 'cache_creation', 'cache_creation_1h', 'output'];
export const DEFAULT_RATES = join(homedir(), '.claude', 'orchestrate', 'bin', 'model-rates.json');
const home = (value: string): string => resolve(value.startsWith('~/') ? join(homedir(), value.slice(2)) : value);
const zero = (): Tokens => Object.fromEntries(BUCKETS.map(key => [key, 0])) as Tokens;
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

export function baseModel(model: unknown): string {
  return (String(model ?? '').toLowerCase().trim()
    .replace(/\[[^\]]*\]$/, '').split('/').pop() ?? '')
    .replace(/-\d{8}$/, '').replace(/-(?:low|medium|high|xhigh|max|fast)$/, '');
}

export function loadRates(path: string = DEFAULT_RATES): Rates {
  const table = JSON.parse(readFileSync(home(path), 'utf8'));
  if (!table || typeof table.models !== 'object') throw Error('rate table needs a "models" object');
  return table.models;
}

// USD for one usage row, or null when the model has no confirmed price.
export function priceRow(rates: Rates, model: string, tokens: Tokens): number | null {
  const rate = rates[model];
  if (!rate) return null;
  const prompt = tokens.input + tokens.cache_read + tokens.cache_creation + tokens.cache_creation_1h;
  const tier: Tier = rate.long && prompt > (rate.above_prompt_tokens ?? Infinity) ? rate.long : rate;
  if (![tier.input, tier.cache_read, tier.cache_creation, tier.output].every(Number.isFinite)) return null;
  return (tokens.input * tier.input + tokens.cache_read * tier.cache_read
    + tokens.cache_creation * tier.cache_creation
    + tokens.cache_creation_1h * (tier.cache_creation_1h ?? tier.cache_creation)
    + tokens.output * tier.output) / 1_000_000;
}

function* jsonlFiles(dir: string, since: number): Generator<string> {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* jsonlFiles(path, since);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try { if (statSync(path).mtimeMs >= since) yield path; } catch { /* vanished mid-walk */ }
    }
  }
}

async function* records(path: string, markers: string[]): AsyncGenerator<Json> {
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!markers.some(marker => line.includes(marker))) continue;
    try { yield JSON.parse(line); } catch { /* partial trailing line */ }
  }
}

export function workOf(branch: string | undefined, cwd: string | undefined): string {
  const issue = (branch ?? '').match(/(?:^|\/)(\d+)-[a-z0-9]/i)?.[1]
    ?? [...(cwd ?? '').matchAll(/\/(\d+)-[a-z0-9][^/]*/gi)].at(-1)?.[1];
  if (issue) return `#${issue}`;
  if (branch && branch !== 'HEAD') return branch;
  return cwd ? basename(cwd) : 'unknown';
}

// Claude Code writes one line per content block, each repeating the reply's usage: key on message.id
// across every file (resumed sessions copy earlier replies) and keep the largest value per bucket.
async function readClaude(dir: string, window: Window, rows: Map<string, Row>): Promise<void> {
  for (const path of jsonlFiles(dir, window.start)) {
    for await (const r of records(path, ['"usage"'])) {
      const message = r?.message;
      const usage = message?.usage;
      if (r.type !== 'assistant' || !usage || !message.model || message.model === '<synthetic>') continue;
      const at = Date.parse(r.timestamp);
      if (!(at >= window.start && at <= window.end)) continue;
      const key = `claude:${message.id ?? r.requestId ?? r.uuid}`;
      const oneHour = num(usage.cache_creation?.ephemeral_1h_input_tokens);
      const tokens: Tokens = {
        input: num(usage.input_tokens), cache_read: num(usage.cache_read_input_tokens),
        cache_creation: Math.max(0, num(usage.cache_creation_input_tokens) - oneHour), cache_creation_1h: oneHour,
        output: num(usage.output_tokens),
      };
      const seen = rows.get(key);
      if (seen) for (const bucket of BUCKETS) seen.tokens[bucket] = Math.max(seen.tokens[bucket], tokens[bucket]);
      else rows.set(key, { source: 'claude', model: baseModel(message.model), tokens, work: workOf(r.gitBranch, r.cwd) });
    }
  }
}

// OpenAI input_tokens includes cached and cache-write tokens; output_tokens includes reasoning.
function codexTokens(usage: Json): Tokens {
  const cached = num(usage?.cached_input_tokens);
  const written = num(usage?.cache_write_input_tokens);
  return {
    input: Math.max(0, num(usage?.input_tokens) - cached - written), cache_read: cached,
    cache_creation: written, cache_creation_1h: 0, output: num(usage?.output_tokens),
  };
}

// Codex logs per-response token_usage_record lines (keyed on response_id across files) and cumulative
// token_count totals. Totals are used only for files with no records, as positive deltas between totals.
async function readCodex(dir: string, window: Window, rows: Map<string, Row>): Promise<void> {
  for (const path of jsonlFiles(dir, window.start)) {
    let work = 'unknown';
    let model: string | null = null;
    let hasRecords = false;
    const deltas: { at: number; model: string | null; delta: Record<string, number> }[] = [];
    let previous: Json = null;
    for await (const r of records(path, ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"'])) {
      const p = r?.payload;
      if (r.type === 'session_meta') work = workOf(p?.git?.branch, p?.cwd);
      else if (r.type === 'turn_context' && p?.model) model = p.model;
      else if (r.type === 'token_usage_record' && p?.usage) {
        hasRecords = true;
        const at = Date.parse(r.timestamp);
        const key = `codex:${p.response_id ?? `${path}:${p.turn_id}:${at}`}`;
        if (at >= window.start && at <= window.end && !rows.has(key)) {
          rows.set(key, { source: 'codex', model: baseModel(p.model ?? model), tokens: codexTokens(p.usage), work });
        }
      } else if (p?.type === 'token_count' && p.info?.total_token_usage) {
        const total = p.info.total_token_usage;
        const base = previous && num(total.input_tokens) >= num(previous.input_tokens) ? previous : null;
        const delta = Object.fromEntries(['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens']
          .map(key => [key, num(total[key]) - num(base?.[key])]));
        if (Object.values(delta).some(value => value > 0)) deltas.push({ at: Date.parse(r.timestamp), model, delta });
        previous = total;
      }
    }
    if (hasRecords) continue;
    deltas.forEach(({ at, model: turnModel, delta }, index) => {
      if (!(at >= window.start && at <= window.end)) return;
      rows.set(`codex-total:${path}:${index}`, { source: 'codex', model: baseModel(turnModel), tokens: codexTokens(delta), work });
    });
  }
}

const round = (value: number): number => Math.round(value * 1e4) / 1e4;

interface SourceTotal { usd: number; unpricedTokens: number; replies: number }
interface ModelEntry { model: string; source: string; priced: boolean; usd: number | null; replies: number; tokens: Tokens }
export interface LedgerOptions {
  claudeDir?: string; codexDir?: string; days?: number; now?: number; ratesPath?: string; mergedPrs?: number | string | null;
}

export async function spendLedger({ claudeDir, codexDir, days = 7, now = Date.now(), ratesPath = DEFAULT_RATES, mergedPrs }: LedgerOptions = {}) {
  const rates = loadRates(ratesPath);
  const window: Window = { start: now - days * DAY, end: now };
  const rows = new Map<string, Row>();
  if (claudeDir) await readClaude(home(claudeDir), window, rows);
  if (codexDir) await readCodex(home(codexDir), window, rows);

  const byModel = new Map<string, ModelEntry>();
  const bySource: Record<string, SourceTotal> = {};
  const byWork = new Map<string, number>();
  let totalUsd = 0;
  for (const { source, model, tokens, work } of rows.values()) {
    const usd = priceRow(rates, model, tokens);
    const key = `${source}\u0000${model}`;
    if (!byModel.has(key)) byModel.set(key, { model, source, priced: usd !== null, usd: usd === null ? null : 0, replies: 0, tokens: zero() });
    const entry = byModel.get(key)!;
    entry.replies++;
    for (const bucket of BUCKETS) entry.tokens[bucket] += tokens[bucket];
    bySource[source] ??= { usd: 0, unpricedTokens: 0, replies: 0 };
    bySource[source].replies++;
    if (usd === null) {
      bySource[source].unpricedTokens += BUCKETS.reduce((sum, bucket) => sum + tokens[bucket], 0);
      continue;
    }
    entry.usd = (entry.usd ?? 0) + usd;
    bySource[source].usd += usd;
    totalUsd += usd;
    byWork.set(work, (byWork.get(work) ?? 0) + usd);
  }
  const models = [...byModel.values()].map(entry => ({ ...entry, usd: entry.usd === null ? null : round(entry.usd) }))
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || a.model.localeCompare(b.model));
  const unpricedModels = models.filter(entry => !entry.priced).map(({ model, source, replies, tokens }) => ({ model, source, replies, tokens, usd: 'unpriced' as const }));
  for (const source of Object.values(bySource)) source.usd = round(source.usd);
  const prs = mergedPrs === undefined || mergedPrs === null ? null : Number(mergedPrs);
  return {
    window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString(), days },
    totalUsd: round(totalUsd),
    complete: unpricedModels.length === 0,
    unpricedModels,
    byModel: models.map(({ priced, ...rest }) => ({ ...rest, usd: priced ? rest.usd as number : 'unpriced' as const })),
    bySource,
    byWork: [...byWork].map(([work, usd]) => ({ work, usd: round(usd) })).sort((a, b) => b.usd - a.usd || a.work.localeCompare(b.work)).slice(0, 10),
    perMergedPr: prs === null ? null : { mergedPrs: prs, usdPerPr: prs > 0 ? round(totalUsd / prs) : null },
    replies: rows.size,
  };
}

export type Ledger = Awaited<ReturnType<typeof spendLedger>>;

const usd = (value: number): string => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const mtok = (value: number): string => `${(value / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })}M`;
const allTokens = (tokens: Tokens): number => BUCKETS.reduce((sum, bucket) => sum + tokens[bucket], 0);

export function summary(ledger: Ledger): string {
  const lines = [
    `Spend ${ledger.window.start.slice(0, 10)} to ${ledger.window.end.slice(0, 10)}: ${usd(ledger.totalUsd)} priced`
      + (ledger.complete ? '' : ` + unpriced tokens (${ledger.unpricedModels.map(m => m.model).join(', ')})`),
    ...Object.entries(ledger.bySource).map(([source, s]) => `  ${source}: ${usd(s.usd)} over ${s.replies} replies`
      + (s.unpricedTokens ? `, ${mtok(s.unpricedTokens)} tokens unpriced` : '')),
    ...ledger.byModel.map(m => `  ${m.model} (${m.source}): ${m.usd === 'unpriced' ? 'unpriced' : usd(m.usd)}, ${mtok(allTokens(m.tokens))} tokens`),
  ];
  if (ledger.perMergedPr) {
    lines.push(`  per merged PR: ${ledger.perMergedPr.usdPerPr === null ? 'n/a' : usd(ledger.perMergedPr.usdPerPr)} across ${ledger.perMergedPr.mergedPrs} PRs`);
  }
  if (ledger.byWork.length) lines.push(`  top work: ${ledger.byWork.slice(0, 5).map(w => `${w.work} ${usd(w.usd)}`).join(', ')}`);
  return lines.join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    days: { type: 'string' }, now: { type: 'string' }, 'claude-dir': { type: 'string' }, 'codex-dir': { type: 'string' },
    rates: { type: 'string' }, 'merged-prs': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: spend-ledger.ts [--days 7] [--now <ISO>] [--claude-dir ~/.claude/projects] [--codex-dir ~/.codex/sessions] [--rates <model-rates.json>] [--merged-prs <n>] [--json]');
    return;
  }
  const days = Number(values.days ?? 7);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw Error('--days must be an integer from 1 to 3650');
  const now = values.now === undefined ? Date.now() : Date.parse(values.now);
  if (!Number.isFinite(now)) throw Error('--now must be an ISO timestamp');
  if (values['merged-prs'] !== undefined && !/^\d+$/.test(values['merged-prs'])) throw Error('--merged-prs must be a whole number');
  const ledger = await spendLedger({
    days, now, ratesPath: values.rates ?? DEFAULT_RATES, mergedPrs: values['merged-prs'],
    claudeDir: values['claude-dir'] ?? join(homedir(), '.claude', 'projects'),
    codexDir: values['codex-dir'] ?? join(homedir(), '.codex', 'sessions'),
  });
  console.log(values.json ? JSON.stringify(ledger) : summary(ledger));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error: Error) => {
    console.error(`spend-ledger: ${error.message}`);
    process.exitCode = 1;
  });
}
