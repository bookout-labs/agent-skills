// The build plan: lanes that cannot collide, slices in an order that can run.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { isRelativePath, readPlan } from '../scripts/lib/plan.ts';
import type { Plan, Slice } from '../scripts/lib/plan.ts';
import { assertFail, assertNote, assertOnlyFail, assertPass, gate1, makeRepo } from './helpers.ts';
import type { Repo } from './helpers.ts';

let repo: Repo;
before(() => { repo = makeRepo(); });
after(() => repo.remove());

const withPlan = (change: (plan: Plan) => void) => gate1(repo.drawing({ spec: (spec) => change(spec.plan) }));
const slice = (title: string, lane: string, overrides: Partial<Slice> = {}): Slice => ({ title, lane, steps: ['DN-2'], files: [`src/${title.toLowerCase().replace(/\W+/g, '-')}.ts`], depends_on: [], ...overrides });

describe('a plan that can run', () => {
  test('passes and reports slices and lanes', () => {
    const report = gate1(repo.drawing());
    assertPass(report);
    assert.match(report.render(), /2 slices in 2 lanes: one lane per file, dependencies in order, every step drawn/);
    assert.deepEqual([report.facts.slices, report.facts.lanes], [2, 2]);
  });

  test('two slices of one lane may write the same file', () => {
    const report = withPlan((plan) => { plan.slices.push(slice('Count the notes', 'lane-a', { files: ['src/save.ts'] })); });
    assertPass(report);
    assert.deepEqual([report.facts.slices, report.facts.lanes], [3, 2]);
  });

  test('a slice may wait for a slice in another lane', () => {
    assertPass(withPlan((plan) => { plan.slices[1].depends_on = ['Save a note']; }));
  });

  test('depends_on may be left out', () => {
    const report = gate1(repo.drawing({ files: (files, spec) => { files['plan.json'] = JSON.stringify(spec.plan).replaceAll(',"depends_on":[]', ''); } }));
    assertPass(report);
    assert.equal(report.facts.slices, 2);
  });
});

describe('the plan file', () => {
  test('a missing plan fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { delete files['plan.json']; } }));
    assertFail(report, 'plan', /plan\.json is missing: list each slice with its lane, steps, files and what it waits for/);
    assert.deepEqual([report.facts.slices, report.facts.lanes], [0, 0]);
  });

  test('invalid JSON fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['plan.json'] = '{ "base": "abc", }'; } }));
    assertFail(report, 'plan', /plan\.json: not valid JSON/);
  });

  test('a list instead of an object fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['plan.json'] = '[]\n'; } }));
    assertFail(report, 'plan', /the plan must be a JSON object with base and slices/);
  });

  test('a short base fails', () => {
    assertFail(withPlan((plan) => { plan.base = repo.base.slice(0, 12); }), 'plan', /base must be the full 40-hex commit the lanes start from/);
  });

  test('a base that is not in the checkout fails', () => {
    assertFail(withPlan((plan) => { plan.base = 'f'.repeat(40); }), 'plan', /base ffffffffffff is not in this checkout; fetch it/);
  });

  test('a misspelled key fails instead of being silently dropped', () => {
    const misspelled = (from: string, to: string) => gate1(repo.drawing({ files: (files) => { files['plan.json'] = (files['plan.json'] ?? '').replace(from, to); } }));
    assertFail(misspelled('"depends_on"', '"depends"'), 'plan', /"Save a note": unknown key depends \(a slice takes title, lane, steps, files, depends_on\)/);
    assertFail(misspelled('"slices"', '"lanes": [], "slices"'), 'plan', /unknown key lanes \(the plan takes base and slices\)/);
  });

  test('no slices fails', () => {
    assertFail(withPlan((plan) => { plan.slices = []; }), 'plan', /slices needs at least one slice/);
  });

  test('each slice field is required in its own shape', () => {
    const problems = (overrides: Record<string, unknown>) => readPlan({ base: 'a'.repeat(40), slices: [{ ...slice('One', 'lane-a'), ...overrides }] }).problems.join('\n');
    assert.equal(problems({}), '');
    assert.match(problems({ title: '' }), /slice 1: title must be text/);
    assert.match(problems({ lane: 'Lane A' }), /"One": lane must be a lowercase ID such as lane-a/);
    assert.match(problems({ steps: [] }), /"One": steps lists at least one drawn step ID/);
    assert.match(problems({ files: [] }), /"One": files lists every path the slice writes, tests included/);
    assert.match(problems({ files: 'src/one.ts' }), /"One": files lists every path/);
    assert.match(problems({ depends_on: 'Two' }), /"One": depends_on must be a list of slice titles/);
    assert.match(readPlan({ base: 'a'.repeat(40), slices: ['One'] }).problems.join(), /slice 1: must be an object/);
    assert.deepEqual(readPlan({ base: 'a'.repeat(40), slices: [slice('One', 'lane-a')] }).plan?.slices, [slice('One', 'lane-a')]);
  });

  test('a path that leaves the checkout fails', () => {
    assertFail(withPlan((plan) => { plan.slices[0].files.push('../other/x.ts'); }), 'plan', /"\.\.\/other\/x\.ts" must be checkout-relative/);
    assert.ok(isRelativePath('src/a.ts'));
    for (const path of ['/src/a.ts', 'src//a.ts', './a.ts', 'src/../a.ts', 'src\\a.ts', '']) assert.equal(isRelativePath(path), false, path);
  });

  test('duplicate titles fail', () => {
    assertFail(withPlan((plan) => { plan.slices[1].title = 'Save a note'; }), 'plan', /slice titles repeat: "Save a note"/);
  });
});

describe('steps', () => {
  test('a slice citing a step the drawing does not define fails', () => {
    assertOnlyFail(withPlan((plan) => { plan.slices[0].steps = ['DN-1', 'DN-9']; }), 'plan', /"Save a note" cites DN-9, which flows\.md does not define/);
  });

  test('a drawn step in no slice is a note', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['flows.md'] += '\n## DN-3 Partner edits a note\n\n- Result: saved\n'; } }));
    assertPass(report);
    assertNote(report, 'plan', /1 drawn step in no slice \(DN-3\); confirm the base already has it/);
  });
});

describe('lane ownership', () => {
  test('a file written by two lanes fails', () => {
    const report = withPlan((plan) => { plan.slices[1].files.push('src/save.ts'); });
    assertOnlyFail(report, 'plan', /src\/save\.ts is written by both lane lane-a and lane lane-b\. Give it to one lane, or put both slices in one lane\./);
  });

  test('two spellings of one file fail, because a Mac worktree folds case', () => {
    assertOnlyFail(withPlan((plan) => { plan.slices[1].files.push('src/Save.ts'); }), 'plan', /src\/Save\.ts and src\/save\.ts are the same file on a case-insensitive disk/);
  });

  test('a folder in a file list fails', () => {
    assertOnlyFail(withPlan((plan) => { plan.slices[0].files.push('src/legacy'); }), 'plan', /src\/legacy is a directory at the base; files lists exact files/);
  });
});

describe('order', () => {
  test('waiting for a slice outside the plan fails', () => {
    assertFail(withPlan((plan) => { plan.slices[1].depends_on = ['Build the database']; }), 'plan', /"Show the note on the deal" waits for "Build the database", which is not another slice of this plan/);
  });

  test('a slice that waits for itself fails', () => {
    assertFail(withPlan((plan) => { plan.slices[0].depends_on = ['Save a note']; }), 'plan', /"Save a note" waits for "Save a note"/);
  });

  test('a dependency cycle fails and names the loop', () => {
    const report = withPlan((plan) => { plan.slices[0].depends_on = ['Show the note on the deal']; plan.slices[1].depends_on = ['Save a note']; });
    assertOnlyFail(report, 'plan', /Slices wait on each other: "Save a note" -> "Show the note on the deal" -> "Save a note"/);
  });

  test('a lane that lists a slice before its own prerequisite fails', () => {
    const report = withPlan((plan) => {
      plan.slices[0].depends_on = ['Count the notes'];
      plan.slices.push(slice('Count the notes', 'lane-a'));
    });
    assertOnlyFail(report, 'plan', /Lane lane-a: "Save a note" must come after "Count the notes"\. A lane builds its slices in the order listed\./);
  });

  test('two lanes that each wait on the other fail, though no slice cycle exists', () => {
    // A2 waits for B1 and B2 waits for A1. Lane a cannot start before B1, nor lane b before A1.
    const report = withPlan((plan) => {
      plan.slices = [slice('A1', 'a'), slice('A2', 'a', { depends_on: ['B1'] }), slice('B1', 'b'), slice('B2', 'b', { depends_on: ['A1'] })];
    });
    assertOnlyFail(report, 'plan', /Lanes wait on each other: .* so move a slice or split a lane\./);
  });

  test('the same shape passes once the waiting slice moves to its own lane', () => {
    const report = withPlan((plan) => {
      plan.slices = [slice('A1', 'a'), slice('A2', 'c', { depends_on: ['B1'] }), slice('B1', 'b'), slice('B2', 'b', { depends_on: ['A1'] })];
    });
    assertPass(report);
    assert.equal(report.facts.lanes, 3);
  });
});

describe('a base the default branch has moved past', () => {
  let moving: Repo;
  before(() => { moving = makeRepo(); });
  after(() => moving.remove());
  const publish = (sha: string) => moving.git('update-ref', 'refs/remotes/origin/main', sha);

  test('is silent while the default branch still sits at the base', () => {
    publish(moving.base);
    const report = gate1(moving.drawing());
    assertPass(report);
    assert.deepEqual(report.notes.filter((item) => item.area === 'plan'), []);
  });

  test('is silent when the branch changed only files the plan does not write', () => {
    const drawing = moving.drawing();
    moving.write({ 'docs/unrelated.md': 'x\n' });
    publish(moving.commit('unrelated'));
    const report = gate1(drawing);
    assertPass(report);
    assert.deepEqual(report.notes.filter((item) => item.area === 'plan'), []);
  });

  test('is a note naming the files when the branch changed files the plan writes', () => {
    const drawing = moving.drawing();
    moving.write({ 'src/save.ts': 'export const taken = true;\n' });
    const head = moving.commit('someone else built it');
    publish(head);
    const report = gate1(drawing);
    assertPass(report);
    assertNote(report, 'plan', new RegExp(`origin/main changed 1 file this plan writes since the base \\(src/save\\.ts\\); before dispatch, move the base to ${head.slice(0, 12)} and reconcile`));
  });

  test('is a note when the base is not on the default branch at all', () => {
    const drawing = moving.drawing();
    publish(moving.git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated history'));
    const report = gate1(drawing);
    assertPass(report);
    assertNote(report, 'plan', /base [0-9a-f]{12} is not on origin\/main; if it is another batch's commit, retest against origin\/main before integration/);
  });
});
