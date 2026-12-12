import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  batchState, boardAttention, boardReadout, formatEta, formatStamp, overallProgress, overlayLiveSync, progressGaps,
  gateName, gateState, phaseForGate, phaseGateName, phaseTasks,
} from '../templates/board-model.mjs';

const now = '2026-11-02T07:00:00Z';
const work = { id: 'export', issue: 7, name: 'Export reports', gates: { Build: 'pending' }, progress: 0 };
const finished = { ...work, gates: { Build: 'done' }, progress: 100 };
const brief = { generated: true, headline: 'Draft', updated_at: now, live: [], in_flight: [], on_you: [] };
const pull = { number: 2, url: 'https://github.com/example-org/primary/pull/2', state: 'MERGED', closingIssuesReferences: [{ number: 7 }] };
const live = { enabled: true, pulls: { ok: true, items: [pull] } };

test('a generated brief always uses the current work and never claims a release', () => {
  const board = { brief, batches: [structuredClone(work)] };
  assert.equal(boardReadout(board).flight.length, 0);
  board.batches[0].gates.Build = 'building';
  assert.equal(boardReadout(board).flight[0].batch, work.id);
  board.batches = [finished];
  const result = boardReadout(board);
  assert.equal(result.liveWritten, false);
  assert.equal(result.writtenAt, null);
  assert.equal(result.live.length, 1);
  assert.equal(result.flight.length, 0);
  assert.notEqual(result.headline, brief.headline);
  assert.deepEqual(boardAttention(board, undefined, { now }), []);
});

test('zero percent does not hide activity and a blocked slice or rollout reaches the readout', () => {
  assert.equal(batchState({ ...work, sections: [{ tasks: [{ status: 'building' }] }] }), 'building');
  const batch = { ...finished, slices: [{ status: 'blocked' }] };
  assert.equal(batchState(batch), 'blocked');
  const board = { batches: [batch], rollout: [{ label: 'Pilot', status: 'blocked' }], fleet: [{ lane: 'Testing', status: 'review' }] };
  assert.deepEqual(boardAttention(board, undefined, { now }).map(item => [item.kind, item.level]).sort(), [
    ['batch', 'blocked'], ['rollout', 'blocked'], ['worker', 'estimate'],
  ]);
  assert.equal(overallProgress(board).done, 0);
});

test('tracked active jobs leave a visible gap without double counting transient workers', () => {
  const board = { batches: [finished], fleet: [{ lane: 'Final checks', status: 'review' }] };
  assert.equal(overallProgress(board).percent, 99);
  assert.match(progressGaps(board).summary, /Final checks/);
  board.fleet[0].discovered = true;
  assert.equal(overallProgress(board).percent, 100);
  assert.equal(progressGaps(board).summary, '');
});

test('a merged PR cannot certify release or unfinished plan slices', () => {
  const batch = { ...work, gates: { PR: 'review', Live: 'pending' }, progress: 80 };
  const [after] = overlayLiveSync({ batches: [batch] }, live).batches;
  assert.deepEqual(after.gates, { PR: 'done', Live: 'pending' });
  const board = overlayLiveSync({ batches: [{ ...batch, gates: { Merged: 'pending' }, slices: [{ status: 'review' }] }] }, live);
  assert.equal(board.batches[0].gates.Merged, 'done');
  assert.equal(board.batches[0].progress, 99);
  assert.equal(overallProgress(board).done, 0);
});

test('live sync respects explicitly pinned pull requests and repository boundaries', () => {
  const batches = [
    { ...work, pr: 12 }, { ...work, issue_url: 'https://github.com/example-org/other/issues/7' },
    { ...work, pr_url: 'https://github.com/example-org/other/pull/2' },
    { ...work, issue_url: 'https://github.com/example-org/other/issues/7', pr: 2 },
  ];
  assert.deepEqual(overlayLiveSync({ batches }, live).batches, batches);
  const here = { ...work, issue_url: 'https://github.com/example-org/PRIMARY/issues/7' };
  assert.equal(overlayLiveSync({ batches: [here] }, live).batches[0].pr, pull.number);
});

test('date labels survive the daylight saving boundary and multiple time zones', () => {
  const at = '2026-11-01T06:30:00Z';
  assert.equal(formatStamp(at, { now, timeZone: 'America/Chicago' }), 'Yesterday 1:30 AM');
  assert.equal(formatStamp(at, { now, timeZone: 'America/Los_Angeles' }), 'Yesterday 11:30 PM');
  assert.equal(formatEta(at, { now: new Date(now), timeZone: 'America/Chicago' }).text, 'Est. Nov 1, 1:30 AM');
});

function fixture(t, state, source = { enabled: false }, guide = {}) {
  const path = mkdtempSync(join(tmpdir(), 'board-model-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, 'state.json');
  const snapshot = join(path, 'live.json');
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(snapshot, JSON.stringify(source));
  writeFileSync(join(path, 'how-it-works.json'), JSON.stringify(guide));
  function cli(...args) {
    const fromFile = ['sync', 'status'].includes(args[0]) ? ['--live', snapshot] : [];
    return spawnSync(process.execPath, [join(import.meta.dirname, '../templates/board-update.mjs'), ...args, '--dir', path, ...fromFile], { encoding: 'utf8' });
  }
  return { cli, saved: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('first authored merge starts from the current work without promoting finished work to live', t => {
  const batches = [finished, { id: 'next', name: 'Print reports', gates: { Build: 'building' }, progress: 0 }];
  const { cli, saved } = fixture(t, { batches, brief });
  assert.notEqual(cli('set-brief', '--merge').status, 0);
  assert.equal(cli('set-brief', '--merge', '--headline', 'Printing is underway.').status, 0);
  const result = saved().brief;
  assert(!result.generated);
  assert.deepEqual(result.live, []);
  assert.deepEqual(result.in_flight, [{ title: 'Print reports', batch: 'next' }]);
});

test('updating a skill to done requires proof and preserves the board on failure', t => {
  const batch = { ...work, slices: [{ id: 'csv', status: 'building' }] };
  const { cli, saved } = fixture(t, { batches: [batch] });
  const args = ['set-slice', '--batch', 'export', '--slice', 'csv', '--skill', 'Run checks'];
  assert.notEqual(cli(...args).status, 0);
  assert.deepEqual(saved().batches, [batch]);
  assert.equal(cli(...args, '--evidence', 'Four checks passed.').status, 0);
  assert.equal(saved().batches[0].slices[0].skills[0].status, 'done');
});

test('stale or unavailable sync data cannot overwrite saved work or report a clean sync', t => {
  const batches = [{ ...work, gates: { PR: 'pending' } }];
  const { cli, saved } = fixture(t, { batches }, { ...live, pulls: { ...live.pulls, stale: true }, threads: { ok: false } });
  const report = JSON.parse(cli('status', '--json').stdout);
  assert(report.advice.some(item => /GitHub/.test(item.detail) && /T3/.test(item.detail)));
  const sync = cli('sync');
  assert.match(sync.stdout + sync.stderr, /stale|unavailable/i);
  assert.deepEqual(saved().batches, batches);
});

test('status flags unverified details inside closed slices without rewriting their history', t => {
  const batches = [{ ...finished, slices: [{ id: 'csv', status: 'done', tasks: [{ status: 'pending' }], skills: [{ status: 'done' }] }] }];
  const { cli, saved } = fixture(t, { batches });
  const report = JSON.parse(cli('status', '--json').stdout);
  assert(report.advice.some(item => /slice/i.test(item.title) && /evidence/.test(item.detail)));
  assert.deepEqual(saved().batches, batches);
});

test('live or waiting rows cannot hide active work and issue links resolve to the workstream', () => {
  const row = { title: 'Pilot', batch: '#7' };
  const authored = { live: [row], in_flight: [], on_you: [row] };
  const board = { batches: [{ ...work, gates: { Build: 'building' } }], brief: authored };
  const result = boardReadout(board);
  assert.equal(result.live[0].batch, work.id);
  assert.equal(result.onYou[0].batch, work.id);
  assert.equal(result.flight[0].unlisted, true);
  assert.equal(row.batch, '#7');
  authored.in_flight.push(row);
  assert.equal(boardReadout(board).flight.length, 1);
  assert.equal(boardReadout(board).flight[0].batch, work.id);
});

test('sync saves a job update even if status did not change and ignores unrelated pull numbers', t => {
  const fleet = [
    { lane: 'Build', status: 'building', threadId: 'fixture' },
    { lane: 'Peer', status: 'review', pr: 2, url: 'https://github.com/example-org/other/issues/7' },
  ];
  const job = { threadId: 'fixture', status: 'building', lastUpdate: 'Packaging the export.', updatedAt: now };
  const { cli, saved } = fixture(t, { fleet }, { ...live, threads: { ok: true, items: [job] } });
  assert.equal(cli('sync').status, 0);
  assert.equal(saved().fleet[0].lastUpdate, job.lastUpdate);
  assert.deepEqual(saved().fleet[1], fleet[1]);
  assert.match(cli('sync').stdout, /No changes/);
});

test('strict validation surfaces mismatched progress, unknown links and unsupported proof', t => {
  const path = mkdtempSync(join(tmpdir(), 'board-records-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const manifest = {
    state: {
      batches: [{ ...finished, explain: { what: 'Export reports.', why: 'Work offline.', now: 'Export complete.' },
        slices: [{ id: 'csv', name: 'CSV', progress: 20, status: 'done', tasks: [{ label: 'Audit', status: 'blocked' }],
          skills: [{ name: 'Checks', status: 'done' }] }] }],
      brief: { ...brief, generated: false, headline: 'x'.repeat(221), live: [{ title: 'Print', batch: 'missing' }] },
    },
  };
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '../templates/init-board.mjs'), '--dir', join(path, 'board'),
    '--project', 'Report sample', '--manifest', JSON.stringify(manifest)], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /20% with status "done"/);
  assert.match(result.stderr, /needs evidence/);
  assert.match(result.stderr, /unknown batch "missing"/);
  assert.match(result.stderr, /open tasks or skills/);
  assert.match(result.stderr, /headline.*220/i);
});

test('a merge checks only its own tasks, including when the legacy guide names its phase "live"', () => {
  const batch = { ...work, gates: { Merged: 'done', Live: 'pending' }, sections: [
    { phase: 'Live', tasks: [{ status: 'pending' }, { status: 'done', phase: 'merged' }] },
  ] };
  for (const phaseDefinitions of [[], [{ gate: 'Merged', id: 'live' }], [{ gate: 'Merged', id: 'merged' }, { gate: 'Live', id: 'live' }]]) {
    const guide = { phaseDefinitions };
    const merge = phaseForGate('Merged', guide);
    const release = phaseForGate('Live', guide);
    assert.notEqual(merge.id, release.id);
    assert.equal(gateState(batch, 'Merged', guide), 'done');
    assert.equal(phaseGateName({ gates: { Live: 'pending' } }, merge), undefined);
    assert.deepEqual(phaseTasks(batch, merge), [batch.sections[0].tasks[1]]);
    assert.deepEqual(phaseTasks(batch, release), [batch.sections[0].tasks[0]]);
  }
});

test('manual gate updates and task completion never cross between merged and live', t => {
  const guide = { phaseDefinitions: [{ gate: 'Merged', id: 'live' }] };
  for (const [existing, requested] of [['Live', 'Merged'], ['Merged', 'Live']]) {
    const tasks = [existing, requested].map(phase => ({ phase, owner: 'Builder', label: phase, status: 'pending', progress: 0 }));
    const batch = { ...work, gates: { [existing]: 'pending' }, sections: [{ tasks }] };
    assert.equal(gateName(batch, requested), undefined);
    const { cli, saved } = fixture(t, { batches: [batch] }, undefined, guide);
    const result = cli('set-gate', '--batch', 'export', '--gate', requested, '--status', 'done', '--complete-phase-tasks');
    assert.equal(result.status, 0, result.stderr);
    const next = saved().batches[0];
    assert.deepEqual(next.gates, { [existing]: 'pending', [requested]: 'done' });
    assert.deepEqual(next.sections[0].tasks.map(task => task.status), ['pending', 'done']);
  }
});

test('a closed slice cannot conceal blockers, active work or undisclosed gaps in its checks', () => {
  const batch = child => ({ ...finished, slices: [{ status: 'done', ...child }] });
  for (const [kind, field] of [['tasks', 'deferredReason'], ['skills', 'unverifiedReason']]) {
    const child = (status, reason) => batch({ [kind]: [{ status, [field]: reason }] });
    assert.equal(batchState(child('blocked', 'Exception')), 'blocked');
    assert.equal(batchState(child('review')), 'review');
    assert.notEqual(batchState(child('pending', ' ')), 'done');
    assert.equal(batchState(child('pending', 'Recorded exception')), 'done');
    assert.equal(overallProgress({ batches: [child('pending')] }).percent, 99);
  }
});

test('an archived report judges deadlines and readout freshness at the time of capture', () => {
  const snapshotAt = '2020-01-01T12:00:00Z';
  const board = {
    config: { snapshotAt },
    batches: [{ ...work, status: 'building', eta: '2020-01-02T12:00:00Z' }],
    brief: { headline: 'Building reports.', updated_at: snapshotAt, in_flight: [{ batch: work.id, title: work.name }] },
  };
  assert.deepEqual(boardAttention(board), []);
  delete board.config.snapshotAt;
  assert.deepEqual(boardAttention(board, undefined, { now }).map(row => row.level), ['late', 'readout']);
});
