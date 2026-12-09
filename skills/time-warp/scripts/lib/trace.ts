// Gate 2: the expected trace, and the run log that is later compared with it. Each row gives a citation,
// inputs, result, saved fields, effects, the next row, and a stand-in or the gap that prevents one.

import { readFileSync } from 'node:fs';
import { stepIds } from './gate1.ts';
import { openDrawing, SHA } from './git.ts';
import { fields, isBlank, tableRows, withoutFences } from './markdown.ts';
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
    return { id: mark.id, title: mark.title, size: body.length, fields: new Map([...fields(body)].map(([label, value]) => [ALIASES[label] ?? label, value])) };
  });
  const first = marks[0]?.index ?? lines.length;
  const final = lines.findIndex((line) => /^#{2,3}\s+Final result\b/i.test(line));
  return {
    rows,
    head: fields(raw.slice(0, Math.min(first, final >= 0 ? final : first)).join('\n')),
    final: { present: final >= 0, body: final >= 0 ? bodyAfter(final).trim() : '', beforeRows: final >= 0 && final < first },
  };
}

function checkCitations(rows: TraceRow[], report: Report, drawingDir: string): void {
  const flows = openDrawing(drawingDir).text('flows.md');
  const steps = stepIds(flows);
  if (!flows || !steps.ids.size) {
    report.note('citations', 'the drawing defines no step IDs, so citations were not resolved');
    return;
  }
  const flowLines = flows.split('\n').length;
  const token = new RegExp(`\\b(?:${steps.prefixes.join('|')})-\\d+[a-z]?\\b`, 'g');
  const before = report.fails.length;
  const used = new Set<string>();
  for (const row of rows) {
    const citation = row.fields.get('drawing') ?? '';
    const cited = citation.match(token) ?? [];
    const unknown = cited.filter((id) => !steps.ids.has(id));
    cited.forEach((id) => used.add(id));
    if (!cited.length) report.fail('citations', `${row.id}: cites no drawn step (the drawing defines ${listed([...steps.ids], 3)})`);
    if (unknown.length) report.fail('citations', `${row.id}: cites ${listed(unknown)}, which flows.md does not define`);
    for (const [, from, to] of citation.matchAll(/flows\.md:(\d+)(?:-(\d+))?/g)) {
      if (Number(to ?? from) > flowLines) report.fail('citations', `${row.id}: cites flows.md:${to ?? from}, past the file's ${flowLines} lines`);
    }
  }
  const idle = [...steps.ids].filter((id) => !used.has(id));
  if (idle.length) report.note('citations', `${plural(idle.length, 'drawn step')} no row exercises (${listed(idle, 8)})`);
  if (report.fails.length === before) report.ok('citations', 'every row cites a step flows.md defines');
}

export interface RunEntry {
  id: string;
  status: string;
  standIn: string;
}

export function parseRunLog(text: string): RunEntry[] {
  const entries: RunEntry[] = [];
  for (const { header, cells } of tableRows(text)) {
    const names = header.map((name) => name.toLowerCase());
    const rowAt = names.findIndex((name) => /^row\b/.test(name));
    const statusAt = names.findIndex((name) => /^status\b/.test(name));
    if (rowAt < 0 || statusAt < 0) continue;
    const standInAt = names.findIndex((name) => name.includes('stand-in'));
    entries.push({
      id: (cells[rowAt] ?? '').replace(/[`*]/g, '').trim().split(/\s/)[0] ?? '',
      status: (cells[statusAt] ?? '').replace(/[`*]/g, '').trim().toLowerCase(),
      standIn: (cells[standInAt] ?? '').trim(),
    });
  }
  return entries;
}

function checkRun(rows: TraceRow[], report: Report<TraceFacts>, runFile: string, unaided: boolean): void {
  const entries = parseRunLog(read(runFile, 'run log'));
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
  const unknown = entries.filter((entry) => !isStatus(entry.status));
  if (unknown.length) report.fail('run', `status must be ${STATUSES.join(', ')}: ${listed(unknown.map((entry) => `${entry.id} is ${JSON.stringify(entry.status)}`), 4)}`);
  const bare = entries.filter((entry) => entry.status.startsWith('fail') && (isBlank(entry.standIn) || /^none\.?$/i.test(entry.standIn)));
  if (bare.length) report.fail('run', `a failed row records the stand-in applied and what was left over: ${listed(bare.map((entry) => entry.id))}`);
  const tally: Record<Status, number> = { pass: 0, 'fail-first': 0, 'fail-after-stand-in': 0, 'not-exercised': 0 };
  for (const entry of entries) if (isStatus(entry.status)) tally[entry.status] += 1;
  report.facts.run = tally;
  const aided = entries.filter((entry) => isStatus(entry.status) && entry.status !== 'pass');
  if (unaided && aided.length) report.fail('run', `not unaided: ${listed(aided.map((entry) => `${entry.id} ${entry.status}`), 6)}`);
  if (report.fails.length === before) {
    report.ok('run', `${STATUSES.map((status) => `${tally[status]} ${status}`).join(', ')}${unaided ? ' · unaided' : ''}`);
  }
}

export function checkTrace(file: string, { drawing, run, unaided = false }: { drawing?: string; run?: string; unaided?: boolean } = {}): Report<TraceFacts> {
  const text = read(file, 'expected trace');
  const { rows, head, final } = parseTrace(text);
  const report = new Report<TraceFacts>('check-trace', file, { rows: rows.length, kb: Math.round(text.length / 1024), run: null });
  const before = report.fails.length;

  if (!SHA.test((head.get('drawing_sha') ?? '').replace(/`/g, ''))) report.fail('trace', 'the header needs `- drawing_sha: <40-hex approved commit>`');
  if (!final.present || !final.body) report.fail('trace', 'no "## Final result" section: write the terminal state first, then work backward');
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
    if (!isBlank(check) && !/^\W*(?:agree|corrected)\b/i.test(check)) {
      report.fail('rows', `${row.id}: the checker has not settled it (check reads ${JSON.stringify(check.slice(0, 40))}; it starts with agree or corrected)`);
    }
    const next = (row.fields.get('next') ?? '').replace(/[`*.]/g, '').trim().split(/\s/)[0] ?? '';
    if (!isBlank(next)) {
      const last = index === rows.length - 1;
      const following = ids[index + 1];
      if (next.toLowerCase() === 'end' ? !last : !ids.includes(next)) report.fail('rows', `${row.id}: next is ${JSON.stringify(next)}; it names a later row, and only the last row ends`);
      else if (last && next.toLowerCase() !== 'end') report.fail('rows', `${row.id}: the last row's next is end`);
      else if (!last && next !== following) report.note('rows', `${row.id}: next is ${next}, but the following row is ${following}; rows are listed in run order`);
    }
  });
  const heavy = rows.filter((row) => row.size > ROW_BUDGET);
  if (heavy.length) report.note('rows', `${plural(heavy.length, 'row')} over ${ROW_BUDGET} characters (${listed(heavy.map((row) => row.id), 6)}); every later worker reads all of it, so move shared setup to the Fixture section`);
  if (report.fails.length === before) report.ok('rows', `${plural(rows.length, 'row')}: cited, typed, settled by the checker, each with a stand-in or gap`);

  if (drawing) checkCitations(rows, report, drawing);
  if (run) checkRun(rows, report, run, unaided);
  return report;
}
