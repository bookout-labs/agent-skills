#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, parseEnv } from 'node:util';
import { loadAgentToolsConfig } from '../../../bin/config.ts';

// Default from prodCanary.configPath in $AGENT_TOOLS_CONFIG or ~/.config/agent-tools.json.
const DEFAULT_CONFIG = loadAgentToolsConfig().prodCanary.configPath;
const USAGE = 'Usage: node run-canary.mjs [--config <file>] [--state <file>] [--dry-run] [--no-alert] [--allow-repo]';
const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HTTP_HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim() !== '';
const label = value => nonempty(value) && value.length <= 120 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const propertyPath = value => nonempty(value) && value.split('.').every(nonempty);

class CanaryError extends Error {}

function requireValue(condition, message) {
  if (!condition) throw new CanaryError(message);
}

function from(dir, file) {
  return file.startsWith('~/') ? resolve(homedir(), file.slice(2)) : resolve(dir, file);
}

function entry(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function repoAbove(path) {
  for (let dir = path; ; dir = dirname(dir)) {
    if (entry(join(dir, '.git'))) return true;
    if (entry(join(dir, 'HEAD'))?.isFile() && entry(join(dir, 'objects'))?.isDirectory() && entry(join(dir, 'refs'))?.isDirectory()) return true;
    if (dir === dirname(dir)) return false;
  }
}

function privatePath(path, option, allowRepo) {
  try {
    const refuseRepo = candidate => requireValue(allowRepo || !repoAbove(candidate), `Refusing ${option} inside a git repository`);
    refuseRepo(path);
    let ancestor = path;
    while (!entry(ancestor)) ancestor = dirname(ancestor);
    const canonical = join(realpathSync(ancestor), relative(ancestor, path));
    refuseRepo(canonical);
    return canonical;
  } catch (error) {
    if (error instanceof CanaryError) throw error;
    throw new CanaryError(`Cannot resolve ${option} safely`);
  }
}

export function canaryPaths(config = DEFAULT_CONFIG, state, allowRepo = false) {
  requireValue(nonempty(config) && (state === undefined || nonempty(state)), 'Config and state paths must be nonempty');
  const configPath = from(process.cwd(), config);
  const statePath = state === undefined ? join(dirname(configPath), 'canary-state.json') : from(process.cwd(), state);
  const configFile = privatePath(configPath, '--config', allowRepo);
  const stateFile = privatePath(statePath, '--state', allowRepo);
  requireValue(configFile !== stateFile, 'Config and state must be different files');
  return { configFile, stateFile };
}

function jsonFile(file, description, missing = false) {
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (missing && error.code === 'ENOENT') return undefined;
    throw new CanaryError(`Cannot read ${description}`);
  }
  try {
    return JSON.parse(contents);
  } catch {
    throw new CanaryError(`Invalid JSON in ${description}`);
  }
}

function baseUrl(value) {
  requireValue(nonempty(value), 'Invalid config baseUrl');
  const url = URL.parse(value);
  requireValue(url && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) &&
    !url.username && !url.password && !url.search && !url.hash, 'baseUrl must use HTTPS or loopback HTTP without credentials, query, or fragment');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function checkUrl(path, base, at) {
  requireValue(nonempty(path) && path === path.trim() && !/[\\#\p{C}]/u.test(path) && !path.startsWith('//') &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path), `${at}.path must be relative to baseUrl`);
  const url = URL.parse(path, base);
  requireValue(url?.origin === base.origin, `${at}.path must stay on the configured origin`);
  return url;
}

function validateAssertion(assertion, at) {
  requireValue(object(assertion), `Invalid ${at}`);
  const { type, path, min, max, field, limit, maxRatio, text } = assertion;
  const jsonPath = propertyPath(path);
  let valid;
  switch (type) {
    case 'json_min_length': valid = jsonPath && integer(min, 0); break;
    case 'json_max_length': valid = jsonPath && integer(max, 0); break;
    case 'json_max_zero_ratio':
      valid = jsonPath && nonempty(field) && integer(limit, 1) && finite(maxRatio) && maxRatio >= 0 && maxRatio <= 1;
      break;
    case 'json_equals': valid = jsonPath && Object.hasOwn(assertion, 'value'); break;
    case 'json_min_number': valid = jsonPath && finite(min); break;
    case 'html_contains':
    case 'html_not_contains': valid = nonempty(text); break;
    default: valid = false;
  }
  requireValue(valid, `Invalid ${at} type or parameters`);
}

function loadConfig(file) {
  const config = jsonFile(file, 'config');
  requireValue(object(config) && label(config.name), 'Invalid config name');
  const base = baseUrl(config.baseUrl);
  const timeoutMs = config.timeoutMs === undefined ? 10000 : config.timeoutMs;
  requireValue(integer(timeoutMs, 1, 2147483647), 'timeoutMs must be a positive integer no greater than 2147483647');
  requireValue(Array.isArray(config.checks) && config.checks.length > 0, 'Config must contain at least one check');
  const ids = new Set();
  const checks = config.checks.map((check, index) => {
    const at = `checks[${index}]`;
    requireValue(object(check) && typeof check.id === 'string' && CHECK_ID.test(check.id) && !ids.has(check.id) && label(check.title),
      `${at} needs a unique check ID and a single-line title`);
    ids.add(check.id);
    const method = check.method === undefined ? 'GET' : check.method;
    requireValue(method === 'GET' || method === 'HEAD', `${at}.method must be GET or HEAD`);
    const expectStatus = check.expectStatus === undefined ? 200 : check.expectStatus;
    requireValue(integer(expectStatus, 200, 599), `Invalid ${at}.expectStatus`);
    requireValue(Array.isArray(check.assertions), `${at}.assertions must be an array`);
    requireValue(method !== 'HEAD' || check.assertions.length === 0, `${at} HEAD checks cannot contain body assertions`);
    check.assertions.forEach((assertion, i) => validateAssertion(assertion, `${at}.assertions[${i}]`));
    return { ...check, url: checkUrl(check.path, base, at), method, expectStatus };
  });
  const resolveFile = (value, name) => {
    requireValue(nonempty(value) && !value.includes('\0'), `Invalid ${name} path`);
    return from(dirname(file), value);
  };
  const coordinatorFile = config.coordinatorThreadFile === undefined ? null : resolveFile(config.coordinatorThreadFile, 'coordinatorThreadFile');
  const t3Cli = resolveFile(config.t3Cli === undefined ? '~/.local/bin/t3' : config.t3Cli, 't3Cli');
  let authFile = null;
  if (config.auth !== undefined) {
    const auth = config.auth;
    requireValue(object(auth) && typeof auth.headerName === 'string' && HTTP_HEADER.test(auth.headerName) &&
      typeof auth.envVar === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(auth.envVar) &&
      (auth.prefix === undefined || typeof auth.prefix === 'string'), 'Invalid auth configuration');
    authFile = resolveFile(auth.envFile, 'auth.envFile');
  }
  return { name: config.name, timeoutMs, checks, coordinatorFile, t3Cli, auth: config.auth, authFile };
}

function authHeaders(config) {
  if (!config.auth) return undefined;
  const { envVar, headerName, prefix = '' } = config.auth;
  let secret;
  let headers;
  try {
    const env = parseEnv(readFileSync(config.authFile, 'utf8'));
    secret = Object.hasOwn(env, envVar) && env[envVar];
    if (!nonempty(secret) || /[\r\n\0]/.test(secret)) throw new Error();
    headers = new Headers([[headerName, prefix + secret]]);
  } catch {
    throw new CanaryError('Cannot load a valid authentication header from auth.envFile');
  }
  requireValue(!config.name.includes(secret) && config.checks.every(({ id, title }) => !id.includes(secret) && !title.includes(secret)),
    'Authentication value appears in a canary name, check ID, or title');
  return headers;
}

function valueAt(json, path) {
  let value = json;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function failure(assertion, body, json) {
  const { type, path, min, max, field, limit, maxRatio, value, text } = assertion;
  if (type === 'html_contains') return body.includes(text) ? null : 'required HTML marker missing';
  if (type === 'html_not_contains') return body.includes(text) ? 'unexpected HTML marker present' : null;
  const actual = valueAt(json, path);
  if (type === 'json_equals') return isDeepStrictEqual(actual, value) ? null : 'JSON value did not match';
  if (type === 'json_min_number') {
    if (!finite(actual)) return 'expected a JSON number';
    if (actual >= min) return null;
    return actual === 0 ? `expected >= ${min}, got 0` : `expected >= ${min}, got a smaller number`;
  }
  if (!Array.isArray(actual)) return 'expected a JSON array';
  if (type === 'json_min_length') return actual.length < min ? `expected length >= ${min}, got ${actual.length}` : null;
  if (type === 'json_max_length') return actual.length > max ? `expected length <= ${max}, got ${actual.length}` : null;
  const sample = actual.slice(0, limit);
  if (sample.length === 0) return 'expected a nonempty ratio sample';
  let zeros = 0;
  for (const item of sample) {
    if (!object(item) || !Object.hasOwn(item, field) || !finite(item[field])) return 'expected a numeric field in every sampled item';
    if (item[field] === 0) zeros++;
  }
  return zeros / sample.length > maxRatio ? `expected zero ratio <= ${maxRatio}, got ${zeros}/${sample.length}` : null;
}

async function checkFailure(check, headers, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(check.url, { method: check.method, headers, redirect: 'manual', signal });
  } catch {
    return signal.aborted ? 'HTTP request timed out' : 'HTTP request failed';
  }
  if (response.status !== check.expectStatus || check.assertions.length === 0) {
    await response.body?.cancel().catch(() => {});
    return response.status === check.expectStatus ? null : `HTTP ${response.status}`;
  }
  let body;
  try {
    body = await response.text();
  } catch {
    return signal.aborted ? 'HTTP request timed out' : 'HTTP response read failed';
  }
  let json;
  if (check.assertions.some(({ type }) => type.startsWith('json_'))) {
    try {
      json = JSON.parse(body);
    } catch {
      return 'response is not valid JSON';
    }
  }
  for (const assertion of check.assertions) {
    const reason = failure(assertion, body, json);
    if (reason) return reason;
  }
  return null;
}

function loadState(file) {
  const saved = jsonFile(file, 'state', true);
  if (saved === undefined) return new Map();
  requireValue(object(saved) && object(saved.checks), 'Invalid state structure');
  return new Map(Object.entries(saved.checks).map(([id, row]) => {
    requireValue(CHECK_ID.test(id) && object(row) && ['pass', 'fail'].includes(row.status) &&
      typeof row.lastCheckedAt === 'string' && TIMESTAMP.test(row.lastCheckedAt) &&
      integer(row.consecutiveFailures, 0) &&
      (row.alertedAt === null || (typeof row.alertedAt === 'string' && TIMESTAMP.test(row.alertedAt))), 'Invalid check in state');
    const { status, lastCheckedAt, consecutiveFailures, alertedAt } = row;
    return [id, { status, lastCheckedAt, consecutiveFailures, lastFailureReason: null, alertedAt }];
  }));
}

export function writePrivateFile(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function saveState(file, checks, allowRepo) {
  try {
    requireValue(privatePath(file, '--state', allowRepo) === file, 'State path changed during the canary run');
    writePrivateFile(file, JSON.stringify({ checks: Object.fromEntries(checks) }, null, 2) + '\n');
  } catch (error) {
    if (error instanceof CanaryError) throw error;
    throw new CanaryError('Cannot write canary state');
  }
}

function coordinatorThread(file) {
  if (!file) return null;
  try {
    const firstLine = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0];
    const id = firstLine.trim().split(/\s+/, 1)[0];
    return THREAD_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function sendAlert(t3Cli, thread, failed, recovered) {
  const checkLabel = ({ id, title }) => `${id} (${title})`;
  const drift = failed.length ? ['Production data canary drift', ...failed.map(row => `- ${checkLabel(row)}: ${row.reason}`)] : [];
  const recovery = recovered.length ? [`Production data canary recovered: ${recovered.map(checkLabel).join(', ')}.`] : [];
  const message = [...drift, ...recovery].join('\n') || 'Production data canary is clear. All configured checks passed.';
  try {
    execFileSync(t3Cli, ['thread', 'send', thread, message], { stdio: 'ignore', timeout: 15000, killSignal: 'SIGKILL' });
    return true;
  } catch {
    return false;
  }
}

function updateState(results, prior, options) {
  const { stateFile, allowRepo, noAlert, config, thread } = options;
  const failed = results.filter(({ status }) => status === 'fail');
  const delivered = new Set([...prior].filter(([, row]) => row.alertedAt).map(([id]) => id));
  const changed = failed.length !== delivered.size || failed.some(({ id }) => !delivered.has(id));
  const next = new Map(results.map(({ id, status, reason, checkedAt }) => {
    const old = prior.get(id);
    const consecutiveFailures = status === 'fail' ? Math.min(Number.MAX_SAFE_INTEGER, (old?.consecutiveFailures ?? 0) + 1) : 0;
    return [id, { status, lastCheckedAt: checkedAt, consecutiveFailures, lastFailureReason: reason, alertedAt: old?.alertedAt ?? null }];
  }));
  for (const id of delivered) {
    if (!next.has(id)) next.set(id, prior.get(id));
  }
  saveState(stateFile, next, allowRepo);
  if (noAlert || !config.coordinatorFile || !changed) return 'none';
  const recovered = results.filter(({ id, status }) => status === 'pass' && delivered.has(id));
  if (!thread || !sendAlert(config.t3Cli, thread, failed, recovered)) return 'pending';
  const alertedAt = new Date().toISOString();
  const confirmed = new Map(results.map(({ id, status }) => [id, {
    ...next.get(id), alertedAt: status === 'fail' ? (prior.get(id)?.alertedAt ?? alertedAt) : null,
  }]));
  saveState(stateFile, confirmed, allowRepo);
  return 'sent';
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      config: { type: 'string' }, state: { type: 'string' }, 'allow-repo': { type: 'boolean' },
      'dry-run': { type: 'boolean' }, 'no-alert': { type: 'boolean' },
    } }));
  } catch {
    throw new CanaryError(USAGE);
  }
  const allowRepo = values['allow-repo'];
  const { configFile, stateFile } = canaryPaths(values.config, values.state, allowRepo);
  const config = loadConfig(configFile);
  for (const file of [config.authFile, config.coordinatorFile, config.t3Cli]) {
    if (file && entry(file)) requireValue(realpathSync(file) !== stateFile, 'State must be separate from canary inputs');
    if (file) requireValue(file !== stateFile, 'State must be separate from canary inputs');
  }
  const headers = authHeaders(config);
  const dry = values['dry-run'];
  const noAlert = values['no-alert'];
  const prior = dry ? null : loadState(stateFile);
  const thread = dry || noAlert ? null : coordinatorThread(config.coordinatorFile);
  const results = [];
  for (const check of config.checks) {
    const reason = await checkFailure(check, headers, config.timeoutMs);
    results.push({ id: check.id, title: check.title, status: reason ? 'fail' : 'pass', reason, checkedAt: new Date().toISOString() });
  }
  const alert = dry ? 'none' : updateState(results, prior, { stateFile, allowRepo, noAlert, config, thread });
  const ok = results.every(({ status }) => status === 'pass');
  console.log(JSON.stringify({ name: config.name, ok, alert, checks: results }));
  process.exitCode = ok && alert !== 'pending' ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(`prod-canary: ${error instanceof CanaryError ? error.message : 'Unexpected canary error'}`);
    process.exitCode = 2;
  }
}
