// Gate 1: is this drawing folder complete, true against its pinned base, buildable in lanes that do not
// collide, and fit for the owner to approve? One report, one receipt line.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkBlueprint } from './blueprint.ts';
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
export function stepIds(flows: string | null): { ids: Set<string>; prefixes: string[] } {
  const ids = new Set<string>();
  for (const line of withoutFences(flows ?? '').split('\n')) {
    const id = line.match(/^\s*(?:#{1,6}\s+|\|\s*|[-*]\s+|\d+[.)]\s+)(?:\*\*|`)?([A-Z]{2,5}-\d+[a-z]?)\b/)?.[1];
    if (id) ids.add(id);
  }
  return { ids, prefixes: [...new Set([...ids].map((id) => id.split('-')[0] ?? ''))] };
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
  const reasons = new Map<string, string[]>();
  for (const problem of problems) reasons.set(problem.reason, [...(reasons.get(problem.reason) ?? []), problem.id]);
  for (const [reason, ids] of reasons) report.fail('probes', `${listed(ids, 3)}: ${reason}`);
  const wrong = results.filter((result) => !result.matches);
  for (const result of wrong) report.fail('probes', `${result.id} ${result.actual} (expected ${result.expect}) ${result.path}`);
  // A control changes one thing in a projection that passes. On one that already fails it would prove nothing.
  const sound = !wrong.length && !problems.length && !parsed.problems.length && !lock;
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

function checkBoard(drawing: Drawing, boardDir: string, report: Report): number | null {
  const dir = resolve(boardDir);
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'state.json');
  if (!existsSync(configPath)) {
    report.fail('board', `no config.json in Progress Board ${dir}`);
    return null;
  }
  let config: { port?: unknown; blueprints?: { slug?: string; dir?: string }[] };
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    report.fail('board', `config.json in ${dir} is not valid JSON`);
    return null;
  }
  const port = typeof config.port === 'number' && Number.isInteger(config.port) && config.port > 0 ? config.port : null;
  if (!port) report.fail('board', `config.json in ${dir} has no valid port`);

  const expectedIndex = drawing.bytes('index.html');
  const mounts = Array.isArray(config.blueprints) ? config.blueprints : [];
  const matchedMount = mounts.find((mount) => {
    if (!mount?.dir || !expectedIndex) return false;
    const mountedIndex = join(dir, mount.dir, 'index.html');
    return existsSync(mountedIndex) && readFileSync(mountedIndex).equals(expectedIndex);
  });
  if (!matchedMount) {
    report.fail('board', `no blueprint in ${dir}/config.json matches this drawing's index.html; mount the drawing in the Progress Board`);
  }

  if (!existsSync(statePath)) {
    report.fail('board', `no state.json in Progress Board ${dir}`);
  } else {
    try {
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as { needs_owner?: unknown[] };
      if (!Array.isArray(state.needs_owner) || state.needs_owner.length === 0) {
        report.fail('board', `Progress Board ${dir} has no needs_owner decision card for the Gate 1 stop`);
      }
    } catch {
      report.fail('board', `state.json in ${dir} is not valid JSON`);
    }
  }

  const viewedPath = join(dir, '.last-viewed.json');
  let viewedOk = false;
  if (existsSync(viewedPath)) {
    try {
      const viewed = JSON.parse(readFileSync(viewedPath, 'utf8')) as { opened_at?: unknown };
      viewedOk = typeof viewed.opened_at === 'string' && !Number.isNaN(Date.parse(viewed.opened_at));
    } catch {
      viewedOk = false;
    }
  }
  if (!viewedOk) {
    const targetPort = port ?? 4718;
    report.fail('board', `Progress Board at http://127.0.0.1:${targetPort}/ has not been opened in preview yet — call preview_open(target: { kind: "environment-port", port: ${targetPort} }, open: true) first`);
  }

  if (port && matchedMount && viewedOk && !report.fails.some((entry) => entry.area === 'board')) {
    report.ok('board', `Progress Board on port ${port} mounts "${matchedMount.slug ?? matchedMount.dir}", holds a Gate 1 decision card, and was opened in preview`);
  }
  return port;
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
  else if (steps.ids.size) report.ok('flows', `${plural(steps.ids.size, 'step')} with stable IDs (${steps.prefixes.join(', ')})`);

  // A file with open slots is not checked further: its other failures would only repeat that it is unfinished.
  const slotted = (name: string) => unfilled(drawing.text(name) ?? '').length > 0;
  const plan = slotted('plan.json') ? null : checkPlan(drawing, report, steps.ids);
  const base = baseOption ? (root && resolveCommit(root, baseOption)) ?? baseOption : plan?.base ?? null;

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
