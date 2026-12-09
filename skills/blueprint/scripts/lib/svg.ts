// Rendered Mermaid SVGs: the finishing pass `render` applies, and the static checks `check` runs. The static
// overlap check reads boxes from the markup; connector crossings need path geometry, so `render` measures
// those in the browser.

import { decode } from './text.ts';
import { listed, plural } from './report.ts';

const attributes = (tag: string): Record<string, string | undefined> => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(([, name = '', value = '']) => [name, value]));
const rootTag = (svg: string): string => svg.match(/<svg\b[^>]*>/)?.[0] ?? '';

function viewBox(root: string): [number, number, number, number] | null {
  const view = (attributes(root).viewBox ?? '').trim().split(/[\s,]+/).map(Number);
  return view.length === 4 && view.every(Number.isFinite) ? [view[0] ?? 0, view[1] ?? 0, view[2] ?? 0, view[3] ?? 0] : null;
}

/** The natural size the page lays the picture out at, from explicit width and height. */
export function svgSize(svg: string): { width: number; height: number } | null {
  const tag = attributes(rootTag(svg));
  const width = Number(tag.width);
  const height = Number(tag.height);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Explicit width and height from the viewBox, so a page's Fit centres the picture; role="img" in place of
 * Mermaid's "graphics-document document"; no !important; and a <title> so the picture has a name.
 */
export function finishSvg(svg: string, title: string): string {
  const root = rootTag(svg);
  if (!root) throw new Error('not an SVG file');
  const box = viewBox(root);
  let tag = root.replace(/\s(?:width|height|role)="[^"]*"/g, '');
  const size = box ? ` width="${Math.ceil(box[2])}" height="${Math.ceil(box[3])}"` : '';
  tag = tag.replace(/^<svg\b/, `<svg role="img"${size}`);
  let body = svg.replace(root, tag).replace(/\s*!important/g, '');
  if (!/<title>\s*\S[\s\S]*?<\/title>/.test(body)) {
    const safe = title.replace(/[&<>]/g, (char) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt' })[char]};`);
    body = body.replace(tag, `${tag}<title>${safe}</title>`);
  }
  return body.endsWith('\n') ? body : `${body}\n`;
}

const translation = (value = ''): [number, number] => {
  const match = value.match(/translate\(\s*(-?[\d.]+)(?:[,\s]+(-?[\d.]+))?\s*\)/);
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : [0, 0];
};

export interface Box {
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

const textOf = (segment: string): string => decode(segment.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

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
  const root = rootTag(svg);
  if (!root) return { fails: ['not an SVG file'], notes };
  if (/https?:\/\/(?!www\.w3\.org\/)/i.test(svg)) fails.push('names an external http(s) URL, so it is not self-contained');
  if (!/<title>\s*\S[\s\S]*?<\/title>/.test(svg)) fails.push('no <title>, so the picture has no accessible name');
  if (/role="graphics-document document"/.test(svg)) fails.push('role="graphics-document document" is Biome-forbidden; run `bp render`');
  if (/!important/.test(svg)) fails.push('holds !important, which Biome forbids; run `bp render`');
  if (!svgSize(svg)) fails.push('no explicit numeric width and height, so Fit cannot centre it; run `bp render`');

  const boxes = svgBoxes(svg);
  const box = viewBox(root);
  if (box) {
    const [left, top, width, height] = box;
    const outside = boxes.filter((shape) => shape.left < left - SLACK || shape.top < top - SLACK || shape.right > left + width + SLACK || shape.bottom > top + height + SLACK);
    if (outside.length) fails.push(`${plural(outside.length, 'shape')} cut off by the canvas edge (${listed(outside.map((shape) => JSON.stringify(shape.text)), 3)})`);
  } else notes.push('no viewBox, so bounds were not checked');
  const collisions: string[] = [];
  boxes.forEach((shape, index) => {
    for (const other of boxes.slice(index + 1)) if (overlaps(shape, other)) collisions.push(`${JSON.stringify(shape.text)} overlaps ${JSON.stringify(other.text)}`);
  });
  if (collisions.length) fails.push(`${plural(collisions.length, 'overlap')}: ${listed(collisions, 3)}`);
  return { fails, notes };
}

/** All visible label text in a rendered picture, squashed, for the staleness comparison. */
export const squash = (text: string): string => decode(text).replace(/\s+/g, '').toLowerCase();
export const svgText = (svg: string): string => squash(svg.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<title>[\s\S]*?<\/title>/g, '').replace(/<[^>]+>/g, ''));
