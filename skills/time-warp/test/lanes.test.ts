import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, test } from 'node:test';
import { lanes } from '../scripts/lib/lanes.ts';
import { assertFail, assertNote, assertPass, makeRepo } from './helpers.ts';
import type { Repo } from './helpers.ts';

let repo: Repo;
beforeEach(() => { repo = makeRepo(); });
afterEach(() => repo.remove());

describe('scheduling from the plan', () => {
  test('waits for the exact upstream slice even when only a later slice needs it', () => {
    const drawing = repo.drawing({ spec: ({ plan }) => {
      const [save, show] = plan.slices;
      plan.slices = [
        show, save,
        { ...save, title: 'Sync', files: ['src/sync.ts'], depends_on: [save.title] },
        { ...show, title: 'Refresh', steps: ['DN-1'], depends_on: [show.title, save.title] },
      ];
    } });
    const report = lanes(drawing.path);
    assertPass(report);
    assert.deepEqual(report.facts.schedule.map(({ lane, slices, waits_for }) => [lane, slices.map((item) => item.title), waits_for]), [
      ['lane-a', ['Save a note', 'Sync'], []],
      ['lane-b', ['Show the note on the deal', 'Refresh'], [{ lane: 'lane-a', title: 'Save a note' }]],
    ]);
    assert.match(report.render(), /lane-b waits for lane-a “Save a note” · Show the note on the deal → Refresh/);
    assertNote(report, 'handoff', /DN-1 spans/);
  });

  test('a shared step calls for an integration check without serializing independent builders', () => {
    const drawing = repo.drawing({ spec: ({ plan }) => { plan.slices[1].steps.push('DN-1'); } });
    const report = lanes(drawing.path);
    assertPass(report);
    assert.equal(report.items.filter((item) => item.area === 'start').length, 2);
    assert.deepEqual(report.facts.shared_steps, [{ step: 'DN-1', lanes: ['lane-a', 'lane-b'] }]);
  });

  test('lists all starters before a chain of consumers, even when the drawing lists them last', () => {
    const drawing = repo.drawing({ spec: ({ plan }) => {
      const [save, show] = plan.slices;
      plan.slices = [
        { ...show, lane: 'count', title: 'Count', files: ['src/count.ts'], depends_on: [show.title] },
        { ...show, depends_on: [save.title] },
        save,
        { ...show, lane: 'sort', title: 'Sort', files: ['src/sort.ts'] },
      ];
    } });
    const report = lanes(drawing.path);
    assertPass(report);
    assert.deepEqual(report.facts.schedule.map((item) => item.lane), ['lane-a', 'sort', 'lane-b', 'count']);
  });

  test('withholds the schedule for a conflicting or incomplete plan', () => {
    const drawing = repo.drawing({ spec: ({ plan }) => { plan.slices[0].files.push('src/show.ts'); } });
    const report = lanes(drawing.path);
    assertFail(report, 'plan', /both lane/);
    assert.deepEqual(report.facts.schedule, []);
    repo.write({ [drawing.dir + '/flows.md']: '# Flows\n' });
    assertFail(lanes(drawing.path), 'flows', /no stable step/);
  });
});

describe('checking the committed lane delta', () => {
  test('excludes changes inherited from the producer and checks against the approved plan', () => {
    const drawing = repo.drawing({ spec: ({ plan }) => { plan.slices[0].depends_on = [plan.slices[1].title]; } });
    const at = repo.commit('approve');
    repo.write({ 'src/show.ts': 'producer' });
    const from = repo.commit('finish producer');
    repo.write({ 'src/save.ts': 'consumer' });
    const head = repo.commit('finish consumer');
    repo.write({ [drawing.dir + '/plan.json']: 'bad local plan', 'src/show.ts': 'local only' });
    const report = lanes(drawing.path, { at, lane: 'lane-a', from, head });
    assertPass(report);
    assertNote(report, 'scope', /no net change: src\/save.test.ts/);
    assert.deepEqual(report.facts.scope, {
      lane: 'lane-a', from, head, changed: ['src/save.ts'], outside: [], unused: ['src/save.test.ts'],
    });
  });

  test('a rename into the lane still counts the deleted source, plus unplanned edits and deletions', () => {
    const drawing = repo.drawing();
    const at = repo.commit('approve');
    repo.git('mv', 'src/notes.ts', 'src/save.ts');
    repo.git('rm', '-q', 'src/legacy/keep.ts');
    repo.write({ 'src/show.ts': 'other lane' });
    const head = repo.commit('scope drift');
    const report = lanes(drawing.path, { at, lane: 'lane-a', from: at, head });
    assertFail(report, 'scope', /outside its plan/);
    assert.deepEqual(report.facts.scope?.outside, ['src/legacy/keep.ts', 'src/notes.ts', 'src/show.ts']);
  });

  test('rejects incomplete flags, unknown lanes or commits and ranges that break ancestry', () => {
    const drawing = repo.drawing();
    const at = repo.commit('approve');
    const check = (overrides: Parameters<typeof lanes>[1]) => lanes(drawing.path, { at, lane: 'lane-a', from: at, head: at, ...overrides });
    for (const key of ['at', 'lane', 'from', 'head']) assert.throws(() => check({ [key]: undefined }), /supply --at/);
    assertFail(check({ lane: 'missing' }), 'scope', /unknown lane/);
    assertFail(check({ from: 'missing' }), 'scope', /--from missing/);
    assertFail(check({ head: 'missing' }), 'scope', /--head missing/);
    assertFail(check({ from: repo.base }), 'scope', /--from must include/);
    assertFail(check({ head: repo.base }), 'scope', /--head must descend/);
  });
});
