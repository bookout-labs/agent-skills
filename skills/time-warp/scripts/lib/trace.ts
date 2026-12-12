// Gate 2: the expected trace, and the run log that is later compared with it. Each row gives a citation,
// inputs, result, saved fields, effects, the next row, and a stand-in or the gap that prevents one.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { scenarioCheckpoints, stepIds } from './gate1.ts';
import type { Drawing } from './git.ts';
import { drawingChanges, git, isAncestor, openDrawing, resolveCommit, SHA } from './git.ts';
import { fields, isBlank, tableRows, unfilled, withoutFences } from './markdown.ts';
import { listed, plural, Report, UsageError } from './report.ts';

const ROW = /^(#{2,3})\s+(?:Row\s+)?([A-Z]{1,3}\d+[a-z]?)\s*[·:.—-]\s*(.+?)\s*$/;
// Labels the earlier row template used, mapped to the current keys.
const ALIASES: Record<string, string> = { expected_inputs: 'inputs', expected_result: 'result', observable_effects: 'effects', trace_check: 'check', next_step: 'next' };
const REQUIRED = ['drawing', 'inputs', 'result', 'saved_fields', 'effects', 'next', 'check'];
export const STATUSES = ['pass', 'fail-first', 'fail-after-stand-in', 'not-exercised'] as const;
export type Status = (typeof STATUSES)[number];
const isStatus = (value: string): value is Status => (STATUSES as readonly string[]).includes(value);
const ROW_BUDGET = 2500;

export interface TraceRow {
  id: string;
  title: string;
  /** Characters in the row's body, so an oversized trace is visible. */
  size: number;
  /** Row fields by normalized label: drawing, inputs, result, saved_fields, effects, next, stand_in, gap, check. */
  fields: Map<string, string>;
}

export interface Trace {
  rows: TraceRow[];
  head: Map<string, string>;
  final: { present: boolean; body: string; beforeRows: boolean };
}

export interface TraceFacts {
  rows: number;
  kb: number;
  candidate: string | null;
  trace_sha256: string;
  checkpoints: ReturnType<typeof scenarioCheckpoints>;
  uncovered: string[];
  /** Run-log results by status, when a run log was checked. */
  run: Record<Status, number> | null;
}

const read = (file: string, what: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`No ${what} at ${file}.`);
  }
};

export function parseTrace(text: string): Trace {
  const lines = withoutFences(text).split('\n');
  const raw = text.split(/\r?\n/);
  const isHeading = (index: number) => /^#{1,3}\s/.test(lines[index] ?? '');
  const bodyAfter = (index: number): string => {
    let end = index + 1;
    while (end < lines.length && !isHeading(end)) end += 1;
    return raw.slice(index + 1, end).join('\n');
  };
  const marks = lines.flatMap((line, index) => {
    const [, , id, title] = line.match(ROW) ?? [];
    return id && title ? [{ index, id, title }] : [];
  });
  const rows = marks.map((mark): TraceRow => {
    const body = bodyAfter(mark.index);
    return { id: mark.id, title: mark.title, size: body.length, fields: new Map([...fields(withoutFences(body))].map(([label, value]) => [ALIASES[label] ?? label, value])) };
  });
  const first = marks[0]?.index ?? lines.length;
  const final = lines.findIndex((line) => /^#{2,3}\s+Final result\b/i.test(line));
  return {
    rows,
    head: fields(lines.slice(0, Math.min(first, final >= 0 ? final : first)).join('\n')),
    final: { present: final >= 0, body: final >= 0 ? bodyAfter(final).trim() : '', beforeRows: final >= 0 && final < first },
  };
}

function checkCitations(rows: TraceRow[], report: Report<TraceFacts>, drawing: Drawing): void {
  const flows = drawing.text('flows.md');
  const steps = stepIds(flows);
  if (!flows || !steps.ids.size) {
    report.fail('citations', 'the committed drawing defines no step IDs');
    return;
  }
  if (steps.duplicates.length) report.fail('citations', `ambiguous step IDs: ${listed(steps.duplicates)}`);
  const flowLines = flows.split('\n').length;
  const token = new RegExp(`\\b(?:${steps.prefixes.join('|')})-\\d+[a-z]?\\b`, 'g');
  const before = report.fails.length;
  const used = new Set<string>();
  const citedBy = new Map<string, Set<string>>();
  for (const row of rows) {
    const citation = row.fields.get('drawing') ?? '';
    const cited = citation.match(token) ?? [];
    citedBy.set(row.id, new Set(cited));
    const unknown = cited.filter((id) => !steps.ids.has(id));
    cited.forEach((id) => used.add(id));
    if (!cited.length) report.fail('citations', `${row.id}: cites no drawn step (the drawing defines ${listed([...steps.ids], 3)})`);
    if (unknown.length) report.fail('citations', `${row.id}: cites ${listed(unknown)}, which flows.md does not define`);
    for (const [, from, to] of citation.matchAll(/flows\.md:(\d+)(?:-(\d+))?/g)) {
      if (Number(from) < 1 || Number(to ?? from) < Number(from)) report.fail('citations', `${row.id}: invalid flows.md line range`);
      else if (Number(to ?? from) > flowLines) report.fail('citations', `${row.id}: cites flows.md:${to ?? from}, past the file's ${flowLines} lines`);
    }
  }
  // Only the checkpoints chosen in the approved scenario are mandatory. One trace need not cover every flow.
  const checkpoints = scenarioCheckpoints(drawing, steps.ids, report);
  report.facts.checkpoints = checkpoints;
  for (const checkpoint of checkpoints) {
    const coverage = checkpoint.row ? citedBy.get(checkpoint.row) : used;
    const missing = checkpoint.steps.filter((step) => !coverage?.has(step));
    if (checkpoint.preview && checkpoint.row) {
      const fields = rows.find((row) => row.id === checkpoint.row)?.fields;
      const literal = checkpoint.preview.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const phrase = new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'u');
      if (!['result', 'effects'].some((key) => phrase.test(fields?.get(key)?.replace(/\s+/g, ' ') ?? ''))) {
        report.fail('citations', `${checkpoint.name}: Result or Effects must include the preview text “${checkpoint.preview}”`);
      }
    }
    if (missing.length) report.fail('citations', `checkpoint ${checkpoint.name} needs ${listed(missing)} in ${checkpoint.row ? 'row ' + checkpoint.row : 'the trace'}`);
  }
  const idle = [...steps.ids].filter((id) => !used.has(id));
  report.facts.uncovered = idle;
  if (idle.length) report.note('citations', `${plural(idle.length, 'drawn step')} no row exercises (${listed(idle, 8)})`);
  if (report.fails.length === before) report.ok('citations', 'every row cites a step flows.md defines');
}

export interface RunEntry {
  id: string;
  status: string;
  standIn: string;
  actual: string;
  differences: string;
}

export function parseRunLog(text: string): RunEntry[] {
  const entries: RunEntry[] = [];
  for (const { header, cells } of tableRows(text)) {
    const names = header.map((name) => name.toLowerCase());
    const rowAt = names.findIndex((name) => /^row\b/.test(name));
    const statusAt = names.findIndex((name) => /^status\b/.test(name));
    if (rowAt < 0 || statusAt < 0) continue;
    const cell = (pattern: RegExp) => (cells[names.findIndex((name) => pattern.test(name))] ?? '').trim();
    entries.push({
      id: (cells[rowAt] ?? '').replace(/[`*]/g, '').trim().split(/\s/)[0] ?? '',
      status: (cells[statusAt] ?? '').replace(/[`*]/g, '').trim().toLowerCase(),
      standIn: cell(/stand-in/),
      actual: cell(/^actual\b/),
      differences: cell(/^input differences\b/),
    });
  }
  return entries;
}

// Generate empty cells. A copied example or an untouched row cannot certify a run.
function startRun(rows: TraceRow[], report: Report<TraceFacts>, path: string): void {
  const lines = [
    '# Scenario run', '',
    `- candidate: ${report.facts.candidate}`,
    `- trace_sha256: ${report.facts.trace_sha256}`, '',
    '| Row | Actual and evidence | Input differences | Status | Stand-in applied and what was left over |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(({ id }) => `| ${id} | | | | |`), '',
  ];
  try {
    writeFileSync(path, lines.join('\n'), { flag: 'wx' });
    report.ok('run', `created ${path} for ${report.facts.candidate}. Record observations before checking --run`);
  } catch (error) {
    report.fail('run', `cannot create ${path}: ${error instanceof Error ? error.message : error}`);
  }
}

function checkRun(rows: TraceRow[], report: Report<TraceFacts>, runFile: string, unaided: boolean): void {
  const log = read(runFile, 'run log');
  const meta = fields(withoutFences(log));
  for (const key of ['candidate', 'trace_sha256'] as const) {
    if (report.facts.candidate && meta.get(key) !== report.facts[key]) {
      report.fail('run', `missing or stale ${key}. Use --start-log for this build and trace, then run it again`);
    }
  }
  const entries = parseRunLog(log);
  if (!entries.length) {
    report.fail('run', `${runFile}: no table with Row and Status columns`);
    return;
  }
  const before = report.fails.length;
  const ids = new Set(rows.map((row) => row.id));
  const seen = new Map<string, number>();
  for (const entry of entries) seen.set(entry.id, (seen.get(entry.id) ?? 0) + 1);
  const absent = rows.filter((row) => !seen.has(row.id)).map((row) => row.id);
  const repeated = [...seen].filter(([, count]) => count > 1).map(([id]) => id);
  const stray = [...seen.keys()].filter((id) => !ids.has(id));
  if (absent.length) report.fail('run', `no result for ${listed(absent)}`);
  if (repeated.length) report.fail('run', `more than one result for ${listed(repeated)}`);
  if (stray.length) report.fail('run', `results for rows the trace does not have: ${listed(stray)}`);
  if (!absent.length && !repeated.length && !stray.length && entries.some(({ id }, index) => id !== rows[index]?.id)) {
    report.fail('run', 'results must follow the row order of the trace');
  }
  const unknown = entries.filter((entry) => !isStatus(entry.status));
  if (unknown.length) report.fail('run', `status must be ${STATUSES.join(', ')}: ${listed(unknown.map((entry) => `${entry.id} is ${JSON.stringify(entry.status)}`), 4)}`);
  const none = (value: string) => /^none\.?$/i.test(value.replace(/[`*]/g, '').trim());
  const byId = new Map(rows.map((row) => [row.id, row]));
  let substituted = false;
  for (const { id, status, standIn, actual, differences } of entries) {
    if (!isStatus(status) || !ids.has(id)) continue;
    if (isBlank(actual) || none(actual)) report.fail('run', `${id}: record the observation and evidence, or why the row was unreachable`);
    if (isBlank(differences)) report.fail('run', `${id}: record input differences or write none`);
    if (unaided && !none(differences)) report.fail('run', `${id}: an unaided run requires the original inputs`);
    if (!status.startsWith('fail')) {
      if (!none(standIn)) report.fail('run', `${id}: ${status} cannot apply a stand-in. Write none if no aid was used`);
      continue;
    }
    if (status === 'fail-after-stand-in' && (!substituted || none(differences))) {
      report.fail('run', `${id}: fail-after-stand-in requires an earlier substitution and the changed input`);
    }
    if (status === 'fail-first' && !none(differences)) report.fail('run', `${id}: fail-first requires matching inputs`);
    if (!isBlank(byId.get(id)?.fields.get('gap'))) {
      if (!/^gap\b/i.test(standIn)) report.fail('run', `${id}: no stand-in is authorized. Write gap and leave dependent rows unexercised`);
    } else if (isBlank(standIn) || none(standIn) || /^gap\b/i.test(standIn)) {
      report.fail('run', `a failed row records the stand-in applied and what was left over: ${id}`);
    } else substituted = true;
  }
  const tally: Record<Status, number> = { pass: 0, 'fail-first': 0, 'fail-after-stand-in': 0, 'not-exercised': 0 };
  for (const entry of entries) if (isStatus(entry.status)) tally[entry.status] += 1;
  report.facts.run = tally;
  const aided = entries.filter((entry) => isStatus(entry.status) && entry.status !== 'pass');
  if (unaided && aided.length) report.fail('run', `not unaided: ${listed(aided.map((entry) => `${entry.id} ${entry.status}`), 6)}`);
  if (report.fails.length === before) {
    if (aided.length) report.note('run', 'diagnostic log only. A complete record of failures is not a successful build');
    report.ok('run', `${STATUSES.map((status) => `${tally[status]} ${status}`).join(', ')}${unaided ? ' · unaided' : ''}`);
  }
}

interface TraceOptions {
  drawing?: string;
  at?: string;
  startLog?: string;
  run?: string;
  unaided?: boolean;
}

export function checkTrace(file: string, { drawing, at, startLog, run, unaided = false }: TraceOptions = {}): Report<TraceFacts> {
  if (startLog && (run || unaided)) throw new UsageError('Use --start-log before the run, then --run separately.');
  const text = read(file, 'expected trace');
  const { rows, head, final } = parseTrace(text);
  const report = new Report<TraceFacts>('check-trace', file, {
    rows: rows.length, kb: Math.round(text.length / 1024), run: null, candidate: null,
    trace_sha256: createHash('sha256').update(text).digest('hex'), checkpoints: [], uncovered: [],
  });
  if (unaided && !run) report.fail('run', '--unaided requires --run <log>');
  if (!drawing && (startLog || unaided || at)) report.fail('run', 'supply --drawing <dir> to verify the drawing commit and candidate');
  else if (!drawing) report.note('run', 'format only. Supply --drawing to verify citations and bind runs to HEAD');
  const before = report.fails.length;

  const sha = (head.get('drawing_sha') ?? '').replace(/`/g, '');
  if (at && at !== sha) report.fail('trace', 'drawing_sha differs from --at. Use the full 40-hex approved commit');
  if (!SHA.test(sha)) report.fail('trace', 'the header needs `- drawing_sha: <40-hex approved commit>`');
  if (unfilled(text).length) report.fail('trace', 'fill or remove every template slot before running');
  if (!final.present || isBlank(final.body)) report.fail('trace', 'no "## Final result" section: write the terminal state first, then work backward');
  else if (!final.beforeRows) report.fail('trace', '"## Final result" comes before the rows, because it is written first');
  if (!rows.length) {
    report.fail('trace', 'no rows: head each one `## Row S01 · <step>`');
    return report;
  }
  const ids = rows.map((row) => row.id);
  const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (twice.length) report.fail('trace', `row IDs repeat: ${listed([...new Set(twice)])}`);

  rows.forEach((row, index) => {
    const missing = REQUIRED.filter((key) => isBlank(row.fields.get(key)));
    if (missing.length) report.fail('rows', `${row.id}: missing ${listed(missing.map((key) => key.replace('_', ' ')))}`);
    const standIn = !isBlank(row.fields.get('stand_in'));
    const gap = !isBlank(row.fields.get('gap'));
    if (standIn === gap) report.fail('rows', `${row.id}: give a stand-in or name the gap that prevents one, not ${standIn ? 'both' : 'neither'}`);
    const check = row.fields.get('check') ?? '';
    const settled = check.replace(/[`*]/g, '').trim();
    const correction = settled.match(/^corrected:\s*(.+)$/i)?.[1];
    if (!isBlank(check) && !/^agree\.?$/i.test(settled) && isBlank(correction)) {
      report.fail('rows', `${row.id}: the checker has not settled it (check reads ${JSON.stringify(check.slice(0, 40))}; it starts with agree or corrected)`);
    }
    const next = (row.fields.get('next') ?? '').replace(/[`*.]/g, '').trim().split(/\s/)[0] ?? '';
    if (!isBlank(next)) {
      const last = index === rows.length - 1;
      const following = ids[index + 1];
      if (next.toLowerCase() === 'end' ? !last : !ids.includes(next)) report.fail('rows', `${row.id}: next is ${JSON.stringify(next)}; it names a later row, and only the last row ends`);
      else if (last && next.toLowerCase() !== 'end') report.fail('rows', `${row.id}: the last row's next is end`);
      else if (!last && next !== following) report.fail('rows', `${row.id}: next is ${next}, but the following row is ${following}; rows are listed in run order`);
    }
  });
  const heavy = rows.filter((row) => row.size > ROW_BUDGET);
  if (heavy.length) report.note('rows', `${plural(heavy.length, 'row')} over ${ROW_BUDGET} characters (${listed(heavy.map((row) => row.id), 6)}); every later worker reads all of it, so move shared setup to the Fixture section`);
  if (report.fails.length === before) report.ok('rows', `${plural(rows.length, 'row')}: cited, typed, settled by the checker, each with a stand-in or gap`);

  if (drawing && SHA.test(sha)) {
    const approved = openDrawing(drawing, sha);
    checkCitations(rows, report, approved);
    if (run || startLog) {
      const root = approved.root;
      if (!root) throw new UsageError('A committed drawing is required for a run.');
      const candidate = resolveCommit(root, 'HEAD');
      if (!candidate || !isAncestor(root, sha, candidate)) report.fail('run', 'HEAD does not include this drawing commit');
      else {
        // Include staged changes and staged edits cancelled by an unstaged edit.
        const dirty = git(root, ['status', '--porcelain', '-z', '--untracked-files=no', '--ignore-submodules=none']);
        if (dirty.status !== 0 || dirty.stdout) report.fail('run', 'cannot confirm a clean candidate. Check for uncommitted changes to tracked files before recording or accepting a run');
        const drift = drawingChanges(approved, candidate);
        if (drift.length) report.fail('run', `drawing changed since approval: ${listed(drift)}`);
        report.facts.candidate = candidate;
      }
    }
  }
  if (startLog && report.passed) startRun(rows, report, startLog);
  if (run) checkRun(rows, report, run, unaided);
  return report;
}
