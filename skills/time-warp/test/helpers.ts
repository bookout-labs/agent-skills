// Shared fixtures: a throwaway Git repository and one known-good drawing. Each test breaks one thing in a
// copy of that drawing and asserts the check names it. Nothing here touches the network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGate1 } from '../scripts/lib/gate1.ts';
import type { Gate1Facts, Gate1Options } from '../scripts/lib/gate1.ts';
import type { Plan } from '../scripts/lib/plan.ts';
import { lockOf } from '../scripts/lib/probes.ts';
import type { Report } from '../scripts/lib/report.ts';
import { runCli } from '../scripts/tw.ts';

export const SKILL = fileURLToPath(new URL('..', import.meta.url));
export const template = (name: string): string => readFileSync(join(SKILL, 'templates', name), 'utf8');

const IDENTITY = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

export function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** File text by path. */
export type Files = Record<string, string>;

export function write(root: string, files: Files): void {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
}

const SOURCE: Files = {
  'src/notes.ts': 'export function listNotes() {\n  return [];\n}\n',
  'src/router.ts': "route('notes/list', listNotes);\n",
  'src/legacy/keep.ts': 'export const keep = true;\n',
};

/** The parts of the good drawing a test may change before the files are made. */
export interface Spec {
  probes: string[];
  plan: Plan;
}

/** `spec` edits the plan and probes before the files are made. `files` edits, adds or deletes finished files. */
export interface Change {
  spec?(spec: Spec): void;
  files?(files: Files, spec: Spec): void;
}

export interface DrawingFixture {
  /** The folder, relative to the repository. */
  dir: string;
  path: string;
  spec: Spec;
  files: Files;
}

export interface Repo {
  root: string;
  /** The first commit, which every drawing pins. */
  base: string;
  /** Commits everything in the working tree and returns the new commit. */
  commit(message: string): string;
  git(...args: string[]): string;
  write(files: Files): void;
  /** Writes a drawing into its own folder of the repository. */
  drawing(change?: Change): DrawingFixture;
  remove(): void;
}

/** A repository with one base commit. */
export function makeRepo(): Repo {
  const root = tempDir();
  git(root, 'init', '-q', '-b', 'main');
  write(root, SOURCE);
  const commit = (message: string): string => {
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', message);
    return git(root, 'rev-parse', 'HEAD');
  };
  const base = commit('base');
  let count = 0;
  return {
    root,
    base,
    commit,
    git: (...args) => git(root, ...args),
    write: (files) => write(root, files),
    remove: () => rmSync(root, { recursive: true, force: true }),
    drawing: (change = {}) => {
      count += 1;
      const dir = `docs/d${count}`;
      const spec = goodSpec(base);
      change.spec?.(spec);
      const files = goodFiles(spec);
      change.files?.(files, spec);
      write(join(root, dir), files);
      return { dir, path: join(root, dir), spec, files };
    },
  };
}

export const NODES = ['Partner writes a note', 'The note is saved', 'Is the note blank?', 'The note shows on the deal', 'The partner is asked to write something'];
export const EDGES = ['Saves', 'Checks', 'No', 'Yes'];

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
    `\tn3 -->|${edges[3]}| n5`,
    '\tclass n1,n4,n5 terminal',
    '\tclassDef terminal fill:#f0f0f0,stroke:#666666,color:#172939',
    '',
  ].join('\n');
}

export interface PictureOptions {
  /** A new centre for the node or edge label with this text. */
  move?: Record<string, [number, number]>;
  title?: string;
  viewBox?: string;
}

/** A picture in the markup Mermaid's flowchart renderer writes: one group per node and per edge label. */
export function picture(nodes: string[] = NODES, edges: string[] = EDGES, { move = {}, title = 'How a note is saved', viewBox }: PictureOptions = {}): string {
  const shapes = nodes.map((text, index) => {
    const [x, y] = move[text] ?? [200, 60 + index * 90];
    return `<g class="node default" id="n${index}" transform="translate(${x}, ${y})"><rect x="-150" y="-20" width="300" height="40"/><g class="label"><text>${text}</text></g></g>`;
  });
  const labels = edges.map((text, index) => {
    const [x, y] = move[text] ?? [200, 105 + index * 90];
    return `<g class="edgeLabel" transform="translate(${x}, ${y})"><g class="label" transform="translate(-20, -10)"><rect width="40" height="20"/><text>${text}</text></g></g>`;
  });
  const box = viewBox ?? `0 0 400 ${60 + nodes.length * 90}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" role="img">${title ? `<title>${title}</title>` : ''}`
    + `<g class="edgeLabels">${labels.join('')}</g><g class="nodes">${shapes.join('')}</g></svg>\n`;
}

/** `pins` are `<repo label> <commit>` lines for rows that do not use the plan's base. */
export function currentState(probes: string[], { lock = true, pins = [] }: { lock?: boolean; pins?: string[] } = {}): string {
  const { count, digest } = lockOf(probes.map((row) => row.split('|')[0] ?? ''));
  return [
    '# Current state at the pin',
    '',
    'The base already lists notes. This plan adds saving one.',
    '',
    '## Keep or drop',
    '',
    '| Unit | Behavior and evidence at the pin | Disposition |',
    '| --- | --- | --- |',
    '| Note list | Returns the saved notes | keep |',
    '',
    '## Source inventory',
    '',
    ...pins.map((pin) => `Pin: ${pin}`),
    ...(lock ? [`Probe lock: ${count} ${digest}`] : []),
    '',
    '```text',
    ...probes,
    '```',
    '',
  ].join('\n');
}

const fill = (text: string): string => text.replace(/\{\{\s*fill\b[^}]*\}\}/g, 'a plain made-up sentence');

export function goodSpec(base: string): Spec {
  return {
    probes: [
      'K-list|repo|present|src/notes.ts|export function listNotes',
      'K-route|repo|present|src/router.ts|notes/list',
      'N-save|repo|absent|src/notes.ts|export function saveNote',
      'N-route|repo|absent|src/router.ts|notes/save',
    ],
    plan: {
      base,
      slices: [
        { title: 'Save a note', lane: 'lane-a', steps: ['DN-1'], files: ['src/save.ts', 'src/save.test.ts'], depends_on: [] },
        { title: 'Show the note on the deal', lane: 'lane-b', steps: ['DN-2'], files: ['src/show.ts'], depends_on: [] },
      ],
    },
  };
}

export function goodFiles(spec: Spec): Files {
  return {
    'README.md': '# Deal notes\n\nPartners save a note on a deal and see it on the deal page.\n\n- Issue: example issue 1\n- Boundaries: the notes module only\n',
    'flows.md': [
      '# Flows',
      '',
      '## DN-1 Partner saves a note',
      '',
      '- Inputs: note text, 1 to 2,000 characters, from any signed-in partner',
      '- Result: saved, then DN-2. A blank note is refused as `empty_note`.',
      '- Saved fields: text, a string. saved_at, a timestamp.',
      '- Effects: the deal shows one more note',
      '',
      '## DN-2 Note appears on the deal',
      '',
      '- Inputs: the deal',
      '- Result: its notes, newest first',
      '- Saved fields: None',
      '- Effects: the partner sees the note',
      '',
    ].join('\n'),
    'current-state.md': currentState(spec.probes),
    'questions.md': '# Questions\n\nNone open.\n',
    'decisions.md': '# Decisions\n\n| ID | Ruling, in the owner\'s words | Date | Drawn step |\n| --- | --- | --- | --- |\n| D-1 | Notes are never deleted | 2026-01-01 | DN-1 |\n',
    'glossary.md': '# Glossary\n\n| Term | Meaning |\n| --- | --- |\n| Note | A line of text a partner saves on a deal. |\n',
    'verification.md': '# Verification\n\n## Synthetic scenario\n\nA made-up partner saves one note on a made-up deal.\n\n| Checkpoint | Step | Expected |\n| --- | --- | --- |\n| Saved | DN-1 | one note |\n',
    'plan.json': `${JSON.stringify(spec.plan, null, 2)}\n`,
    'index.html': fill(template('drawing/index.html').replace(/@@title@@/g, 'Deal notes')),
    'views/01-overview.mmd': mermaid(),
    'views/01-overview.svg': picture(),
  };
}

export const gate1 = (drawing: DrawingFixture, options: Gate1Options = {}): Report<Gate1Facts> => checkGate1(drawing.path, options);

const show = (report: Report): string => `\n${report.render()}`;

export function assertPass(report: Report): void {
  assert.equal(report.fails.length, 0, show(report));
}

/** The report fails, and one failure in `area` matches. */
export function assertFail(report: Report, area: string, pattern: RegExp): void {
  const hit = report.fails.some((item) => item.area === area && pattern.test(item.message));
  assert.ok(hit, `expected a ${area} failure matching ${pattern}${show(report)}`);
}

/** The only failures are in `area`, so the broken thing is reported once and nothing else is blamed. */
export function assertOnlyFail(report: Report, area: string, pattern: RegExp): void {
  assertFail(report, area, pattern);
  const others = report.fails.filter((item) => item.area !== area);
  assert.deepEqual(others, [], `unexpected failures outside ${area}${show(report)}`);
}

export function assertNote(report: Report, area: string, pattern: RegExp): void {
  const hit = report.notes.some((item) => item.area === area && pattern.test(item.message));
  assert.ok(hit, `expected a ${area} note matching ${pattern}${show(report)}`);
}

export function assertNoNote(report: Report, area: string, pattern: RegExp): void {
  const hit = report.notes.some((item) => item.area === area && pattern.test(item.message));
  assert.ok(!hit, `unexpected ${area} note matching ${pattern}${show(report)}`);
}

/** Runs the CLI in this process and returns what it printed. */
export function cli(...argv: string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const code = runCli(argv, { stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { err += text; } } });
  return { code, out, err };
}

export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'time-warp-')));
}
