#!/usr/bin/env node
// List a CI run's failing tests as [{testId, file, checkName, detail}] from JUnit artifacts plus a bounded log window
// for every failed job the JUnit reports do not cover.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export interface Failure {
  testId: string | null;
  file: string | null;
  checkName: string;
  detail: string;
  source: 'junit' | 'log';
  summaryOnly?: true;
}

type Run = (args: string[]) => string;
type Warn = (message: string) => void;

// Foreman's limits (src/foreman/check_output.py).
const MARKER = '[... output omitted ...]\n';
const OUTPUT_BYTES = 8191;
const OUTPUT_LINES = 127;
const HEAD_BYTES = 2048;
const HEAD_LINES = 32;
const EXCERPT_LINES = 8;
const EXCERPT_LINE_BYTES = 192;
const DETAIL_BYTES = 768;
const DETAIL_LINES = 14;
const TAIL_BYTES = OUTPUT_BYTES - HEAD_BYTES;
const TAIL_LINES = OUTPUT_LINES - HEAD_LINES;
const OMITTED_TAIL_BYTES = TAIL_BYTES - MARKER.length - 1 - EXCERPT_LINES * (EXCERPT_LINE_BYTES + 1);
const OMITTED_TAIL_LINES = TAIL_LINES - 1 - EXCERPT_LINES;

const ESCAPE = /(?:\x1b|\^\[(?=\[))(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[@-~])/g;
const FAILURE = /^[ \t]*(?:not ok |(?:--- )?FAIL(?:ED)?\b|[✖×]|AssertionError\b|(?:[\w.]+)?Error:|Traceback\b|panic:|(?:\S+[:)][ \t]+)?error TS\d+\b)/u;
const TOOL_ERROR = /^[ \t]*(?:(?:\S+[:)][ \t]+)?error TS\d+\b|(?:\S+:\d+(?::\d+)?:[ \t]+)?(?:fatal )?error:|npm (?:ERR!|error\b)|make(?:\[\d+\])?: \*\*\*|Traceback\b|(?:Syntax|Indentation|Tab)Error:)/i;
const TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
// An aggregate gate only reports other jobs' results: a gate-like job name AND a log that checks dependent results.
const GATE_NAME = /^(?:all[-_ ]?(?:green|checks?|tests?)|checks?|tests?|ci|gate)$/i;
const GATE_LOG = /\bneeds\.|\.result\b|\b(?:jobs?|shards?|dependenc(?:y|ies)|needs)\b[^\n]*\b(?:failed|failure|did not succeed|cancelled)\b|(?:^|\n)[ \t]*[A-Z][A-Z0-9_]+:[ \t]*(?:success|skipped)[ \t]*\n[\s\S]*?(?:^|\n)[ \t]*[A-Z][A-Z0-9_]+:[ \t]*(?:failure|cancelled)\b/i;

const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const message = (error: unknown): string => {
  const e = error as { stderr?: unknown; message?: unknown };
  return String(e?.stderr || e?.message || error).trim();
};

/** Foreman's _window: keep the first (or last) `size` UTF-8 bytes, then the first (or last) `count` lines. */
export function window(text: string, size: number, count: number, { tail = false }: { tail?: boolean } = {}): string {
  if (!size || !count) return '';
  const data = Buffer.from(text, 'utf8');
  // A byte cut can split one character; drop only that fragment, as Python's errors="ignore" does.
  const cut = data.length <= size ? text : tail
    ? data.subarray(data.length - size).toString('utf8').replace(/^�+/, '')
    : data.subarray(0, size).toString('utf8').replace(/�+$/, '');
  const parts = lines(cut);
  return (tail ? parts.slice(-count) : parts.slice(0, count)).join('');
}

export function clean(text: string): string {
  const secrets = ['GH_TOKEN', 'GITHUB_TOKEN'].map((name) => process.env[name]).filter((s): s is string => Boolean(s));
  let out = text.replace(ESCAPE, '').replace(/\r\n|[\r\v\f\x1c-\x1e\x85\u2028\u2029]/g, '\n');
  for (const secret of secrets) out = out.replaceAll(secret, '[redacted:Credential]');
  return out.replace(TOKEN, '[redacted:Credential]');
}

/** First 2 KB, last ~6 KB, and up to eight failure lines rescued from the omitted middle. */
export function boundedWindow(raw: string): string {
  const text = clean(raw);
  if (!text) return '[no check output]';
  const head = window(text, HEAD_BYTES, HEAD_LINES);
  const rest = text.slice(head.length);
  if (rest === window(rest, TAIL_BYTES, TAIL_LINES, { tail: true })) return text;
  let tail = window(rest, OMITTED_TAIL_BYTES, OMITTED_TAIL_LINES, { tail: true });
  if (tail && rest[rest.length - tail.length - 1] !== '\n' && rest.length > tail.length) {
    const newline = tail.indexOf('\n');
    if (newline !== -1 && newline < tail.length - 1) tail = tail.slice(newline + 1);
  }
  const middle = rest.slice(0, rest.length - tail.length);
  const rescued = middle.split('\n').filter((line) => FAILURE.test(line)).slice(0, EXCERPT_LINES)
    .map((line) => `${window(line, EXCERPT_LINE_BYTES, 1)}\n`);
  const separator = head && !head.endsWith('\n') ? '\n' : '';
  return head + separator + MARKER + rescued.join('') + tail;
}

const detailOf = (text: string): string => window(clean(text).replace(/^[\n \t]+|[\n \t]+$/g, ''), DETAIL_BYTES, DETAIL_LINES).trimEnd();

// --- JUnit ---------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (value: string): string => value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, name: string) => {
  if (name[0] === '#') return String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
  return ENTITIES[name] ?? whole;
});

function attributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[match[1]] = decode(match[2] ?? match[3]);
  return attrs;
}

interface Problem { kind: string; message: string; type: string; text: string }
interface TestCase { attrs: Record<string, string>; suites: string[]; problem: Problem | null }
interface XmlNode { tag: string; attrs: Record<string, string>; case?: TestCase; problem?: Problem }

/** Minimal JUnit reader: every <testcase> with its suite path and first <failure>/<error>. Throws on malformed XML. */
export function parseJunit(xml: string): TestCase[] {
  const cases: TestCase[] = [];
  const stack: XmlNode[] = [];
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|</g;
  let sawRoot = false;
  for (const m of xml.matchAll(token)) {
    const [whole, cdata, close, open, attrSource, selfClose, text] = m;
    const top = stack.at(-1);
    if (whole === '<') throw new Error('malformed XML tag');
    if (cdata !== undefined || text !== undefined) {
      if (top?.problem) top.problem.text += cdata ?? decode(text);
    } else if (open) {
      sawRoot = true;
      const node: XmlNode = { tag: open, attrs: attributes(attrSource ?? '') };
      if (open === 'testcase') {
        node.case = { attrs: node.attrs, suites: stack.filter((n) => n.tag === 'testsuite').map((n) => n.attrs.name ?? ''), problem: null };
        cases.push(node.case);
      } else if ((open === 'failure' || open === 'error') && top?.case && !top.case.problem) {
        node.problem = { kind: open, message: node.attrs.message ?? '', type: node.attrs.type ?? '', text: '' };
        top.case.problem = node.problem;
      }
      if (!selfClose) stack.push(node);
    } else if (close) {
      if (top?.tag !== close) throw new Error(`mismatched </${close}>`);
      stack.pop();
    }
  }
  if (!sawRoot || stack.length) throw new Error('unterminated or empty XML');
  return cases;
}

const repoRelative = (file: string): string => file.replaceAll('\\', '/').replace(/^.*?\/work\/[^/]+\/[^/]+\//, '').replace(/^\.\//, '');

export function junitFailures(xml: string, checkName: string): Failure[] {
  return parseJunit(xml).filter((c) => c.problem).map(({ attrs, suites, problem }) => {
    const p = problem as Problem;
    const file = attrs.file ? repoRelative(attrs.file) : null;
    const parts = suites.filter((s) => s && s !== attrs.file && s !== file);
    if (attrs.classname && !parts.includes(attrs.classname) && attrs.classname !== file) parts.push(attrs.classname);
    parts.push(attrs.name ?? '');
    const testId = [file, ...parts].filter(Boolean).join(' > ');
    const detail = detailOf(p.text.trim() ? p.text : p.message || p.type || p.kind);
    return { testId, file, checkName, detail, source: 'junit' as const };
  });
}

function xmlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return xmlFiles(path);
    return entry.isFile() && entry.name.toLowerCase().endsWith('.xml') ? [path] : [];
  }).sort();
}

/**
 * Read every JUnit file under `dir`. The check name is the top-level folder (one per artifact), else the file name.
 * An unreadable report becomes an unattributed entry, so the guard fails closed instead of losing its failures.
 */
export function junitDirFailures(dir: string, warn: Warn = () => {}): { reports: number; failures: Failure[] } {
  const found: Failure[] = [];
  let reports = 0;
  for (const path of xmlFiles(dir)) {
    const top = relative(dir, path).split(sep);
    const checkName = top.length > 1 ? top[0] : basename(path, '.xml');
    try {
      const xml = readFileSync(path, 'utf8');
      if (!/<testcase\b/.test(xml)) continue;
      found.push(...junitFailures(xml, checkName));
      reports += 1;
    } catch (error) {
      const reason = `unreadable JUnit ${relative(dir, path)}: ${message(error)}`;
      warn(`ci-failures: ${reason}`);
      found.push({ testId: null, file: null, checkName, detail: reason, source: 'junit' });
    }
  }
  return { reports, failures: found };
}

// --- Log fallback --------------------------------------------------------------------------------

interface Picked { testId: string; file: string | null; traceName?: string }

const TEST_LINE: Array<[RegExp, (m: RegExpExecArray) => Picked]> = [
  // pytest: FAILED tests/test_x.py::test_y - AssertionError
  [/^\s*FAILED\s+(\S+?\.py)(::\S+)/u, (m) => ({ testId: m[1] + m[2], file: m[1] })],
  // vitest/jest: FAIL  src/a.test.ts > suite > name
  [/^\s*(?:FAIL|×|✖)\s+(\S+\.[cm]?[jt]sx?)((?:\s+>\s+.+?)?)(?:\s+\d+m?s)?\s*$/u, (m) => ({ testId: (m[1] + m[2]).trim(), file: m[1] })],
  // Python unittest: FAIL: test_x (pkg.module.Class.test_x); the file comes from the traceback below it.
  [/^\s*(?:FAIL|ERROR):\s+(\w+)\s+\(([\w.]+)\)/u, (m) => ({ testId: m[2].endsWith(`.${m[1]}`) ? m[2] : `${m[2]}.${m[1]}`, file: null, traceName: m[1] })],
  // go: --- FAIL: TestName (0.01s)
  [/^\s*--- FAIL:\s+(\S+)/u, (m) => ({ testId: m[1], file: null })],
  // TAP / node:test: not ok 3 - name
  [/^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/u, (m) => ({ testId: m[1].trim(), file: null })],
  // node:test spec reporter: ✖ name (12.3ms)
  [/^\s*[✖×]\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$/u, (m) => ({ testId: m[1].trim(), file: null })],
];

const SUMMARY = /^(?:failing tests:?|tests? failed|\d+ (?:failing|failed)|fail(?:ed|ing)? \d+|\d+ tests?)$/iu;

/** Split `gh run view --log-failed` output (job<TAB>step<TAB>timestamp text) into per-check text. */
export function splitChecks(log: string, fallbackCheck = 'log'): Map<string, string> {
  const checks = new Map<string, string>();
  for (const line of log.split('\n')) {
    const m = /^([^\t]+)\t([^\t]*)\t(?:﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?)?(.*)$/u.exec(line);
    const [name, text] = m ? [m[1], m[3]] : [fallbackCheck, line];
    checks.set(name, `${checks.get(name) ?? ''}${text}\n`);
  }
  for (const [name, text] of checks) if (!text.trim()) checks.delete(name);
  return checks;
}

export function logFailures(log: string, { checkName = 'log' }: { checkName?: string } = {}): Failure[] {
  const out: Failure[] = [];
  for (const [check, raw] of splitChecks(log, checkName)) {
    const text = boundedWindow(raw);
    const rows = text.split('\n');
    const seen = new Set<string>();
    for (const [index, line] of rows.entries()) {
      for (const [pattern, pick] of TEST_LINE) {
        const m = pattern.exec(line);
        if (!m) continue;
        const { testId, traceName } = pick(m);
        let { file } = pick(m);
        if (!testId || SUMMARY.test(testId) || seen.has(testId)) break;
        seen.add(testId);
        const block = rows.slice(index, index + DETAIL_LINES);
        if (traceName) {
          const frame = block.map((row) => /File "([^"]+)", line \d+, in (\w+)/u.exec(row)).find((f) => f?.[2] === traceName);
          file = frame ? repoRelative(frame[1]) : null;
        }
        out.push({ testId, file, checkName: check, detail: detailOf(block.join('\n')), source: 'log' });
        break;
      }
    }
    // A failed check with no nameable test stays visible, but cannot feed mq-guard as an attribution.
    // Only a gate-named job whose log checks dependent results, with no failure or tool-error line of its own,
    // is an aggregate gate; every other unnamed failure (lint, audits, OOM, timeout) fails the guard closed.
    if (!seen.size) {
      const summaryOnly = GATE_NAME.test(check.trim()) && GATE_LOG.test(text)
        && !rows.some((line) => FAILURE.test(line) || TOOL_ERROR.test(line));
      out.push({ testId: null, file: null, checkName: check, detail: text.trimEnd(), source: 'log', ...(summaryOnly && { summaryOnly: true as const }) });
    }
  }
  return out;
}

// --- Collection and output -----------------------------------------------------------------------

const leaf = (testId: string): string => testId.split(/\s+>\s+|::/).at(-1)!.trim().toLowerCase();
const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  .replace(/(?:^|-)junit(?:-|$)/g, '-').replace(/^-|-$/g, '');

/**
 * JUnit failures plus every failed job's log entries that the reports do not already cover. A job is covered when an
 * artifact carrying failures has its name, or when every test its log names appears among the JUnit failures.
 */
export function mergeFailures(junit: Failure[], log: Failure[]): Failure[] {
  const artifacts = new Set(junit.filter((f) => f.testId).map((f) => slug(f.checkName)));
  const leaves = new Set(junit.filter((f) => f.testId).map((f) => leaf(f.testId!)));
  const byJob = new Map<string, Failure[]>();
  for (const f of log) byJob.set(f.checkName, [...(byJob.get(f.checkName) ?? []), f]);
  const uncovered = [...byJob].filter(([job, entries]) => {
    if (artifacts.has(slug(job))) return false;
    return !entries.every((f) => f.testId && leaves.has(leaf(f.testId)));
  });
  return [...junit, ...uncovered.flatMap(([, entries]) => entries)];
}

const gh: Run = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

export interface CollectOptions {
  repo?: string;
  runId?: string;
  junitDir?: string;
  logFile?: string;
  checkName?: string;
  patterns?: string[];
}

export function collect(
  { repo, runId, junitDir, logFile, checkName, patterns = [] }: CollectOptions,
  { run = gh, warn = console.error }: { run?: Run; warn?: Warn } = {},
): Failure[] {
  if (junitDir || logFile) {
    const junit = junitDir ? junitDirFailures(junitDir, warn).failures : [];
    const log = logFile ? logFailures(readFileSync(logFile, 'utf8'), { checkName }) : [];
    return junitDir && logFile ? mergeFailures(junit, log) : [...junit, ...log];
  }
  const tmp = mkdtempSync(join(tmpdir(), 'ci-failures-'));
  let junit: Failure[];
  try {
    try {
      run(['run', 'download', String(runId), '--repo', String(repo), '--dir', tmp, ...patterns.flatMap((p) => ['--pattern', p])]);
    } catch (error) {
      warn(`ci-failures: no JUnit artifacts downloaded (${message(error).split('\n')[0]}); using the failed-job log`);
    }
    junit = junitDirFailures(tmp, warn).failures;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return mergeFailures(junit, logFailures(run(['run', 'view', String(runId), '--repo', String(repo), '--log-failed'])));
}

/** The `--failing` value for mq-guard: [] when a failed check names no test, unless it is an aggregate gate. */
export function guardArgument(failures: Failure[]): Array<{ testId: string; file?: string; checkName?: string }> {
  const named = failures.some((f) => f.testId);
  if (!named || failures.some((f) => !f.testId && !f.summaryOnly)) return [];
  return failures.filter((f) => f.testId).map(({ testId, file, checkName }) => ({ testId: testId!, ...(file && { file }), ...(checkName && { checkName }) }));
}

export function markdown(failures: Failure[], { runId }: { runId?: string } = {}): string {
  if (!failures.length) return `No failing tests found${runId ? ` in run ${runId}` : ''}.\n`;
  const fence = (text: string): string => '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  const items = failures.map((f) => {
    const name = f.testId ? `\`${f.testId}\`` : '_no test named in the log_';
    const where = f.file && f.testId && !f.testId.startsWith(f.file) ? ` in \`${f.file}\`` : '';
    const block = f.detail ? `\n\n${fence(f.detail)}text\n${f.detail}\n${fence(f.detail)}` : '';
    return `- **${f.checkName}**: ${name}${where}${block}`;
  });
  return `## Failing checks${runId ? ` (run ${runId})` : ''}\n\n${items.join('\n\n')}\n`;
}

const USAGE = `usage: ci-failures.ts --repo <owner/repo> --run-id <id> [--format json|markdown|guard] [--pattern <artifact-glob>]...
       ci-failures.ts [--junit-dir <dir>] [--log-file <file>] [--check-name <name>] [--format json|markdown|guard]`;

export function main(argv: string[], deps: { run?: Run; warn?: Warn } = {}): { code: number; out: string } {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' }, 'run-id': { type: 'string' }, format: { type: 'string', default: 'json' },
      'junit-dir': { type: 'string' }, 'log-file': { type: 'string' }, 'check-name': { type: 'string' },
      pattern: { type: 'string', multiple: true }, help: { type: 'boolean' },
    },
  });
  if (values.help) return { code: 0, out: `${USAGE}\n` };
  const offline = values['junit-dir'] || values['log-file'];
  if (!['json', 'markdown', 'guard'].includes(values.format!)) throw new Error('--format must be json, markdown or guard');
  if (!offline && (!/^[\w.-]+\/[\w.-]+$/.test(values.repo ?? '') || !/^\d+$/.test(values['run-id'] ?? ''))) {
    throw new Error(`--repo <owner/repo> and a numeric --run-id are required\n${USAGE}`);
  }
  if (values['junit-dir'] && !statSync(values['junit-dir']).isDirectory()) throw new Error('--junit-dir must be a directory');
  const failures = collect({
    repo: values.repo, runId: values['run-id'], junitDir: values['junit-dir'], logFile: values['log-file'],
    checkName: values['check-name'], patterns: values.pattern ?? [],
  }, deps);
  if (values.format === 'markdown') return { code: 0, out: markdown(failures, { runId: values['run-id'] }) };
  const value = values.format === 'guard' ? guardArgument(failures) : failures;
  return { code: 0, out: `${JSON.stringify(value, null, values.format === 'guard' ? 0 : 2)}\n` };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const { code, out } = main(process.argv.slice(2));
    process.stdout.write(out);
    process.exitCode = code;
  } catch (error) {
    console.error(`ci-failures: ${message(error)}`);
    process.exitCode = 2;
  }
}
