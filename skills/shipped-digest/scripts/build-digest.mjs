#!/usr/bin/env node
// Build a self-contained "What Just Shipped" HTML digest from a manifest. Zero dependencies.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fillFromPrs } from './pr-explanation.ts';

export class DigestError extends Error {
  constructor(problems) {
    super(problems.join('\n'));
    this.problems = problems;
  }
}

const TOP_KEYS = new Set(['title', 'subtitle', 'deployedAt', 'baseUrl', 'commit', 'release', 'items']);
const ITEM_KEYS = new Set(['id', 'title', 'changelog', 'route', 'prUrl', 'beforeImage', 'afterImage', 'beforeAlt', 'afterAlt', 'notes', 'risk', 'howToCheck', 'rollback']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const ISO = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/;
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ROUTE = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#]*$/;
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

export function esc(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

export function isIsoTime(value) {
  if (typeof value !== 'string') return false;
  const m = ISO.exec(value);
  if (!m || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  const second = m[6] == null ? 0 : Number(m[6]);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 59;
}

function httpsUrl(value, field, problems) {
  if (typeof value !== 'string' || CONTROL.test(value) || /\s/.test(value)) {
    problems.push(`${field} must be an https:// URL without spaces or control characters`);
    return null;
  }
  const rawPath = value.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/)[0];
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(rawPath)) {
    problems.push(`${field} must not contain parent path segments ("..")`);
    return null;
  }
  let url;
  try { url = new URL(value); } catch { url = null; }
  if (!url || url.protocol !== 'https:' || !/^https:\/\//i.test(value) || url.username || url.password || !url.hostname) {
    problems.push(`${field} must be an https:// URL without credentials (got ${JSON.stringify(value.slice(0, 80))})`);
    return null;
  }
  return url;
}

function text(value, field, problems, { required = false, max = 200, oneLine = true } = {}) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string' || !value.trim()) return problems.push(`${field} must be a non-empty string`);
  if (value.length > max) problems.push(`${field} must be at most ${max} characters`);
  if (oneLine && /[\r\n]/.test(value)) problems.push(`${field} must be one line`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) problems.push(`${field} contains control characters`);
}

export function liveUrl(baseUrl, route) {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  const joined = new URL(`${base.origin}${prefix}${route}`);
  if (joined.origin !== base.origin) throw new DigestError([`route ${route} leaves ${base.origin}`]);
  return joined.href;
}

const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function sniffImage(buf) {
  if (buf.length >= 33 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('ascii', 12, 16) === 'IHDR'
    && buf.subarray(buf.length - 12).equals(PNG_IEND)) {
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 9 < buf.length;) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { mime: 'image/jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  }
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
      const bits = buf.readUInt32LE(21);
      return { mime: 'image/webp', width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ') return { mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function loadImage(value, field, root, problems) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value || CONTROL.test(value)) return void problems.push(`${field} must be a relative file path`);
  if (isAbsolute(value) || value.split(/[\\/]/).includes('..')) return void problems.push(`${field} must stay inside the manifest folder (no absolute paths or ..)`);
  const ext = extname(value).toLowerCase();
  if (!IMAGE_TYPES[ext]) return void problems.push(`${field} must be a .png, .jpg, .jpeg or .webp file`);
  const full = resolve(root, value);
  if (!existsSync(full) || !statSync(full).isFile()) return void problems.push(`${field} not found: ${value}`);
  const real = realpathSync(full);
  if (real !== root && !real.startsWith(root + sep)) return void problems.push(`${field} escapes the manifest folder through a link: ${value}`);
  const bytes = readFileSync(real);
  const info = sniffImage(bytes);
  if (!info || info.mime !== IMAGE_TYPES[ext] || !info.width || !info.height) return void problems.push(`${field} is not a real ${ext} image: ${value}`);
  return { path: real, bytes, ...info };
}

export function validateManifest(manifest, manifestDir) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new DigestError(['manifest must be a JSON object']);
  for (const key of Object.keys(manifest)) if (!TOP_KEYS.has(key)) problems.push(`unknown field ${key}`);
  text(manifest.title, 'title', problems, { required: true, max: 120 });
  text(manifest.subtitle, 'subtitle', problems, { max: 200 });
  text(manifest.commit, 'commit', problems, { max: 64 });
  text(manifest.release, 'release', problems, { max: 64 });
  if (!isIsoTime(manifest.deployedAt)) problems.push('deployedAt must be a real ISO-8601 time with an explicit timezone, like 2026-12-07T15:30:00-06:00');
  const base = httpsUrl(manifest.baseUrl, 'baseUrl', problems);
  if (base && (base.search || base.hash)) problems.push('baseUrl must not carry a query or fragment');
  const root = realpathSync(manifestDir);
  const items = [];
  if (!Array.isArray(manifest.items) || manifest.items.length === 0) problems.push('items must be a non-empty array');
  const seen = new Set();
  for (const [index, item] of (Array.isArray(manifest.items) ? manifest.items : []).entries()) {
    const at = `items[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) { problems.push(`${at} must be an object`); continue; }
    for (const key of Object.keys(item)) if (!ITEM_KEYS.has(key)) problems.push(`${at}: unknown field ${key}`);
    if (typeof item.id !== 'string' || !ID.test(item.id)) problems.push(`${at}.id must match ${ID}`);
    else if (seen.has(item.id)) problems.push(`${at}.id ${item.id} is a duplicate`);
    else seen.add(item.id);
    text(item.title, `${at}.title`, problems, { required: true, max: 120 });
    text(item.changelog, `${at}.changelog`, problems, { required: true, max: 160 });
    text(item.notes, `${at}.notes`, problems, { max: 600 });
    text(item.risk, `${at}.risk`, problems, { max: 200 });
    text(item.howToCheck, `${at}.howToCheck`, problems, { max: 400 });
    text(item.rollback, `${at}.rollback`, problems, { max: 300 });
    text(item.beforeAlt, `${at}.beforeAlt`, problems, { max: 200 });
    text(item.afterAlt, `${at}.afterAlt`, problems, { max: 200 });
    let href = null;
    const route = item.route;
    if (typeof route !== 'string' || !ROUTE.test(route) || route.startsWith('//') || /%2e/i.test(route.split(/[?#]/)[0]) || route.split(/[?#]/)[0].split('/').some(seg => seg === '..' || seg === '.')) {
      problems.push(`${at}.route must be a safe relative path starting with / (got ${JSON.stringify(String(route).slice(0, 80))})`);
    } else if (base) {
      try { href = liveUrl(base.href, route); } catch (error) { problems.push(`${at}.route ${error.message}`); }
    }
    const pr = item.prUrl === undefined ? null : httpsUrl(item.prUrl, `${at}.prUrl`, problems);
    const before = loadImage(item.beforeImage, `${at}.beforeImage`, root, problems);
    const after = loadImage(item.afterImage, `${at}.afterImage`, root, problems);
    if (before && !item.beforeAlt) problems.push(`${at}.beforeAlt is required with beforeImage`);
    if (after && !item.afterAlt) problems.push(`${at}.afterAlt is required with afterImage`);
    items.push({ ...item, href, pr: pr?.href ?? null, before, after });
  }
  if (problems.length) throw new DigestError(problems);
  return { ...manifest, items };
}

export function gitRootOf(path) {
  let dir = resolve(path);
  while (!existsSync(dir)) dir = dirname(dir);
  if (statSync(dir).isFile()) dir = dirname(dir);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function imageSrc(image, outDir, relativeImages) {
  if (!relativeImages) return `data:${image.mime};base64,${image.bytes.toString('base64')}`;
  return relative(outDir, image.path).split(sep).map(encodeURIComponent).join('/');
}

const CSS = `
:root{color-scheme:light;--bg:#f4f4f2;--surface:#fff;--sunk:#ecece9;--line:#d9d9d4;--text:#1b1c1e;--muted:#55585d;--link:#1a56b0;--chip:#ecece9;--new-bg:#e3f1e7;--new-text:#1c5a31;--focus:#1a56b0}
:root[data-theme="dark"]{color-scheme:dark;--bg:#131416;--surface:#1c1d20;--sunk:#25272b;--line:#34363b;--text:#ebebea;--muted:#a6a9ae;--link:#8db8f7;--chip:#2a2c30;--new-bg:#1d3325;--new-text:#a4dcb4;--focus:#8db8f7}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#131416;--surface:#1c1d20;--sunk:#25272b;--line:#34363b;--text:#ebebea;--muted:#a6a9ae;--link:#8db8f7;--chip:#2a2c30;--new-bg:#1d3325;--new-text:#a4dcb4;--focus:#8db8f7}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}
main{max-width:1240px;margin:0 auto;padding:20px 16px 48px}
a{color:var(--link)}
a:focus-visible,button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.top{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:flex-start;justify-content:space-between;margin-bottom:16px}
.top h1{margin:0;font-size:22px;line-height:1.25;overflow-wrap:anywhere}
.sub{margin:4px 0 0;color:var(--muted);overflow-wrap:anywhere}
.meta{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:8px 0 0;color:var(--muted);font-size:13px}
.chip{display:inline-block;padding:1px 8px;border-radius:999px;background:var(--chip);color:var(--text);font-size:12px;overflow-wrap:anywhere}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--surface)}
.seg button,.theme{appearance:none;border:0;background:transparent;color:var(--text);font:inherit;font-size:13px;padding:6px 12px;cursor:pointer;min-height:32px}
.seg button+button{border-left:1px solid var(--line)}
.seg button[aria-pressed="true"]{background:var(--text);color:var(--bg)}
.theme{border:1px solid var(--line);border-radius:8px;background:var(--surface)}
.glance{margin:0 0 20px;padding:12px 16px 12px 36px;background:var(--surface);border:1px solid var(--line);border-radius:10px}
.glance li{margin:2px 0;overflow-wrap:anywhere}
.glance a{color:var(--text);text-decoration:none}
.glance a:hover{text-decoration:underline}
.item{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 16px 16px;margin:0 0 16px;scroll-margin-top:12px}
.item h2{margin:0;font-size:17px;line-height:1.3;overflow-wrap:anywhere}
.badge{display:inline-block;margin-left:6px;padding:0 7px;border-radius:999px;background:var(--new-bg);color:var(--new-text);font-size:12px;font-weight:600;vertical-align:2px}
.log{margin:4px 0 8px;font-size:15px;overflow-wrap:anywhere}
.links{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0 0 10px;font-size:14px}
.links a{overflow-wrap:anywhere}
.notes{margin:0 0 10px;color:var(--muted);font-size:13px;overflow-wrap:anywhere}
.compare{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
@media (min-width:760px){body[data-view="split"] .compare.both{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
.shot{margin:0;min-width:0}
.shot figcaption{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin:0 0 4px}
.shot img{display:block;width:100%;height:auto;border:1px solid var(--line);border-radius:8px;background:var(--sunk)}
.empty .none{display:grid;place-items:center;min-height:96px;border:1px dashed var(--line);border-radius:8px;color:var(--muted);font-size:13px;padding:12px;text-align:center}
body[data-view="before"] .shot.after,body[data-view="after"] .shot.before,body[data-view="split"] .shot.empty{display:none}
.compare.bare{display:none}
footer{color:var(--muted);font-size:12px;text-align:center;margin-top:24px}
`;

const SCRIPT = `
(() => {
  const root = document.documentElement;
  const embedded = window !== window.top;
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
  const themeBtn = document.getElementById('theme');
  const current = () => root.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  function applyTheme(theme) {
    if (theme !== 'light' && theme !== 'dark') return;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    themeBtn.textContent = theme === 'dark' ? 'Light theme' : 'Dark theme';
    themeBtn.setAttribute('aria-label', 'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme');
  }
  applyTheme(current());
  themeBtn.addEventListener('click', () => { const next = current() === 'dark' ? 'light' : 'dark'; store.set('shipped-digest:theme', next); applyTheme(next); });
  const views = document.querySelectorAll('[data-set-view]');
  function setView(view) {
    if (!['before', 'after', 'split'].includes(view)) return;
    document.body.dataset.view = view;
    views.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.setView === view)));
  }
  views.forEach(b => b.addEventListener('click', () => { setView(b.dataset.setView); store.set('shipped-digest:view', b.dataset.setView); }));
  setView(store.get('shipped-digest:view') || 'split');
  const stamp = document.getElementById('deployed');
  try {
    stamp.textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZoneName: 'short' }).format(new Date(stamp.dateTime));
  } catch {}
  if (embedded) {
    window.addEventListener('message', event => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== 'foreman-live') return;
      applyTheme(event.data.theme);
    });
    try { window.parent.postMessage({ type: 'foreman-ready' }, location.origin); } catch {}
  }
})();
`;

// Runs before first paint so an embedded or stored theme never flashes white.
const PRELUDE = `
(() => {
  const root = document.documentElement;
  let theme = null;
  try { theme = new URLSearchParams(location.hash.slice(1)).get('theme') || new URLSearchParams(location.search).get('theme'); } catch {}
  if (theme !== 'light' && theme !== 'dark') { try { theme = localStorage.getItem('shipped-digest:theme'); } catch {} }
  if (theme === 'light' || theme === 'dark') { root.dataset.theme = theme; root.style.colorScheme = theme; }
})();
`;

const sha = source => `'sha256-${createHash('sha256').update(source).digest('base64')}'`;

function shot(kind, image, alt, outDir, relativeImages) {
  const label = kind === 'before' ? 'Before' : 'After';
  if (!image) {
    const none = kind === 'before' ? 'New screen: nothing before' : 'Removed: nothing after';
    return `<figure class="shot ${kind} empty"><figcaption>${label}</figcaption><div class="none">${none}</div></figure>`;
  }
  return `<figure class="shot ${kind}"><figcaption>${label}</figcaption><img src="${esc(imageSrc(image, outDir, relativeImages))}" width="${image.width}" height="${image.height}" alt="${esc(alt)}" decoding="async"></figure>`;
}

export function renderHtml(digest, { outDir, relativeImages = false }) {
  const count = digest.items.length;
  const utc = new Date(digest.deployedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const chips = [digest.release && `<span class="chip">Release ${esc(digest.release)}</span>`, digest.commit && `<span class="chip"><code>${esc(digest.commit)}</code></span>`].filter(Boolean).join('');
  const glance = digest.items.map(item => `<li><a href="#item-${esc(item.id)}">${esc(item.changelog)}</a></li>`).join('');
  const cards = digest.items.map((item, i) => {
    const both = item.before && item.after;
    const isNew = !item.before && item.after;
    const compareClass = both ? 'compare both' : item.before || item.after ? 'compare' : 'compare bare';
    return `<article class="item" id="item-${esc(item.id)}">
<h2>${i + 1}. ${esc(item.title)}${isNew ? '<span class="badge">New screen</span>' : ''}</h2>
<p class="log">${esc(item.changelog)}</p>
<p class="links"><a href="${esc(item.href)}" target="_blank" rel="noopener noreferrer">Open live route ↗ <code>${esc(item.route)}</code></a>${item.pr ? `<a href="${esc(item.pr)}" target="_blank" rel="noopener noreferrer">PR ↗</a>` : ''}</p>
${item.notes ? `<p class="notes">${esc(item.notes)}</p>` : ''}${[['Risk', item.risk], ['Check it', item.howToCheck], ['Undo', item.rollback]].filter(([, v]) => v).map(([k, v]) => `<p class="notes"><strong>${k}:</strong> ${esc(v)}</p>`).join('')}<div class="${compareClass}">${shot('before', item.before, item.beforeAlt, outDir, relativeImages)}${shot('after', item.after, item.afterAlt, outDir, relativeImages)}</div>
</article>`;
  }).join('\n');
  const csp = [`default-src 'none'`, `img-src data:${relativeImages ? " 'self'" : ''}`, `style-src ${sha(CSS)}`, `script-src ${sha(PRELUDE)} ${sha(SCRIPT)}`, `base-uri 'none'`, `form-action 'none'`].join('; ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<meta name="referrer" content="no-referrer">
<title>${esc(digest.title)}</title>
<script>${PRELUDE}</script>
<style>${CSS}</style>
</head>
<body data-view="split">
<main>
<header class="top">
<div>
<h1>${esc(digest.title)}</h1>
${digest.subtitle ? `<p class="sub">${esc(digest.subtitle)}</p>` : ''}<p class="meta">Deployed <time id="deployed" datetime="${esc(digest.deployedAt)}">${esc(utc)}</time><span>· ${count} shipped change${count === 1 ? '' : 's'}</span>${chips}</p>
</div>
<div class="controls">
<div class="seg" role="group" aria-label="Screenshot view"><button type="button" data-set-view="before" aria-pressed="false">Before</button><button type="button" data-set-view="after" aria-pressed="false">After</button><button type="button" data-set-view="split" aria-pressed="true">Split</button></div>
<button type="button" class="theme" id="theme">Theme</button>
</div>
</header>
<ol class="glance" aria-label="At a glance">${glance}</ol>
${cards}
<footer>Generated by shipped-digest from ${esc(digest.title)}</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

function nearestRealPath(target) {
  let cursor = resolve(target);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return cursor;
    cursor = parent;
  }
  return realpathSync(cursor);
}

export function buildDigest({ manifestPath, outPath, relativeImages = false, allowRepo = false, fromPrs = false, fetchBody }) {
  const manifestFile = resolve(manifestPath);
  const out = resolve(outPath);
  if (extname(out).toLowerCase() !== '.html') throw new DigestError(['--out must end in .html']);
  let outLstat = null;
  try { outLstat = lstatSync(out); } catch {}
  if (outLstat?.isSymbolicLink()) throw new DigestError(['--out must not be a symlink']);
  if (outLstat?.isDirectory()) throw new DigestError(['--out is a directory']);
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')); } catch (error) { throw new DigestError([`cannot read manifest: ${error.message}`]); }
  if (fromPrs) {
    try { manifest = fillFromPrs(manifest, fetchBody); } catch (error) { throw new DigestError([`cannot read a PR body: ${String(error.stderr || error.message).trim()}`]); }
  }
  const digest = validateManifest(manifest, dirname(manifestFile));
  if (!allowRepo) {
    const candidates = [
      ['--out', out],
      ['--out', nearestRealPath(out)],
      ['--manifest', manifestFile],
      ['--manifest', realpathSync(manifestFile)],
      ...digest.items.flatMap(item => [item.before, item.after].filter(Boolean).map(img => [basename(img.path), img.path])),
    ];
    const seen = new Set();
    const leaks = [];
    for (const [label, path] of candidates) {
      const repo = gitRootOf(path);
      if (repo && !seen.has(`${label}:${repo}`)) {
        seen.add(`${label}:${repo}`);
        leaks.push([label, repo]);
      }
    }
    if (leaks.length) throw new DigestError(leaks.map(([label, repo]) => `refusing: ${label} is inside git repository ${repo}; production screenshots stay out of repos (pass --allow-repo to override)`));
  }
  if (!existsSync(dirname(out))) throw new DigestError([`output folder does not exist: ${dirname(out)}`]);
  const html = renderHtml(digest, { outDir: realpathSync(dirname(out)), relativeImages });
  writeFileSync(out, html);
  return { out, items: digest.items.length, bytes: Buffer.byteLength(html) };
}

const USAGE = 'usage: build-digest.mjs --manifest <digest.json> --out <digest.html> [--relative-images] [--allow-repo] [--from-prs]';

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args;
  try {
    ({ values: args } = parseArgs({ options: { manifest: { type: 'string' }, out: { type: 'string' }, 'relative-images': { type: 'boolean' }, 'allow-repo': { type: 'boolean' }, 'from-prs': { type: 'boolean' }, help: { type: 'boolean' } } }));
  } catch (error) {
    console.error(`shipped-digest: ${error.message}\n${USAGE}`);
    process.exit(2);
  }
  if (args.help) { console.log(USAGE); process.exit(0); }
  if (!args.manifest || !args.out) { console.error(USAGE); process.exit(2); }
  try {
    const result = buildDigest({ manifestPath: args.manifest, outPath: args.out, relativeImages: args['relative-images'], allowRepo: args['allow-repo'], fromPrs: args['from-prs'] });
    console.log(`shipped-digest: wrote ${result.out} (${result.items} items, ${result.bytes} bytes)`);
  } catch (error) {
    if (!(error instanceof DigestError)) throw error;
    for (const problem of error.problems) console.error(`shipped-digest: ${problem}`);
    process.exit(2);
  }
}
