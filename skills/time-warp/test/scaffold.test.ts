// `init`, and the promise that every template passes its own checker once its slots are filled.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { mermaidLabels } from '../scripts/lib/blueprint.ts';
import { checkGate1 } from '../scripts/lib/gate1.ts';
import { unfilled } from '../scripts/lib/markdown.ts';
import { checkProof } from '../scripts/lib/proof.ts';
import { checkFix, checkReview } from '../scripts/lib/review.ts';
import { scaffold } from '../scripts/lib/scaffold.ts';
import { checkTrace } from '../scripts/lib/trace.ts';
import { assertFail, assertPass, cli, makeRepo, picture, template, tempDir } from './helpers.ts';
import type { Repo } from './helpers.ts';

let repo: Repo;
before(() => { repo = makeRepo(); });
after(() => repo.remove());

const SLOT = /\{\{\s*fill:\s*([^}]*)\}\}/g;
/** Replaces each slot with its own hint, or with the value a test gives for that hint. */
const fill = (text: string, values: Record<string, string> = {}): string => text.replace(SLOT, (whole: string, hint: string) => values[hint.trim()] ?? hint.trim());
const read = (dir: string, name: string): string => readFileSync(join(repo.root, dir, name), 'utf8');
const walk = (folder: string, prefix = ''): string[] => readdirSync(folder, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));

/** Fills a scaffolded folder the way a designer would: real probes and paths, and a rendered picture. */
function complete(dir: string): void {
  const edit = (name: string, change: (text: string) => string) => writeFileSync(join(repo.root, dir, name), change(read(dir, name)));
  edit('current-state.md', (text) => text
    .replace(/^K-.*$/m, 'K-list|repo|present|src/notes.ts|export function listNotes')
    .replace(/^N-.*$/m, 'N-save|repo|absent|src/notes.ts|export function saveNote'));
  edit('plan.json', (text) => {
    const paths = ['src/save.ts', 'src/show.ts'];
    return text.replace(/\{\{fill: every path this slice writes, tests included\}\}/g, () => paths.shift() ?? '');
  });
  for (const name of walk(join(repo.root, dir))) edit(name, (text) => fill(text));
  const labels = mermaidLabels(read(dir, 'views/01-overview.mmd'));
  writeFileSync(join(repo.root, dir, 'views/01-overview.svg'), picture(labels.slice(0, 5), labels.slice(5)));
}

describe('init', () => {
  test('writes the drawing folder with the base and step prefix filled in', () => {
    const report = scaffold(join(repo.root, 'docs/deal-notes'), {});
    assertPass(report);
    assert.deepEqual(walk(join(repo.root, 'docs/deal-notes')).sort(), [
      'README.md', 'current-state.md', 'decisions.md', 'flows.md', 'glossary.md', 'index.html', 'plan.json', 'questions.md', 'verification.md', 'views/01-overview.mmd',
    ]);
    assert.match(read('docs/deal-notes', 'README.md'), /^# Deal notes\n/);
    assert.match(read('docs/deal-notes', 'flows.md'), /^## DN-1 /m);
    const plan: unknown = JSON.parse(read('docs/deal-notes', 'plan.json'));
    assert.deepEqual(plan, {
      base: repo.base,
      slices: [
        { title: '{{fill: outcome of slice 1, in plain words}}', lane: 'lane-a', steps: ['DN-1'], files: ['{{fill: every path this slice writes, tests included}}'], depends_on: [] },
        { title: '{{fill: outcome of slice 2, in plain words}}', lane: 'lane-b', steps: ['DN-2'], files: ['{{fill: every path this slice writes, tests included}}'], depends_on: [] },
      ],
    });
    assert.match(read('docs/deal-notes', 'verification.md'), /`tw check-gate1 docs\/deal-notes --at <drawing commit>`/);
    for (const name of walk(join(repo.root, 'docs/deal-notes'))) assert.doesNotMatch(read('docs/deal-notes', name), /@@\w+@@/, name);
  });

  test('takes a title, a step prefix and a base', () => {
    scaffold(join(repo.root, 'docs/x1'), { title: 'Tour packets', prefix: 'tp', base: repo.base });
    assert.match(read('docs/x1', 'README.md'), /^# Tour packets\n/);
    assert.match(read('docs/x1', 'flows.md'), /^## TP-2 /m);
  });

  test('derives the step prefix from the folder name', () => {
    for (const [folder, prefix] of [['territory', 'TE'], ['marketing-paid-ads', 'MP'], ['client_portal', 'CP']]) {
      scaffold(join(repo.root, 'derived', folder), {});
      assert.match(read(join('derived', folder), 'flows.md'), new RegExp(`^## ${prefix}-1 `, 'm'), folder);
    }
  });

  test('refuses a prefix that is not two to five letters', () => {
    assert.throws(() => scaffold(join(repo.root, 'docs/x2'), { prefix: 'T1' }), /--prefix takes two to five letters/);
    assert.throws(() => scaffold(join(repo.root, 'docs/7'), {}), /--prefix takes two to five letters/);
  });

  test('refuses a base that is not in the checkout', () => {
    assert.throws(() => scaffold(join(repo.root, 'docs/bad-base'), { base: 'f'.repeat(40) }), /Base commit f+ is not in this checkout/);
  });

  test('never overwrites a file that is already there', () => {
    scaffold(join(repo.root, 'docs/twice'), {});
    writeFileSync(join(repo.root, 'docs/twice/glossary.md'), 'mine\n');
    assert.throws(() => scaffold(join(repo.root, 'docs/twice'), {}), /already holds .*glossary\.md.* Nothing was written/);
    assert.equal(read('docs/twice', 'glossary.md'), 'mine\n');
  });

  test('works outside a Git checkout, leaving the base as a slot', () => {
    const outside = tempDir();
    scaffold(join(outside, 'plan'), { prefix: 'PL' });
    assert.match(readFileSync(join(outside, 'plan/plan.json'), 'utf8'), /"base": "\{\{fill: 40-hex base commit\}\}"/);
    assert.equal(existsSync(join(outside, 'plan/index.html')), true);
  });
});

describe('a fresh scaffold', () => {
  test('fails Gate 1 on its open slots and missing picture, and on nothing else', () => {
    scaffold(join(repo.root, 'docs/fresh'), {});
    const report = checkGate1(join(repo.root, 'docs/fresh'));
    assertFail(report, 'files', /unfilled template slots in README\.md \(3\), current-state\.md/);
    assertFail(report, 'blueprint', /views\/01-overview\.svg is missing; render views\/01-overview\.mmd/);
    assert.deepEqual([...new Set(report.fails.map((item) => item.area))], ['files', 'blueprint'], report.render());
    assert.match(report.facts.receipt, /^GATE1 FAIL /);
  });

  test('passes Gate 1 once filled, locked and rendered', () => {
    const dir = 'docs/round-trip';
    scaffold(join(repo.root, dir), { prefix: 'RT' });
    complete(dir);

    const stale = checkGate1(join(repo.root, dir));
    assertFail(stale, 'probes', /missing, duplicated, extra or reordered: table has 2 [0-9a-f]{12}, lock says 0 000000000000/);

    const locked = cli('lock', join(repo.root, dir));
    assert.equal(locked.code, 0);
    assert.match(locked.out, /Probe lock: 2 [0-9a-f]{12}/);
    const report = checkGate1(join(repo.root, dir));
    assertPass(report);
    assert.match(report.facts.receipt, /^GATE1 PASS drawing=working tree base=[0-9a-f]{12} probes=2 controls=3\/3 slices=2 lanes=2 open_questions=1 /);
  });
});

describe('each brief template passes its own checker once filled', () => {
  test('slice-spec.md passes check-proof', () => {
    const drawing = repo.drawing();
    const approved = repo.commit('approved');
    const receipt = `${checkGate1(drawing.path, { at: approved }).facts.receipt} board=4728`;
    const file = join(repo.root, 'slice.md');
    writeFileSync(file, fill(template('slice-spec.md'), {
      'the exact title in plan.json': 'Save a note',
      'drawing folder, relative to the checkout': drawing.dir,
      '40-hex commit the owner approved': approved,
      'yes, with the reference': 'yes, same message',
      'Progress Board directory, or omit if headless': '/tmp/example-board',
      'the GATE1 PASS line from check-gate1 --at the approved commit --board <board-dir>': receipt,
    }));
    assert.deepEqual(unfilled(readFileSync(file, 'utf8')), []);
    const report = checkProof(file, { repo: repo.root });
    assertPass(report);
    assert.equal(report.facts.receipt, `GATE1 PROOF OK ${approved.slice(0, 12)}`);
  });

  test('slice-spec.md blocks the builder while unfilled', () => {
    const file = join(repo.root, 'slice-unfilled.md');
    writeFileSync(file, template('slice-spec.md'));
    const report = checkProof(file, { repo: repo.root });
    assertFail(report, 'brief', /10 unfilled template slots in the brief/);
    assert.equal(report.facts.receipt, 'BLOCKED: Gate 1 unverified');
  });

  test('slice-spec.md carries the three rules for writing acceptance lines', () => {
    const rules = template('slice-spec.md').match(/## Acceptance\n\n(.*)\n/)?.[1] ?? '';
    assert.match(rules, /State the exact values that tell a right result from a wrong one/);
    assert.match(rules, /Never dictate a code edit/);
    assert.match(rules, /Cite a file for every fact that comes from outside this checkout, or ask/);
  });

  test('expected-trace.md passes check-trace, and its run log passes as the unaided rerun', () => {
    const drawing = repo.drawing();
    const file = join(repo.root, 'trace.md');
    writeFileSync(file, fill(template('expected-trace.md'), {
      '40-hex approved commit': repo.commit('drawing for scenario'),
      'step IDs, with flows.md:line': 'DN-1, flows.md:3',
      'the next row ID, or end': 'end',
      'the checker writes "agree" or "corrected: <what changed and the step that decides it>"': 'agree',
    }));
    const log = join(repo.root, 'scenario.md');
    assertPass(checkTrace(file, { drawing: drawing.path, startLog: log }));
    assertFail(checkTrace(file, { drawing: drawing.path, run: log, unaided: true }), 'run', /S01/);
    writeFileSync(log, readFileSync(log, 'utf8').replace(/^\| S01 .*$/m, '| S01 | one note on screen 1 | none | pass | none |'));
    assertPass(checkTrace(file, { drawing: drawing.path, run: log, unaided: true }));
  });

  test('expected-trace.md fails while unfilled', () => {
    const file = join(repo.root, 'trace-unfilled.md');
    writeFileSync(file, template('expected-trace.md'));
    assertFail(checkTrace(file), 'trace', /drawing_sha/);
    assertFail(checkTrace(file), 'rows', /S01: missing drawing, inputs, result, saved fields, effects, next and 1 more/);
  });

  /** The example report inside review-brief.md, with real commits and a verdict. */
  const reportShape = (): string => (template('review-brief.md').match(/```text\n([\s\S]*?)```/)?.[1] ?? '').replace(/<commit>/g, repo.base).replace('clean or changes', 'changes');

  test('the report shape in review-brief.md passes check-review', () => {
    const file = join(repo.root, 'review.md');
    writeFileSync(file, reportShape());
    const report = checkReview(file);
    assertPass(report);
    assert.deepEqual(report.facts, { fix: 1, note: 2 });
  });

  test('fix-brief.md passes check-fix against that review', () => {
    const [fix = '', ...notes] = reportShape().split('\n').filter((line) => /^- F\d+/.test(line));
    const review = join(repo.root, 'review-for-fix.md');
    writeFileSync(review, reportShape());
    const file = join(repo.root, 'fix.md');
    writeFileSync(file, fill(template('fix-brief.md'), {
      '40-hex integration head the fixes start from': repo.base,
      'F01 · code · path / likelihood / cost -> fix · drawn: step': fix.slice(2),
      'F02 · trace · path / likelihood / cost -> note': notes.join('\n').slice(2),
    }));
    assertPass(checkFix(file, { review }));
  });

  test('fix-brief.md fails while unfilled', () => {
    const file = join(repo.root, 'fix-unfilled.md');
    writeFileSync(file, template('fix-brief.md'));
    assertFail(checkFix(file), 'fixes', /no finding is marked fix/);
  });
});
