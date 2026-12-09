#!/usr/bin/env node
// Self-test for build-digest.mjs: synthetic manifests and PNGs in a temp dir outside git, plus real-browser layout checks.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { DigestError, buildDigest, gitRootOf, isIsoTime, liveUrl } from './build-digest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const builder = join(here, 'build-digest.mjs');
const example = JSON.parse(readFileSync(join(here, '..', 'templates', 'digest.example.json'), 'utf8'));
const tmp = mkdtempSync(join(tmpdir(), 'shipped-digest-test-'));
let counter = 0;

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
// A synthetic "screenshot": a header bar plus a few content blocks in the given accent color.
export function syntheticPng(width, height, [r, g, b]) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const header = y < height * 0.12;
      const block = y > height * 0.2 && (y % 40) < 24 && x > width * 0.06 && x < width * (0.5 + ((y / 40) % 3) * 0.12);
      const [pr, pg, pb] = header ? [r, g, b] : block ? [r * 0.4 + 140, g * 0.4 + 140, b * 0.4 + 140] : [246, 246, 244];
      raw.set([pr, pg, pb].map(Math.round), y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Fresh case folder holding the example manifest (with overrides) and synthetic screenshots at its image paths.
function fixture(mutate = m => m) {
  const dir = join(tmp, `case-${++counter}`);
  mkdirSync(join(dir, 'screens'), { recursive: true });
  const colors = [[40, 90, 170], [30, 130, 80], [150, 70, 40], [110, 60, 150], [60, 60, 60]];
  example.items.flatMap(item => [item.beforeImage, item.afterImage]).filter(Boolean)
    .forEach((path, i) => writeFileSync(join(dir, path), syntheticPng(480, 300, colors[i % colors.length])));
  const manifest = structuredClone(example);
  mutate(manifest);
  const manifestPath = join(dir, 'digest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { dir, manifestPath, out: join(dir, 'digest.html') };
}

function refuses(mutate, pattern, prepare) {
  const f = fixture(mutate);
  prepare?.(f);
  assert.throws(() => buildDigest({ manifestPath: f.manifestPath, outPath: f.out }), error => {
    assert.ok(error instanceof DigestError, error.message);
    assert.match(error.message, pattern);
    return true;
  });
  assert.equal(existsSync(f.out), false, 'a refused build writes nothing');
}

const built = () => { const f = fixture(); buildDigest({ manifestPath: f.manifestPath, outPath: f.out }); return { ...f, html: readFileSync(f.out, 'utf8') }; };

after(() => rmSync(tmp, { recursive: true, force: true }));

describe('fixture safety', () => {
  test('temp workspace is outside any git repository', () => assert.equal(gitRootOf(tmp), null));
});

describe('valid manifest', () => {
  test('example builds self-contained HTML with embedded PNGs', () => {
    const { html } = built();
    assert.equal(html.match(/<img /g).length, 5);
    assert.equal(html.match(/src="data:image\/png;base64,/g).length, 5);
    assert.doesNotMatch(html, /\s(?:src|srcset|poster)="(?!data:)/);
    assert.doesNotMatch(html, /<link\b|@import|url\(/);
    assert.match(html, /Content-Security-Policy" content="default-src &#39;none&#39;; img-src data:;/);
  });
  test('links are safe new-tab anchors to the live route and PR', () => {
    const { html } = built();
    const anchors = html.match(/<a [^>]*target="_blank"[^>]*>/g);
    assert.equal(anchors.length, 5);
    anchors.forEach(a => assert.match(a, /rel="noopener noreferrer"/));
    assert.match(html, /href="https:\/\/app\.example\.com\/deals\?view=pipeline" target="_blank" rel="noopener noreferrer">Open live route ↗/);
    assert.match(html, /href="https:\/\/github\.com\/example-org\/example-app\/pull\/101" target="_blank" rel="noopener noreferrer">PR ↗/);
    assert.doesNotMatch(html, /href="(?!https:\/\/|#item-)/);
  });
  test('header has machine time, change count, release chip, and view toggle', () => {
    const { html } = built();
    assert.match(html, /<time id="deployed" datetime="2026-12-07T15:30:00-06:00">2026-12-07 21:30 UTC<\/time>/);
    assert.match(html, /3 shipped changes/);
    assert.match(html, /Release v12\.4\.0/);
    for (const view of ['before', 'after', 'split']) assert.match(html, new RegExp(`data-set-view="${view}"`));
  });
  test('after-only item is marked as a new screen', () => {
    const { html } = built();
    assert.match(html, /Tour planner<span class="badge">New screen<\/span>/);
    assert.match(html, /New screen: nothing before/);
  });
  test('theme bridge answers foreman-live from the same origin only', () => {
    const { html } = built();
    assert.match(html, /prefers-color-scheme:dark/);
    assert.match(html, /postMessage\(\{ type: 'foreman-ready' \}, location\.origin\)/);
    assert.match(html, /event\.origin !== location\.origin \|\| event\.source !== window\.parent \|\| event\.data\?\.type !== 'foreman-live'/);
  });
  test('--relative-images references files instead of embedding them', () => {
    const f = fixture();
    buildDigest({ manifestPath: f.manifestPath, outPath: f.out, relativeImages: true });
    const html = readFileSync(f.out, 'utf8');
    assert.match(html, /src="screens\/deals-before\.png"/);
    assert.doesNotMatch(html, /data:image/);
    assert.match(html, /img-src data: &#39;self&#39;/);
  });
  test('route joins under a base path without doubling slashes', () => {
    assert.equal(liveUrl('https://app.example.com/', '/deals'), 'https://app.example.com/deals');
    assert.equal(liveUrl('https://app.example.com/beta/', '/deals?x=1#top'), 'https://app.example.com/beta/deals?x=1#top');
  });
  test('CLI writes the digest and exits 0', () => {
    const f = fixture();
    const run = spawnSync(process.execPath, [builder, '--manifest', f.manifestPath, '--out', f.out], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /wrote .*digest\.html \(3 items/);
  });
  test('CLI exits 2 with every problem listed', () => {
    const f = fixture(m => { m.baseUrl = 'javascript:alert(1)'; m.deployedAt = 'yesterday'; });
    const run = spawnSync(process.execPath, [builder, '--manifest', f.manifestPath, '--out', f.out], { encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /baseUrl must be an https:\/\/ URL/);
    assert.match(run.stderr, /deployedAt must be a real ISO-8601 time/);
  });
});

describe('refusals', () => {
  test('javascript:, data: and http: baseUrl', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'http://app.example.com', 'https://user:pw@app.example.com', 'https://app.example.com/?q=1', ' https://app.example.com']) {
      refuses(m => { m.baseUrl = bad; }, /baseUrl/);
    }
  });
  test('javascript: and data: prUrl', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'http://github.com/x', 'JaVaScRiPt:alert(1)']) refuses(m => { m.items[0].prUrl = bad; }, /items\[0\]\.prUrl/);
  });
  test('impossible or zoneless deployedAt', () => {
    for (const bad of ['2026-02-30T10:00:00Z', '2026-12-07T15:30:00', '2026-12-07', '2026-12-07T24:00:00Z', 'December 7']) refuses(m => { m.deployedAt = bad; }, /deployedAt/);
    assert.equal(isIsoTime('2028-02-29T00:00:00Z'), true);
    assert.equal(isIsoTime('2026-12-07T15:30:00.123+0530'), true);
  });
  test('unsafe routes', () => {
    for (const bad of ['deals', '//evil.example.net/x', 'javascript:alert(1)', '/../admin', '/a/%2e%2e/b', '/a b', '/a\\b', '/a"b', '/<x>']) refuses(m => { m.items[0].route = bad; }, /items\[0\]\.route/);
  });
  test('missing, escaping, absolute, wrong-type and fake images', () => {
    refuses(m => { m.items[0].beforeImage = 'screens/missing.png'; }, /not found/);
    refuses(m => { m.items[0].beforeImage = '../outside.png'; }, /stay inside/);
    refuses(m => { m.items[0].beforeImage = join(tmp, 'x.png'); }, /stay inside/);
    refuses(m => { m.items[0].beforeImage = 'screens/deals-before.gif'; }, /\.png, \.jpg/);
    refuses(m => { m.items[0].beforeImage = 'screens/fake.png'; }, /not a real \.png/, f => writeFileSync(join(f.dir, 'screens/fake.png'), 'not an image'));
    refuses(m => { m.items[0].beforeImage = 'screens/link.png'; }, /escapes the manifest folder/, f => {
      writeFileSync(join(tmp, `outside-${counter}.png`), syntheticPng(10, 10, [1, 2, 3]));
      symlinkSync(join(tmp, `outside-${counter}.png`), join(f.dir, 'screens/link.png'));
    });
  });
  test('image without alt text, unknown fields, duplicate ids, multi-line changelog, empty items', () => {
    refuses(m => { delete m.items[0].afterAlt; }, /afterAlt is required/);
    refuses(m => { m.items[0].screenshot = 'x'; }, /unknown field screenshot/);
    refuses(m => { m.extra = 1; }, /unknown field extra/);
    refuses(m => { m.items[1].id = m.items[0].id; }, /duplicate/);
    refuses(m => { m.items[0].changelog = 'one\ntwo'; }, /one line/);
    refuses(m => { m.items = []; }, /non-empty array/);
  });
  test('output inside a git repository unless --allow-repo', () => {
    const f = fixture();
    const repo = join(tmp, `repo-${counter}`);
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'docs'));
    const out = join(repo, 'docs', 'digest.html');
    assert.throws(() => buildDigest({ manifestPath: f.manifestPath, outPath: out }), /--out is inside git repository/);
    assert.equal(existsSync(out), false);
    buildDigest({ manifestPath: f.manifestPath, outPath: out, allowRepo: true });
    assert.equal(existsSync(out), true);
  });
  test('screenshots inside a git repository unless --allow-repo', () => {
    const f = fixture();
    mkdirSync(join(f.dir, '.git'));
    const out = join(tmp, `out-${counter}.html`);
    assert.throws(() => buildDigest({ manifestPath: f.manifestPath, outPath: out }), /deals-before\.png is inside git repository/);
    buildDigest({ manifestPath: f.manifestPath, outPath: out, allowRepo: true });
  });
  test('CLI refuses a repo output with exit 2', () => {
    const f = fixture();
    const repo = join(tmp, `cli-repo-${counter}`);
    mkdirSync(join(repo, '.git'), { recursive: true });
    const run = spawnSync(process.execPath, [builder, '--manifest', f.manifestPath, '--out', join(repo, 'd.html')], { encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /refusing: --out is inside git repository/);
  });
});

describe('escaping', () => {
  const evil = `<script>alert(1)</script>"'><img src=x onerror=alert(2)>&`;
  test('every text field is escaped', () => {
    const f = fixture(m => {
      for (const key of ['title', 'subtitle', 'commit', 'release']) m[key] = `${key}${evil}`.slice(0, 60);
      m.items.forEach(item => { for (const key of ['title', 'changelog', 'notes', 'risk', 'howToCheck', 'rollback']) item[key] = `${key}${evil}`; });
      for (const key of ['beforeAlt', 'afterAlt']) m.items[0][key] = `${key}${evil}`;
      m.items[0].route = "/deals?owner=o'neil&stage=1";
    });
    buildDigest({ manifestPath: f.manifestPath, outPath: f.out });
    const html = readFileSync(f.out, 'utf8');
    assert.equal(html.match(/<script>/g).length, 2, 'only the two shipped scripts');
    assert.equal(html.match(/<img /g).length, 5, 'no injected images');
    assert.doesNotMatch(html, /<script>alert|onerror=alert\(2\)>|"'>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;&#39;&gt;&lt;img src=x onerror=alert\(2\)&gt;&amp;/);
    assert.match(html, /href="https:\/\/app\.example\.com\/deals\?owner=o%27neil&amp;stage=1"/);
  });
});

// ---- Real-browser checks (Playwright's Chromium driven over CDP, no npm dependency) ----

function findChromium() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  const playwright = existsSync(cache) ? readdirSync(cache).filter(name => /^chromium-\d+$/.test(name)).sort((a, b) => b.split('-')[1] - a.split('-')[1]).flatMap(name => [
    join(cache, name, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    join(cache, name, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    join(cache, name, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
    join(cache, name, 'chrome-linux/chrome'),
  ]) : [];
  return [process.env.DIGEST_CHROME, ...playwright, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => path && existsSync(path));
}

async function launch(executable) {
  const profile = mkdtempSync(join(tmpdir(), 'shipped-digest-chrome-'));
  const child = spawn(executable, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(Error(`Chromium did not start: ${log}`)), 15000);
    child.stderr.on('data', data => { log += data; const m = /DevTools listening on (ws:\/\/\S+)/.exec(log); if (m) { clearTimeout(timer); resolve(m[1]); } });
    child.on('exit', code => reject(Error(`Chromium exited ${code}: ${log}`)));
  });
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) { const { ok, fail } = pending.get(msg.id); pending.delete(msg.id); msg.error ? fail(Error(msg.error.message)) : ok(msg.result); }
    else listeners.forEach(fn => fn(msg));
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => { pending.set(++id, { ok, fail }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
  return {
    async page({ width, height }, scheme, initScript) {
      const { browserContextId } = await send('Target.createBrowserContext');
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const call = (method, params) => send(method, params, sessionId);
      const errors = [];
      const requests = [];
      let loaded = null;
      const listener = msg => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map(a => a.value ?? a.description).join(' '));
        if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(msg.params.entry.text);
        if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
        if (msg.method === 'Page.loadEventFired') loaded?.();
      };
      listeners.add(listener);
      for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await call(`${domain}.enable`);
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      if (initScript) await call('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
      return {
        errors, requests,
        async goto(url) {
          const done = new Promise(resolve => { loaded = resolve; });
          await call('Page.navigate', { url });
          await done;
        },
        async eval(expression) {
          const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        },
        async close() { listeners.delete(listener); await send('Target.disposeBrowserContext', { browserContextId }); },
      };
    },
    async close() {
      socket.close();
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

// In-page audit: horizontal overflow, theme in effect, and WCAG text contrast against the effective background.
const AUDIT = `(() => {
  const parse = c => { const m = c.match(/[\\d.]+/g).map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
  const lum = ({ r, g, b }) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const bgOf = el => { for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c.a > 0.5) return c; } return parse(getComputedStyle(document.documentElement).backgroundColor); };
  const low = [];
  let checked = 0;
  for (const el of document.body.querySelectorAll('*')) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
    const fg = parse(getComputedStyle(el).color), bg = bgOf(el);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    checked++;
    if (ratio < 4.5) low.push(el.tagName + '.' + el.className + ' ' + ratio.toFixed(2));
  }
  const body = parse(getComputedStyle(document.body).backgroundColor);
  return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, low, checked,
    dark: lum(body) < 0.2, theme: document.documentElement.dataset.theme, view: document.body.dataset.view,
    shown: [...document.querySelectorAll('.shot')].filter(s => s.getClientRects().length).length };
})()`;

const chromium = findChromium();
describe('browser', { skip: chromium ? false : 'Chromium unavailable (no Playwright cache or Chrome)' }, () => {
  let browser, file, server, origin;
  before(async () => {
    const f = fixture();
    buildDigest({ manifestPath: f.manifestPath, outPath: f.out });
    file = f.out;
    browser = await launch(chromium);
    copyFileSync(file, join(f.dir, 'served.html'));
    writeFileSync(join(f.dir, 'board.html'), `<!doctype html><body style="background:#131416"><iframe src="served.html" style="width:420px;height:600px;border:0"></iframe><script>
      addEventListener('message', e => { if (e.origin === location.origin && e.data?.type === 'foreman-ready') e.source.postMessage({ type: 'foreman-live', runs: [], theme: 'dark' }, location.origin); });
    </script></body>`);
    server = createServer((req, res) => {
      const name = new URL(req.url, 'http://x').pathname.slice(1);
      if (!['board.html', 'served.html'].includes(name)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(join(f.dir, name)));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await browser?.close(); server?.close(); });

  for (const [width, height] of [[1440, 900], [420, 800], [390, 844]]) {
    for (const scheme of ['light', 'dark']) {
      test(`${width}x${height} ${scheme}: no errors, no network, no overflow, AA contrast in every view`, async () => {
        const page = await browser.page({ width, height }, scheme);
        try {
          const url = pathToFileURL(file).href;
          await page.goto(url);
          for (const view of ['split', 'before', 'after']) {
            await page.eval(`document.querySelector('[data-set-view="${view}"]').click()`);
            const audit = await page.eval(AUDIT);
            assert.equal(audit.view, view);
            assert.equal(audit.overflow, 0, `${view}: ${audit.overflow}px horizontal overflow`);
            assert.deepEqual(audit.low, [], `${view}: low contrast`);
            assert.ok(audit.checked > 20, 'audited the page text');
            assert.equal(audit.dark, scheme === 'dark', 'surface follows prefers-color-scheme');
            assert.equal(audit.shown, view === 'split' ? 5 : 3);
          }
          await page.eval(`document.getElementById('theme').click()`);
          const flipped = await page.eval(AUDIT);
          assert.equal(flipped.theme, scheme === 'dark' ? 'light' : 'dark');
          assert.equal(flipped.dark, scheme !== 'dark', 'theme toggle repaints the page');
          assert.deepEqual(flipped.low, [], 'toggled theme keeps AA contrast');
          assert.equal(flipped.overflow, 0);
          assert.deepEqual(page.errors, []);
          assert.deepEqual(page.requests.filter(r => r !== url && !r.startsWith('data:')), [], 'zero network requests');
        } finally { await page.close(); }
      });
    }
  }

  test('Progress Board iframe: foreman-live theme bridge re-themes the digest', async () => {
    const page = await browser.page({ width: 1000, height: 800 }, 'light');
    try {
      await page.goto(`${origin}/board.html`);
      const theme = await page.eval(`new Promise(resolve => { const t = Date.now(); (function poll() {
        const d = document.querySelector('iframe').contentDocument; const v = d?.documentElement.dataset.theme;
        if (v === 'dark' || Date.now() - t > 4000) resolve({ v, bg: d && getComputedStyle(d.body).backgroundColor }); else setTimeout(poll, 50); })(); })`);
      assert.equal(theme.v, 'dark');
      assert.equal(theme.bg, 'rgb(19, 20, 22)');
      assert.deepEqual(page.errors, []);
    } finally { await page.close(); }
  });

  test('#theme=dark hint paints dark on the first frame (no white flash)', async () => {
    const sample = `window.__paints = []; (function s() { if (document.body) window.__paints.push(getComputedStyle(document.body).backgroundColor); if (window.__paints.length < 6) requestAnimationFrame(s); })();`;
    const page = await browser.page({ width: 420, height: 800 }, 'light', sample);
    try {
      await page.goto(`${pathToFileURL(file).href}#theme=dark`);
      const paints = await page.eval(`new Promise(r => setTimeout(() => r(window.__paints), 300))`);
      assert.ok(paints.length > 0);
      assert.deepEqual([...new Set(paints)], ['rgb(19, 20, 22)']);
    } finally { await page.close(); }
  });
});
