// Shared fixtures: one known-good blueprint folder and source root in a throwaway directory. Each test breaks
// one thing in a fresh copy and asserts the check names it. Nothing here opens a browser or the network.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../scripts/bp.ts';
import { walk } from '../scripts/lib/privacy.ts';
import type { Report } from '../scripts/lib/report.ts';
import { finishSvg } from '../scripts/lib/svg.ts';

export const SKILL = fileURLToPath(new URL('..', import.meta.url));

export function cli(...argv: string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const code = runCli(argv, { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (err += text) } });
  return { code, out, err };
}

export type Files = Record<string, string>;

export function write(root: string, files: Files): void {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
}

export const NODES = ['A partner asks a question', 'The answer is drafted', 'Is the answer clear?', 'The partner reads it', 'The draft is rewritten'];
export const EDGES = ['Drafts', 'Checks', 'Yes', 'No'];

export function mermaid(nodes: string[] = NODES, edges: string[] = EDGES): string {
  return [
    '%%{init: {"layout": "elk", "flowchart": {"htmlLabels": false}}}%%',
    'flowchart TD',
    `\tn1(["${nodes[0]}"])`,
    `\tn2["${nodes[1]}"]`,
    `\tn3{{"${nodes[2]}"}}`,
    `\tn4(["${nodes[3]}"])`,
    `\tn5(["${nodes[4]}"])`,
    `\tn1 -->|${edges[0]}| n2`,
    `\tn2 -->|${edges[1]}| n3`,
    `\tn3 -->|${edges[2]}| n4`,
    `\tn3 -.->|${edges[3]}| n5`,
    '\tclass n1,n4,n5 terminal',
    '\tclassDef terminal fill:#f0f0f0,stroke:#666666,color:#172939',
    '',
  ].join('\n');
}

export interface PictureOptions {
  /** A new centre for the node or edge label with this text. */
  move?: Record<string, [number, number]>;
  viewBox?: string;
}

/** A picture in the markup Mermaid's flowchart renderer writes, before `bp render` finishes it. */
export function rawPicture(nodes: string[] = NODES, edges: string[] = EDGES, { move = {}, viewBox }: PictureOptions = {}): string {
  const shapes = nodes.map((text, index) => {
    const [x, y] = move[text] ?? [200, 60 + index * 90];
    return `<g class="node default" id="bp-01-overview-flowchart-n${index + 1}-0" transform="translate(${x}, ${y})"><rect x="-150" y="-20" width="300" height="40"/><g class="label"><text>${text}</text></g></g>`;
  });
  const labels = edges.map((text, index) => {
    const [x, y] = move[text] ?? [200, 105 + index * 90];
    return `<g class="edgeLabel" transform="translate(${x}, ${y})"><g class="label" transform="translate(-20, -10)"><rect width="40" height="20"/><text>${text}</text></g></g>`;
  });
  const box = viewBox ?? `0 0 400 ${60 + nodes.length * 90}`;
  return `<svg id="bp-01-overview" width="100%" xmlns="http://www.w3.org/2000/svg" viewBox="${box}" role="graphics-document document" style="max-width: 400px;"><style>#bp-01-overview .x{stroke:#333!important;}</style>`
    + `<g class="edgeLabels">${labels.join('')}</g><g class="nodes">${shapes.join('')}</g></svg>`;
}

export const picture = (nodes?: string[], edges?: string[], options?: PictureOptions): string => finishSvg(rawPicture(nodes, edges, options), 'How a question is answered');

export function spec(): Record<string, unknown> {
  return {
    title: 'How Answers Work',
    subtitle: 'A partner asks a question and gets a clear answer back.',
    footer: 'Made-up example for the self-tests.',
    views: [{
      id: 'overview',
      navLabel: 'Overview',
      title: 'Overview: Asking a Question',
      lead: 'One question, one clear answer.',
      diagram: 'views/01-overview.mmd',
      alt: 'A partner asks a question, the answer is drafted and checked, and the partner reads it.',
      cards: { what: 'The answer is drafted and checked.', why: 'Partners get clear answers.', edgeCases: 'An unclear draft is rewritten before anyone reads it.' },
      files: [{ path: 'scripts/answer.ts', summary: 'Drafts the answer' }],
    }],
    safeguards: [{ title: 'Checked before reading', detail: 'Nothing unclear reaches the partner.' }],
    modules: [{ group: 'Answers', items: [{ path: 'scripts/answer.ts', role: 'Drafts answers', consists: 'One `draft` function.' }] }],
    links: [{ label: 'Guide', href: '../README.md' }],
  };
}

export interface Fixture {
  /** The blueprint folder. */
  dir: string;
  /** The source root the modules point into. */
  root: string;
  remove(): void;
}

/** A blueprint folder that passes `bp check --root` with no notes, built through the real `bp build`. `files` edits the finished folder. */
export function fixture(change: { spec?(value: Record<string, unknown>): void; files?(files: Files): void; source?: Files } = {}): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'bp-test-'));
  const dir = join(base, 'blueprint');
  const root = join(base, 'source');
  write(root, { 'scripts/answer.ts': 'export function draft(): string {\n  return "";\n}\n', ...change.source });
  const value = spec();
  change.spec?.(value);
  const files: Files = {
    'blueprint.json': `${JSON.stringify(value, null, 2)}\n`,
    'views/01-overview.mmd': mermaid(),
    'views/01-overview.svg': picture(),
  };
  write(dir, files);
  const built = cli('build', dir, '--root', root);
  if (built.code !== 0 && !change.spec) throw new Error(built.out);
  if (change.files) {
    const edited: Files = Object.fromEntries(walk(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
    change.files(edited);
    rmSync(dir, { recursive: true, force: true });
    write(dir, edited);
  }
  return { dir, root, remove: () => rmSync(base, { recursive: true, force: true }) };
}

export function assertFail(report: Report, area: string, pattern: RegExp): void {
  const hit = report.fails.some((item) => item.area === area && pattern.test(item.message));
  assert.ok(hit, `expected FAIL ${area} ${pattern}\n${report.render()}`);
}

export function assertOnlyFail(report: Report, area: string, pattern: RegExp): void {
  assertFail(report, area, pattern);
  assert.equal(report.fails.length, 1, report.render());
}

export function assertNote(report: Report, area: string, pattern: RegExp): void {
  assert.ok(report.notes.some((item) => item.area === area && pattern.test(item.message)), `expected note ${area} ${pattern}\n${report.render()}`);
}

export function assertClean(report: Report): void {
  assert.deepEqual({ fails: report.fails, notes: report.notes }, { fails: [], notes: [] }, report.render());
}
