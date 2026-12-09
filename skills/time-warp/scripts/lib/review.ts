// Gate 3: the whole-design review and the one fix brief it may produce. The weighing rule itself lives in
// the global weigh-findings rule. This file checks only that each finding carries it, in one shape:
//
//   - F01 · code · <path> / <likelihood> / <cost> -> fix · drawn: <step>
//
// cause is code, trace, rig or question. Only a code finding can be a fix. A line weigh.ts printed keeps its
// `(<location> — <title>)` after the verdict, once the reviewer adds the ID and cause in front.

import { readFileSync } from 'node:fs';
import { stepIds } from './gate1.ts';
import { isAncestor, openDrawing, realPath, repoRoot, resolveCommit, SHA } from './git.ts';
import { fields, withoutFences } from './markdown.ts';
import { listed, plural, Report, UsageError } from './report.ts';

const FINDING = /^\s*[-*]\s+\**([A-Z]{1,3}\d+)\**\s*[·|]\s*\**(\w+)\**\s*[·|]\s*(.+?)\s*(?:->|→)\s*\**([a-z_ ]+?)\**\s*(?:\((.*?)\)\s*)?(?:[·|]\s*(.*))?$/;
// A weighed bullet with no `ID · cause ·` in front, as weigh.ts prints it before the reviewer labels it.
const UNLABELLED = /^\s*[-*]\s+.+?\s\/\s.+?(?:->|→)\s*\**(?:fix|note)\b/i;
const CAUSES = ['code', 'trace', 'rig', 'question'];
const LIKELIHOODS = /^(?:every run|some runs|only after\s+\S)/i;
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

/** Finding lines, the lines that name a finding without weighing it, and the finding IDs that have a section. */
export function parseFindings(text: string): { findings: Finding[]; malformed: string[]; headed: Set<string> } {
  const findings: Finding[] = [];
  const malformed: string[] = [];
  const headed = new Set<string>();
  for (const line of withoutFences(text).split('\n')) {
    const heading = line.match(/^#{2,5}\s+\**([A-Z]{1,3}\d+)\b/)?.[1];
    if (heading) headed.add(heading);
    const [, id, cause, weighing, verdict, , tail] = line.match(FINDING) ?? [];
    if (id && cause && weighing && verdict) {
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
  return { findings, malformed, headed };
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
    if (!finding.likelihood || !finding.cost) {
      report.fail(area, `${id}: unweighed. Write path / likelihood / cost before the arrow.`);
      continue;
    }
    if (!LIKELIHOODS.test(finding.likelihood)) report.fail(area, `${id}: likelihood is ${JSON.stringify(finding.likelihood.slice(0, 40))}; say every run, some runs, or only after <the unusual event>`);
    if (finding.verdict !== 'fix') continue;
    if (/^(?:none|no (?:concrete )?path|n\/a|unknown|\?+|-+)\.?$/i.test(finding.path)) report.fail(area, `${id}: a finding with no concrete path is a note, not a fix`);
    if (finding.cause !== 'code' && CAUSES.includes(finding.cause)) report.fail(area, `${id}: a ${finding.cause} finding is a note routed to the ${finding.cause === 'question' ? 'owner\'s question list' : finding.cause}, never a code fix`);
    if (!finding.drawn) report.fail(area, `${id}: a fix names the drawn rule it restores (\`· drawn: <step or ruling>\`)`);
    if (/^only after\b/i.test(finding.likelihood)) report.note(area, `${id}: a rare path marked fix; confirm the cost is not cheap and visible`);
  }
}

function resolveDrawn(findings: Finding[], report: Report, drawingDir: string, area: string): void {
  const steps = stepIds(openDrawing(drawingDir).text('flows.md'));
  if (!steps.ids.size) return;
  const token = new RegExp(`\\b(?:${steps.prefixes.join('|')})-\\d+[a-z]?\\b`, 'g');
  for (const finding of findings.filter((item) => item.verdict === 'fix')) {
    const unknown = (finding.drawn.match(token) ?? []).filter((id) => !steps.ids.has(id));
    if (unknown.length) report.fail(area, `${finding.id}: cites ${listed(unknown)}, which flows.md does not define`);
  }
}

export function checkReview(file: string, { drawing, repo }: { drawing?: string; repo?: string } = {}): Report<ReviewFacts> {
  const text = read(file, 'review');
  const { findings, malformed, headed } = parseFindings(text);
  const fixes = findings.filter((finding) => finding.verdict === 'fix');
  const report = new Report<ReviewFacts>('check-review', file, { fix: fixes.length, note: findings.length - fixes.length });
  const head = fields(text);
  const commit = (key: string): string | null => {
    const value = (head.get(key) ?? '').replace(/`/g, '').trim().split(/\s/)[0] ?? '';
    return SHA.test(value) ? value : null;
  };

  for (const key of ['candidate', 'drawing_sha', 'diff_base']) {
    if (!commit(key)) report.fail('header', `- ${key}: <40-hex commit> is required${key === 'diff_base' ? ' (the merge base, so main\'s later work is not read as this batch\'s)' : ''}`);
  }
  const verdict = (head.get('verdict') ?? '').replace(/[`*]/g, '').trim().toLowerCase().split(/\s/)[0] ?? '';
  if (!['clean', 'changes'].includes(verdict)) report.fail('header', '- verdict: clean or changes is required');

  weigh(findings, malformed, report, 'findings');
  const unweighed = [...headed].filter((id) => !findings.some((finding) => finding.id === id));
  if (unweighed.length) report.fail('findings', `${listed(unweighed)} ${unweighed.length === 1 ? 'has' : 'have'} a section but no weighed line`);
  if (verdict === 'clean' && fixes.length) report.fail('header', `verdict is clean but ${plural(fixes.length, 'finding')} ${fixes.length === 1 ? 'is' : 'are'} marked fix`);
  if (verdict === 'changes' && !fixes.length) report.fail('header', 'verdict is changes but no finding is marked fix; notes never start a fix round');
  if (drawing) resolveDrawn(findings, report, drawing, 'findings');

  const candidate = commit('candidate');
  const diffBase = commit('diff_base');
  if (repo && candidate && diffBase) {
    const root = repoRoot(realPath(repo));
    if (!root || !resolveCommit(root, candidate)) report.fail('header', 'the candidate commit is not in this checkout');
    else if (!isAncestor(root, diffBase, candidate)) report.fail('header', 'diff_base is not an ancestor of the candidate, so it is not the merge base');
  }
  if (report.passed) report.ok('findings', `${plural(findings.length, 'finding')} weighed: ${fixes.length} fix, ${findings.length - fixes.length} note`);
  return report;
}

export function checkFix(file: string, { review, drawing }: { review?: string; drawing?: string } = {}): Report<ReviewFacts> {
  const text = read(file, 'fix brief');
  const { findings, malformed } = parseFindings(text);
  const fixes = findings.filter((finding) => finding.verdict === 'fix');
  const report = new Report<ReviewFacts>('check-fix', file, { fix: fixes.length, note: findings.length - fixes.length });

  const forbidden = withoutFences(text).match(/^\s*(?:[-*]\s+)?\**FORBIDDEN\**\s*[:—-]\s*(.+)$/m)?.[1];
  if (forbidden === undefined) report.fail('scope', 'no FORBIDDEN line: the fix brief carries the scope boundary');
  else {
    const missing = BOUNDARY.filter((word) => !new RegExp(`\\b${word}`, 'i').test(forbidden));
    if (missing.length) report.fail('scope', `the FORBIDDEN line must rule out a new saved field, flag, guard, retry and halt the drawing does not name (missing ${listed(missing)})`);
  }
  const round = Number(fields(text).get('round')?.match(/\d+/)?.[0]);
  if (!Number.isInteger(round) || round < 1) report.fail('scope', '- round: <number> is required');
  else if (round >= 3) report.fail('scope', `round ${round} on this batch: stop patching and question the premise with the owner`);
  else if (round === 2) report.note('scope', 'second fix round; the batch plans one');

  weigh(findings, malformed, report, 'fixes');
  if (!fixes.length) report.fail('fixes', 'no finding is marked fix, so there is nothing to dispatch');
  if (drawing) resolveDrawn(findings, report, drawing, 'fixes');

  if (review) {
    const reviewed = new Map(parseFindings(read(review, 'review')).findings.map((finding) => [finding.id, finding]));
    for (const finding of findings) {
      const source = reviewed.get(finding.id);
      if (!source) report.fail('fixes', `${finding.id} is not a finding of the review`);
      else if (finding.verdict === 'fix' && source.verdict !== 'fix') report.fail('fixes', `${finding.id} is a note in the review; notes never start a fix`);
      else if (finding.verdict !== source.verdict) report.fail('fixes', `${finding.id} is ${source.verdict} in the review and ${finding.verdict} here`);
    }
    const dropped = [...reviewed.keys()].filter((id) => !findings.some((finding) => finding.id === id));
    if (dropped.length) report.fail('fixes', `the brief carries every finding's disposition; missing ${listed(dropped)}`);
  }
  if (report.passed) report.ok('fixes', `${plural(fixes.length, 'fix')} to build, ${plural(findings.length - fixes.length, 'note')} carried, scope boundary present`);
  return report;
}
