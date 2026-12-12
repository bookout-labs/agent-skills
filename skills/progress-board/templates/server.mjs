import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { watch } from 'node:fs';
import { open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { blueprintSlug, isIsoTime, sameCommit } from './board-model.mjs';

const exec = promisify(execFile);
const root = await realpath(dirname(fileURLToPath(import.meta.url)));
const htmlPath = join(root, 'index.html');
const assets = new Set(['board.css', 'board.js', 'board-model.mjs']);
const uiFiles = ['index.html', ...assets].map(name => join(root, name));
const statePath = join(root, 'state.json');
const configPath = join(root, 'config.json');
const guidePath = join(root, 'how-it-works.json');
const ownerRepliesPath = join(root, 'owner-replies.json');
const minimumUiVersion = 8;
// The verifier's temporary server is a read-only view of the saved board.
const offline = process.env.DASHBOARD_OFFLINE === '1';
const port = Number(process.env.DASHBOARD_PORT || ((await readConfig()).port ?? 4718));
const localHosts = new Set();
const routes = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/board.css': ['board.css', 'text/css; charset=utf-8'],
  '/board.js': ['board.js', 'text/javascript; charset=utf-8'],
  '/api/state': ['state.json', 'application/json; charset=utf-8'],
  '/board-contract.json': ['board-contract.json', 'application/json; charset=utf-8'],
  '/how-it-works.json': ['how-it-works.json', 'application/json; charset=utf-8'],
  '/board-model.mjs': ['board-model.mjs', 'text/javascript; charset=utf-8'],
};

const blueprintTypes = {
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mmd': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};
const blueprintSegment = /^[a-z0-9][a-z0-9._-]*$/i;
const blueprintData = /<script\b(?=[^>]*\sid=["'](?:blueprint-data|blueprint)["'])(?=[^>]*\stype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script\s*>/i;
const htmlAttribute = value => String(value).replace(/[&<>"']/g,
  char => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[char]));

async function readOptional(file, fallback) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function readConfig() {
  return JSON.parse(await readOptional(configPath, '{}')) ?? {};
}

// The newest of the page's files: a change to any of them makes open boards reload.
async function uiMtime() {
  return Math.max(...await Promise.all(uiFiles.map(optionalMtime)));
}

const runtimeVersion = await readOptional(join(root, 'board-contract.json'), '{}')
  .then(raw => JSON.parse(raw)?.runtime?.version).catch(() => undefined);

async function optionalMtime(file) {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

function blueprints(config) {
  return (Array.isArray(config.blueprints) ? config.blueprints : []).filter(
    mount => typeof mount?.slug === 'string' && blueprintSlug.test(mount.slug) &&
      typeof mount.dir === 'string' && mount.dir.length > 0);
}

function githubOwners(config) {
  const owners = Array.isArray(config.allowedGithubOwners) ? config.allowedGithubOwners : [config.githubOwner];
  return owners.filter(owner => typeof owner === 'string' && /^[a-z0-9-]+$/i.test(owner));
}

const positiveSeconds = value => Number.isFinite(value) && value > 0 ? value : undefined;

function safePublishedDocsUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch {}
}

function liveSyncOptions(config) {
  const live = config.liveSync;
  if (offline || config.snapshotAt || !live || typeof live !== 'object' || live.enabled === false) return null;
  const owner = /^[a-z0-9-]+$/i.test(config.githubOwner ?? '') ? config.githubOwner : null;
  const repo = /^(?!\.{1,2}$)[\w.-]+$/.test(config.githubRepo ?? '') ? config.githubRepo : null;
  return {
    releaseUrl: safePublishedDocsUrl(live.releaseUrl),
    fileLeasesPath: typeof live.fileLeasesPath === 'string' && live.fileLeasesPath.trim() ? resolve(root, live.fileLeasesPath) : undefined,
    repo: live.github !== false && owner && repo ? `${owner}/${repo}` : undefined,
    cacheMs: (positiveSeconds(live.cacheSeconds) ?? 60) * 1000,
    t3: live.t3?.enabled === true ? {
      cli: t3Cli(config),
      projectId: live.t3.projectId,
    } : undefined,
  };
}

const t3Cli = config => config.liveSync?.t3?.cli || process.env.DASHBOARD_T3_CLI || join(homedir(), '.local/bin/t3');

const commitPattern = /^[a-f0-9]{7,40}$/i;
async function readRelease(url, repo) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000), headers: { Accept: 'application/json' } });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const body = await response.json();
  const commit = [body.source_commit, body.commit, body.sha].find(value => typeof value === 'string' && commitPattern.test(value));
  if (!commit) throw Error('No commit in the release check');
  const deployedAt = [body.provider_version_created_at, body.deployed_at, body.created_at].find(value => Number.isFinite(Date.parse(value)));
  return { ok: true, commit, deployedAt, environment: typeof body.environment === 'string' ? body.environment : undefined,
    commitUrl: repo ? `https://github.com/${repo}/commit/${commit}` : undefined };
}

function checkSummary(rollup) {
  const checks = { passed: 0, failed: 0, pending: 0, total: 0 };
  for (const check of rollup ?? []) {
    const result = check.conclusion || check.state;
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(result)) checks.passed++;
    else if (['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].includes(result)) checks.failed++;
    else checks.pending++;
    checks.total++;
  }
  return checks;
}

async function readPulls(repo) {
  const { stdout } = await exec('gh', ['pr', 'list', '--repo', repo, '--state', 'all', '--limit', '25',
    '--json', 'number,title,state,url,headRefOid,mergeCommit,mergedAt,isDraft,reviewDecision,closingIssuesReferences,statusCheckRollup,updatedAt'],
    // Twenty-five pull requests with their checks take several seconds and hundreds of kilobytes. The page never waits on this
    // read, so it gets room to finish instead of being reported as unreadable.
    { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw Error('Unexpected pull request list');
  const base = `https://github.com/${repo}/`.toLowerCase();
  return { items: rows.filter(row => Number.isSafeInteger(row?.number) && row.number > 0 &&
      row.url?.toLowerCase() === base + 'pull/' + row.number).map(row => ({
    number: row.number, title: String(row.title ?? ''), state: row.state, url: row.url,
    headRefOid: commitPattern.test(row.headRefOid) ? row.headRefOid : undefined,
    mergedAt: row.mergedAt || undefined, updatedAt: row.updatedAt || undefined,
    mergeCommit: commitPattern.test(row.mergeCommit?.oid) ? row.mergeCommit.oid : undefined,
    isDraft: row.isDraft === true, reviewDecision: row.reviewDecision || undefined,
    closingIssuesReferences: (row.closingIssuesReferences ?? []).filter(issue => Number.isSafeInteger(issue?.number) &&
      issue.url?.toLowerCase() === base + 'issues/' + issue.number).map(({ number }) => ({ number })),
    checks: checkSummary(row.statusCheckRollup),
  })) };
}

const threadStatuses = new Map([
  ...['running', 'starting', 'queued', 'waiting'].map(status => [status, 'building']),
  ['completed', 'done'],
  ...['failed', 'cancelled', 'interrupted', 'rolled_back'].map(status => [status, 'blocked']),
  ['idle', 'pending'],
]);
const threadToken = /^[a-z0-9][a-z0-9_.:%-]{0,511}$/i;

function validLineageId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 200 &&
    !/[^A-Za-z0-9:._@/-]/.test(id) && !id.includes('..') &&
    id.split('/').every(part => part && part !== '.');
}

// A worker transcript can quote secrets; the session viewer never shows them.
function redactLineageText(value) {
  return (typeof value === 'string' ? value : '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, '[redacted]')
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*["']?\s*[:=][^\r\n]*/gi, '[redacted]')
    .replace(/\bBearer[ \t]+[^\s"'`,;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AIza)[\w-]+/g, '[redacted]')
    .replace(/(?:--[\w-]*(?:password|secret|token|credential|api[_-]?key)[\w-]*\s+|\b[\w-]*(?:password|secret|token|credential|api[_-]?key)[\w-]*["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;"']+)/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\/\s@:]+:[^\s/@]+@/gi, '$1[redacted]@');
}

function lineageEvent(seq, kind, title, detail, ts) {
  const at = Number.isFinite(Date.parse(ts)) ? new Date(ts).toISOString() : null;
  return { seq, kind, title: redactLineageText(title).trim().slice(0, 140),
    detail: redactLineageText(detail).trim().slice(0, 8000), ...(at ? { ts: at } : {}) };
}

function validThreadSessionId(id) {
  if (!threadToken.test(id ?? '')) return false;
  try {
    let decoded = id;
    while (decoded.includes('%')) decoded = decodeURIComponent(decoded);
    return validLineageId(decoded);
  } catch {
    return false;
  }
}

const t3Command = async (cli, args, timeout = 2800) => JSON.parse((await exec(cli, ['thread', ...args, '--json'], {
  timeout, maxBuffer: 64 * 1024 * 1024,
})).stdout);
const t3ListTimeout = 20_000;
const workerLimit = 10;

const threadSessionCache = new Map();
const threadSessionLimit = 100;

function threadShowText(stdout, id) {
  const [title, header, ...body] = stdout.trim().split(/\r?\n/);
  const [threadId, status, model] = (header ?? '').trim().split(/\s+/);
  if (threadId !== id || !status) return null;
  const parts = body.join('\n').split(/^\[(assistant|user|system|tool)\][ \t]*$/m);
  const messages = [];
  for (let i = 1; i < parts.length; i += 2) messages.push({ role: parts[i], text: parts[i + 1].trim() });
  return { thread: { threadId, title, status, model }, messages };
}

async function readThreadSession(cli, id) {
  const args = ['show', id, '--messages', String(threadSessionLimit)];
  try {
    const data = await t3Command(cli, args);
    if (!data?.error && data?.thread?.threadId === id) return data;
    if (data?.error) return null;
  } catch {
    // Older CLI builds may only print text for thread show.
  }
  return threadShowText((await exec(cli, ['thread', ...args], { timeout: 1800, maxBuffer: 3 * 1024 * 1024 })).stdout, id);
}

function threadSessionData(data, previous) {
  const { thread, messages, events } = data;
  const status = redactLineageText(thread.status).trim() || 'unknown';
  const meta = {
    title: redactLineageText(thread.title).replace(/\s+/g, ' ').trim().slice(0, 140) || 'Worker thread',
    model: redactLineageText(thread.model).slice(0, 80) || null,
    status,
    updatedAt: Number.isFinite(Date.parse(thread.updatedAt)) ? new Date(thread.updatedAt).toISOString() : null,
  };
  const rows = (Array.isArray(events) ? events : Array.isArray(messages) ? messages : []).flatMap(item => {
    const detail = item?.text ?? item?.detail ?? item?.content;
    if (typeof detail !== 'string' || !detail.trim()) return [];
    const role = item.role;
    const allowed = ['thinking', 'tool', 'command', 'message', 'result', 'status'];
    const kind = allowed.includes(item.kind) ? item.kind : role === 'tool' ? 'tool' : role === 'system' ? 'status' : 'message';
    const title = typeof item.title === 'string' ? item.title : ({ assistant: 'Assistant', user: 'User', system: 'System', tool: 'Tool' })[role] ?? 'Message';
    const fingerprint = createHash('sha256').update(JSON.stringify([role, item.runId, kind, title, detail])).digest('hex');
    return [{ fingerprint, event: lineageEvent(0, kind, title, detail, item.timestamp ?? item.updatedAt ?? item.ts) }];
  });
  const earlier = previous?.rows ?? [];
  let overlap = Math.min(earlier.length, rows.length);
  while (overlap > 0 && !rows.slice(0, overlap).every((row, index) => row.fingerprint === earlier[earlier.length - overlap + index].fingerprint)) overlap--;
  const start = (previous?.nextOffset ?? 0) - overlap;
  rows.forEach(({ event }, index) => { event.seq = start + index; });
  return { rows, nextOffset: start + rows.length, meta,
    running: !thread.archived && !thread.settled && threadStatuses.get(status) === 'building' };
}

async function cachedThreadSession(cli, id) {
  const key = JSON.stringify([cli, id]);
  let cache = threadSessionCache.get(key);
  if (cache?.pending) return cache.pending;
  if (cache && Date.now() - cache.at < 3000) return cache.value;
  cache ??= { at: 0 };
  threadSessionCache.delete(key);
  threadSessionCache.set(key, cache);
  if (threadSessionCache.size > 32) threadSessionCache.delete(threadSessionCache.keys().next().value);
  cache.pending = readThreadSession(cli, id).then(data => {
    if (!data) return { ok: false, error: 'not_found' };
    cache.previous = threadSessionData(data, cache.previous);
    return cache.previous;
  }).catch(() => ({ ok: false, error: 'unavailable' })).then(value => {
    cache.value = value;
    cache.at = Date.now();
    cache.pending = null;
    return value;
  });
  return cache.pending;
}

function threadText(value) {
  if (typeof value !== 'string') return '';
  // Keep short prose and discard lines with common credential or contact markers.
  const cleaned = value.replace(/```[\s\S]*?(?:```|$)/g, ' ').split(/\r?\n/)
    .filter(line => !/-----BEGIN |(?:secret|password|token|credential|api[ _-]?key|authorization)\s*[:=]|\b(?:ghp_|github_pat_|sk-|xox[baprs]-)|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b/i.test(line))
    .map(line => line.replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/(?:https?:\/\/|(?:~|\.{1,2})?\/|\b[A-Z]:\\)[^\s`<>"']+|\b(?:[\w.-]+\/)+[\w.-]+|\b[a-f0-9]{7,64}\b/gi, ' ')
      .replace(/^[\s#>*-]+|[`*_]/g, '').replace(/\s+/g, ' ').trim())
    .find(line => /[a-z]{2}/i.test(line)) ?? '';
  return cleaned.length <= 140 ? cleaned : cleaned.slice(0, 139).replace(/\s+\S*$/, '').trimEnd() + '…';
}

function trackedThreadIds(state) {
  return [...new Set((state.fleet ?? []).map(worker => worker.threadId)
    .filter(id => typeof id === 'string' && threadToken.test(id)))].sort();
}

// Current T3 names a thread's delegated workers on the thread itself; older builds list them as project threads.
const delegatedWorkers = thread => (thread?.pendingBackgroundTasks ?? []).filter(task =>
  task?.kind === 'subagent' && typeof task.childThreadId === 'string' && threadToken.test(task.childThreadId));

function threadPulls(thread) {
  return (Array.isArray(thread.pullRequests) ? thread.pullRequests : []).flatMap(pull => {
    const url = typeof pull?.url === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/i.test(pull.url) ? pull.url : null;
    return url && Number.isSafeInteger(pull.number) ? [{ number: pull.number, url }] : [];
  }).slice(-3);
}

async function readThreads({ cli, projectId }, ids, coordinatorId) {
  // A background read: a busy machine gets time to answer before a worker is reported as unreadable.
  const show = (id, count) => t3Command(cli, ['show', id, '--messages', String(count)], 6000).then(result => {
    if (result?.error || result?.thread?.threadId !== id) throw Error('T3 thread unavailable');
    return result;
  });
  const tracked = new Map(ids.map(id => [id, show(id, 8).catch(() => null)]));
  const active = thread => thread && !thread.archived && !thread.settled && threadStatuses.get(thread.status) === 'building';
  let discoveryOk;
  let coordinator;
  if (coordinatorId || projectId) {
    try {
      const lead = coordinatorId ? (await show(coordinatorId, 0)).thread : null;
      if (lead) {
        coordinator = { status: threadStatuses.get(lead.status) ?? 'pending',
          model: typeof lead.model === 'string' && /^[\w./:-]{1,80}$/.test(lead.model) ? lead.model : null,
          updatedAt: Number.isFinite(Date.parse(lead.updatedAt)) ? lead.updatedAt : null, settled: lead.settled === true };
      }
      if (Array.isArray(lead?.pendingBackgroundTasks)) {
        // Two levels: the coordinator's workers, then the workers those have started.
        let wave = delegatedWorkers(lead);
        for (let depth = 0; depth < 2 && wave.length; depth++) {
          const started = [];
          for (const task of wave) {
            if (tracked.size >= workerLimit) break;
            if (tracked.has(task.childThreadId)) continue;
            const fallback = { thread: { threadId: task.childThreadId, title: task.description, status: 'running' } };
            const result = show(task.childThreadId, 8).catch(() => fallback).then(found =>
              active(found.thread) ? { ...found, discovered: true, description: task.description } : null);
            tracked.set(task.childThreadId, result);
            started.push(result);
          }
          wave = (await Promise.all(started)).flatMap(result => result ? delegatedWorkers(result.thread) : []);
        }
      } else {
        const project = projectId || lead?.projectId;
        if (!project) throw Error('No T3 project');
        const rows = await t3Command(cli, ['list', '--project', project], t3ListTimeout);
        if (!Array.isArray(rows)) throw Error('Unexpected T3 thread list');
        const activeInProject = thread => active(thread) && (!thread.projectId || thread.projectId === project);
        const children = rows.filter(row => activeInProject(row) && row.relationshipToParent === 'subagent' && row.parentThreadId &&
          typeof row.threadId === 'string' && threadToken.test(row.threadId));
        if (coordinatorId) children.sort((a, b) => Number(b.parentThreadId === coordinatorId) - Number(a.parentThreadId === coordinatorId));
        for (const row of children) {
          if (tracked.size >= workerLimit) break;
          if (tracked.has(row.threadId)) continue;
          tracked.set(row.threadId, show(row.threadId, 8).catch(() => ({ thread: row })).then(result =>
            activeInProject(result.thread) ? { ...result, discovered: true } : null));
        }
      }
      discoveryOk = true;
    } catch {
      discoveryOk = false;
    }
  }
  const read = await Promise.all([...tracked].map(async ([id, result]) => [id, await result]));
  const results = read.map(([, result]) => result).filter(Boolean);
  // Only a thread the board was told to track counts as missing; a discovered worker that has since finished does not.
  const unread = read.some(([id, result]) => !result && ids.includes(id));
  if (!results.length && discoveryOk !== true && (ids.length || discoveryOk === false)) throw Error('T3 unavailable');
  const items = results.flatMap(({ thread, messages, discovered, description }) => {
    const status = threadStatuses.get(thread.status);
    if (!status) return [];
    const latest = messages?.findLast(message => message.role === 'assistant' && typeof message.text === 'string');
    const pulls = threadPulls(thread);
    return [{
      threadId: thread.threadId,
      title: threadText(thread.title) || threadText(description) || 'Worker thread',
      status,
      model: typeof thread.model === 'string' && /^[\w./:-]{1,80}$/.test(thread.model) ? thread.model : null,
      updatedAt: Number.isFinite(Date.parse(thread.updatedAt)) ? thread.updatedAt : null,
      ...(Number.isFinite(Date.parse(thread.createdAt)) ? { startedAt: thread.createdAt } : {}),
      lastUpdate: threadText(latest?.text),
      ...(pulls.length ? { pulls } : {}),
      ...(discovered ? { discovered: true } : {}),
    }];
  });
  return { items, discoveryOk, ...(coordinator ? { coordinator } : {}), ...(unread ? { partial: true } : {}) };
}

async function readLeases(file) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  const leases = Array.isArray(data?.leases) ? data.leases : [];
  return { ok: true, updatedAt: data?.updated_at, items: leases.filter(lease => typeof lease?.glob === 'string').map(lease => ({
    glob: lease.glob, seat: typeof lease.seat === 'string' ? lease.seat : undefined, repo: typeof lease.repo === 'string' ? lease.repo : undefined,
    issue: Number.isSafeInteger(lease.issue) ? lease.issue : undefined, note: typeof lease.note === 'string' ? lease.note : undefined,
    claimedAt: lease.claimed_at,
  })) };
}

const liveCache = new Map();
const firstReadWaitMs = 6000;
const laterReadWaitMs = 1500;
// One reading per source per cache window. A slow source never holds the board: the caller gets the last reading
// (or "still checking" on the first read) after a short wait, and the new reading is published when it lands.
function cachedSource(name, key, cacheMs, read) {
  if (!key) {
    liveCache.delete(name);
    return;
  }
  let cache = liveCache.get(name);
  if (cache?.key !== key) {
    cache = { key, at: 0 };
    liveCache.set(name, cache);
  }
  if (cache.value && Date.now() - cache.at < cacheMs) return cache.value;
  cache.pending ??= Promise.resolve().then(read).then(data => {
    cache.good = { ...data, ok: true, checkedAt: new Date().toISOString() };
    return cache.good;
  }, () => cache.good ? { ...cache.good, stale: true } : { ok: false }).then(value => {
    cache.at = Date.now();
    cache.value = value;
    cache.pending = null;
    if (cache.late) debounceEvent('live', refreshLive);
    cache.late = false;
    return value;
  });
  const pending = cache.pending;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      cache.late = true;
      resolve(cache.value ?? { ok: false, pending: true });
    }, cache.value ? laterReadWaitMs : firstReadWaitMs);
    pending.then(value => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

async function liveSnapshot(config) {
  const options = liveSyncOptions(config);
  if (!options) {
    liveCache.clear();
    return JSON.stringify({ enabled: false });
  }
  const { releaseUrl, repo, fileLeasesPath, t3, cacheMs } = options;
  const ids = t3 ? await readOptional(statePath, '{}').then(raw => trackedThreadIds(JSON.parse(raw) ?? {})).catch(() => []) : [];
  const coordinatorId = t3 && await resolveCoordinatorThreadId(config);
  const [release, pulls, leases, threads] = await Promise.all([
    cachedSource('release', releaseUrl && JSON.stringify([releaseUrl, repo]), cacheMs, () => readRelease(releaseUrl, repo)),
    cachedSource('pulls', repo, cacheMs, () => readPulls(repo)),
    fileLeasesPath ? readLeases(fileLeasesPath).catch(() => ({ ok: false })) : undefined,
    cachedSource('threads', t3 && JSON.stringify([t3, coordinatorId, ids]), cacheMs, () => readThreads(t3, ids, coordinatorId)),
  ]);
  const merged = release?.ok && pulls?.ok ? pulls.items.find(pull => pull.state === 'MERGED' &&
    [pull.mergeCommit, pull.headRefOid].some(commit => sameCommit(commit, release.commit))) : undefined;
  const checkedAt = [release?.checkedAt, pulls?.checkedAt, threads?.checkedAt, leases?.updatedAt]
    .filter(value => Number.isFinite(Date.parse(value))).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  // Pull requests merged after the running release was built: what production does not have yet.
  const deployed = Date.parse(release?.deployedAt);
  const mergedSince = release?.ok && pulls?.ok && Number.isFinite(deployed) ? pulls.items.filter(pull => pull !== merged &&
    pull.state === 'MERGED' && Date.parse(pull.mergedAt) > deployed).map(({ number, url, title }) => ({ number, url, title })) : undefined;
  return JSON.stringify({ enabled: true, checkedAt, release: release?.ok ? { ...release,
    ...(merged ? { matchesPull: { number: merged.number, url: merged.url } } : {}),
    ...(mergedSince ? { mergedSince } : {}) } : release, pulls, leases, threads });
}

async function serveLiveSync(req, res) {
  if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
  if (!isLocalDashboardRequest(req)) return res.writeHead(403).end();
  const data = await readConfig().then(liveSnapshot).catch(() => JSON.stringify({ enabled: false }));
  return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(data);
}

function publicConfig(config) {
  const { projectName, title, storagePrefix, githubOwner, githubRepo, dag, timelineLanes } = config;
  return {
    projectName, title, storagePrefix, githubOwner, githubRepo,
    snapshotAt: isIsoTime(config.snapshotAt) ? config.snapshotAt : undefined,
    ciTargetSeconds: positiveSeconds(config.ciTargetSeconds),
    ciCapSeconds: positiveSeconds(config.ciCapSeconds),
    publishedDocsUrl: safePublishedDocsUrl(config.publishedDocsUrl),
    blueprints: blueprints(config).map(({slug, label, publishedDocsUrl}) =>
      ({slug, label: label || slug, publishedDocsUrl: safePublishedDocsUrl(publishedDocsUrl)})),
    dag: dag && {
      nodes: Array.isArray(dag.nodes) ? dag.nodes.map(({id, batch, label, short, wide, narrow, progress, status}) =>
        ({id, batch, label, short, wide, narrow, progress, status})) : [],
      edges: dag.edges,
    },
    timelineLanes: Array.isArray(timelineLanes) ? timelineLanes.map(({id, label, colorLight, colorDark, pattern}) =>
      ({id, label, colorLight, colorDark, pattern})) : undefined,
  };
}

function rewritePublishedDocs(html, publishedDocsUrl) {
  const safeUrl = safePublishedDocsUrl(publishedDocsUrl);
  if (!safeUrl) return html;
  const base = new URL(safeUrl);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return html.replace(/\bhref=(["'])\.\.\/((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.md)(#[^"'<>]*)?\1/gi,
    (_, _quote, doc, hash = '') => `href="${htmlAttribute(new URL(doc + hash, base).href)}" target="_blank" rel="noopener noreferrer"`);
}

async function blueprintFile(directory, candidate) {
  const file = await realpath(candidate);
  const prefix = directory.endsWith(sep) ? directory : directory + sep;
  if (!file.startsWith(prefix) || file !== candidate || !(await stat(file)).isFile()) {
    throw Error('Blueprint file is outside its mount or is not a regular file');
  }
  return file;
}

async function embedBlueprintSvgs(html, directory, page) {
  const data = blueprintData.exec(html);
  if (!data) return html;
  let sections;
  try { sections = JSON.parse(data[1])?.sections; } catch { return html; }
  if (!Array.isArray(sections)) return html;
  const svgs = Object.create(null);
  for (const section of sections) {
    const diagram = section?.diagram;
    if (typeof diagram !== 'string' || extname(diagram).toLowerCase() !== '.svg' || Object.hasOwn(svgs, diagram)) continue;
    const parts = diagram.split('/');
    if (!parts.every(part => blueprintSegment.test(part))) continue;
    try {
      const file = await blueprintFile(directory, join(dirname(page), ...parts));
      svgs[diagram] = await readFile(file, 'utf8');
    } catch {
      // A missing or refused diagram can still use the viewer's fallback.
    }
  }
  if (!Object.keys(svgs).length) return html;
  const json = JSON.stringify(svgs).replaceAll('<', '\\u003c');
  const script = `<script id="blueprint-svgs" type="application/json">${json}</script>\n`;
  return html.slice(0, data.index) + script + html.slice(data.index);
}

async function serveBlueprint(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
  }
  const [, , slug, ...segments] = path.split('/');

  try {
    const config = await readConfig();
    const mount = blueprints(config).find(blueprint => blueprint.slug === slug);
    if (!mount) return res.writeHead(404).end('Blueprint not found');
    const bare = !segments.length;
    const index = bare || (segments.length === 1 && segments[0] === '');
    const parts = index ? ['index.html'] : segments.map(segment => decodeURIComponent(segment));
    if (parts.some(part => !blueprintSegment.test(part))) {
      return res.writeHead(404).end('Blueprint not found');
    }
    const extension = extname(parts.at(-1)).toLowerCase();
    const type = Object.hasOwn(blueprintTypes, extension) && blueprintTypes[extension];
    if (!type) return res.writeHead(404).end('Blueprint not found');

    const directory = resolve(root, mount.dir);
    const mountIndex = join(directory, 'index.html');
    if (await realpath(mountIndex) !== mountIndex || !(await stat(mountIndex)).isFile()) {
      return res.writeHead(403).end('Blueprint mount is not a regular directory with an index');
    }
    const file = await blueprintFile(directory, join(directory, ...parts));

    let body = await readFile(file);
    if (extension === '.html') {
      const base = bare ? `<base href="/blueprints/${slug}/">` : '';
      const html = rewritePublishedDocs(body.toString('utf8'), mount.publishedDocsUrl ?? config.publishedDocsUrl)
        .replace(/<head(?:\s[^>]*)?>/i, head => `${head}${base}<link rel="icon" href="data:,">`);
      body = Buffer.from(await embedBlueprintSvgs(html, directory, file));
    }
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
    await sendBody(req, res, type, body);
  } catch {
    return res.writeHead(404).end('Blueprint not found');
  }
}

function isLocalDashboardRequest(req) {
  const { host, origin } = req.headers;
  return localHosts.has(host) && (!origin || origin === `http://${host}`);
}

// Older clients may still post links. Only the owner's browser can open them.
function openUrl(req, res) {
  req.resume();
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  if (!isLocalDashboardRequest(req)) return res.writeHead(403).end();
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return res.writeHead(415).end();
  return res.writeHead(400).end();
}

async function readJsonBody(req, maxBytes, measure = body => body.length) {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    body += chunk;
    if (measure(body) > maxBytes) {
      req.resume();
      const error = new Error('Payload too large');
      error.status = 413;
      throw error;
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error('Invalid JSON');
    error.status = 400;
    throw error;
  }
}

function runClipboardCommand(command, args, text) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error('Clipboard command timed out'));
    }, 5000);
    child.on('error', error => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !signal) resolvePromise();
      else rejectPromise(new Error(`Clipboard command failed (${code ?? signal})`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text, 'utf8');
  });
}

async function copyToOsClipboard(text) {
  const candidates = process.platform === 'darwin'
    ? [['pbcopy', []]]
    : process.platform === 'win32'
      ? [['clip', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  let lastError;
  for (const [command, args] of candidates) {
    try {
      await runClipboardCommand(command, args, text);
      return;
    } catch (error) {
      lastError = error;
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw lastError ?? new Error('No clipboard utility available');
}

async function copyText(req, res) {
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  const contentType = req.headers['content-type'];
  if (!isLocalDashboardRequest(req)) return res.writeHead(403).end();
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'application/json') return res.writeHead(415).end();

  let input;
  try {
    input = await readJsonBody(req, 32768);
  } catch (error) {
    return res.writeHead(error.status ?? 400).end();
  }
  const text = input?.text;
  if (typeof text !== 'string' || !text.length || text.length > 16384) {
    return res.writeHead(400).end();
  }
  try {
    await copyToOsClipboard(text);
    return res.writeHead(204).end();
  } catch {
    return res.writeHead(500).end();
  }
}

async function resolveCoordinatorThreadId(config) {
  if (typeof config?.coordinatorThreadFile === 'string' && config.coordinatorThreadFile.trim()) {
    try {
      const content = await readFile(resolve(root, config.coordinatorThreadFile.trim()), 'utf8');
      const firstLine = content.split(/\r?\n/).map(line => line.trim()).find(Boolean);
      const token = firstLine?.split(/\s+/)[0];
      if (token && token.length <= 256) return token;
    } catch {
      // Fall back to environment thread id when marker file is absent or unreadable.
    }
  }
  const envThread = process.env.T3CODE_THREAD_ID?.trim();
  return envThread && envThread.length <= 256 ? envThread : null;
}

function parseThreadDelivery(stdout) {
  // ACP can print diagnostics around its JSON result.
  const objects = stdout.match(/^[ \t]*\{[^\r\n]*\}[ \t]*\r?$|^\{\r?\n[\s\S]*?^\}[ \t]*\r?$/gm) ?? [];
  for (const object of objects.reverse()) {
    let payload;
    try { payload = JSON.parse(object); } catch { continue; }
    let result = payload.structuredContent ?? payload;
    if (!payload.structuredContent && Array.isArray(payload.content)) {
      for (const item of payload.content) {
        if (typeof item?.text !== 'string') continue;
        try { result = JSON.parse(item.text); break; } catch {}
      }
    }
    const code = result?.code ?? payload.code;
    if (code === 'parent_not_active' || payload.isError === true || result?.isError === true) {
      return { code: code ?? 'rejected' };
    }
    if (['started', 'queued', 'steered', 'restarted'].includes(result?.delivery)) {
      return { delivered: true, delivered_at: new Date().toISOString() };
    }
  }
  return {};
}

async function deliverToCoordinator(config, message) {
  const failed = reason => ({ delivered: false, delivery_error: reason });
  if (config.snapshotAt) return failed('This board is a historical snapshot. Replies stay local.');
  const threadId = await resolveCoordinatorThreadId(config);
  if (!threadId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(threadId)) {
    return failed('The coordinator thread is not configured.');
  }

  const { T3_ACP_MCP_NODE: runner, T3_ACP_MCP_ENTRYPOINT: entrypoint,
    T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization,
    DASHBOARD_T3_CLI: cli } = process.env;
  const options = { timeout: 15_000, maxBuffer: 1024 * 1024 };
  if (runner && endpoint && authorization) {
    let result;
    try {
      const { stdout } = await exec(runner, [
        ...(entrypoint ? [entrypoint] : []),
        'acp-mcp-call', 't3_thread_send',
        JSON.stringify({ threadId, message, mode: 'auto', clientRequestId: randomUUID() }),
      ], { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      result = parseThreadDelivery(stdout);
    } catch (error) {
      // An unconfirmed send might have succeeded, so only retry explicit ACP refusals.
      const { code } = parseThreadDelivery(error.stdout ?? '');
      const unauthorized = /MCP endpoint responded with HTTP 401\b/.test(error.stderr ?? '');
      if (!code && !unauthorized) {
        return failed('The T3 ACP call could not confirm coordinator delivery.');
      }
      result = { code, unauthorized };
    }
    if (result.delivered) return result;
    if (result.code !== 'parent_not_active' && !result.unauthorized) {
      return failed(result.code ? 'T3 rejected coordinator delivery.' : 'T3 did not confirm coordinator delivery.');
    }
    if (!cli) return failed('T3 ACP delivery is unavailable.');
  }
  if (!cli) return failed('No T3 coordinator delivery session is configured.');

  try {
    const { stdout } = await exec(cli, ['thread', 'send', '--json', threadId, message], options);
    const result = parseThreadDelivery(stdout);
    if (result.delivered) return result;
  } catch {}
  return failed('The local T3 CLI could not confirm coordinator delivery.');
}

async function readOwnerReplies() {
  try {
    return JSON.parse(await readFile(ownerRepliesPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function deliveryReceipt(saved) {
  return { ok: true, saved: true, delivered: saved.delivered === true,
    ...(saved.delivery_error ? { deliveryError: saved.delivery_error } : {}) };
}

function ownerReplyReceipt({ title, option, answer, saved_at, delivered, delivered_at, delivery_error }) {
  const clipboard_text = [
    title,
    option && `Choice: ${option}`,
    answer && `Answer: ${answer}`,
  ].filter(Boolean).join('\n\n');
  return {
    saved_at,
    clipboard_text,
    delivered: Boolean(delivered),
    ...(delivered_at ? { delivered_at } : {}),
    ...(delivery_error ? { delivery_error } : {}),
  };
}

let ownerReplyWrites = Promise.resolve();

async function writeOwnerReplies(replies) {
  const temporary = `${ownerRepliesPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(replies, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, ownerRepliesPath);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function saveOwnerReply(reply, message) {
  const replies = await readOwnerReplies();
  const saved = { ...reply, saved_at: new Date().toISOString(), delivered: false };
  await writeOwnerReplies([...replies, saved]);

  const config = await readConfig().catch(() => ({}));
  const delivery = await deliverToCoordinator(config, message).catch(() => ({
    delivered: false, delivery_error: 'The board could not confirm coordinator delivery.',
  }));
  const receipt = { ...saved, ...delivery };
  await writeOwnerReplies([...replies, receipt]).catch(error => console.error('Unable to update owner reply delivery receipt:', error.message));
  return receipt;
}

function queueOwnerReply(reply, message) {
  const write = ownerReplyWrites.then(() => saveOwnerReply(reply, message));
  ownerReplyWrites = write.catch(() => {});
  return write;
}

const ownerReplyMessage = reply => `[Progress Board owner reply]\n${ownerReplyReceipt(reply).clipboard_text}`;

// Sends an undelivered reply again and updates its saved record; the owner's words are never asked for twice.
async function resendOwnerReply(id) {
  const replies = await readOwnerReplies();
  const index = replies.findLastIndex(reply => reply.id === id);
  if (index < 0) return null;
  if (replies[index].delivered) return replies[index];
  const { delivery_error, ...saved } = replies[index];
  const config = await readConfig().catch(() => ({}));
  const delivery = await deliverToCoordinator(config, ownerReplyMessage(saved)).catch(() => ({
    delivered: false, delivery_error: 'The board could not confirm coordinator delivery.',
  }));
  replies[index] = { ...saved, ...delivery };
  await writeOwnerReplies(replies);
  return replies[index];
}

function queueOwnerResend(id) {
  const write = ownerReplyWrites.then(() => resendOwnerReply(id));
  ownerReplyWrites = write.catch(() => {});
  return write;
}

async function ownerReply(req, res) {
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  const contentType = req.headers['content-type'];
  if (!isLocalDashboardRequest(req)) return res.writeHead(403).end();
  if (contentType?.split(';')[0].trim().toLowerCase() !== 'application/json') return res.writeHead(415).end();

  let input;
  try {
    input = await readJsonBody(req, 32768);
  } catch (error) {
    return res.writeHead(error.status ?? 400).end();
  }

  const sendReceipt = saved => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ...ownerReplyReceipt(saved), ...deliveryReceipt(saved) }));
  };
  if (input?.resend === true) {
    if (typeof input.id !== 'string' || !input.id.trim() || input.id.length > 2000) return res.writeHead(400).end();
    try {
      const saved = await queueOwnerResend(input.id);
      return saved ? sendReceipt(saved) : res.writeHead(404).end();
    } catch {
      return res.writeHead(500).end();
    }
  }
  const { id, title, option = '', answer = '' } = input ?? {};
  const fields = [[id, 2000], [title, 1000], [option, 1000], [answer, 4000]];
  if (fields.some(([value, limit]) => typeof value !== 'string' || value.length > limit) ||
      !id.trim() || !title.trim() || !(option.trim() || answer.trim())) {
    return res.writeHead(400).end();
  }

  const cleanReply = { id, title, option: option.trim(), answer: answer.trim() };
  try {
    return sendReceipt(await queueOwnerReply(cleanReply, ownerReplyMessage(cleanReply)));
  } catch {
    return res.writeHead(500).end();
  }
}

// Read through one handle. An atomic update must never pair the old contents with the new timestamp.
async function readStamped(file) {
  const handle = await open(file);
  try {
    const [raw, { mtimeMs }] = await Promise.all([handle.readFile('utf8'), handle.stat()]);
    return { data: JSON.parse(raw), mtimeMs };
  } finally {
    await handle.close();
  }
}

async function dashboardBody(req, path, file) {
  if (path === '/') {
    const handle = await open(htmlPath);
    try {
      const [html, config, mtimeMs] = await Promise.all([handle.readFile('utf8'), readConfig(), uiMtime()]);
      const storagePrefix = config.storagePrefix ||
        (config.projectName || 'progress_board').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') ||
        'progress_board';
      return html
        .replace('name="dashboard-html-mtime" content=""', `name="dashboard-html-mtime" content="${mtimeMs}"`)
        .replace('name="dashboard-storage-prefix" content=""', () =>
          `name="dashboard-storage-prefix" content="${htmlAttribute(storagePrefix)}"`);
    } finally {
      await handle.close();
    }
  }
  if (path === '/api/state') {
    const [{ data: state, mtimeMs: stateMtime }, mtimeMs, guideMtime, replies, config] = await Promise.all([
      readStamped(file),
      uiMtime(),
      optionalMtime(guidePath),
      isLocalDashboardRequest(req) ? readOwnerReplies() : [],
      readConfig(),
    ]);
    return JSON.stringify({
      ...state,
      config: publicConfig(config),
      allowedGithubOwners: githubOwners(config),
      ui_version: Math.max(state.ui_version ?? 0, minimumUiVersion),
      html_mtime: mtimeMs,
      guide_mtime: guideMtime,
      // When the saved board was last written: the page shows this age so an unattended board is obvious.
      state_mtime: stateMtime,
      runtime: runtimeVersion,
      owner_replies: Object.fromEntries(replies.map(reply => [reply.id, ownerReplyReceipt(reply)])),
    });
  }
  if (path !== '/how-it-works.json') return readFile(file, 'utf8');
  return readOptional(file, '{}');
}

const eventClients = new Map();
const eventTimers = new Map();
let boardWatcher;
let keepaliveTimer;
let liveTimer;
let leaseWatcher;
let watchedLeases;

function writeEvent(res, event, json) {
  const last = eventClients.get(res)?.sent;
  if (!last || res.writableEnded || res.destroyed || (event !== 'reload' && last.get(event) === json)) return;
  if (event === 'live' && !last.has('state')) return;
  if (res.writableLength > 2 * 1024 * 1024) return res.destroy();
  last.set(event, json);
  res.write(`event: ${event}\ndata: ${json}\n\n`);
}

function publishEvent(event, json) {
  for (const client of eventClients.keys()) writeEvent(client, event, json);
}

async function serveLineageSession(req, res) {
  if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
  if (!isLocalDashboardRequest(req)) return res.writeHead(403).end();
  const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
  const fail = (status, error) => json(status, { ok: false, error });
  const params = new URLSearchParams(req.url.slice('/api/lineage-session'.length));
  const source = params.get('source');
  const id = params.get('id');
  if (source !== 't3') return fail(400, 'invalid_source');
  const offset = params.get('after') ?? '0';
  const after = Number(offset);
  if (!/^\d+$/.test(offset) || !Number.isSafeInteger(after)) return fail(400, 'invalid_offset');
  try {
    if (!validThreadSessionId(id)) return fail(400, 'invalid_id');
    const config = await readConfig();
    if (offline || config.snapshotAt || config.liveSync?.enabled === false) return fail(404, 'not_found');
    const state = await readOptional(statePath, '{}').then(raw => JSON.parse(raw) ?? {}).catch(() => ({}));
    const tracked = trackedThreadIds(state);
    const t3 = liveSyncOptions(config)?.t3;
    const listCache = liveCache.get('threads');
    const discoveryKey = t3 && listCache && JSON.stringify([t3, await resolveCoordinatorThreadId(config), tracked]);
    const discovered = discoveryKey && listCache.key === discoveryKey &&
      listCache.good?.items.some(item => item.discovered && item.threadId === id);
    if (!tracked.includes(id) && !discovered) return fail(404, 'not_found');
    const result = await cachedThreadSession(t3Cli(config), id);
    if (result.error) return fail(result.error === 'not_found' ? 404 : 503, result.error);
    const { rows, nextOffset, running, meta } = result;
    const events = rows.map(row => row.event).filter(event => after > nextOffset || event.seq >= after);
    return json(200, { ok: true, source, id, running, meta, events, nextOffset });
  } catch {
    return fail(503, 'unavailable');
  }
}

// A connected but silent stream suppresses the browser's fallback poll. Let it reconnect and retry.
function closeEventStreams() {
  for (const client of eventClients.keys()) client.end();
}

function debounceEvent(event, refresh) {
  clearTimeout(eventTimers.get(event));
  eventTimers.set(event, setTimeout(() => {
    eventTimers.delete(event);
    if (eventClients.size) void refresh().catch(closeEventStreams);
  }, 250));
}

function watchPath(path, onChange, onError) {
  try {
    const watcher = watch(path, { persistent: false }, onChange);
    watcher.on('error', () => {
      watcher.close();
      onError();
    });
    return watcher;
  } catch {
    return null;
  }
}

let liveRead = 0;
let liveSent = 0;
async function refreshLive() {
  if (!eventClients.size) return;
  const read = ++liveRead;
  const config = await readConfig();
  if (!eventClients.size || read < liveSent) return;
  const options = liveSyncOptions(config);
  watchLeases(options?.fileLeasesPath);
  if (!options) {
    clearInterval(liveTimer);
    liveTimer = null;
    liveCache.clear();
    liveSent = read;
    // A reconnecting page may still be showing the old overlay.
    publishEvent('live', '{"enabled":false}');
    return;
  }
  // Check the cache between minute boundaries. A board with no live sources needs no periodic reads.
  liveTimer ??= setInterval(() => void refreshLive().catch(closeEventStreams), 5000);
  const data = await liveSnapshot(config);
  // A slow read for the previous coordinator must not overwrite a more recent handoff.
  if (read < liveSent) return;
  liveSent = read;
  publishEvent('live', data);
}

// A lease change reaches the board as soon as the file is rewritten, not on the next minute tick.
function watchLeases(file) {
  if (file === watchedLeases && leaseWatcher) return;
  leaseWatcher?.close();
  leaseWatcher = null;
  watchedLeases = file;
  if (!file) return;
  leaseWatcher = watchPath(dirname(file), (_, name) => {
    if (!name || name === basename(file)) debounceEvent('live', refreshLive);
  }, () => { leaseWatcher = null; });
}

async function refreshState() {
  const request = eventClients.values().next().value?.request;
  if (request) publishEvent('state', await dashboardBody(request, '/api/state', statePath));
}

async function refreshGuide() {
  const guide = await readStamped(guidePath).catch(error => {
    if (error.code === 'ENOENT') return { data: {}, mtimeMs: 0 };
    throw error;
  });
  publishEvent('guide', JSON.stringify({ ...guide.data, guide_mtime: guide.mtimeMs }));
}

let htmlFingerprint;
async function refreshHtml() {
  const [files, mtime] = await Promise.all([Promise.all(uiFiles.map(file => readFile(file))), uiMtime()]);
  // Including content catches rewrites that share a filesystem timestamp.
  const fingerprint = createHash('sha256').update(Buffer.concat(files)).digest('hex');
  if (htmlFingerprint !== undefined && htmlFingerprint !== fingerprint) {
    publishEvent('reload', JSON.stringify({ html_mtime: mtime }));
  }
  htmlFingerprint = fingerprint;
}

function startEventWatchers() {
  boardWatcher = watchPath(root, (_, file) => {
    if (!file || file === 'state.json' || file === 'config.json' || file === 'owner-replies.json') {
      debounceEvent('state', refreshState);
    }
    if (!file || file === 'how-it-works.json') debounceEvent('guide', refreshGuide);
    if (!file || file === 'index.html' || assets.has(file)) debounceEvent('reload', refreshHtml);
    if (!file || file === 'config.json' || file === 'state.json') debounceEvent('live', refreshLive);
  }, closeEventStreams);
  if (!boardWatcher) return;
  void refreshHtml().catch(closeEventStreams);
  keepaliveTimer = setInterval(() => {
    for (const client of eventClients.keys()) {
      if (client.writableLength > 2 * 1024 * 1024) client.destroy();
      else if (!client.writableEnded && !client.destroyed) client.write(': keepalive\n\n');
    }
  }, 25_000);
}

function stopEventWatchers() {
  boardWatcher?.close();
  boardWatcher = null;
  htmlFingerprint = undefined;
  clearInterval(keepaliveTimer);
  clearInterval(liveTimer);
  liveTimer = null;
  liveSent = ++liveRead;
  leaseWatcher?.close();
  leaseWatcher = null;
  watchedLeases = undefined;
  for (const timer of eventTimers.values()) clearTimeout(timer);
  eventTimers.clear();
}

function serveEvents(req, res) {
  if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
  if (!isLocalDashboardRequest(req)) return res.writeHead(403).end();
  if (!eventClients.size) startEventWatchers();
  if (!boardWatcher) return res.writeHead(503).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  eventClients.set(res, { request: req, sent: new Map() });
  res.once('close', () => {
    eventClients.delete(res);
    if (!eventClients.size) stopEventWatchers();
  });
  void (async () => {
    writeEvent(res, 'state', await dashboardBody(req, '/api/state', statePath));
    if (eventClients.has(res)) await refreshLive();
  })().catch(() => res.end());
}

// The page runs only its own script and talks only to this server. frame-ancestors is left open: T3 Code shows the board in a drawer.
function pagePolicy(html) {
  const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(([, code]) =>
    `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  return `default-src 'none'; script-src 'self' ${inline.join(' ')}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; ` +
    "connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'";
}

const compress = promisify(gzip);
const assetCache = new Map();
function acceptsGzip(req) {
  return (req.headers['accept-encoding'] ?? '').split(',').some(entry => {
    const [name, quality = '1'] = entry.trim().toLowerCase().split(/\s*;\s*q\s*=\s*/);
    return name === 'gzip' && Number(quality) > 0;
  });
}

// Only the three shared runtime assets may be stored. Validate their content even on a same-time rewrite.
async function sendBody(req, res, type, body, asset) {
  res.setHeader('Content-Type', type);
  res.setHeader('Vary', 'Accept-Encoding');
  let cached;
  if (asset) {
    const tag = 'W/"' + createHash('sha256').update(body).digest('base64url') + '"';
    cached = assetCache.get(asset);
    if (cached?.tag !== tag) {
      cached = { tag };
      assetCache.set(asset, cached);
    }
    res.setHeader('ETag', tag);
    res.setHeader('Cache-Control', 'private, no-cache');
    const validators = req.headers['if-none-match']?.split(/\s*,\s*/) ?? [];
    if (validators.includes(tag) || validators.includes('*')) return res.writeHead(304).end();
  }
  if (type !== 'image/png' && Buffer.byteLength(body) >= 2048 && acceptsGzip(req)) {
    body = cached?.gzip ?? await compress(body, { level: 4 });
    if (cached) cached.gzip = body;
    res.setHeader('Content-Encoding', 'gzip');
  }
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const path = req.url.split('?', 1)[0];
  if (path === '/api/health') {
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, runtime: runtimeVersion ?? null }));
  }
  if (path.startsWith('/blueprints/')) return serveBlueprint(req, res, path);
  if (path === '/api/open-url') return openUrl(req, res);
  if (offline && (path === '/api/copy' || path === '/api/owner-reply')) return res.writeHead(403).end();
  if (path === '/api/copy') return copyText(req, res);
  if (path === '/api/owner-reply') return ownerReply(req, res);
  if (path === '/api/lineage-session') return serveLineageSession(req, res);
  if (path === '/api/live-sync') return serveLiveSync(req, res);
  if (path === '/api/events') return serveEvents(req, res);
  const route = routes[path];
  if (!route || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const body = await dashboardBody(req, path, join(root, route[0]));
    if (!offline && path === '/' && req.method === 'GET'
      && /text\/html/i.test(req.headers.accept ?? '')
      && /Mozilla\/|AppleWebKit\//i.test(req.headers['user-agent'] ?? '')) {
      writeFile(join(root, '.last-viewed.json'), `${JSON.stringify({ opened_at: new Date().toISOString(), port })}\n`).catch(() => {});
    }
    if (path === '/') res.setHeader('Content-Security-Policy', pagePolicy(body));
    await sendBody(req, res, route[1], body, assets.has(route[0]) ? route[0] : null);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Unable to load dashboard');
  }
});

server.on('close', stopEventWatchers);
function closeServer() {
  stopEventWatchers();
  closeEventStreams();
  server.close();
}
process.once('SIGINT', closeServer);
process.once('SIGTERM', closeServer);

server.listen(port, '127.0.0.1', () => {
  const {port: boundPort} = server.address();
  localHosts.add(`127.0.0.1:${boundPort}`);
  localHosts.add(`localhost:${boundPort}`);
  console.log(`Progress board listening at http://localhost:${boundPort}`);
});
