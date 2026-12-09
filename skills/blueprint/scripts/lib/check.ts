// `bp check`: everything about a blueprint folder that can be read from its files. Connector crossings need
// path geometry from a browser, so `bp render` checks those; this re-checks box overlaps from the markup.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CARDS } from './page.ts';
import { checkPrivacy } from './privacy.ts';
import { listed, plural, Report } from './report.ts';
import type { Blueprint } from './spec.ts';
import { listedFiles, readSpec, SPEC } from './spec.ts';
import { squash, svgProblems, svgText } from './svg.ts';
import { jargon, mermaidLabels, visibleText } from './text.ts';
import type { Leak } from './text.ts';

const SLOT = /\{\{fill:/g;
const read = (dir: string, name: string): string | null => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null);
const named = (leaks: Leak[]): string => listed(leaks.map((leak) => `${leak.kind} ${JSON.stringify(leak.sample)}`), 4);

export interface Problems {
  fails: string[];
  notes: string[];
}

/** The standalone page: offline, named, theme-synced, with the three cards per view and plain prose outside <code>. */
export function htmlProblems(html: string, views = 1): Problems {
  const fails: string[] = [];
  const notes: string[] = [];
  if (!/<title>\s*\S[\s\S]*?<\/title>/i.test(html)) fails.push('no <title>');
  const external = [...new Set(html.match(/\bhttps?:\/\/(?!www\.w3\.org\/)[^\s"'<>)]+|(?<=(?:src|href)\s*=\s*["'])\/\/[^"']+/gi) ?? [])];
  if (external.length) fails.push(`names ${plural(external.length, 'external URL')} (${listed(external, 3)}); the page must work offline`);
  const ready = /postMessage\(\s*\{[^}]*["']foreman-ready["']/.test(html);
  const live = /["']foreman-live["']/.test(html) && /addEventListener\(\s*["']message["']/.test(html);
  if (!ready || !live) fails.push('no theme handshake: post `foreman-ready` to the parent and apply the theme from `foreman-live`');
  else if (!/event\.origin\s*!==\s*window\.location\.origin/.test(html)) fails.push('the `foreman-live` listener must compare event.origin with its own origin');
  if (!/data-theme="dark"/.test(html)) notes.push('no dark styles, so a dark Progress Board shows a light page');
  for (const card of CARDS) {
    const count = html.split(`>${card}<`).length - 1;
    if (count < views) fails.push(`summary card "${card}" appears ${count} time(s) for ${plural(views, 'view')}`);
  }
  if (!/data-zoom="fit"/.test(html)) notes.push('no Fit control on the diagram canvas');
  if ([...html.matchAll(/<style\b[\s\S]*?<\/style>|\bstyle="[^"]*"/gi)].some(([css]) => css.includes('!important'))) fails.push('a style holds !important, which Biome forbids');
  const leaks: Leak[] = [];
  for (const text of visibleText(html)) for (const hit of jargon(text)) if (!leaks.some((leak) => leak.sample === hit.sample)) leaks.push(hit);
  if (leaks.length) fails.push(`${plural(leaks.length, 'engineering term')} in reader-facing text; put file names in backticks so they render as <code>: ${named(leaks)}`);
  return { fails, notes };
}

function checkSlots(dir: string, report: Report): void {
  const names = [SPEC, 'index.html', ...(existsSync(join(dir, 'views')) ? readdirSync(join(dir, 'views')).filter((name) => name.endsWith('.mmd')).map((name) => `views/${name}`) : [])];
  const open = names.map((name) => [name, (read(dir, name) ?? '').match(SLOT)?.length ?? 0] as const).filter(([, count]) => count);
  if (open.length) report.fail('slots', `unfilled {{fill: …}} slots: ${listed(open.map(([name, count]) => `${name} (${count})`))}`);
  else report.ok('slots', 'no unfilled {{fill: …}} slot');
}

function checkDiagrams(dir: string, spec: Blueprint | null, report: Report): void {
  const views = existsSync(join(dir, 'views')) ? readdirSync(join(dir, 'views')).map((name) => `views/${name}`) : [];
  const sources = views.filter((name) => name.endsWith('.mmd'));
  const pictures = views.filter((name) => name.endsWith('.svg'));
  const before = report.fails.length;
  if (spec) {
    for (const view of spec.views) if (!sources.includes(view.diagram)) report.fail('diagrams', `${view.diagram} (view "${view.id}") is missing`);
    const unused = sources.filter((name) => !spec.views.some((view) => view.diagram === name));
    if (unused.length) report.note('diagrams', `${listed(unused)} ${unused.length === 1 ? 'is' : 'are'} not named by any view`);
  }
  if (!sources.length) report.fail('diagrams', 'views/ holds no Mermaid source (*.mmd)');
  for (const source of sources) {
    const picture = source.replace(/\.mmd$/, '.svg');
    const labels = mermaidLabels(read(dir, source) ?? '');
    const leaks = labels.flatMap((label) => jargon(label, { label: true }));
    if (leaks.length) report.fail('diagrams', `${source}: ${plural(leaks.length, 'engineering term')} on the diagram: ${named(leaks)}`);
    const svg = read(dir, picture);
    if (svg === null) {
      report.fail('diagrams', `${picture} is missing; run \`bp render\``);
      continue;
    }
    const result = svgProblems(svg);
    for (const message of result.fails) report.fail('diagrams', `${picture}: ${message}`);
    for (const message of result.notes) report.note('diagrams', `${picture}: ${message}`);
    const rendered = svgText(svg);
    const stale = labels.filter((label) => !rendered.includes(squash(label)));
    if (stale.length) report.fail('diagrams', `${picture} is stale: ${listed(stale.map((label) => JSON.stringify(label)), 2)} not in it; run \`bp render\``);
  }
  for (const picture of pictures.filter((name) => !sources.includes(name.replace(/\.svg$/, '.mmd')))) report.fail('diagrams', `${picture} has no Mermaid source beside it`);
  if (report.fails.length === before) report.ok('diagrams', `${plural(sources.length, 'diagram')}: plain labels, rendered, current, titled, sized, no box overlap`);
}

function checkPage(dir: string, spec: Blueprint | null, report: Report): void {
  const html = read(dir, 'index.html');
  if (html === null) {
    report.fail('page', 'index.html is missing; run `bp build`');
    return;
  }
  const before = report.fails.length;
  const result = htmlProblems(html, spec?.views.length ?? 1);
  for (const message of result.fails) report.fail('page', `index.html: ${message}`);
  for (const message of result.notes) report.note('page', `index.html: ${message}`);
  if (spec) {
    const absent = spec.views.filter((view) => !html.includes(`id="${view.id}"`) || !html.includes(view.diagram.replace(/\.mmd$/, '.svg')));
    if (absent.length) report.fail('page', `index.html is stale: no ${listed(absent.map((view) => `"${view.id}"`))} view; run \`bp build\``);
    if (spec.modules.length && !html.includes('id="modules"')) report.fail('page', 'index.html has no Major TypeScript Files tab; run `bp build`');
  }
  const dangling = [...new Set([...html.matchAll(/["'(](views\/[\w./-]+\.svg)["')]/g)].map((match) => match[1] ?? ''))].filter((name) => !existsSync(join(dir, name)));
  if (dangling.length) report.fail('page', `index.html points at missing ${listed(dangling)}`);
  if (report.fails.length === before) report.ok('page', 'index.html: offline, titled, theme handshake, three cards per view, plain prose');
}

function checkFiles(spec: Blueprint, root: string, report: Report): void {
  const files = listedFiles(spec);
  const missing = files.filter((path) => !existsSync(join(root, path)));
  if (missing.length) report.fail('files', `${plural(missing.length, 'listed file')} missing under the root: ${listed(missing)}`);
  else report.ok('files', `${plural(files.length, 'listed file')} exist under the root`);
  const inTab = new Set(spec.modules.flatMap((group) => group.items.map((item) => item.path)));
  const stray = spec.views.flatMap((view) => view.files.map((file) => file.path)).filter((path) => spec.modules.length && !inTab.has(path));
  if (stray.length) report.note('files', `${listed([...new Set(stray)])} ${stray.length === 1 ? 'is' : 'are'} on a stage strip but not in the Major TypeScript Files tab`);
}

export function checkBlueprint(dir: string, { root, strict = false }: { root?: string; strict?: boolean } = {}): Report {
  const report = new Report('check', dir);
  const { spec, errors } = readSpec(dir);
  for (const error of errors) report.fail('spec', `${SPEC}: ${error}`);
  if (spec) report.ok('spec', `${SPEC}: ${plural(spec.views.length, 'view')}, ${plural(spec.safeguards.length, 'safeguard')}, ${plural(spec.modules.reduce((sum, group) => sum + group.items.length, 0), 'major file')}`);
  checkSlots(dir, report);
  checkDiagrams(dir, spec, report);
  checkPage(dir, spec, report);
  checkPrivacy(dir, report);
  if (root && spec) checkFiles(spec, resolve(root), report);
  if (strict) report.harden();
  return report;
}
