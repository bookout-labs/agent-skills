import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { stepIds } from '../scripts/lib/gate1.ts';
import { lockProblem, parseProbes } from '../scripts/lib/probes.ts';
import { assertFail, assertNoNote, assertNote, assertOnlyFail, assertPass, currentState, gate1, makeRepo, write } from './helpers.ts';
import type { DrawingFixture, Repo, Spec } from './helpers.ts';

let repo: Repo;
before(() => { repo = makeRepo(); });
after(() => repo.remove());

describe('a complete drawing', () => {
  test('passes from the working tree and prints one receipt line', () => {
    const report = gate1(repo.drawing());
    assertPass(report);
    assert.match(report.facts.receipt, new RegExp(`^GATE1 PASS drawing=working tree base=${repo.base.slice(0, 12)} probes=4 controls=3/3 slices=2 lanes=2 open_questions=0 tree=[0-9a-f]{12}$`));
    assertNote(report, 'commit', /not yet committed/);
  });

  test('passes from a commit, and the receipt names that commit', () => {
    const drawing = repo.drawing();
    const sha = repo.commit('drawing');
    const report = gate1(drawing, { at: sha });
    assertPass(report);
    assert.match(report.facts.receipt, new RegExp(`^GATE1 PASS drawing=${sha.slice(0, 12)} `));
    assertNoNote(report, 'commit', /not yet committed/);
    assertNote(report, 'commit', /no remote branch holds the drawing commit/);
  });

  test('--at reads the commit, not later edits in the working tree', () => {
    const drawing = repo.drawing();
    const sha = repo.commit('drawing');
    repo.write({ [`${drawing.dir}/glossary.md`]: '' });
    assertPass(gate1(drawing, { at: sha }));
    assertFail(gate1(drawing), 'files', /glossary\.md holds no content/);
    repo.commit('emptied glossary');
  });

  test('the tree digest changes when any file in the folder changes', () => {
    const drawing = repo.drawing();
    const first = gate1(drawing).facts.tree;
    repo.write({ [`${drawing.dir}/glossary.md`]: `${drawing.files['glossary.md']}| Deal | A lease or purchase in progress. |\n` });
    assert.notEqual(gate1(drawing).facts.tree, first);
  });

  test('counts open owner questions', () => {
    const report = gate1(repo.drawing({
      files: (files) => {
        files['questions.md'] = '# Questions\n\n| ID | Question | Status |\n| --- | --- | --- |\n| Q1 | Keep deleted notes? | open |\n| Q2 | Limit length? | settled |\n';
      },
    }));
    assertPass(report);
    assert.equal(report.facts.open_questions, 1);
  });
});

describe('drawing pages', () => {
  test('a missing page fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { delete files['decisions.md']; } }));
    assertFail(report, 'files', /decisions\.md is missing/);
  });

  test('a page of headings alone fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['glossary.md'] = '# Glossary\n\n| Term | Meaning |\n| --- | --- |\n'; } }));
    assertFail(report, 'files', /glossary\.md holds no content/);
  });

  test('an unfilled scaffold slot fails and names the file', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['README.md'] += '\n{{fill: why now}}\n'; } }));
    assertOnlyFail(report, 'files', /unfilled template slots in README\.md \(1\)/);
  });

  test('invalid and duplicate scenario checkpoints fail before approval', () => {
    const check = (row: string) => gate1(repo.drawing({ files: (files) => { files['verification.md'] += row; } }));
    assertFail(check('| S02 | DN-9 | Wrong step |'), 'checkpoints', /DN-9/);
    assertFail(check('| S02 | | No step |'), 'checkpoints', /S02/);
    assertFail(check('| S02 | DN-1 | Save |\n| S02 | DN-1 | Refusal |'), 'checkpoints', /S02/);
  });

  test('a shared-account ruling changes the exact count on the owner picture', () => {
    const check = (value: string) => gate1(repo.drawing({ files: (files) => {
      files['verification.md'] = '| Checkpoint | Step | Preview text |\n| --- | --- | --- |\n| S02 | DN-2 | 3 of 3 |';
      files['index.html'] = files['index.html'].replace(/<span data-checkpoint="S02">.*?<\/span>/, value);
    } }));
    assertPass(check('<span data-checkpoint="S02">3 of 3</span>'));
    assertFail(check('<span data-checkpoint="S02">2 of 2</span>'), 'checkpoints', /S02.*3 of 3.*2 of 2/);
    assertFail(check('<!--<span data-checkpoint="S02">3 of 3</span>-->'), 'checkpoints', /S02/);
  });

  test('flows without stable step IDs fail', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['flows.md'] = '# Flows\n\n## Partner saves a note\n\n- Result: saved\n'; } }));
    assertFail(report, 'flows', /no stable step IDs/);
  });

  test('a summary table and a detailed heading may share an ID, two definitions in one form cannot', () => {
    const index = '| DN-1 | Save |\n| DN-2 | Read |\n';
    const summary = (extra: string) => repo.drawing({ files: (files) => { files['flows.md'] += index + extra; } });
    assertPass(gate1(summary('')));
    assertOnlyFail(gate1(summary('## DN-1 Conflicting step')), 'flows', /repeat.*DN-1/);
    assertOnlyFail(gate1(summary('| **DN-2** | Conflicting step |')), 'flows', /repeat.*DN-2/);
  });

  test('step IDs are read from headings, table rows and numbered lists', () => {
    const { ids, prefixes } = stepIds('## TR-1 One\n\n| TR-2 | Two |\n\n1. **AU-1 · Three**\n- `AU-2a` Four\n\n```text\n## ZZ-9 in a fence\n```\n');
    assert.deepEqual([...ids], ['TR-1', 'TR-2', 'AU-1', 'AU-2a']);
    assert.deepEqual(prefixes, ['TR', 'AU']);
  });
});

describe('base probes', () => {
  const probes = (change: (rows: string[]) => string[], options?: Parameters<typeof currentState>[1]) => repo.drawing({
    files: (files, spec) => { files['current-state.md'] = currentState(change(spec.probes), options); },
  });

  test('an inverted expectation fails on that probe alone', () => {
    const report = gate1(probes((rows) => rows.map((row) => row.replace('N-save|repo|absent', 'N-save|repo|present'))));
    assertOnlyFail(report, 'probes', /N-save absent \(expected present\) src\/notes\.ts/);
  });

  test('a kept unit that is gone at the base fails', () => {
    const report = gate1(probes((rows) => [...rows, 'K-gone|repo|present|src/notes.ts|export function archiveNotes']));
    assertFail(report, 'probes', /K-gone absent \(expected present\)/);
  });

  test('a missing probe fence fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['current-state.md'] = files['current-state.md'].replace(/```text[\s\S]*```\n/, ''); } }));
    assertFail(report, 'probes', /Expected one closed probe table, found 0/);
    assert.equal(report.facts.controls, '0/3');
  });

  test('an unclosed probe fence fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['current-state.md'] = files['current-state.md'].replace(/```\n$/, ''); } }));
    assertFail(report, 'probes', /found 1 unclosed/);
  });

  test('a second probe table fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['current-state.md'] += '\n```text\nX-1|repo|present|src/notes.ts|listNotes\n```\n'; } }));
    assertFail(report, 'probes', /Expected one closed probe table, found 2/);
  });

  test('a dropped row fails against the lock', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['current-state.md'] = files['current-state.md'].replace(/^K-route\|.*\n/m, ''); } }));
    assertFail(report, 'probes', /missing, duplicated, extra or reordered: table has 3 [0-9a-f]{12}, lock says 4/);
  });

  test('reordered rows fail against the lock', () => {
    const report = gate1(repo.drawing({
      files: (files, spec) => { files['current-state.md'] = currentState(spec.probes).replace(/^(K-list\|.*)\n(K-route\|.*)$/m, '$2\n$1'); },
    }));
    assertFail(report, 'probes', /missing, duplicated, extra or reordered/);
  });

  test('a table with no lock fails, because a dropped row could then pass', () => {
    const report = gate1(probes((rows) => rows, { lock: false }));
    assertFail(report, 'probes', /No ordered-ID pin/);
  });

  test('a duplicated probe ID fails', () => {
    const report = gate1(probes((rows) => [...rows, rows[0]]));
    assertFail(report, 'probes', /K-list: duplicated probe ID/);
  });

  test('a malformed row fails with its line number', () => {
    const report = gate1(probes((rows) => [...rows, 'K-short|repo|present']));
    assertFail(report, 'probes', /line \d+: expected id\|repo\|present or absent\|path\|regex/);
  });

  test('an expectation other than present or absent fails', () => {
    const report = gate1(probes((rows) => [...rows, 'K-maybe|repo|maybe|src/notes.ts|listNotes']));
    assertFail(report, 'probes', /K-maybe: expectation is "maybe"/);
  });

  test('a probe of an untracked path fails, because absence there proves nothing', () => {
    const report = gate1(probes((rows) => [...rows, 'N-typo|repo|absent|src/note.ts|export function saveNote']));
    assertFail(report, 'probes', /N-typo: src\/note\.ts is not tracked at/);
  });

  test('a regex git grep refuses fails', () => {
    const report = gate1(probes((rows) => [...rows, 'K-bad|repo|present|src/notes.ts|listNotes(']));
    assertFail(report, 'probes', /K-bad: git grep -E refused the regex/);
  });

  test('a regex may hold the column separator', () => {
    const report = gate1(probes((rows) => [...rows, 'K-either|repo|present|src/notes.ts|archiveNotes|listNotes']));
    assertPass(report);
    assert.equal(report.facts.probes, 5);
  });

  test('a directory path is probed recursively', () => {
    assertPass(gate1(probes((rows) => [...rows, 'K-dir|repo|present|src/legacy/|export const keep'])));
  });

  test('rows use the plan\'s base, so a drawing with no plan has no pin and fails once for all rows', () => {
    const report = gate1(repo.drawing({ files: (files) => { delete files['plan.json']; } }));
    const pins = report.fails.filter((item) => /no pinned commit for repo/.test(item.message));
    assert.equal(pins.length, 1, report.render());
    assert.match(pins[0].message, /^K-list, K-route, N-save and 1 more: no pinned commit for repo \(add `Pin: repo <40-hex commit>` above the probe table\)/);
  });

  test('--base pins the rows instead', () => {
    const drawing = repo.drawing({ files: (files) => { delete files['plan.json']; } });
    assert.match(gate1(drawing, { base: repo.base }).render(), /4\/4 probes match/);
  });

  test('a committed drawing cannot substitute a different base even if all probes still pass', () => {
    const drawing = repo.drawing();
    const at = repo.commit('unchanged source');
    assertPass(gate1(drawing, { at, base: repo.base.slice(0, 12) }));
    assertOnlyFail(gate1(drawing, { at, base: 'HEAD' }), 'base', /--base.*plan.json/);
    const pinned = probes((rows) => rows, { pins: [`repo ${at}`] });
    assertOnlyFail(gate1(pinned, { at: repo.commit('stale inventory pin') }), 'base', /current-state.md.*plan.json/);
  });

  test('a pinned commit that is not in the checkout fails', () => {
    const report = gate1(probes((rows) => rows, { pins: [`repo ${'0'.repeat(40)}`] }));
    assertFail(report, 'probes', /pinned commit 000000000000 is not in the checkout; fetch it/);
  });

  test('a row for another repository needs that repository\'s pin and checkout', () => {
    const other = makeRepo();
    try {
      other.write({ 'app/screen.tsx': 'export function NotesScreen() {}\n' });
      const pin = other.commit('app screen');
      const drawing = probes((rows) => [...rows, 'K-app|app|present|app/screen.tsx|NotesScreen'], { pins: [`app ${pin}`] });
      assertPass(gate1(drawing, { repos: new Map([['app', other.root]]) }));
      // Without its checkout the row falls back to the drawing's own repository, which does not hold that commit.
      assertFail(gate1(drawing), 'probes', /K-app: pinned commit [0-9a-f]{12} is not in the checkout/);
    } finally {
      other.remove();
    }
  });

  test('pins and ordered IDs inside an older drawing\'s shell verifier are still read', () => {
    const ids = ['K-list', 'K-route', 'N-save', 'N-route'];
    const text = (spec: Spec) => `${currentState(spec.probes, { lock: false })}\n\`\`\`bash\nbase=${repo.base}\nexpected_ids='${ids.join(' ')}'\n\`\`\`\n`;
    const drawing = repo.drawing({ files: (files, spec) => { files['current-state.md'] = text(spec); delete files['plan.json']; } });
    const parsed = parseProbes(drawing.files['current-state.md'] ?? '');
    assert.deepEqual([parsed.pins.get('*'), parsed.legacyIds, lockProblem(parsed)], [repo.base, ids, null]);
    assert.match(gate1(drawing).render(), /4\/4 probes match/);
    assert.match(lockProblem({ ...parsed, legacyIds: ids.slice(0, 3) }) ?? '', /missing, duplicated, extra or reordered against expected_ids \(3 listed, 4 in the table\)/);
  });

  test('a regex too short to prove much is a note', () => {
    const report = gate1(probes((rows) => [...rows, 'K-weak|repo|present|src/notes.ts|re']));
    assertPass(report);
    assertNote(report, 'probes', /K-weak: the regex is too short/);
  });

  test('a table with no absent probe is a note', () => {
    const report = gate1(probes((rows) => rows.filter((row) => row.includes('|present|'))));
    assertPass(report);
    assertNote(report, 'probes', /no absent probe/);
  });

  test('a missing Keep or drop section fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['current-state.md'] = files['current-state.md'].replace('## Keep or drop', '## Inventory'); } }));
    assertFail(report, 'base', /no "Keep or drop" section/);
  });

  test('a Keep or drop table with no rows fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['current-state.md'] = files['current-state.md'].replace('| Note list | Returns the saved notes | keep |\n', ''); } }));
    assertFail(report, 'base', /Keep or drop table has no rows/);
  });

});

describe('privacy', () => {
  test('a home-directory path fails', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['README.md'] += `\nSee ${['', 'Users', 'someone', 'project', 'notes.md'].join('/')}\n`; } }));
    assertOnlyFail(report, 'privacy', /README\.md: 1 home-directory path/);
  });

  test('a generic home such as a CI runner is allowed', () => {
    assertPass(gate1(repo.drawing({ files: (files) => { files['verification.md'] += '\nRuns in /home/runner/work\n'; } })));
  });

  test('a secret fails and is not echoed', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const report = gate1(repo.drawing({ files: (files) => { files['verification.md'] += `\ntoken ${secret}\n`; } }));
    assertOnlyFail(report, 'privacy', /verification\.md: looks like it holds a GitHub token/);
    assert.doesNotMatch(report.render(), new RegExp(secret));
  });

  test('a private marker fails by number, without printing the marker', () => {
    repo.write({ 'markers.txt': '# private names\nZephyrine Holdings\n/zeph\\w+ dental/\n' });
    const drawing = repo.drawing({ files: (files) => { files['glossary.md'] += '| Client | zephyrine holdings signed. |\n'; } });
    const report = gate1(drawing, { markersFile: `${repo.root}/markers.txt` });
    assertOnlyFail(report, 'privacy', /glossary\.md:\d+: private marker #1 appears/);
    assert.doesNotMatch(report.render(), /zephyrine/i);
    assertPass(gate1(repo.drawing(), { markersFile: `${repo.root}/markers.txt` }));
  });

  test('a real-looking email domain is a note, and reserved test domains are not', () => {
    const report = gate1(repo.drawing({ files: (files) => { files['verification.md'] += '\nfrom pat@partner-clinic.com to lee@example.test\n'; } }));
    assertPass(report);
    assertNote(report, 'privacy', /email addresses at partner-clinic\.com; made-up records should use example\.test/);
  });
});

describe('progress board enforcement (--board)', () => {
  const viewed = { opened_at: '2025-03-03T00:00:00.000Z', port: 4728 };
  const card = { id: 'gate1', title: 'Approve this drawing', summary: 'Confirm how partners save and read notes.' };

  function makeBoard(drawing: DrawingFixture): string {
    const dir = mkdtempSync(join(tmpdir(), 'tw-board-'));
    const config = { port: viewed.port, mode: 'time-warp', blueprints: [{ slug: 'feat', dir: 'blueprints/feat' }] };
    const files = {
      'config.json': JSON.stringify(config),
      ...Object.fromEntries(Object.entries(drawing.files).map(([name, body]) => [`blueprints/feat/${name}`, body])),
      'state.json': JSON.stringify({ needs_owner: [card] }),
      '.last-viewed.json': JSON.stringify(viewed),
    };
    write(dir, files);
    const beforeView = new Date('2025-03-01');
    for (const file of Object.keys(files)) utimesSync(join(dir, file), beforeView, beforeView);
    return dir;
  }

  test('passes and appends board=<port> after mounting the page and diagrams and opening the board', (t) => {
    const drawing = repo.drawing();
    const board = makeBoard(drawing);
    t.after(() => rmSync(board, { recursive: true, force: true }));
    const report = gate1(drawing, { board });
    assertPass(report);
    assert.match(report.facts.receipt, /\bboard=4728$/);
  });

  test('the browser visit must match the port and follow the last mount change', (t) => {
    const drawing = repo.drawing();
    const board = makeBoard(drawing);
    t.after(() => rmSync(board, { recursive: true, force: true }));
    const path = join(board, '.last-viewed.json');
    rmSync(path);
    assertOnlyFail(gate1(drawing, { board }), 'board', /has not been opened in preview yet.*preview_open/);
    writeFileSync(path, JSON.stringify({ ...viewed, port: 4500 }));
    assertOnlyFail(gate1(drawing, { board }), 'board', /port 4728/);
    writeFileSync(path, JSON.stringify({ ...viewed, opened_at: '2099-01-01T00:00:00.000Z' }));
    assertOnlyFail(gate1(drawing, { board }), 'board', /future/);
    writeFileSync(path, JSON.stringify(viewed));
    const afterView = new Date('2025-03-04');
    utimesSync(join(board, 'blueprints/feat/views/01-overview.svg'), afterView, afterView);
    assertOnlyFail(gate1(drawing, { board }), 'board', /reopen.*mount/i);
  });

  test('an unchanged page cannot conceal a missing or stale diagram', (t) => {
    const drawing = repo.drawing();
    const board = makeBoard(drawing);
    t.after(() => rmSync(board, { recursive: true, force: true }));
    const svg = join(board, 'blueprints/feat/views/01-overview.svg');
    writeFileSync(svg, '<svg>Old outcome</svg>');
    assertOnlyFail(gate1(drawing, { board }), 'board', /01-overview.svg/);
    rmSync(svg);
    assertOnlyFail(gate1(drawing, { board }), 'board', /01-overview.svg/);
    writeFileSync(join(board, 'blueprints/feat/index.html'), '<html>stale</html>');
    assertOnlyFail(gate1(drawing, { board }), 'board', /matches this drawing's index\.html/);
  });

  test('an unrelated, empty or stale decision does not qualify, even under the same board URL', (t) => {
    const drawing = repo.drawing();
    const board = makeBoard(drawing);
    t.after(() => rmSync(board, { recursive: true, force: true }));
    const at = repo.commit('drawing for approval');
    const check = (cards: unknown[]) => {
      writeFileSync(join(board, 'state.json'), JSON.stringify({ needs_owner: cards }));
      return gate1(drawing, { board, at });
    };
    const id = `gate1-${at.slice(0, 12)}`;
    for (const cards of [[], [null, {}], [card], [{ ...card, id: 'gate1-123456789abc' }], [{ ...card, id, summary: '' }]]) {
      assertOnlyFail(check(cards), 'board', new RegExp(`no needs_owner decision card.*${id}`));
    }
    assertPass(check([{ ...card, id }]));
    assertPass(check([{ ...card, id: 'notes', details: [`Gate 1 drawing: ${at}`] }]));
    assertPass(check([{ ...card, id: 'notes', details: { facts: [`Gate 1 drawing: ${at.slice(0, 12)}`] } }]));
  });
});
