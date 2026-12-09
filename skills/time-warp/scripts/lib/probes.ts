// The base projection: one `text` fence of `id|repo|present|absent|path|regex` rows in current-state.md,
// each run with `git grep -E` against the pinned commit. The three negative controls run through the same
// code on changed copies of the text, so a check that cannot fail is caught.

import { createHash } from 'node:crypto';
import { grepMany, resolveCommit, SHA, tree } from './git.ts';
import type { GrepJob, GrepResult, Tree } from './git.ts';
import { fencedLines, fences } from './markdown.ts';
import type { Fence } from './markdown.ts';

const LOCK = /^[ \t]*(?:[-*][ \t]+)?Probe lock:[ \t]*(\d+)[ \t]+([0-9a-f]{12})\b.*$/im;
const PIN = /^[ \t]*(?:[-*][ \t]+)?Pin:[ \t]*(\S+)[ \t]+`?([0-9a-f]{40})`?[ \t]*$/gim;
const SHELLS = new Set(['sh', 'bash', 'shell', 'zsh']);

export type Expectation = 'present' | 'absent';

export interface ProbeRow {
  id: string;
  repo: string;
  expect: Expectation;
  path: string;
  pattern: string;
  /** Zero-based line of the row in the file. */
  line: number;
}

export interface Lock {
  count: number;
  digest: string;
}

export interface ParsedProbes {
  rows: ProbeRow[];
  problems: string[];
  /** Pinned commit per repo label. `*` is a pin for every label, read from an older drawing's shell verifier. */
  pins: Map<string, string>;
  lock: Lock | null;
  legacyIds: string[] | null;
  fence: Fence | null;
  error: string | null;
}

export function lockOf(ids: string[]): Lock {
  return { count: ids.length, digest: createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 12) };
}

export function parseProbes(text: string): ParsedProbes {
  const blocks = fences(text);
  const tables = blocks.filter((block) => block.lang === 'text');
  const parsed: ParsedProbes = { rows: [], problems: [], pins: new Map(), lock: null, legacyIds: null, fence: null, error: null };
  const [table] = tables;
  if (tables.length !== 1 || !table?.closed) {
    parsed.error = `Expected one closed probe table, found ${tables.length}${tables.length === 1 ? ' unclosed' : ''}.`;
    return parsed;
  }
  parsed.fence = table;

  const seen = new Set<string>();
  table.body.forEach((line, offset) => {
    if (!line.trim()) return;
    // The regex is the remainder, so it may hold `|` itself.
    const [id = '', repo = '', expect = '', path = '', ...rest] = line.split('|');
    const pattern = rest.join('|');
    if (!/^[A-Za-z0-9][\w.-]*$/.test(id) || !repo || !path || !pattern) {
      parsed.problems.push(`line ${table.start + offset + 2}: expected id|repo|present or absent|path|regex`);
    } else if (expect !== 'present' && expect !== 'absent') {
      parsed.problems.push(`${id}: expectation is ${JSON.stringify(expect)}, not present or absent`);
    } else if (seen.has(id)) {
      parsed.problems.push(`${id}: duplicated probe ID`);
    } else {
      seen.add(id);
      parsed.rows.push({ id, repo, expect, path, pattern, line: table.start + offset + 1 });
    }
  });
  if (!parsed.rows.length && !parsed.problems.length) parsed.error = 'The probe table is empty.';

  const prose = withoutBlocks(text);
  for (const [, label = '', commit = ''] of prose.matchAll(PIN)) parsed.pins.set(label, commit);
  const [, count, digest] = prose.match(LOCK) ?? [];
  if (count !== undefined && digest !== undefined) parsed.lock = { count: Number(count), digest };

  // Drawings made before this tool pin the base and the ordered IDs inside their own shell verifier.
  for (const block of blocks.filter((item) => SHELLS.has(item.lang))) {
    const body = block.body.join('\n');
    const base = body.match(/^\s*(?:base|pin)=["']?([0-9a-f]{40})\b/m)?.[1];
    if (base && !parsed.pins.has('*')) parsed.pins.set('*', base);
    const ids = body.match(/^\s*expected_ids=(?:'([^']*)'|"([^"]*)")/m);
    if (ids && !parsed.legacyIds) parsed.legacyIds = (ids[1] ?? ids[2] ?? '').trim().split(/\s+/).filter(Boolean);
  }
  return parsed;
}

/** Null when the ordered probe IDs match their pin, otherwise why they do not. */
export function lockProblem(parsed: ParsedProbes): string | null {
  const ids = parsed.rows.map((row) => row.id);
  const actual = lockOf(ids);
  if (parsed.lock) {
    if (parsed.lock.count === actual.count && parsed.lock.digest === actual.digest) return null;
    return `Probe IDs missing, duplicated, extra or reordered: table has ${actual.count} ${actual.digest}, lock says ${parsed.lock.count} ${parsed.lock.digest}.`;
  }
  if (parsed.legacyIds) {
    if (parsed.legacyIds.join(' ') === ids.join(' ')) return null;
    return `Probe IDs missing, duplicated, extra or reordered against expected_ids (${parsed.legacyIds.length} listed, ${ids.length} in the table).`;
  }
  return 'No ordered-ID pin. Add it with `tw lock <drawing>` so a dropped row cannot pass.';
}

const withoutBlocks = (text: string): string => {
  const inside = fencedLines(text);
  return text.split('\n').map((line, index) => (inside.has(index) ? '' : line)).join('\n');
};

/** The text with its lock line written or replaced. Throws when the table cannot be read. */
export function withLock(text: string): string {
  const parsed = parseProbes(text);
  if (parsed.error || !parsed.fence) throw new Error(parsed.error ?? 'No probe table.');
  if (parsed.problems.length) throw new Error(parsed.problems.join('; '));
  const { count, digest } = lockOf(parsed.rows.map((row) => row.id));
  const line = `Probe lock: ${count} ${digest}`;
  const lines = text.split('\n');
  const inside = fencedLines(text);
  const at = lines.findIndex((candidate, index) => !inside.has(index) && LOCK.test(candidate));
  if (at >= 0) lines[at] = line;
  else lines.splice(parsed.fence.start, 0, line, '');
  return lines.join('\n');
}

export interface ProbeCache {
  commits: Map<string, string | null>;
  trees: Map<string, Tree | null>;
  greps: Map<string, GrepResult>;
}

export const newCache = (): ProbeCache => ({ commits: new Map(), trees: new Map(), greps: new Map() });

export interface ProbeContext {
  /** The pin used when the file names none for a row's repo label. */
  base: string | null;
  /** Lets the negative controls reuse the first run's Git results. */
  cache: ProbeCache;
  /** The checkout for a repo label. */
  rootFor(label: string): string | null;
}

export interface ProbeResult {
  id: string;
  expect: Expectation;
  actual: Expectation;
  path: string;
  commit: string;
  matches: boolean;
}

export interface ProbeProblem {
  id: string;
  reason: string;
}

function memo<Value>(cache: Map<string, Value>, key: string, compute: () => Value): Value {
  const known = cache.get(key);
  if (known !== undefined) return known;
  const value = compute();
  cache.set(key, value);
  return value;
}

interface Ready {
  row: ProbeRow;
  commit: string;
  key: string;
  job: GrepJob;
}

function prepare(row: ProbeRow, parsed: ParsedProbes, context: ProbeContext): Ready | ProbeProblem {
  const { cache } = context;
  const root = context.rootFor(row.repo);
  const pinned = parsed.pins.get(row.repo) ?? parsed.pins.get('*') ?? context.base;
  if (!root) return { id: row.id, reason: `no checkout for repo label ${row.repo} (pass --repo ${row.repo}=<path>)` };
  if (!pinned || !SHA.test(pinned)) {
    return { id: row.id, reason: `no pinned commit for ${row.repo} (add \`Pin: ${row.repo} <40-hex commit>\` above the probe table)` };
  }
  const commit = memo(cache.commits, `${root}\0${pinned}`, () => resolveCommit(root, pinned));
  if (!commit) return { id: row.id, reason: `pinned commit ${pinned.slice(0, 12)} is not in the checkout; fetch it and rerun` };
  const entries = memo(cache.trees, `${root}\0${commit}`, () => tree(root, commit));
  if (!entries?.has(row.path.replace(/\/$/, ''))) {
    return { id: row.id, reason: `${row.path} is not tracked at ${commit.slice(0, 12)}, so the probe proves nothing` };
  }
  return { row, commit, key: `${root}\0${commit}\0${row.path}\0${row.pattern}`, job: { root, revision: commit, pattern: row.pattern, path: row.path } };
}

export function evaluate(parsed: ParsedProbes, context: ProbeContext): { results: ProbeResult[]; problems: ProbeProblem[] } {
  const { greps } = context.cache;
  const prepared = parsed.rows.map((row) => prepare(row, parsed, context));
  const fresh = new Map<string, GrepJob>();
  for (const item of prepared) if ('job' in item && !greps.has(item.key)) fresh.set(item.key, item.job);
  const keys = [...fresh.keys()];
  grepMany([...fresh.values()]).forEach((answer, index) => greps.set(keys[index], answer));

  const results: ProbeResult[] = [];
  const problems: ProbeProblem[] = [];
  for (const item of prepared) {
    if (!('job' in item)) {
      problems.push(item);
      continue;
    }
    const { row, commit } = item;
    const actual = greps.get(item.key);
    if (actual === 'present' || actual === 'absent') results.push({ id: row.id, expect: row.expect, actual, path: row.path, commit, matches: actual === row.expect });
    else problems.push({ id: row.id, reason: 'git grep -E refused the regex' });
  }
  return { results, problems };
}

export const isWeak = (pattern: string): boolean => pattern.replace(/^\^|\$$/g, '').replace(/\\./g, 'x').replace(/[.*+?]/g, '').length < 3;

type Outcome = { stopped: string } | { failed: string[] };

function mismatches(text: string, context: ProbeContext, { locked = true } = {}): Outcome {
  const parsed = parseProbes(text);
  if (parsed.error) return { stopped: parsed.error };
  const lock = locked ? lockProblem(parsed) : null;
  const [problem] = parsed.problems;
  if (lock ?? problem) return { stopped: lock ?? problem ?? '' };
  const { results, problems } = evaluate(parsed, context);
  return { failed: [...results.filter((result) => !result.matches).map((result) => result.id), ...problems.map((item) => item.id)] };
}

export interface Control {
  name: string;
  target: string;
  caught: boolean;
  saw: string;
}

const stoppedBy = (outcome: Outcome): string => ('stopped' in outcome ? outcome.stopped : '');
const sawOf = (outcome: Outcome): string => ('stopped' in outcome ? outcome.stopped : outcome.failed.join(', ') || 'no failure');

/**
 * The three controls every drawing must pass: each changes one thing in a copy of the text and the
 * projection must then fail for that reason. A control that still passes means the check is not looking.
 * Call it only on text whose projection passes.
 */
export function negativeControls(text: string, context: ProbeContext): Control[] {
  const parsed = parseProbes(text);
  const lines = text.split('\n');
  const flip = parsed.rows.find((row) => row.expect === 'absent') ?? parsed.rows[0];
  const drop = parsed.rows[Math.floor(parsed.rows.length / 2)];
  if (!flip || !drop || !parsed.fence) return [];

  const inverted = [...lines];
  const [id, repo, expect, ...rest] = (inverted[flip.line] ?? '').split('|');
  inverted[flip.line] = [id, repo, expect === 'absent' ? 'present' : 'absent', ...rest].join('|');
  // The ID pin is the third control's subject, so the first runs without it.
  const first = mismatches(inverted.join('\n'), context, { locked: false });

  const fenceless = [...lines];
  fenceless.splice(parsed.fence.start, parsed.fence.end - parsed.fence.start + 1);
  const second = mismatches(fenceless.join('\n'), context);

  const dropped = [...lines];
  dropped.splice(drop.line, 1);
  const third = mismatches(dropped.join('\n'), context);

  return [
    { name: 'inverted expectation', target: flip.id, caught: 'failed' in first && first.failed.length === 1 && first.failed[0] === flip.id, saw: sawOf(first) },
    { name: 'missing fence', target: 'probe table', caught: /Expected one closed probe table/.test(stoppedBy(second)), saw: sawOf(second) },
    { name: 'dropped row', target: drop.id, caught: /missing, duplicated, extra or reordered/.test(stoppedBy(third)), saw: sawOf(third) },
  ];
}
