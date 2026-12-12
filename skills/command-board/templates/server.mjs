// Command Board: one private screen over several local Progress Boards. Zero npm dependencies.
// Progress, live-sync overlay and batch state reuse progress-board's own board-model.mjs, so both boards agree.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const { values: cli } = parseArgs({ options: { dir: { type: 'string' }, 'board-model': { type: 'string' } } });
const boardDir = resolve(cli.dir ?? process.env.COMMAND_BOARD_DIR ?? here);
const configPath = join(boardDir, 'config.json');
const modelPath = resolve(cli['board-model'] ?? process.env.COMMAND_BOARD_MODEL ??
  join(homedir(), '.agents/skills/progress-board/templates/board-model.mjs'));
const model = await import(pathToFileURL(modelPath).href);
const LANE_TIMEOUT_MS = 2000;
const REPLY_TIMEOUT_MS = 35000;
const SPEND_TIMEOUT_MS = 25000;
const DEFAULT_SPEND_SCRIPT = join(homedir(), '.agents/skills/factory-scorecard/scripts/spend-ledger.ts');
const laneId = /^[a-z0-9][a-z0-9-]{0,31}$/;
const digestName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.html$/;
const tailnetHost = /^(?=[^:]{1,253}(?::\d{1,5})?$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net(?::\d{1,5})?$/i;

// Lane URLs are fixed origins on this machine. Anything else would turn the board into an SSRF relay.
function loopbackOrigin(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Error(`Lane url ${JSON.stringify(raw)} is not a URL`); }
  const plain = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  if (!plain) throw Error(`Lane url ${JSON.stringify(raw)} must be http://127.0.0.1:<port> or http://localhost:<port>`);
  return url.origin;
}

function webLink(raw) {
  if (raw == null) return undefined;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error(`publicUrl ${JSON.stringify(raw)} must be http(s)`);
  return url.href;
}

async function readConfig() {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const lanes = Array.isArray(config.lanes) ? config.lanes : [];
  if (!lanes.length) throw Error('config.json needs at least one lane');
  const seen = new Set();
  return {
    title: typeof config.title === 'string' && config.title.trim() ? config.title.trim() : 'Command Board',
    port: config.port ?? 4725,
    digestsDir: typeof config.digestsDir === 'string' && config.digestsDir ? resolve(boardDir, config.digestsDir.replace(/^~(?=\/)/, homedir())) : null,
    spendScript: typeof config.spendScript === 'string' && config.spendScript ? resolve(boardDir, config.spendScript.replace(/^~(?=\/)/, homedir())) : DEFAULT_SPEND_SCRIPT,
    spendCacheSeconds: Number.isFinite(config.spendCacheSeconds) && config.spendCacheSeconds >= 0 ? config.spendCacheSeconds : 600,
    lanes: lanes.map(lane => {
      if (!laneId.test(lane?.id ?? '') || seen.has(lane.id)) throw Error(`Lane id ${JSON.stringify(lane?.id)} must be a unique slug`);
      seen.add(lane.id);
      if (typeof lane.label !== 'string' || !lane.label.trim()) throw Error(`Lane ${lane.id} needs a label`);
      const origin = loopbackOrigin(lane.url);
      return { id: lane.id, label: lane.label.trim(), origin, link: webLink(lane.publicUrl) ?? origin + '/' };
    }),
  };
}

const startupConfig = await readConfig().catch(error => {
  console.error(`command-board: ${error.message}`);
  process.exit(1);
});
const port = Number(process.env.COMMAND_BOARD_PORT ?? startupConfig.port);
let boundPort = port;

const text = (value, limit = 2000) => typeof value === 'string' ? value.trim().slice(0, limit)
  : Number.isFinite(value) ? String(value) : '';
const isoOrNull = value => model.isIsoTime(value) ? value : null;
const percent = value => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
const latest = values => values.filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
const httpsLink = raw => { try { const url = new URL(raw); return url.protocol === 'https:' ? url.href : undefined; } catch { return undefined; } };

async function laneJson(lane, path, signal, optional = false) {
  const response = await fetch(lane.origin + path, { redirect: 'error', signal, headers: { Accept: 'application/json' } });
  if (!response.ok) {
    await response.body?.cancel();
    if (optional) return undefined;
    throw Error(`HTTP ${response.status}`);
  }
  return response.json();
}

function laneError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'Timed out';
  if (error?.cause?.code === 'ECONNREFUSED') return 'Not running';
  return text(error?.message, 200) || 'Unreachable';
}

function chosenOption(receipt) {
  return /^Choice: (.+)$/m.exec(receipt?.clipboard_text ?? '')?.[1];
}

async function readLane(lane) {
  const signal = AbortSignal.timeout(LANE_TIMEOUT_MS);
  const state = await laneJson(lane, '/api/state', signal);
  const [live, guide] = await Promise.all([
    laneJson(lane, '/api/live-sync', signal, true).catch(() => undefined),
    laneJson(lane, '/how-it-works.json', signal, true).catch(() => undefined),
  ]);
  const board = model.overlayLiveSync(state, live, guide);
  const progress = model.overallProgress(board, guide);
  const tag = { laneId: lane.id, laneLabel: lane.label };
  const batches = (board.batches ?? []).map(batch => ({ batch, status: model.batchState(batch, guide, board.quality) }));
  const active = [
    ...batches.filter(({ status }) => ['building', 'review', 'blocked'].includes(status)).map(({ batch, status }) => ({
      ...tag, kind: 'batch', key: model.batchKey(batch), title: text(batch.label ?? batch.name) || `#${model.batchKey(batch)}`,
      status, progress: percent(model.batchProgress?.(batch, status) ?? batch.progress), eta: isoOrNull(batch.eta), detail: text(batch.explain?.now, 400),
    })),
    ...(board.fleet ?? []).filter(job => job && ['building', 'review', 'blocked'].includes(job.status)).map(job => ({
      ...tag, kind: 'job', key: text(job.threadId ?? job.lane, 200), title: text(job.lane ?? job.title) || 'Worker',
      status: text(job.status, 40) || 'building', progress: percent(job.progress), eta: isoOrNull(job.eta),
      detail: text(job.lastUpdate ?? job.explain?.now, 400),
    })),
  ];
  const shipped = [
    ...(board.milestones ?? []).filter(item => item?.status === 'done').map(item => ({
      ...tag, kind: 'milestone', title: text(item.title ?? item.label), summary: text(item.summary, 600), at: isoOrNull(item.at),
    })),
    ...batches.filter(({ status }) => status === 'done').map(({ batch }) => ({
      ...tag, kind: 'batch', title: text(batch.label ?? batch.name) || `#${model.batchKey(batch)}`,
      summary: text(batch.explain?.now, 600), at: isoOrNull(batch.liveDeployment?.at),
    })),
  ].filter(item => item.title);
  const replies = board.owner_replies ?? {};
  const needsOwner = (board.needs_owner ?? []).filter(ask => text(ask?.id)).map(ask => {
    const reply = replies[ask.id];
    return {
      ...tag, laneUrl: lane.link, id: text(ask.id), title: text(ask.title) || 'Decision needed',
      summary: text(ask.summary, 1000), problem: text(ask.details?.problem, 1000), link: httpsLink(ask.url),
      facts: (ask.details?.facts ?? []).map(fact => text(fact, 400)).filter(Boolean).slice(0, 12),
      options: normalizeOptions(ask.options),
      reply: reply ? { option: chosenOption(reply) ?? null, savedAt: isoOrNull(reply.saved_at), delivered: reply.delivered === true } : null,
    };
  });
  return {
    lane: { id: lane.id, label: lane.label, url: lane.link, online: true, headline: text(model.boardReadout?.(board, guide).headline ?? board.brief?.headline, 400),
      percent: progress.percent, done: progress.done, total: progress.total, eta: latest(active.map(item => item.eta)),
      active: active.length, waiting: needsOwner.filter(ask => !ask.reply).length },
    active, shipped, needsOwner,
  };
}

function normalizeOptions(rawOptions) {
  return (rawOptions ?? []).map(option => {
    if (typeof option === 'string') {
      const label = text(option, 200);
      return label ? { id: label, label, recommended: false } : null;
    }
    const id = text(option?.id ?? option?.label, 200);
    const label = text(option?.label ?? option?.id, 200);
    return id && label ? { id, label, recommended: option?.recommended === true } : null;
  }).filter(Boolean).slice(0, 8);
}

async function listDigests(dir) {
  if (!dir) return [];
  let root;
  try { root = await realpath(dir); } catch { return []; }
  const rows = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!digestName.test(entry.name)) continue;
    const file = await containedFile(root, entry.name);
    if (!file) continue;
    const head = (await readFile(file.path, 'utf8')).slice(0, 8192);
    const title = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(head)?.[1]?.trim();
    rows.push({ name: entry.name, url: `/digests/${encodeURIComponent(entry.name)}`, title: title || entry.name, modifiedAt: file.mtime.toISOString() });
  }
  return rows.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt) || a.name.localeCompare(b.name));
}

async function containedFile(root, name) {
  try {
    const path = await realpath(join(root, name));
    if (!path.startsWith(root + sep)) return null;
    const info = await stat(path);
    return info.isFile() ? { path, mtime: info.mtime } : null;
  } catch { return null; }
}

async function overview() {
  const config = await readConfig();
  const [results, digests] = await Promise.all([
    Promise.allSettled(config.lanes.map(readLane)),
    listDigests(config.digestsDir),
  ]);
  const lanes = [], active = [], shipped = [], needsOwner = [];
  results.forEach((result, index) => {
    const { id, label, link } = config.lanes[index];
    if (result.status === 'rejected') return lanes.push({ id, label, url: link, online: false, error: laneError(result.reason) });
    lanes.push(result.value.lane);
    active.push(...result.value.active);
    shipped.push(...result.value.shipped);
    needsOwner.push(...result.value.needsOwner);
  });
  const counted = lanes.filter(lane => lane.online && lane.total > 0);
  const total = counted.reduce((sum, lane) => sum + lane.total, 0);
  shipped.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return {
    title: config.title, generatedAt: new Date().toISOString(),
    overall: {
      percent: total ? Math.floor(counted.reduce((sum, lane) => sum + lane.percent * lane.total, 0) / total) : 0,
      done: counted.reduce((sum, lane) => sum + lane.done, 0), total,
      eta: latest(lanes.map(lane => lane.eta)), online: lanes.filter(lane => lane.online).length, lanes: lanes.length,
    },
    lanes, needsOwner, active, shipped: shipped.slice(0, 40), digests,
  };
}

// ---------- 7-day spend ----------
// The ledger reads every local session file, which takes seconds, so it runs in a child process and
// /api/spend only ever answers from memory. Only aggregate totals leave this function: no paths, prompts or work keys.
const sourceName = /^[a-z][a-z0-9-]{0,31}$/;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,99}$/;
const money = value => Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;
const count = value => Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
const tokenTotal = tokens => Object.values(tokens ?? {}).reduce((sum, value) => sum + count(value), 0);

function spendSummary(ledger, updatedAt) {
  const totalUsd = money(ledger?.totalUsd);
  if (totalUsd === null) throw Error('ledger has no totalUsd');
  const bySource = {};
  for (const [source, value] of Object.entries(ledger.bySource ?? {})) {
    if (!sourceName.test(source)) continue;
    bySource[source] = { usd: money(value?.usd) ?? 0, unpricedTokens: count(value?.unpricedTokens) };
  }
  const topModels = (Array.isArray(ledger.byModel) ? ledger.byModel : [])
    .filter(entry => modelName.test(entry?.model ?? '') && money(entry.usd) !== null && sourceName.test(entry.source ?? ''))
    .map(entry => ({ model: entry.model, source: entry.source, usd: money(entry.usd) }))
    .sort((a, b) => b.usd - a.usd || a.model.localeCompare(b.model)).slice(0, 3);
  const unpricedModels = (Array.isArray(ledger.unpricedModels) ? ledger.unpricedModels : [])
    .filter(entry => modelName.test(entry?.model ?? '') && sourceName.test(entry.source ?? ''))
    .map(entry => ({ model: entry.model, source: entry.source, tokens: tokenTotal(entry.tokens) })).slice(0, 20);
  return {
    status: 'ok', totalUsd, windowDays: count(ledger.window?.days) || 7, bySource, topModels,
    unpricedTokens: Object.values(bySource).reduce((sum, source) => sum + source.unpricedTokens, 0), unpricedModels, updatedAt,
  };
}

const spend = { script: null, snapshot: null, checkedAt: 0, running: null };

function runSpend(script) {
  return new Promise(done => execFile(process.execPath, [script, '--days', '7', '--json'],
    { timeout: SPEND_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    (error, stdout) => {
      if (error) return done({ status: 'unavailable' });
      try { done(spendSummary(JSON.parse(stdout), new Date().toISOString())); } catch { done({ status: 'unavailable' }); }
    }));
}

function refreshSpend(script) {
  if (spend.running) return;
  spend.running = stat(script)
    .then(info => info.isFile() ? runSpend(script) : { status: 'unavailable' }, () => ({ status: 'unavailable' }))
    .then(snapshot => {
      if (spend.script === script) { spend.snapshot = snapshot; spend.checkedAt = Date.now(); }
    })
    .finally(() => { spend.running = null; if (spend.script !== script) refreshSpend(spend.script); });
}

function spendNow({ spendScript, spendCacheSeconds }) {
  if (spend.script !== spendScript) Object.assign(spend, { script: spendScript, snapshot: null, checkedAt: 0 });
  if (!spend.snapshot || Date.now() - spend.checkedAt >= spendCacheSeconds * 1000) refreshSpend(spendScript);
  return spend.snapshot ?? { status: 'loading' };
}

function requestHost(req) {
  const host = req.headers.host ?? '';
  if (host === `127.0.0.1:${boundPort}` || host === `localhost:${boundPort}`) return { host, scheme: 'http' };
  if (tailnetHost.test(host)) return { host, scheme: 'https' };
}

const sameOrigin = (req, { host, scheme }) => req.headers.origin === `${scheme}://${host}`;

async function readJson(req, limit) {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw Object.assign(Error('Too large'), { status: 413 });
  }
  try { return JSON.parse(body); } catch { throw Object.assign(Error('Bad JSON'), { status: 400 }); }
}

const send = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
const refuse = (res, status, error) => send(res, status, { ok: false, delivered: false, saved: false, error });

async function decision(req, res, from) {
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  if (!sameOrigin(req, from)) return refuse(res, 403, 'Cross-origin request refused');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return refuse(res, 415, 'Send JSON');
  let input;
  try { input = await readJson(req, 16384); } catch (error) { return refuse(res, error.status, error.message); }
  const { laneId: id, askId, option = '', comment = '' } = input ?? {};
  if ([id, askId, option, comment].some(value => typeof value !== 'string') || !askId.trim() || askId.length > 2000 ||
      option.length > 200 || comment.length > 4000 || !(option.trim() || comment.trim())) {
    return refuse(res, 400, 'Choose an option or write a comment');
  }
  const lane = (await readConfig()).lanes.find(entry => entry.id === id);
  if (!lane) return refuse(res, 404, 'Unknown lane');
  let ask;
  try {
    const state = await laneJson(lane, '/api/state', AbortSignal.timeout(LANE_TIMEOUT_MS));
    ask = (state.needs_owner ?? []).find(item => item?.id === askId);
  } catch (error) {
    return refuse(res, 502, `${lane.label}: ${laneError(error)}`);
  }
  if (!ask) return refuse(res, 404, 'That decision is no longer waiting');
  const options = normalizeOptions(ask.options);
  const choice = option.trim()
    ? (options.find(item => item.id === option) ?? options.find(item => item.label === option))
    : null;
  if (option.trim() && !choice?.label) return refuse(res, 400, 'Unknown option');
  // progress-board's POST /api/owner-reply contract: same-host Origin, JSON {id, title, option: <label>, answer}.
  let upstream;
  try {
    upstream = await fetch(lane.origin + '/api/owner-reply', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Origin: lane.origin },
      body: JSON.stringify({ id: askId, title: text(ask.title, 1000) || askId.slice(0, 1000), option: choice?.label ?? '', answer: comment.trim() }),
    });
  } catch (error) {
    return refuse(res, 502, `${lane.label}: ${laneError(error)}`);
  }
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return refuse(res, 502, `${lane.label} refused the reply (HTTP ${upstream.status})`);
  }
  const receipt = await upstream.json().catch(() => ({}));
  const saved = receipt.saved === true || Boolean(receipt.saved_at);
  const error = text(receipt.deliveryError ?? receipt.delivery_error, 400);
  return send(res, 200, { ok: saved, delivered: receipt.delivered === true, saved, ...(error ? { error } : {}) });
}

async function serveDigest(req, res, path) {
  if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
  let name;
  try { name = decodeURIComponent(path.slice('/digests/'.length)); } catch { return res.writeHead(400).end('Bad digest name'); }
  if (!digestName.test(name)) return res.writeHead(400).end('Bad digest name');
  const { digestsDir } = await readConfig();
  let root;
  try { root = await realpath(digestsDir ?? ''); } catch { return res.writeHead(404).end('No digests'); }
  const candidate = join(root, name);
  const resolved = await realpath(candidate).catch(() => null);
  if (!resolved) return res.writeHead(404).end('Digest not found');
  if (!resolved.startsWith(root + sep)) return res.writeHead(403).end('Digest outside digestsDir');
  const body = await readFile(resolved);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'X-Frame-Options': 'SAMEORIGIN',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'",
  });
  return res.end(req.method === 'HEAD' ? undefined : body);
}

async function servePage(req, res) {
  const html = await readFile(join(here, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) =>
    `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src ${scripts.join(' ')}; style-src 'unsafe-inline'; connect-src 'self'; ` +
      "img-src 'self' data:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  // Host is checked on every route so a rebinding DNS name cannot read the inbox.
  const from = requestHost(req);
  if (!from) return res.writeHead(403).end('Unknown host');
  const path = req.url.split('?', 1)[0];
  try {
    if (path === '/api/decision') return await decision(req, res, from);
    if (path.startsWith('/digests/')) return await serveDigest(req, res, path);
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    if (path === '/') return await servePage(req, res);
    if (path === '/api/health') return send(res, 200, { ok: true, lanes: (await readConfig()).lanes.length });
    if (path === '/api/overview') return send(res, 200, await overview());
    if (path === '/api/spend') return send(res, 200, spendNow(await readConfig()));
    return res.writeHead(404).end('Not found');
  } catch (error) {
    if (!res.headersSent) send(res, 500, { ok: false, error: text(error?.message, 300) || 'Server error' });
    else res.end();
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
server.listen(port, '127.0.0.1', () => {
  boundPort = server.address().port;
  console.log(`Command board listening at http://127.0.0.1:${boundPort}`);
  spendNow(startupConfig);
});
