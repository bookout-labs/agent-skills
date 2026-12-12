// Gate 3 ties a review to its candidate and approved drawing, then checks the fix brief against it.
// The global weigh-findings rule determines the disposition. The reviewer labels each line:
//
//   - F01 · code · <path> / <likelihood> / <cost> -> fix · drawn: <step>
//
// cause is code, trace, rig or question. Only a code finding can be a fix. A line weigh.ts printed keeps its
// `(<location> — <title>)` after the verdict, once the reviewer adds the ID and cause in front.

import { readFileSync } from 'node:fs';
import { stepIds } from './gate1.ts';
import { defaultBranchHead, drawingChanges, git, isAncestor, openDrawing, realPath, repoRoot, resolveCommit, SHA } from './git.ts';
import type { Drawing } from './git.ts';
import { fields, isBlank, section, tableRows, unfilled, withoutFences } from './markdown.ts';
import { listed, plural, Report, UsageError } from './report.ts';

const FINDING = /^\s*[-*]\s+\**([A-Z]{1,3}\d+)\**\s*[·|]\s*\**(\w+)\**\s*[·|]\s*(.+?)\s*(?:->|→)\s*\**([a-z_ ]+?)\**\s*(?:\((.*?)\)\s*)?(?:[·|]\s*(.*))?$/;
// A weighed bullet with no `ID · cause ·` in front, as weigh.ts prints it before the reviewer labels it.
const UNLABELLED = /^\s*[-*]\s+.+?\s\/\s.+?(?:->|→)\s*\**(?:fix|note)\b/i;
const CAUSES = ['code', 'trace', 'rig', 'question'];
const LIKELIHOODS = /^(?:every run|some runs|only after\s+\S.*)$/i;
const BOUNDARY = ['field', 'flag', 'guard', 'retry', 'halt'];

export interface Finding {
  id: string;
  cause: string;
  path: string;
  likelihood: string;
  cost: string;
  verdict: string;
  /** The drawn step or ruling a fix restores. */
  drawn: string;
}

export interface ReviewFacts {
  fix: number;
  note: number;
}

const read = (file: string, what: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`No ${what} at ${file}.`);
  }
};

/** Keep each original line too. A fix brief must preserve even the location and title printed by weigh.ts. */
export function parseFindings(text: string) {
  const findings: Finding[] = [];
  const lines = new Map<string, string>();
  const malformed: string[] = [];
  const headed = new Set<string>();
  for (const line of withoutFences(text).split('\n')) {
    const heading = line.match(/^#{2,5}\s+\**([A-Z]{1,3}\d+)\b/)?.[1];
    if (heading) headed.add(heading);
    const [, id, cause, weighing, verdict, , tail] = line.match(FINDING) ?? [];
    if (id && cause && weighing && verdict) {
      lines.set(id, line.trim());
      const [path = '', likelihood = '', ...cost] = weighing.split(/\s+\/\s+/);
      findings.push({
        id,
        cause: cause.toLowerCase(),
        path: path.trim(),
        likelihood: likelihood.trim(),
        cost: cost.join(' / ').trim(),
        verdict: verdict.trim().toLowerCase(),
        drawn: tail?.match(/\bdrawn:\s*(.+)$/i)?.[1]?.trim() ?? '',
      });
    } else if (/^\s*[-*]\s+\**[A-Z]{1,3}\d+\**\s*[·|]/.test(line) || UNLABELLED.test(line)) {
      malformed.push(line.trim().slice(0, 80));
    }
  }
  return { findings, malformed, headed, lines };
}

function weigh(findings: Finding[], malformed: string[], report: Report, area: string): void {
  for (const line of malformed) report.fail(area, `not a weighed line: ${JSON.stringify(line)}. Write \`ID · cause · path / likelihood / cost -> fix or note\`.`);
  const ids = findings.map((finding) => finding.id);
  const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (twice.length) report.fail(area, `finding IDs repeat: ${listed([...new Set(twice)])}`);
  for (const finding of findings) {
    const { id } = finding;
    if (!CAUSES.includes(finding.cause)) report.fail(area, `${id}: cause is ${JSON.stringify(finding.cause)}, not ${CAUSES.join(', ')}`);
    if (!['fix', 'note'].includes(finding.verdict)) report.fail(area, `${id}: verdict is ${JSON.stringify(finding.verdict)}, not fix or note`);
    if (!finding.likelihood || isBlank(finding.cost)) {
      report.fail(area, `${id}: unweighed. Write path / likelihood / cost before the arrow.`);
      continue;
    }
    if (!LIKELIHOODS.test(finding.likelihood)) report.fail(area, `${id}: likelihood is ${JSON.stringify(finding.likelihood.slice(0, 40))}; say every run, some runs, or only after <the unusual event>`);
    if (finding.verdict !== 'fix') continue;
    if (isBlank(finding.path) || /^(?:none|no (?:concrete )?path|n\/a|unknown|\?+|-+)\.?$/i.test(finding.path)) report.fail(area, `${id}: a finding with no concrete path is a note, not a fix`);
    if (finding.cause !== 'code' && CAUSES.includes(finding.cause)) report.fail(area, `${id}: a ${finding.cause} finding is a note routed to the ${finding.cause === 'question' ? 'owner\'s question list' : finding.cause}, never a code fix`);
    if (!finding.drawn) report.fail(area, `${id}: a fix names the drawn rule it restores (\`· drawn: <step or ruling>\`)`);
    if (/^only after\b/i.test(finding.likelihood)) report.note(area, `${id}: a rare path marked fix; confirm the cost is not cheap and visible`);
  }
}

function resolveDrawn(findings: Finding[], report: Report, drawingDir: string, area: string, at?: string, candidate?: string): void {
  let drawing: Drawing;
  try {
    drawing = openDrawing(drawingDir, at);
    if (at && candidate) {
      const changed = drawingChanges(drawing, candidate);
      if (changed.length) report.fail(area, `candidate changed the approved drawing in ${listed(changed)}. Check the owner's latest approved commit.`);
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    report.fail(area, error.message);
    return;
  }
  const { ids: steps, duplicates } = stepIds(drawing.text('flows.md'));
  if (!steps.size) report.fail(area, 'flows.md defines no step IDs');
  if (duplicates.length) report.fail(area, `ambiguous step IDs: ${listed(duplicates)}`);
  const rulings = new Set(tableRows(drawing.text('decisions.md') ?? '').map(({ cells }) => cells[0]?.replace(/[`*]/g, '')));
  for (const finding of findings.filter((item) => item.verdict === 'fix')) {
    const cited = finding.drawn.match(/\b(?:[A-Z][A-Z0-9]*-)+\d+[a-z]?\b/g) ?? [];
    if (!cited.length) report.fail(area, `${finding.id}: cite a step or ruling ID from flows.md or decisions.md`);
    const unknown = cited.filter((id) => !steps.has(id) && !rulings.has(id));
    if (unknown.length) report.fail(area, `${finding.id}: cites ${listed(unknown)}, which flows.md does not define and decisions.md does not list`);
  }
}

function checkCheckout(repo: string, candidate: string, approved: string, base: string, report: Report): void {
  const root = repoRoot(realPath(repo));
  if (!root || resolveCommit(root, candidate) !== candidate) {
    report.fail('header', 'the candidate commit is not in this checkout');
    return;
  }
  if (resolveCommit(root, 'HEAD') !== candidate) report.fail('header', 'candidate differs from HEAD. Run this check in the checkout at the reviewed commit.');
  if (!isAncestor(root, approved, candidate)) report.fail('header', 'drawing_sha must be an ancestor of the candidate');
  if (!isAncestor(root, base, candidate)) report.fail('header', 'diff_base is not an ancestor of the candidate, so it is not the merge base');
  else {
    const target = defaultBranchHead(root);
    if (!target) report.note('header', 'no remote default branch found. Only diff_base ancestry was checked.');
    else if (git(root, ['merge-base', target.sha, candidate]).stdout.trim() !== base) {
      report.fail('header', `diff_base differs from the merge base with ${target.ref}. Review the correct diff.`);
    }
  }
}

const pin = (head: Map<string, string>, key: string) => (head.get(key) ?? '').replace(/^`|`$/g, '');

/** A quoted line under a finding cannot supply or replace a missing review header. */
const header = (text: string) => fields(text.split(/^#{2,6}\s/m, 1)[0] ?? '');

interface ReviewOptions {
  at?: string;
  drawing?: string;
  repo?: string;
}

function inspectReview(file: string, { at, drawing, repo }: ReviewOptions) {
  const text = withoutFences(read(file, 'review'));
  const { findings, malformed, headed, lines } = parseFindings(text);
  const fixes = findings.filter((finding) => finding.verdict === 'fix');
  const report = new Report<ReviewFacts>('check-review', file, { fix: fixes.length, note: findings.length - fixes.length });
  const head = header(text);
  if (unfilled(text).length) report.fail('header', 'review contains unfilled template slots');
  for (const key of ['candidate', 'drawing_sha', 'diff_base']) {
    if (!SHA.test(pin(head, key))) report.fail('header', `- ${key}: <40-hex commit> is required${key === 'diff_base' ? ' (the merge base, so main\'s later work is not read as this batch\'s)' : ''}`);
  }
  const verdict = (head.get('verdict') ?? '').replace(/[`*]/g, '').trim().toLowerCase();
  if (!['clean', 'changes'].includes(verdict)) report.fail('header', '- verdict: clean or changes is required');

  weigh(findings, malformed, report, 'findings');
  const unweighed = [...headed].filter((id) => !findings.some((finding) => finding.id === id));
  if (unweighed.length) report.fail('findings', `${listed(unweighed)} ${unweighed.length === 1 ? 'has' : 'have'} a section but no weighed line`);
  if (verdict === 'clean' && fixes.length) report.fail('header', `verdict is clean but ${plural(fixes.length, 'finding')} ${fixes.length === 1 ? 'is' : 'are'} marked fix`);
  if (verdict === 'changes' && !fixes.length) report.fail('header', 'verdict is changes but no finding is marked fix; notes never start a fix round');
  const candidate = pin(head, 'candidate');
  const approved = pin(head, 'drawing_sha');
  const diffBase = pin(head, 'diff_base');
  if (at !== undefined && (!SHA.test(at) || at !== approved)) report.fail('header', 'drawing_sha must match the full 40-hex approved commit supplied with --at');
  if (text.includes('Citations not checked against a commit (no --repo).')) report.fail('header', 'run weigh.ts with --repo . --commit <candidate> to verify citations');
  for (const [, sha] of text.matchAll(/Citations checked at ([a-f0-9]{40})\./g)) {
    if (sha !== candidate) report.fail('header', 'weigh.ts checked a different commit. Reweigh at the candidate.');
  }
  if ([candidate, approved, diffBase].every((sha) => SHA.test(sha))) {
    if (drawing) resolveDrawn(findings, report, drawing, 'findings', approved, candidate);
    if (repo) checkCheckout(repo, candidate, approved, diffBase, report);
  }
  if (report.passed) report.ok('findings', `${plural(findings.length, 'finding')} weighed: ${fixes.length} fix, ${findings.length - fixes.length} note`);
  return { report, findings, lines, candidate };
}

export function checkReview(file: string, options: ReviewOptions = {}): Report<ReviewFacts> {
  const { report } = inspectReview(file, options);
  if (!options.drawing || !options.repo || !options.at) report.note('header', 'partial review check. Use --drawing, --at and --repo together to verify the approved drawing, candidate and diff base.');
  return report;
}

export function checkFix(file: string, { review, drawing, at }: { review?: string; drawing?: string; at?: string } = {}): Report<ReviewFacts> {
  const text = withoutFences(read(file, 'fix brief'));
  const { findings, malformed, lines } = parseFindings(text);
  const fixes = findings.filter((finding) => finding.verdict === 'fix');
  const report = new Report<ReviewFacts>('check-fix', file, { fix: fixes.length, note: findings.length - fixes.length });

  const head = header(text);
  const candidate = pin(head, 'candidate');
  if (!SHA.test(candidate)) report.fail('scope', '- candidate: <40-hex integration head> is required');
  if (unfilled(text).length) report.fail('scope', 'fix brief contains unfilled template slots');
  if (at !== undefined && !review) report.fail('scope', 'supply --review to verify the approved commit with --at');
  const forbidden = text.match(/^\s*(?:[-*]\s+)?\**FORBIDDEN\**\s*[:—-][ \t]*(.+)$/m)?.[1];
  if (forbidden === undefined) report.fail('scope', 'no FORBIDDEN line: the fix brief carries the scope boundary');
  else {
    const missing = BOUNDARY.filter((word) => !new RegExp(`\\b${word}`, 'i').test(forbidden));
    if (missing.length) report.fail('scope', `the FORBIDDEN line must rule out a new saved field, flag, guard, retry and halt the drawing does not name (missing ${listed(missing)})`);
  }
  const round = Number(pin(head, 'round'));
  if (!Number.isInteger(round) || round < 1) report.fail('scope', '- round: <number> is required');
  else if (round >= 3) report.fail('scope', `round ${round} on this batch: stop patching and question the premise with the owner`);
  else if (round === 2) report.note('scope', 'second fix round; the batch plans one');

  weigh(findings, malformed, report, 'fixes');
  if (!fixes.length) report.fail('fixes', 'no finding is marked fix, so there is nothing to dispatch');
  const dispatch = section(text, /^Fixes\b/i);
  if (dispatch) {
    const assigned = parseFindings(dispatch.body).lines;
    for (const item of findings) {
      if (item.verdict === 'note' && assigned.has(item.id)) report.fail('fixes', `${item.id} is a note under Fixes. Move it to Carried.`);
      if (item.verdict === 'fix' && !assigned.has(item.id)) report.fail('fixes', `${item.id} is missing from Fixes.`);
    }
  }

  if (review) {
    const original = inspectReview(review, { drawing, at, repo: at ? drawing : undefined });
    if (!original.report.passed) report.fail('fixes', `the supplied review failed: ${original.report.fails[0]?.message}`);
    if (original.candidate !== candidate) report.fail('scope', 'fix brief candidate differs from the reviewed commit');
    const reviewed = new Map(original.findings.map((finding) => [finding.id, finding]));
    for (const finding of findings) {
      const source = reviewed.get(finding.id);
      if (!source) report.fail('fixes', `${finding.id} is not a finding of the review`);
      else if (finding.verdict === 'fix' && source.verdict !== 'fix') report.fail('fixes', `${finding.id} is a note in the review; notes never start a fix`);
      else if (finding.verdict !== source.verdict) report.fail('fixes', `${finding.id} is ${source.verdict} in the review and ${finding.verdict} here`);
      else if (lines.get(finding.id) !== original.lines.get(finding.id)) report.fail('fixes', `${finding.id} changed. Copy its entire line from the review.`);
    }
    const dropped = [...reviewed.keys()].filter((id) => !findings.some((finding) => finding.id === id));
    if (dropped.length) report.fail('fixes', `the brief carries every finding's disposition; missing ${listed(dropped)}`);
  } else {
    report.note('scope', 'brief only. Supply --review to compare the candidate and every finding before dispatch.');
    if (drawing) resolveDrawn(findings, report, drawing, 'fixes');
  }
  if (report.passed) report.ok('fixes', `${plural(fixes.length, 'fix')} to build, ${plural(findings.length - fixes.length, 'note')} carried, scope boundary present`);
  return report;
}
