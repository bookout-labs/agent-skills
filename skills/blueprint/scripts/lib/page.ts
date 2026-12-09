// `bp build`: blueprint.json plus rendered SVGs to one offline page. The standalone page mounts on a Progress
// Board and follows its theme through `foreman-ready` / `foreman-live`. The inline page is a fragment for T3
// chat: no page background, T3's theme variables, and the pictures inlined.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listed, plural, Report } from './report.ts';
import type { Blueprint, Module, View } from './spec.ts';
import { listedFiles, readSpec } from './spec.ts';
import { svgSize } from './svg.ts';
import { escapeHtml as esc, prose } from './text.ts';

export const CARDS = ['What happens', 'Why it matters', 'How edge cases are protected'] as const;
export const SHAPES = [
  ['stage', 'Stage'],
  ['step', 'Step'],
  ['worker', 'Worker'],
  ['gate', 'Check or decision'],
  ['terminal', 'Start or outcome'],
] as const;

export const countLines = (text: string): number => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

interface Picture {
  svg: string;
  width: number;
  height: number;
}

type Mode = 'standalone' | 'inline';

const MODULES_TAB = 'Major TypeScript Files';
const fileCount = (spec: Blueprint): number => spec.modules.reduce((sum, group) => sum + group.items.length, 0);

function diagram(view: View, picture: Picture, mode: Mode): string {
  const size = `data-w="${picture.width}" data-h="${picture.height}"`;
  const body = mode === 'inline'
    ? `<div class="pic" ${size} role="img" aria-label="${esc(view.alt)}">${picture.svg.replace(/<\?xml[^>]*>\s*/, '').trim()}</div>`
    : `<img class="pic" ${size} src="${esc(view.diagram.replace(/\.mmd$/, '.svg'))}" width="${picture.width}" height="${picture.height}" alt="${esc(view.alt)}">`;
  return `<div class="frame">
<div class="tools" role="toolbar" aria-label="Diagram controls"><button type="button" data-zoom="out" aria-label="Zoom out">−</button><button type="button" data-zoom="in" aria-label="Zoom in">+</button><button type="button" data-zoom="fit">Fit</button><output aria-label="Zoom level">100%</output></div>
<div class="canvas" aria-label="${esc(view.navLabel)} diagram. Arrow keys pan, plus and minus zoom, zero fits.">${body}</div>
</div>`;
}

function strip(view: View, total: number): string {
  if (!view.files.length) return '';
  const pills = view.files.map((file) => `<span class="pill"><code>${esc(file.path)}</code><span>${prose(file.summary)}</span></span>`).join('');
  const jump = total ? `<a href="#modules" data-view="modules">See all ${plural(total, 'file')} →</a>` : '';
  return `<div class="strip"><div class="strip-head"><strong>Major TypeScript files powering this stage</strong>${jump}</div><div class="pills">${pills}</div></div>`;
}

function section(view: View, picture: Picture, mode: Mode, total: number): string {
  const [what, why, edge] = CARDS;
  return `<section class="view" id="${view.id}">
<h2>${prose(view.title)}</h2>
<p class="lead">${prose(view.lead)}</p>
${diagram(view, picture, mode)}
<div class="cards"><article><h3>${what}</h3><p>${prose(view.cards.what)}</p></article><article><h3>${why}</h3><p>${prose(view.cards.why)}</p></article><article><h3>${edge}</h3><p>${prose(view.cards.edgeCases)}</p></article></div>
${strip(view, total)}
</section>`;
}

const moduleCard = (item: Module): string => `<article class="mod"><div class="mod-top"><code>${esc(item.path)}</code>${item.lines ? `<span class="mod-lines">${plural(item.lines, 'line')}</span>` : ''}</div><div class="mod-role">${prose(item.role)}</div><p>${prose(item.consists)}</p></article>`;

function modulesSection(spec: Blueprint): string {
  const items = spec.modules.flatMap((group) => group.items);
  const counted = items.every((item) => item.lines);
  const total = items.reduce((sum, item) => sum + (item.lines ?? 0), 0);
  const groups = spec.modules.map((group) => `<div class="mod-group"><h3>${prose(group.group)}</h3><div class="mod-list">${group.items.map(moduleCard).join('')}</div></div>`).join('\n');
  return `<section class="view" id="modules">
<h2>${MODULES_TAB}</h2>
<p class="lead">${plural(items.length, 'major TypeScript file')}${counted ? `, ${total.toLocaleString('en-US')} lines in all` : ''}: the role of each and what it consists of.</p>
${groups}
</section>`;
}

const safeguardsSection = (spec: Blueprint): string => `<section class="view" id="safeguards">
<h2>Key Safeguards</h2>
<div class="safeguards">${spec.safeguards.map((item) => `<article><h3>${prose(item.title)}</h3><p>${prose(item.detail)}</p></article>`).join('')}</div>
</section>`;

function nav(spec: Blueprint): string {
  const links = spec.views.map((view) => [view.id, view.navLabel]);
  if (spec.safeguards.length) links.push(['safeguards', 'Key Safeguards']);
  if (spec.modules.length) links.push(['modules', MODULES_TAB]);
  const legend = SHAPES.map(([shape, label]) => `<span><i class="swatch sw-${shape}"></i>${label}</span>`).join('');
  return `<nav class="sections" aria-label="Blueprint sections">${links.map(([id = '', label = '']) => `<a href="#${id}" data-view="${id}">${prose(label)}</a>`).join('')}</nav>
<div class="legend" aria-label="Shape legend">${legend}</div>`;
}

const PALETTE = `.sw-stage{background:#dcebf8;border-color:#315675}.sw-step{background:#edf3f8;border-color:#597187}.sw-worker{background:#d7f0e8;border-color:#357369;border-radius:99px}.sw-gate{background:#fff0c9;border-color:#89641f}.sw-terminal{background:#f0f0f0;border-color:#666;border-radius:99px}`;

const LAYOUT = `.bp, .bp * { box-sizing: border-box; }
.bp h1, .bp h2, .bp h3, .bp p { margin: 0; }
.bp h1 { font-size: clamp(1.6rem, 4vw, 2.4rem); line-height: 1.1; letter-spacing: -0.03em; }
.bp h2 { font-size: 1.3rem; letter-spacing: -0.02em; }
.bp h3 { font-size: 0.95rem; }
.bp a { color: var(--bp-link); text-underline-offset: 0.2em; }
.bp :focus-visible { outline: 2px solid var(--bp-link); outline-offset: 3px; }
.bp header.page { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 16px; padding-block: 24px 18px; border-bottom: 1px solid var(--bp-line); margin-bottom: 22px; }
.bp header.page p, .bp .lead { margin-top: 8px; color: var(--bp-muted); line-height: 1.55; max-width: 70ch; }
.bp .theme-btn { min-height: 36px; border: 1px solid var(--bp-line); border-radius: 6px; padding: 6px 12px; background: var(--bp-button); color: var(--bp-ink); font: inherit; font-size: 0.86rem; cursor: pointer; }
.bp .layout { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 28px; }
.bp nav.sections { display: grid; gap: 6px; }
.bp aside { align-self: start; position: sticky; top: 16px; }
.bp nav.sections a { display: block; border-radius: 6px; padding: 9px 11px; font-size: 0.9rem; text-decoration: none; color: var(--bp-ink); }
.bp nav.sections a:hover { background: var(--bp-hover); }
.bp nav.sections a[aria-current="location"] { background: var(--bp-active); font-weight: 600; }
.bp .legend { display: flex; flex-wrap: wrap; gap: 10px 14px; margin-top: 16px; padding: 10px 12px; border: 1px solid var(--bp-line); border-radius: 8px; background: var(--bp-panel); font-size: 0.8rem; color: var(--bp-muted); }
.bp .legend span { display: inline-flex; align-items: center; gap: 6px; }
.bp .swatch { width: 12px; height: 12px; border-radius: 3px; border: 1.5px solid; display: inline-block; }
${PALETTE}
.bp .view { margin-bottom: 28px; }
.bp .view[hidden] { display: none; }
.bp .frame { margin-top: 14px; border: 1px solid var(--bp-line); border-radius: 9px; overflow: hidden; background: var(--bp-diagram); }
.bp .tools { display: flex; gap: 7px; align-items: center; padding: 8px; background: var(--bp-panel); border-bottom: 1px solid var(--bp-line); }
.bp .tools button { min-width: 44px; min-height: 36px; border: 1px solid var(--bp-line); border-radius: 5px; padding-inline: 9px; color: var(--bp-ink); background: var(--bp-button); cursor: pointer; font: inherit; font-size: 0.88rem; }
.bp .tools button:hover { background: var(--bp-hover); }
.bp .tools output { margin-left: auto; font-variant-numeric: tabular-nums; color: var(--bp-muted); font-size: 0.82rem; }
.bp .canvas { position: relative; height: 560px; overflow: hidden; background: radial-gradient(var(--bp-dot) 1px, transparent 1px) 0 0 / 18px 18px; cursor: grab; touch-action: none; }
.bp .canvas:active { cursor: grabbing; }
.bp .pic { position: absolute; inset: 0 auto auto 0; max-width: none; transform-origin: 0 0; pointer-events: none; user-select: none; filter: var(--bp-diagram-filter); }
.bp .pic svg { display: block; }
.bp .cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-top: 14px; }
.bp .cards article, .bp .safeguards article, .bp .mod { border: 1px solid var(--bp-line); border-radius: 9px; padding: 14px; background: var(--bp-card); }
.bp .cards p, .bp .safeguards p { margin-top: 6px; color: var(--bp-muted); line-height: 1.5; font-size: 0.92rem; }
.bp .safeguards { display: grid; gap: 12px; margin-top: 14px; }
.bp code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82em; }
.bp .strip { margin-top: 14px; border: 1px solid var(--bp-line); border-radius: 9px; padding: 12px 14px; background: var(--bp-panel); }
.bp .strip-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 0.85rem; margin-bottom: 9px; }
.bp .pills { display: flex; flex-wrap: wrap; gap: 8px; }
.bp .pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px; border: 1px solid var(--bp-line); border-radius: 6px; background: var(--bp-card); font-size: 0.82rem; color: var(--bp-muted); }
.bp .pill code, .bp .mod-top code { color: var(--bp-ink); font-weight: 600; }
.bp .mod-group { margin-top: 18px; }
.bp .mod-group h3 { margin-bottom: 10px; }
.bp .mod-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.bp .mod-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.bp .mod-top code { color: var(--bp-link); }
.bp .mod-lines { font-size: 0.76rem; color: var(--bp-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.bp .mod-role { margin-top: 4px; font-size: 0.86rem; font-weight: 600; }
.bp .mod p { margin-top: 5px; font-size: 0.86rem; line-height: 1.48; color: var(--bp-muted); }
.bp footer { padding-block: 18px 26px; font-size: 0.87rem; color: var(--bp-muted); border-top: 1px solid var(--bp-line); margin-top: 12px; }
.bp footer nav { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 8px; }
@media (max-width: 790px) {
  .bp .layout { display: block; }
  .bp aside { position: static; margin-bottom: 18px; }
  .bp nav.sections { display: flex; flex-wrap: wrap; }
  .bp nav.sections a { border: 1px solid var(--bp-line); }
  .bp .canvas { height: 440px; }
  .bp .cards, .bp .mod-list { grid-template-columns: 1fr; }
}`;

const STANDALONE_THEME = `:root { --bp-ink: #172939; --bp-muted: #435d6f; --bp-line: #cbd9e2; --bp-page: #ffffff; --bp-panel: #f4f8fb; --bp-card: #f8fbfd; --bp-dot: #d9e4eb; --bp-diagram: #ffffff; --bp-diagram-filter: none; --bp-button: #ffffff; --bp-hover: #e7f1f7; --bp-link: #184f68; --bp-active: #dcebf8; font-family: system-ui, -apple-system, sans-serif; color: var(--bp-ink); }
:root[data-theme="dark"] { --bp-ink: #e8f0f5; --bp-muted: #b5c7d3; --bp-line: #3b4f60; --bp-page: #141d27; --bp-panel: #1b2733; --bp-card: #1b2733; --bp-dot: #2a3a48; --bp-diagram: #1a1a1a; --bp-diagram-filter: invert(0.9) hue-rotate(180deg); --bp-button: #22313f; --bp-hover: #2b3e4f; --bp-link: #a7d8f1; --bp-active: #274157; }
html, body { background: var(--bp-page); }
body { margin: 0; padding-inline: 16px; color: var(--bp-ink); }
.bp { max-width: 1240px; margin: 0 auto; }`;

// T3's own variables, with fallbacks so the fragment still reads outside T3. No page background or outer card.
const INLINE_THEME = `.bp { --bp-ink: var(--foreground, #172939); --bp-muted: var(--muted-foreground, #435d6f); --bp-line: var(--border, #cbd9e2); --bp-panel: var(--secondary, #f4f8fb); --bp-card: var(--card, #f8fbfd); --bp-button: var(--card, #ffffff); --bp-hover: var(--secondary, #e7f1f7); --bp-active: var(--secondary, #dcebf8); --bp-link: var(--primary, #184f68); --bp-dot: var(--border, #d9e4eb); --bp-diagram: #ffffff; --bp-diagram-filter: none; color: var(--bp-ink); font-family: inherit; }
@media (prefers-color-scheme: dark) { .bp { --bp-diagram: #1a1a1a; --bp-dot: #2a3a48; --bp-diagram-filter: invert(0.9) hue-rotate(180deg); } }
.dark .bp, [data-theme="dark"] .bp { --bp-diagram: #1a1a1a; --bp-dot: #2a3a48; --bp-diagram-filter: invert(0.9) hue-rotate(180deg); }
.bp header.page { padding-top: 4px; }`;

const THEME_BOOT = `(() => {
  const asked = new URLSearchParams(window.location.search).get("theme");
  const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = asked === "light" || asked === "dark" ? asked : dark ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();`;

const THEME_SYNC = `function applyTheme(theme) {
  if (theme !== "light" && theme !== "dark") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}
document.getElementById("themeToggle")?.addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
const askedTheme = new URLSearchParams(window.location.search).get("theme");
if (window.parent !== window) {
  window.addEventListener("message", (event) => {
    if (event.origin !== window.location.origin) return;
    if (event.data?.type === "foreman-live") applyTheme(event.data.theme);
  });
  window.parent.postMessage({ type: "foreman-ready" }, window.location.origin);
} else if (askedTheme !== "light" && askedTheme !== "dark") {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (event) => applyTheme(event.matches ? "dark" : "light"));
}`;

const INTERACTION = `function setupDiagram(view) {
  const tools = view.querySelector(".tools");
  const canvas = view.querySelector(".canvas");
  const picture = canvas.querySelector(".pic");
  const output = tools.querySelector("output");
  const width = Number(picture.dataset.w);
  const height = Number(picture.dataset.h);
  const pointers = new Map();
  let x = 0, y = 0, scale = 1, fitted = true;
  canvas.tabIndex = 0;
  picture.style.width = width + "px";
  picture.style.height = height + "px";
  function draw() {
    picture.style.transform = "translate(" + x + "px, " + y + "px) scale(" + scale + ")";
    output.value = Math.round(scale * 100) + "%";
  }
  function fit() {
    if (!canvas.clientWidth) return;
    scale = Math.min(1, (canvas.clientWidth - 24) / width, (canvas.clientHeight - 24) / height);
    x = (canvas.clientWidth - width * scale) / 2;
    y = (canvas.clientHeight - height * scale) / 2;
    fitted = true;
    draw();
  }
  function zoom(factor, anchorX = canvas.clientWidth / 2, anchorY = canvas.clientHeight / 2) {
    const next = Math.min(4, Math.max(0.1, scale * factor));
    x = anchorX - ((anchorX - x) * next) / scale;
    y = anchorY - ((anchorY - y) * next) / scale;
    scale = next;
    fitted = false;
    draw();
  }
  function pan(dx, dy) { x += dx; y += dy; fitted = false; draw(); }
  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  tools.addEventListener("click", (event) => {
    const action = event.target.closest("button")?.dataset.zoom;
    if (action === "fit") fit();
    if (action === "in") zoom(1.25);
    if (action === "out") zoom(0.8);
  });
  canvas.addEventListener("wheel", (event) => {
    if (document.activeElement !== canvas && !event.ctrlKey) return;
    event.preventDefault();
    const anchor = point(event);
    zoom(Math.exp(-event.deltaY * 0.002), anchor.x, anchor.y);
  }, { passive: false });
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointers.size >= 2) return;
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, point(event));
  });
  canvas.addEventListener("pointermove", (event) => {
    const before = pointers.get(event.pointerId);
    if (!before) return;
    const after = point(event);
    const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
    pointers.set(event.pointerId, after);
    if (other) {
      const d1 = Math.hypot(before.x - other.x, before.y - other.y);
      const d2 = Math.hypot(after.x - other.x, after.y - other.y);
      zoom(d2 / Math.max(1, d1), (before.x + other.x) / 2, (before.y + other.y) / 2);
      pan((after.x - before.x) / 2, (after.y - before.y) / 2);
    } else pan(after.x - before.x, after.y - before.y);
  });
  canvas.addEventListener("lostpointercapture", (event) => pointers.delete(event.pointerId));
  canvas.addEventListener("keydown", (event) => {
    const actions = { ArrowLeft: () => pan(-32, 0), ArrowRight: () => pan(32, 0), ArrowUp: () => pan(0, -32), ArrowDown: () => pan(0, 32), "+": () => zoom(1.25), "=": () => zoom(1.25), "-": () => zoom(0.8), "0": fit };
    if (!Object.hasOwn(actions, event.key)) return;
    event.preventDefault();
    actions[event.key]();
  });
  new ResizeObserver(() => { if (fitted) fit(); }).observe(canvas);
  fit();
}
for (const view of root.querySelectorAll(".view")) if (view.querySelector(".canvas")) setupDiagram(view);
const links = [...root.querySelectorAll("nav.sections a")];
function show(id) {
  const active = links.find((link) => link.dataset.view === id) ?? links[0];
  for (const link of links) {
    root.querySelector("#" + link.dataset.view).hidden = link !== active;
    if (link === active) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}
root.addEventListener("click", (event) => {
  const link = event.target.closest("a[data-view]");
  if (!link) return;
  event.preventDefault();
  show(link.dataset.view);
  if (STANDALONE) history.replaceState(null, "", "#" + link.dataset.view);
});
if (STANDALONE) window.addEventListener("hashchange", () => show(location.hash.slice(1)));
show(STANDALONE ? location.hash.slice(1) : "");`;

function body(spec: Blueprint, pictures: Map<string, Picture>, mode: Mode): string {
  const total = fileCount(spec);
  const views = spec.views.map((view) => section(view, pictures.get(view.diagram) as Picture, mode, total));
  if (spec.safeguards.length) views.push(safeguardsSection(spec));
  if (spec.modules.length) views.push(modulesSection(spec));
  const toggle = mode === 'standalone' ? '<button type="button" class="theme-btn" id="themeToggle">Toggle theme</button>' : '';
  const links = spec.links.length ? `<nav aria-label="Engineering documents">${spec.links.map((link) => `<a href="${esc(link.href)}">${esc(link.label)}</a>`).join('')}</nav>` : '';
  return `<div class="bp" id="bp-root">
<header class="page"><div><h1>${prose(spec.title)}</h1><p>${prose(spec.subtitle)}</p></div>${toggle}</header>
<div class="layout">
<aside>${nav(spec)}</aside>
<main>
${views.join('\n')}
</main>
</div>
<footer><p>${prose(spec.footer)}</p>${links}</footer>
</div>`;
}

const script = (mode: Mode): string => `<script>
(() => {
const STANDALONE = ${mode === 'standalone'};
const root = document.getElementById("bp-root");
${mode === 'standalone' ? THEME_SYNC : ''}
${INTERACTION}
})();
</script>`;

export function renderPage(spec: Blueprint, pictures: Map<string, Picture>, mode: Mode): string {
  const content = `${body(spec, pictures, mode)}\n${script(mode)}`;
  if (mode === 'inline') return `<style>\n${INLINE_THEME}\n${LAYOUT}\n</style>\n${content}\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(spec.title)}</title>
<script>
${THEME_BOOT}
</script>
<style>
${STANDALONE_THEME}
${LAYOUT}
</style>
</head>
<body>
${content}
</body>
</html>
`;
}

/** Fills each module's line count from the file under `root`, and names any listed file that is missing. */
export function countModules(spec: Blueprint, root: string): string[] {
  const missing = listedFiles(spec).filter((path) => !existsSync(join(root, path)));
  for (const item of spec.modules.flatMap((group) => group.items)) {
    const path = join(root, item.path);
    if (existsSync(path)) item.lines = countLines(readFileSync(path, 'utf8'));
  }
  return missing;
}

export function buildBlueprint(dir: string, { root, inline }: { root?: string; inline?: string } = {}): Report {
  const report = new Report('build', dir);
  const { spec, errors } = readSpec(dir);
  for (const error of errors) report.fail('spec', error);
  if (!spec) return report;
  if (root) {
    const missing = countModules(spec, resolve(root));
    if (missing.length) report.fail('files', `${plural(missing.length, 'listed file')} missing under ${root}: ${listed(missing)}`);
  }
  const pictures = new Map<string, Picture>();
  for (const view of spec.views) {
    const name = view.diagram.replace(/\.mmd$/, '.svg');
    const path = join(dir, name);
    const svg = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const size = svg ? svgSize(svg) : null;
    if (!svg || !size) report.fail('pictures', `${name} is ${svg ? 'missing its width and height' : 'missing'}; run \`bp render\` first`);
    else pictures.set(view.diagram, { svg, ...size });
  }
  if (!report.passed) return report;
  writeFileSync(join(dir, 'index.html'), renderPage(spec, pictures, 'standalone'));
  report.ok('page', `index.html: ${plural(spec.views.length, 'view')}${spec.safeguards.length ? ', safeguards' : ''}${spec.modules.length ? `, ${plural(fileCount(spec), 'major file')}${root ? ' with counted lines' : ''}` : ''}`);
  if (inline) {
    writeFileSync(inline, renderPage(spec, pictures, 'inline'));
    report.ok('inline', `${inline}: T3 chat fragment with the pictures inlined`);
  }
  return report;
}
