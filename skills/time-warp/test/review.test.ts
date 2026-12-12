// Gate 3: every finding weighed, and only weighed code fixes reach a builder.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { checkFix, checkReview, parseFindings } from '../scripts/lib/review.ts';
import { assertFail, assertNote, assertOnlyFail, assertPass, makeRepo, SKILL } from './helpers.ts';
import type { DrawingFixture, Repo } from './helpers.ts';

let repo: Repo;
let drawing: DrawingFixture;
let approved: string;
let candidate: string;
let count = 0;
before(() => {
  repo = makeRepo();
  drawing = repo.drawing();
  approved = repo.commit('approved drawing');
  repo.git('update-ref', 'refs/remotes/origin/main', repo.base);
  repo.write({ 'src/save.ts': 'export function saveNote() {}\n' });
  candidate = repo.commit('integrated head');
});
after(() => repo.remove());

const FIX = '- F01 · code · a blank note from the deal page / every run / the blank note is saved and shown -> fix · drawn: DN-1';
const NOTE = '- F02 · trace · row S02 expects oldest first / some runs / the run log shows a false failure -> note';
const QUESTION = '- F03 · question · a partner edits a note / only after an edit screen exists / the drawing does not say -> note';

function file(name: string, text: string): string {
  count += 1;
  const path = join(repo.root, `${count}-${name}`);
  writeFileSync(path, text);
  return path;
}

function pins(tip = candidate, drawingSha = approved, base = repo.base): string[] {
  return [`- candidate: ${tip}`, `- drawing_sha: ${drawingSha}`, `- diff_base: ${base}`, '- verdict: changes'];
}

function review(lines = [FIX, NOTE, QUESTION], { verdict = 'changes', head, extra = '' }: { verdict?: string; head?: string[]; extra?: string } = {}): string {
  const header = head ?? [...pins().slice(0, 3), `- verdict: ${verdict}`];
  return file('review.md', ['# Whole-design review · deal notes', '', ...header, '', ...lines, '', extra].join('\n'));
}

const FORBIDDEN = 'FORBIDDEN: no new saved field, flag, guard, retry or halt that the approved drawing does not name.';
function fix(lines = [FIX], { round = 1, forbidden = FORBIDDEN, carried = [NOTE, QUESTION] }: { round?: number | null; forbidden?: string | null; carried?: string[] } = {}): string {
  return file('fix.md', [
    '# Fix brief · deal notes', '',
    ...(round === null ? [] : [`- round: ${round}`]), `- candidate: ${candidate}`, '',
    ...(forbidden ? [forbidden, ''] : []),
    '## Fixes', '', ...lines, '',
    '## Carried, not built', '', ...carried, '',
  ].join('\n'));
}

describe('a weighed review', () => {
  test('passes and counts fixes and notes', () => {
    const report = checkReview(review());
    assertPass(report);
    assert.deepEqual([report.facts.fix, report.facts.note], [1, 2]);
    assert.match(report.render(), /3 findings weighed: 1 fix, 2 note/);
  });

  test('a clean review with only notes passes', () => {
    assertPass(checkReview(review([NOTE, QUESTION], { verdict: 'clean' })));
  });

  test('a clean review with no findings passes', () => {
    assertPass(checkReview(review([], { verdict: 'clean' })));
  });

  test('resolves the drawn step and the diff base when given the drawing and checkout', () => {
    assertPass(checkReview(review(), { drawing: drawing.path, repo: repo.root }));
  });

  test('reads a finding line into its parts', () => {
    const { findings } = parseFindings(`${FIX}\n- **F04** · rig · the fixture clock / some runs / a late save / still a cost -> note\n`);
    assert.deepEqual(findings[0], { id: 'F01', cause: 'code', path: 'a blank note from the deal page', likelihood: 'every run', cost: 'the blank note is saved and shown', verdict: 'fix', drawn: 'DN-1' });
    assert.deepEqual([findings[1]?.id, findings[1]?.cost, findings[1]?.verdict], ['F04', 'a late save / still a cost', 'note']);
  });

  test('a finding line inside a code fence is an example, not a finding', () => {
    const report = checkReview(review([NOTE], { verdict: 'clean', extra: '```text\n- F09 · code · example / every run / example -> fix · drawn: DN-1\n```\n' }));
    assertPass(report);
    assert.equal(report.facts.fix, 0);
  });
});

describe('a review that is not weighed', () => {
  const one = (line: string, options?: Parameters<typeof review>[1]) => checkReview(review([line], options));

  test('a finding with only a severity label', () => {
    assertFail(one('- F01 · code · High: blank notes are saved -> fix · drawn: DN-1'), 'findings', /F01: unweighed\. Write path \/ likelihood \/ cost before the arrow/);
  });

  test('a finding with no verdict arrow', () => {
    assertFail(one('- F01 · code · a blank note / every run / it is saved'), 'findings', /not a weighed line: "- F01 · code · a blank note/);
  });

  test('a likelihood that is not one of the three', () => {
    assertOnlyFail(one('- F01 · code · a blank note / possible in theory / it is saved -> fix · drawn: DN-1'), 'findings', /F01: likelihood is "possible in theory"; say every run, some runs, or only after/);
  });

  test('a verdict other than fix or note', () => {
    assertFail(one('- F01 · code · a blank note / every run / it is saved -> blocker · drawn: DN-1'), 'findings', /F01: verdict is "blocker", not fix or note/);
  });

  test('an unknown cause', () => {
    assertFail(one('- F01 · style · a blank note / every run / it is saved -> note', { verdict: 'clean' }), 'findings', /F01: cause is "style", not code, trace, rig, question/);
  });

  test('a fix with no concrete path', () => {
    assertFail(one('- F01 · code · no concrete path / some runs / it could lose a note -> fix · drawn: DN-1'), 'findings', /F01: a finding with no concrete path is a note, not a fix/);
  });

  test('a trace, rig or question finding marked fix', () => {
    assertFail(one('- F01 · trace · row S02 expects oldest first / every run / a false failure -> fix · drawn: DN-2'), 'findings', /F01: a trace finding is a note routed to the trace, never a code fix/);
    assertFail(one('- F01 · question · a partner edits a note / every run / undrawn -> fix · drawn: DN-1'), 'findings', /F01: a question finding is a note routed to the owner's question list/);
  });

  test('a fix that names no drawn rule', () => {
    assertOnlyFail(one('- F01 · code · a blank note / every run / it is saved -> fix'), 'findings', /F01: a fix names the drawn rule it restores/);
  });

  test('a fix citing a step the drawing does not define', () => {
    const report = checkReview(review(['- F01 · code · a blank note / every run / it is saved -> fix · drawn: DN-9']), { drawing: drawing.path });
    assertOnlyFail(report, 'findings', /F01: cites DN-9, which flows\.md does not define/);
  });

  test('a ruling is allowed, but invented prefixes and prose alone cannot authorize a fix', () => {
    const check = (id: string) => checkReview(review([FIX.replace('DN-1', id)]), { drawing: drawing.path });
    assertPass(check('D-1'));
    assertFail(check('DN-1, XX-1'), 'findings', /XX-1/);
    assertFail(check('D-8'), 'findings', /D-8/);
    assertFail(check('use common sense'), 'findings', /step or ruling ID/);
  });

  test('an uncommitted addition to the drawing cannot justify a fix', () => {
    const flows = `${drawing.dir}/flows.md`;
    repo.write({ [flows]: drawing.files['flows.md'] + '\n## DN-8 New rule\n' });
    try {
      assertFail(checkReview(review([FIX.replace('DN-1', 'DN-8')]), { drawing: drawing.path }), 'findings', /DN-8/);
    } finally {
      repo.write({ [flows]: drawing.files['flows.md'] });
    }
  });

  test('a rare path marked fix is a note to the reader', () => {
    const report = one('- F01 · code · two saves in one second / only after a double click / one note is shown twice -> fix · drawn: DN-1');
    assertPass(report);
    assertNote(report, 'findings', /F01: a rare path marked fix; confirm the cost is not cheap and visible/);
  });

  test('a repeated finding ID', () => {
    assertFail(checkReview(review([FIX, FIX])), 'findings', /finding IDs repeat: F01/);
  });

  test('a finding with a section but no weighed line', () => {
    const report = checkReview(review([FIX], { extra: '### F05 The page flickers\n\nIt flickers on load.\n' }));
    assertOnlyFail(report, 'findings', /F05 has a section but no weighed line/);
  });
});

// weigh.ts (the orchestrate weigher) prints `- <path> / <likelihood> / <cost> -> fix|note (<location> — <title>[; demoted: <reason>])`.
// The reviewer adds `F01 · <cause> ·` in front and `· drawn: <step>` after a fix; check-review must read that line as is.
const bundled = join(SKILL, '../../bin/weigh.ts');
const WEIGH = process.env.TIME_WARP_WEIGH ?? (existsSync(bundled) ? bundled : join(homedir(), '.claude/orchestrate/bin/weigh.ts'));
const WEIGHED_FIX = '- a blank note from the deal page / every run / lost work -> fix (src/save.ts:1 — saveNote() keeps a blank note)';

describe('a review built from weigh.ts output', () => {
  test('a labelled weigh.ts line parses into its parts', () => {
    const { findings, malformed } = parseFindings(`${WEIGHED_FIX.replace('- ', '- F01 · code · ')} · drawn: DN-1\n`);
    assert.deepEqual(malformed, []);
    assert.deepEqual(findings[0], { id: 'F01', cause: 'code', path: 'a blank note from the deal page', likelihood: 'every run', cost: 'lost work', verdict: 'fix', drawn: 'DN-1' });
  });

  test('a weigh.ts line pasted without its ID and cause fails instead of passing unseen', () => {
    assertFail(checkReview(review([WEIGHED_FIX], { verdict: 'clean' })), 'findings', /not a weighed line: "- a blank note from the deal page/);
    assertFail(
      checkReview(review(['- S01 saves a blank note / every run / lost work -> fix (src/save.ts:1 — saveNote() keeps a blank note)'], { verdict: 'clean' })),
      'findings',
      /not a weighed line: "- S01 saves a blank note/,
    );
    assertFail(
      checkReview(review(['- F01: a blank note / every run / lost work -> fix (src/save.ts:1 — saveNote() keeps a blank note)'], { verdict: 'clean' })),
      'findings',
      /not a weighed line: "- F01: a blank note/,
    );
  });

  test('the real weigh.ts output, labelled, passes check-review and check-fix', { skip: !existsSync(WEIGH) && `no weigh.ts at ${WEIGH}` }, () => {
    const input = file('findings.json', JSON.stringify([
      { kind: 'breakage', title: 'saveNote() keeps a blank note', path: 'a blank note from the deal page', likelihood: 'every run', cost: 'lost work', location: 'src/save.ts:1', evidence: 'export function saveNote() {}' },
      { kind: 'scope', title: 'the toast says saved twice', path: 'two saves in a row', likelihood: 'some runs', cost: 'misleading text', location: null, evidence: 'the toast text', command: null },
      { kind: 'patch', title: 'a cited line past the end', path: 'any save', likelihood: 'every run', cost: 'halted run', location: 'src/save.ts:9', evidence: 'nothing there' },
    ]));
    const out = execFileSync(process.execPath, [WEIGH, '--input', input, '--repo', repo.root, '--commit', candidate], { encoding: 'utf8' });
    assert.match(out, /^## Fix \(dispatch\)$/m);
    assert.match(out, /^## Notes \(do not dispatch\)$/m);
    assert.match(out, /; demoted: invalid_citation\)$/m);
    let n = 0;
    const lines = out.split('\n').filter((line) => / -> (?:fix|note) \(/.test(line)).map((line) => {
      n += 1;
      return `${line.replace(/^- /, `- F0${n} · code · `)}${/ -> fix /.test(line) ? ' · drawn: DN-1' : ''}`;
    });
    assert.equal(lines.length, 3);
    const body = out.replace(/^- (?!none$).*$/gm, '').trim();
    const path = review([body, '', ...lines]);
    const report = checkReview(path, { drawing: drawing.path, repo: repo.root });
    assertPass(report);
    assert.deepEqual([report.facts.fix, report.facts.note], [1, 2]);
    assertPass(checkFix(fix(lines.filter((line) => / -> fix /.test(line)), { carried: lines.filter((line) => / -> note /.test(line)) }), { review: path, drawing: drawing.path }));
  });
});

describe('the review header', () => {
  test('--at checks the independent approval, even when another candidate contains an identical drawing', () => {
    const options = { at: approved, drawing: drawing.path, repo: repo.root };
    const wrong = review(undefined, { head: pins(candidate, candidate) });
    assertPass(checkReview(review(), options));
    assertFail(checkReview(wrong, options), 'header', /drawing_sha.*--at/);
    assertFail(checkReview(review(), { at: approved.slice(0, 8) }), 'header', /40-hex.*--at/);
    assertFail(checkFix(fix(), { at: approved, review: wrong }), 'fixes', /drawing_sha.*--at/);
    assertFail(checkFix(fix(), { at: approved }), 'scope', /--review/);
  });

  test('the review must cover HEAD, the approved drawing ancestry and the actual merge base', () => {
    const check = (head: string[]) => checkReview(review([FIX], { head }), { repo: repo.root });
    assertFail(check(pins(approved)), 'header', /candidate.*HEAD/);
    const other = repo.git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated drawing');
    assertFail(check(pins(candidate, other)), 'header', /drawing_sha.*ancestor/);
    assertFail(check(pins(candidate, approved, approved)), 'header', /diff_base.*origin\/main/);
    assertFail(checkReview(review([FIX], { head: pins(candidate, repo.base) }), { drawing: drawing.path }), 'findings', /not tracked/);
  });

  test('candidate cannot silently change an approved drawing', () => {
    const batch = makeRepo();
    try {
      const plan = batch.drawing();
      const at = batch.commit('approve');
      batch.write({ [`${plan.dir}/flows.md`]: plan.files['flows.md'] + '\n## DN-8 New rule\n' });
      const tip = batch.commit('changed the rule');
      const report = checkReview(review([FIX], { head: pins(tip, at, batch.base) }), { drawing: plan.path, repo: batch.root });
      assertFail(report, 'findings', /flows\.md/);
    } finally {
      batch.remove();
    }
  });

  test('fenced headers and findings weighed at a different candidate do not pass', () => {
    const head = ['```', ...pins(), '```'];
    assertFail(checkReview(review([FIX], { head })), 'header', /candidate/);
    assertFail(checkReview(review([FIX], { head: ['## Example', ...pins()] })), 'header', /candidate/);
    assertFail(checkReview(review([FIX], { extra: `Citations checked at ${repo.base}.` })), 'header', /weigh\.ts/);
    assertFail(checkReview(review([FIX], { extra: 'Citations not checked against a commit (no --repo).' })), 'header', /weigh\.ts/);
  });

  test('each commit is required in full', () => {
    const report = checkReview(review([FIX], { head: [`- candidate: ${candidate.slice(0, 10)}`, '- verdict: changes'] }));
    assertFail(report, 'header', /- candidate: <40-hex commit> is required/);
    assertFail(report, 'header', /- drawing_sha: <40-hex commit> is required/);
    assertFail(report, 'header', /- diff_base: <40-hex commit> is required \(the merge base, so main's later work is not read as this batch's\)/);
  });

  test('a verdict is required', () => {
    assertFail(checkReview(review([FIX], { verdict: 'approve with comments' })), 'header', /- verdict: clean or changes is required/);
  });

  test('clean with a fix contradicts itself', () => {
    assertOnlyFail(checkReview(review([FIX], { verdict: 'clean' })), 'header', /verdict is clean but 1 finding is marked fix/);
  });

  test('changes with only notes cannot start a fix round', () => {
    assertOnlyFail(checkReview(review([NOTE], { verdict: 'changes' })), 'header', /verdict is changes but no finding is marked fix; notes never start a fix round/);
  });

  test('a diff base that is not an ancestor of the candidate fails', () => {
    const stray = repo.git('commit-tree', 'HEAD^{tree}', '-m', 'main moved on');
    const head = [`- candidate: ${candidate}`, `- drawing_sha: ${repo.base}`, `- diff_base: ${stray}`, '- verdict: changes'];
    assertOnlyFail(checkReview(review([FIX], { head }), { repo: repo.root }), 'header', /diff_base is not an ancestor of the candidate, so it is not the merge base/);
  });

  test('a candidate that is not in the checkout fails', () => {
    const head = [`- candidate: ${'d'.repeat(40)}`, `- drawing_sha: ${repo.base}`, `- diff_base: ${repo.base}`, '- verdict: changes'];
    assertFail(checkReview(review([FIX], { head }), { repo: repo.root }), 'header', /the candidate commit is not in this checkout/);
  });

  test('a missing review file is a usage error', () => {
    assert.throws(() => checkReview(join(repo.root, 'nope.md')), /No review at/);
  });
});

describe('the fix brief', () => {
  test('a matched review and brief go stale together if the checkout advances', () => {
    const path = review(undefined, { head: pins(approved) });
    const brief = file('previous.md', `- candidate: ${approved}\n- round: 1\n${FORBIDDEN}\n${FIX}\n${NOTE}\n${QUESTION}\n`);
    assertFail(checkFix(brief, { review: path, at: approved, drawing: drawing.path }), 'fixes', /HEAD/);
  });

  test('requires the candidate from a valid review, even if the finding IDs match', () => {
    assertFail(checkFix(file('no-head.md', `- round: 1\n${FORBIDDEN}\n${FIX}`)), 'scope', /candidate/);
    assertFail(checkFix(fix(), { review: review(undefined, { head: pins(approved) }) }), 'scope', /candidate/);
    assertFail(checkFix(fix(), { review: review(undefined, { verdict: 'clean' }) }), 'fixes', /review.*clean/);
  });

  test('copying a finding preserves its justification, location, rule and title', () => {
    const line = FIX.replace('-> fix', '-> fix (src/save.ts:1 — preserve drafts)');
    for (const changed of [line.replace('DN-1', 'DN-2'), line.replace('blank', 'long'), line.replace('save.ts', 'show.ts'), line.replace('preserve', 'discard')]) {
      assertFail(checkFix(fix([changed]), { review: review([line, NOTE, QUESTION]) }), 'fixes', /F01.*changed/);
    }
    assertFail(checkFix(fix([FIX], { carried: [NOTE.replace('trace', 'rig'), QUESTION] }), { review: review() }), 'fixes', /F02.*changed/);
  });

  test('the Fixes section carries exactly the reviewed fixes', () => {
    assertFail(checkFix(fix([FIX, NOTE], { carried: [QUESTION] }), { review: review() }), 'fixes', /F02.*Fixes/);
    assertFail(checkFix(fix([], { carried: [FIX, NOTE, QUESTION] }), { review: review() }), 'fixes', /F01.*missing from Fixes/);
  });

  test('passes with the review\'s fixes and every other finding carried', () => {
    const report = checkFix(fix(), { review: review(), drawing: drawing.path });
    assertPass(report);
    assert.match(report.render(), /1 fix to build, 2 notes carried, scope boundary present/);
  });

  test('no FORBIDDEN line fails', () => {
    assertOnlyFail(checkFix(fix([FIX], { forbidden: null })), 'scope', /no FORBIDDEN line: the fix brief carries the scope boundary/);
  });

  test('a FORBIDDEN line that leaves a door open fails', () => {
    const report = checkFix(fix([FIX], { forbidden: 'FORBIDDEN: no new saved field or flag.' }));
    assertOnlyFail(report, 'scope', /must rule out a new saved field, flag, guard, retry and halt the drawing does not name \(missing guard, retry, halt\)/);
  });

  test('a FORBIDDEN line inside a code fence does not count', () => {
    assertFail(checkFix(fix([FIX], { forbidden: `\`\`\`text\n${FORBIDDEN}\n\`\`\`` })), 'scope', /no FORBIDDEN line/);
  });

  test('a round number is required', () => {
    assertOnlyFail(checkFix(fix([FIX], { round: null })), 'scope', /- round: <number> is required/);
  });

  test('a second round is a note', () => {
    const report = checkFix(fix([FIX], { round: 2 }));
    assertPass(report);
    assertNote(report, 'scope', /second fix round; the batch plans one/);
  });

  test('a third round stops the patching', () => {
    assertOnlyFail(checkFix(fix([FIX], { round: 3 })), 'scope', /round 3 on this batch: stop patching and question the premise with the owner/);
  });

  test('a note smuggled into the fix list fails', () => {
    const smuggled = NOTE.replace('· trace ·', '· code ·').replace('-> note', '-> fix · drawn: DN-2');
    const report = checkFix(fix([FIX, smuggled], { carried: [QUESTION] }), { review: review() });
    assertOnlyFail(report, 'fixes', /F02 is a note in the review; notes never start a fix/);
  });

  test('a note relabelled fix without changing its cause fails on its own', () => {
    const report = checkFix(fix([FIX, NOTE.replace('-> note', '-> fix · drawn: DN-2')], { carried: [QUESTION] }));
    assertFail(report, 'fixes', /F02: a trace finding is a note routed to the trace, never a code fix/);
  });

  test('a fix the review never made fails', () => {
    const invented = '- F07 · code · long notes / every run / the page scrolls sideways -> fix · drawn: DN-2';
    assertFail(checkFix(fix([FIX, invented]), { review: review() }), 'fixes', /F07 is not a finding of the review/);
  });

  test('a finding left out of the brief fails', () => {
    assertOnlyFail(checkFix(fix([FIX], { carried: [NOTE] }), { review: review() }), 'fixes', /the brief carries every finding's disposition; missing F03/);
  });

  test('a fix downgraded to a note without the review saying so fails', () => {
    const second = FIX.replace('F01', 'F09');
    const downgraded = FIX.replace('-> fix · drawn: DN-1', '-> note');
    const report = checkFix(fix([second], { carried: [NOTE, QUESTION, downgraded] }), { review: review([FIX, NOTE, QUESTION, second]) });
    assertFail(report, 'fixes', /F01 is fix in the review and note here/);
  });

  test('a brief with nothing to build fails', () => {
    assertFail(checkFix(fix([], { carried: [NOTE] })), 'fixes', /no finding is marked fix, so there is nothing to dispatch/);
  });

  test('an unweighed fix fails here too', () => {
    assertFail(checkFix(fix(['- F01 · code · blank notes are saved -> fix · drawn: DN-1'])), 'fixes', /F01: unweighed/);
  });

  test('a fix citing an undrawn step fails', () => {
    assertFail(checkFix(fix([FIX.replace('DN-1', 'DN-8')]), { drawing: drawing.path }), 'fixes', /F01: cites DN-8, which flows\.md does not define/);
  });
});
