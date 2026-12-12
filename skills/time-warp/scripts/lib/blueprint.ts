// The owner-facing blueprint: index.html plus views/*.mmd and their rendered views/*.svg. These checks read
// the files only, so connector crossings, which need a browser to measure, are left to the eye at Gate 1.
// The Progress Board frames index.html and themes it through the `foreman-ready` / `foreman-live` messages.

import type { Drawing } from './git.ts';
import { listed, plural } from './report.ts';
import type { Report } from './report.ts';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole: string, name: string) => {
    if (name.startsWith('#')) return String.fromCodePoint(/^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name] ?? whole;
  });
}

const attributes = (tag: string): Record<string, string | undefined> => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(([, name = '', value = '']) => [name, value]));
const squash = (text: string): string => decode(text).replace(/\s+/g, '').toLowerCase();

export interface Leak {
  kind: string;
  sample: string;
}

/** Raw engineering words that do not belong on a picture the owner approves. */
export function jargon(text: string, { stepPrefixes = [], label = false }: { stepPrefixes?: string[]; label?: boolean } = {}): Leak[] {
  const rules: [string, RegExp][] = [
    ['file path', /(?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|sql|py|json|ya?ml|md|css|html|sh|toml)\b/],
    ['file path', /\b(?:src|schema|scripts)\/[\w./-]+/],
    ['file name', /\b[\w-]+\.(?:tsx?|mjs|sql|py|ya?ml)\b/],
    ['code identifier', /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/],
    ['function call', /\b\w+\(\)/],
    ['HTTP status', /\bHTTP\s*\d{3}\b/i],
    ['HTTP status', /\b(?:status|code|error|returns?|refus\w*)\s+[45]\d\d\b/i],
    ['commit SHA', /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/],
  ];
  if (label) rules.push(['HTTP status', /^\W*(?:409|422)\b/]);
  if (stepPrefixes.length) rules.push(['internal step code', new RegExp(`\\b(?:${stepPrefixes.join('|')})-\\d+\\b`)]);
  const found: Leak[] = [];
  for (const [kind, pattern] of rules) {
    const sample = text.match(pattern)?.[0];
    if (sample !== undefined && !found.some((item) => item.sample === sample)) found.push({ kind, sample });
  }
  return found;
}

function pageBody(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|footer|code|pre)\b[\s\S]*?<\/\1>/gi, ' ');
}

/** A deliberately narrow convention for a static example, independent of layout and scripting. */
export function previewValues(html: string): Map<string, string[]> {
  const values = new Map<string, string[]>();
  const span = /<span\s+data-checkpoint=["'](S\d+[a-z]?)["']\s*>([^<]*)<\/span>/g;
  for (const [, id, value] of pageBody(html).matchAll(span)) {
    values.set(id, [...(values.get(id) ?? []), decode(value).replace(/\s+/g, ' ').trim()]);
  }
  return values;
}

/** Text a reader sees in an HTML page, plus alt and aria-label. */
export function visibleText(html: string): string[] {
  const body = pageBody(html);
  const spoken = [...body.matchAll(/\b(?:alt|aria-label|title)\s*=\s*"([^"]*)"/g)].map((match) => match[1] ?? '');
  const nodes = body.replace(/<[^>]+>/g, '\n').split('\n');
  return [...nodes, ...spoken].map((text) => decode(text).replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Quoted node labels and edge labels from Mermaid source. */
export function mermaidLabels(source: string): string[] {
  const labels: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^(?:%%|classDef\b|class\b|style\b|linkStyle\b|click\b)/.test(trimmed)) continue;
    for (const pattern of [/"([^"]+)"/g, /\|([^|"]+)\|/g, /--\s+([^->|"][^->|"]*?)\s+--?>/g]) {
      for (const [, label = ''] of trimmed.matchAll(pattern)) labels.push(label);
    }
  }
  const code = (whole: string, name: string): string => (/^\d+$/.test(name) ? String.fromCodePoint(Number(name)) : ENTITIES[name] ?? whole);
  return labels
    .map((label) => label.replace(/<br\s*\/?>/gi, ' ').replace(/#(quot|amp|lt|gt|apos|\d+);/g, code).trim())
    .filter(Boolean);
}

const translation = (value = ''): [number, number] => {
  const match = value.match(/translate\(\s*(-?[\d.]+)(?:[,\s]+(-?[\d.]+))?\s*\)/);
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : [0, 0];
};

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function localBox(segment: string): Box | null {
  const [whole, kind] = segment.match(/<(rect|polygon|circle|ellipse|path)\b[^>]*>/) ?? [];
  if (whole === undefined) return null;
  const tag = attributes(whole);
  const [dx, dy] = translation(tag.transform);
  let xs: number[];
  let ys: number[];
  if (kind === 'rect') {
    xs = [Number(tag.x ?? 0), Number(tag.x ?? 0) + Number(tag.width)];
    ys = [Number(tag.y ?? 0), Number(tag.y ?? 0) + Number(tag.height)];
  } else if (kind === 'circle' || kind === 'ellipse') {
    const rx = Number(tag.r ?? tag.rx);
    const ry = Number(tag.r ?? tag.ry);
    xs = [Number(tag.cx ?? 0) - rx, Number(tag.cx ?? 0) + rx];
    ys = [Number(tag.cy ?? 0) - ry, Number(tag.cy ?? 0) + ry];
  } else {
    const source = kind === 'polygon' ? tag.points ?? '' : tag.d ?? '';
    // Relative path commands would need a full path walk. Mermaid writes absolute ones.
    if (kind === 'path' && /[a-z]/.test(source.replace(/e[-+]?\d/gi, ''))) return null;
    const numbers = (source.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? []).map(Number);
    xs = numbers.filter((_, index) => index % 2 === 0);
    ys = numbers.filter((_, index) => index % 2 === 1);
  }
  if (!xs.length || !ys.length || [...xs, ...ys].some(Number.isNaN)) return null;
  return { left: Math.min(...xs) + dx, right: Math.max(...xs) + dx, top: Math.min(...ys) + dy, bottom: Math.max(...ys) + dy };
}

const textOf = (segment: string): string => decode(segment.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

export interface Shape extends Box {
  kind: 'node' | 'label';
  text: string;
}

/** Node and edge-label boxes in the SVG's own coordinates, read from Mermaid's flowchart markup. */
export function svgBoxes(svg: string): Shape[] {
  const groups = [...svg.matchAll(/<g class="(node |edgeLabel"|edgeLabels"|edgePaths"|clusters"|nodes")[^>]*>/g)];
  return groups.flatMap((group, position): Shape[] => {
    const kind = group[1] === 'node ' ? 'node' : group[1] === 'edgeLabel"' ? 'label' : null;
    if (!kind) return [];
    const segment = svg.slice(group.index + group[0].length, groups[position + 1]?.index ?? svg.length);
    const [x, y] = translation(attributes(group[0]).transform);
    let box = localBox(segment);
    if (kind === 'label') {
      const inner = segment.match(/<g class="label"[^>]*>/);
      const [dx, dy] = translation(inner ? attributes(inner[0]).transform : '');
      box = box && { left: box.left + dx, right: box.right + dx, top: box.top + dy, bottom: box.bottom + dy };
    }
    if (!box || box.right - box.left < 1 || box.bottom - box.top < 1) return [];
    return [{ kind, text: textOf(segment), left: box.left + x, right: box.right + x, top: box.top + y, bottom: box.bottom + y }];
  });
}

const SLACK = 1;
const overlaps = (a: Box, b: Box): boolean => a.left < b.right - SLACK && a.right > b.left + SLACK && a.top < b.bottom - SLACK && a.bottom > b.top + SLACK;

export interface Problems {
  fails: string[];
  notes: string[];
}

export function svgProblems(svg: string): Problems {
  const fails: string[] = [];
  const notes: string[] = [];
  const root = svg.match(/<svg\b[^>]*>/)?.[0] ?? '';
  if (!root) return { fails: ['not an SVG file'], notes };
  if (/(?:href|src)\s*=\s*"https?:\/\/(?!www\.w3\.org)|@import|url\(\s*["']?https?:/i.test(svg)) fails.push('loads a remote resource, so it is not self-contained');
  if (!/<title>\s*\S[\s\S]*?<\/title>/.test(svg)) notes.push('no <title>, so the picture has no accessible name of its own');
  if (/role="graphics-document document"/.test(root)) notes.push('root role is Mermaid\'s "graphics-document document"; role="img" reads better');

  const boxes = svgBoxes(svg);
  const view = (attributes(root).viewBox ?? '').trim().split(/[\s,]+/).map(Number);
  if (view.length === 4 && view.every(Number.isFinite)) {
    const [left = 0, top = 0, width = 0, height = 0] = view;
    const outside = boxes.filter((box) => box.left < left - SLACK || box.top < top - SLACK || box.right > left + width + SLACK || box.bottom > top + height + SLACK);
    if (outside.length) fails.push(`${plural(outside.length, 'shape')} cut off by the canvas edge (${listed(outside.map((box) => JSON.stringify(box.text)), 3)})`);
  } else notes.push('no viewBox, so bounds were not checked');
  const collisions: string[] = [];
  boxes.forEach((box, index) => {
    for (const other of boxes.slice(index + 1)) {
      if (overlaps(box, other)) collisions.push(`${JSON.stringify(box.text)} overlaps ${JSON.stringify(other.text)}`);
    }
  });
  if (collisions.length) fails.push(`${plural(collisions.length, 'overlap')}: ${listed(collisions, 3)}`);
  return { fails, notes };
}

const CARDS = ['What happens', 'Why it matters', 'How edge cases are protected'];

export function htmlProblems(html: string, stepPrefixes: string[] = []): Problems {
  const fails: string[] = [];
  const notes: string[] = [];
  if (!/<title>\s*\S[\s\S]*?<\/title>/i.test(html)) fails.push('no <title>');
  const remote = [
    /<(?:script|img|iframe|source|video|audio|embed)\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i,
    /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i,
    /@import\b/i,
    /url\(\s*["']?(?:https?:)?\/\//i,
    /\b(?:fetch|import)\(\s*["'`]https?:/i,
  ].some((pattern) => pattern.test(html));
  if (remote) fails.push('loads a remote script, style, font or image; the page must work offline');
  const ready = /postMessage\(\s*\{[^}]*["']foreman-ready["']/.test(html);
  const live = /["']foreman-live["']/.test(html) && /addEventListener\(\s*["']message["']/.test(html);
  if (!ready || !live) fails.push('no theme handshake: post `foreman-ready` to the parent and apply the theme from `foreman-live`');
  else if (!/\.origin\b/.test(html)) fails.push('the `foreman-live` listener must compare event.origin with its own origin');
  if (!/data-theme/.test(html)) notes.push('no data-theme styles, so a dark Progress Board shows a light page');
  const missing = CARDS.filter((card) => !html.includes(card));
  if (missing.length) fails.push(`missing summary card ${listed(missing.map((card) => JSON.stringify(card)))}`);
  if (!/data-zoom\s*=\s*["']fit["']|>\s*Fit\s*</.test(html)) notes.push('no Fit control on the diagram canvas');

  const leaks: Leak[] = [];
  for (const text of visibleText(html)) {
    for (const hit of jargon(text, { stepPrefixes })) {
      if (!leaks.some((leak) => leak.sample === hit.sample)) leaks.push(hit);
    }
  }
  // A step code beside a plain sentence is cheap and visible. Paths, identifiers and status codes are not the owner's words.
  const codes = leaks.filter((leak) => leak.kind === 'internal step code');
  const hard = leaks.filter((leak) => leak.kind !== 'internal step code');
  if (hard.length) fails.push(`${plural(hard.length, 'engineering term')} in owner-facing text: ${listed(hard.map((leak) => `${leak.kind} ${JSON.stringify(leak.sample)}`), 4)}`);
  if (codes.length) notes.push(`${plural(codes.length, 'internal step code')} in owner-facing text (${listed(codes.map((leak) => leak.sample), 3)})`);
  return { fails, notes };
}

export function checkBlueprint(drawing: Drawing, report: Report, stepPrefixes: string[]): void {
  const html = drawing.text('index.html');
  const names = drawing.names().filter((name) => name.startsWith('views/'));
  const sources = names.filter((name) => name.endsWith('.mmd'));
  const pictures = names.filter((name) => name.endsWith('.svg'));
  const before = report.fails.length;

  if (html === null) report.fail('blueprint', 'index.html is missing; the owner approves the drawing from this page');
  else {
    const result = htmlProblems(html, stepPrefixes);
    for (const message of result.fails) report.fail('blueprint', `index.html: ${message}`);
    for (const message of result.notes) report.note('blueprint', `index.html: ${message}`);
    const shown = pictures.filter((name) => html.includes(name));
    const hidden = pictures.filter((name) => !html.includes(name));
    if (hidden.length) report.fail('blueprint', `index.html never shows ${listed(hidden)}`);
    const dangling = [...html.matchAll(/["'(](views\/[\w./-]+\.svg)["')]/g)].map((match) => match[1] ?? '').filter((name) => !drawing.has(name));
    if (dangling.length) report.fail('blueprint', `index.html points at missing ${listed([...new Set(dangling)])}`);
    for (const card of CARDS) {
      const count = html.split(card).length - 1;
      if (count && count < shown.length) report.note('blueprint', `index.html: ${JSON.stringify(card)} appears ${count} time(s) for ${plural(shown.length, 'diagram')}`);
    }
  }

  if (!sources.length) report.fail('blueprint', 'views/ holds no Mermaid source (*.mmd); a card grid without a flow diagram is not a drawing');
  for (const source of sources) {
    const picture = source.replace(/\.mmd$/, '.svg');
    const labels = mermaidLabels(drawing.text(source) ?? '');
    const leaks = labels.flatMap((label) => jargon(label, { stepPrefixes, label: true }).map((hit) => ({ ...hit, label })));
    if (leaks.length) report.fail('blueprint', `${source}: ${plural(leaks.length, 'engineering term')} on the diagram: ${listed(leaks.map((leak) => `${leak.kind} ${JSON.stringify(leak.sample)}`), 4)}`);
    if (!pictures.includes(picture)) {
      report.fail('blueprint', `${picture} is missing; render ${source}`);
      continue;
    }
    const svg = drawing.text(picture) ?? '';
    const result = svgProblems(svg);
    for (const message of result.fails) report.fail('blueprint', `${picture}: ${message}`);
    for (const message of result.notes) report.note('blueprint', `${picture}: ${message}`);
    const rendered = squash(svg.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ''));
    const stale = labels.filter((label) => !rendered.includes(squash(label)));
    if (stale.length) report.fail('blueprint', `${picture} is stale: ${plural(stale.length, 'label')} in ${source} ${stale.length === 1 ? 'is' : 'are'} not in it (${listed(stale.map((label) => JSON.stringify(label)), 2)}); render it again`);
  }
  for (const picture of pictures.filter((name) => !sources.includes(name.replace(/\.svg$/, '.mmd')))) {
    report.fail('blueprint', `${picture} has no Mermaid source beside it`);
  }
  if (report.fails.length === before) report.ok('blueprint', `index.html and ${plural(sources.length, 'diagram')}: offline, theme handshake, plain labels, no overlap, renders current`);
}
