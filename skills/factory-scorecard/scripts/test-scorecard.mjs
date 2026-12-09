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

const pulls = [
  pull(10, beforeWindow, 999),
  pull(11, start, 15, { statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', conclusion: 'SUCCESS' }] }),
  pull(12, middle, 45, {
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'browser', conclusion: 'FAILURE', completedAt: middle,
        log: 'FAILED tests/search.test::retry\nflaky test: "client-ready"\nflaky test: "client-ready"\n' },
      { __typename: 'CheckRun', name: '[Flaky] outside-window', conclusion: 'FAILURE', completedAt: beforeWindow },
      { __typename: 'StatusContext', context: 'build', state: 'ERROR' },
    ],
    reviews: [{ state: 'COMMENTED', submittedAt: middle, body: `Scope drift in ${prefix}.` }],
  }),
  pull(13, '2030-01-12T20:00:00Z', 120, {
    reviews: [
      { state: 'CHANGES_REQUESTED', submittedAt: middle, body: `Schema mismatch for ${prefix}.` },
      { state: 'APPROVED', submittedAt: now, body: 'Approved' },
      { state: 'COMMENTED', submittedAt: beforeWindow, body: 'edge case, lint, timeout' },
    ],
    statusCheckRollup: [{ __typename: 'StatusContext', context: 'build', state: 'SUCCESS' }],
  }),
  pull(14, now, 180, {
    reviewComments: [{ createdAt: middle, body: 'Missing scope guard' }],
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'optional', conclusion: 'SKIPPED' }],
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
    put(single, [pull(11, middle, 17.25, { statusCheckRollup: [check], reviews })]);
    const data = JSON.parse(success(audit(join(root, 'single'), [], single)));
    assert.equal(data.firstPassCiGreenPct, expected);
    assert.equal(data.medianPrMinutes, 17.25);
  }
});

test('an empty window has null measurements and three evidence-collection decisions', () => {
  const empty = join(root, 'empty.json');
  put(empty, [pulls[0], pulls.at(-1)]);
  const data = JSON.parse(success(audit(join(root, 'empty'), [], empty)));
  assert.equal(data.mergedPrs, 0);
  assert.equal(data.medianPrMinutes, null);
  assert.equal(data.firstPassCiGreenPct, null);
  assert.deepEqual(data.topFlakes, []);
  assert.deepEqual(data.topChurnCauses, []);
  assert.equal(data.proposedFixes.length, 3);
  assert.ok(data.proposedFixes.every(item => item.category === 'Measurement'));
});

test('flakes rank by merged evidence with stable ties and duplicate ledgers do not inflate counts', () => {
  const data = full(join(root, 'flakes'));
  assert.deepEqual(data.topFlakes, [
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
  assert.deepEqual(data.topFlakes.map(item => item.testId), ['shutdown', 'startup']);
});

test('handoff dates and mtimes, review timestamps, churn ranking and three evidence-based cards', () => {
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
  assert.deepEqual(data.proposedFixes.map(item => item.category), ['CI reliability', 'Review churn', 'Review churn']);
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
  assert.equal(batch.items.length, 3);
  assert.equal(new Set(batch.items.map(item => item.id)).size, 3);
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
  const context = { conclusion: 'FAILURE', name: 'browser', detailsUrl: url, completedAt: middle };
  put(githubFixture, [pull(11, now, 18, { statusCheckRollup: [context] }), pull(12, afterWindow, 19)]);
  const cli = join(bin, 'gh');
  writeFileSync(cli, '#!' + node + '\n' + [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "fs.appendFileSync(process.env.MOCK_TRACE, JSON.stringify(args) + '\\n');",
    "if (args[0] === 'pr') process.stdout.write(fs.readFileSync(process.env.MOCK_FIXTURE));",
    "else if (args[0] === 'run') console.log('flaky check: sample-ui');",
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
  assert.deepEqual(args, [
    ['pr', 'list', '--repo', repo, '--state', 'merged', '--search', 'merged:>=2030-01-06', '--limit', '50', '--json', 'number,title,url,createdAt,mergedAt,reviews,statusCheckRollup'],
    ['run', 'view', '111', '--repo', repo, '--job', '222', '--attempt', '2', '--log-failed'],
    ['api', '--paginate', '--slurp', `repos/${repo}/pulls/comments?since=2030-01-06T21%3A59%3A59.000Z&per_page=100`],
  ]);
  assert.equal(data.firstPassCiGreenPct, 0);
  assert.deepEqual(data.topFlakes, [{ testId: 'sample-ui', count: 1, repos: [repo], prs: [`${repo}#11`] }]);
  assert.deepEqual(data.topChurnCauses.map(item => item.cause), ['missing_edge_case_validation']);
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
