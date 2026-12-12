// Gate 1: is this drawing folder complete, true against its pinned base, buildable in lanes that do not
// collide, and fit for the owner to approve? One report, one receipt line.

import { createHash } from 'node:crypto';
import { checkBoard } from './board.ts';
import { checkBlueprint, previewValues } from './blueprint.ts';
import { git, openDrawing, resolveCommit, uncommitted } from './git.ts';
import type { Drawing } from './git.ts';
import { hasContent, section, tableRows, unfilled, withoutFences } from './markdown.ts';
import { checkPlan } from './plan.ts';
import { checkPrivacy, readMarkers } from './privacy.ts';
import { evaluate, isWeak, lockProblem, negativeControls, newCache, parseProbes } from './probes.ts';
import type { ProbeContext } from './probes.ts';
import { listed, plural, Report } from './report.ts';

export const PROSE = ['README.md', 'flows.md', 'current-state.md', 'questions.md', 'decisions.md', 'glossary.md', 'verification.md'];
const SLOT_FILES = /\.(?:md|json|html|mmd)$/;

export interface Gate1Facts {
  /** The drawing commit, or `working tree`. */
  drawing: string;
  base: string | null;
  probes: number;
  controls: string;
  slices: number;
  lanes: number;
  open_questions: number;
  prose_kb: number;
  /** A digest of every file in the folder. */
  tree: string;
  receipt: string;
}

export interface Gate1Options {
  at?: string;
  base?: string;
  /** Checkouts for probe rows of other repositories, by repo label. */
  repos?: Map<string, string>;
  markersFile?: string;
  /** Progress Board directory to verify mounted blueprint, decision card, and drawer open proof. */
  board?: string;
}

/** Step IDs a drawing defines: `XX-1` at the start of a heading, a table row or a list entry in flows.md. */
export function stepIds(flows: string | null): { ids: Set<string>; prefixes: string[]; duplicates: string[] } {
  const ids = new Set<string>();
  const definitions = new Set<string>();
  const duplicates = new Set<string>();
  for (const line of withoutFences(flows ?? '').split('\n')) {
    const id = line.match(/^\s*(?:#{1,6}\s+|\|\s*|[-*]\s+|\d+[.)]\s+)(?:\*\*|`)?([A-Z]{2,5}-\d+[a-z]?)\b/)?.[1];
    if (!id) continue;
    // A summary table can index the detailed headings. Two definitions in either form are ambiguous.
    const form = line.trimStart()[0];
    const key = `${form === '#' || form === '|' ? form : 'list'}:${id}`;
    if (definitions.has(key)) duplicates.add(id);
    definitions.add(key);
    ids.add(id);
  }
  return { ids, duplicates: [...duplicates], prefixes: [...new Set([...ids].map((id) => id.split('-')[0] ?? ''))] };
}

// Numbered checkpoints bind a specific case to its trace row. Older descriptions still require step coverage.
export function scenarioCheckpoints(drawing: Drawing, steps: Set<string>, report: Report) {
  const checkpoints: { name: string; steps: string[]; row?: string; preview?: string }[] = [];
  const examples = previewValues(drawing.text('index.html') ?? '');
  const seen = new Set<string>();
  for (const { header, cells } of tableRows(drawing.text('verification.md') ?? '')) {
    const label = header.findIndex((name) => /^checkpoint$/i.test(name));
    const at = header.findIndex((name) => /^steps?$/i.test(name));
    if (label < 0 || at < 0) continue;
    const name = (cells[label] ?? '').replace(/[`*]/g, '').trim();
    const row = /^S\d+[a-z]?$/.test(name) ? name : undefined;
    const ids = cells[at]?.match(/\b[A-Z]{2,5}-\d+[a-z]?\b/g) ?? [];
    const unknown = ids.filter((id) => !steps.has(id));
    if (!name || !ids.length) report.fail('checkpoints', `verification.md: checkpoint “${name}” needs a name and a drawn step ID`);
    if (unknown.length) report.fail('checkpoints', `${name}: flows.md does not define ${listed(unknown)}`);
    if (row && seen.has(row)) report.fail('checkpoints', `verification.md repeats checkpoint ${row}`);
    seen.add(name);
    const preview = cells[header.findIndex((key) => /^preview text$/i.test(key))]?.replace(/\s+/g, ' ').trim();
    if (preview) {
      const values = examples.get(name) ?? [];
      if (!row || values.length !== 1 || values[0] !== preview) {
        report.fail('checkpoints', `${name}: expected “${preview}” in one <span data-checkpoint="${name}"> in index.html, found ${values.length ? values.join(', ') : 'none'}`);
      }
    }
    checkpoints.push({ name, steps: ids, row, preview });
  }
  if (!checkpoints.length) report.note('checkpoints', 'no Checkpoint and Step table in verification.md. Scenario coverage needs manual review');
  return checkpoints;
}

function checkFiles(drawing: Drawing, report: Report): void {
  const before = report.fails.length;
  for (const name of PROSE) {
    const text = drawing.text(name);
    if (text === null) report.fail('files', `${name} is missing`);
    else if (!hasContent(text)) report.fail('files', `${name} holds no content yet`);
  }
  const slots = drawing.names().filter((name) => SLOT_FILES.test(name)).flatMap((name) => {
    const open = unfilled(drawing.text(name) ?? '');
    return open.length ? [`${name} (${open.length})`] : [];
  });
  if (slots.length) report.fail('files', `unfilled template slots in ${listed(slots)}`);
  if (report.fails.length === before) report.ok('files', `${plural(PROSE.length, 'drawing page')} present and filled`);
}

export interface ProbeFacts {
  probes: number;
  controls: number;
  pinned: string | null;
}

/** Runs the Keep or drop check, the probe table and, when the projection passes, its three negative controls. */
export function checkProbes(drawing: Drawing, report: Report, { base, repos }: { base: string | null; repos: Map<string, string> }): ProbeFacts | null {
  const text = drawing.text('current-state.md');
  if (text === null) return null;

  const keepOrDrop = section(text, /^keep[- ]or[- ]drop\b/i);
  if (!keepOrDrop) report.fail('base', 'current-state.md has no "Keep or drop" section');
  else if (!tableRows(keepOrDrop.body).length) report.fail('base', 'the Keep or drop table has no rows');

  const parsed = parseProbes(text);
  if (parsed.error) {
    report.fail('probes', parsed.error);
    return null;
  }
  for (const problem of parsed.problems) report.fail('probes', problem);
  const lock = lockProblem(parsed);
  if (lock) report.fail('probes', lock);
  if (!parsed.rows.length) return null;

  const context: ProbeContext = { base, cache: newCache(), rootFor: (label) => repos.get(label) ?? repos.get('*') ?? null };
  const { results, problems } = evaluate(parsed, context);
  const conflicting = parsed.rows.filter(({ repo }) => {
    const pin = parsed.pins.get(repo) ?? parsed.pins.get('*');
    return drawing.at && base && pin && context.rootFor(repo) === drawing.root && pin !== base;
  });
  if (conflicting.length) report.fail('base', `current-state.md pins ${listed(conflicting.map((row) => row.id), 3)} in this checkout to a different commit than plan.json. Reconcile the inventory with the plan base.`);
  const reasons = new Map<string, string[]>();
  for (const problem of problems) reasons.set(problem.reason, [...(reasons.get(problem.reason) ?? []), problem.id]);
  for (const [reason, ids] of reasons) report.fail('probes', `${listed(ids, 3)}: ${reason}`);
  const wrong = results.filter((result) => !result.matches);
  for (const result of wrong) report.fail('probes', `${result.id} ${result.actual} (expected ${result.expect}) ${result.path}`);
  // A control changes one thing in a projection that passes. On one that already fails it would prove nothing.
  const sound = !conflicting.length && !wrong.length && !problems.length && !parsed.problems.length && !lock;
  if (sound) {
    const commits = [...new Set(results.map((result) => result.commit.slice(0, 12)))];
    report.ok('probes', `${results.length}/${parsed.rows.length} probes match ${commits.join(', ')}`);
  }
  const weak = parsed.rows.filter((row) => isWeak(row.pattern)).map((row) => row.id);
  if (weak.length) report.note('probes', `${listed(weak)}: the regex is too short to prove much`);
  if (!parsed.rows.some((row) => row.expect === 'absent')) report.note('probes', 'no absent probe, so nothing shows the new units are missing at the base');

  const controls = sound ? negativeControls(text, context) : [];
  const missed = controls.filter((control) => !control.caught);
  for (const control of missed) report.fail('controls', `negative control "${control.name}" on ${control.target} was not caught (saw: ${control.saw})`);
  if (sound && !missed.length) report.ok('controls', `3/3 negative controls fail as designed (${controls.map((control) => `${control.name}: ${control.target}`).join(' · ')})`);
  return { probes: parsed.rows.length, controls: controls.length - missed.length, pinned: results[0]?.commit ?? null };
}

export function checkGate1(dir: string, { at, base: baseOption, repos: repoOptions = new Map(), markersFile, board }: Gate1Options = {}): Report<Gate1Facts> {
  const drawing = openDrawing(dir, at);
  const { root } = drawing;
  const report = new Report<Gate1Facts>('check-gate1', drawing.label, {
    drawing: drawing.at ?? 'working tree', base: null, probes: 0, controls: '0/3', slices: 0, lanes: 0, open_questions: 0, prose_kb: 0, tree: treeDigest(drawing), receipt: '',
  });
  const { facts } = report;

  checkFiles(drawing, report);
  const steps = stepIds(drawing.text('flows.md'));
  if (drawing.has('flows.md') && !steps.ids.size) report.fail('flows', 'flows.md defines no stable step IDs (start a heading, table row or list entry with an ID such as TR-1)');
  else if (steps.duplicates.length) report.fail('flows', `step IDs repeat in flows.md: ${listed(steps.duplicates)}`);
  else if (steps.ids.size) report.ok('flows', `${plural(steps.ids.size, 'step')} with stable IDs (${steps.prefixes.join(', ')})`);

  // A file with open slots is not checked further: its other failures would only repeat that it is unfinished.
  const slotted = (name: string) => unfilled(drawing.text(name) ?? '').length > 0;
  if (!slotted('verification.md') && steps.ids.size) scenarioCheckpoints(drawing, steps.ids, report);
  const plan = slotted('plan.json') ? null : checkPlan(drawing, report, steps.ids);
  const requested = baseOption ? (root && resolveCommit(root, baseOption)) ?? baseOption : null;
  if (drawing.at && plan?.base && requested && requested !== plan.base) {
    report.fail('base', '--base differs from plan.json at the drawing commit. Omit --base or update the plan and its inventory together.');
  }
  const base = drawing.at && plan?.base ? plan.base : requested ?? plan?.base ?? null;
  const repos = new Map(repoOptions);
  if (!repos.has('*') && root) repos.set('*', root);
  const probes = slotted('current-state.md') ? null : checkProbes(drawing, report, { base, repos });

  checkBlueprint(drawing, report, steps.prefixes);
  checkPrivacy(drawing, report, readMarkers(markersFile));
  const boardPort = board ? checkBoard(drawing, board, report) : null;

  const dirty = uncommitted(drawing);
  if (dirty.length) report.note('commit', `${plural(dirty.length, 'file')} not yet committed; commit, then rerun with --at <commit> to check what the builders will read`);
  if (root && drawing.at) {
    const remote = git(root, ['branch', '-r', '--contains', drawing.at]);
    if (remote.status !== 0 || !remote.stdout.trim()) report.note('commit', 'no remote branch holds the drawing commit; push it before dispatching');
  }

  facts.base = base ?? probes?.pinned ?? null;
  facts.probes = probes?.probes ?? 0;
  facts.controls = `${probes?.controls ?? 0}/3`;
  facts.slices = plan?.slices.length ?? 0;
  facts.lanes = plan?.lanes ?? 0;
  facts.open_questions = tableRows(drawing.text('questions.md') ?? '').filter((row) => row.cells.some((cell) => /^\**open\b/i.test(cell))).length;
  facts.prose_kb = Math.round(PROSE.reduce((total, name) => total + (drawing.bytes(name)?.length ?? 0), 0) / 1024);
  facts.receipt = `GATE1 ${report.passed ? 'PASS' : 'FAIL'} drawing=${drawing.at?.slice(0, 12) ?? 'working tree'} base=${(facts.base ?? 'none').slice(0, 12)} probes=${facts.probes} controls=${facts.controls} slices=${facts.slices} lanes=${facts.lanes} open_questions=${facts.open_questions} tree=${facts.tree}${boardPort ? ` board=${boardPort}` : ''}`;
  return report;
}

/** One digest of every file in the folder, so a receipt names exactly the drawing it checked. */
export function treeDigest(drawing: Drawing): string {
  const digest = createHash('sha256');
  for (const name of drawing.names()) digest.update(name).update('\0').update(drawing.bytes(name) ?? '').update('\0');
  return digest.digest('hex').slice(0, 12);
}
