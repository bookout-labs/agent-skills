#!/usr/bin/env node
// Read the plain-English explanation (K3 headings and Risk line) from a pull request body. Zero dependencies.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const HEADINGS: Record<'why' | 'check' | 'reverse', string> = { why: 'What changed and why', check: 'How you can check it', reverse: 'How to stop or reverse it' };
const HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// "Label:", "**Label:**", "**Label**:", optionally as a list item.
const label = (name: string): string => String.raw`^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:${name})(?:\s*:\s*(?:\*\*|__)|(?:\*\*|__)?\s*:)\s*`;
const RISK = new RegExp(String.raw`${label('Risk')}(?:\*\*|__)?(low|medium|high)\b(?:\*\*|__)?\s*(?:[-:—–,.(]\s*)?(.*?)\)?\s*$`, 'i');
const LABELLED = (name: string): RegExp => new RegExp(String.raw`${label(name)}(.+?)\s*$`, 'i');

/** Markdown inline syntax to plain text, on one line. */
export function plain(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/^\s*(?:>\s*)+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Split a body into its K3 sections (outside code fences), plus the prose lines that carry no fence. */
type Key = keyof typeof HEADINGS;
interface Row { line: string; code: boolean }

function sections(body: string): { found: Partial<Record<Key, Row[]>>; prose: string[] } {
  const found: Partial<Record<Key, Row[]>> = {};
  const prose: string[] = [];
  let current: Key | null = null;
  let fence: string | null = null;
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) fence = null;
      if (current) found[current]!.push({ line, code: true });
      continue;
    }
    if (marker) {
      fence = marker;
      if (current) found[current]!.push({ line, code: true });
      continue;
    }
    prose.push(line);
    const heading = HEADING.exec(line);
    if (heading) {
      const title = plain(heading[1]).replace(/[:.]$/, '').toLowerCase();
      current = (Object.keys(HEADINGS) as Key[]).find((key) => HEADINGS[key].toLowerCase() === title) ?? null;
      if (current) found[current] ??= [];
      continue;
    }
    if (current) found[current]!.push({ line, code: false });
  }
  return { found, prose };
}

/** First paragraph that is prose, not a label line such as Risk:, Success: or Failure:. */
function firstParagraph(rows: Row[], skip: (line: string) => boolean = () => false): string | null {
  const paragraph: string[] = [];
  for (const { line, code } of rows) {
    if (code || !line.trim() || /^\s*<!--.*-->\s*$/.test(line) || /^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      if (paragraph.length) break;
      continue;
    }
    if (skip(line)) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(line);
  }
  return plain(paragraph.join(' ')) || null;
}

const labelled = (rows: Row[], name: string): string | null => {
  const pattern = LABELLED(name);
  for (const { line, code } of rows) {
    const m = !code && pattern.exec(line);
    if (m) return plain(m[1]) || null;
  }
  return null;
};

/**
 * Parse a PR body. Every field is null when absent; `hasExplanation` is true only when the
 * "What changed and why" heading yields a paragraph, so callers keep their own behavior for older PRs.
 */
export interface Explanation {
  hasExplanation: boolean;
  changelog: string | null;
  success: string | null;
  failure: string | null;
  rollback: string | null;
  risk: { level: string; reason: string | null } | null;
}

export function parsePrExplanation(body: unknown): Explanation {
  const { found, prose } = sections(typeof body === 'string' ? body : '');
  const isLabel = (line: string): boolean => RISK.test(line) || new RegExp(label('Success|Failure'), 'i').test(line);
  const changelog = found.why ? firstParagraph(found.why, isLabel) : null;
  const check = found.check ?? [];
  let risk: Explanation['risk'] = null;
  for (const line of prose) {
    const m = RISK.exec(line);
    if (m) {
      risk = { level: m[1].toLowerCase(), reason: plain(m[2]) || null };
      break;
    }
  }
  return {
    hasExplanation: Boolean(changelog),
    changelog,
    success: labelled(check, 'Success'),
    failure: labelled(check, 'Failure'),
    rollback: found.reverse ? firstParagraph(found.reverse, isLabel) : null,
    risk,
  };
}

/** Shorten to `max` characters on a word boundary. */
export function oneLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.—–-]+$/, '')}…`;
}

export function prBody(prUrl: string, run = (args: string[]): string => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })): string {
  return JSON.parse(run(['pr', 'view', prUrl, '--json', 'body'])).body ?? '';
}

/**
 * Fill manifest items from their PR bodies. An item's own fields always win; an item whose PR has no
 * K3 explanation is left exactly as it was, so the manifest validator reports what is still missing.
 */
type Item = Record<string, unknown>;

export function fillFromPrs(manifest: { items?: unknown } & Record<string, unknown>, fetchBody: (prUrl: string) => string = prBody) {
  const items = (Array.isArray(manifest?.items) ? manifest.items as unknown[] : []).map((item) => {
    if (!item || typeof item !== 'object' || typeof (item as Item).prUrl !== 'string') return item;
    const k3 = parsePrExplanation(fetchBody((item as Item).prUrl as string));
    if (!k3.hasExplanation) return item;
    const filled: Item = { ...(item as Item) };
    filled.changelog ??= oneLine(k3.changelog!, 160);
    if (k3.risk) filled.risk ??= oneLine(`${k3.risk.level}${k3.risk.reason ? `: ${k3.risk.reason}` : ''}`, 200);
    const check = [k3.success && `Success: ${k3.success}`, k3.failure && `Failure: ${k3.failure}`].filter(Boolean).join(' ');
    if (check) filled.howToCheck ??= oneLine(check, 400);
    if (k3.rollback) filled.rollback ??= oneLine(k3.rollback, 300);
    return filled;
  });
  return { ...manifest, items };
}

const USAGE = 'usage: pr-explanation.ts --pr <url-or-number> [--repo <owner/repo>] | --body-file <file>';

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const { values } = parseArgs({ options: { pr: { type: 'string' }, repo: { type: 'string' }, 'body-file': { type: 'string' } } });
    if (!values.pr && !values['body-file']) throw new Error(USAGE);
    const body = values['body-file']
      ? readFileSync(values['body-file'], 'utf8')
      : JSON.parse(execFileSync('gh', ['pr', 'view', values.pr, ...(values.repo ? ['--repo', values.repo] : []), '--json', 'body'], { encoding: 'utf8' })).body;
    console.log(JSON.stringify(parsePrExplanation(body), null, 2));
  } catch (error) {
    console.error(`pr-explanation: ${(error as Error).message}`);
    process.exit(2);
  }
}
