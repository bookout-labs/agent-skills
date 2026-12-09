#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canaryPaths } from './run-canary.mjs';

const runner = fileURLToPath(new URL('./run-canary.mjs', import.meta.url));
const service = fileURLToPath(new URL('./canary-service.mjs', import.meta.url));
const example = JSON.parse(readFileSync(new URL('../templates/canary.example.json', import.meta.url), 'utf8'));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const activity = '/api/records/synthetic-record-001/activity';
const relationships = '/api/relationships';
const calendar = '/api/calendar';
const firstThread = 'mcp:launch:synthetic-coordinator-a';
const nextThread = 'mcp:launch:synthetic-coordinator-b';

function clean(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, item.name);
    if (item.isDirectory()) clean(file);
    else unlinkSync(file);
  }
  rmdirSync(dir);
}

function invoke(script, args, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [script, ...args], { timeout: 10000, encoding: 'utf8', env }, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) return reject(error);
      resolve({ status: error?.code ?? 0, stdout, stderr });
    });
  });
}

async function fixture(t) {
  const temp = realpathSync(tmpdir());
  canaryPaths(join(temp, 'synthetic-canary-config.json'));
  const dir = mkdtempSync(join(temp, 'prod-canary-test-'));
  t.after(() => clean(dir));
  const configFile = join(dir, 'canary.json');
  const stateFile = join(dir, 'canary-state.json');
  const threadFile = join(dir, 'coordinator.thread');
  const sendLog = join(dir, 't3.jsonl');
  const rejectSend = join(dir, 'reject-send');
  const secret = `synthetic-${randomUUID()}`;
  const responseMarker = `synthetic-response-${randomUUID()}`;
  const mockT3 = join(dir, 'mock t3');
  writeFileSync(mockT3, `#!${process.execPath}
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(rejectSend)})) {
  console.error(${JSON.stringify(secret)});
  process.exit(23);
}
fs.appendFileSync(${JSON.stringify(sendLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o700 });
  writeFileSync(threadFile, `${firstThread} synthetic label\n${nextThread}\n`, { mode: 0o600 });
  writeFileSync(join(dir, 'canary.env'), `CANARY_TOKEN="${secret}"\n`, { mode: 0o600 });
  const requests = [];
  const overrides = new Map();
  const data = {
    [activity]: { summary: { emailCount: 2 }, items: [{ value: responseMarker }] },
    [relationships]: { items: Array.from({ length: 20 }, () => ({ connections: 2 })) },
    [calendar]: { ok: true, items: [] },
    '/': '<main data-page="home">Synthetic home</main>',
  };
  const server = createServer((request, response) => {
    const path = request.url.split('?')[0];
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    const handler = overrides.get(path);
    if (handler) return handler(request, response);
    if (!Object.hasOwn(data, path)) {
      response.writeHead(404).end(responseMarker);
      return;
    }
    const value = data[path];
    response.writeHead(200).end(typeof value === 'string' ? value : JSON.stringify(value));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const config = structuredClone(example);
  Object.assign(config, { baseUrl: `http://127.0.0.1:${server.address().port}`, t3Cli: './mock t3' });
  const save = () => writeJson(configFile, config);
  save();
  const notices = () => existsSync(sendLog) ? readFileSync(sendLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return {
    dir, config, configFile, stateFile, threadFile, rejectSend, secret, responseMarker, requests, overrides, data, save, notices,
    run: (...args) => invoke(runner, ['--config', configFile, ...args]),
    state: () => readJson(stateFile).checks,
  };
}

function report(run, expectStatus) {
  assert.equal(run.status, expectStatus, run.stderr);
  assert.equal(run.stderr, '');
  return JSON.parse(run.stdout);
}

function rejected(run, pattern) {
  assert.equal(run.status, 2);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, pattern);
}

function assertPrivate(f, run) {
  const output = [run.stdout, run.stderr, JSON.stringify(f.notices())];
  if (existsSync(f.stateFile)) output.push(readFileSync(f.stateFile, 'utf8'));
  for (const value of output) {
    assert.ok(!value.includes(f.secret));
    assert.ok(!value.includes(f.responseMarker));
  }
}

test('all assertion types pass and the state file is atomically replaced with mode 0600', async t => {
  const f = await fixture(t);
  const first = report(await f.run(), 0);
  assert.equal(first.ok, true);
  assert.equal(first.alert, 'none');
  assert.deepEqual(first.checks.map(row => row.id), f.config.checks.map(row => row.id));
  assert.ok(f.requests.every(row => row.method === 'GET' && row.headers.authorization === `Bearer ${f.secret}`));
  const previous = statSync(f.stateFile);
  assert.equal(previous.mode & 0o777, 0o600);
  chmodSync(f.stateFile, 0o644);
  report(await f.run(), 0);
  const replacement = statSync(f.stateFile);
  assert.notEqual(replacement.ino, previous.ino);
  assert.equal(replacement.mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.dir).filter(file => file.endsWith('.tmp')), []);
  for (const state of Object.values(f.state())) {
    assert.equal(state.status, 'pass');
    assert.ok(Number.isFinite(Date.parse(state.lastCheckedAt)));
    assert.equal(state.consecutiveFailures, 0);
    assert.equal(state.lastFailureReason, null);
    assert.equal(state.alertedAt, null);
  }
  assert.deepEqual(f.notices(), []);
});

test('two drifts send one sanitized alert, steady drift deduplicates, and recovery sends once', async t => {
  const f = await fixture(t);
  report(await f.run(), 0);
  f.data[activity].summary.emailCount = 0;
  f.data[relationships].items.forEach(item => { item.connections = 0; });
  const drift = await f.run();
  assert.equal(report(drift, 1).alert, 'sent');
  assert.equal(f.notices().length, 1);
  const [group, verb, thread, message] = f.notices()[0];
  assert.deepEqual([group, verb, thread], ['thread', 'send', firstThread]);
  assert.match(message, /activity-email \(Known record has email activity\): expected >= 1, got 0/);
  assert.match(message, /relationship-orphans \(Top relationships have connections\): expected zero ratio <= 0.2, got 20\/20/);
  assertPrivate(f, drift);
  const firstState = f.state()['activity-email'];
  assert.equal(firstState.consecutiveFailures, 1);
  assert.equal(firstState.lastFailureReason, 'expected >= 1, got 0');
  assert.ok(Number.isFinite(Date.parse(firstState.alertedAt)));

  assert.equal(report(await f.run(), 1).alert, 'none');
  assert.equal(f.notices().length, 1);
  assert.equal(f.state()['activity-email'].consecutiveFailures, 2);
  assert.equal(f.state()['activity-email'].alertedAt, firstState.alertedAt);

  f.data[activity].summary.emailCount = 2;
  f.data[relationships].items.forEach(item => { item.connections = 1; });
  assert.equal(report(await f.run(), 0).alert, 'sent');
  assert.equal(f.notices().length, 2);
  const recovery = f.notices()[1][3];
  assert.equal(recovery.split('\n').length, 1);
  assert.match(recovery, /recovered: activity-email .*relationship-orphans/);
  assert.equal(f.state()['activity-email'].consecutiveFailures, 0);
  assert.equal(f.state()['activity-email'].alertedAt, null);
  report(await f.run(), 0);
  assert.equal(f.notices().length, 2);
});

test('initial failure and a changed failure set go to the coordinator active on each run', async t => {
  const f = await fixture(t);
  f.data[activity].summary.emailCount = 0;
  assert.equal(report(await f.run(), 1).alert, 'sent');
  f.data[activity].summary.emailCount = 1;
  f.data[calendar].items.push({ value: f.responseMarker });
  writeFileSync(f.threadFile, `${nextThread}\tnew coordinator\n${firstThread}\n`);
  const changed = await f.run();
  assert.equal(report(changed, 1).alert, 'sent');
  assert.equal(f.notices().length, 2);
  assert.deepEqual(f.notices().map(args => args[2]), [firstThread, nextThread]);
  assert.match(f.notices()[1][3], /calendar-reminders .*expected length <= 0, got 1/);
  assert.match(f.notices()[1][3], /recovered: activity-email/);
  assertPrivate(f, changed);
});

test('removing a failing check updates the coordinator without claiming it recovered', async t => {
  const f = await fixture(t);
  f.data[activity].summary.emailCount = 0;
  report(await f.run(), 1);
  f.config.checks.shift();
  f.save();
  assert.equal(report(await f.run(), 0).alert, 'sent');
  assert.equal(f.notices()[1][3], 'Production data canary is clear. All configured checks passed.');
  assert.ok(!Object.hasOwn(f.state(), 'activity-email'));
});

test('dry-run reports failures without creating or altering state or sending alerts', async t => {
  const f = await fixture(t);
  f.data[activity].summary.emailCount = 0;
  assert.equal(report(await f.run('--dry-run'), 1).alert, 'none');
  assert.ok(f.requests.length > 0);
  assert.equal(existsSync(f.stateFile), false);
  f.data[activity].summary.emailCount = 2;
  report(await f.run(), 0);
  const previous = readFileSync(f.stateFile);
  const inode = statSync(f.stateFile).ino;
  f.data[activity].summary.emailCount = 0;
  report(await f.run('--dry-run'), 1);
  assert.deepEqual(readFileSync(f.stateFile), previous);
  assert.equal(statSync(f.stateFile).ino, inode);
  assert.deepEqual(f.notices(), []);
});

test('no-alert records drift without sending and the next enabled run delivers it', async t => {
  const f = await fixture(t);
  f.data[activity].summary.emailCount = 0;
  assert.equal(report(await f.run('--no-alert'), 1).alert, 'none');
  assert.deepEqual(f.notices(), []);
  assert.equal(f.state()['activity-email'].status, 'fail');
  assert.equal(f.state()['activity-email'].alertedAt, null);
  assert.equal(report(await f.run(), 1).alert, 'sent');
  assert.equal(f.notices().length, 1);
});

test('delivery failures stay pending and suppress mock CLI stderr', async t => {
  const f = await fixture(t);
  f.data[activity].summary.emailCount = 0;
  writeFileSync(f.rejectSend, '');
  const attempt = await f.run();
  assert.equal(report(attempt, 1).alert, 'pending');
  assert.equal(f.state()['activity-email'].alertedAt, null);
  assertPrivate(f, attempt);
  unlinkSync(f.rejectSend);
  assert.equal(report(await f.run(), 1).alert, 'sent');
  assert.equal(f.notices().length, 1);

  f.data[activity].summary.emailCount = 1;
  writeFileSync(f.rejectSend, '');
  assert.equal(report(await f.run(), 1).alert, 'pending');
  assert.equal(f.state()['activity-email'].status, 'pass');
  assert.ok(f.state()['activity-email'].alertedAt);
  unlinkSync(f.rejectSend);
  assert.equal(report(await f.run(), 0).alert, 'sent');
  assert.equal(f.notices().length, 2);
  assert.match(f.notices()[1][3], /recovered: activity-email/);
});

test('an invalid line-one token never invokes the coordinator CLI', async t => {
  const f = await fixture(t);
  writeFileSync(f.threadFile, `--unsafe\n${firstThread}\n`);
  f.data[activity].summary.emailCount = 0;
  assert.equal(report(await f.run(), 1).alert, 'pending');
  assert.deepEqual(f.notices(), []);
  writeFileSync(f.threadFile, `${nextThread} trailing words\n`);
  assert.equal(report(await f.run(), 1).alert, 'sent');
  assert.equal(f.notices()[0][2], nextThread);
});

test('non-read HTTP methods are refused before any configured check runs', async t => {
  const f = await fixture(t);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'get', null]) {
    f.config.checks.at(-1).method = method;
    f.save();
    rejected(await f.run(), /method must be GET or HEAD/);
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.notices(), []);
  assert.equal(existsSync(f.stateFile), false);
});

test('HEAD and custom expected HTTP status work with empty assertions', async t => {
  const f = await fixture(t);
  f.config.checks = [{ id: 'probe', title: 'Status probe', path: '/probe', method: 'HEAD', expectStatus: 204, assertions: [] }];
  f.overrides.set('/probe', (_, response) => response.writeHead(204).end());
  f.save();
  assert.equal(report(await f.run(), 0).checks[0].status, 'pass');
  assert.deepEqual(f.requests.map(row => row.method), ['HEAD']);
  f.config.checks[0].assertions.push({ type: 'html_contains', text: 'marker' });
  f.save();
  rejected(await f.run(), /HEAD checks cannot contain body assertions/);
  assert.equal(f.requests.length, 1);
});

test('redirects stay unfollowed and report only their HTTP status', async t => {
  const f = await fixture(t);
  f.overrides.set('/', (_, response) => response.writeHead(302, { Location: '/redirected' }).end(f.responseMarker));
  const result = await f.run();
  assert.equal(report(result, 1).checks.at(-1).reason, 'HTTP 302');
  assert.ok(!f.requests.some(row => row.url === '/redirected'));
  assertPrivate(f, result);
});

test('origin overrides, insecure hosts, and credential-bearing base URLs are refused', async t => {
  const f = await fixture(t);
  const original = f.config.baseUrl;
  for (const path of ['//example.invalid', 'https://example.invalid/', '/\\example.invalid/', 'https:example.invalid']) {
    f.config.checks.at(-1).path = path;
    f.save();
    rejected(await f.run(), /path must be relative/);
  }
  f.config.checks.at(-1).path = '/';
  for (const url of ['http://example.invalid', 'http://localhost:80', original.replace('://', '://synthetic-user@')]) {
    f.config.baseUrl = url;
    f.save();
    rejected(await f.run(), /baseUrl must use HTTPS or loopback HTTP/);
  }
  assert.deepEqual(f.requests, []);
});

test('schema rejects unknown assertions, duplicate IDs, and invalid ratio parameters before HTTP', async t => {
  const f = await fixture(t);
  const check = f.config.checks.at(-1);
  const valid = check.assertions;
  for (const assertion of [
    { type: 'unsupported' },
    { type: 'json_max_zero_ratio', path: 'items', field: 'connections', limit: 0, maxRatio: 0.2 },
    { type: 'json_max_zero_ratio', path: 'items', field: 'connections', limit: 20, maxRatio: 1.1 },
  ]) {
    check.assertions = [assertion];
    f.save();
    rejected(await f.run(), /Invalid checks\[3\].assertions\[0\]/);
  }
  check.assertions = valid;
  check.id = f.config.checks[0].id;
  f.save();
  rejected(await f.run(), /unique check ID/);
  assert.deepEqual(f.requests, []);
});

test('mismatched status, malformed JSON, and raw HTML remain private', async t => {
  const f = await fixture(t);
  f.config.checks.at(-1).assertions[1].text = f.responseMarker;
  f.save();
  f.overrides.set(activity, (_, response) => response.writeHead(500).end(f.responseMarker));
  f.overrides.set(calendar, (_, response) => response.writeHead(200).end(`${f.responseMarker}-${f.secret}`));
  f.data['/'] += f.responseMarker;
  const result = await f.run();
  assert.deepEqual(report(result, 1).checks.map(row => row.reason), [
    'HTTP 500', null, 'response is not valid JSON', 'unexpected HTML marker present',
  ]);
  assertPrivate(f, result);
});

test('JSON equality, min array length, and missing HTML marker yield fixed reasons', async t => {
  const f = await fixture(t);
  f.data[activity].items = [];
  f.data[calendar].ok = f.responseMarker;
  f.data['/'] = `<main>${f.responseMarker}</main>`;
  const result = await f.run();
  assert.deepEqual(report(result, 1).checks.map(row => row.reason), [
    'expected length >= 1, got 0', null, 'JSON value did not match', 'required HTML marker missing',
  ]);
  assertPrivate(f, result);
});

test('ratio at its threshold passes and ignores entries past its sample limit', async t => {
  const f = await fixture(t);
  for (const item of f.data[relationships].items.slice(0, 4)) item.connections = 0;
  f.data[relationships].items.push(...Array(20).fill({ connections: 0 }));
  assert.equal(report(await f.run(), 0).checks[1].reason, null);
  f.data[relationships].items[4].connections = 0;
  assert.equal(report(await f.run(), 1).checks[1].reason, 'expected zero ratio <= 0.2, got 5/20');
});

test('missing or malformed values fail type checks without revealing response fields', async t => {
  const f = await fixture(t);
  f.data[activity].summary.emailCount = f.secret;
  f.data[relationships].items[0].connections = f.responseMarker;
  f.data[calendar].items = { raw: f.responseMarker };
  const result = await f.run();
  assert.deepEqual(report(result, 1).checks.map(row => row.reason), [
    'expected a JSON number', 'expected a numeric field in every sampled item', 'expected a JSON array', null,
  ]);
  assertPrivate(f, result);
  f.data[relationships].items = [];
  assert.equal(report(await f.run(), 1).checks[1].reason, 'expected a nonempty ratio sample');
});

test('authentication supports cookies and rejects a missing environment value privately', async t => {
  const f = await fixture(t);
  f.config.auth.headerName = 'Cookie';
  f.config.auth.prefix = 'synthetic_session=';
  f.save();
  const good = await f.run();
  report(good, 0);
  assert.ok(f.requests.every(row => row.headers.cookie === `synthetic_session=${f.secret}`));
  assertPrivate(f, good);
  f.config.auth.envVar = 'MISSING_TOKEN';
  f.save();
  const bad = await f.run();
  rejected(bad, /Cannot load a valid authentication header/);
  assert.equal(f.requests.length, f.config.checks.length);
  assertPrivate(f, bad);
});

test('request timeout is recorded as a sanitized check failure', async t => {
  const f = await fixture(t);
  f.config.timeoutMs = 100;
  f.config.checks = [f.config.checks[0]];
  f.save();
  f.overrides.set(activity, () => {});
  const result = await f.run();
  assert.equal(report(result, 1).checks[0].reason, 'HTTP request timed out');
  assertPrivate(f, result);
});

function gitFixture(f, name = 'synthetic repository') {
  const repo = join(f.dir, name);
  mkdirSync(repo);
  mkdirSync(join(repo, '.git'));
  return repo;
}

test('lexical config and missing state paths in a git repository are refused', async t => {
  const f = await fixture(t);
  const repo = gitFixture(f);
  const privateConfig = join(repo, 'canary.json');
  writeJson(privateConfig, f.config);
  rejected(await invoke(runner, ['--config', privateConfig, '--dry-run']), /--config inside a git repository/);
  rejected(await f.run('--state', join(repo, 'missing', 'state.json')), /--state inside a git repository/);
  assert.equal(existsSync(join(repo, 'missing')), false);
  const outwardConfig = join(repo, 'outward.json');
  symlinkSync(f.configFile, outwardConfig);
  rejected(await invoke(runner, ['--config', outwardConfig]), /--config inside a git repository/);
  assert.deepEqual(f.requests, []);
});

test('symlinked config, state, and nearest existing ancestors in git are refused', async t => {
  const f = await fixture(t);
  const repo = gitFixture(f);
  const realConfig = join(repo, 'canary.json');
  const realState = join(repo, 'state.json');
  writeJson(realConfig, f.config);
  writeJson(realState, { checks: {} });
  const configLink = join(f.dir, 'alias-config.json');
  const stateLink = join(f.dir, 'alias-state.json');
  const dirLink = join(f.dir, 'alias-dir');
  symlinkSync(realConfig, configLink);
  symlinkSync(realState, stateLink);
  symlinkSync(repo, dirLink);
  rejected(await invoke(runner, ['--config', configLink]), /--config inside a git repository/);
  rejected(await f.run('--state', stateLink), /--state inside a git repository/);
  rejected(await f.run('--state', join(dirLink, 'missing', 'nested', 'state.json'), '--dry-run'), /--state inside a git repository/);
  assert.deepEqual(readJson(realState), { checks: {} });
  assert.deepEqual(f.requests, []);
});

test('worktree and bare git repository markers are recognized', async t => {
  const f = await fixture(t);
  const worktree = join(f.dir, 'worktree');
  const bare = join(f.dir, 'bare');
  mkdirSync(worktree);
  writeFileSync(join(worktree, '.git'), 'gitdir: ../synthetic-worktree-metadata\n');
  mkdirSync(bare);
  mkdirSync(join(bare, 'objects'));
  mkdirSync(join(bare, 'refs'));
  writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
  for (const dir of [worktree, bare]) rejected(await f.run('--state', join(dir, 'canary-state.json')), /--state inside a git repository/);
  assert.deepEqual(f.requests, []);
});

test('allow-repo opens only the explicit synthetic override', async t => {
  const f = await fixture(t);
  const repo = gitFixture(f);
  const config = join(repo, 'canary.json');
  const state = join(repo, 'canary-state.json');
  writeJson(config, { ...f.config, auth: undefined, coordinatorThreadFile: undefined, t3Cli: undefined });
  const result = await invoke(runner, ['--config', config, '--state', state, '--allow-repo']);
  report(result, 0);
  assert.equal(statSync(state).mode & 0o777, 0o600);
  assert.equal(f.requests.length, f.config.checks.length);
});

test('private missing state directories are created and config cannot be overwritten by state', async t => {
  const f = await fixture(t);
  const state = join(f.dir, 'private', 'nested', 'state.json');
  rejected(await f.run('--state', f.configFile), /Config and state must be different files/);
  assert.deepEqual(f.requests, []);
  report(await f.run('--state', state), 0);
  assert.equal(statSync(dirname(state)).mode & 0o777, 0o700);
  assert.equal(statSync(state).mode & 0o777, 0o600);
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

function plist(content) {
  if (process.platform !== 'darwin') return readPlistXml(content);
  const lint = spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: content, encoding: 'utf8', timeout: 15000 });
  assert.equal(lint.status, 0, lint.error?.message ?? lint.stderr);
  const parsed = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: content, encoding: 'utf8', timeout: 15000 });
  assert.equal(parsed.status, 0, parsed.error?.message ?? parsed.stderr);
  const agent = JSON.parse(parsed.stdout);
  assert.deepEqual(readPlistXml(content), agent);
  return agent;
}

test('print-plist emits a valid macOS StartInterval agent with default settings', async t => {
  const f = await fixture(t);
  const run = await invoke(service, ['print-plist', '--config', f.configFile], { ...process.env, HOME: join(f.dir, 'bare-home'), AGENT_TOOLS_CONFIG: undefined });
  assert.equal(run.status, 0, run.stderr);
  const agent = plist(run.stdout);
  assert.equal(agent.Label, 'com.agent-skills.prod-canary');
  assert.deepEqual(agent.ProgramArguments, ['/opt/homebrew/bin/node', realpathSync(runner), '--config', f.configFile, '--state', f.stateFile]);
  assert.equal(agent.WorkingDirectory, f.dir);
  assert.deepEqual(agent.EnvironmentVariables, { HOME: join(f.dir, 'bare-home'), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' });
  assert.equal(agent.StartInterval, 1800);
  assert.equal(agent.ThrottleInterval, 2);
  assert.equal(agent.RunAtLoad, true);
  assert.ok(!Object.hasOwn(agent, 'KeepAlive'));
  assert.match(agent.StandardOutPath, /\/Library\/Logs\/prod-canary-default\.log$/);
  assert.equal(agent.StandardErrorPath, agent.StandardOutPath);
  assert.equal(existsSync(f.stateFile), false);
  assert.deepEqual(f.requests, []);
});

test('print-plist round trips XML escaping, custom interval, and slug', async t => {
  const f = await fixture(t);
  const path = join(f.dir, `config & < > ' ".json`);
  const toolsConfig = join(f.dir, 'agent-tools.json');
  writeFileSync(toolsConfig, JSON.stringify({ launchdPrefix: 'com.example' }));
  const run = await invoke(service, ['print-plist', '--config', path, '--name', 'synthetic-test', '--interval', '300'], { ...process.env, AGENT_TOOLS_CONFIG: toolsConfig });
  assert.equal(run.status, 0, run.stderr);
  const agent = plist(run.stdout);
  assert.equal(agent.ProgramArguments[3], path);
  assert.equal(agent.Label, 'com.example.prod-canary.synthetic-test');
  assert.equal(agent.StartInterval, 300);
  assert.match(agent.StandardOutPath, /\/Library\/Logs\/prod-canary-synthetic-test\.log$/);
});

test('service refuses repo paths, synthetic override, and intervals below 300 seconds', async t => {
  const f = await fixture(t);
  const repo = gitFixture(f);
  const link = join(f.dir, 'repo-alias');
  symlinkSync(repo, link);
  for (const args of [
    ['--config', join(repo, 'canary.json')],
    ['--config', join(link, 'canary.json')],
    ['--config', f.configFile, '--state', join(link, 'canary-state.json')],
  ]) {
    const result = await invoke(service, ['print-plist', ...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /inside a git repository/);
    assert.equal(result.stdout, '');
  }
  const badInterval = await invoke(service, ['print-plist', '--config', f.configFile, '--interval', '299']);
  assert.equal(badInterval.status, 1);
  assert.match(badInterval.stderr, /--interval must be an integer from 300/);
  const override = await invoke(service, ['print-plist', '--config', f.configFile, '--allow-repo']);
  assert.equal(override.status, 1);
});
