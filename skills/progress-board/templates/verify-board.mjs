import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { batchKeyOf, batchState, boardAttention, boardReadout, formatAge, formatEta, formatStamp, gateState, hasBlueprintThemeBridge, isIsoTime,
  leaseGroups, overallProgress, overlayLiveSync, progressGaps } from './board-model.mjs';

const results = [];
const usage = 'Usage: node verify-board.mjs --dir <board-dir | skill templates dir> [--url http://127.0.0.1:<port>] [--skip-browser | --require-all]';
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
// What a board's server needs beside its data to serve the page. Fixture boards copy these.
const pageFiles = ['server.mjs', 'board-model.mjs', 'board-contract.json', 'index.html', 'board.css', 'board.js'];
const copyPage = (directory, fixture) => { for (const name of pageFiles) copyFileSync(join(directory, name), join(fixture, name)); };
// A fleet job must name a registered model; a board that has registered none yet gets one in its scratch copy.
function fixtureModel(state) {
  state.models ??= {};
  if (!Object.keys(state.models).length) state.models['Fixture model'] = { version: '1', effort: 'High' };
  return Object.keys(state.models)[0];
}
const boardCopyFilter = source => !/(?:^|[\\/])(?:node_modules|\.git|\.runtime-backup)$|\.lock$/.test(source);

async function check(name, test) {
  try {
    const detail = await test();
    results.push({ name, status: 'PASS', detail: typeof detail === 'string' ? detail : '' });
    return detail || true;
  } catch (error) {
    if (process.env.BOARD_VERIFY_TRACE) console.error(`${name}\n${error.stack}\n`);
    results.push({ name, status: 'FAIL', detail: error.message });
    return false;
  }
}

const skip = (name, detail) => results.push({ name, status: 'SKIP', detail });

async function stop(child) {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    const kill = setTimeout(() => child.kill('SIGKILL'), 1500);
    try { await exited; } finally { clearTimeout(kill); }
  }
}

function startProcess(command, args, pattern, options = {}) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise((accept, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(new Error('Timed out waiting for startup output')), 10_000);
    const finish = (error, match) => {
      clearTimeout(timer);
      error ? reject(error) : accept(match[1]);
    };
    const onData = chunk => {
      output = (output + chunk).slice(-8192);
      const match = output.match(pattern);
      if (match) finish(null, match);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', finish);
    child.once('exit', code => finish(new Error(`Process exited with ${code ?? 'a signal'}: ${output.trim()}`)));
  });
  return { child, ready };
}

function probe(base, path, options = {}) {
  return new Promise((accept, reject) => {
    const { timeout = 5000, ...rest } = options;
    const req = request(base, { path, ...rest, signal: AbortSignal.timeout(timeout) }, res => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => accept({ status: res.statusCode, body, headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

const fixtureTime = '2026-01-02T03:04:05Z';
const fixtureCommit = 'a'.repeat(40);
const fixturePullUrl = 'https://github.com/example-org/sample-project/pull/12';
const fixtureWorker = { threadId: 'thread:fixture%3Aworker', title: 'Tracked worker', model: 'example-model', updatedAt: fixtureTime };
const fixtureState = {
  fleet: [{ lane: 'Worker', threadId: fixtureWorker.threadId, status: 'pending', eta: fixtureTime }, { lane: 'Pull request', url: fixturePullUrl, status: 'pending' }],
  batches: [{ issue: 7, name: 'Sample work', gates: { Build: 'done', PR: 'pending', Merged: 'pending' }, progress: 50, eta: fixtureTime }],
  brief: { headline: 'The authored headline.' },
  needs_owner: [{ id: 'decision' }],
  findings: [{ title: 'The authored finding.' }],
};

function liveOverlayChecks() {
  const pull = {
    number: 12, url: fixturePullUrl, state: 'OPEN', closingIssuesReferences: [{ number: 7 }],
    updatedAt: fixtureTime, checks: { passed: 1, failed: 0, pending: 1, total: 2 },
  };
  const live = {
    enabled: true,
    pulls: { ok: true, items: [pull] },
    threads: { ok: true, items: [
      { ...fixtureWorker, status: 'building', lastUpdate: 'Tests are running.' },
      { ...fixtureWorker, threadId: 'child', title: 'Discovered worker', status: 'building', discovered: true },
    ] },
  };
  const saved = structuredClone(fixtureState);
  const open = overlayLiveSync(saved, live);
  assert.equal(open.batches[0].pr, 12);
  assert.equal(open.batches[0].pr_url, fixturePullUrl);
  assert.equal(open.batches[0].gates.PR, 'review');
  assert.equal(open.batches[0].gates.Merged, 'pending');
  assert.match(open.batches[0].livePull.note, /1\/2 checks passed · 1 pending/);
  assert.deepEqual(open.fleet.map(worker => worker.status), ['building', 'review', 'building']);
  assert.equal(open.fleet[0].updatedAt, fixtureTime);
  assert.equal(open.fleet[0].lastUpdate, 'Tests are running.');
  assert.equal(open.fleet[2].lane, 'Discovered worker');
  assert.equal(open.fleet[0].eta, fixtureTime, 'Live sync dropped a saved fleet eta');
  assert.equal(open.batches[0].eta, fixtureTime, 'Live sync dropped a saved batch eta');
  assert.deepEqual(saved, fixtureState);
  for (const field of ['brief', 'needs_owner', 'findings']) assert.equal(open[field], saved[field]);

  for (const update of [{ isDraft: true }, { checks: { failed: 1, total: 1 } }]) {
    live.pulls.items = [{ ...pull, ...update }];
    assert.equal(overlayLiveSync(saved, live).batches[0].gates.PR, 'building');
  }
  live.pulls.items = [{ ...pull, state: 'MERGED', mergeCommit: fixtureCommit, mergedAt: fixtureTime }];
  live.release = { ok: true, commit: fixtureCommit, deployedAt: fixtureTime };
  live.threads.items[0].status = 'done';
  const merged = overlayLiveSync(saved, live);
  const batch = merged.batches[0];
  assert.deepEqual(batch.gates, { Build: 'done', PR: 'done', Merged: 'done' });
  assert.equal(gateState(batch, 'Merged'), 'done');
  assert.deepEqual(batch.liveDeployment, { at: fixtureTime, stale: undefined });
  assert.equal(overallProgress(merged).percent, 100);
  assert.deepEqual(merged.fleet.map(worker => worker.status), ['done', 'done', 'building']);
  assert.equal(merged.fleet[0].eta, fixtureTime);
  assert.equal(merged.batches[0].eta, fixtureTime);

  const unfinished = structuredClone(saved);
  unfinished.batches[0].gates.Build = 'building';
  unfinished.batches[0].sections = [{ phase: 'live', tasks: [{ status: 'pending' }] }];
  const partial = overlayLiveSync(unfinished, live);
  assert.equal(gateState(partial.batches[0], 'Merged'), 'done');
  assert.equal(partial.batches[0].gates.Build, 'building');
  assert.equal(partial.batches[0].sections[0].tasks[0].status, 'pending');
  assert(overallProgress(partial).percent > 50 && overallProgress(partial).percent < 100);

  const pinned = { ...saved, batches: [{ ...saved.batches[0], pr: 13, head: fixtureCommit.slice(0, 8) }] };
  live.pulls.items.push({ ...pull, number: 13, url: fixturePullUrl.replace(/12$/, '13'), closingIssuesReferences: [] });
  const pinnedView = overlayLiveSync(pinned, live).batches[0];
  assert.equal(pinnedView.pr, 13);
  assert.equal(pinnedView.gates.Merged, 'pending');
  assert.equal(pinnedView.liveDeployment.at, fixtureTime);
  assert.deepEqual(overlayLiveSync(saved, { enabled: true, pulls: { ok: false }, threads: { ok: false } }), saved);
  return 'Open, draft, failed checks, merge, deployment, Fleet, saved eta and saved-state fallback';
}

// Format shapes, strict validation and every CLI path that sets or clears an eta, on a throwaway copy of the board.
function etaChecks(directory) {
  const now = new Date('2026-12-07T15:00:00Z');
  const shown = (value, options = {}) => formatEta(value, { now, timeZone: 'America/Chicago', ...options })?.text;
  assert.equal(shown('2026-12-07T17:45:00Z'), 'Est. 11:45 AM');
  assert.equal(shown('2026-12-08T20:00:00Z'), 'Est. Dec 8, 2:00 PM');
  assert.equal(shown('2027-01-03T20:00:00Z'), 'Est. Jan 3, 2027, 2:00 PM');
  assert.match(formatEta('2026-12-08T20:00:00Z', { now }).title, /^Estimated completion: \w+day, /);
  for (const value of [undefined, null, '', 'Dec 8', 'abc1234', '2026-12-08', '2026-12-08T14:00:00', '2026-02-30T12:00:00Z', 'soon']) assert.equal(shown(value), undefined, `${value} rendered an eta`);
  assert.equal(shown('2026-12-08T20:00:00Z', { finished: true }), undefined, 'Finished work rendered an eta');

  const scratch = mkdtempSync(join(tmpdir(), 'board-verifier-eta-'));
  try {
    cpSync(directory, scratch, { recursive: true, filter: boardCopyFilter });
    const file = join(scratch, 'state.json');
    const cli = (...args) => spawnSync(process.execPath, [join(scratch, 'board-update.mjs'), ...args, '--dir', scratch], { encoding: 'utf8' });
    const ok = (...args) => {
      const result = cli(...args);
      assert.equal(result.status, 0, `${args[0]}: ${result.stderr.trim() || result.stdout.trim()}`);
      return result.stdout;
    };
    const refused = (pattern, ...args) => {
      const before = readFileSync(file, 'utf8');
      const result = cli(...args);
      assert.notEqual(result.status, 0, `${args[0]} accepted an invalid eta`);
      assert.match(result.stderr, pattern);
      assert.equal(readFileSync(file, 'utf8'), before, `${args[0]} changed state.json after refusing`);
    };
    // Notes the board's own data already carries are its coordinator's to clear; an estimate must add none.
    const notes = () => ok('validate', '--strict').split('\n').filter(line => /^\s*note:/.test(line));
    const seeded = readJson(file);
    if (!seeded.fleet?.length) {
      seeded.fleet = [{ lane: 'Verifier fixture job', model: fixtureModel(seeded), status: 'building', explain: { what: 'A fixture job.', why: 'It proves fleet ETAs.', now: 'It is running.' } }];
      writeFileSync(file, JSON.stringify(seeded, null, 2) + '\n');
    }
    const batch = seeded.batches[0];
    const key = batchKeyOf(batch);
    const [gate, status] = Object.entries(batch.gates)[0];
    const lane = seeded.fleet[0].lane;
    const eta = '2026-12-08T14:00:00-06:00';
    const ownNotes = notes();

    ok('set-gate', '--batch', key, '--gate', gate, '--status', status, '--eta', eta);
    ok('set-fleet', '--match', lane, '--eta', eta, '--status', 'building', '--note', 'Verifier note.');
    ok('set-brief', '--headline', 'Verifier readout.', '--flight', `Fixture :: In progress :: ${key} :: ${eta}`, '--flight', 'Plain :: note', '--live', 'Shipped :: note :: :: ignored');
    let saved = readJson(file);
    assert.equal(saved.batches[0].eta, eta);
    assert.equal(saved.fleet[0].eta, eta);
    assert.equal(saved.fleet[0].lastUpdate, 'Verifier note.');
    assert.deepEqual(saved.brief.in_flight, [{ title: 'Fixture', note: 'In progress', batch: key, eta }, { title: 'Plain', note: 'note' }]);
    assert.deepEqual(saved.brief.live, [{ title: 'Shipped', note: 'note' }]);
    assert.deepEqual(notes().filter(note => !ownNotes.includes(note)), [], 'A set eta produced copy notes');

    refused(/invalid eta/, 'set-gate', '--batch', key, '--gate', gate, '--status', status, '--eta', '2026-02-30T12:00:00Z');
    refused(/invalid eta/, 'set-fleet', '--match', lane, '--eta', '2026-12-08T14:00:00');
    refused(/invalid eta/, 'set-brief', '--headline', 'Verifier readout.', '--flight', `Fixture :: note :: ${key} :: tomorrow`);

    ok('set-gate', '--batch', key, '--gate', gate, '--status', status, '--eta', '');
    ok('set-fleet', '--match', lane, '--eta', '');
    saved = readJson(file);
    assert(!Object.hasOwn(saved.batches[0], 'eta') && !Object.hasOwn(saved.fleet[0], 'eta'), 'An empty --eta did not clear the estimate');

    saved.batches[0].eta = '';
    saved.fleet[0].eta = null;
    writeFileSync(file, JSON.stringify(saved, null, 2) + '\n');
    assert.deepEqual(notes().filter(note => !ownNotes.includes(note)), [], 'An unset eta produced copy notes');
    for (const [where, place] of [['batches.0.eta', next => { next.batches[0].eta = '2026-02-30T12:00:00Z'; }],
      ['fleet.0.eta', next => { next.fleet[0].eta = '2026-12-08T14:00:00'; }],
      ['brief.in_flight.0.eta', next => { next.brief.in_flight[0].eta = '2026-12-08'; }]]) {
      const broken = structuredClone(saved);
      place(broken);
      writeFileSync(file, JSON.stringify(broken, null, 2) + '\n');
      const result = cli('validate', '--strict');
      assert.notEqual(result.status, 0, `Strict validation accepted an invalid ${where}`);
      assert.match(result.stderr, /eta/);
    }
    return 'Format shapes, strict pass/fail, set and clear on batch, fleet and brief in-flight';
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 2 });
  }
}

// The shared readout model: dated times, what is still open, and where a written readout disagrees with the work.
function readoutModelChecks() {
  const now = new Date('2026-12-07T15:00:00Z');
  const zone = { now, timeZone: 'America/Chicago' };
  for (const [value, text] of [['2026-12-07T08:25:00Z', '2:25 AM'], ['2026-12-06T08:25:00Z', 'Yesterday 2:25 AM'],
    ['2026-12-01T08:25:00Z', 'Dec 1, 2:25 AM'], ['2025-12-01T08:25:00Z', 'Dec 1, 2025, 2:25 AM'], ['soon', ''], [undefined, '']]) {
    assert.equal(formatStamp(value, zone), text, `formatStamp(${value})`);
  }
  for (const [value, text] of [['2026-12-07T14:59:40Z', 'just now'], ['2026-12-07T14:48:00Z', '12m ago'], ['2026-12-07T12:00:00Z', '3h ago'],
    ['2026-12-05T15:00:00Z', '2d ago'], ['2026-12-07T18:00:00Z', 'in 3h'], ['soon', '']]) {
    assert.equal(formatAge(value, now), text, `formatAge(${value})`);
  }
  const state = {
    batches: [
      { issue: 1, name: 'Shipped work', gates: { Build: 'done', Merged: 'done' }, progress: 100 },
      { issue: 2, name: 'Stuck work', gates: { Build: 'blocked', Merged: 'pending' }, progress: 40, explain: { now: 'Waiting on a credential.' } },
      { issue: 3, name: 'Late work', gates: { Build: 'building', Merged: 'pending' }, progress: 60, eta: '2026-12-07T12:00:00Z' },
      { issue: 4, name: 'Quiet work', gates: { Build: 'pending', Merged: 'pending' }, progress: 0 },
    ],
    rollout: [{ status: 'pending' }], fleet: [{ lane: 'Builder', status: 'building' }], quality: [], needs_owner: [],
    milestones: [{ at: '2026-12-07T10:00:00Z', text: 'A later update' }],
    brief: { headline: 'All quiet.', updated_at: '2026-12-06T03:00:00Z', live: [{ title: 'Shipped work', batch: '1' }],
      in_flight: [{ title: 'Shipped work again', batch: '1' }] },
  };
  const saved = structuredClone(state);
  const readout = boardReadout(state);
  assert.equal(readout.headline, 'All quiet.');
  assert.deepEqual(readout.flight.map(row => [row.batch, row.status, Boolean(row.unlisted), row.etaFinished]),
    [['1', 'done', false, true], ['2', 'blocked', true, false], ['3', 'building', true, false]], 'Active work the readout forgot was not added to In flight');
  assert.equal(readout.flight[2].eta, '2026-12-07T12:00:00Z');
  assert.deepEqual(boardAttention(state, undefined, { now }).map(item => `${item.level}:${item.kind}`),
    ['blocked:batch', 'late:batch', 'estimate:worker', 'readout:finished', 'readout:unlisted', 'readout:unlisted', 'readout:behind']);
  const gaps = progressGaps(state);
  assert.equal(gaps.summary, '1 blocked · 1 building · 1 not started · 1 rollout step left');
  assert.deepEqual(gaps.batches.map(batch => batch.key), ['2', '3', '4']);
  assert.deepEqual(state, saved, 'The readout model changed the state it was given');

  const current = structuredClone(state);
  current.fleet = [];
  current.batches[2].eta = '2026-12-08T12:00:00Z';
  current.brief = { headline: 'One blocked, one building.', updated_at: '2026-12-07T14:30:00Z', live: [{ title: 'Shipped work', batch: '1' }],
    in_flight: [{ title: 'Stuck work', batch: '2' }, { title: 'Late work', batch: '3' }] };
  assert.deepEqual(boardAttention(current, undefined, { now }).map(item => `${item.level}:${item.kind}`), ['blocked:batch'],
    'A current readout was still flagged');
  const derived = boardReadout({ ...state, brief: undefined });
  assert(!derived.written && derived.writtenAt === null && derived.flight.length === 2 && derived.flight.every(row => !row.unlisted));
  const done = { batches: [state.batches[0]], rollout: [{ status: 'done' }] };
  assert.equal(overallProgress(done).percent, 100);
  assert.equal(progressGaps(done).summary, '');
  assert.equal(overallProgress({ ...done, rollout: [{ status: 'pending' }] }).percent, 99, 'An open rollout step did not cap the wheel');
  assert.deepEqual(leaseGroups([{ glob: 'a/**', seat: 'A', issue: 7 }, { glob: 'b/**', seat: 'B', issue: 8 }, { glob: 'c/**', seat: 'A', issue: 7 }])
    .map(group => [group.seat, group.globs.length]), [['A', 2], ['B', 1]]);
  return 'Dated stamps and ages, still-open summary, blocked, late, unlisted, finished and stale readout rows, lease groups';
}

// status reads, sync saves what GitHub and T3 already show, and set-brief --merge edits one part of the readout.
function updaterChecks(directory) {
  const scratch = mkdtempSync(join(tmpdir(), 'board-verifier-updater-'));
  try {
    cpSync(directory, scratch, { recursive: true, filter: boardCopyFilter });
    const file = join(scratch, 'state.json');
    const cli = (...args) => spawnSync(process.execPath, [join(scratch, 'board-update.mjs'), ...args, '--dir', scratch], { encoding: 'utf8' });
    const ok = (...args) => {
      const result = cli(...args);
      assert.equal(result.status, 0, `${args[0]}: ${result.stderr.trim() || result.stdout.trim()}`);
      return result.stdout;
    };
    const configPath = join(scratch, 'config.json');
    const config = readJson(configPath);
    delete config.snapshotAt;
    writeFileSync(configPath, JSON.stringify(config));
    const thread = 'verifier-sync-thread';
    const seeded = readJson(file);
    seeded.fleet = [{ lane: 'Verifier sync job', model: fixtureModel(seeded), status: 'building', threadId: thread,
      explain: { what: 'A fixture job.', why: 'It proves sync.', now: 'It is running.' } }, ...(seeded.fleet ?? [])];
    writeFileSync(file, JSON.stringify(seeded, null, 2) + '\n');
    const live = join(scratch, 'verifier-live.json');
    writeFileSync(live, JSON.stringify({ enabled: true, checkedAt: fixtureTime, pulls: { ok: true, items: [] },
      threads: { ok: true, items: [{ threadId: thread, title: 'Verifier sync job', status: 'done', updatedAt: fixtureTime, lastUpdate: 'Finished the fixture.' }] } }));

    const before = readFileSync(file);
    const text = ok('status', '--live', live);
    assert.match(text, /\d+% built · \d+ of \d+ workstreams finished/);
    const report = JSON.parse(ok('status', '--json', '--live', live));
    for (const key of ['project', 'percent', 'done', 'total', 'stillOpen', 'headline', 'savedAt', 'counts', 'attention', 'advice', 'clean']) {
      assert(Object.hasOwn(report, key), `status --json is missing "${key}"`);
    }
    assert(report.advice.some(item => item.fix === 'sync'), 'status did not notice that the live sources are ahead of the saved board');
    assert.match(ok('sync', '--dry-run', '--live', live), /Verifier sync job/);
    assert(readFileSync(file).equals(before), 'status or a dry run changed state.json');

    ok('sync', '--live', live);
    let saved = readJson(file);
    assert.equal(saved.fleet[0].status, 'done', 'sync did not save the finished job');
    assert.equal(saved.fleet[0].lastUpdate, 'Finished the fixture.');
    for (const row of [...saved.batches, ...saved.fleet]) {
      for (const key of ['livePull', 'liveGateNotes', 'liveDeployment', 'liveModel', 'discovered']) assert(!Object.hasOwn(row, key), `sync saved the live-only field "${key}"`);
    }
    const synced = readFileSync(file);
    ok('sync', '--live', live);
    assert(readFileSync(file).equals(synced), 'A second sync rewrote an unchanged board');
    ok('validate', '--strict');

    ok('set-brief', '--headline', 'Verifier readout.', '--live', 'Shipped :: note', '--flight', 'First :: note', '--flight', 'Second :: note');
    ok('set-brief', '--merge', '--flight', 'First :: changed', '--flight', 'Third :: note');
    saved = readJson(file);
    assert.equal(saved.brief.headline, 'Verifier readout.', '--merge dropped the headline');
    assert.deepEqual(saved.brief.live, [{ title: 'Shipped', note: 'note' }], '--merge dropped the live list');
    assert.deepEqual(saved.brief.in_flight.map(row => [row.title, row.note]), [['First', 'changed'], ['Second', 'note'], ['Third', 'note']]);
    ok('set-brief', '--merge', '--drop', 'Second', '--headline', 'Verifier readout, updated.');
    saved = readJson(file);
    assert.deepEqual(saved.brief.in_flight.map(row => row.title), ['First', 'Third']);
    assert.equal(saved.brief.headline, 'Verifier readout, updated.');
    const kept = readFileSync(file);
    assert.notEqual(cli('set-brief', '--drop', 'First').status, 0, '--drop was accepted without --merge');
    assert(readFileSync(file).equals(kept), 'A refused set-brief changed state.json');
    return 'status and dry run write nothing, sync saves once and strips live-only fields, --merge keeps what it is not given, --drop removes one row';
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 2 });
  }
}

function dataDigest(board, names) {
  const hash = createHash('sha256');
  const add = (path, name) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) for (const entry of readdirSync(path).sort()) add(join(path, entry), `${name}/${entry}`);
    else hash.update(name).update('\0').update(readFileSync(path));
  };
  for (const name of names) add(join(board, name), name);
  return hash.digest('hex');
}

// A board on an older runtime adopts this one in one command. Its data stays byte-identical, and rollback restores what it ran.
function upgradeChecks(directory, scaffolder) {
  const fixture = mkdtempSync(join(tmpdir(), 'board-verifier-upgrade-'));
  try {
    const template = dirname(scaffolder);
    const { runtime } = readJson(join(template, 'board-contract.json'));
    const board = join(fixture, 'board');
    cpSync(directory, board, { recursive: true, filter: boardCopyFilter });
    const cli = (...args) => spawnSync(process.execPath, [scaffolder, ...args, '--no-restart'], { encoding: 'utf8' });
    const ok = (...args) => {
      const result = cli(...args);
      assert.equal(result.status, 0, `${args[0]}: ${result.stderr.trim() || result.stdout.trim()}`);
      return result.stdout;
    };
    // Start from this runtime, then age three files, so the outcome does not depend on what the board was running.
    for (const name of runtime.files) copyFileSync(join(template, name), join(board, name));
    const older = { 'index.html': '<!doctype html><title>Older page</title>\n', 'server.mjs': '// An older server.\n' };
    for (const [name, text] of Object.entries(older)) writeFileSync(join(board, name), text);
    rmSync(join(board, 'board.css'), { force: true });
    const data = dataDigest(board, runtime.data);

    assert.match(ok('upgrade', '--dir', board, '--dry-run'), /Dry run: nothing was written/);
    assert.equal(readFileSync(join(board, 'index.html'), 'utf8'), older['index.html'], 'A dry run replaced a file');
    assert(!existsSync(join(board, '.runtime-backup')), 'A dry run saved a backup');
    const report = ok('upgrade', '--dir', board);
    assert.match(report, /Data untouched: \d+ files/);
    for (const name of runtime.files) assert(readFileSync(join(board, name)).equals(readFileSync(join(template, name))), `${name} is not the template's after the upgrade`);
    assert.equal(dataDigest(board, runtime.data), data, 'The upgrade changed board data');
    const [stamp, ...extra] = readdirSync(join(board, '.runtime-backup'));
    assert(stamp && !extra.length, 'Expected exactly one saved runtime');
    const manifest = readJson(join(board, '.runtime-backup', stamp, 'manifest.json'));
    assert.deepEqual([manifest.replaced.slice().sort(), manifest.added], [['index.html', 'server.mjs'], ['board.css']]);
    assert.match(ok('upgrade', '--dir', board), /Nothing to do/);

    ok('rollback', '--dir', board);
    for (const [name, text] of Object.entries(older)) assert.equal(readFileSync(join(board, name), 'utf8'), text, `Rollback did not restore ${name}`);
    assert(!existsSync(join(board, 'board.css')) && !existsSync(join(board, '.runtime-backup')), 'Rollback left files the older runtime did not have');
    assert.equal(dataDigest(board, runtime.data), data, 'The rollback changed board data');
    assert.notEqual(cli('rollback', '--dir', board).status, 0, 'A second rollback had nothing to restore but succeeded');
    assert.notEqual(cli('upgrade', '--dir', template).status, 0, 'The template was accepted as a board to upgrade');
    assert.notEqual(cli('upgrade', '--dir', fixture).status, 0, 'A directory without board data was upgraded');
    return `${runtime.files.length} runtime files replaced, ${runtime.data.length} data paths byte-identical, dry run, repeat, rollback and refusals`;
  } finally {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 2 });
  }
}

// page.evaluate serializes one function; this inlines the page-side helpers it calls.
const withHelpers = (main, ...helpers) => ({ toString: () => `async () => { ${helpers.map(String).join('\n')}\nreturn (${main})(); }` });

// Every visible estimate must belong to unfinished work: active fleet jobs, active batches and in-flight readout rows.
function etaView() {
  const fail = message => { throw Error(message); };
  const iso = value => boardModel.isIsoTime(value);
  const shown = selector => [...document.querySelectorAll(`${selector} time.eta`)].map(time => {
    if (!/^Est\. \S/.test(time.textContent) || !time.title.startsWith('Estimated completion: ')) fail(`Malformed eta "${time.textContent}" in ${selector}`);
    const box = time.getBoundingClientRect();
    if (box.width && box.right > document.documentElement.clientWidth + 1) fail(`Eta "${time.textContent}" overflows in ${selector}`);
    return time.getAttribute('datetime');
  }).sort();
  const same = (label, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected.sort())) fail(`${label} shows ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
    return expected.length;
  };
  showPane('fleet');
  const active = state.batches.filter(batch => batchState(batch) !== 'done');
  const linkedTo = id => id == null ? undefined : state.batches.find(batch => batchId(batch) === String(id)) ??
    state.batches.find(batch => batch.issue != null && String(batch.issue) === String(id));
  const flight = boardModel.boardReadout(state, inventory).flight;
  const previous = view.batch;
  let detail = 0;
  try {
    view.batch = 'all';
    batchCards();
    const cards = same('Batch cards', shown('#batches'), active.filter(batch => iso(batch.eta)).map(batch => batch.eta));
    const sample = active.find(batch => iso(batch.eta)) ?? state.batches.find(batch => iso(batch.eta));
    if (sample) {
      view.batch = batchId(sample);
      batchCards();
      detail = same('Batch detail', shown('#batches .batch-meta'), batchState(sample) !== 'done' && iso(sample.eta) ? [sample.eta] : []);
    }
    return {
      fleet: same('Fleet', shown('#fleet'), state.fleet.filter(worker => statusInfo(worker.status).key !== 'done' && iso(worker.eta)).map(worker => worker.eta)),
      workstreams: same('Overview workstreams', shown('#batch-summary'), active.filter(batch => iso(batch.eta)).map(batch => batch.eta)),
      cards,
      detail,
      flight: same('In flight', shown('.brief-flight'), flight.flatMap(item => {
        const linked = linkedTo(item.batch);
        if (linked && batchState(linked) === 'done') return [];
        const value = iso(item.eta) ? item.eta : linked?.eta;
        return iso(value) ? [value] : [];
      })),
    };
  } finally {
    view.batch = previous;
    batchCards();
  }
}

// Finishing work hides its estimate; an in-flight row's own eta wins over its batch's.
async function etaFinishedView() {
  const saved = JSON.parse(snapshot);
  const selected = view.batch;
  try {
    const next = structuredClone(saved);
    for (const worker of next.fleet ?? []) worker.status = 'done';
    const batch = next.batches.find(entry => batchState(entry) !== 'done' && entry.eta) ?? next.batches.find(entry => entry.eta);
    if (batch) {
      Object.assign(batch, { progress: 100, gates: Object.fromEntries(Object.keys(batch.gates).map(gate => [gate, 'done'])) });
      delete batch.status;
      delete batch.livePull;
      if (batch.review_counts?.total > 0) batch.review_counts = { ...batch.review_counts, done: batch.review_counts.total };
      const story = boardModel.storyForBatch(batch, inventory);
      if (story?.reviewCounts?.total > 0 && !batch.review_counts) batch.review_counts = { ...story.reviewCounts, done: story.reviewCounts.total };
      if (story?.reviewMetric) {
        const metric = (next.quality ?? []).find(item => item.label === story.reviewMetric);
        if (metric?.total > 0) Object.assign(metric, { done: metric.total, resolved: metric.total });
      }
      for (const section of batch.sections ?? []) for (const task of section.tasks ?? []) Object.assign(task, { status: 'done', progress: 100 });
      for (const slice of batch.slices ?? []) {
        Object.assign(slice, { status: 'done', progress: 100 });
        for (const task of slice.tasks ?? []) task.status = 'done';
        for (const skill of slice.skills ?? []) Object.assign(skill, { status: 'done', evidence:'Fixture check passed.' });
      }
    }
    const row = !next.brief?.generated && next.brief?.in_flight?.find(item => {
      const linked = next.batches.find(entry => batchId(entry) === String(item.batch));
      return !linked || (linked !== batch && batchState(linked) !== 'done');
    });
    if (row) row.eta = '2031-06-01T09:30:00Z';
    render(next);
    if (batch && batchState(state.batches.find(entry => batchId(entry) === batchId(batch))) !== 'done') throw Error('Could not finish a batch for the eta check');
    const counts = etaView();
    if (counts.fleet) throw Error('A finished fleet job still shows an eta');
    if (batch) {
      view.batch = batchId(batch);
      batchCards();
      if (document.querySelector('#batches .batch-meta time.eta')) throw Error('A finished batch detail view still shows an eta');
    }
    if (row && !document.querySelector('.brief-flight time.eta[datetime="2031-06-01T09:30:00Z"]')) throw Error("An in-flight row's own eta did not win");
    return counts;
  } finally {
    render(saved);
    view.batch = selected;
    batchCards();
  }
}

// The wheel sits beside the whole headline, above the three lists, and the hero says what is still open and when it was written.
function heroView() {
  const fail = message => { throw Error(message); };
  const hero = document.querySelector('#brief');
  const box = selector => hero.querySelector(selector)?.getBoundingClientRect();
  const wheel = box('.wheel'), title = box('#brief-title'), text = box('#brief-headline');
  if (wheel?.bottom > innerHeight || wheel?.top < 0) fail('The progress wheel is outside the first screen');
  if (!wheel?.width || !title?.width || !text?.width) fail('The hero is missing its wheel, title or headline');
  if (wheel.right > text.left + 1 || wheel.right > title.left + 1) fail('The wheel is not beside the headline');
  if (Math.min(wheel.bottom, text.bottom) - Math.max(wheel.top, title.top) <= 0) fail('The wheel and the headline are not on the same rows');
  const headline = hero.querySelector('#brief-headline');
  const style = getComputedStyle(headline);
  if (headline.scrollHeight > headline.clientHeight + 1 || headline.scrollWidth > headline.clientWidth + 1 ||
      !['none', 'unset', ''].includes(style.webkitLineClamp) || style.textOverflow === 'ellipsis') fail('The headline is cut off');
  const authored = boardModel.boardReadout(state, inventory).headline;
  if (authored && headline.textContent.trim() !== authored) fail('The headline is not the written one, in full');
  const columns = ['.brief-live', '.brief-flight', '.brief-you'].map(box);
  if (columns.some(column => !column?.width)) fail('A hero list is missing');
  const names = [...hero.querySelectorAll('.brief-col h3')].map(heading => heading.textContent.replace(/\d+\s*$/, '').trim());
  if (!['Live for partners', 'Finished'].includes(names[0]) || names[1] !== 'In flight' || names[2] !== 'Waiting on you') fail(`The hero lists are ${names.join(', ')}`);
  const top = Math.min(...columns.map(column => column.top));
  if (top < text.bottom - 1 || top <= wheel.top) fail('The three lists do not sit below the wheel and headline');
  const limit = document.documentElement.clientWidth;
  for (const element of hero.querySelectorAll('*')) {
    const rect = element.getBoundingClientRect();
    if (rect.width && rect.right > limit + 1) fail(`The hero overflows by ${Math.round(rect.right - limit)}px`);
  }
  const { percent } = boardModel.overallProgress(state, inventory);
  const gaps = boardModel.progressGaps(state, inventory);
  const gap = hero.querySelector('#brief-gap');
  if (percent < 100 && gaps.summary && !(gap?.getClientRects().length && gap.textContent.includes(gaps.summary))) fail('The hero does not say what is still open');
  if (percent === 100 && gap) fail('A finished board still lists open work');
  const waiting = Number(hero.querySelector('.brief-you .count')?.textContent);
  if (!(waiting >= (state.needs_owner ?? []).length)) fail('Waiting on you counts fewer items than the board holds');
  const badge = hero.querySelector('.wheel #wheel-attention');
  if (Boolean(badge?.getClientRects().length) !== waiting > 0) fail(waiting ? 'The wheel has no badge although something waits on the owner' : 'The wheel shows a badge with nothing waiting');
  const stamp = hero.querySelector('#brief-stamp');
  if (boardModel.boardReadout(state, inventory).writtenAt && !stamp?.getClientRects().length) fail('The readout does not say when it was written');
  const toggle = hero.querySelector('#progress-toggle');
  const breakdown = hero.querySelector('#progress-breakdown');
  // A scripted click alone bypasses any decorative overlay covering the actual tap target.
  for (const button of [toggle, badge].filter(Boolean)) {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!button.contains(hit)) fail(`A pointer over #${button.id} hits ${hit?.tagName ?? 'nothing'} instead`);
    if (button === toggle) hit.click();
  }
  if (!breakdown.getClientRects().length || breakdown.querySelectorAll('[data-batch-jump]').length !== state.batches.length ||
      !breakdown.querySelector('h3').textContent.includes(percent + '%')) fail('The wheel does not explain its workstream calculations');
  toggle.click();
  if (!breakdown.hidden || toggle.getAttribute('aria-expanded') !== 'false') fail('The progress details do not close');
  return { percent, waiting, open: gaps.summary, stamp: stamp?.textContent.trim().replace(/\s+/g, ' ') ?? 'derived from batch status' };
}

// A readout that has fallen behind the work says so: blocked work surfaces, forgotten work is added, and its age carries a date.
async function honestyView() {
  const saved = JSON.parse(snapshot);
  const fail = message => { throw Error(message); };
  const hero = document.querySelector('#brief');
  const name = 'Verifier blocked work';
  try {
    const next = structuredClone(saved);
    delete next.config.snapshotAt; // Exercise the clock on a live board, including when checking an archive.
    next.batches.push({ id: 'verifier-blocked', name, gates: { Build: 'blocked', Merged: 'pending' }, progress: 40,
      explain: { what: 'A fixture.', why: 'It proves blocked work surfaces.', now: 'Waiting on a fixture credential.' } });
    next.needs_owner = [{ id: 'verifier-decision', title: 'Verifier decision', options: ['Yes', 'No'] }];
    next.brief = { headline: 'Verifier readout: nothing is in flight.', updated_at: new Date(Date.now() - 30 * 3600_000).toISOString(), live: [], in_flight: [], on_you: [] };
    render(next);
    if (batchState(state.batches.at(-1)) !== 'blocked') fail('Could not block a batch for the honesty check');
    const alert = [...hero.querySelectorAll('.brief-alert.blocked')].find(chip => chip.textContent.includes(name));
    if (!alert?.getClientRects().length) fail('Blocked work is not called out in the hero');
    const row = [...hero.querySelectorAll('.brief-flight li')].find(item => item.textContent.includes(name));
    if (!row?.querySelector('.brief-tag')) fail('Active work the readout forgot was not added to In flight and marked');
    const stamp = hero.querySelector('#brief-stamp');
    if (!stamp?.classList.contains('stale') || !/May be out of date/.test(stamp.textContent)) fail('A readout behind the work is not marked as possibly out of date');
    if (!/(Yesterday|[A-Z][a-z]{2} \d{1,2},) \d{1,2}:\d{2}/.test(stamp.textContent) || !/\d+[hd] ago/.test(stamp.textContent)) fail(`A day-old readout shows no date or age: "${stamp.textContent.trim()}"`);
    if (!hero.querySelector('#brief-gap')?.textContent.includes('blocked')) fail('Still open does not mention the blocked work');
    if (Number(hero.querySelector('.wheel-value strong').textContent.replace('%', '')) >= 100) fail('The wheel reads 100% with blocked work');
    if (!hero.querySelector('.wheel #wheel-attention')?.getClientRects().length) fail('The wheel has no badge for a waiting decision');
    if (hero.querySelector('#brief-headline').textContent.trim() !== next.brief.headline) fail('The written headline is not shown in full');

    // Rewritten now, naming everything active: the doubt and the added rows go away; the blocked call-out stays.
    const derived = boardModel.boardReadout({ ...state, brief: undefined }, inventory);
    const rows = list => list.map(({ title, note, batch }) => ({ title, note: note ?? 'In progress.', ...(batch == null ? {} : { batch }) }));
    next.brief = { headline: 'Verifier readout: one workstream is blocked.', updated_at: new Date().toISOString(), live: rows(derived.live), in_flight: rows(derived.flight), on_you: [] };
    next.milestones = (next.milestones ?? []).filter(entry => !(Date.parse(entry?.at) > Date.now() - 5000));
    render(next);
    const fresh = hero.querySelector('#brief-stamp');
    if (!fresh || fresh.classList.contains('stale') || !/^Written /.test(fresh.textContent.trim())) fail(`A current readout is still doubted: "${fresh?.title ?? ''}"`);
    if (hero.querySelector('.brief-flight .brief-tag')) fail('A current readout still shows rows added from live status');
    if (![...hero.querySelectorAll('.brief-alert.blocked')].some(chip => chip.textContent.includes(name))) fail('The blocked call-out disappeared once the readout mentioned it');
    return { stale: stamp.textContent.trim().replace(/\s+/g, ' ') };
  } finally {
    render(saved);
  }
}

// The live panel groups file leases, flags failing checks, shows what merged after the release, and names what it could not read.
function liveSyncView() {
  const fail = message => { throw Error(message); };
  const before = liveSync;
  const at = seconds => new Date(Date.now() - seconds * 1000).toISOString();
  const pullUrl = number => projectGithubUrl('pull', String(number)) ?? `https://github.com/example-org/sample-project/pull/${number}`;
  const pull = (number, extra) => ({ number, title: `Verifier pull ${number}`, url: pullUrl(number), state: 'OPEN', updatedAt: at(600),
    checks: { passed: 3, failed: 0, pending: 0, total: 3 }, closingIssuesReferences: [], ...extra });
  const lease = (glob, seat, issue) => ({ glob, seat, issue, note: 'Fixture lease' });
  const data = {
    enabled: true, checkedAt: at(5),
    release: { ok: true, commit: 'a'.repeat(40), deployedAt: at(26 * 3600),
      mergedSince: [{ number: 990031, url: pullUrl(990031), title: 'Later work' }, { number: 990032, url: pullUrl(990032), title: 'More later work' }] },
    pulls: { ok: true, items: [pull(990041, { checks: { passed: 5, failed: 2, pending: 1, total: 8 } }), pull(990042, { state: 'MERGED', mergedAt: at(3600) })] },
    leases: { ok: true, items: [...Array.from({ length: 40 }, (_, index) => lease(`src/feature-${index}/**`, 'Builder A', 990007)),
      ...Array.from({ length: 3 }, (_, index) => lease(`docs/page-${index}.md`, 'Builder B', 990008)), lease('README.md', 'Builder C')] },
    threads: { ok: true, discoveryOk: true, coordinator: { status: 'building', updatedAt: at(30), model: null, settled: false },
      items: [{ threadId: 'verifier-worker', title: 'Verifier worker', status: 'building', discovered: true, updatedAt: at(20), startedAt: at(900), lastUpdate: 'Running the fixture.' }] },
  };
  const panel = document.querySelector('#live-sync');
  const label = () => document.querySelector('#brief-live-sync')?.textContent.trim() ?? '';
  try {
    applyLiveSync(data);
    if (panel.hidden) fail('The live panel stayed hidden with live sources');
    const groups = panel.querySelectorAll('[data-lease-group]');
    if (groups.length !== 2 || panel.querySelectorAll('#live-sync-body > section:last-child > ul > li').length !== 3) fail(`44 leases from 3 holders render as ${groups.length} groups`);
    if (!/44 files in 3 groups/.test(panel.textContent)) fail('The lease heading does not count files and groups');
    if (panel.querySelector('.checks-failed')?.textContent.trim() !== '2 failed') fail('Failing checks are not called out');
    if (!panel.querySelector('#release-behind')?.textContent.includes('2 pull requests')) fail('Work merged after the release is not shown');
    const team = panel.querySelector('#live-team')?.textContent ?? '';
    if (!/coordinator is working/.test(team) || !/1 worker/.test(team)) fail(`The coordinator and workers read "${team.trim()}"`);
    if (!state.fleet.some(worker => worker.lane === 'Verifier worker' && worker.status === 'building')) fail('A discovered worker did not join the Fleet');
    if (!/^Live synced · /.test(label())) fail(`A complete sync reads "${label()}"`);
    applyLiveSync({ ...data, pulls: { ok: false } });
    if (!/^Live sync missing GitHub · /.test(label())) fail(`A sync without GitHub reads "${label()}"`);
    applyLiveSync({ enabled: true, pulls: { ok: false, pending: true }, threads: { ok: false, pending: true } });
    if (label() !== 'Checking live sources…') fail(`A first read in progress reads "${label()}"`);
    return { groups: groups.length };
  } finally {
    applyLiveSync(before);
  }
}

// A decision is answered from the keyboard, and a reply the coordinator did not receive offers another try.
async function decisionView() {
  const saved = JSON.parse(snapshot);
  const fail = message => { throw Error(message); };
  const dialog = document.querySelector('#owner-dialog');
  const id = 'verifier-decision';
  const press = (target, key) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  try {
    const next = structuredClone(saved);
    next.needs_owner = [{ id, title: 'Verifier decision', summary: 'A fixture decision.', options: ['Ship it', { id: 'wait', label: 'Wait a day', recommended: true }] }];
    next.owner_replies = { ...next.owner_replies, [id]: { saved_at: new Date().toISOString(), clipboard_text: 'Verifier decision\n\nChoice: Wait a day',
      delivered: false, delivery_error: 'The coordinator thread is not configured.' } };
    render(next);
    selectTab('overview', false);
    const card = () => document.querySelector(`#owner-items [data-responder="owner:${id}"]`);
    const picks = [...(card()?.querySelectorAll('[data-pick]') ?? [])];
    if (picks.length !== 2 || picks.some((pick, index) => pick.querySelector('.kbd')?.textContent !== String(index + 1))) fail('The answers on a decision card are not numbered');
    if (!card().querySelector('.owner-saved.undelivered') || !card().querySelector('[data-resend-reply]') || !card().querySelector('[data-copy-reply]')) fail('An undelivered reply offers no second try');
    const tab = view.tab;
    picks[0].focus();
    press(picks[0], '2');
    if (card().querySelector('[data-pick][aria-pressed="true"]')?.dataset.pick !== 'Wait a day') fail('Pressing 2 did not pick the second answer');
    if (view.tab !== tab) fail('A digit pressed inside a decision switched tabs');
    document.activeElement?.blur();
    press(document.body, 'w');
    if (!document.activeElement?.closest('#owner-items, #waiting-on-you')) fail('W did not move to what is waiting on you');
    showOwnerDecision(ownerDecisions.find(item => item.id === id));
    const radios = [...dialog.querySelectorAll('input[name="owner-option"]')];
    if (!dialog.open || radios.length !== 2) fail('The decision dialog did not open with its options');
    if (document.querySelector('#owner-resend').hidden || !/not delivered/.test(document.querySelector('#owner-feedback').textContent)) fail('The dialog offers no second try for an undelivered reply');
    press(dialog.querySelector('.owner-dialog-body'), '1');
    if (!radios[0].checked || document.querySelector('#owner-send').disabled) fail('Pressing 1 in the dialog did not pick the first option');
    return { answers: picks.length };
  } finally {
    if (dialog.open) dialog.close();
    responderDrafts.delete(`owner:${id}`);
    render(saved);
  }
}

// Axis labels stay on the track and never run into each other, at any width.
async function timelineAxisView() {
  if (!leafAvailable('timeline')) return { labels: null };
  const previous = view.tab;
  try {
    selectTab('timeline', false);
    await new Promise(accept => requestAnimationFrame(() => requestAnimationFrame(accept)));
    const ticks = document.querySelector('#waterfall .wf-ticks');
    if (!ticks) return { labels: 0 };
    const track = ticks.getBoundingClientRect();
    const boxes = [...ticks.children].map(label => label.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    if (!boxes.length) throw Error('The timeline axis has no labels');
    boxes.forEach((box, index) => {
      if (box.left < track.left - 1 || box.right > track.right + 1) throw Error(`An axis label leaves the track by ${Math.round(Math.max(track.left - box.left, box.right - track.right))}px`);
      if (index && box.left < boxes[index - 1].right - 0.5) throw Error(`Axis labels overlap by ${Math.round(boxes[index - 1].right - box.left)}px`);
    });
    return { labels: boxes.length };
  } finally {
    selectTab(previous, false);
  }
}

// A file change the watcher misses is picked up by the server's five-second poll, so the wait has to outlast one.
async function readSseFrame(base, event, verify) {
  const response = await fetch(new URL('/api/events', base), { signal: AbortSignal.timeout(12_000) });
  const reader = response.body.getReader();
  try {
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      assert(!done, `SSE closed before ${event}`);
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        if (!frame.startsWith(`event: ${event}\n`)) continue;
        const [, payload] = frame.split('\n');
        const data = JSON.parse(payload.slice(6));
        if (await verify(data)) return;
      }
    }
  } finally {
    await reader.cancel();
  }
}

function boardServiceCheck(directory) {
  const fixture = mkdtempSync(join(tmpdir(), 'board-service-check-'));
  try {
    const dir = join(fixture, 'Sample & <Board>');
    mkdirSync(dir);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 4781 }));
    const service = (command, ...args) => spawnSync(process.execPath,
      [join(directory, 'board-service.mjs'), command, '--dir', dir, ...args],
      { encoding: 'utf8', env: { ...process.env, HOME: fixture, AGENT_TOOLS_CONFIG: undefined } });
    const print = (...args) => {
      const result = service('print-plist', ...args);
      assert.equal(result.status, 0, result.stderr);
      if (process.platform === 'darwin') {
        const linted = spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: result.stdout, encoding: 'utf8' });
        assert.equal(linted.status, 0, linted.stdout + linted.stderr);
      }
      return result.stdout;
    };
    const progress = print();
    assert.equal(print(), progress, 'Plist output changed for the same board');
    assert.match(progress, /<key>Label<\/key><string>com\.agent-skills\.board\.sample-board<\/string>/);
    assert.match(progress, /<key>WorkingDirectory<\/key><string>[^<]+Sample &amp; &lt;Board&gt;<\/string>/);
    assert.match(progress, /<key>DASHBOARD_PORT<\/key><string>4781<\/string>/);
    assert.match(progress, /<key>DASHBOARD_T3_CLI<\/key><string>[^<]+\/\.local\/bin\/t3<\/string>/);
    assert.match(progress, /<key>RunAtLoad<\/key><true\/>\s+<key>KeepAlive<\/key><true\/>/);
    assert.match(progress, /<key>StandardOutPath<\/key><string>[^<]+\/Library\/Logs\/board-sample-board\.log<\/string>/);
    assert.match(progress, /<key>ProgramArguments<\/key><array><string>[^<]+<\/string><string>[^<]+\/server\.mjs<\/string><\/array>/);
    assert.match(print('--port', '65535'), /<key>DASHBOARD_PORT<\/key><string>65535<\/string>/);
    const audit = print('--kind', 'audit', '--name', 'sample-audit', '--server', join(fixture, 'audit server.mjs'),
      '--coordinator-thread-file', 'current seat.txt', '--t3-cli', join(fixture, "Joe's t3"));
    assert.match(audit, /<key>Label<\/key><string>com\.agent-skills\.board\.sample-audit<\/string>/);
    mkdirSync(join(fixture, '.config'));
    writeFileSync(join(fixture, '.config', 'agent-tools.json'), JSON.stringify({ launchdPrefix: 'com.example' }));
    assert.match(print(), /<key>Label<\/key><string>com\.example\.board\.sample-board<\/string>/, 'launchdPrefix from ~/.config/agent-tools.json');
    writeFileSync(join(fixture, '.config', 'agent-tools.json'), JSON.stringify({ launchdPrefix: 'not a prefix' }));
    assert.notEqual(service('print-plist').status, 0, 'An invalid launchdPrefix is refused');
    rmSync(join(fixture, '.config', 'agent-tools.json'));
    assert.match(audit, /<key>AUDIT_PORT<\/key><string>4750<\/string>/);
    assert.match(audit, /<key>AUDIT_T3_CLI<\/key><string>[^<]+\/Joe&apos;s t3<\/string>/);
    assert.match(audit, /<key>AUDIT_COORDINATOR_THREAD_FILE<\/key><string>[^<]+Sample &amp; &lt;Board&gt;\/current seat\.txt<\/string>/);
    assert.match(audit, /<key>ProgramArguments<\/key><array><string>[^<]+<\/string><string>[^<]+\/audit server\.mjs<\/string><string>--dir<\/string><string>[^<]+Sample &amp; &lt;Board&gt;<\/string><\/array>/);
    assert.equal(print('--dir', fixture), print('--dir', fixture, '--kind', 'audit'), 'Auto-detected audit settings differ');
    for (const [flag, value] of [['--name', '../board'], ['--name', 'Upper'], ['--name', 'a'.repeat(50)],
      ['--port', '1e4'], ['--port', '1023'], ['--port', '65536'], ['--port', '4750.5']]) {
      assert.equal(service('print-plist', flag, value).status, 1, `Accepted ${flag} ${value}`);
    }
    assert(!existsSync(join(fixture, 'Library')), 'print-plist wrote service files');
    return 'Both plist kinds, exact arguments, stable labels, XML escaping, invalid options, no writes';
  } finally {
    rmSync(fixture, { recursive: true });
  }
}

async function liveSourcesCheck(directory) {
  const fixture = mkdtempSync(join(tmpdir(), 'progress-board-live-'));
  let child;
  try {
    const writeJson = (file, value) => writeFileSync(join(fixture, file), JSON.stringify(value));
    const cli = (file, body) => writeFileSync(join(fixture, file), '#!/usr/bin/env node\n' + body, { mode: 0o755 });
    copyPage(directory, fixture);
    const config = {
      projectName: 'Sample project', githubOwner: 'example-org', githubRepo: 'sample-project',
      coordinatorThreadFile: 'coordinator', liveSync: {
        github: true, releaseUrl: 'https://release.example.invalid/app-release', fileLeasesPath: 'leases.json',
        t3: { enabled: true },
      },
    };
    writeJson('config.json', config);
    writeJson('state.json', fixtureState);
    writeFileSync(join(fixture, 'coordinator'), 'sample-coordinator\n');
    writeJson('leases.json', { updated_at: fixtureTime, leases: [{ glob: 'src/**', issue: 7, seat: 'Builder' }] });
    writeJson('pulls.json', [{
      number: 12, title: 'Sample pull request', state: 'MERGED', url: fixturePullUrl, updatedAt: fixtureTime, mergedAt: fixtureTime,
      mergeCommit: { oid: fixtureCommit }, reviewDecision: 'APPROVED', isDraft: false,
      closingIssuesReferences: [
        { number: 7, url: 'https://github.com/example-org/sample-project/issues/7' },
        { number: 8, url: 'https://github.com/example-org/other-project/issues/8' },
      ],
      statusCheckRollup: [{ conclusion: 'SUCCESS' }, { state: 'FAILURE' }, { status: 'IN_PROGRESS' }],
    }]);
    cli('gh', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.slice(0, 8).join(' ') !== 'pr list --repo example-org/sample-project --state all --limit 25') process.exit(2);
      fs.appendFileSync('gh-calls', 'list\\n');
      console.log(fs.readFileSync('pulls.json', 'utf8'));
    `);
    const childThread = { ...fixtureWorker, threadId: 'sample-child', title: 'Sample child', status: 'queued',
      projectId: 'sample-project', parentThreadId: 'sample-coordinator', relationshipToParent: 'subagent' };
    const hidden = [
      { ...childThread, threadId: 'unrelated', projectId: 'another-project' },
      { ...childThread, threadId: 'old', status: 'completed' },
      { ...childThread, threadId: 'archived', archived: true },
      { ...childThread, threadId: 'settled', settled: true },
      { ...childThread, threadId: 'non-worker', relationshipToParent: 'related' },
    ];
    writeJson('threads.json', [...hidden, childThread]);
    cli('t3', `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const [group, command, id] = args;
      if (group !== 'thread' || !args.includes('--json')) process.exit(2);
      fs.appendFileSync('t3-calls', command + '\\n');
      const rows = JSON.parse(fs.readFileSync('threads.json', 'utf8'));
      if (command === 'list' && args.slice(2, 4).join(' ') === '--project sample-project') {
        console.log(JSON.stringify(rows));
      } else if (command === 'show' && args[4] === '0' && ['sample-coordinator', 'next-coordinator'].includes(id)) {
        console.log(JSON.stringify({ thread: { threadId: id, projectId: 'sample-project' } }));
      } else if (command === 'show' && args[3] === '--messages' && args[4] === '8') {
        const worker = ${JSON.stringify(fixtureWorker)};
        const thread = id === worker.threadId ? { ...worker, status: 'waiting' } : rows.find(row => row.threadId === id);
        if (!thread) process.exit(2);
        console.log(JSON.stringify({ thread, messages: [
          { role: 'assistant', text: 'Old status.' },
          { role: 'assistant', text: ${JSON.stringify('The Layout check is running with /sample/worktree/run.json after abc1234. ' + 'More checks follow as each stage finishes. '.repeat(6))} },
          { role: 'user', text: 'The board ignores this message.' },
        ] }));
      } else if (command === 'send' && id === '--json') {
        fs.appendFileSync('t3-sends', args[3] + '\\n');
        console.log(JSON.stringify({ delivery: 'queued' }));
      } else process.exit(2);
    `);
    writeFileSync(join(fixture, 'release.mjs'), `
      import { readFileSync } from 'node:fs';
      const nativeNow = Date.now;
      Date.now = () => nativeNow() + Number(readFileSync('clock', 'utf8'));
      const nativeFetch = globalThis.fetch;
      globalThis.fetch = (url, ...args) => url === ${JSON.stringify(config.liveSync.releaseUrl)}
        ? Promise.resolve(Response.json({ source_commit: ${JSON.stringify(fixtureCommit)}, deployed_at: ${JSON.stringify(fixtureTime)} }))
        : nativeFetch(url, ...args);
    `);
    writeFileSync(join(fixture, 'clock'), '0');
    const launch = startProcess(process.execPath, ['--import', './release.mjs', 'server.mjs'], /listening at (http:\/\/\S+)/, {
      cwd: fixture, env: { ...process.env, PATH: [fixture, process.env.PATH].join(delimiter), DASHBOARD_PORT: '0',
        DASHBOARD_T3_CLI: join(fixture, 't3'), T3_ACP_MCP_NODE: '' },
    });
    child = launch.child;
    const base = new URL(await launch.ready);
    base.hostname = '127.0.0.1';
    const fetchLive = async () => {
      const response = await probe(base, '/api/live-sync');
      assert.equal(response.status, 200);
      return JSON.parse(response.body);
    };
    const data = await fetchLive();
    assert(data.enabled && data.threads?.ok && data.pulls?.ok && data.release?.ok && data.leases?.ok);
    assert.deepEqual(data.threads.items.map(({ threadId, status }) => [threadId, status]),
      [[fixtureWorker.threadId, 'building'], [childThread.threadId, 'building']]);
    const [worker, discovered] = data.threads.items;
    assert.equal(worker.model, fixtureWorker.model);
    assert.equal(worker.title, fixtureWorker.title);
    assert.equal(worker.updatedAt, fixtureTime);
    assert(worker.lastUpdate.startsWith('The Layout check is running') && worker.lastUpdate.length <= 140);
    assert(!/sample\/worktree|abc1234|ignores this message/.test(worker.lastUpdate));
    assert.equal(discovered.discovered, true);
    assert.deepEqual(data.pulls.items[0].checks, { passed: 1, failed: 1, pending: 1, total: 3 });
    assert.deepEqual(data.pulls.items[0].closingIssuesReferences, [{ number: 7 }]);
    assert.equal(data.pulls.items[0].reviewDecision, 'APPROVED');
    assert.equal(data.release.deployedAt, fixtureTime);
    assert.deepEqual(data.release.matchesPull, { number: 12, url: fixturePullUrl });
    assert.equal(data.leases.items[0].glob, 'src/**');
    assert.deepEqual(await fetchLive(), data);
    await readSseFrame(base, 'live', snapshot => {
      if (snapshot.leases.items[0].glob === 'ui/**') return true;
      assert.deepEqual(snapshot, data);
      writeJson('leases.json', { updated_at: fixtureTime, leases: [{ glob: 'ui/**', issue: 7 }] });
      return false;
    });
    assert.equal(readFileSync(join(fixture, 'gh-calls'), 'utf8').trim().split('\n').length, 1, 'Lease refresh bypassed GitHub cache');
    assert.equal(readFileSync(join(fixture, 't3-calls'), 'utf8').trim().split('\n').length, 4, 'Lease refresh bypassed T3 cache');
    assert.deepEqual(readJson(join(fixture, 'state.json')), fixtureState, 'Live sync wrote the saved state');
    const reply = async id => {
      const response = await probe(base, '/api/owner-reply', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, title: 'Sample decision', answer: 'Proceed' }),
      });
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).delivered, true);
    };
    await reply('before-handoff');
    const post = (body, headers = {}) => probe(base, '/api/owner-reply', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const sample = { id: 'refused', title: 'Sample decision', answer: 'Proceed' };
    const replies = () => readFileSync(join(fixture, 'owner-replies.json'), 'utf8');
    const savedReplies = replies();
    assert.equal((await post(sample, { Origin: 'https://example.invalid' })).status, 403, 'A foreign origin saved an owner reply');
    assert.equal((await post(sample, { Host: 'board.example.invalid' })).status, 403, 'A foreign host saved an owner reply');
    assert.equal((await probe(base, '/api/owner-reply', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(sample) })).status, 415);
    assert.equal((await post({ id: 'refused', title: 'Sample decision' })).status, 400, 'An empty owner reply was saved');
    assert.equal((await post({ id: 'never-sent', resend: true })).status, 404, 'A resend invented a reply');
    assert.equal(replies(), savedReplies, 'A refused request changed the saved replies');
    // A reply the coordinator did not receive stays saved; sending it again delivers the same words without a second record.
    const stored = JSON.parse(savedReplies);
    writeJson('owner-replies.json', [...stored, { id: 'undelivered', title: 'Sample decision', option: 'Wait', answer: '', saved_at: fixtureTime,
      delivered: false, delivery_error: 'The coordinator thread is not configured.' }]);
    const resent = await post({ id: 'undelivered', resend: true });
    assert.equal(resent.status, 200);
    const receipt = JSON.parse(resent.body);
    assert(receipt.ok && receipt.saved && receipt.delivered === true && !receipt.deliveryError && receipt.clipboard_text.includes('Choice: Wait'), 'The resend did not report delivery');
    const afterResend = JSON.parse(replies());
    assert.equal(afterResend.length, stored.length + 1, 'A resend saved a second record');
    assert(afterResend.at(-1).delivered === true && !afterResend.at(-1).delivery_error && afterResend.at(-1).saved_at === fixtureTime);
    assert.match(readFileSync(join(fixture, 't3-sends'), 'utf8'), /^sample-coordinator\nsample-coordinator\n$/);
    writeJson('owner-replies.json', stored);
    writeFileSync(join(fixture, 't3-sends'), 'sample-coordinator\n');
    const incoming = { ...childThread, threadId: 'next-child', status: 'starting', parentThreadId: 'next-coordinator' };
    const outgoing = [childThread, ...Array.from({ length: 10 }, (_, i) => ({
      ...childThread, threadId: `outgoing-${i}`, status: i % 2 ? 'waiting' : 'running',
    }))];
    writeJson('threads.json', [...hidden, ...outgoing, incoming]);
    writeFileSync(join(fixture, 'coordinator'), 'next-coordinator\t2026-01-02\n');
    await reply('after-handoff');
    assert.equal(readFileSync(join(fixture, 't3-sends'), 'utf8'), 'sample-coordinator\nnext-coordinator\n');
    await readSseFrame(base, 'live', snapshot => {
      assert.deepEqual(snapshot.threads.items.map(({ threadId }) => threadId),
        [fixtureWorker.threadId, incoming.threadId, ...outgoing.slice(0, 8).map(({ threadId }) => threadId)]);
      return true;
    });
    writeFileSync(join(fixture, 'pulls.json'), 'invalid JSON');
    writeFileSync(join(fixture, 'clock'), '61000');
    const offline = await fetchLive();
    assert.equal(offline.pulls.stale, true);
    assert.deepEqual(offline.pulls.items, data.pulls.items);
    assert(offline.release.ok && offline.threads.ok && offline.leases.ok);
    return 'Four sources, cached HTTP and SSE, coordinator rotation, worker cap, reply routing, refusals and resend, source fallback';
  } finally {
    try { await stop(child); } finally { rmSync(fixture, { recursive: true, force: true }); }
  }
}

// T3 lists the workers a coordinator has delegated on the coordinator's own thread, so the board reads them from there
// and never asks for the slow project-wide thread list.
async function delegatedWorkersCheck(directory) {
  const fixture = mkdtempSync(join(tmpdir(), 'progress-board-delegated-'));
  let child;
  try {
    copyPage(directory, fixture);
    const writeJson = (file, value) => writeFileSync(join(fixture, file), JSON.stringify(value));
    writeJson('config.json', { projectName: 'Sample project', githubOwner: 'example-org', githubRepo: 'sample-project',
      coordinatorThreadFile: 'coordinator', liveSync: { github: false, t3: { enabled: true } } });
    writeJson('state.json', fixtureState);
    writeFileSync(join(fixture, 'coordinator'), 'sample-coordinator\n');
    const task = (childThreadId, description, kind = 'subagent') => ({ taskId: `task-${childThreadId}`, kind, description, childThreadId });
    writeJson('threads.json', {
      'sample-coordinator': { status: 'running', model: 'example-model', updatedAt: fixtureTime, pendingBackgroundTasks: [
        task('worker-a', 'Build the parser'), task('watcher', 'Watch the tests', 'monitor'), task('worker-b', 'Review the parser'),
        task('worker-gone', 'Finished already'), task('worker-lost', 'Unreadable worker')] },
      'worker-a': { title: '', status: 'running', model: 'example-model', createdAt: '2026-01-02T02:00:00Z', updatedAt: fixtureTime,
        pullRequests: [{ number: 12, url: fixturePullUrl }, { number: 3, url: 'https://example.invalid/pull/3' }],
        pendingBackgroundTasks: [task('worker-c', 'Check the fixtures')] },
      'worker-b': { title: 'Review the parser', status: 'waiting', updatedAt: fixtureTime },
      'worker-c': { title: 'Check the fixtures', status: 'running', updatedAt: fixtureTime },
      'worker-gone': { title: 'Finished already', status: 'completed', updatedAt: fixtureTime },
      [fixtureWorker.threadId]: { ...fixtureWorker, status: 'running' },
    });
    writeFileSync(join(fixture, 't3'), `#!/usr/bin/env node
      const fs = require('node:fs');
      const [group, command, id] = process.argv.slice(2);
      fs.appendFileSync('t3-calls', command + ' ' + id + '\\n');
      const thread = JSON.parse(fs.readFileSync('threads.json', 'utf8'))[id];
      if (group !== 'thread' || command !== 'show' || !thread) process.exit(2);
      console.log(JSON.stringify({ thread: { threadId: id, ...thread }, messages: [{ role: 'assistant', text: 'Working on ' + id + '.' }] }));
    `, { mode: 0o755 });
    const launch = startProcess(process.execPath, ['server.mjs'], /listening at (http:\/\/\S+)/, {
      cwd: fixture, env: { ...process.env, DASHBOARD_PORT: '0', DASHBOARD_T3_CLI: join(fixture, 't3'), T3_ACP_MCP_NODE: '' },
    });
    child = launch.child;
    const base = new URL(await launch.ready);
    base.hostname = '127.0.0.1';
    const response = await probe(base, '/api/live-sync', { timeout: 15000 });
    assert.equal(response.status, 200);
    const { threads } = JSON.parse(response.body);
    assert(threads?.ok && threads.discoveryOk === true, 'Delegated workers were not discovered');
    assert(!threads.partial, 'A discovered worker that had finished marked the sync as partial');
    assert.deepEqual(threads.coordinator, { status: 'building', model: 'example-model', updatedAt: fixtureTime, settled: false });
    const byId = Object.fromEntries(threads.items.map(item => [item.threadId, item]));
    assert.deepEqual(Object.keys(byId).sort(), [fixtureWorker.threadId, 'worker-a', 'worker-b', 'worker-c', 'worker-lost'].sort(),
      'Expected the tracked worker, three running delegates (one two levels down) and the unreadable one; not the monitor or the finished worker');
    assert.equal(byId['worker-a'].title, 'Build the parser', 'An untitled worker did not take its task description');
    assert.equal(byId['worker-a'].startedAt, '2026-01-02T02:00:00Z');
    assert.deepEqual(byId['worker-a'].pulls, [{ number: 12, url: fixturePullUrl }]);
    assert.equal(byId['worker-a'].lastUpdate, 'Working on worker-a.');
    assert.equal(byId['worker-lost'].title, 'Unreadable worker');
    assert(threads.items.every(item => item.status === 'building'));
    assert(['worker-a', 'worker-b', 'worker-c', 'worker-lost'].every(id => byId[id].discovered) && !byId[fixtureWorker.threadId].discovered);
    const calls = readFileSync(join(fixture, 't3-calls'), 'utf8').trim().split('\n');
    assert(!calls.some(call => call.startsWith('list')), 'The board asked T3 for the whole project thread list');
    const fleet = overlayLiveSync(fixtureState, { enabled: true, threads }).fleet;
    const shown = fleet.find(worker => worker.lane === 'Build the parser');
    assert(shown && shown.status === 'building' && shown.pr === 12 && shown.url === fixturePullUrl, 'A discovered worker did not reach the Fleet with its pull request');
    return `${threads.items.length} workers from ${calls.length} thread reads, two levels deep, no project list`;
  } finally {
    try { await stop(child); } finally { rmSync(fixture, { recursive: true, force: true }); }
  }
}

const lineageThreadId = 'fixture-t3-worker';
const lineageEvents = [
  { role: 'assistant', kind: 'thinking', title: 'Thinking', text: 'Reading the acceptance tests before changing the parser.' },
  { role: 'tool', kind: 'command', title: 'npm test -- parser', text: '12 passing' },
  { role: 'tool', kind: 'tool', title: 'read_file', text: 'Read the parser module.' },
  { role: 'assistant', kind: 'message', title: 'Assistant', text: 'The parser keeps blank lines. api_key=sk-fixture-secret' },
  { role: 'assistant', kind: 'result', title: 'Result', text: 'Two files changed; 12 tests pass.' },
  { role: 'system', kind: 'status', title: 'Status', text: 'Waiting for review.' },
];

// A board copy that tracks five T3 workers through a stub T3 CLI; the streaming worker's events live in a file the checks append to.
async function startLineageFixture(directory) {
  const fixture = mkdtempSync(join(tmpdir(), 'progress-board-lineage-'));
  const writeJson = (file, value) => writeFileSync(join(fixture, file), JSON.stringify(value));
  copyPage(directory, fixture);
  copyFileSync(join(directory, 'how-it-works.json'), join(fixture, 'how-it-works.json'));
  const now = Date.now();
  const at = seconds => new Date(now - seconds * 1000).toISOString();
  const worker = (threadId, title, status, model, started, updated) => ({ threadId, title, status, model, createdAt: at(started), updatedAt: at(updated) });
  const threads = {
    [lineageThreadId]: { thread: worker(lineageThreadId, 'Implement the parser fix', 'running', 'gpt-6.2-sol-high', 138, 2), events: lineageEvents },
    'fixture-t3-review': { thread: worker('fixture-t3-review', 'Review the lineage panel', 'running', 'claude-opus-5-5', 42, 5),
      messages: [{ role: 'user', text: 'Check the panel at phone width.' }, { role: 'assistant', text: 'Reading the board template.' }, { role: 'tool', text: 'Read index.html' }] },
    'fixture-t3-done': { thread: worker('fixture-t3-done', 'Draft the scope', 'completed', 'claude-opus-5-5', 900, 657), messages: [{ role: 'assistant', text: 'Drafted the scope.' }] },
    'fixture-t3-failed': { thread: worker('fixture-t3-failed', 'Drive the checks', 'failed', 'gemini-4-neon-high', 1500, 1439), messages: [{ role: 'assistant', text: 'The checks could not start.' }] },
    'fixture-t3-idle': { thread: worker('fixture-t3-idle', 'Wait for the merge', 'idle', 'gpt-6.2-terra-high', 2400, 2388), messages: [] },
  };
  const threadsFile = join(fixture, 'threads.json');
  writeFileSync(threadsFile, JSON.stringify(threads));
  const state = readJson(join(directory, 'state.json'));
  writeJson('state.json', { ...state, fleet: [...(state.fleet ?? []), ...Object.values(threads).map(({ thread }) =>
    ({ lane: 'Worker', title: thread.title, threadId: thread.threadId, status: 'building' }))] });
  writeJson('config.json', { projectName: 'Lineage fixture', liveSync: { github: false, t3: { enabled: true, cli: join(fixture, 't3') } } });
  writeFileSync(join(fixture, 't3'), `#!/usr/bin/env node
    const [group, command, id] = process.argv.slice(2);
    const found = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(threadsFile)}, 'utf8'))[id];
    if (group !== 'thread' || command !== 'show' || !found) process.exit(2);
    console.log(JSON.stringify(found));
  `, { mode: 0o755 });
  // Appends one event to the streaming worker, as T3 does while it runs.
  const append = text => {
    const saved = readJson(threadsFile);
    saved[lineageThreadId].events.push({ role: 'assistant', kind: 'message', title: 'Assistant', text });
    writeFileSync(threadsFile, JSON.stringify(saved));
  };
  const launch = startProcess(process.execPath, ['server.mjs'], /listening at (http:\/\/\S+)/,
    { cwd: fixture, env: { ...process.env, DASHBOARD_PORT: '0' } });
  const close = async () => { try { await stop(launch.child); } finally { rmSync(fixture, { recursive: true, force: true }); } };
  try {
    const base = new URL(await launch.ready);
    base.hostname = '127.0.0.1';
    return { base, append, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// The server keeps a T3 transcript for three seconds; a check that waits on a new event first lets that copy expire.
const sessionCacheExpiry = () => new Promise(accept => setTimeout(accept, 3200));

async function lineageSessionCheck({ base, append }) {
  const get = async query => {
    const response = await probe(base, '/api/lineage-session?' + query);
    return { status: response.status, body: response.body ? JSON.parse(response.body) : null };
  };
  const invalid = ['source=disk&id=x', `source=foreman&id=${lineageThreadId}`, 'source=t3&id=a%2F..%2Fb',
    'source=t3&id=..%252Fsecret', `source=t3&id=${lineageThreadId}&after=-1`];
  for (const query of invalid) assert.equal((await get(query)).status, 400, query);
  assert.equal((await get('source=t3&id=untracked-thread')).status, 404, 'An untracked thread was served');
  const live = await get(`source=t3&id=${lineageThreadId}&after=0`);
  assert.equal(live.status, 200);
  assert(live.body.ok && live.body.running, 'The running worker did not report a running session');
  assert.deepEqual([...new Set(live.body.events.map(event => event.kind))].sort(), ['command', 'message', 'result', 'status', 'thinking', 'tool']);
  assert(!JSON.stringify(live.body).includes('sk-fixture-secret'), 'A secret in the transcript reached the session response');
  assert.equal(live.body.nextOffset, lineageEvents.length);
  append('Appended after the first read.');
  await sessionCacheExpiry();
  const more = await get(`source=t3&id=${lineageThreadId}&after=${live.body.nextOffset}`);
  assert.deepEqual(more.body.events.map(event => event.detail), ['Appended after the first read.'], 'The offset read did not return only the new event');
  const other = await get('source=t3&id=fixture-t3-review&after=0');
  assert.equal(other.status, 200);
  assert(other.body.running && other.body.events.length === 3 && other.body.nextOffset === 3, 'The second tracked T3 thread did not stream its messages');
  return `${invalid.length} invalid → 400, untracked → 404, ${live.body.events.length} events + 1 by offset, second worker ${other.body.events.length} events`;
}

async function lineageBrowserCheck(browser, viewport, theme, lineage, observations, errors) {
  const page = await browser.newPage(viewport, theme);
  try {
    await page.goto(lineage.base.href);
    await ready(page);
    const current = await page.evaluate(() => document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
    if (current !== theme) await click(page, '#theme', 'the theme switch');
    const heading = await waitFor(page, () => {
      const box = document.querySelector('#lineage');
      return box && !box.hidden && box.querySelectorAll('[aria-label="Running agents"] .lin-row').length === 2
        ? box.querySelector('h2').textContent.replace(/\s+/g, ' ').trim() : null;
    }, 'two running Lineage rows');
    assert.equal(heading, 'Lineage · 2 running');
    const toggle = await page.evaluate(() => {
      const button = document.querySelector('#lin-prev-toggle');
      return { expanded: button?.getAttribute('aria-expanded'), count: button?.querySelector('.lin-count')?.textContent };
    });
    assert.deepEqual(toggle, { expanded: 'false', count: '3' }, 'Previous agents should start collapsed with 3 agents');
    await click(page, '#lin-prev-toggle', 'Previous agents');
    await waitFor(page, () => {
      const list = document.querySelector('#lin-prev');
      const rows = [...document.querySelectorAll('#lin-prev .lin-row')];
      return list?.classList.contains('open') && !list.inert && rows.length === 3 &&
        rows.every(row => row.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1 && row.getBoundingClientRect().height > 30);
    }, 'expanded Previous agents');
    observations.push({ name: 'Live / Lineage', ...(await page.evaluate(auditView)) });

    const row = `[data-lineage="t3:${lineageThreadId}"]`;
    await page.evaluate(row => document.querySelector(row).focus(), row);
    await click(page, row, 'the running T3 worker');
    const opened = await waitFor(page, () => {
      const dialog = document.querySelector('#session-viewer');
      const events = [...dialog.querySelectorAll('#sv-feed .sv-ev')];
      return dialog.open && events.length >= 6 && document.querySelector('#sv-live-text').textContent === 'Streaming live'
        ? { modal: dialog.matches(':modal') && dialog.getAttribute('aria-modal') === 'true', count: events.length,
          kinds: [...new Set(events.map(event => event.classList[1]))].sort(), title: document.querySelector('#sv-title').textContent } : null;
    }, 'the live session events');
    assert(opened.modal, 'The session viewer is not a modal dialog');
    assert.equal(opened.title, 'Implement the parser fix');
    assert(await page.evaluate(() => document.querySelector('#sv-chips').textContent.includes('T3 subagent')), 'The session viewer does not name its source');
    assert.deepEqual(opened.kinds, ['command', 'message', 'result', 'status', 'thinking', 'tool']);
    const marker = `Appended at ${viewport.width}×${viewport.height} ${theme}`;
    lineage.append(marker);
    await sessionCacheExpiry();
    await waitFor(page, (marker, count) => {
      const events = document.querySelectorAll('#sv-feed .sv-ev');
      return events.length === count + 1 && events[count].textContent.includes(marker);
    }, 'the next poll appending exactly one event', marker, opened.count);
    observations.push({ name: 'Session viewer', ...(await page.evaluate(auditView)) });
    await page.evaluate(() => document.querySelector('#session-viewer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await waitFor(page, row => !document.querySelector('#session-viewer').open && document.activeElement === document.querySelector(row),
      'Esc closing the viewer and restoring focus', row);
    const polls = () => page.requests.filter(url => url.includes('/api/lineage-session')).length;
    const before = polls();
    await new Promise(accept => setTimeout(accept, 3500));
    assert.equal(polls(), before, 'The closed viewer kept polling');

    await click(page, '[data-lineage="t3:fixture-t3-review"]', 'the second running T3 worker');
    await waitFor(page, () => document.querySelector('#session-viewer').open && document.querySelectorAll('#sv-feed .sv-ev').length === 3 &&
      document.querySelector('#sv-title').textContent === 'Review the lineage panel', 'the second worker\'s session events');
    await click(page, '#sv-close', 'Close');
    await waitFor(page, () => !document.querySelector('#session-viewer').open, 'Close shutting the viewer');
    return `2 running, 3 previous, ${opened.count} live events + 1 appended, second worker 3 events, Esc restores focus`;
  } finally {
    errors.push(...page.errors);
    await page.close();
  }
}

async function httpChecks(base, config, contract, rule) {
  let data;
  const embeddedBlueprints = new Map();
  await check('HTTP state', async () => {
    const response = await probe(base, '/api/state');
    assert.equal(response.status, rule('http-state').status);
    data = JSON.parse(response.body);
    for (const key of rule('http-state').keys) assert(Object.hasOwn(data, key), `Missing state key "${key}"`);
    assert.equal(data.config?.projectName, config.projectName);
    assert(Array.isArray(data.batches) && data.batches.length, 'No batches');
  });
  await check('SSE initial state', async () => {
    const expected = rule('http-events');
    const response = await fetch(new URL('/api/events', base), { signal: AbortSignal.timeout(5000) });
    const reader = response.body?.getReader();
    try {
      assert.equal(response.status, expected.status);
      assert.equal(response.headers.get('content-type')?.split(';')[0], expected.contentType);
      assert(reader, 'Missing event stream body');
      const decoder = new TextDecoder();
      let buffer = '';
      let frame;
      while (!frame) {
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        frame = frames.find(frame => frame.startsWith('event: state\n'));
        if (frame) break;
        const { value, done } = await reader.read();
        assert(!done, 'Event stream closed before its initial state');
        buffer += decoder.decode(value, { stream: true });
      }
      const [, payload] = frame.split('\n');
      assert(payload?.startsWith('data: '), 'Missing state event data');
      const streamed = JSON.parse(payload.slice(6));
      assert.equal(streamed.config?.projectName, config.projectName);
      assert(Array.isArray(streamed.batches) && streamed.batches.length, 'State event has no batches');
      return 'Initial state received';
    } finally {
      await reader?.cancel();
    }
  });
  await check('HTTP page, assets and policy', async () => {
    const expected = rule('page-policy');
    const page = await probe(base, '/');
    assert.equal(page.status, 200);
    const policy = page.headers['content-security-policy'] ?? '';
    const part = name => policy.match(new RegExp(`(?:^|;\\s*)${name} ([^;]*)`))?.[1] ?? '';
    for (const [name, value] of Object.entries(expected.directives)) assert.equal(part(name), value, `Page policy ${name} is "${part(name)}"`);
    const scripts = part('script-src').split(/\s+/);
    assert(scripts.includes("'self'") && scripts.every(source => source === "'self'" || /^'sha256-[A-Za-z0-9+/=]+'$/.test(source)), `Page scripts may come from ${part('script-src')}`);
    assert(!/frame-ancestors/.test(policy), 'The page must stay embeddable in the T3 drawer');
    const loaded = [...page.body.matchAll(/<(?:script|link|img|iframe|source|audio|video)\b[^>]*?\s(?:src|href)=["']([^"']+)["']/gi)].map(match => match[1]);
    const offsite = loaded.filter(url => /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url));
    assert.equal(offsite.length, 0, `The page loads ${offsite[0]}`);
    for (const [path, type] of Object.entries(expected.assets)) {
      assert(loaded.includes(path), `The page does not load ${path}`);
      const asset = await probe(base, path);
      assert.equal(asset.status, 200, `${path} returned HTTP ${asset.status}`);
      assert.equal(asset.headers['content-type']?.split(';')[0], type);
      if (type === 'text/css') assert(!/@import|url\(\s*["']?(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(asset.body), `${path} reaches outside the board`);
    }
    for (const path of ['/', '/api/state', ...Object.keys(expected.assets)]) {
      const { headers } = await probe(base, path);
      for (const [name, value] of Object.entries(expected.headers)) assert.equal(headers[name], value, `${path} ${name}`);
    }
    return `${scripts.length - 1} hashed inline script, ${Object.keys(expected.assets).length} same-origin assets, no off-site loads`;
  });
  await check('HTTP health and runtime', async () => {
    const response = await probe(base, '/api/health');
    assert.equal(response.status, rule('http-health').status);
    assert.deepEqual(JSON.parse(response.body), { ok: true, runtime: contract.runtime.version });
    assert.equal(data.runtime, contract.runtime.version, 'The running server is on another runtime than this directory; restart it');
    assert(Number.isFinite(data.state_mtime), '/api/state does not say when the board data was saved');
    return `runtime ${contract.runtime.version}`;
  });
  await check('HTTP contract', async () => {
    const response = await probe(base, '/board-contract.json');
    assert.equal(response.status, rule('http-contract').status);
    assert.deepEqual(JSON.parse(response.body), contract);
    const mutation = await probe(base, '/board-contract.json', { method: 'POST' });
    assert([403, 404, 405].includes(mutation.status), `Contract accepted a POST with HTTP ${mutation.status}`);
  });
  await check('HTTP guide', async () => {
    const response = await probe(base, '/how-it-works.json');
    assert.equal(response.status, rule('http-guide').status);
    assert(Array.isArray(JSON.parse(response.body).phaseDefinitions), 'Guide does not contain phase definitions');
  });
  for (const { slug } of config.blueprints ?? []) {
    await check(`HTTP blueprint ${slug}`, async () => {
      const response = await probe(base, `/blueprints/${slug}/index.html`);
      assert.equal(response.status, rule('http-blueprints').status);
      assert(hasBlueprintThemeBridge(response.body), 'Missing same-origin theme bridge');
      const data = response.body.match(/<script\b(?=[^>]*\sid=["'](?:blueprint-data|blueprint)["'])(?=[^>]*\stype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script\s*>/i);
      if (!data) return;
      const diagrams = (JSON.parse(data[1]).sections ?? []).filter(section => section?.diagram);
      const localSvgs = diagrams.filter(({ diagram }) => /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*\.svg$/i.test(diagram));
      if (!localSvgs.length) return;
      const script = response.body.match(/<script id="blueprint-svgs" type="application\/json">([^<]*)<\/script>/);
      assert(script, 'Missing inline blueprint-svgs JSON');
      const svgs = JSON.parse(script[1]);
      for (const { diagram } of localSvgs) {
        assert(Object.hasOwn(svgs, diagram) && typeof svgs[diagram] === 'string' && svgs[diagram].length, `Missing embedded SVG "${diagram}"`);
      }
      embeddedBlueprints.set(slug, { localSvgs, allEmbedded: localSvgs.length === diagrams.length });
      return `${localSvgs.length} diagrams embedded inline`;
    });
  }
  const unlisted = 'https://example.invalid/repository/issues/1';
  async function openUrl(origin, expected) {
    const response = await probe(base, '/api/open-url', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ url: unlisted }),
    });
    assert.equal(response.status, expected);
  }
  await check('HTTP live sync', async () => {
    const response = await probe(base, '/api/live-sync', { timeout: 15000 });
    assert.equal(response.status, rule('http-live-sync').status);
    const body = JSON.parse(response.body);
    assert.equal(typeof body.enabled, 'boolean', 'live-sync must say whether it is enabled');
    if (!config.liveSync) assert.equal(body.enabled, false, 'live-sync is on without config.liveSync');
    const sources = ['release', 'pulls', 'leases', 'threads'].filter(key => body[key]?.ok).length;
    return body.enabled ? `enabled, ${sources} source${sources === 1 ? '' : 's'} answered` : 'not configured';
  });
  await check('Unlisted URL refused', () => openUrl(base.origin, rule('open-url-allowlist').status));
  await check('Foreign origin refused', () => openUrl('https://example.invalid', rule('open-url-origin').status));
  await check('Blueprint paths contained', async () => {
    const paths = ['/blueprints/../config.json', '/blueprints/..%2fconfig.json'];
    for (const { slug } of config.blueprints ?? []) paths.push(
      `/blueprints/${slug}/../config.json`, `/blueprints/${slug}/%2e%2e/config.json`, `/blueprints/${slug}/..%2fconfig.json`);
    for (const path of paths) {
      const { status } = await probe(base, path);
      assert(rule('blueprint-traversal').statuses.includes(status), `${path} returned HTTP ${status}`);
    }
    return `${paths.length} raw request paths`;
  });
  return { state: data, embeddedBlueprints };
}

function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  const pending = new Map();
  const listeners = new Set();
  const ready = new Promise((accept, reject) => {
    socket.addEventListener('open', accept, { once: true });
    socket.addEventListener('error', () => reject(Error('Cannot connect to Chrome DevTools')), { once: true });
  });
  let id = 0;
  socket.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.id) pending.get(data.id)?.(data);
    else for (const listener of listeners) listener(data);
  });
  return {
    ready, close: () => socket.close(), listeners,
    send(method, params = {}, sessionId) {
      return new Promise((accept, reject) => {
        const call = ++id;
        const timer = setTimeout(() => {
          pending.delete(call);
          reject(Error(`Chrome DevTools response timed out for ${method}`));
        }, 8000);
        pending.set(call, reply => {
          clearTimeout(timer);
          pending.delete(call);
          reply.error ? reject(Error(reply.error.message)) : accept(reply.result);
        });
        socket.send(JSON.stringify({ id: call, method, params, sessionId }));
      });
    },
  };
}

function browserExecutable() {
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['google-chrome', 'chromium', 'chromium-browser'];
  const paths = [
    process.env.BOARD_CHROME, process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...(process.env.PATH ?? '').split(delimiter).flatMap(dir => names.map(name => join(dir, name))),
  ];
  return paths.find(path => path && existsSync(path));
}

function recordFramePaint() {
  if (window === window.top) return;
  window.boardThemePaints = [];
  function sample() {
    if (document.body) {
      const frame = document.querySelector('.diagram-frame, .frame');
      window.boardThemePaints.push([
        getComputedStyle(document.body).backgroundColor,
        ...(frame ? [getComputedStyle(frame).backgroundColor] : []),
      ]);
    }
    if (window.boardThemePaints.length < 12) requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);
}

async function cdpBrowser(executable) {
  const profile = mkdtempSync(join(tmpdir(), 'board-verifier-chrome-'));
  const { child, ready } = startProcess(executable, ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'], /DevTools listening on (ws:\/\/\S+)/);
  const close = async () => {
    await stop(child);
    rmSync(profile, { recursive: true, force: true, maxRetries: 2 });
  };
  let client;
  try {
    client = connect(await ready);
    await client.ready;
  } catch (error) {
    client?.close();
    await close();
    throw error;
  }
  return {
    async close() {
      client.close();
      await close();
    },
    async newPage({ width, height }, theme) {
      const { browserContextId } = await client.send('Target.createBrowserContext');
      const { targetId } = await client.send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
      const send = (method, params) => client.send(method, params, sessionId);
      const errors = [];
      const requests = [];
      const listener = ({ method, params, sessionId: origin }) => {
        if (origin !== sessionId) return;
        if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
        if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map(arg => arg.value ?? arg.description ?? arg.type).join(' '));
        if (method === 'Log.entryAdded' && params.entry.level === 'error' && params.entry.source !== 'javascript') errors.push(params.entry.text);
        if (method === 'Network.requestWillBeSent') requests.push(params.request.url);
      };
      client.listeners.add(listener);
      await send('Page.enable');
      await send('Runtime.enable');
      await send('Log.enable');
      await send('Network.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${recordFramePaint})()` });
      return {
        errors, requests,
        async evaluate(fn, ...args) {
          const expression = `(${fn})(...${JSON.stringify(args)})`;
          const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        },
        async goto(url) {
          const result = await send('Page.navigate', { url });
          if (result.errorText) throw Error(result.errorText);
        },
        reload: () => send('Page.reload'),
        async close() {
          client.listeners.delete(listener);
          await client.send('Target.disposeBrowserContext', { browserContextId });
        },
      };
    },
  };
}

async function openBrowser(engine = 'chromium') {
  // BOARD_PLAYWRIGHT names a Playwright package directory when none is installed beside this file.
  const packaged = process.env.BOARD_PLAYWRIGHT;
  const playwright = packaged ? await import(pathToFileURL(join(resolve(packaged), 'index.mjs')).href)
    : await import('playwright').catch(error => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      return null;
    });
  const executablePath = engine === 'chromium' ? browserExecutable() : undefined;
  if (engine === 'webkit' && (!playwright || !existsSync(playwright.webkit.executablePath()))) return null;
  if (playwright) {
    const browser = await playwright[engine].launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    return {
      close: () => browser.close(),
      async newPage(viewport, colorScheme) {
        const context = await browser.newContext({ viewport, colorScheme });
        await context.addInitScript(recordFramePaint);
        const page = await context.newPage();
        const errors = [];
        const requests = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        page.on('request', request => requests.push(request.url()));
        return {
          errors, requests, close: () => context.close(), goto: url => page.goto(url), reload: () => page.reload(),
          evaluate: (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`),
        };
      },
    };
  }
  if (executablePath && typeof WebSocket === 'function') return cdpBrowser(executablePath);
  throw Error('Browser checks require Playwright with Chromium or local Chrome with Node WebSocket support. Set BOARD_CHROME or explicitly use --skip-browser.');
}

async function waitFor(page, fn, label, ...args) {
  const until = Date.now() + 5000;
  do {
    try {
      const result = await page.evaluate(fn, ...args);
      if (result) return result;
    } catch (error) {
      if (!/context|navigat|missing document/i.test(error.message)) throw error;
    }
    await new Promise(accept => setTimeout(accept, 50));
  } while (Date.now() < until);
  throw Error(`Did not observe ${label}`);
}

async function blueprintBrowserChecks(browser, engine, base, embeddedBlueprints) {
  for (const [slug, { localSvgs, allEmbedded }] of embeddedBlueprints) {
    await check(`Inline Blueprint ${slug} ${engine}`, async () => {
      const url = new URL(`/blueprints/${slug}/index.html`, base);
      const page = await browser.newPage({ width: 390, height: 844 }, 'light');
      try {
        await page.goto(url.href);
        const ids = localSvgs.map(({ id }) => id);
        const { inline, fallbacks } = await waitFor(page, ids => {
          if (document.readyState !== 'complete' || !document.getElementById('blueprint-svgs')) return null;
          const inline = ids.filter(id => document.getElementById(id)?.querySelector('.diagram svg')).length;
          const fallbacks = document.querySelectorAll('.fallback').length;
          return inline === ids.length || fallbacks ? { inline, fallbacks } : null;
        }, 'all embedded diagrams to render', ids);
        assert.equal(inline, ids.length, 'Missing inline SVGs');
        assert.equal(fallbacks, 0, 'Found diagram fallbacks');
        assert.deepEqual(page.errors, [], 'Blueprint reported browser errors');
        const svgUrls = new Set(localSvgs.map(({ diagram }) => new URL(diagram, url).href));
        const requests = page.requests.filter(request => allEmbedded
          ? /^https?:/.test(request) && request !== url.href
          : svgUrls.has(request));
        assert.equal(requests.length, 0, `Unexpected sub-requests: ${requests.join(', ')}`);
        return `${inline} inline SVGs, 0 fallbacks, 0 ${allEmbedded ? 'network' : 'embedded SVG'} sub-requests`;
      } finally {
        await page.close();
      }
    });
  }
}

const selected = (page, selector, key) => page.evaluate((selector, key) => {
  const element = [...document.querySelectorAll(selector)].find(button => button.dataset[key] !== undefined &&
    (button.getAttribute('aria-selected') === 'true' || button.getAttribute('aria-pressed') === 'true' || button.classList.contains('selected')));
  return element?.dataset[key] ?? null;
}, selector, key);

async function click(page, selector, label = selector) {
  await waitFor(page, selector => {
    const element = document.querySelector(selector);
    if (!element?.getClientRects().length) return false;
    element.click();
    return true;
  }, label, selector);
}

async function ready(page) {
  try {
    await waitFor(page, () => Boolean(document.querySelector('.wheel .wheel-value, [data-board-progress]')), 'the Overview wheel');
  } catch (error) {
    const loadError = await page.evaluate(() => document.querySelector('#error')?.textContent?.trim()).catch(() => '');
    const diagnostic = loadError || page.errors[0];
    throw diagnostic ? Error(`${error.message}. ${diagnostic}`) : error;
  }
}

function auditView() {
  const shown = node => Boolean(node?.getClientRects().length);
  const viewport = { overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth), tabs: [] };
  for (const tab of document.querySelectorAll('.dashboard-tabs [role="tab"], nav[aria-label="Board views"] [role="tab"]')) {
    if (!shown(tab)) continue;
    const clipping = tab.getBoundingClientRect().right - tab.closest('nav').getBoundingClientRect().right;
    viewport.tabs.push({ label: tab.textContent.trim(), clipping });
  }
  const rgba = value => {
    if (value.startsWith('color(srgb ')) {
      const [r, g, b, a = 1] = value.match(/[\d.]+/g).map(Number);
      return [r * 255, g * 255, b * 255, a];
    }
    return value.match(/[\d.]+/g)?.map(Number) ?? [];
  };
  const over = ([r, g, b, alpha = 1], below) => [r, g, b].map((value, i) => value * alpha + below[i] * (1 - alpha));
  const luminance = values => values.slice(0, 3).reduce((sum, value, i) => {
    const s = value / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  }, 0);
  const sampled = [];
  for (const element of document.querySelectorAll('.dashboard-tabs button, .live-tabs button, .wheel-value strong, main h1, main h2, main h3, .sub, .brief-item, .state, .lin-title, .lin-meta, .lin-time, #session-viewer h2, .sv-live, .sv-ev-head, .sv-ev-body, .sv-note')) {
    if (!shown(element) || !element.textContent.trim()) continue;
    const foreground = rgba(getComputedStyle(element).color);
    const layers = [];
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const layer = rgba(getComputedStyle(ancestor).backgroundColor);
      if (layer.length >= 3) layers.unshift(layer);
      if (layer.length === 3 || layer[3] === 1) break;
    }
    if (foreground.length < 3) continue;
    const canvas = getComputedStyle(document.documentElement).colorScheme === 'dark' ? [18, 18, 18] : [255, 255, 255];
    const background = layers.reduce((below, layer) => over(layer, below), canvas);
    const lums = [luminance(over(foreground, background)), luminance(background)];
    sampled.push({ text: element.textContent.trim().replace(/\s+/g, ' ').slice(0, 48),
      ratio: (Math.max(...lums) + 0.05) / (Math.min(...lums) + 0.05) });
  }

  const strips = [];
  for (const card of document.querySelectorAll('.panel, article, [class$="-card"], [class$="-kpi"], .kpi, .metric, .guide-example, .rollout-step')) {
    if (!shown(card)) continue;
    const style = getComputedStyle(card);
    const top = Number.parseFloat(style.borderTopWidth);
    const topStrip = top >= 2 && top <= 6 && style.borderTopStyle === 'solid' &&
      style.borderTopColor !== style.borderBottomColor && style.borderTopColor !== style.borderLeftColor;
    const pseudoStrip = ['::before', '::after'].some(pseudo => {
      const fill = getComputedStyle(card, pseudo);
      const height = Number.parseFloat(fill.height);
      return fill.content !== 'none' && fill.position === 'absolute' && fill.top === '0px' &&
        height >= 2 && height <= 6 && fill.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        (fill.left === '0px' || fill.right === '0px');
    });
    if (topStrip || pseudoStrip) strips.push(card.className);
  }

  const filters = [...document.querySelectorAll('button[aria-pressed], [role="tab"]')].filter(shown)
    .map(button => button.textContent.trim().toLowerCase().replace(/\s+/g, ' '));
  const deadKpis = [];
  for (const kpi of document.querySelectorAll('.kpi, [data-kpi], .metric-card, .kpi-card')) {
    if (!shown(kpi)) continue;
    const label = kpi.querySelector('small, h2, h3, h4, [data-kpi-label]')?.textContent.trim().toLowerCase() ?? '';
    const value = kpi.querySelector('strong, [data-kpi-value]')?.textContent.trim() ?? '';
    if (label && (/^(?:—|n\/a|unrecorded|0\s*\/\s*0(?:\b|$))$/i.test(value) ||
        value && filters.some(filter => filter === `${label} ${value}` || filter === `${value} ${label}`))) {
      deadKpis.push(`${label} ${value}`);
    }
  }
  return { viewport, sampled, strips, deadKpis };
}

function duplicateRules() {
  const byContext = new Map();
  const duplicates = new Set();
  function scan(rules, context) {
    for (const rule of rules) {
      if (rule.selectorText && rule.style) {
        const declarations = [...rule.style].sort().map(property => `${property}:${rule.style.getPropertyValue(property)}!${rule.style.getPropertyPriority(property)}`).join(';');
        const selectors = rule.selectorText.split(/,(?![^()]*\))/).map(selector => selector.trim());
        for (const selector of selectors) {
          const key = `${context} ${selector}`.trim();
          if (byContext.has(key) && byContext.get(key) !== declarations) duplicates.add(key);
          else byContext.set(key, declarations);
        }
      }
      if (rule.cssRules) scan(rule.cssRules, `${context} ${rule.cssText.split('{', 1)[0].trim()}`);
    }
  }
  for (const sheet of document.styleSheets) {
    if (['STYLE', 'LINK'].includes(sheet.ownerNode?.tagName)) scan(sheet.cssRules, '');
  }
  return { duplicates: [...duplicates], scanned: byContext.size };
}

async function browserChecks(browser, base, config, state, guide, contract, rule, lineage) {
  for (const viewport of contract.browser.viewports) {
    for (const theme of contract.browser.themes) {
      const suffix = `${viewport.width}×${viewport.height} ${theme}`;
      let page;
      const loaded = await check(`Browser load ${suffix}`, async () => {
        page = await browser.newPage(viewport, theme);
        await page.goto(base.href);
        await ready(page);
        const current = await page.evaluate(() => document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
        if (current !== theme) await click(page, '#theme', 'the theme switch');
        await waitFor(page, theme => (document.documentElement.dataset.theme ??
          (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === theme, `${theme} theme`, theme);
      });
      try {
        if (!loaded) {
          if (page?.errors.length) results.push({ name: `Console and page errors ${suffix}`, status: 'FAIL', detail: page.errors[0] });
          continue;
        }

        await check(`Startup work ${suffix}`, async () => {
          const paths = page.requests.filter(url => url.startsWith(base.origin + '/')).map(url => new URL(url).pathname);
          const requests = path => paths.filter(p => p === path).length;
          assert.equal(requests('/how-it-works.json'), 1, 'Fetch the guide once on first load');
          assert.equal(requests('/api/events'), 1, 'Open one event stream');
          assert(!requests('/api/state') && !requests('/api/live-sync'), 'A healthy event stream already supplies state and live sources');
          const sizes = await page.evaluate(() => ({
            nodes: document.querySelectorAll('*').length,
            hidden: document.querySelectorAll('#timeline > *, #guide-panel-assembly > *, #glossary-entries > *, #batches > *').length,
            ready: Math.round(performance.getEntriesByName('board-ready')[0]?.startTime ?? -1),
          }));
          assert.equal(sizes.hidden, 0, 'Offscreen detail views were built before they were opened');
          assert(sizes.ready >= 0, 'The first usable board was not measured');
          return `${paths.length} requests, ${sizes.nodes} DOM elements, data ready in ${sizes.ready} ms`;
        });

        await check(`Overview progress ${suffix}`, async () => {
          const live = JSON.parse((await probe(base, '/api/live-sync', { timeout: 15000 })).body);
          const expected = overallProgress(overlayLiveSync(state, live, guide), guide);
          await waitFor(page, percent => Number(document.querySelector('.wheel-value strong')?.textContent.replace('%', '')) === percent,
            'reconciled Overview progress', expected.percent);
          const value = await page.evaluate(() => {
            const wheel = document.querySelector('.wheel, [data-board-progress]');
            return wheel?.getClientRects().length
              ? Number(wheel.textContent.match(/(\d+)\s*%/)?.[1] ?? wheel.getAttribute('aria-valuenow') ?? NaN) : null;
          });
          assert.equal(value, expected.percent, 'The visible wheel differs from the shared calculation');
          if (expected.done < expected.total || (state.rollout ?? []).some(row => row.status !== 'done')) {
            assert(value <= rule('overview-progress').maxIncomplete, 'The wheel finished while work is pending');
          }
          return `${value}%`;
        });
        await check(`Live reload ${suffix}`, async () => {
          const alternative = await page.evaluate(() => [...document.querySelectorAll('[data-live-tab]')]
            .find(button => button.dataset.liveTab !== 'workstreams')?.id);
          if (alternative) {
            await click(page, `#${alternative}`);
            await click(page, '[data-live-tab="workstreams"]');
          }
          await waitFor(page, () => document.querySelector('[data-live-tab="workstreams"]')?.getAttribute('aria-selected') === 'true', 'Workstreams selection');
          await page.evaluate(() => { window.boardBeforeReload = true; });
          await page.reload();
          await waitFor(page, () => !window.boardBeforeReload && document.querySelector('[data-live-tab="workstreams"]')?.getAttribute('aria-selected') === 'true', 'Workstreams following reload');
        });

        await check(`Estimated completion ${suffix}`, async () => {
          const live = await page.evaluate(etaView);
          const finished = await page.evaluate(withHelpers(etaFinishedView, etaView));
          const hasActiveEta = (state.batches ?? []).some(batch => batchState(batch, guide, state.quality) !== 'done' && isIsoTime(batch.eta))
            || (state.fleet ?? []).some(worker => worker.status !== 'done' && isIsoTime(worker.eta))
            || (state.brief?.in_flight ?? []).some(item => {
              const linked = item?.batch != null ? (state.batches ?? []).find(batch => batchKeyOf(batch) === String(item.batch)) : undefined;
              return (!linked || batchState(linked, guide, state.quality) !== 'done') && isIsoTime(item?.eta);
            });
          assert(live.fleet + live.workstreams + live.cards + live.detail + live.flight > 0 || !hasActiveEta,
            'No eta rendered although the board has an active one');
          return `fleet ${live.fleet}, workstreams ${live.workstreams}, batch cards ${live.cards}, detail ${live.detail}, in flight ${live.flight}; after finishing: workstreams ${finished.workstreams}, cards ${finished.cards}, fleet 0`;
        });

        await check(`Same-origin requests ${suffix}`, () => {
          const foreign = page.requests.filter(url => /^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !url.startsWith(`${base.origin}/`));
          assert(foreign.length <= rule('offline').max, `The board requested ${foreign[0]}`);
          return `${page.requests.length} requests, all to the board`;
        });
        await check(`Hero readout ${suffix}`, async () => {
          const hero = await page.evaluate(heroView);
          return `${hero.percent}% beside the full headline · still open: ${hero.open || 'nothing'} · ${hero.waiting} waiting · ${hero.stamp}`;
        });
        await check(`Readout honesty ${suffix}`, async () => {
          const { stale } = await page.evaluate(honestyView);
          return `Blocked work called out, forgotten work added, "${stale}", then cleared by a current readout`;
        });
        await check(`Live sync panel ${suffix}`, async () => {
          const { groups } = await page.evaluate(liveSyncView);
          return `44 leases in ${groups + 1} rows, failed checks, release lag, coordinator and workers, partial and first-read labels`;
        });
        await check(`Decision shortcuts and retry ${suffix}`, async () => {
          const { answers } = await page.evaluate(decisionView);
          return `${answers} numbered answers, digit picks, W jumps, undelivered reply offers Send again`;
        });
        await check(`Timeline axis ${suffix}`, async () => {
          const { labels } = await page.evaluate(timelineAxisView);
          return labels === null ? 'No timeline on this board' : labels ? `${labels} labels, none overlapping` : 'No timed work yet';
        });

        const observations = [];
        const capture = async name => observations.push({ name, ...(await page.evaluate(auditView)) });
        const availableTabs = selector => page.evaluate(selector => [...document.querySelectorAll(selector)]
          .filter(button => button.id && button.getClientRects().length)
          .map(button => {
            const copy = button.cloneNode(true);
            for (const child of copy.querySelectorAll('[aria-hidden="true"], kbd, .tab-count, .count')) child.remove();
            return { id: button.id, label: (button.getAttribute('aria-label') ?? copy.textContent).trim() };
          }), selector);
        const choose = async ({ id, label }) => {
          await click(page, `#${id}`, label);
          await waitFor(page, id => document.getElementById(id)?.getAttribute('aria-selected') === 'true', label, id);
        };
        const tabs = await availableTabs('.dashboard-tabs [role="tab"]');
        for (const tab of tabs) {
          await check(`Navigate ${tab.label} ${suffix}`, async () => {
            await choose(tab);
            const children = await availableTabs('#live-tabs [role="tab"], nav [data-leaf]');
            if (!children.length) await capture(tab.label);
            for (const child of children) {
              await choose(child);
              await capture(`${tab.label} / ${child.label}`);
            }
          });
        }

        await check(`External links ${suffix}`, async () => {
          await click(page, '#tab-runs, [data-group="runs"]');
          await click(page, '[data-leaf="batches"]');
          const key = batchKeyOf(state.batches.find(batch => batch.issue != null) ?? state.batches[0]);
          await page.evaluate(key => [...document.querySelectorAll('[data-batch]')].find(button => button.dataset.batch === key)?.click(), key);
          const result = await page.evaluate(() => {
            const external = [...document.querySelectorAll('a[href^="http"]')];
            const bad = external.filter(link => link.target !== '_blank' || !/\bnoopener\b/.test(link.rel) || !/\bnoreferrer\b/.test(link.rel));
            const intercepted = document.querySelectorAll('[data-open-url]').length;
            // The board must leave the click to the browser: nothing may cancel it before it reaches the window.
            let prevented = null;
            const probe = event => { prevented = event.defaultPrevented; event.preventDefault(); };
            window.addEventListener('click', probe);
            external[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            window.removeEventListener('click', probe);
            return { count: external.length, bad: bad.map(link => link.textContent.trim()).slice(0, 3), intercepted, prevented };
          });
          assert(!result.bad.length, `Links without target="_blank" rel="noopener noreferrer": ${result.bad.join(', ')}`);
          assert.equal(result.intercepted, 0, 'Buttons still route URLs through the server');
          if (result.count) assert.equal(result.prevented, false, 'The board intercepted an external link click');
          return `${result.count} external links open natively`;
        });
        await check(`Phase breakdown ${suffix}`, async () => {
          let finished = 0;
          for (const batch of state.batches) {
            const gates = Object.keys(batch.gates ?? {});
            if (!gates.length || !Object.values(batch.gates).every(status => status === 'done') || batch.progress !== 100) continue;
            const key = batchKeyOf(batch);
            await page.evaluate(key => [...document.querySelectorAll('[data-batch]')].find(button => button.dataset.batch === key)?.click(), key);
            const phases = await waitFor(page, key => {
              const tabs = [...document.querySelectorAll('.batch-phase-tabs [data-batch-phase]')];
              return document.getElementById(`batch-${key}`) && tabs.length ? tabs.map(tab => tab.className) : null;
            }, `the ${key} phase breakdown`, key).catch(() => null);
            if (!phases) continue;
            assert.equal(phases.length, new Set(gates.map(gate => gate.toLowerCase())).size, `Batch ${key} shows ${phases.length} phases for ${gates.length} gates`);
            assert(phases.every(name => /\bdone\b/.test(name)), `Finished batch ${key} shows an unfinished phase`);
            finished++;
          }
          return `${finished} finished batches show only their own phases`;
        });
        const sliced = state.batches.find(batch => batch.slices?.length);
        if (sliced) {
          await check(`Slice detail ${suffix}`, async () => {
            const key = batchKeyOf(sliced);
            await page.evaluate(key => [...document.querySelectorAll('[data-batch]')].find(button => button.dataset.batch === key)?.click(), key);
            await click(page, '[data-slice-toggle]', 'the first slice');
            const detail = await waitFor(page, () => {
              const panel = document.querySelector('.slice-detail');
              return panel?.getClientRects().length ? { pills: panel.querySelectorAll('.skill-pill').length, files: panel.querySelectorAll('.slice-files li').length } : null;
            }, 'an expanded slice');
            const first = sliced.slices[0];
            assert.equal(detail.pills, first.skills?.length ?? 0, 'Skill pills do not match the slice');
            if (detail.pills) {
              await click(page, '.skill-pill', 'the first skill pill');
              await waitFor(page, () => document.querySelector('.skill-evidence')?.textContent.trim(), 'skill evidence');
            }
            await capture('Runs / Batches / Slice detail');
            return `${sliced.slices.length} slices, ${detail.pills} skills, ${detail.files} files on ${first.id}`;
          });
        }
        await check(`Status explorer ${suffix}`, async () => {
          const legendOpen = await page.evaluate(() => !document.querySelector('#status-legend').hidden);
          if (!legendOpen) await click(page, '#legend-toggle', 'the legend toggle');
          const counts = {};
          for (const key of ['done', 'building', 'review', 'blocked', 'pending']) {
            await click(page, `#legend-status-${key}`, `the ${key} legend status`);
            counts[key] = await waitFor(page, key => {
              const dialog = document.querySelector('#status-explorer');
              const pressed = document.querySelector(`#legend-status-${key}`)?.getAttribute('aria-pressed') === 'true';
              return dialog?.open && pressed && document.querySelector('#se-list')?.children.length ? document.querySelectorAll('#se-list .se-item').length + 1 : 0;
            }, `the ${key} Status Explorer`, key) - 1;
            if (key === 'done') await capture('Status explorer');
            await page.evaluate(() => document.querySelector('#status-explorer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
            await waitFor(page, () => !document.querySelector('#status-explorer').open, 'Esc closing the Status Explorer');
          }
          if (!legendOpen) await click(page, '#legend-toggle', 'the legend toggle');
          return Object.entries(counts).map(([key, count]) => `${key} ${count}`).join(', ');
        });
        if (guide.glossary?.length) {
          await check(`Glossary ${suffix}`, async () => {
            await page.evaluate(() => openGlossary('', ''));
            const terms = await waitFor(page, () => {
              const cards = [...document.querySelectorAll('#glossary-entries .glossary-card')].filter(card => card.getClientRects().length &&
                card.querySelector('dt')?.textContent.trim() && card.querySelector('dd')?.textContent.trim());
              return cards.length || null;
            }, 'glossary terms');
            assert(terms >= rule('glossary-nonempty').min, 'The glossary is empty');
            await capture('Guide / Glossary');
            return `${terms} terms`;
          });
        }

        await check(`Lineage and session viewer ${suffix}`, () => {
          assert(lineage, 'The Lineage fixture board did not start');
          return lineageBrowserCheck(browser, viewport, theme, lineage, observations, page.errors);
        });
        await check(`Viewport and tabs ${suffix}`, () => {
          for (const { name, viewport } of observations) {
            assert(viewport.overflow <= rule('viewport-overflow').max, `${name} overflows by ${viewport.overflow}px`);
            assert(viewport.tabs.length, `${name} has no visible top-level tabs`);
            const clipped = viewport.tabs.find(tab => tab.clipping > rule('viewport-overflow').tabTolerancePx);
            assert(!clipped, `${name} clips "${clipped?.label}" by ${clipped?.clipping}px`);
          }
          return `${observations.length} views, 0px overflow`;
        });
        await check(`Contrast ${suffix}`, () => {
          const samples = observations.flatMap(view => view.sampled);
          assert(samples.length, 'No visible text samples');
          const worst = samples.reduce((lowest, sample) => sample.ratio < lowest.ratio ? sample : lowest);
          assert(worst.ratio >= rule('contrast').min, `"${worst.text}" is ${worst.ratio.toFixed(2)}:1`);
          return `${samples.length} samples, minimum ${worst.ratio.toFixed(2)}:1`;
        });
        await check(`S1 accent strips ${suffix}`, () => {
          const hits = observations.flatMap(view => view.strips);
          assert(hits.length <= rule('s1-accent-strips').max, `${hits.length} hits: ${[...new Set(hits)].join(', ')}`);
        });
        await check(`S2 dead KPIs ${suffix}`, () => {
          const hits = observations.flatMap(view => view.deadKpis);
          assert(hits.length <= rule('s2-dead-kpis').max, hits.join(', '));
        });
        await check(`S4 duplicate selectors ${suffix}`, async () => {
          const { duplicates: hits, scanned } = await page.evaluate(duplicateRules);
          assert(scanned >= rule('s4-duplicate-selectors').minRules, `Only ${scanned} stylesheet rules were scanned`);
          assert(hits.length <= rule('s4-duplicate-selectors').max, `${hits.length} conflicting selectors: ${hits.slice(0, 3).join(', ')}`);
          return `${scanned} rules, 0 conflicts`;
        });

        await check(`Copied URL ${suffix}`, async () => {
          await click(page, '#tab-runs, [data-group="runs"]');
          const batchTab = await page.evaluate(() => document.querySelector('[data-leaf="batches"]')?.getClientRects().length > 0);
          if (batchTab) await click(page, '[data-leaf="batches"]');
          const key = batchKeyOf(state.batches[0]);
          const available = await waitFor(page, () => {
            const keys = [...document.querySelectorAll('[data-batch]')]
              .filter(button => button.getClientRects().length && button.dataset.batch !== 'all')
              .map(button => button.dataset.batch);
            return keys.length ? keys : null;
          }, 'selectable batches');
          assert(available.includes(key), `Expected canonical batch "${key}", found ${available.join(', ')}`);
          await page.evaluate(key => {
            [...document.querySelectorAll('[data-batch]')].find(button => button.dataset.batch === key && button.getClientRects().length).click();
          }, key);
          const url = await waitFor(page, (key, origin) => {
            const url = new URL(location.href);
            const hash = new URLSearchParams(url.hash.replace(/^#(?:\/|\?)?/, ''));
            return url.href !== origin && (url.searchParams.get('batch') === key || hash.get('batch') === key)
              ? url.href : null;
          }, 'a URL containing the selected batch', key, base.href);
          const group = await selected(page, '.dashboard-tabs [data-group]', 'group');
          const leaf = await selected(page, '[data-leaf]', 'leaf');
          assert(group, 'No selected group');
          const copied = await browser.newPage(viewport, theme);
          const restored = async () => {
            await waitFor(copied, key => [...document.querySelectorAll('[data-batch]')].some(button => button.dataset.batch === key &&
              button.getClientRects().length && (button.getAttribute('aria-pressed') === 'true' || button.classList.contains('active') ||
                button.classList.contains('selected') || button.getAttribute('aria-selected') === 'true')), 'selected batch from copied URL', key);
            assert.equal(await selected(copied, '.dashboard-tabs [data-group]', 'group'), group);
            if (leaf) assert.equal(await selected(copied, '[data-leaf]', 'leaf'), leaf);
          };
          try {
            await copied.goto(url);
            await restored();
            await copied.evaluate(() => { window.boardBeforeReload = true; });
            await copied.reload();
            await waitFor(copied, () => !window.boardBeforeReload, 'the copied URL following reload');
            await restored();
          } finally {
            page.errors.push(...copied.errors);
            await copied.close();
          }
        });

        if (config.blueprints?.length) {
          await check(`Blueprint theme bridge ${suffix}`, async () => {
            await click(page, '#tab-blueprints, [data-group="blueprint"]');
            const snapshot = () => {
              const child = document.querySelector('#blueprint-frame, iframe')?.contentWindow;
              const frame = child?.document.querySelector('.diagram-frame, .frame');
              if (!child?.document.body || child.location.href === 'about:blank') return null;
              const show = child.document.documentElement.dataset.theme;
              const body = child.getComputedStyle(child.document.body).backgroundColor;
              const surface = frame ? child.getComputedStyle(frame).backgroundColor : body;
              return show ? { show, body, surface, initial: child.boardThemePaints?.[0] ?? [] } : null;
            };
            const getTheme = async target => {
              await waitFor(page, target => {
                const child = document.querySelector('#blueprint-frame, iframe')?.contentWindow;
                return child?.document.documentElement?.dataset.theme === target &&
                  child.boardThemePaints?.length > 0;
              }, `the Blueprint applying ${target}`, target);
              return page.evaluate(snapshot);
            };
            for (const { slug } of config.blueprints) {
              const selector = `[data-blueprint="${slug}"]`;
              const show = await page.evaluate(selector => document.querySelector(selector)?.getClientRects().length > 0, selector);
              if (show) await click(page, selector);
              await waitFor(page, slug => document.querySelector('#blueprint-frame, iframe')?.contentWindow?.location.pathname
                .startsWith(`/blueprints/${slug}/`), `the ${slug} blueprint`, slug);
              const first = await getTheme(theme);
              await click(page, '#theme');
              const second = await getTheme(theme === 'light' ? 'dark' : 'light');
              assert.notEqual(first.body, second.body, `Blueprint "${slug}" retains the same body background`);
              const dark = theme === 'dark' ? first : second;
              const light = theme === 'light' ? first : second;
              if (theme === 'dark') {
                const distinctLight = [light.body, light.surface].filter(color => ![dark.body, dark.surface, 'rgba(0, 0, 0, 0)'].includes(color));
                assert(!dark.initial.some(color => distinctLight.includes(color) || color === 'rgb(255, 255, 255)'), `Blueprint "${slug}" initially painted a light surface in Dark`);
              }
              await click(page, '#theme');
              await getTheme(theme);
            }
          });
        }
        await check(`Console and page errors ${suffix}`, () => {
          assert(page.errors.length <= rule('browser-errors').max, [...new Set(page.errors)].slice(0, 4).join(' | '));
          return '0 errors';
        });
      } finally {
        await page?.close();
      }
    }
  }
}

// The skill's templates directory holds example data instead of a board. Verifying it verifies the board a scaffold starts from.
function templateBoard(template) {
  const board = mkdtempSync(join(tmpdir(), 'board-verifier-template-'));
  cpSync(template, board, { recursive: true, filter: source => boardCopyFilter(source) && !source.endsWith('.example.json') });
  for (const name of ['config', 'state', 'how-it-works']) copyFileSync(join(template, `${name}.example.json`), join(board, `${name}.json`));
  return board;
}

async function run(values) {
  assert(values.dir, usage);
  const given = resolve(values.dir);
  const template = !existsSync(join(given, 'config.json')) && existsSync(join(given, 'config.example.json'));
  if (template) assert(!values.url, 'The template has no running server; omit --url');
  const directory = template ? templateBoard(given) : given;
  try {
    if (template) await check('Template example board', () => `Example data from ${given}`);
    await verifyBoard(values, directory);
  } finally {
    if (template) rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
  }
}

async function verifyBoard(values, directory) {
  if (!await check('Strict data contract', () => {
    const validated = spawnSync(process.execPath, [join(directory, 'board-update.mjs'), 'validate', '--strict', '--dir', directory], { encoding: 'utf8' });
    if (validated.error) throw validated.error;
    assert.equal(validated.status, 0, validated.stderr.trim() || validated.stdout.trim());
    const notes = validated.stdout.split('\n').filter(line => /^  note:/.test(line)).map(line => line.trim()).join(' | ');
    if (values['require-all'] && notes) throw Error(notes);
    return notes;
  })) return;
  const contract = readJson(join(directory, 'board-contract.json'));
  const rule = id => {
    const invariant = contract.invariants.find(entry => entry.id === id);
    if (!invariant) throw Error(`Contract is missing invariant "${id}"`);
    return invariant;
  };
  const config = readJson(join(directory, 'config.json'));
  const guide = readJson(join(directory, 'how-it-works.json'));
  let server;
  let browser;
  let lineage;
  try {
    let base;
    await check('Local HTTP server', async () => {
      const url = values.url ?? await (() => {
        const launch = startProcess(process.execPath, [join(directory, 'server.mjs')], /listening at (http:\/\/\S+)/,
          { cwd: directory, env: { ...process.env, DASHBOARD_PORT: '0', DASHBOARD_OFFLINE:'1' } });
        server = launch.child;
        return launch.ready;
      })();
      base = new URL(url);
      assert(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname) && !base.username && !base.password &&
        base.pathname === '/' && !base.search && !base.hash, 'Provide a loopback HTTP board origin');
      if (!values.url) base.hostname = '127.0.0.1';
      return base.origin;
    });
    if (!base || results.at(-1).status !== 'PASS') return;
    const { state, embeddedBlueprints } = await httpChecks(base, config, contract, rule);
    await check('Live overlay model', liveOverlayChecks);
    await check('Readout model', readoutModelChecks);
    await check('Estimated completion data and CLI', () => etaChecks(directory));
    await check('Updater status, sync and merge', () => updaterChecks(directory));
    const home = dirname(fileURLToPath(import.meta.url));
    // Only the skill's own verifier sits beside the scaffolder; a board's copy checks the board alone.
    if (existsSync(join(home, 'init-board.mjs')) && existsSync(join(home, 'config.example.json'))) {
      await check('Shared runtime files', () => {
        const runtime = readJson(join(home, 'board-contract.json')).runtime;
        const drift = runtime.files.filter(file => !existsSync(join(directory, file)) ||
          !readFileSync(join(directory, file)).equals(readFileSync(join(home, file))));
        assert(!drift.length, 'Differs from the skill. Review before upgrading: ' + drift.join(', '));
        return runtime.files.length + ' match ' + runtime.version;
      });
      await check('Runtime upgrade and rollback', () => upgradeChecks(directory, join(home, 'init-board.mjs')));
    }
    await check('Board service plist', () => boardServiceCheck(directory));
    await check('Live sync sources and SSE', () => liveSourcesCheck(directory));
    await check('Delegated worker discovery', () => delegatedWorkersCheck(directory));
    await check('Lineage session API', async () => {
      lineage = await startLineageFixture(directory);
      return lineageSessionCheck(lineage);
    });
    if (values['skip-browser']) skip('Browser checks', 'Disabled with --skip-browser');
    else if (state?.batches?.length) {
      await check('Headless browser', async () => { browser = await openBrowser(); });
      if (browser) {
        await blueprintBrowserChecks(browser, 'Chromium', base, embeddedBlueprints);
        await browserChecks(browser, base, config, state, guide, contract, rule, lineage);
      }
      if (embeddedBlueprints.size) {
        const gtk = process.env.BOARD_WEBKIT_GTK === '1';
        const webkit = gtk ? await (await import('../test/webkit-gtk.mjs')).openWebKitGTK() : await openBrowser('webkit');
        if (webkit) {
          try { await blueprintBrowserChecks(webkit, gtk ? 'WebKitGTK' : 'WebKit', base, embeddedBlueprints); }
          finally { await webkit.close(); }
        } else skip('Inline Blueprints WebKit', 'Playwright WebKit is unavailable');
      }
    }
  } finally {
    try { await browser?.close(); } finally { try { await stop(server); } finally { await lineage?.close(); } }
  }
}

let requireAll = false;
try {
  const { values } = parseArgs({ options: {
    dir: { type: 'string' }, url: { type: 'string' }, 'skip-browser': { type: 'boolean' }, 'require-all': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  requireAll = values['require-all'] === true;
  if (requireAll && values['skip-browser']) throw Error('Cannot combine --require-all with --skip-browser');
  if (values.help) console.log(usage);
  else await run(values);
} catch (error) {
  results.push({ name: 'Verifier', status: 'FAIL', detail: error.message });
}
if (results.length) {
  const width = Math.max(5, ...results.map(row => row.name.length));
  console.log(`${'Check'.padEnd(width)}  Result  Detail`);
  for (const { name, status, detail } of results) console.log(`${name.padEnd(width)}  ${status.padEnd(6)}  ${detail}`.trimEnd());
  const count = status => results.filter(row => row.status === status).length;
  console.log(`\n${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped`);
  process.exitCode = count('FAIL') || (requireAll && count('SKIP')) ? 1 : 0;
}
