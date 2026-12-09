// `bp render`: Mermaid source to finished SVG through a real browser, then the geometry check. Every label and
// node box must stay clear of every other, and no connector may pass through a box it does not join.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listed, plural, Report } from './report.ts';
import { readSpec, SPEC } from './spec.ts';
import { finishSvg } from './svg.ts';

/** The Mermaid CLI release these checks were measured against; it bundles the ELK layout. */
export const MERMAID_CLI = '@mermaid-js/mermaid-cli@11.4.2';
export const RESULT = 'BP-RESULT ';

export const MERMAID_CONFIG = {
  layout: 'elk',
  theme: 'base',
  themeVariables: { fontFamily: 'Arial, sans-serif', fontSize: '16px', lineColor: '#526979', edgeLabelBackground: '#ffffff' },
  flowchart: { htmlLabels: false, curve: 'basis' },
};

export interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface Labelled extends Rect {
  id: string;
  text: string;
}

export interface Connector extends Rect {
  id: string;
  points: [number, number][];
}

export interface Scene {
  nodes: Labelled[];
  labels: Labelled[];
  edges: Connector[];
}

export interface Job {
  drawings: { name: string; source: string; svgId: string }[];
  config: object;
  executablePath: string;
}

export interface Rendered {
  name: string;
  svg: string;
  scene: Scene;
}

/** Mermaid writes a node as `<svg id>-flowchart-<node>-<n>`. */
export const nodeKey = (elementId: string): string => elementId.match(/flowchart-(.+)-\d+$/)?.[1] ?? elementId;

/** Mermaid writes an edge as `L_<from>_<to>_<n>[_<n>]`; node names may hold underscores, so match against real names. */
export function edgeEnds(edgeId: string, keys: string[]): [string, string] | null {
  const body = edgeId.replace(/^.*?L_/, '');
  for (const from of keys) {
    if (!body.startsWith(`${from}_`)) continue;
    const rest = body.slice(from.length + 1);
    const to = keys.find((key) => rest.startsWith(key) && /^(?:_\d+)+$/.test(rest.slice(key.length)));
    if (to !== undefined) return [from, to];
  }
  return null;
}

const intersects = (a: Rect, b: Rect): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const inside = ([x, y]: [number, number], box: Rect): boolean => x > box.left && x < box.right && y > box.top && y < box.bottom;

/** Every label or node overlap, and every connector that passes through a box other than its own ends and label. */
export function collisions(scene: Scene): string[] {
  const nodes = scene.nodes.map((node) => ({ ...node, key: nodeKey(node.id) }));
  const keys = nodes.map((node) => node.key);
  const found: string[] = [];
  const shapes = [...scene.labels, ...nodes];
  shapes.forEach((shape, index) => {
    for (const other of shapes.slice(index + 1)) {
      if (intersects(shape, other)) found.push(`${JSON.stringify(shape.text)} overlaps ${JSON.stringify(other.text)}`);
    }
  });
  for (const edge of scene.edges) {
    const ends = edgeEnds(edge.id, keys) ?? ['', ''];
    const own = scene.labels.find((label) => label.id === edge.id)?.text;
    const name = own ?? `${nodes.find((node) => node.key === ends[0])?.text ?? '?'} → ${nodes.find((node) => node.key === ends[1])?.text ?? '?'}`;
    const obstacles = [...scene.labels.filter((label) => label.id !== edge.id), ...nodes.filter((node) => !ends.includes(node.key))];
    for (const box of obstacles) {
      if (intersects(edge, box) && edge.points.some((point) => inside(point, box))) found.push(`connector ${JSON.stringify(name)} crosses ${JSON.stringify(box.text)}`);
    }
  }
  return found;
}

export interface Probe {
  env: Record<string, string | undefined>;
  home: string;
  exists(path: string): boolean;
  list(dir: string): string[];
}

const SYSTEM: Probe = {
  env: process.env,
  home: homedir(),
  exists: existsSync,
  list: (dir) => (existsSync(dir) ? readdirSync(dir) : []),
};

const INSTALLED = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];
const PLAYWRIGHT_BUILDS = [
  'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
  'chrome-linux64/chrome',
  'chrome-linux/chrome',
];

/** --chrome, then CHROME_PATH, then an installed Chrome or Chromium, then the newest Playwright Chromium. */
export function findChrome(flag: string | undefined, probe: Probe = SYSTEM): string | null {
  const asked = flag ?? probe.env.CHROME_PATH;
  if (asked) return probe.exists(asked) ? asked : null;
  const installed = INSTALLED.find((path) => probe.exists(path));
  if (installed) return installed;
  for (const cache of [join(probe.home, 'Library/Caches/ms-playwright'), join(probe.home, '.cache/ms-playwright')]) {
    const builds = probe.list(cache).filter((name) => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    for (const build of builds) {
      const found = PLAYWRIGHT_BUILDS.map((path) => join(cache, build, path)).find((path) => probe.exists(path));
      if (found) return found;
    }
  }
  return null;
}

/** The diagrams blueprint.json names, or every views/*.mmd when there is no valid spec yet. */
export function diagramsOf(dir: string): { path: string; title: string }[] {
  const { spec } = readSpec(dir);
  if (spec) return spec.views.map((view) => ({ path: view.diagram, title: view.title }));
  const views = join(dir, 'views');
  return (existsSync(views) ? readdirSync(views) : []).filter((name) => name.endsWith('.mmd')).sort().map((name) => ({ path: `views/${name}`, title: basename(name, '.mmd') }));
}

const WORKER = fileURLToPath(new URL('./browser.ts', import.meta.url));

export function renderBlueprint(dir: string, { chrome, overlapCheck = true }: { chrome?: string; overlapCheck?: boolean } = {}): Report {
  const report = new Report('render', dir);
  const diagrams = diagramsOf(dir);
  if (!diagrams.length) {
    report.fail('render', `no diagrams: ${SPEC} names none and views/ holds no *.mmd`);
    return report;
  }
  const missing = diagrams.filter((diagram) => !existsSync(join(dir, diagram.path)));
  if (missing.length) {
    report.fail('render', `missing ${listed(missing.map((diagram) => diagram.path))}`);
    return report;
  }
  const executablePath = findChrome(chrome);
  if (!executablePath) {
    report.fail('browser', chrome ?? process.env.CHROME_PATH ? `no browser at ${chrome ?? process.env.CHROME_PATH}` : 'no Chrome or Chromium found; install Chrome, set CHROME_PATH, or pass --chrome <path>');
    return report;
  }
  const job: Job = {
    drawings: diagrams.map((diagram) => ({ name: diagram.path, source: readFileSync(join(dir, diagram.path), 'utf8'), svgId: `bp-${basename(diagram.path, '.mmd').replace(/[^\w-]/g, '-')}` })),
    config: MERMAID_CONFIG,
    executablePath,
  };
  const run = spawnSync('npx', ['-y', `--package=${MERMAID_CLI}`, '-c', 'node "$BP_WORKER" "$(command -v mmdc)"'], {
    input: JSON.stringify(job),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...process.env, BP_WORKER: WORKER, PUPPETEER_SKIP_DOWNLOAD: 'true' },
  });
  const line = run.stdout?.split('\n').find((text) => text.startsWith(RESULT));
  if (run.status !== 0 || !line) {
    const why = `${run.error?.message ?? ''}\n${run.stderr ?? ''}`.trim().split('\n').filter(Boolean).slice(-4).join(' | ');
    report.fail('render', `Mermaid CLI failed: ${why || `exit ${run.status}`}`);
    return report;
  }
  const results = JSON.parse(line.slice(RESULT.length)) as Rendered[];
  for (const [index, result] of results.entries()) {
    writeFileSync(join(dir, result.name.replace(/\.mmd$/, '.svg')), finishSvg(result.svg, diagrams[index]?.title ?? result.name));
    if (!overlapCheck) continue;
    const found = collisions(result.scene);
    if (found.length) report.fail('geometry', `${result.name}: ${plural(found.length, 'collision')}: ${listed(found, 8)}`);
    else report.ok('geometry', `${result.name}: 0 label overlaps, 0 connector crossings (${plural(result.scene.nodes.length, 'node')}, ${plural(result.scene.edges.length, 'connector')})`);
  }
  if (!overlapCheck) report.note('geometry', 'skipped by --no-overlap-check');
  report.ok('render', `${plural(results.length, 'picture')} rendered with ${basename(executablePath)}`);
  return report;
}
