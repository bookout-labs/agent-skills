#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const generator = join(here, 'generate-scorecard.mjs');
const service = join(here, 'scorecard-service.mjs');
const batchTemplates = fileURLToPath(new URL('../../batch-review/templates/', import.meta.url));
const node = process.execPath;
const now = '2030-01-13T22:00:00.000Z';
const start = '2030-01-06T22:00:00.000Z';
const middle = '2030-01-10T16:30:00.000Z';
const beforeWindow = '2030-01-06T21:59:59.999Z';
const afterWindow = '2030-01-13T22:00:00.001Z';
const repo = 'sample-org/sample-app';
const otherRepo = 'sample-org/sample-service';
const prefix = 'SyntheticCustomerZebraOnly';
const markdownName = 'scorecard-2030-01-13.md';
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), TZ: 'UTC' };
const root = mkdtempSync(join(realpathSync(tmpdir()), 'scorecard-test-'));
const saved = path => JSON.parse(readFileSync(path, 'utf8'));
const put = (path, value) => writeFileSync(path, JSON.stringify(value));
const mode = path => statSync(path).mode & 0o777;

function cleanup(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) cleanup(child);
    else unlinkSync(child);
  }
  rmdirSync(path);
}

after(() => cleanup(root));

function command(file, args, options = {}) {
  return spawnSync(file, args, { encoding: 'utf8', timeout: 10_000, env, ...options });
}

function success(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function failed(result, message) {
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, message);
}

function pull(number, mergedAt, ttl, extra = {}) {
  return {
    number, title: `${prefix} sample pull request`, url: `https://github.com/${repo}/pull/${number}`,
    createdAt: new Date(Date.parse(mergedAt) - ttl * 60_000).toISOString(), mergedAt,
    commits: [], reviews: [], statusCheckRollup: [], ...extra,
  };
}

const jobUrl = (run, attempt, id) => `https://github.com/${repo}/actions/runs/${run}/attempts/${attempt}/job/${id}`;

const pulls = [
  pull(10, beforeWindow, 999),
  pull(11, start, 15, { statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', conclusion: 'SUCCESS', detailsUrl: jobUrl(11, 1, 11) }] }),
  pull(12, middle, 45, {
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'browser', conclusion: 'FAILURE', detailsUrl: jobUrl(12, 1, 12), completedAt: middle,
        log: 'FAILED tests/search.test::retry\nflaky test: "client-ready"\nflaky test: "client-ready"\n' },
      { __typename: 'CheckRun', name: '[Flaky] outside-window', conclusion: 'FAILURE', completedAt: beforeWindow },
      { __typename: 'StatusContext', context: 'build', state: 'ERROR' },
    ],
    reviews: [{ state: 'COMMENTED', submittedAt: middle, body: `Scope drift in ${prefix}.` }],
  }),
  pull(13, '2030-01-12T20:00:00Z', 120, {
    reviews: [
      { state: 'CHANGES_REQUESTED', submittedAt: middle, body: `- Schema mismatch for ${prefix}.` },
      { state: 'APPROVED', submittedAt: now, body: 'Approved' },
      { state: 'COMMENTED', submittedAt: beforeWindow, body: 'edge case, lint, timeout' },
    ],
    statusCheckRollup: [{ __typename: 'StatusContext', context: 'build', state: 'SUCCESS', detailsUrl: jobUrl(13, 1, 13) }],
  }),
  pull(14, now, 180, {
    reviewComments: [{ createdAt: middle, body: 'Missing scope guard' }],
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'optional', conclusion: 'SKIPPED', detailsUrl: jobUrl(14, 1, 14) }],
  }),
  pull(15, afterWindow, 999),
];

const fixture = join(root, 'prs.json');
const handoffs = join(root, 'handoffs');
const ledgerFile = join(root, 'flake-ledger.json');
const mirror = join(root, 'ledger-mirror.json');
const head = (pr, at, ref, repository = repo) => ({ pr, at, headSha: ref.repeat(40), repo: repository });
const flake = (testId, ...rest) => ({ ...head(...rest), testId });

before(() => {
  put(fixture, pulls);
  mkdirSync(handoffs);
  const dated = join(handoffs, `${prefix}-2030-01-08-handoff.md`);
  writeFileSync(dated, `Fix round 2 had scope creep for ${prefix}.\nReview round 3 missed an escape guard.\nSchema mismatch in review.\nA stale selector forced a rerun.\nQueue ejection after runner timeout.\n`);
  utimesSync(dated, new Date(beforeWindow), new Date(beforeWindow));
  const nested = join(handoffs, 'week');
  mkdirSync(nested);
  const undated = join(nested, 'owner-handoff.markdown');
  writeFileSync(undated, 'Missing contract validation caused a schema mismatch.\nSelector drift caused a flake.\nLint failure in the review.\nThe queue was re-enqueued.\n');
  utimesSync(undated, new Date(middle), new Date(middle));
  const stale = join(handoffs, '2029-12-25-handoff.md');
  writeFileSync(stale, 'Missing edge case\n'.repeat(20));
  utimesSync(stale, new Date(middle), new Date(middle));
  const future = join(handoffs, '2030-01-14-handoff.md');
  writeFileSync(future, 'Missing edge case\n'.repeat(20));
  utimesSync(future, new Date(middle), new Date(middle));
  writeFileSync(join(handoffs, '2030-01-08-summary.md'), 'Lint failure\n'.repeat(20));

  const flakes = [
    flake('tests/search.test::retry', 12, start, 'a'),
    flake('tests/search.test::retry', 12, middle, 'b'),
    flake('tests/search.test::retry', 16, now, 'c', otherRepo),
    flake('client-ready', 16, middle, 'a'),
    flake('render-layout', 11, middle, 'a'),
    flake('render-layout', 14, middle, 'a'),
    flake('single-sighting', 14, middle, 'a'),
    ...Array.from({ length: 5 }, (_, i) => flake('outside-window', 20 + i, i % 2 ? beforeWindow : afterWindow, 'a')),
  ];
  const reEnqueues = [
    { ...head(12, start, 'a'), testIds: ['tests/search.test::retry'] },
    { ...head(12, now, 'b'), testIds: ['tests/search.test::retry'] },
    { ...head(14, beforeWindow, 'c'), testIds: ['render-layout'] },
    { ...head(14, afterWindow, 'd'), testIds: ['render-layout'] },
  ];
  put(ledgerFile, { version: 1, flakes, reEnqueues, escalations: [] });
  put(mirror, { version: 1, flakes: flakes.slice(0, 3), reEnqueues: reEnqueues.slice(0, 1), escalations: [] });
});

function audit(dir, args = [], input = fixture, options) {
  return command(node, [generator, '--out-dir', dir, '--now', now, '--json',
    ...(input ? ['--prs-fixture', input] : []), ...args], options);
}

function full(dir) {
  return JSON.parse(success(audit(dir, ['--handoffs-dir', handoffs,
    '--ledgers', [join(root, 'missing.json'), ledgerFile, mirror].join(',')])));
}

const sha = letter => letter.repeat(40);
const verdict = (letter, result, finding, number = 1) => ({
  body: `Reviewed-SHA: ${sha(letter)}\nVERDICT: ${result}\n${finding}`, createdAt: middle,
  url: `https://github.com/${repo}/pull/${number}#issuecomment-${letter}`,
});
const green = { name: 'test', conclusion: 'SUCCESS', detailsUrl: jobUrl(1, 1, 10) };
function sample(name, rows, args = []) {
  const input = join(root, name + '.json');
  put(input, rows);
  return JSON.parse(success(audit(join(root, name), args, input)));
}

test('50 green rollups include 31 blocking heads on 25 PRs, four repeats and approvals with notes', () => {
  const rows = Array.from({ length: 50 }, (_, i) => {
    const heads = i < 2 ? 'abc' : i < 4 ? 'ab' : i < 25 ? 'a' : '';
    return pull(i + 1, now, 60, {
      statusCheckRollup: [green],
      comments: [
        ...[...heads].map(h => verdict(h, 'CHANGES', '1. src/form.ts:4 schema mismatch → fix', i + 1)),
        verdict('d', 'APPROVE', 'Non-blocking notes: lint and timeout', i + 1),
        { body: 'VERDICT: CHANGES' }, { body: 'Reviewed-SHA: invalid\nVERDICT: CHANGES' },
        { ...verdict('e', 'CHANGES', 'lint'), createdAt: afterWindow },
      ],
    });
  });
  const data = sample('benchmark', rows);
  assert.equal(data.firstPassCiGreenPct, 50);
  assert.equal(data.ci.finalGreen, 50);
  assert.equal(data.ci.firstAttemptGreen, 50);
  assert.equal(data.ci.firstPassGreen, 25);
  assert.equal(data.reviewFixRounds, 31);
  assert.equal(data.approvedPrs, 50);
  assert.deepEqual(data.repeatBlockers.map(r => r.rounds), [3, 3, 2, 2]);
  assert.deepEqual(data.premiseStops.map(r => r.pr), [`${repo}#1`, `${repo}#2`]);
  assert.deepEqual(data.topChurnCauses.map(c => c.count), [31]);
  const report = readFileSync(join(root, 'benchmark', markdownName), 'utf8');
  assert.match(report, /stop patching/i);
  assert.ok(report.includes(rows[2].comments[1].url));
});

test('one head unifies formal and conversation findings and keeps distinct families and links', () => {
  const formal = { state: 'CHANGES_REQUESTED', commit: { oid: sha('a') }, body: '## Findings\nsrc/form.ts:5 schema mismatch',
    url: `https://github.com/${repo}/pull/1#pullrequestreview-1` };
  const comments = [verdict('a', 'CHANGES', '1. src/form.ts:3 schema mismatch\n2. missing validation\n3. lint → note'),
    verdict('b', 'CHANGES', '- missing validation'), verdict('c', 'CHANGES', '* scope creep')];
  const data = sample('duplicates', [pull(1, now, 60, { reviews: [formal], comments, statusCheckRollup: [green] })]);
  assert.equal(data.reviewFixRounds, 3);
  assert.equal(data.firstPassCiGreenPct, 0);
  assert.deepEqual(data.topChurnCauses.map(c => c.count), [2, 1, 1]);
  assert.deepEqual(data.premiseStops, []);
  assert.ok(!data.proposedFixes[0].comparison[0].text.includes(formal.url));
  assert.ok(data.proposedFixes.find(card => card.title.startsWith('Schema')).comparison[0].text.includes(formal.url));
  assert.deepEqual(data.repeatBlockers[0].urls.sort(), [formal.url, ...comments.map(c => c.url)].sort());
});

const job = (run, attempt, conclusion, log = '') => ({
  run_id: run, run_attempt: attempt, id: run * 10 + attempt, head_sha: sha('a'), name: 'test',
  conclusion, completed_at: middle, log,
});
function rerun(run, log, extra = {}) {
  return pull(run, now, 60, {
    headRefOid: sha('a'), statusCheckRollup: [{ ...green, detailsUrl: jobUrl(run, 2, run * 10 + 2) }],
    jobs: [job(run, 1, 'failure', log), job(run, 2, 'success')], ...extra,
  });
}

test('CodeQL summary adds no attempt when its analysis is observed and cannot stand in for it', () => {
  const summary = { name: 'CodeQL', conclusion: 'SUCCESS', detailsUrl: `https://github.com/${repo.toUpperCase()}/runs/99?check_suite_focus=true` };
  const analysis = { ...green, name: 'Analyze (javascript-typescript)', workflowName: 'CodeQL' };
  const row = (number, check, jobs) => pull(number, now, 60, {
    headRefOid: sha('a'), statusCheckRollup: [summary, check], jobs,
  });
  const data = sample('codeql', [
    row(1, { ...analysis, workflowName: '' }), row(2, green),
    row(3, { ...analysis, detailsUrl: jobUrl(3, 2, 32) }, [
      { ...job(3, 1, 'failure'), name: analysis.name }, { ...job(3, 2, 'success'), name: analysis.name },
    ]),
  ]);
  assert.deepEqual(data.ci, { firstAttemptGreen: 1, firstPassGreen: 1, observed: 2, missingHistory: 1, finalGreen: 3, finalObserved: 3 });
});

test('a green final head retains an earlier CI failure and excludes a missing initial attempt', () => {
  const row = (number, jobs) => pull(number, now, 60, {
    headRefOid: sha('b'), statusCheckRollup: [green], jobs,
  });
  const data = sample('earlier-heads', [
    row(1, [job(7, 1, 'failure')]), row(2, [job(8, 2, 'success')]), row(3, [job(9, 1, 'success')]),
  ]);
  assert.equal(data.firstPassCiGreenPct, 50);
  assert.deepEqual(data.ci, { firstAttemptGreen: 1, firstPassGreen: 1, observed: 2, missingHistory: 1, finalGreen: 3, finalObserved: 3 });
});

test('dynamic CodeQL history on the PR ref counts earlier failures and reports missing runs', () => {
  const bin = join(root, 'dynamic');
  mkdirSync(bin);
  const analysis = { ...green, workflowName: 'CodeQL', name: 'Analyze (javascript)', detailsUrl: jobUrl(2, 1, 21) };
  const rows = [21, 22, 23, 24].map(number => pull(number, now, 60, {
    headRefName: 'topic-' + number, headRefOid: sha('b'), statusCheckRollup: [green, analysis],
  }));
  const current = { id: 2, head_sha: sha('b'), event: 'dynamic', pull_requests: [] };
  const earlier = { ...current, id: 3, head_sha: sha('a') };
  const runs = (...workflow_runs) => JSON.stringify([{ total_count: workflow_runs.length, workflow_runs }]);
  const jobs = [{ jobs: [{ ...job(3, 1, 'failure'), name: analysis.name }] }];
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$*" in
  pr*) echo '${JSON.stringify(rows)}' ;;
  *branch=topic-*) echo '${runs({ id: 1, head_sha: sha('b') })}' ;;
  *branch=refs%2Fpull%2F21%2Fhead*) echo '${runs(earlier, current)}' ;;
  *branch=refs%2Fpull%2F22%2Fhead*) exit 1 ;;
  *branch=refs%2Fpull%2F23%2Fhead*) echo '${runs(current)}' ;;
  *branch=refs%2Fpull%2F24%2Fhead*) echo '${runs()}' ;;
  */actions/runs/3/jobs*) echo '${JSON.stringify(jobs)}' ;;
  *) echo '[[]]' ;;
esac`, { mode: 0o700 });
  const data = JSON.parse(success(audit(join(root, 'dynamic-output'),
    ['--repos', repo, '--claude-dir', bin, '--codex-dir', bin], null, { env: { ...env, PATH: bin + ':' + env.PATH } })));
  assert.deepEqual(data.ci, { firstAttemptGreen: 1, firstPassGreen: 1, observed: 2, missingHistory: 2, finalGreen: 4, finalObserved: 4 });
  assert.equal(data.gaps.ciJobsUnavailable, 1);
});

test('a timeout belongs only to its named test in each recovered job', () => {
  const log = 'FAIL grid.test.ts > sorts rows\nTypeError: invalid row\nFAIL grid.test.ts > opens row\nTimeoutError: waiting';
  const data = sample('adjacent', [rerun(1, log), rerun(2, log)]);
  assert.deepEqual(data.topFlakes.map(f => [f.testId, f.reason, f.count]), [['grid.test.ts > opens row', 'timeout', 2]]);
  assert.equal(data.proposedFixes.length, 1);
});

test('Vitest runner sections cannot prove a timeout for a named TypeError', () => {
  const sections = ['Unhandled Rejection', 'Unhandled Errors', 'Test Files  1 failed', '⎯⎯⎯⎯⎯⎯⎯⎯'];
  const log = sections.map((section, i) =>
    `FAIL grid.test.ts > sorts rows ${i}\nTypeError: invalid row\n ${section}\nTimeoutError: waiting`).join('\n');
  const data = sample('unhandled', [rerun(1, log), rerun(2, log)]);
  assert.deepEqual(data.topFlakes.map(f => f.testId), []);
  assert.deepEqual(data.proposedFixes, []);
});

test('three validation defects share a churn category without stopping distinct fixes', () => {
  const comments = ['empty sort key', 'negative page size', 'duplicate row IDs'].map((input, i) =>
    verdict('abc'[i], 'CHANGES', `1. \`src/grid.ts:${11 + i}\` / missing validation for ${input} / every run / wrong rows → fix`));
  const data = sample('validation', [pull(1, now, 60, { comments })]);
  assert.deepEqual(data.premiseStops, []);
  assert.equal(new Set(data.proposedFixes.map(f => f.id)).size, 3);
  assert.deepEqual(data.topChurnCauses.map(c => [c.cause, c.count]), [['missing_edge_case_validation', 3]]);
});

test('only finding items count between a plain verdict and its tests run footer', () => {
  const comments = [verdict('a', 'CHANGES',
    'Lint passed.\n1. src/grid.ts:11 stale rows → fix\nTests run: timeout cases passed.\n- selector drift tests passed.')];
  const data = sample('plain-list', [pull(1, now, 60, { comments })]);
  assert.deepEqual(data.proposedFixes.map(f => f.title), ['Review src/grid.ts']);
  assert.deepEqual(data.topChurnCauses, []);
});

test('plain verdict prose blocks a head without proposing any fixes', () => {
  const comments = [verdict('a', 'CHANGES', 'Lint passed. No timeout failures.')];
  const data = sample('prose', [pull(1, now, 60, { comments })]);
  assert.equal(data.reviewFixRounds, 1);
  assert.deepEqual(data.proposedFixes, []);
  assert.deepEqual(data.topChurnCauses, []);
});

test('distinct defects in one file rank separately across three heads', () => {
  const comments = ['stale rendering', 'incorrect sorting', 'dropped selection'].map((issue, i) =>
    verdict('abc'[i], 'CHANGES', `1. \`src/grid.ts:${11 + i}\` / ${issue} / every run / misleading text → fix`));
  const data = sample('distinct', [pull(1, now, 60, { comments })]);
  assert.deepEqual(data.premiseStops, []);
  assert.equal(new Set(data.proposedFixes.map(f => f.id)).size, 3);
});

test('verification prose cannot add blocking families', () => {
  const comments = [verdict('a', 'CHANGES',
    'Lint passed.\nFindings\n1. src/grid.ts:11 missing validation → fix\n\nVerification: lint and timeout tests passed.')];
  const data = sample('verification', [pull(1, now, 60, { comments })]);
  assert.deepEqual(data.proposedFixes.map(f => f.title), ['Missing edge-case validation']);
});

test('first attempts exclude unavailable histories, reruns stay red even without changes', () => {
  const data = sample('attempts', [
    rerun(1, '', { comments: [verdict('a', 'CHANGES', 'schema mismatch')] }), rerun(2, ''),
    rerun(3, '', { jobs: [] }), pull(4, middle, 10), pull(5, now, 10, { statusCheckRollup: [green] }),
    pull(6, middle, 10, { statusCheckRollup: [{ state: 'SUCCESS' }] }),
  ]);
  assert.equal(data.firstPassCiGreenPct, 100 / 3);
  assert.deepEqual(data.ci, { firstAttemptGreen: 1, firstPassGreen: 1, observed: 3, missingHistory: 3, finalGreen: 5, finalObserved: 5 });
  assert.match(readFileSync(join(root, 'attempts', markdownName), 'utf8'), /missing history.*3/i);
});

test('a single recovery after repeated retries is one proof and unrelated jobs cannot fill a history gap', () => {
  const log = 'FAIL spec/grid.test.ts > saves rows\nTimeoutError';
  const data = sample('retry-chain', [
    rerun(1, log, { jobs: [job(1, 1, 'failure', log), job(1, 2, 'failure', log), job(1, 3, 'success')],
      statusCheckRollup: [{ ...green, detailsUrl: jobUrl(1, 3, 13) }] }),
    rerun(2, log, { jobs: [{ ...job(2, 1, 'success'), name: 'other' }, job(2, 2, 'success')] }),
  ]);
  assert.deepEqual(data.topFlakes, []);
  assert.equal(data.ci.missingHistory, 1);
  assert.equal(data.firstPassCiGreenPct, 0);
});

test('only independent proofs for the same test and reason qualify, with ledger and log duplicates', () => {
  const log = 'FAIL ./spec/grid.test.ts > saves  rows\nTimeoutError: waiting';
  const ledger = join(root, 'proof-ledger.json');
  const event = { ...flake('spec/grid.test.ts > saves rows', 1, middle, 'a'), reason: 'timeout',
    runId: 1, attempt: 1, jobId: 11, proof: 'deterministic-perturbation' };
  put(ledger, { version: 1, reEnqueues: [], flakes: [event, event, { ...event, runId: 9, jobId: 91, proof: undefined }] });
  const rows = [rerun(1, log), rerun(3, log.replace('TimeoutError', 'AssertionError')),
    rerun(4, 'artifact upload failed: timeout'), rerun(5, log, { jobs: [job(5, 1, 'failure', log),
      { ...job(5, 2, 'success'), head_sha: sha('b') }] }),
    rerun(6, log, { jobs: [job(6, 1, 'failure', log), { ...job(6, 2, 'success'), name: 'upload' }] })];
  const args = ['--ledgers', ledger];
  assert.deepEqual(sample('single-proof', rows, args).proposedFixes, []);
  const data = sample('two-proofs', [...rows, rerun(2, log.replace('./', ''))], args);
  assert.equal(data.proposedFixes.length, 1);
  assert.equal(data.topFlakes.length, 1);
  const [found] = data.topFlakes;
  assert.equal(found.testId, event.testId);
  assert.equal(found.reason, 'timeout');
  assert.equal(found.count, 2);
  assert.deepEqual(found.executions.map(e => e.jobId), [11, 21]);
  assert.ok(found.executions.every(e => e.headSha === sha('a') && e.attempt === 1));
  assert.deepEqual(sample('logs-only', [rows[0], rerun(2, log.replace('./', ''))]).topFlakes, data.topFlakes);
  put(ledger, { version: 1, reEnqueues: [], flakes: [event, { ...event, runId: 2, jobId: 21 }] });
  assert.equal(sample('perturbed', [], args).topFlakes[0].count, 2);
});

test('three reports of the same defect stop that fix even when the line moves', () => {
  const comments = [...'abc'].map((h, i) => verdict(h, 'CHANGES', `1. src/grid.ts:${11 + i} stale rows → fix\nNotes:\n- lint`));
  const data = sample('cap', [pull(1, now, 60, { comments })]);
  assert.deepEqual(data.premiseStops.map(s => s.family), ['src/grid.ts']);
  assert.deepEqual(data.proposedFixes, []);
});

test('a named milestone closes once and ranks at most five demonstrated fixes without handoff padding', () => {
  const milestone = { number: 7, title: 'Synthetic rollout', state: 'CLOSED', closedAt: middle };
  const causes = ['lint', 'missing validation', 'schema mismatch', 'scope creep', 'selector drift', 'timeout'];
  const rows = causes.map((cause, i) => pull(i + 1, now, 10, { milestone, comments: [verdict('a', 'CHANGES', '- ' + cause, i + 1)] }));
  rows.push(pull(7, now, 10, { milestone: { ...milestone, closedAt: now }, comments: [verdict('b', 'CHANGES', '- lint', 7)] }),
    pull(8, now, 10, { milestone: { ...milestone, number: 8, state: 'OPEN' } }),
    pull(9, now, 10, { milestone: { ...milestone, number: 9, closedAt: beforeWindow } }));
  const data = sample('milestone', rows.slice().reverse(), ['--handoffs-dir', handoffs]);
  assert.deepEqual(data.milestoneCloses.map(m => m.title), [milestone.title]);
  assert.equal(data.milestoneCloses[0].closedAt, middle);
  assert.equal(data.proposedFixes.length, 5);
  assert.equal(data.proposedFixes[0].title, 'Complexity and lint');
  assert.ok(data.proposedFixes[0].comparison[0].text.includes(rows[6].comments[0].url));
  assert.deepEqual(saved(join(root, 'milestone', 'data.json')).items, data.proposedFixes);
  assert.deepEqual(sample('scratch', [rows[7]], ['--handoffs-dir', handoffs]).proposedFixes, []);
});

test('even median, exact clean percentage, both endpoints and out-of-window merges', () => {
  const data = full(join(root, 'even'));
  assert.deepEqual(data.window, { start, end: now });
  assert.equal(data.mergedPrs, 4);
  assert.equal(data.medianPrMinutes, 82.5);
  assert.equal(data.firstPassCiGreenPct, 50);
});

test('odd median uses the middle duration and clean percentage retains precision', () => {
  const oddFixture = join(root, 'odd.json');
  put(oddFixture, pulls.filter(pr => pr.number !== 14));
  const data = JSON.parse(success(audit(join(root, 'odd'), [], oddFixture)));
  assert.equal(data.mergedPrs, 3);
  assert.equal(data.medianPrMinutes, 45);
  assert.equal(data.firstPassCiGreenPct, 100 / 3);
});

test('GitHub check runs, legacy status contexts, changes requested and skipped checks', () => {
  const single = join(root, 'single.json');
  for (const [check, reviews, expected] of [
    [{ conclusion: 'FAILURE' }, [], 0],
    [{ conclusion: 'TIMED_OUT' }, [], 0],
    [{ state: 'ERROR' }, [], 0],
    [{ state: 'FAILURE' }, [], 0],
    [{ conclusion: 'SUCCESS' }, [{ state: 'CHANGES_REQUESTED' }, { state: 'APPROVED' }], 0],
    [{ conclusion: 'SKIPPED' }, [], 100],
    [{ conclusion: 'NEUTRAL' }, [], 100],
  ]) {
    put(single, [pull(11, middle, 17.25, { statusCheckRollup: [{ ...check, detailsUrl: jobUrl(11, 1, 11) }], reviews })]);
    const data = JSON.parse(success(audit(join(root, 'single'), [], single)));
    assert.equal(data.firstPassCiGreenPct, expected);
    assert.equal(data.medianPrMinutes, 17.25);
  }
});

test('an empty window has null measurements and no proposed fixes', () => {
  const empty = join(root, 'empty.json');
  put(empty, [pulls[0], pulls.at(-1)]);
  const data = JSON.parse(success(audit(join(root, 'empty'), [], empty)));
  assert.equal(data.mergedPrs, 0);
  assert.equal(data.medianPrMinutes, null);
  assert.equal(data.firstPassCiGreenPct, null);
  assert.deepEqual(data.topFlakes, []);
  assert.deepEqual(data.topChurnCauses, []);
  assert.deepEqual(data.proposedFixes, []);
});

test('flakes rank by merged evidence with stable ties and duplicate ledgers do not inflate counts', () => {
  const data = full(join(root, 'flakes'));
  assert.deepEqual(data.topFlakeSightings, [
    { testId: 'tests/search.test::retry', count: 3, repos: [repo, otherRepo], prs: [`${repo}#12`, `${otherRepo}#16`] },
    { testId: 'client-ready', count: 2, repos: [repo], prs: [`${repo}#12`, `${repo}#16`] },
    { testId: 'render-layout', count: 2, repos: [repo], prs: [`${repo}#11`, `${repo}#14`] },
  ]);
  assert.equal(data.mergeQueueReEnqueues, 2);
});

test('flake flags in failed check names supply evidence without counting ledger validation jobs', () => {
  const file = join(root, 'named-flakes.json');
  put(file, [pull(20, middle, 33, {
    statusCheckRollup: [
      { name: 'Flake ledger validation', conclusion: 'FAILURE' },
      { name: '[Flaky] startup', conclusion: 'FAILURE' },
      { name: 'shutdown (flaky)', conclusion: 'FAILURE' },
      { name: '[Flaky] outside-window', conclusion: 'FAILURE', completedAt: afterWindow },
    ],
  })]);
  const data = JSON.parse(success(audit(join(root, 'named-flakes'), [], file)));
  assert.deepEqual(data.topFlakeSightings.map(item => item.testId), ['shutdown', 'startup']);
});

test('handoff dates and mtimes, review timestamps, churn ranking and only evidenced cards', () => {
  const dir = join(root, 'churn');
  const data = full(dir);
  assert.deepEqual(data.topChurnCauses.map(({ cause, count }) => [cause, count]), [
    ['scope_or_escape_guards', 4],
    ['schema_or_contract_mismatch', 3],
    ['test_flake_or_selector_drift', 2],
  ]);
  assert.equal(data.reviewFixRounds, 1);
  assert.equal(data.handoffFixRoundMentions, 2);
  assert.equal(data.handoffEjectionMentions, 2);
  assert.deepEqual(data.proposedFixes.map(item => item.category), ['Review churn']);
  for (const text of [JSON.stringify(data), readFileSync(join(dir, markdownName), 'utf8'), readFileSync(join(dir, 'data.json'), 'utf8')]) {
    assert.ok(!text.includes(prefix));
  }
});

test('data matches the Batch Review template and loads through its private server', async context => {
  const fakeHome = join(root, 'home');
  const privateRoot = join(fakeHome, 'private-work');
  const dir = join(privateRoot, 'scorecard');
  const data = full(dir);
  const dataPath = join(dir, 'data.json');
  const batch = saved(dataPath);
  const example = saved(join(batchTemplates, 'data.example.json'));
  const keys = value => Object.keys(value).sort();
  assert.deepEqual(keys(batch), keys(example));
  assert.equal(typeof batch.title, 'string');
  assert.equal(typeof batch.description, 'string');
  assert.deepEqual(batch.items, data.proposedFixes);
  assert.equal(batch.items.length, 1);
  assert.equal(new Set(batch.items.map(item => item.id)).size, 1);
  const exampleCard = example.items.find(item => item.priority && item.options.includes('approve'));
  for (const item of batch.items) {
    assert.deepEqual(keys(item), keys(exampleCard).filter(key => key !== 'toggle'));
    assert.match(item.id, /^[\w-]+$/);
    for (const key of ['title', 'category', 'summary']) assert.equal(typeof item[key], 'string');
    assert.equal(item.priority, true);
    assert.deepEqual(item.options, exampleCard.options);
    assert.equal(item.comparison.length, exampleCard.comparison.length);
    for (const side of item.comparison) {
      assert.deepEqual(keys(side), keys(exampleCard.comparison[0]));
      assert.ok(typeof side.label === 'string' && side.label && typeof side.text === 'string' && side.text);
    }
  }

  const receipt = join(dir, 'receipt.json');
  const child = spawn(node, [join(batchTemplates, 'server.mjs')], {
    env: { ...env, HOME: fakeHome, AGENT_TOOLS_CONFIG: undefined, AGENT_PRIVATE_ROOT: undefined, PORT: '0', REVIEW_DATA_FILE: dataPath, REVIEW_RECEIPT_FILE: receipt },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  context.after(async () => {
    child.kill();
    await exited;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const url = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5_000) }).then(([line]) => line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]),
    exited.then(() => assert.fail(stderr)),
  ]);
  assert.ok(url);
  const response = await fetch(url + '/api/review-data', { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...batch, brandName: 'Batch Review' });
  const draft = await fetch(url + '/api/save-draft', {
    method: 'POST',
    headers: { Origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, review: Object.fromEntries(batch.items.map((item, i) => [
      item.id, { decision: item.options[i], comment: '', toggle: false },
    ])) }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(draft.status, 200);
});

test('outputs are deterministic, privately permissioned and atomically replace existing files', () => {
  const dir = join(root, 'private');
  mkdirSync(dir, { mode: 0o755 });
  const original = join(root, 'original.json');
  writeFileSync(original, 'untouched');
  symlinkSync(original, join(dir, 'data.json'));
  const score = full(dir);
  assert.equal(readFileSync(original, 'utf8'), 'untouched');
  assert.equal(mode(dir), 0o700);
  for (const file of [markdownName, 'data.json']) assert.equal(mode(join(dir, file)), 0o600);
  const first = readFileSync(join(dir, markdownName), 'utf8');
  const fixed = readFileSync(join(dir, 'data.json'), 'utf8');
  assert.equal(first.match(/^## /gm).length, 7);
  assert.ok(first.split('\n').length <= 45);
  assert.deepEqual(full(dir), score);
  assert.equal(readFileSync(join(dir, markdownName), 'utf8'), first);
  assert.equal(readFileSync(join(dir, 'data.json'), 'utf8'), fixed);
  assert.deepEqual(readdirSync(dir).sort(), ['data.json', markdownName].sort());
});

test('Git worktrees and symlinked outputs are refused before creation, with a generator-only override', () => {
  const git = join(root, 'repo');
  success(command('git', ['init', '--template=', git]));
  const target = join(git, 'missing', 'reports');
  const alias = join(root, 'repo-link');
  symlinkSync(git, alias);
  const outward = join(git, 'outside-link');
  symlinkSync(root, outward);
  for (const dir of [target, join(alias, 'missing', 'reports'), join(outward, 'reports')]) {
    failed(audit(dir), /inside a Git repository/);
    failed(command(node, [service, 'print-plist', '--out-dir', dir]), /inside a Git repository/);
    assert.equal(existsSync(dir), false);
  }
  success(audit(target, ['--allow-repo']));
  assert.equal(mode(join(target, 'data.json')), 0o600);
  const bare = join(root, 'bare.git');
  success(command('git', ['init', '--bare', '--template=', bare]));
  failed(audit(join(bare, 'reports')), /inside a Git repository/);
  const detached = join(root, 'worktree');
  success(command('git', ['init', '--template=', '--separate-git-dir', join(root, 'repo-metadata'), detached]));
  failed(audit(join(detached, 'reports')), /inside a Git repository/);
});

test('notification delivers a one-line notice with the first token on line 1 after both files exist', () => {
  const dir = join(root, 'notified');
  const marker = join(root, 'coordinator-thread');
  const record = join(root, 'notification.json');
  const cli = join(root, 'mock-t3');
  writeFileSync(marker, 'mcp:launch:sample-thread active marker\r\nanother-thread\n');
  writeFileSync(cli, '#!' + node + '\n' + [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "for (const name of ['data.json', 'scorecard-2030-01-13.md']) fs.statSync(path.join(process.env.MOCK_DIR, name));",
    "fs.writeFileSync(process.env.MOCK_RECORD, JSON.stringify(process.argv.slice(2)));",
  ].join('\n'));
  chmodSync(cli, 0o700);
  const options = { env: { ...env, FACTORY_SCORECARD_T3_CLI: cli, MOCK_RECORD: record, MOCK_DIR: dir } };
  success(audit(dir, ['--notify', '--coordinator-thread-file', marker], fixture, options));
  const args = saved(record);
  assert.deepEqual(args.slice(0, 3), ['thread', 'send', 'mcp:launch:sample-thread']);
  assert.equal(args.length, 4);
  assert.match(args[3], /Monday.*ready for \/batch-review/);
  assert.doesNotMatch(args[3], /[\r\n]/);

  writeFileSync(marker, '\nother-thread\n');
  failed(audit(dir, ['--notify', '--coordinator-thread-file', marker], fixture, options), /line 1/);
  writeFileSync(marker, '--flag\n');
  failed(audit(dir, ['--notify', '--coordinator-thread-file', marker], fixture, options), /line 1/);
  assert.deepEqual(saved(record), args);
});

test('a notification error retains both generated files and exits nonzero', () => {
  const dir = join(root, 'notify-error');
  const marker = join(root, 'notify-error-thread');
  writeFileSync(marker, 'sample-thread\n');
  const options = { env: { ...env, FACTORY_SCORECARD_T3_CLI: '/usr/bin/false' } };
  failed(audit(dir, ['--notify', '--coordinator-thread-file', marker], fixture, options), /files were saved/);
  assert.ok(existsSync(join(dir, markdownName)));
  assert.ok(existsSync(join(dir, 'data.json')));
});

test('live GitHub path lists PRs, reads failed logs and includes in-window inline review comments', () => {
  const bin = join(root, 'mock-bin');
  mkdirSync(bin);
  const trace = join(root, 'gh-trace');
  const githubFixture = join(root, 'gh-prs.json');
  const url = `https://github.com/${repo}/actions/runs/111/attempts/2/job/222`;
  const context = { conclusion: 'SUCCESS', name: 'test', detailsUrl: url, completedAt: middle };
  put(githubFixture, [
    pull(11, now, 18, { headRefName: 'sample', headRefOid: sha('a'), comments: [verdict('a', 'CHANGES', '- lint', 11)], statusCheckRollup: [context] }),
    pull(12, afterWindow, 19),
    ...['topic/grid', 'unavailable'].map((headRefName, i) =>
      pull(13 + i, now, 18, { headRefName, headRefOid: sha('b'), statusCheckRollup: [green] })),
  ]);
  const cli = join(bin, 'gh');
  writeFileSync(cli, '#!' + node + '\n' + [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(process.env.MOCK_TRACE, JSON.stringify(args) + '\\n');",
    "if (args[0] === 'pr') process.stdout.write(fs.readFileSync(process.env.MOCK_FIXTURE));",
    "else if (args[0] === 'run') console.log('flaky check: sample-ui');",
    "else if (args.at(-1).includes('branch=unavailable')) process.exit(1);",
    "else if (args.at(-1).includes('branch=refs%2Fpull%2F')) console.log('[{\"workflow_runs\":[]}]');",
    "else if (args.at(-1).includes('branch=sample')) console.log(" +
      JSON.stringify(JSON.stringify([{ workflow_runs: [{ id: 111, head_sha: sha('a'), pull_requests: [{ number: 11 }] }] }])) + ");",
    "else if (args.at(-1).includes('branch=topic%2Fgrid')) console.log(" +
      JSON.stringify(JSON.stringify([
        { workflow_runs: [{ id: 1, head_sha: sha('b'), pull_requests: [{ number: 13 }] }] },
        { workflow_runs: [{ id: 7, head_sha: sha('a'), pull_requests: [{ number: 13 }] }] },
      ])) + ");",
    "else if (args.at(-1).includes('/actions/runs/7/jobs?filter=all')) console.log(" +
      JSON.stringify(JSON.stringify([{ jobs: [job(7, 1, 'failure')] }])) + ");",
    "else if (args.at(-1).includes('/actions/runs/111/jobs?filter=all')) console.log(" +
      JSON.stringify(JSON.stringify([{ jobs: [job(111, 1, 'failure'), { ...job(111, 2, 'success'), id: 222 }] }])) + ");",
    "else if (args.at(-1).includes('/milestones?')) console.log('[[]]');",
    "else if (args[0] === 'api') console.log(JSON.stringify([["
      + JSON.stringify({ body: 'Missing edge case', created_at: middle, pull_request_url: `https://api.github.com/repos/${repo}/pulls/11` }) + ','
      + JSON.stringify({ body: 'lint', created_at: beforeWindow, pull_request_url: `https://api.github.com/repos/${repo}/pulls/11` }) + ','
      + JSON.stringify({ body: 'scope creep', created_at: middle, pull_request_url: `https://api.github.com/repos/${repo}/pulls/12` })
      + "]]));",
    "else process.exit(1);",
  ].join('\n'));
  chmodSync(cli, 0o700);
  const noSessions = join(root, 'no-sessions');
  mkdirSync(noSessions);
  const result = audit(join(root, 'live'), ['--repos', repo, '--claude-dir', noSessions, '--codex-dir', noSessions], null, {
    env: { ...env, PATH: bin + ':' + env.PATH, MOCK_TRACE: trace, MOCK_FIXTURE: githubFixture },
  });
  const data = JSON.parse(success(result));
  const args = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const fields = args.find(call => call[0] === 'pr').at(-1).split(',');
  assert.ok(fields.includes('comments') && fields.includes('headRefOid') && fields.includes('headRefName'));
  assert.ok(args.some(call => call.includes('1111') && call.includes('--log-failed')));
  assert.equal(data.firstPassCiGreenPct, 0);
  assert.deepEqual(data.ci, { firstAttemptGreen: 0, firstPassGreen: 0, observed: 2, missingHistory: 1, finalGreen: 3, finalObserved: 3 });
  assert.equal(data.gaps.ciJobsUnavailable, 1);
  assert.equal(data.reviewFixRounds, 1);
  assert.deepEqual(data.topFlakeSightings, [{ testId: 'sample-ui', count: 2, repos: [repo], prs: [`${repo}#11`, `${repo}#13`] }]);
  assert.deepEqual(data.topChurnCauses.map(item => item.cause), ['missing_edge_case_validation', 'static_complexity_or_lint']);
});

// Zero-dependency reader for the XML plists the service writes, used where /usr/bin/plutil does not exist (Linux CI).
// It returns the same shape as `plutil -convert json` and rejects any markup it does not understand.
function readPlistXml(xml) {
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n';
  assert.ok(xml.startsWith(head), 'plist header');
  assert.ok(xml.endsWith('</plist>\n'), 'plist footer');
  const inner = xml.slice(head.length, -'</plist>\n'.length);
  const tokens = [...inner.matchAll(/<(\/?)([a-z]+)(\/?)>|([^<]+)/g)];
  assert.equal(tokens.map(token => token[0]).join(''), inner, 'unrecognised plist markup');
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#13': '\r' };
  const decode = raw => raw.replace(/&([a-z]+|#13);/g, (_, name) => entities[name]);
  assert.doesNotMatch(inner.replace(/&(?:amp|lt|gt|quot|apos|#13);/g, ''), /&/, 'unknown XML entity');
  let at = 0;
  const blank = () => { while (tokens[at]?.[4] !== undefined && !tokens[at][4].trim()) at++; };
  const closes = tag => tokens[at]?.[1] === '/' && tokens[at][2] === tag;
  const text = tag => {
    const raw = tokens[at]?.[4] !== undefined ? tokens[at++][4] : '';
    assert.ok(closes(tag), `unclosed <${tag}>`);
    at++;
    return decode(raw);
  };
  const value = () => {
    blank();
    const [, close, tag, empty] = tokens[at++] ?? [];
    assert.ok(tag && !close, 'expected a plist value');
    if (empty) {
      assert.ok(tag === 'true' || tag === 'false', `unexpected <${tag}/>`);
      return tag === 'true';
    }
    if (tag === 'string') return text('string');
    if (tag === 'integer') {
      const digits = text('integer');
      assert.match(digits, /^-?\d+$/);
      return Number(digits);
    }
    if (tag === 'array') {
      const items = [];
      for (blank(); !closes('array'); blank()) items.push(value());
      at++;
      return items;
    }
    assert.equal(tag, 'dict', `unsupported plist tag <${tag}>`);
    const dict = {};
    for (blank(); !closes('dict'); blank()) {
      assert.ok(tokens[at]?.[2] === 'key' && !tokens[at][1], 'dict entry without <key>');
      at++;
      const key = text('key');
      assert.ok(!Object.hasOwn(dict, key), `duplicate key ${key}`);
      dict[key] = value();
    }
    at++;
    return dict;
  };
  const root = value();
  blank();
  assert.equal(at, tokens.length, 'trailing plist content');
  return root;
}

function parsePlist(xml) {
  if (process.platform !== 'darwin') return readPlistXml(xml);
  success(command('/usr/bin/plutil', ['-lint', '-'], { input: xml }));
  const parsed = JSON.parse(success(command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: xml })));
  assert.deepEqual(readPlistXml(xml), parsed);
  return parsed;
}

test('default launchd plist is detached, private and scheduled for Sunday 22:00 only', () => {
  const dir = join(root, 'schedule-uncreated');
  const bareHome = join(root, 'bare-home');
  const result = success(command(node, [service, 'print-plist', '--out-dir', dir], { env: { ...env, HOME: bareHome, AGENT_TOOLS_CONFIG: undefined } }));
  const plist = parsePlist(result);
  assert.equal(plist.Label, 'com.agent-skills.factory-scorecard');
  assert.equal(plist.ThrottleInterval, 2);
  assert.equal(plist.Umask, 0o77);
  assert.deepEqual(plist.StartCalendarInterval, { Weekday: 0, Hour: 22, Minute: 0 });
  assert.deepEqual(plist.ProgramArguments, ['/opt/homebrew/bin/node', generator, '--out-dir', dir]);
  assert.equal(plist.WorkingDirectory, dir);
  assert.deepEqual(Object.keys(plist.EnvironmentVariables), ['PATH', 'HOME']);
  assert.equal(plist.EnvironmentVariables.HOME, bareHome);
  assert.match(plist.EnvironmentVariables.PATH, /^\/opt\/homebrew\/bin:/);
  assert.equal(plist.StandardOutPath, join(dir, plist.Label + '.log'));
  assert.equal(plist.StandardErrorPath, plist.StandardOutPath);
  for (const flag of ['RunAtLoad', 'KeepAlive', 'StartInterval']) assert.ok(!Object.hasOwn(plist, flag));
  assert.equal(existsSync(dir), false);
});

test('custom dates, labels, escaped paths and generator options survive plist serialization', () => {
  const dir = join(root, 'space & <synthetic>');
  const marker = join(dir, "owner's thread");
  const args = ['--out-dir', dir, '--name', 'sample-lane', '--weekday', '2', '--hour', '8', '--minute', '45',
    '--coordinator-thread-file', marker, '--notify', '--repos', repo, '--ledgers', ledgerFile, '--days', '3'];
  const toolsConfig = join(root, 'agent-tools-launchd.json');
  writeFileSync(toolsConfig, JSON.stringify({ launchdPrefix: 'com.example' }));
  const result = success(command(node, [service, 'print-plist', ...args], { env: { ...env, AGENT_TOOLS_CONFIG: toolsConfig } }));
  const plist = parsePlist(result);
  assert.equal(plist.Label, 'com.example.factory-scorecard.sample-lane');
  assert.deepEqual(plist.StartCalendarInterval, { Weekday: 2, Hour: 8, Minute: 45 });
  assert.equal(plist.WorkingDirectory, dir);
  assert.deepEqual(plist.ProgramArguments.slice(2), ['--out-dir', dir, '--repos', repo,
    '--coordinator-thread-file', marker, '--ledgers', realpathSync(ledgerFile), '--days', '3', '--notify']);
  failed(command(node, [service, 'print-plist', '--out-dir', dir, '--minute', '60']), /--minute/);
});
