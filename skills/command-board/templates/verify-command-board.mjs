// Verifies the Command Board end to end against synthetic upstream Progress Boards. Nothing here is real data.
// Usage: node verify-command-board.mjs   (set PLAYWRIGHT_MODULE=/path/to/node_modules/playwright if `playwright` is not importable)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const skillDir = dirname(here);
const serverPath = join(here, 'server.mjs');
const servicePath = join(here, 'command-service.mjs');
// Tailnet MagicDNS suffix, assembled so this fixture never reads as a real tailnet host.
const TS_NET = ['ts', 'net'].join('.');
const modelPath = resolve(process.env.COMMAND_BOARD_MODEL ?? join(homedir(), '.agents/skills/progress-board/templates/board-model.mjs'));
const model = await import(pathToFileURL(modelPath).href);

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`ok   ${name}`); return; }
  failures.push(name);
  console.log(`FAIL ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

// ---------- synthetic upstream Progress Board ----------
const at = minutes => new Date(Date.now() + minutes * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const syntheticState = () => ({
  ui_version: 8,
  brief: { headline: 'Synthetic lane: invoices export is in review; the scheduler is building.' },
  batches: [
    { issue: 101, label: 'Invoice export #101', progress: 90, eta: at(90), status: 'review', gates: { Plan: 'done', Build: 'done', PR: 'review', Merged: 'pending' }, explain: { now: 'Waiting on the pilot approval.' } },
    { issue: 102, label: 'Report scheduler #102', progress: 40, eta: at(60 * 30), gates: { Plan: 'done', Build: 'building', PR: 'pending', Merged: 'pending' } },
    { issue: 104, label: 'Future work', progress: 0, gates: { Plan: 'pending' } },
    { issue: 103, label: 'Workspace search #103', progress: 15, eta: 'soon-ish', gates: { Plan: 'building' } },
    { issue: 100, label: 'Login audit trail #100', progress: 100, status: 'done', gates: { Plan: 'done', Build: 'done', PR: 'done', Merged: 'done' }, explain: { now: 'Live for every workspace.' } },
  ],
  fleet: [
    { lane: 'Scheduler worker · building', status: 'building', eta: at(120), explain: { now: 'Saving weekly schedules works.' } },
    { lane: 'Future worker', status: 'pending' },
    { lane: 'Finished worker', status: 'done' },
  ],
  milestones: [
    { at: at(-30), status: 'done', title: 'Login audit trail shipped', summary: 'Every sign-in is now recorded for admins.' },
    { at: at(-10), status: 'building', label: 'Scheduler build started' },
  ],
  needs_owner: [
    { id: 'approve-invoice-pilot-101', title: 'Approve the invoice export pilot', summary: 'Checks passed and review signed off. <img src=x onerror=alert(1)>',
      url: 'https://example.invalid/pull/101', details: { problem: 'Exports are ready for one pilot workspace.', facts: ['218 checks passed', 'Feature flag limits it to one workspace'] },
      options: [{ id: 'approve', label: 'Approve the pilot', recommended: true }, { id: 'hold', label: 'Hold the pilot' }] },
    { id: 'name-scheduler-default', title: 'Pick the default schedule day', summary: 'Reply with a weekday.', details: { facts: [] }, options: [] },
  ],
  rollout: [],
});

function mockBoard() {
  const mock = { state: syntheticState(), replies: {}, received: [], hideAsks: false };
  const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  mock.server = createServer(async (req, res) => {
    const { port } = mock.server.address();
    const { host, origin } = req.headers;
    // Mirrors progress-board's isLocalDashboardRequest and ownerReply validation.
    const local = [`127.0.0.1:${port}`, `localhost:${port}`].includes(host) && (!origin || origin === `http://${host}`);
    const path = req.url.split('?', 1)[0];
    if (path === '/api/state' && req.method === 'GET') {
      return json(res, 200, { ...mock.state, needs_owner: mock.hideAsks ? [] : mock.state.needs_owner, owner_replies: local ? mock.replies : {} });
    }
    if (path === '/api/live-sync' && req.method === 'GET') return json(res, 200, { enabled: false });
    if (path === '/api/owner-reply' && req.method === 'POST') {
      if (!local) return res.writeHead(403).end();
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return res.writeHead(415).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      const { id, title, option = '', answer = '' } = input;
      if ([id, title, option, answer].some(value => typeof value !== 'string') || !id.trim() || !title.trim() || !(option.trim() || answer.trim())) {
        return res.writeHead(400).end();
      }
      mock.received.push({ body: input, headers: req.headers });
      const saved = { saved_at: new Date().toISOString(), clipboard_text: [title, option && `Choice: ${option}`, answer && `Answer: ${answer}`].filter(Boolean).join('\n\n'), delivered: true };
      mock.replies[id] = saved;
      return json(res, 200, { ...saved, ok: true, saved: true });
    }
    res.writeHead(404).end();
  });
  return new Promise(done => mock.server.listen(0, '127.0.0.1', () => { mock.port = mock.server.address().port; done(mock); }));
}

const freePort = () => new Promise(done => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); });
});

function startBoard(dir) {
  return new Promise(done => {
    const child = spawn(process.execPath, [serverPath, '--dir', dir, '--board-model', modelPath], {
      env: { ...process.env, COMMAND_BOARD_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); done({ code: 'timeout', stderr: err }); }, 8000);
    child.stdout.on('data', chunk => {
      out += chunk;
      const port = /listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
      if (port) { clearTimeout(timer); done({ child, port: Number(port) }); }
    });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('exit', code => { clearTimeout(timer); done({ code, stderr: err }); });
  });
}

function http(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json;
        try { json = JSON.parse(text); } catch {}
        done({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', fail);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

// ---------- fixture ----------
const root = await mkdtemp(join(tmpdir(), 'command-board-verify-'));
const boardDir = join(root, 'board');
const digests = join(boardDir, 'digests');
await mkdir(digests, { recursive: true });
const digestHtml = title => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>Synthetic digest.</p></body></html>`;
await writeFile(join(digests, 'older-wave.html'), digestHtml('Older synthetic wave'));
await writeFile(join(digests, 'newer-wave.html'), digestHtml('Newer synthetic wave'));
await writeFile(join(digests, 'notes.txt'), 'not a digest');
await writeFile(join(root, 'outside.html'), digestHtml('Outside secret'));
await symlink(join(root, 'outside.html'), join(digests, 'escape.html'));
await utimes(join(digests, 'older-wave.html'), new Date(Date.now() - 7200e3), new Date(Date.now() - 7200e3));
await utimes(join(digests, 'newer-wave.html'), new Date(Date.now() - 600e3), new Date(Date.now() - 600e3));

// Fast offline stand-ins for factory-scorecard's spend-ledger.ts --days 7 --json. The ledger carries
// private-looking fields so the test proves /api/spend passes only aggregate totals.
const spendRuns = join(root, 'spend-runs.log');
const syntheticLedger = {
  window: { start: at(-7 * 24 * 60), end: at(0), days: 7 }, totalUsd: 1234.5678, complete: false,
  unpricedModels: [{ model: 'gpt-mock-unpriced', source: 'codex', replies: 3, tokens: { input: 400000, cache_read: 11500000, output: 1 }, usd: 'unpriced' }],
  byModel: [
    { model: 'gpt-mock-sol', source: 'codex', usd: 34.4444, replies: 5, tokens: { input: 1 } },
    { model: 'claude-mock-opus', source: 'claude', usd: 1000.1234, replies: 8, tokens: { input: 1 } },
    { model: 'gpt-mock-unpriced', source: 'codex', usd: 'unpriced', replies: 3, tokens: { input: 400000 } },
    { model: 'claude-mock-sonnet', source: 'claude', usd: 200, replies: 2, tokens: { input: 1 } },
    { model: 'claude-mock-haiku', source: 'claude', usd: 0.5, replies: 1, tokens: { input: 1 } },
    { model: '/tmp/private-fixture/session.jsonl', source: 'claude', usd: 999999, replies: 1, tokens: { input: 1 } },
  ],
  bySource: { claude: { usd: 1200.1234, unpricedTokens: 0, replies: 10 }, codex: { usd: 34.4444, unpricedTokens: 11900001, replies: 8 },
    '../private-source': { usd: 5, unpricedTokens: 0, replies: 1 } },
  byWork: [{ work: '/tmp/private-fixture/.claude/projects/customer-acme/session.jsonl', usd: 9 }],
  prompt: 'PRIVATE CUSTOMER TEXT', perMergedPr: null, replies: 18,
};
const spendOk = join(root, 'spend-ok.ts');
await writeFile(spendOk, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(spendRuns)}, process.argv.slice(2).join(' ') + '\\n');
await new Promise(done => setTimeout(done, 800));
console.log(${JSON.stringify(JSON.stringify(syntheticLedger))});
`);
const spendFail = join(root, 'spend-fail.ts');
await writeFile(spendFail, `console.error('/tmp/private-fixture/session.jsonl: PRIVATE CUSTOMER TEXT');\nprocess.exit(1);\n`);
const spendRunCount = () => existsSync(spendRuns) ? readFileSync(spendRuns, 'utf8').trim().split('\n').length : 0;

const mock = await mockBoard();
const offlinePort = await freePort();
const config = {
  title: 'Synthetic Command Board', port: 4725, digestsDir: 'digests', spendScript: spendOk, spendCacheSeconds: 600,
  lanes: [
    { id: 'app', label: 'App', url: `http://127.0.0.1:${mock.port}`, publicUrl: `https://board-example.tailnet-example.${TS_NET}:4723/` },
    { id: 'engine', label: 'Engine', url: `http://localhost:${offlinePort}` },
  ],
};
await writeFile(join(boardDir, 'config.json'), JSON.stringify(config, null, 2));

// ---------- SSRF: non-loopback lane URLs refuse to start ----------
for (const url of ['http://10.0.0.5:4723', 'http://127.0.0.1.example.invalid:4723', 'https://127.0.0.1:4723', 'http://user:pw@127.0.0.1:4723',
  'http://127.0.0.1:4723/api', 'http://[::1]:4723', 'file:///etc/passwd', 'http://169.254.169.254:80']) {
  const dir = await mkdtemp(join(root, 'ssrf-'));
  await writeFile(join(dir, 'config.json'), JSON.stringify({ lanes: [{ id: 'bad', label: 'Bad', url }] }));
  const result = await startBoard(dir);
  result.child?.kill();
  check(`SSRF: lane url ${url} is refused at startup`, result.code === 1 && /must be http:\/\/127\.0\.0\.1/.test(result.stderr), result.stderr || result.code);
}

const board = await startBoard(boardDir);
if (!board.port) {
  console.log(`FAIL server did not start: ${board.stderr}`);
  process.exit(1);
}
const { port } = board;
const base = `http://127.0.0.1:${port}`;
const spendUntil = async (status, ms = 10000) => {
  const until = Date.now() + ms;
  let last;
  do {
    last = await http(port, '/api/spend');
    if (last.json?.status === status) return last;
    await new Promise(done => setTimeout(done, 100));
  } while (Date.now() < until);
  return last;
};

try {
  // ---------- 7-day spend ----------
  // The board starts the ledger at boot; it sleeps 800 ms, so the first reads must not wait for it.
  const coldSpend = await http(port, '/api/spend');
  check('GET /api/spend on cold boot → 200 {status:"loading"} immediately', coldSpend.status === 200 && isDeepStrictEqual(coldSpend.json, { status: 'loading' }), coldSpend.text);
  const busyOverview = await http(port, '/api/overview');
  const busyPage = await http(port, '/');
  const stillCounting = await http(port, '/api/spend');
  check('/api/overview and / answer while the ledger is still running', busyOverview.status === 200 && busyPage.status === 200 &&
    stillCounting.json?.status === 'loading', { overview: busyOverview.status, page: busyPage.status, spend: stillCounting.json });
  const spendOkReply = await spendUntil('ok');
  const runsAfterFirst = spendRunCount();
  check('/api/spend returns only aggregate totals', isDeepStrictEqual({ ...spendOkReply.json, updatedAt: 'x' }, {
    status: 'ok', totalUsd: 1234.57, windowDays: 7,
    bySource: { claude: { usd: 1200.12, unpricedTokens: 0 }, codex: { usd: 34.44, unpricedTokens: 11900001 } },
    topModels: [{ model: 'claude-mock-opus', source: 'claude', usd: 1000.12 }, { model: 'claude-mock-sonnet', source: 'claude', usd: 200 }, { model: 'gpt-mock-sol', source: 'codex', usd: 34.44 }],
    unpricedTokens: 11900001, unpricedModels: [{ model: 'gpt-mock-unpriced', source: 'codex', tokens: 11900001 }], updatedAt: 'x',
  }) && model.isIsoTime(spendOkReply.json.updatedAt.replace(/\.\d{3}Z$/, 'Z')), spendOkReply.json);
  check('/api/spend leaks no paths, prompts or work keys', !/private|session\.jsonl|customer|byWork|prompt/i.test(spendOkReply.text), spendOkReply.text);
  check('spend ledger is called with --days 7 --json', readFileSync(spendRuns, 'utf8').trim().split('\n')[0] === '--days 7 --json');
  await http(port, '/api/spend');
  await http(port, '/api/spend');
  check('/api/spend is cached for spendCacheSeconds (one ledger run)', runsAfterFirst === 1 && spendRunCount() === 1, spendRunCount());

  await writeFile(join(boardDir, 'config.json'), JSON.stringify({ ...config, spendScript: spendFail }));
  const failedSpend = await spendUntil('unavailable');
  check('a failing spend script → {status:"unavailable"} with no stderr leak', isDeepStrictEqual(failedSpend.json, { status: 'unavailable' }), failedSpend.text);
  await writeFile(join(boardDir, 'config.json'), JSON.stringify({ ...config, spendScript: join(root, 'missing-spend.ts') }));
  const missingSpend = await spendUntil('unavailable');
  check('a missing spend script → {status:"unavailable"}', isDeepStrictEqual(missingSpend.json, { status: 'unavailable' }), missingSpend.text);
  await writeFile(join(boardDir, 'config.json'), JSON.stringify(config, null, 2));
  check('restoring spendScript recomputes the spend', (await spendUntil('ok')).json?.totalUsd === 1234.57 && spendRunCount() === 2, spendRunCount());

  // ---------- binding ----------
  const lsof = spawnSync(existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 15000 }).stdout;
  check('server listens on 127.0.0.1 only', lsof.includes(`127.0.0.1:${port}`) && !/\*:\d+|0\.0\.0\.0|\[::\]/.test(lsof), lsof);

  // ---------- health + overview ----------
  const health = await http(port, '/api/health');
  check('GET /api/health → 200 {ok:true, lanes:2}', health.status === 200 && isDeepStrictEqual(health.json, { ok: true, lanes: 2 }), health.text);

  const overview = (await http(port, '/api/overview')).json;
  const expected = model.overallProgress(mock.state);
  const [app, engine] = overview.lanes;
  check('overview: online lane reports progress-board percent', app.online === true && app.percent === expected.percent && app.total === expected.total, app);
  check('overview: offline lane degrades without breaking the board', engine.online === false && typeof engine.error === 'string' && engine.error.length > 0 && app.online, engine);
  check('overview: overall progress counts online lanes honestly', overview.overall.percent === expected.percent && overview.overall.online === 1 && overview.overall.lanes === 2, overview.overall);
  check('overview: needs_owner tagged with laneId, laneLabel, laneUrl', overview.needsOwner.length === 2 &&
    overview.needsOwner.every(ask => ask.laneId === 'app' && ask.laneLabel === 'App' && ask.laneUrl === config.lanes[0].publicUrl), overview.needsOwner);
  check('overview: active batches and jobs carry valid ISO ETAs', overview.active.some(item => item.kind === 'batch' && model.isIsoTime(item.eta)) &&
    overview.active.some(item => item.kind === 'job' && model.isIsoTime(item.eta)) && overview.active.every(item => item.eta === null || model.isIsoTime(item.eta)), overview.active);
  check('overview: invalid ETA prose is dropped', overview.active.find(item => item.key === '103')?.eta === null);
  check('overview: finished batches and workers are not active', !overview.active.some(item => item.key === '100' || item.title === 'Finished worker'));
  check('overview: pending work stays out of active counts', !overview.active.some(item => item.key === '104' || item.title === 'Future worker'));
  const authored = mock.state.brief;
  mock.state.brief = { generated: true, headline: 'An old planning headline' };
  const generated = (await http(port, '/api/overview')).json.lanes[0];
  check('overview: generated headlines follow the current work', generated.headline === model.boardReadout(mock.state).headline, generated);
  mock.state.brief = authored;
  check('overview: shipped includes done milestones and finished batches', overview.shipped.some(item => item.title === 'Login audit trail shipped') &&
    overview.shipped.some(item => item.title === 'Login audit trail #100') && !overview.shipped.some(item => item.title === 'Scheduler build started'), overview.shipped);
  check('overview: lane and overall ETA are the latest active ETA', app.eta === overview.active.map(item => item.eta).filter(Boolean).sort().at(-1) && overview.overall.eta === app.eta);
  check('overview: digests list .html newest first, contained only', isDeepStrictEqual(overview.digests.map(digest => digest.name), ['newer-wave.html', 'older-wave.html']) &&
    overview.digests[0].title === 'Newer synthetic wave', overview.digests);

  // ---------- host / CSRF ----------
  check('foreign Host is refused (DNS rebinding)', (await http(port, '/api/overview', { headers: { Host: 'attacker.example:80' } })).status === 403);
  check('tailnet MagicDNS Host is accepted', (await http(port, '/api/health', { headers: { Host: `board-example.tailnet-example.${TS_NET}:4725` } })).status === 200);
  check('lookalike ts.net Host is refused', (await http(port, '/api/health', { headers: { Host: `evil.${TS_NET}.attacker.example` } })).status === 403);

  const decide = (body, headers = {}) => http(port, '/api/decision', { method: 'POST', body, headers: { 'Content-Type': 'application/json', Origin: base, ...headers } });
  const valid = { laneId: 'app', askId: 'approve-invoice-pilot-101', option: 'approve', comment: 'Ship it' };
  const before = mock.received.length;
  check('foreign Origin POST /api/decision → 403', (await decide(valid, { Origin: 'https://attacker.example' })).status === 403);
  check('missing Origin POST /api/decision → 403', (await http(port, '/api/decision', { method: 'POST', body: valid, headers: { 'Content-Type': 'application/json' } })).status === 403);
  check('tailnet Host with http Origin → 403', (await decide(valid, { Host: `board-example.tailnet-example.${TS_NET}:4725`, Origin: `http://board-example.tailnet-example.${TS_NET}:4725` })).status === 403);
  check('non-JSON POST → 415', (await decide('laneId=app', { 'Content-Type': 'application/x-www-form-urlencoded' })).status === 415);
  check('refused requests never reached the lane', mock.received.length === before);
  check('unknown lane → 404', (await decide({ ...valid, laneId: 'nowhere' })).status === 404);
  check('unknown ask → 404', (await decide({ ...valid, askId: 'nope' })).status === 404);
  check('unknown option → 400', (await decide({ ...valid, option: 'launch-anyway' })).status === 400);
  check('empty decision → 400', (await decide({ ...valid, option: '', comment: ' ' })).status === 400);
  const offline = await decide({ ...valid, laneId: 'engine' });
  check('offline lane decision → 502 receipt', offline.status === 502 && offline.json.ok === false && offline.json.saved === false && offline.json.error, offline.json);

  const reply = await decide({ ...valid, url: 'http://169.254.169.254/latest' });
  const sent = mock.received.at(-1);
  check('valid 1-tap decision → 200 {ok, delivered, saved}', reply.status === 200 && isDeepStrictEqual(reply.json, { ok: true, delivered: true, saved: true }), reply.json);
  check('lane received the exact owner-reply payload', isDeepStrictEqual(sent?.body, { id: 'approve-invoice-pilot-101', title: 'Approve the invoice export pilot', option: 'Approve the pilot', answer: 'Ship it' }), sent?.body);
  check('proxy sends lane-origin Origin + JSON content type', sent?.headers.origin === `http://127.0.0.1:${mock.port}` && sent?.headers['content-type'] === 'application/json', sent?.headers);
  check('body-supplied URLs are ignored (lane comes from config)', mock.received.length === before + 1);
  const tailnet = await decide({ laneId: 'app', askId: 'name-scheduler-default', option: '', comment: 'Monday' },
    { Host: `board-example.tailnet-example.${TS_NET}:4725`, Origin: `https://board-example.tailnet-example.${TS_NET}:4725` });
  check('same-origin tailnet comment-only decision → 200', tailnet.status === 200 && mock.received.at(-1)?.body.answer === 'Monday', tailnet.json);
  const answered = (await http(port, '/api/overview')).json.needsOwner.find(ask => ask.id === 'approve-invoice-pilot-101');
  check('overview shows the answered receipt', answered?.reply?.option === 'Approve the pilot' && answered.reply.delivered === true, answered?.reply);
  mock.replies = {};

  // ---------- digests ----------
  const digest = await http(port, '/digests/newer-wave.html');
  check('digest served with X-Frame-Options SAMEORIGIN', digest.status === 200 && digest.headers['x-frame-options'] === 'SAMEORIGIN' && digest.text.includes('Newer synthetic wave'));
  for (const [path, codes] of [['/digests/../config.json', [400]], ['/digests/..%2Fconfig.json', [400]], ['/digests/%2e%2e%2fconfig.json', [400]],
    ['/digests/..%2F..%2Foutside.html', [400]], ['/digests/escape.html', [403]], ['/digests/notes.txt', [400]], ['/digests/missing.html', [404]]]) {
    const result = await http(port, path);
    check(`digest ${path} → ${codes.join('/')}`, codes.includes(result.status) && !result.text.includes('Outside secret'), result.status);
  }

  // ---------- live config edits stay validated ----------
  await writeFile(join(boardDir, 'config.json'), JSON.stringify({ ...config, lanes: [{ id: 'bad', label: 'Bad', url: 'http://10.1.2.3:80' }] }));
  check('a non-loopback lane added while running is refused', (await http(port, '/api/overview')).status === 500);
  await writeFile(join(boardDir, 'config.json'), JSON.stringify(config, null, 2));

  // ---------- page security ----------
  const page = await http(port, '/');
  check('page CSP forbids external requests and inline handlers', /default-src 'none'/.test(page.headers['content-security-policy']) &&
    /script-src 'sha256-/.test(page.headers['content-security-policy']) && !/unsafe-inline'[^;]*;\s*connect/.test(page.headers['content-security-policy'].split('script-src')[1].split(';')[0]));
  const html = readFileSync(join(here, 'index.html'), 'utf8');
  check('index.html makes no external requests', !/(?:src|href)=["']?(?:https?:)?\/\//i.test(html) && !/@import|url\(\s*["']?https?:/i.test(html));
  check('index.html has no inline event handlers or eval sinks', !/\son[a-z]+=|eval\(|new Function|document\.write|insertAdjacentHTML/i.test(html));

  // ---------- service helper ----------
  const plistName = `verify-${process.pid}`;
  const plistFile = join(homedir(), 'Library', 'LaunchAgents', `com.example-verify.${plistName}.plist`);
  const toolsConfig = join(root, 'agent-tools.json');
  await writeFile(toolsConfig, JSON.stringify({ launchdPrefix: 'com.example-verify' }));
  const printed = spawnSync(process.execPath, [servicePath, 'print-plist', '--dir', boardDir, '--name', plistName], { encoding: 'utf8', timeout: 15000, env: { ...process.env, AGENT_TOOLS_CONFIG: toolsConfig } });
  check('command-service label uses launchdPrefix from AGENT_TOOLS_CONFIG', printed.stdout.includes(`<key>Label</key><string>com.example-verify.${plistName}</string>`), printed.stdout + printed.stderr);
  const lintOptions = { input: printed.stdout, encoding: 'utf8', timeout: 15000 };
  const lint = process.platform === 'darwin' ? spawnSync('/usr/bin/plutil', ['-lint', '-'], lintOptions)
    : spawnSync('python3', ['-c', 'import plistlib, sys; plistlib.loads(sys.stdin.buffer.read())'], lintOptions);
  check('command-service print-plist generates a valid plist', printed.status === 0 && lint.status === 0, lint.stdout + lint.stderr + printed.stderr);
  const stableNode = existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath;
  check('plist uses stable node, ThrottleInterval 2, port 4725, KeepAlive', printed.stdout.includes(`<array><string>${stableNode}</string>`) &&
    printed.stdout.includes('<key>ThrottleInterval</key><integer>2</integer>') && printed.stdout.includes('<key>COMMAND_BOARD_PORT</key><string>4725</string>') &&
    printed.stdout.includes('<key>KeepAlive</key><true/>'), printed.stdout);
  check('print-plist installs nothing into LaunchAgents', !existsSync(plistFile));
  const service = readFileSync(servicePath, 'utf8');
  check('service: 15s spawnSync timeout and no kickstart right after bootstrap', service.includes('timeout: 15000') &&
    /launchctl\(\['bootstrap', domain, plist\]\);\n\s*\} else \{/.test(service));

  // ---------- positioning + binding guards across the skill ----------
  const files = [join(skillDir, 'SKILL.md'), ...readdirSync(here).map(name => join(here, name))].filter(file => existsSync(file));
  const banned = ['broker', 'age'].join('');
  check(`no file uses the word "${banned}"`, files.every(file => !readFileSync(file, 'utf8').toLowerCase().includes(banned)));
  check('nothing binds 0.0.0.0 or uses Funnel', files.every(file => file === fileURLToPath(import.meta.url) || !/0\.0\.0\.0|tailscale funnel/i.test(readFileSync(file, 'utf8'))));

  await browserChecks(base);
} finally {
  board.child.kill();
  mock.server.close();
}

// ---------- Playwright Chromium ----------
async function loadPlaywright() {
  try { return await import('playwright'); } catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
  if (!process.env.PLAYWRIGHT_MODULE) throw Error('Playwright is required: install `playwright` or set PLAYWRIGHT_MODULE=/path/to/node_modules/playwright');
  return createRequire(import.meta.url)(resolve(process.env.PLAYWRIGHT_MODULE));
}

function pageAudit() {
  const parse = value => {
    const match = /rgba?\(([^)]+)\)/.exec(value);
    if (!match) return null;
    const [r, g, b, a = 1] = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const over = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 });
  const luminance = ({ r, g, b }) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const background = element => {
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color && color.a > 0) { layers.push(color); if (color.a >= 1) break; }
    }
    return layers.reverse().reduce((base, layer) => over(layer, base), { r: 255, g: 255, b: 255, a: 1 });
  };
  const visible = element => {
    if (element.closest('[hidden]')) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const contrast = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const element = node.parentElement;
    if (!node.textContent.trim() || !element || element.closest('script,style') || !visible(element)) continue;
    const fg = parse(getComputedStyle(element).color);
    const bg = background(element);
    const color = over(fg, bg);
    const [hi, lo] = [luminance(color), luminance(bg)].sort((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    if (ratio < 4.5) contrast.push({ text: node.textContent.trim().slice(0, 40), ratio: Math.round(ratio * 100) / 100 });
  }
  const width = document.documentElement.clientWidth;
  const overflow = [...document.querySelectorAll('body *')].filter(visible).filter(element => {
    const rect = element.getBoundingClientRect();
    return rect.right > width + 0.5 || rect.left < -0.5;
  }).map(element => `${element.tagName.toLowerCase()}.${element.className}`).slice(0, 5);
  const clipped = [...document.querySelectorAll('.tab, .choice, .pill, .control')].filter(visible)
    .filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.textContent.trim());
  return { contrast, overflow, clipped, scroll: document.documentElement.scrollWidth - width, theme: getComputedStyle(document.body).backgroundColor };
}

async function browserChecks(origin) {
  const playwright = await loadPlaywright();
  const browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.BOARD_CHROME || undefined });
  try {
    const viewports = [{ width: 390, height: 844 }, { width: 420, height: 800 }, { width: 1440, height: 900 }];
    for (const viewport of viewports) {
      for (const colorScheme of ['light', 'dark']) {
        const name = `${viewport.width}×${viewport.height} ${colorScheme}`;
        const context = await browser.newContext({ viewport, colorScheme });
        const page = await context.newPage();
        const errors = [];
        const foreign = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        page.on('dialog', dialog => { errors.push(`dialog: ${dialog.message()}`); dialog.dismiss(); });
        page.on('request', req => { if (!req.url().startsWith(origin) && !req.url().startsWith('data:')) foreign.push(req.url()); });
        await page.goto(origin + '/');
        await page.waitForSelector('body[data-ready="true"]', { timeout: 5000 });
        await page.waitForSelector('#spend[data-status="ok"]', { timeout: 5000 });
        const tile = await page.$eval('#spend', node => ({ total: node.querySelector('.spend-total').textContent, split: node.querySelector('.spend-split').textContent,
          note: node.querySelector('.spend-note').textContent, text: node.textContent }));
        check(`${name}: spend tile shows the 7-day total, Claude vs Codex split and unpriced note`, tile.total === '$1,235' &&
          tile.split === 'Claude $1,200 · Codex $34.44' && tile.note.startsWith('+ 11.9M unpriced tokens · API-equivalent · updated ') && !/\$0(?![.\d]*[1-9])/.test(tile.text), tile);
        check(`${name}: Inbox is the default tab when decisions wait`, await page.getAttribute('#tab-inbox', 'aria-selected') === 'true');
        check(`${name}: asks without a source link render no link`, await page.locator('.ask', { hasText: 'Pick the default schedule day' }).getByRole('link', { name: 'View source' }).count() === 0);
        check(`${name}: hostile summary text is escaped`, (await page.locator('.ask').first().textContent()).includes('<img src=x onerror=alert(1)>') &&
          await page.locator('.ask img').count() === 0);

        for (const tab of ['inbox', 'overview', 'shipped']) {
          await page.click(`#tab-${tab}`);
          const audit = await page.evaluate(pageAudit);
          check(`${name} ${tab}: 0px horizontal overflow`, audit.scroll === 0 && audit.overflow.length === 0, audit);
          check(`${name} ${tab}: no clipped tab/button labels`, audit.clipped.length === 0, audit.clipped);
          check(`${name} ${tab}: text contrast ≥ 4.5:1`, audit.contrast.length === 0, audit.contrast.slice(0, 5));
        }

        await page.click('#tab-overview');
        const etas = await page.$$eval('#panel-overview time.eta', nodes => nodes.map(node => ({
          text: node.textContent, datetime: node.getAttribute('datetime'), color: getComputedStyle(node).color,
          muted: getComputedStyle(document.querySelector('#panel-overview .muted')).color,
        })));
        check(`${name}: overview ETAs render as muted "Est. …" <time>`, etas.length >= 3 &&
          etas.every(eta => /^Est\. (?:[A-Z][a-z]{2} \d{1,2}, (?:\d{4}, )?)?\d{1,2}:\d{2} [AP]M$/.test(eta.text) && eta.datetime && eta.color === eta.muted), etas);
        check(`${name}: offline lane shows an offline card`, await page.locator('#panel-overview .lane.offline').count() === 1);

        await page.click('#tab-shipped');
        await page.click('[data-digest="newer-wave.html"]');
        const frame = page.frameLocator('#panel-shipped iframe.viewer');
        check(`${name}: digest viewer loads the mounted digest`, (await frame.locator('h1').textContent({ timeout: 5000 })) === 'Newer synthetic wave');

        const before = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        await page.click('#theme');
        const toggled = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor }));
        check(`${name}: theme toggle switches Light/Dark`, toggled.theme === (colorScheme === 'dark' ? 'light' : 'dark') && toggled.bg !== before, toggled);
        const audit = await page.evaluate(pageAudit);
        check(`${name}: toggled theme keeps contrast ≥ 4.5:1`, audit.contrast.length === 0, audit.contrast.slice(0, 5));
        await page.click('#theme');

        if (viewport.width === 390) {
          await page.click('#tab-inbox');
          const card = page.locator('.ask', { hasText: 'Approve the invoice export pilot' });
          await card.locator('textarea').fill('Hold until the pilot workspace signs off');
          const count = mock.received.length;
          await card.getByRole('button', { name: 'Hold the pilot' }).click();
          await card.locator('.receipt.ok, .receipt.err').waitFor({ timeout: 5000 });
          const receipt = await card.locator('.receipt').textContent();
          check(`${name}: 1-tap decision shows the delivery receipt`, receipt.includes('Sent: Hold the pilot') && receipt.includes('delivered'), receipt);
          check(`${name}: 1-tap decision reached the lane with the exact payload`, mock.received.length === count + 1 &&
            isDeepStrictEqual(mock.received.at(-1).body, { id: 'approve-invoice-pilot-101', title: 'Approve the invoice export pilot', option: 'Hold the pilot', answer: 'Hold until the pilot workspace signs off' }),
          mock.received.at(-1)?.body);
          const after = await page.evaluate(pageAudit);
          check(`${name}: receipt state keeps contrast and fit`, after.contrast.length === 0 && after.scroll === 0, after);
          mock.replies = {};
        }

        if (viewport.width === 390) {
          for (const [state, body, expected] of [
            ['loading', { status: 'loading' }, /^7-day spend\s*Counting…/],
            ['unavailable', { status: 'unavailable' }, /^7-day spend\s*Not available/],
            ['codex-only-unpriced', { status: 'ok', totalUsd: 0, windowDays: 7, bySource: { codex: { usd: 0, unpricedTokens: 2400 } }, topModels: [], unpricedTokens: 2400, unpricedModels: [], updatedAt: new Date().toISOString() }, /^7-day spend Unpriced Codex unpriced \+ 2K unpriced tokens/],
          ]) {
            const variant = await context.newPage();
            variant.on('pageerror', error => errors.push(error.message));
            variant.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
            await variant.route(origin + '/api/spend', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }));
            await variant.goto(origin + '/');
            await variant.waitForSelector('body[data-ready="true"]', { timeout: 5000 });
            await variant.waitForSelector(`#spend[data-status="${state === 'codex-only-unpriced' ? 'ok' : state}"]`, { timeout: 5000 });
            const text = (await variant.textContent('#spend')).trim().replace(/\s+/g, ' ');
            const audit = await variant.evaluate(pageAudit);
            check(`${name}: spend tile ${state} state degrades cleanly`, expected.test(text) && !text.includes('$0') && audit.scroll === 0 &&
              audit.overflow.length === 0 && audit.contrast.length === 0, { text, audit });
            await variant.close();
          }
        }

        if (colorScheme === 'dark' && viewport.width === 390) {
          mock.hideAsks = true;
          const empty = await context.newPage();
          empty.on('pageerror', error => errors.push(error.message));
          await empty.goto(origin + '/');
          await empty.waitForSelector('body[data-ready="true"]', { timeout: 5000 });
          check(`${name}: Overview is the default tab with an empty inbox`, await empty.getAttribute('#tab-overview', 'aria-selected') === 'true');
          mock.hideAsks = false;
        }

        check(`${name}: 0 console/page errors`, errors.length === 0, errors);
        check(`${name}: 0 external requests`, foreign.length === 0, foreign);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

console.log(`\n${passed} passed, ${failures.length} failed, 0 skipped`);
process.exitCode = failures.length ? 1 : 0;
