// Gate 2: the expected trace and the run log compared with it.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { checkTrace, parseRunLog, parseTrace, STATUSES } from '../scripts/lib/trace.ts';
import { assertFail, assertNote, assertOnlyFail, assertPass, makeRepo } from './helpers.ts';
import type { DrawingFixture, Repo } from './helpers.ts';

let repo: Repo;
let SHA: string;
let drawing: DrawingFixture;
let count = 0;
before(() => {
  repo = makeRepo();
  drawing = repo.drawing();
  SHA = repo.commit('agree to drawing');
});
after(() => repo.remove());


/** One trace row as a test writes it: field labels to values, where undefined leaves the line out. */
interface RowSpec {
  id: string;
  title: string;
  fields: Record<string, string | undefined>;
}

const row = (id: string, title: string, fields: RowSpec['fields'] = {}): RowSpec => ({
  id,
  title,
  fields: {
    Drawing: 'DN-1, flows.md:3',
    Inputs: 'note text "Call the landlord", a string',
    Result: 'saved',
    'Saved fields': 'text is the note text. saved_at is a timestamp.',
    Effects: 'the deal shows one note',
    Next: 'end',
    'Stand-in': 'insert the note row with the scenario text',
    Check: 'agree',
    ...fields,
  },
});
const goodRows = (): [RowSpec, RowSpec, ...RowSpec[]] => [
  row('S01', 'Partner saves a note', { Next: 'S02' }),
  row('S02', 'Note appears on the deal', { Drawing: 'DN-2', 'Saved fields': 'None', 'Stand-in': undefined, Gap: 'nothing later depends on it', Next: 'end' }),
];

interface TraceOptions {
  head?: string[];
  final?: string | null;
  finalLast?: boolean;
}

function traceText(rows: RowSpec[] = goodRows(), { head = [`- drawing_sha: ${SHA}`, '- scenario: one partner, one deal, one note'], final = 'One note shows on the deal.', finalLast = false }: TraceOptions = {}): string {
  const finalBlock = final === null ? [] : ['## Final result', '', final, ''];
  const body = rows.flatMap((item) => [
    `## Row ${item.id} · ${item.title}`,
    '',
    ...Object.entries(item.fields).filter(([, value]) => value !== undefined).map(([label, value]) => `- **${label}** ${value}`),
    '',
  ]);
  return ['# Expected trace · deal notes', '', ...head, '', ...(finalLast ? [] : finalBlock), ...body, ...(finalLast ? finalBlock : [])].join('\n');
}

function file(name: string, text: string): string {
  count += 1;
  const path = join(repo.root, `${count}-${name}`);
  writeFileSync(path, text);
  return path;
}

type Options = Parameters<typeof checkTrace>[1];
const check = (text: string, options?: Options) => checkTrace(file('trace.md', text), options);
const changed = (change: (rows: ReturnType<typeof goodRows>) => void, options?: Options) => {
  const rows = goodRows();
  change(rows);
  return check(traceText(rows), options);
};

describe('a complete trace', () => {
  test('passes', () => {
    const report = check(traceText());
    assertPass(report);
    assert.equal(report.facts.rows, 2);
    assert.match(report.render(), /2 rows: cited, typed, settled by the checker, each with a stand-in or gap/);
  });

  test('resolves every citation against the drawing', () => {
    const report = check(traceText(), { drawing: drawing.path });
    assertPass(report);
    assert.match(report.render(), /every row cites a step flows\.md defines/);
  });

  test('reads the labels the earlier row template used', () => {
    const { Inputs, Result, Effects, Check, Next, ...rest } = row('S01', 'Partner saves a note').fields;
    const legacy: RowSpec = { id: 'S01', title: 'Partner saves a note', fields: { ...rest, 'Expected inputs': Inputs, 'Expected result': Result, 'Observable effects': Effects, 'Next step': Next, 'Trace check': Check } };
    assertPass(check(traceText([legacy])));
  });

  test('parses rows, header and the final result', () => {
    const parsed = parseTrace(traceText());
    assert.deepEqual(parsed.rows.map((item) => [item.id, item.title, item.fields.get('next')]), [['S01', 'Partner saves a note', 'S02'], ['S02', 'Note appears on the deal', 'end']]);
    assert.equal(parsed.rows[1]?.fields.get('gap'), 'nothing later depends on it');
    assert.equal(parsed.head.get('drawing_sha'), SHA);
    assert.deepEqual(parsed.final, { present: true, body: 'One note shows on the deal.', beforeRows: true });
  });

  test('a row heading inside a code fence is not a row', () => {
    const parsed = parseTrace(`${traceText()}\n\`\`\`text\n## Row S09 · Example\n\`\`\`\n`);
    assert.equal(parsed.rows.length, 2);
  });
});

describe('a trace that is not ready to run', () => {
  test('no drawing commit in the header', () => {
    assertOnlyFail(check(traceText(goodRows(), { head: ['- scenario: one note'] })), 'trace', /the header needs `- drawing_sha: <40-hex approved commit>`/);
  });

  test('no final result', () => {
    assertOnlyFail(check(traceText(goodRows(), { final: null })), 'trace', /no "## Final result" section: write the terminal state first/);
  });

  test('a final result written after the rows', () => {
    assertOnlyFail(check(traceText(goodRows(), { finalLast: true })), 'trace', /"## Final result" comes before the rows/);
  });

  test('no rows', () => {
    assertFail(check(traceText([])), 'trace', /no rows: head each one `## Row S01 · <step>`/);
  });

  test('a repeated row ID', () => {
    assertFail(changed((rows) => { rows[1].id = 'S01'; rows[0].fields.Next = 'S01'; }), 'trace', /row IDs repeat: S01/);
  });

  test('a row missing a field names the field', () => {
    assertOnlyFail(changed((rows) => { delete rows[0].fields['Saved fields']; delete rows[0].fields.Effects; }), 'rows', /S01: missing saved fields, effects/);
  });

  test('a field still holding its template slot counts as missing', () => {
    assertFail(changed((rows) => { rows[0].fields.Inputs = '{{fill: values, types and identities this step reads}}'; }), 'rows', /S01: missing inputs/);
  });

  test('a row with neither a stand-in nor a gap', () => {
    assertOnlyFail(changed((rows) => { delete rows[0].fields['Stand-in']; }), 'rows', /S01: give a stand-in or name the gap that prevents one, not neither/);
  });

  test('a row with both a stand-in and a gap', () => {
    assertOnlyFail(changed((rows) => { rows[0].fields.Gap = 'also a gap'; }), 'rows', /S01: give a stand-in or name the gap that prevents one, not both/);
  });

  test('a row the checker has not settled', () => {
    assertOnlyFail(changed((rows) => { rows[1].fields.Check = 'disagree: DN-2 says oldest first'; }), 'rows', /S02: the checker has not settled it/);
    assertFail(changed((rows) => { rows[1].fields.Check = 'pending'; }), 'rows', /S02: missing check/);
  });

  test('a corrected row is settled', () => {
    assertPass(changed((rows) => { rows[1].fields.Check = 'corrected: newest first, per DN-2'; }));
  });

  test('a next step that names no row', () => {
    assertOnlyFail(changed((rows) => { rows[0].fields.Next = 'S07'; }), 'rows', /S01: next is "S07"; it names a later row/);
  });

  test('a last row that does not end, and an earlier row that does', () => {
    assertFail(changed((rows) => { rows[1].fields.Next = 'S01'; }), 'rows', /S02: the last row's next is end/);
    assertFail(changed((rows) => { rows[0].fields.Next = 'end'; }), 'rows', /S01: next is "end"; it names a later row, and only the last row ends/);
  });

  test('rows must follow one executable chain', () => {
    const report = changed((rows) => {
      rows.splice(1, 0, row('S03', 'Count updates', { Next: 'S02' }));
      rows[0].fields.Next = 'S02';
    });
    assertFail(report, 'rows', /S01: next is S02, but the following row is S03/);
  });

  test('cycles and unresolved checker comments cannot pass', () => {
    assertFail(changed((rows) => { rows[0].fields.Next = 'S01'; }), 'rows', /S01/);
    for (const value of ['agree pending review', 'corrected:', 'corrected: TODO']) {
      assertFail(changed((rows) => { rows[0].fields.Check = value; }), 'rows', /not settled/);
    }
  });

  test('a row far over budget is a note, not a failure', () => {
    const report = changed((rows) => { rows[0].fields.Inputs = 'x'.repeat(3000); });
    assertPass(report);
    assertNote(report, 'rows', /1 row over 2500 characters \(S01\)/);
  });

  test('a missing trace file is a usage error', () => {
    assert.throws(() => checkTrace(join(repo.root, 'nope.md')), /No expected trace at/);
  });
});

describe('citations', () => {
  test('a row that cites no drawn step', () => {
    assertOnlyFail(changed((rows) => { rows[0].fields.Drawing = 'the save step'; }, { drawing: drawing.path }), 'citations', /S01: cites no drawn step \(the drawing defines DN-1, DN-2\)/);
  });

  test('a row that cites a step the drawing does not define', () => {
    assertOnlyFail(changed((rows) => { rows[0].fields.Drawing = 'DN-7'; }, { drawing: drawing.path }), 'citations', /S01: cites DN-7, which flows\.md does not define/);
  });

  test('a line citation past the end of flows.md', () => {
    assertFail(changed((rows) => { rows[0].fields.Drawing = 'DN-1, flows.md:900'; }, { drawing: drawing.path }), 'citations', /S01: cites flows\.md:900, past the file's \d+ lines/);
  });

  test('checks the approved commit and the required scenario checkpoints', () => {
    assertFail(check(traceText(), { drawing: drawing.path, at: repo.base }), 'trace', /drawing_sha/);
    const other = repo.drawing({ files: (files) => { files['verification.md'] += '| Reopened | DN-2 | newest first |\n'; } });
    const commit = repo.commit('require both steps');
    const partial = traceText([row('S01', 'Save')], { head: [`- drawing_sha: ${commit}`] });
    assertFail(check(partial, { drawing: other.path }), 'citations', /checkpoint.*DN-2/i);
    repo.write({ [drawing.dir + '/flows.md']: '## DN-9 Later revision\n' });
    assertPass(check(traceText(), { drawing: drawing.path }));
    assertFail(changed((rows) => { rows[0].fields.Drawing = 'DN-9'; }, { drawing: drawing.path }), 'citations', /DN-9/);
    repo.write({ [drawing.dir + '/flows.md']: drawing.files['flows.md'] });
  });

  test('the successful row cannot cover a required refusal for the very same step', () => {
    const plan = repo.drawing({ files: (files) => {
      files['verification.md'] += '| S03 | DN-1 | blank note refused |\n';
    } });
    const commit = repo.commit('approve two cases for one step');
    const options = { drawing: plan.path };
    const header = { head: [`- drawing_sha: ${commit}`] };
    assertFail(check(traceText(goodRows(), header), options), 'citations', /S03.*DN-1/);
    const rows = goodRows();
    rows[1].fields.Next = 'S03';
    rows.push(row('S03', 'Blank note refused', { Inputs: 'blank', Result: 'refused', 'Saved fields': 'None', Effects: 'count unchanged' }));
    assertPass(check(traceText(rows, header), options));
    rows[2].fields.Drawing = 'DN-2';
    assertFail(check(traceText(rows, header), options), 'citations', /S03.*DN-1/);
  });

  test('the prediction carries the same concrete example as the owner picture', () => {
    const plan = repo.drawing({ files: (files) => {
      files['verification.md'] = '| Checkpoint | Step | Preview text |\n| --- | --- | --- |\n| S02 | DN-2 | 3 of 3 |';
      files['index.html'] = files['index.html'].replace(/<span data-checkpoint="S02">.*?<\/span>/, '<span data-checkpoint="S02">3 of 3</span>');
    } });
    const header = { head: [`- drawing_sha: ${repo.commit('approve count')}`] };
    const rows = goodRows();
    const checkCount = (value: string) => {
      rows[1].fields.Effects = `coverage shows ${value}.`;
      return check(traceText(rows, header), { drawing: plan.path });
    };
    assertFail(checkCount('2 of 2'), 'citations', /S02.*3 of 3/);
    assertFail(checkCount('3 of 30'), 'citations', /S02.*3 of 3/);
    assertPass(checkCount('3 of 3'));
  });

  test('a drawn step no row exercises is a note', () => {
    const report = changed((rows) => { rows.pop(); rows[0].fields.Next = 'end'; }, { drawing: drawing.path });
    assertPass(report);
    assertNote(report, 'citations', /1 drawn step no row exercises \(DN-2\)/);
  });

});

describe('the run log', () => {
  const log = (rows: string[]) => file('run.md', ['# Run 1', '', '| Row | Actual and evidence | Input differences | Status | Stand-in applied and what was left over |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n'));
  function run(rows: string[], options: Options = {}) {
    if (!options.unaided) return check(traceText(), { run: log(rows), ...options });
    const blank = join(repo.root, `blank-${++count}.md`);
    assertPass(check(traceText(), { drawing: drawing.path, startLog: blank }));
    const filled = readFileSync(blank, 'utf8').replace(/^\| S01 [^]*$/m, rows.join('\n'));
    return check(traceText(), { drawing: drawing.path, run: file('run.md', filled), ...options });
  }
  const first = '| S01 | saved, row 1 | none | pass | none |';
  const second = '| S02 | listed | none | pass | none |';
  const PASS = [first, second];

  test('an unaided run requires a separate log of observations against the integrated checkout', () => {
    assertFail(check(traceText(), { unaided: true }), 'run', /--run/);
    assertFail(check(traceText(), { unaided: true, run: log(PASS) }), 'run', /--drawing/);
    assertFail(check(traceText(), { unaided: true, drawing: drawing.path, run: log(PASS) }), 'run', /candidate/);
    for (const entry of [
      '| S01 | saved | none | pass | inserted row |',
      '| S01 | saved | wrong account | pass | none |',
      '| S01 | none | none | pass | none |',
      '| S01 | | none | pass | none |',
      '| S01 | TBD | none | pass | none |',
      '| S01 | saved | | pass | |',
    ]) assertFail(run([entry, second], { unaided: true }), 'run', /S01/);
    assertFail(run([second, first]), 'run', /order/);
  });

  test('unstaged and staged code cannot masquerade as the candidate', () => {
    const opts = { drawing: drawing.path, at: SHA };
    const blank = join(repo.root, 'clean.md');
    assertPass(check(traceText(), { ...opts, startLog: blank }));
    const run = file('passing.md', readFileSync(blank, 'utf8').replace(/^\| S01 [^]*$/m, PASS.join('\n')));
    try {
      repo.write({ 'src/notes.ts': 'local work' });
      assertFail(check(traceText(), { ...opts, startLog: blank + '.other' }), 'run', /uncommitted/);
      repo.git('add', 'src/notes.ts');
      assertFail(check(traceText(), { ...opts, run, unaided: true }), 'run', /uncommitted/);
    } finally {
      repo.git('restore', '--source=HEAD', '--staged', '--worktree', 'src/notes.ts');
    }
  });

  test('a generated log starts blank, cannot be overwritten, and expires on trace or HEAD changes', () => {
    const blank = join(repo.root, 'locked.md');
    const opts = { drawing: drawing.path, at: SHA };
    assertPass(check(traceText(), { ...opts, startLog: blank }));
    assertFail(check(traceText(), { ...opts, startLog: blank }), 'run', /exists/);
    assertFail(check(traceText(), { ...opts, run: blank }), 'run', /S01/);
    const log = readFileSync(blank, 'utf8').replace(/^\| S01 [^]*$/m, PASS.join('\n'));
    const filled = file('filled.md', log);
    assertPass(check(traceText(), { ...opts, run: filled, unaided: true }));
    assertFail(check(traceText().replace('One note shows', 'No note shows'), { ...opts, run: filled }), 'run', /trace_sha256/);
    repo.write({ 'src/change.ts': 'changed' });
    repo.commit('later candidate');
    assertFail(check(traceText(), { ...opts, run: filled, unaided: true }), 'run', /candidate/);
  });

  test('failures with no safe stand-in can be recorded as a gap', () => {
    assertPass(run([first, '| S02 | list is empty | none | fail-first | gap |']));
    assertFail(run(['| S01 | response missing | none | fail-after-stand-in | inserted |', second]), 'run', /input/i);
    assertFail(run([first, '| S02 | list is empty | none | fail-first | changed data |']), 'run', /gap/i);
  });

  test('a clean run passes, and passes unaided', () => {
    const report = run(PASS, { unaided: true });
    assertPass(report);
    assert.deepEqual(report.facts.run, { pass: 2, 'fail-first': 0, 'fail-after-stand-in': 0, 'not-exercised': 0 });
    assert.match(report.render(), /2 pass, 0 fail-first, 0 fail-after-stand-in, 0 not-exercised · unaided/);
  });

  test('a run with a stand-in passes as a first run and fails as the unaided rerun', () => {
    const rows = ['| S01 | refused empty_note | none | fail-first | inserted the note row; nothing left over |', second];
    assertPass(run(rows));
    assertOnlyFail(run(rows, { unaided: true }), 'run', /not unaided: S01 fail-first/);
  });

  test('a status outside the four fails', () => {
    for (const status of ['PASS WITH NOTE', 'Pass, first', 'STAND-IN', 'ok']) {
      assertFail(run([`| S01 | saved | none | ${status} | none |`, second]), 'run', /status must be pass, fail-first, fail-after-stand-in, not-exercised: S01 is/);
    }
    assert.deepEqual(STATUSES, ['pass', 'fail-first', 'fail-after-stand-in', 'not-exercised']);
  });

  test('a row with no result fails', () => {
    assertOnlyFail(run([first]), 'run', /no result for S02/);
  });

  test('a row with two results fails', () => {
    assertFail(run([...PASS, first]), 'run', /more than one result for S01/);
  });

  test('a result for a row the trace does not have fails', () => {
    assertFail(run([...PASS, '| S09 | extra | none | pass | none |']), 'run', /results for rows the trace does not have: S09/);
  });

  test('a failed row with no stand-in recorded fails', () => {
    for (const standIn of ['', 'none', 'TBD']) {
      assertOnlyFail(run([`| S01 | refused | none | fail-first | ${standIn} |`, second]), 'run', /a failed row records the stand-in applied and what was left over: S01/);
    }
  });

  test('a not-exercised row is not unaided', () => {
    assertFail(run([first, '| S02 | not reached | none | not-exercised | none |'], { unaided: true }), 'run', /not unaided: S02 not-exercised/);
  });

  test('a log with no Row and Status table fails', () => {
    assertFail(check(traceText(), { run: file('run.md', '# Run 1\n\nEverything passed.\n') }), 'run', /no table with Row and Status columns/);
  });

  test('status is read with code marks and bold removed', () => {
    assert.deepEqual(parseRunLog('| Row | Status | Stand-in applied |\n| --- | --- | --- |\n| `S01` | **pass** | none |\n| S02 extra words | `fail-first` | put the row back |\n'), [
      { id: 'S01', status: 'pass', standIn: 'none', actual: '', differences: '' },
      { id: 'S02', status: 'fail-first', standIn: 'put the row back', actual: '', differences: '' },
    ]);
  });
});
