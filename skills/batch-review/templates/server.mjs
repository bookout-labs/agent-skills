import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 4739);
const choices = ['approve', 'hold', 'deny', 'supersede'];
const threadPath = process.env.REVIEW_COORDINATOR_THREAD_FILE;
const cli = process.env.REVIEW_T3_CLI;
// Private settings: $AGENT_TOOLS_CONFIG or ~/.config/agent-tools.json (privateRoot, brandName).
const expandHome = p => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
function readSettings() {
  const file = expandHome(process.env.AGENT_TOOLS_CONFIG ?? '~/.config/agent-tools.json');
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT' && !process.env.AGENT_TOOLS_CONFIG) return {};
    throw error;
  }
}
const settings = readSettings();
const privateRootSetting = process.env.AGENT_PRIVATE_ROOT ?? settings.privateRoot ?? '~/private-work';
const privateRoot = await realpath(expandHome(privateRootSetting));

function requirePrivate(path) {
  if (!path.startsWith(privateRoot + sep)) throw new Error(`Review files belong under ${privateRootSetting}.`);
  return path;
}

const dataPath = requirePrivate(await realpath(resolve(process.env.REVIEW_DATA_FILE ?? join(here, 'data.json'))));
const receiptTarget = resolve(process.env.REVIEW_RECEIPT_FILE ?? join(dirname(dataPath), 'receipt.json'));
const receiptDir = requirePrivate(await realpath(dirname(receiptTarget)));
const receiptPath = join(receiptDir, basename(receiptTarget));
if (receiptPath === dataPath) throw new Error('Use a separate receipt file.');

const dataBytes = await readFile(dataPath);
const data = JSON.parse(dataBytes);
const brandName = data.brandName ?? settings.brandName ?? 'Batch Review';
const publicData = Buffer.from(JSON.stringify({ ...data, brandName }));
const items = new Map(data.items.map(item => [item.id, item]));
if (!data.title || items.size !== data.items.length || data.items.some(item =>
  !/^[\w-]+$/.test(item.id) || !item.title || !item.category || !Array.isArray(item.options) ||
  !item.options.length || new Set(item.options).size !== item.options.length ||
  item.options.some(option => !choices.includes(option)) ||
  (item.comparison && (item.comparison.length !== 2 || !item.priority)))) throw new Error('Invalid review dataset.');

const html = await readFile(join(here, 'index.html'), 'utf8');
const tokens = await readFile(join(here, 'tokens.css'));
function cspHash(tag) {
  const source = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
  return `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
}
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': `default-src 'none'; script-src ${cspHash('script')}; style-src 'self' ${cspHash('style')}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function send(res, status, value, type = 'application/json') {
  const body = type === 'application/json' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value;
  res.writeHead(status, { ...headers, 'Content-Type': `${type}; charset=utf-8` }).end(body);
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readReceipt() {
  try {
    const info = await lstat(receiptPath);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600) throw new Error('Receipt must be a private regular file.');
    return JSON.parse(await readFile(receiptPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { revision: 0, status: 'draft', review: {} };
    throw error;
  }
}

async function writeReceipt(receipt) {
  const temp = join(receiptDir, `.receipt-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, receiptPath);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function readInput(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'Send application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) fail(413, 'Review exceeds the size limit.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { fail(400, 'Invalid JSON.'); }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateInput(input) {
  if (!object(input) || !Number.isSafeInteger(input.revision) || input.revision < 0 || !object(input.review)) {
    fail(400, 'Invalid review revision or decisions.');
  }
  return Object.fromEntries(Object.entries(input.review).map(([id, entry]) => {
    const item = items.get(id);
    if (!item || !object(entry)) fail(400, 'Unknown review item.');
    const { decision = '', comment = '', enabled } = entry;
    if ((decision !== '' && !item.options.includes(decision)) || typeof comment !== 'string' ||
        comment.length > 4000 || (enabled !== undefined && (!item.toggle || typeof enabled !== 'boolean'))) {
      fail(400, 'Invalid decision, toggle or comment.');
    }
    return [id, { decision, comment, ...(enabled !== undefined && { enabled }) }];
  }));
}

function summaryText(review) {
  const counts = choices.map(choice => `${Object.values(review).filter(entry => entry.decision === choice).length} ${choice}`);
  const reviewed = Object.values(review).filter(entry => entry.decision).length;
  return `${counts.join(' · ')}\n${reviewed} reviewed · ${items.size - reviewed} pending`;
}
function coordinatorResult(stdout) {
  // ACP can print diagnostics around its JSON result.
  const json = stdout.match(/^[ \t]*\{[^\r\n]*\}[ \t]*\r?$|^\{\r?\n[\s\S]*?^\}[ \t]*\r?$/gm) ?? [];
  for (const candidate of json.reverse()) {
    let wrapper;
    try { wrapper = JSON.parse(candidate); } catch { continue; }
    let result = wrapper.structuredContent ?? wrapper;
    if (!wrapper.structuredContent && Array.isArray(wrapper.content)) {
      for (const { text } of wrapper.content) {
        if (typeof text !== 'string') continue;
        try { result = JSON.parse(text); break; } catch {}
      }
    }
    if (wrapper.isError === true) return { code: result?.code ?? 'rejected' };
    if (['started', 'queued', 'steered', 'restarted'].includes(result?.delivery)) {
      return { delivered: true, delivered_at: new Date().toISOString() };
    }
  }
  return {};
}

async function deliverToCoordinator({ threadPath, cli, message, submissionId }) {
  const failed = reason => ({ delivered: false, delivery_error: `${reason} Use Copy Summary or retry.` });
  let marker;
  try {
    if (threadPath) marker = (await readFile(threadPath, 'utf8')).trim().split(/\s+/)[0];
  } catch (error) {
    if (error.code !== 'ENOENT') return failed('The coordinator thread file could not be read.');
  }
  const threadId = marker || process.env.T3CODE_THREAD_ID?.trim();
  if (!threadId || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(threadId)) {
    return failed('The coordinator thread is not configured.');
  }

  const { T3_ACP_MCP_NODE: runner, T3_ACP_MCP_ENTRYPOINT: entrypoint,
    T3_ACP_MCP_ENDPOINT: endpoint, T3_ACP_MCP_AUTHORIZATION: authorization } = process.env;
  const options = { timeout: 15_000, maxBuffer: 1024 * 1024 };
  if (runner && endpoint && authorization) {
    try {
      const { stdout } = await exec(runner, [
        ...(entrypoint ? [entrypoint] : []),
        'acp-mcp-call', 't3_thread_send',
        JSON.stringify({ threadId, message, mode: 'queue', clientRequestId: submissionId }),
      ], { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      const result = coordinatorResult(stdout);
      if (result.delivered) return result;
      if (result.code !== 'parent_not_active') {
        return failed(result.code ? 'T3 rejected coordinator delivery.' : 'T3 did not confirm coordinator delivery.');
      }
      if (!cli) return failed('T3 requires an active coordinator turn for ACP delivery.');
    } catch (error) {
      // A timeout or unknown error might follow an accepted send. Avoid a second transport.
      if (!cli || !/MCP endpoint responded with HTTP 401\b/.test(error.stderr ?? '')) {
        return failed('The T3 ACP call could not confirm coordinator delivery.');
      }
    }
  }
  if (!cli) return failed('No T3 coordinator delivery session is configured.');

  // The local T3 CLI uses the host owner's supported session when there is no live ACP turn.
  try {
    const { stdout } = await exec(cli, ['thread', 'send', '--json', threadId, message], options);
    const result = coordinatorResult(stdout);
    if (result.delivered) return result;
  } catch {}
  return failed('The local T3 CLI could not confirm coordinator delivery.');
}

async function save(input, submitting) {
  const review = validateInput(input);
  const current = await readReceipt();
  if (current.revision !== input.revision) fail(409, 'This review changed in another window. Reload to continue.');
  if (current.status === 'submitted') {
    if (!submitting || !isDeepStrictEqual(current.review, review)) fail(409, 'This review has already been submitted.');
    if (current.coordinator.delivered) return current;
  }
  const now = new Date().toISOString();
  const receipt = current.status === 'submitted' ? current : {
    revision: current.revision + 1,
    status: submitting ? 'submitted' : 'draft',
    saved_at: now,
    review,
    ...(submitting && {
      submitted_at: now,
      submission_id: randomUUID(),
      coordinator: { delivered: false },
    }),
  };
  if (current.status !== 'submitted') await writeReceipt(receipt);
  if (submitting) {
    const message = [
      `[${brandName} batch review submitted] ${data.title}`,
      `Receipt: ${receiptPath}`,
      `Submission: ${receipt.submission_id}`,
      summaryText(review),
    ].join('\n');
    receipt.coordinator = await deliverToCoordinator({ threadPath, cli, message, submissionId: receipt.submission_id });
    await writeReceipt(receipt);
  }
  return receipt;
}

let writes = Promise.resolve();
function enqueue(operation) {
  const result = writes.then(operation);
  writes = result.catch(() => {});
  return result;
}

const server = createServer(async (req, res) => {
  const { host, origin } = req.headers;
  const port = server.address().port;
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
      (origin && origin !== `http://${host}`) || (req.method === 'POST' && origin !== `http://${host}`)) {
    return send(res, 403, { error: 'Only same-origin local review requests are accepted.' });
  }
  try {
    const path = new URL(req.url, `http://${host}`).pathname;
    if (req.method === 'GET') {
      if (path === '/') return send(res, 200, html, 'text/html');
      if (path === '/tokens.css') return send(res, 200, tokens, 'text/css');
      if (path === '/api/review-data') return send(res, 200, publicData);
      if (path === '/api/decisions') return send(res, 200, await readReceipt());
      if (path === '/favicon.ico') return res.writeHead(204, headers).end();
    }
    if (req.method === 'POST' && ['/api/save-draft', '/api/submit-review'].includes(path)) {
      const input = await readInput(req);
      return send(res, 200, await enqueue(() => save(input, path === '/api/submit-review')));
    }
    send(res, 404, { error: 'Page not found.' });
  } catch (error) {
    send(res, error.status ?? 500, { error: error.status ? error.message : 'The private review could not be read or saved.' });
  }
});

server.listen(port, '127.0.0.1', () => console.log(`${brandName} review at http://127.0.0.1:${server.address().port}`));
