// `bp check` on a known-good folder, and one negative control per failure the skill promises to catch.

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { checkBlueprint } from '../scripts/lib/check.ts';
import { assertClean, assertFail, assertNote, assertOnlyFail, cli, EDGES, fixture, mermaid, NODES, picture } from './helpers.ts';
import type { Files, Fixture } from './helpers.ts';

const made: Fixture[] = [];
after(() => { for (const item of made) item.remove(); });
const folder = (change?: Parameters<typeof fixture>[0]): Fixture => {
  const item = fixture(change);
  made.push(item);
  return item;
};
const check = (change?: Parameters<typeof fixture>[0], strict = false) => {
  const { dir, root } = folder(change);
  return checkBlueprint(dir, { root, strict });
};
const page = (edit: (html: string) => string) => check({ files: (files: Files) => { files['index.html'] = edit(files['index.html'] ?? ''); } });
const relabel = (from: string, to: string) => (files: Files) => {
  const nodes = NODES.map((label) => (label === from ? to : label));
  files['views/01-overview.mmd'] = mermaid(nodes);
  files['views/01-overview.svg'] = picture(nodes);
};

describe('a good blueprint', () => {
  test('passes with no fail and no note, even under --strict', () => {
    assertClean(check(undefined, true));
  });

  test('passes through the CLI with exit 0 and JSON', () => {
    const { dir, root } = folder();
    const result = cli('check', dir, '--root', root, '--json');
    assert.equal(result.code, 0, result.out);
    const json = JSON.parse(result.out) as { command: string; passed: boolean; fails: number; notes: number };
    assert.deepEqual([json.command, json.passed, json.fails, json.notes], ['check', true, 0, 0]);
  });
});

describe('negative controls', () => {
  test('an unfilled slot fails', () => {
    assertOnlyFail(check({ files: (files) => { files['blueprint.json'] = (files['blueprint.json'] ?? '').replace('One question, one clear answer.', '{{fill: lead}}'); } }), 'slots', /blueprint\.json \(1\)/);
  });

  test('a missing picture fails', () => {
    const report = check({ files: (files) => { delete files['views/01-overview.svg']; } });
    assertFail(report, 'diagrams', /views\/01-overview\.svg is missing; run `bp render`/);
    assertFail(report, 'page', /points at missing views\/01-overview\.svg/);
  });

  test('an external CDN URL fails', () => {
    assertOnlyFail(page((html) => html.replace('</head>', '<script src="https://cdn.example.test/mermaid.js"></script></head>')), 'page', /external URL.*cdn\.example\.test.*must work offline/);
    assertFail(page((html) => html.replace('</head>', '<link rel="stylesheet" href="//fonts.example.test/a.css"></head>')), 'page', /external URL/);
  });

  test('a page with no theme handshake fails', () => {
    assertOnlyFail(page((html) => html.replace('"foreman-ready"', '"ready"')), 'page', /no theme handshake/);
    assertOnlyFail(page((html) => html.replace('if (event.origin !== window.location.origin) return;', '')), 'page', /must compare event\.origin/);
  });

  test('jargon on a Mermaid label fails', () => {
    assertOnlyFail(check({ files: relabel('The answer is drafted', 'answer.ts drafts it') }), 'diagrams', /engineering term.*file name "answer\.ts"/);
    assertFail(check({ files: relabel('The answer is drafted', 'Runs with --fast') }), 'diagrams', /CLI flag "--fast"/);
    assertFail(check({ files: relabel('The answer is drafted', 'Saves draft_text') }), 'diagrams', /code identifier "draft_text"/);
  });

  test('jargon in page prose fails, but the same name inside <code> passes', () => {
    assertOnlyFail(page((html) => html.replace('The answer is drafted and checked.', 'The scripts/answer.ts module runs.')), 'page', /reader-facing text.*file path "scripts\/answer\.ts"/);
    assertClean(page((html) => html.replace('The answer is drafted and checked.', '<code>scripts/answer.ts</code> runs.')));
  });

  test('overlapping boxes in a picture fail', () => {
    const report = check({ files: (files) => { files['views/01-overview.svg'] = picture(NODES, EDGES, { move: { 'The answer is drafted': [210, 70] } }); } });
    assertOnlyFail(report, 'diagrams', /1 overlap: "A partner asks a question" overlaps "The answer is drafted"/);
  });

  test('a box cut off by the canvas edge fails', () => {
    assertFail(check({ files: (files) => { files['views/01-overview.svg'] = picture(NODES, EDGES, { viewBox: '0 0 300 510' }); } }), 'diagrams', /cut off by the canvas edge/);
  });

  test('a picture older than its source fails as stale', () => {
    const report = check({ files: (files) => { files['views/01-overview.mmd'] = mermaid(NODES.map((label) => label.replace('drafted', 'written'))); } });
    assertOnlyFail(report, 'diagrams', /stale: "The answer is written" not in it/);
  });

  test('an unfinished picture fails on role, !important, title and size', () => {
    const raw = picture().replace('role="img"', 'role="graphics-document document"').replace(/ width="\d+" height="\d+"/, '').replace(/<title>[^<]*<\/title>/, '').replace('#333;', '#333!important;');
    const report = check({ files: (files) => { files['views/01-overview.svg'] = raw; } });
    for (const pattern of [/graphics-document document/, /!important/, /no <title>/, /no explicit numeric width and height/]) assertFail(report, 'diagrams', pattern);
  });

  test('a missing .ts file in modules fails only when --root is given', () => {
    const missing = (value: Record<string, unknown>) => { (value.modules as { items: { path: string; role: string; consists: string }[] }[])[0]?.items.push({ path: 'scripts/gone.ts', role: 'Gone', consists: 'Nothing.' }); };
    const { dir, root } = folder({ spec: missing, source: { 'scripts/gone.ts': 'export {};\n' } });
    rmSync(join(root, 'scripts/gone.ts'));
    assertOnlyFail(checkBlueprint(dir, { root }), 'files', /1 listed file missing under the root: scripts\/gone\.ts/);
    assertClean(checkBlueprint(dir));
  });

  test('a leaked home path fails without printing it', () => {
    const home = ['', 'Users', 'someone', 'notes'].join('/');
    const report = check({ files: (files) => { files['views/01-overview.mmd'] = `${files['views/01-overview.mmd']}%% ${home}\n`; } });
    assertOnlyFail(report, 'privacy', /views\/01-overview\.mmd: 1 home-directory path/);
    assert.doesNotMatch(report.render(), /someone/);
  });

  test('a missing summary card fails', () => {
    assertOnlyFail(page((html) => html.replace('>Why it matters<', '>Background<')), 'page', /"Why it matters" appears 0 time\(s\) for 1 view/);
  });

  test('an invalid spec fails and names the field', () => {
    assertFail(check({ spec: (value) => { value.title = ''; } }), 'spec', /blueprint\.title must be non-empty text/);
  });

  test('a page built before a view was added fails as stale', () => {
    assertFail(page((html) => html.replace('id="overview"', 'id="old"')), 'page', /stale: no "overview" view/);
  });

  test('a strip file missing from the modules tab is a note, and --strict makes it a failure', () => {
    const stray = (value: Record<string, unknown>) => { (value.views as { files: { path: string; summary: string }[] }[])[0]?.files.push({ path: 'scripts/extra.ts', summary: 'Extra' }); };
    const { dir, root } = folder({ spec: stray, source: { 'scripts/extra.ts': 'export {};\n' } });
    const pattern = /scripts\/extra\.ts is on a stage strip but not in the Major TypeScript Files tab/;
    assertNote(checkBlueprint(dir, { root }), 'files', pattern);
    assertOnlyFail(checkBlueprint(dir, { root, strict: true }), 'files', pattern);
  });
});

describe('the CLI', () => {
  test('exits 1 on a failure and 2 on a usage error', () => {
    const { dir } = folder({ files: (files) => { delete files['index.html']; } });
    assert.equal(cli('check', dir).code, 1);
    assert.equal(cli('check').code, 2);
    assert.match(cli('nope', dir).err, /Unknown command nope/);
    assert.equal(cli('check', dir, '--bogus').code, 2);
  });
});
