import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyEjection, emptyLedger, evaluate, readLedger, rollingEscalations, runCli } from './mq-guard.mjs';

const script = fileURLToPath(new URL('./mq-guard.mjs', import.meta.url));
const scripts = fileURLToPath(new URL('.', import.meta.url));
const repo = 'owner/project';
const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const laterSha = 'c'.repeat(40);
const testId = 'unstable snapshot';
const now = '2026-12-07T18:00:00.000Z';
const hour = 3_600_000;
const when = (offset) => new Date(Date.parse(now) + offset * hour).toISOString();
const failure = { testId, file: 'Tests/render.spec.ts', checkName: 'unit' };
const escalated = 'ESCALATE_FRONT_OF_QUEUE';

function hit(overrides = {}) {
  return { testId, repo, pr: 17, headSha: sha, at: when(-3), ...overrides };
}

function ledgerWith(flakes) {
  return { ...emptyLedger(), flakes };
}

function argsForEvaluate() {
  return [
    'evaluate', '--repo', repo, '--pr', '17', '--sha', sha, '--touched', 'src/index.ts',
    '--failing', JSON.stringify([failure]), '--mergeable', 'MERGEABLE', '--merge-state', 'CLEAN',
  ];
}

function fixture(t) {
  const dir = mkdtempSync(join(scripts, '.mq-guard-test-'));
  const ledgerPath = join(dir, 'flake-ledger.json');
  const calls = [];
  const executor = (file, args) => calls.push([file, ...args]);
  t.after(() => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) rmdirSync(path);
      else unlinkSync(path);
    }
    rmdirSync(dir);
  });

  return {
    dir, ledgerPath, calls, executor,
    read: () => readLedger(ledgerPath),
    run(args, options = {}) {
      const output = [];
      const result = runCli([...args, '--ledger', ledgerPath, '--json'], {
        now, executor, write: (line) => output.push(line), ...options,
      });
      assert.deepEqual(output.map(JSON.parse), [result]);
      return result;
    },
    record(overrides = {}, { known = false } = {}) {
      const entry = hit(overrides);
      const args = [
        'record-flake', '--repo', entry.repo, '--pr', String(entry.pr), '--sha', entry.headSha,
        '--test', entry.testId,
      ];
      if (known) args.push('--known');
      if (entry.fileHint) args.push('--file', entry.fileHint);
      if (entry.checkName) args.push('--check', entry.checkName);
      return this.run(args, { now: entry.at });
    },
  };
}

function classify(overrides = {}) {
  return classifyEjection({
    repo, pr: 17, headSha: sha, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    touchedFiles: ['src/index.ts'], failingTests: [failure], now,
    ledger: emptyLedger(), ...overrides,
  }).action;
}

const mergeArgs = ['gh', 'pr', 'merge', '17', '--repo', repo, '--auto', '--squash', '--match-head-commit', sha];
const syncArgs = ['gh', 'pr', 'update-branch', '17', '--repo', repo];

test('saves a new private ledger and atomically replaces the previous inode', (t) => {
  const f = fixture(t);
  f.record({ fileHint: failure.file, checkName: failure.checkName });
  assert.equal(statSync(f.ledgerPath).mode & 0o777, 0o600);
  const original = openSync(f.ledgerPath, 'r');
  try {
    f.record({ headSha: otherSha, at: when(-2) });
    assert.equal(JSON.parse(readFileSync(original, 'utf8')).flakes.length, 1);
    assert.equal(f.read().flakes.length, 2);
    assert.equal(f.read().flakes[0].fileHint, failure.file);
    assert.equal(f.read().flakes[0].checkName, failure.checkName);
    assert.equal(statSync(f.ledgerPath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(f.dir), ['flake-ledger.json']);
  } finally {
    closeSync(original);
  }
});

test('prunes old sightings and escalations while preserving strict retry history', (t) => {
  const f = fixture(t);
  const old = hit({ at: when(-169) });
  writeFileSync(f.ledgerPath, JSON.stringify({
    ...ledgerWith([old]),
    reEnqueues: [{ repo, pr: 17, headSha: sha, at: old.at, testIds: [testId] }],
    escalations: [{ repo, testId, count24h: 2, firstAt: old.at, lastAt: old.at, prs: [17], status: 'open' }],
  }));
  f.record({ headSha: otherSha, at: now }, { known: true });
  assert.deepEqual(f.read().flakes, [hit({ headSha: otherSha, at: now })]);
  assert.deepEqual(f.read().escalations, []);
  assert.equal(f.run([...argsForEvaluate(), '--apply']).action, 'already_retried_escalate');
  assert.deepEqual(f.calls, []);
});

test('opens and reports an escalation at two distinct heads on the same PR', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.record().escalations, []);
  const report = f.record({ headSha: otherSha, at: now });
  const expected = { testId, repo, count24h: 2, firstAt: when(-3), lastAt: now, prs: [17], status: 'open' };
  assert.deepEqual(f.read().escalations, [expected]);
  assert.deepEqual(report.escalations, [{ ...expected, action: escalated, count: 2, windowHours: 24 }]);
});

test('counts distinct PRs at the same SHA and sorts by count within the requested repository', () => {
  const ledger = ledgerWith([
    hit(), hit({ pr: 18 }), hit({ pr: 19 }),
    hit({ testId: 'another' }), hit({ testId: 'another', headSha: otherSha }),
    hit({ repo: 'owner/other' }), hit({ repo: 'owner/other', pr: 18 }),
  ]);
  const result = rollingEscalations(ledger, { repo: 'OWNER/PROJECT', now });
  assert.deepEqual(result.map((entry) => [entry.testId, entry.count24h, entry.prs]), [
    [testId, 3, [17, 18, 19]], ['another', 2, [17]],
  ]);
});

test('does not aggregate matching IDs across repositories', () => {
  const ledger = ledgerWith([hit(), hit({ repo: 'owner/other', headSha: otherSha })]);
  assert.deepEqual(rollingEscalations(ledger, { now }), []);
});

test('includes the 24-hour boundary and excludes older and future hits', () => {
  const ledger = ledgerWith([
    hit({ at: when(-24), headSha: otherSha }), hit(),
    hit({ at: when(-24.01), pr: 18 }), hit({ at: when(1), pr: 19 }),
  ]);
  assert.equal(rollingEscalations(ledger, { now })[0].count24h, 2);
  assert.deepEqual(rollingEscalations(ledgerWith([hit({ at: when(-25) }), hit({ pr: 18 })]), { now }), []);
});

test('a replay of the same test, PR and head cannot create or refresh a hit', (t) => {
  const f = fixture(t);
  f.record({ at: when(-25) });
  assert.deepEqual(f.record({ at: now, checkName: 'other check' }).escalations, []);
  assert.deepEqual(f.read().flakes, [hit({ at: when(-25) })]);
  const ledger = ledgerWith([hit({ at: when(-25) }), hit({ at: now }), hit({ pr: 18 })]);
  assert.deepEqual(rollingEscalations(ledger, { now }), []);
});

test('lists counts in a custom window without labeling them as 24-hour counts', (t) => {
  const f = fixture(t);
  f.record({ at: when(-26) });
  f.record({ at: when(-25), headSha: otherSha });
  assert.deepEqual(f.run(['escalations']).escalations, []);
  const report = f.run(['escalations', '--repo', repo, '--hours', '48']).escalations;
  assert.equal(report[0].count, 2);
  assert.equal(report[0].windowHours, 48);
  assert.equal(report[0].count24h, undefined);
});

test('resolves an escalation and requires two new hits to reopen it', (t) => {
  const f = fixture(t);
  f.record({ at: when(-4) }, { known: true });
  f.record({ headSha: otherSha, at: when(-3) });
  assert.equal(f.run(['resolve-flake', '--repo', repo, '--test', testId]).action, 'resolved');
  assert.equal(f.read().escalations[0].status, 'resolved');
  assert.equal(f.run([...argsForEvaluate(), '--apply']).action, 'suspect_flake_review');
  assert.deepEqual(f.run(['escalations']).escalations, []);
  assert.deepEqual(f.record({ headSha: laterSha, at: when(-2) }).escalations, []);
  assert.equal(f.record({ pr: 18, at: when(-1) }).escalations[0].count24h, 2);
  assert.equal(f.run(['escalations']).escalations[0].count24h, 2);
  assert.equal(f.run(['resolve-flake', '--repo', repo, '--test', testId]).action, 'resolved');
  assert.deepEqual(f.run(['escalations']).escalations, []);
  assert.deepEqual(f.calls, []);
});

test('gives conflicts priority over empty and known failure lists', () => {
  for (const failingTests of [[], [failure]]) {
    assert.equal(classify({ mergeable: 'CONFLICTING', failingTests, knownFlakes: [testId] }), 'needs_conflict_fix');
  }
  assert.equal(classify({ mergeStateStatus: 'DIRTY', knownFlakes: [testId] }), 'needs_conflict_fix');
});

test('any overlapping failure makes a mixed set a real regression', () => {
  assert.equal(classify({
    touchedFiles: ['./tests/RENDER.spec.ts', 'src/index.ts'],
    failingTests: [{ testId: 'another known test' }, failure],
    knownFlakes: ['another known test', testId],
  }), 'real_regression');
});

test('normalizes test IDs with paths and checks basename-only reports', () => {
  assert.equal(classify({
    touchedFiles: ['tests/render.spec.ts'],
    failingTests: [{ testId: 'Tests\\Render.spec.ts::renders snapshot' }],
  }), 'real_regression');
  assert.equal(classify({
    touchedFiles: ['tests/render.spec.ts'],
    failingTests: [{ testId: 'Render.spec.ts:36:2' }],
  }), 'real_regression');
  assert.equal(classify({
    touchedFiles: ['tests/render.spec.ts'],
    failingTests: [{ testId, file: '/home/runner/work/project/Tests/Render.spec.ts' }],
    knownFlakes: [testId],
  }), 'real_regression');
  assert.equal(classify({ touchedFiles: ['packages/other/render.spec.ts'], knownFlakes: [testId] }), 'auto_re_enqueue');
});

test('uses a recorded file hint when the same repository reports an opaque test ID', () => {
  const ledger = {
    ...ledgerWith([hit({ fileHint: 'tests/render.spec.ts' })]),
    knownFlakes: [{ repo, testId }],
  };
  const input = { failingTests: [{ testId }], touchedFiles: ['tests/RENDER.spec.ts'], ledger };
  assert.equal(classify(input), 'real_regression');
  assert.equal(classify({ ...input, repo: 'owner/other', knownFlakes: [testId] }), 'auto_re_enqueue');
});

test('every test must be known before even planning a retry', () => {
  assert.equal(classify({ failingTests: [failure, { testId: 'new failure' }], knownFlakes: [testId] }), 'suspect_flake_review');
  assert.equal(classify({ failingTests: [], knownFlakes: [testId] }), 'needs_investigation');
});

test('dry-run plans the exact head-matched merge and never calls the executor or writes', (t) => {
  const f = fixture(t);
  const result = f.run([...argsForEvaluate(), '--known-flake', testId]);
  assert.equal(result.action, 'auto_re_enqueue');
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.commands, [mergeArgs]);
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.ledgerPath), false);
});

test('a dry-run reports escalations from projected confirmed sightings without saving them', (t) => {
  const f = fixture(t);
  f.record({ headSha: otherSha, at: when(-3) }, { known: true });
  const result = f.run(argsForEvaluate());
  assert.equal(result.escalations[0].action, escalated);
  assert.equal(f.read().flakes.length, 1);
  assert.equal(f.read().escalations.length, 0);
  assert.deepEqual(f.calls, []);
});

test('apply runs the exact head-matched merge once and persists its receipt', (t) => {
  const f = fixture(t);
  f.record({ headSha: otherSha }, { known: true });
  const result = f.run([...argsForEvaluate(), '--apply']);
  assert.equal(result.action, 'auto_re_enqueue');
  assert.equal(result.dryRun, false);
  assert.deepEqual(f.calls, [mergeArgs]);
  assert.deepEqual(f.read().reEnqueues, [{ repo, pr: 17, headSha: sha, at: now, testIds: [testId] }]);
  assert.equal(f.read().escalations[0].status, 'open');
  const repeated = f.run([...argsForEvaluate(), '--apply']);
  assert.equal(repeated.action, 'already_retried_escalate');
  assert.deepEqual(repeated.commands, []);
  assert.deepEqual(f.calls, [mergeArgs]);
});

test('exact-head cap is scoped by repository and PR', () => {
  const ledger = { ...emptyLedger(), reEnqueues: [hit()] };
  const input = { ledger, knownFlakes: [testId] };
  assert.equal(classify(input), 'already_retried_escalate');
  for (const change of [{ pr: 18 }, { repo: 'owner/other' }, { headSha: otherSha }]) {
    assert.equal(classify({ ...input, ...change }), 'auto_re_enqueue');
  }
});

test('reserves the retry before contact and keeps it when the executor fails', (t) => {
  const f = fixture(t);
  const input = {
    repo, pr: 17, headSha: sha, ledgerPath: f.ledgerPath, touchedFiles: [],
    failingTests: [failure], knownFlakes: [testId], apply: true,
  };
  const executor = (file, args) => {
    assert.deepEqual([file, ...args], mergeArgs);
    assert.equal(evaluate(input, { executor: f.executor, now }).action, 'already_retried_escalate');
    throw new Error('connection closed');
  };
  assert.throws(() => evaluate(input, { executor, now }), /failed: connection closed/u);
  assert.equal(evaluate(input, { executor: f.executor, now }).action, 'already_retried_escalate');
  assert.deepEqual(f.calls, []);
});

test('fails closed on an unparsed failure and does not create a ledger', (t) => {
  const f = fixture(t);
  const result = f.run([...argsForEvaluate(), '--failing', '', '--apply']);
  assert.equal(result.action, 'needs_investigation');
  assert.deepEqual(result.commands, []);
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.ledgerPath), false);
});

test('records sightings only when requested and does not promote them to known', (t) => {
  const f = fixture(t);
  assert.equal(f.run([...argsForEvaluate(), '--apply']).action, 'suspect_flake_review');
  assert.equal(existsSync(f.ledgerPath), false);
  assert.equal(f.run([...argsForEvaluate(), '--record-flake']).action, 'suspect_flake_review');
  assert.deepEqual(f.read().flakes, [hit({ at: now, fileHint: failure.file, checkName: failure.checkName })]);
  assert.equal(f.run([...argsForEvaluate(), '--apply']).action, 'suspect_flake_review');
  assert.deepEqual(f.calls, []);
});

test('an opt-in sync for a clean behind branch uses the exact update command and defers merging', (t) => {
  const f = fixture(t);
  const args = [...argsForEvaluate(), '--merge-state', 'BEHIND', '--known-flake', testId];
  assert.deepEqual(f.run(args).commands, [mergeArgs]);
  assert.deepEqual(f.run([...args, '--sync-behind']).commands, [syncArgs]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.run([...args, '--sync-behind', '--apply']).commands, [syncArgs]);
  assert.deepEqual(f.calls, [syncArgs]);
  assert.deepEqual(f.read().reEnqueues, []);
});

test('rejects sync for a healthy, unverified or conflicting branch', (t) => {
  const f = fixture(t);
  for (const [mergeable, state] of [['MERGEABLE', 'CLEAN'], ['UNKNOWN', 'BEHIND'], ['CONFLICTING', 'BEHIND'], ['MERGEABLE', 'DIRTY']]) {
    const result = f.run([
      ...argsForEvaluate(), '--mergeable', mergeable, '--merge-state', state, '--sync-behind', '--apply',
    ]);
    assert.deepEqual(result.commands, []);
  }
  assert.deepEqual(f.calls, []);
});

test('rejects malformed ledger and failure data before invoking the executor', (t) => {
  const f = fixture(t);
  assert.throws(() => f.run([...argsForEvaluate(), '--failing', '{}', '--apply']), /must be an array/u);
  writeFileSync(f.ledgerPath, '{"version":1,"flakes":[],"escalations":[]}');
  assert.throws(() => f.run([...argsForEvaluate(), '--known-flake', testId, '--apply']), /Invalid version 1 flake ledger/u);
  assert.deepEqual(f.calls, []);
});

test('a busy writer lock prevents a hazardous second retry or ledger overwrite', (t) => {
  const f = fixture(t);
  mkdirSync(`${f.ledgerPath}.lock`);
  assert.throws(() => f.run([...argsForEvaluate(), '--known-flake', testId, '--apply']), /Ledger is locked/u);
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.ledgerPath), false);
});

test('the process CLI prints the dry-run operation and accepts CSV test IDs', (t) => {
  const f = fixture(t);
  const env = { PATH: f.dir };
  const processResult = spawnSync(process.execPath, [
    script, ...argsForEvaluate(), '--failing', 'unstable snapshot', '--known-flake', testId, '--ledger', f.ledgerPath,
  ], { env, encoding: 'utf8' });
  assert.equal(processResult.status, 0, processResult.stderr);
  assert.match(processResult.stdout, /^auto_re_enqueue known_unrelated_flake dry-run\n/u);
  assert.ok(processResult.stdout.includes(`${mergeArgs.join(' ')}\n`));
  assert.equal(existsSync(f.ledgerPath), false);
});

test('the CLI prints escalation lines and exits nonzero on invalid subcommands', (t) => {
  const f = fixture(t);
  f.record();
  f.record({ headSha: otherSha, at: now });
  const output = [];
  runCli(['escalations', '--ledger', f.ledgerPath], { now, executor: f.executor, write: (line) => output.push(line) });
  assert.deepEqual(output, [`${escalated} ${repo} ${testId} (2 hits in 24h)`]);
  const env = { PATH: f.dir };
  const invalid = spawnSync(process.execPath, [script, 'watch'], { env, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown command watch/u);
});
