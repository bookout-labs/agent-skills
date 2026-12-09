// `bp init` and `bp build`: the scaffold, the standalone page and the T3 chat fragment.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { checkBlueprint } from '../scripts/lib/check.ts';
import { countLines } from '../scripts/lib/page.ts';
import { readSpec } from '../scripts/lib/spec.ts';
import { assertFail, cli, fixture } from './helpers.ts';
import type { Fixture } from './helpers.ts';

const made: Fixture[] = [];
const scratch = mkdtempSync(join(tmpdir(), 'bp-build-'));
after(() => {
  for (const item of made) item.remove();
  rmSync(scratch, { recursive: true, force: true });
});
const folder = (change?: Parameters<typeof fixture>[0]): Fixture => {
  const item = fixture(change);
  made.push(item);
  return item;
};

describe('bp init', () => {
  test('scaffolds the spec and a starter diagram with slots, and the title when given', () => {
    const dir = join(scratch, 'fresh');
    const result = cli('init', dir, '--title', 'How Orders Ship');
    assert.equal(result.code, 0, result.out);
    const spec = readFileSync(join(dir, 'blueprint.json'), 'utf8');
    assert.match(spec, /"title": "How Orders Ship"/);
    assert.match(spec, /\{\{fill:/);
    const diagram = readFileSync(join(dir, 'views/01-overview.mmd'), 'utf8');
    assert.match(diagram, /"layout": "elk"/);
    for (const shape of ['stage', 'step', 'worker', 'gate', 'terminal']) assert.match(diagram, new RegExp(`classDef ${shape} `));
  });

  test('the scaffold fails check on its unfilled slots until they are filled', () => {
    const dir = join(scratch, 'unfilled');
    cli('init', dir);
    const report = checkBlueprint(dir);
    assertFail(report, 'slots', /blueprint\.json \(\d+\).*views\/01-overview\.mmd \(\d+\)/);
    assert.ok(readSpec(dir).spec, 'the scaffolded spec is valid apart from its slots');
  });

  test('refuses to overwrite an existing blueprint', () => {
    const dir = join(scratch, 'twice');
    cli('init', dir);
    const again = cli('init', dir);
    assert.equal(again.code, 2);
    assert.match(again.err, /already exists/);
  });
});

describe('bp build', () => {
  test('writes an offline page with the views, cards, strip, safeguards and the counted file tab', () => {
    const { dir } = folder();
    const html = readFileSync(join(dir, 'index.html'), 'utf8');
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<title>How Answers Work<\/title>/);
    assert.match(html, /<img class="pic" data-w="400" data-h="510" src="views\/01-overview\.svg"/);
    assert.match(html, /window\.parent\.postMessage\(\{ type: "foreman-ready" \}, window\.location\.origin\)/);
    assert.match(html, /:root\[data-theme="dark"\][^}]*--bp-diagram: #1a1a1a;[^}]*invert\(0\.9\) hue-rotate\(180deg\)/);
    for (const card of ['What happens', 'Why it matters', 'How edge cases are protected']) assert.ok(html.includes(`<h3>${card}</h3>`), card);
    assert.match(html, /Major TypeScript files powering this stage.*<code>scripts\/answer\.ts<\/code><span>Drafts the answer<\/span>/s);
    assert.match(html, /<section class="view" id="modules">[\s\S]*<code>scripts\/answer\.ts<\/code><span class="mod-lines">3 lines<\/span>/);
    assert.match(html, /One <code>draft<\/code> function\./);
    assert.match(html, /id="safeguards"/);
    assert.match(html, /data-zoom="fit"/);
    assert.match(html, /<a href="\.\.\/README\.md">Guide<\/a>/);
    assert.doesNotMatch(html, /https?:\/\//);
  });

  test('takes explicit line counts when no root is given', () => {
    const { dir } = folder({ spec: (value) => { value.modules = [{ group: 'Answers', items: [{ path: 'scripts/answer.ts', role: 'Drafts answers', consists: 'One function.', lines: 42 }] }]; } });
    assert.equal(cli('build', dir).code, 0);
    assert.match(readFileSync(join(dir, 'index.html'), 'utf8'), /42 lines/);
  });

  test('--inline writes a T3 fragment: no page shell or background, T3 variables, pictures inlined', () => {
    const { dir, root } = folder();
    const out = join(scratch, 'inline.html');
    const result = cli('build', dir, '--root', root, '--inline', out);
    assert.equal(result.code, 0, result.out);
    const html = readFileSync(out, 'utf8');
    assert.doesNotMatch(html, /<!doctype|<html\b|<body\b|<head\b/i);
    assert.doesNotMatch(html, /html, body|var\(--bp-page\)/);
    for (const name of ['--foreground', '--card', '--border', '--primary', '--secondary', '--muted-foreground']) assert.ok(html.includes(`var(${name}`), name);
    assert.match(html, /<div class="pic" data-w="400" data-h="510" role="img"[^>]*><svg role="img"/);
    assert.doesNotMatch(html, /src="views\//);
    assert.doesNotMatch(html, /foreman-ready/);
    assert.match(html, /id="modules"/);
    assert.match(html, /data-zoom="fit"/);
  });

  test('stops without writing when a picture is missing or a listed file is absent', () => {
    const { dir, root } = folder({ files: (files) => { delete files['views/01-overview.svg']; delete files['index.html']; } });
    const result = cli('build', dir, '--root', root);
    assert.equal(result.code, 1);
    assert.match(result.out, /views\/01-overview\.svg is missing; run `bp render` first/);
    assert.equal(existsSync(join(dir, 'index.html')), false);
    const gone = folder();
    rmSync(join(gone.root, 'scripts/answer.ts'));
    assert.match(cli('build', gone.dir, '--root', gone.root).out, /FAIL {2}files {2}1 listed file missing/);
  });

  test('counts lines the way an editor shows them', () => {
    assert.deepEqual([countLines(''), countLines('a'), countLines('a\n'), countLines('a\nb\n'), countLines('a\n\n')], [0, 1, 1, 2, 2]);
  });
});
