// The build plan. plan.json lists each slice with its lane, the drawn steps it makes real, the files it
// writes and the slices it waits for. These checks keep lanes from colliding before any builder starts.

import { changedFiles, defaultBranchHead, isAncestor, resolveCommit, SHA, tree } from './git.ts';
import type { Drawing } from './git.ts';
import { listed, plural } from './report.ts';
import type { Report } from './report.ts';

export interface Slice {
  title: string;
  lane: string;
  steps: string[];
  files: string[];
  depends_on: string[];
}

export interface Plan {
  base: string;
  slices: Slice[];
}

export interface Lane {
  lane: string;
  slices: Slice[];
  waits_for: { lane: string; title: string }[];
}

export interface PlanFacts {
  base: string | null;
  slices: Slice[];
  lanes: number;
  schedule: Lane[];
}

const PLAN_KEYS = ['base', 'slices'];
const SLICE_KEYS = ['title', 'lane', 'steps', 'files', 'depends_on'];
const LANE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const isText = (value: unknown): value is string => typeof value === 'string' && /\S/.test(value);
const isMap = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const textList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const quote = (titles: string[]): string => listed(titles.map((title) => JSON.stringify(title)));

export function isRelativePath(path: string): boolean {
  return !path.includes('\\') && !path.includes('\0') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function findCycle(graph: Map<string, string[]>): string[] | null {
  const state = new Map<string, 'open' | 'done'>();
  const walk = (node: string, trail: string[]): string[] | null => {
    state.set(node, 'open');
    for (const parent of graph.get(node) ?? []) {
      if (state.get(parent) === 'open') return [...trail.slice(trail.indexOf(parent)), parent];
      if (!state.has(parent)) {
        const found = walk(parent, [...trail, parent]);
        if (found) return found;
      }
    }
    state.set(node, 'done');
    return null;
  };
  for (const node of graph.keys()) {
    if (!state.has(node)) {
      const found = walk(node, [node]);
      if (found) return found;
    }
  }
  return null;
}

/** The plan as typed data, or the shape problems that keep it from being read. */
export function readPlan(value: unknown): { plan: Plan; problems: [] } | { plan: null; problems: string[] } {
  if (!isMap(value)) return { plan: null, problems: ['the plan must be a JSON object with base and slices'] };
  const problems: string[] = [];
  const unknown = Object.keys(value).filter((key) => !PLAN_KEYS.includes(key));
  if (unknown.length) problems.push(`unknown key ${listed(unknown)} (the plan takes ${PLAN_KEYS.join(' and ')})`);
  const base = typeof value.base === 'string' && SHA.test(value.base) ? value.base : null;
  if (!base) problems.push('base must be the full 40-hex commit the lanes start from');
  if (!Array.isArray(value.slices) || !value.slices.length) return { plan: null, problems: [...problems, 'slices needs at least one slice'] };

  const slices: Slice[] = [];
  value.slices.forEach((slice: unknown, index: number) => {
    if (!isMap(slice)) {
      problems.push(`slice ${index + 1}: must be an object`);
      return;
    }
    const { title, lane, steps, files, depends_on: waits = [] } = slice;
    const name = isText(title) ? JSON.stringify(title) : `slice ${index + 1}`;
    const extra = Object.keys(slice).filter((key) => !SLICE_KEYS.includes(key));
    if (extra.length) problems.push(`${name}: unknown key ${listed(extra)} (a slice takes ${SLICE_KEYS.join(', ')})`);
    if (!isText(title)) problems.push(`${name}: title must be text`);
    const laneValid = typeof lane === 'string' && LANE_ID.test(lane);
    if (!laneValid) problems.push(`${name}: lane must be a lowercase ID such as lane-a`);
    const stepsValid = textList(steps) && steps.length > 0;
    if (!stepsValid) problems.push(`${name}: steps lists at least one drawn step ID`);
    const filesValid = textList(files) && files.length > 0;
    if (!filesValid) problems.push(`${name}: files lists every path the slice writes, tests included`);
    const bad = filesValid ? files.filter((path) => !isRelativePath(path)) : [];
    if (bad.length) problems.push(`${name}: ${quote(bad)} must be checkout-relative, with no leading /, backslash, '.' or '..' part`);
    if (!textList(waits)) problems.push(`${name}: depends_on must be a list of slice titles`);
    if (isText(title) && laneValid && stepsValid && filesValid && textList(waits)) slices.push({ title, lane, steps, files, depends_on: waits });
  });
  return base && !problems.length ? { plan: { base, slices }, problems: [] } : { plan: null, problems };
}

/** The schedule shown to builders uses the same ordering and cross-lane waits as the cycle check. */
function checkLanes(slices: Slice[], report: Report): Lane[] {
  const laneOf = new Map(slices.map((slice) => [slice.title, slice.lane]));
  const waits = new Map(slices.map((slice) => [slice.title, new Set(slice.depends_on)]));
  const owners = new Map<string, string>();
  const spellings = new Map<string, string>();
  for (const slice of slices) {
    for (const path of slice.files) {
      const owner = owners.get(path) ?? slice.lane;
      owners.set(path, owner);
      if (owner !== slice.lane) report.fail('plan', `${path} is written by both lane ${owner} and lane ${slice.lane}. Give it to one lane, or put both slices in one lane.`);
      // Worktrees on a Mac fold case, so two spellings are one file.
      const folded = path.normalize('NFC').toLowerCase();
      const spelling = spellings.get(folded) ?? path;
      spellings.set(folded, spelling);
      if (spelling !== path) report.fail('plan', `${path} and ${spelling} are the same file on a case-insensitive disk`);
    }
  }

  const schedule: Lane[] = [];
  for (const [lane, ordered] of Map.groupBy(slices, (slice) => slice.lane)) {
    const titles = ordered.map((slice) => slice.title);
    const earlier = new Set<string>();
    const upstream = new Map<string, string>();
    for (const title of titles) {
      const parents = [...(waits.get(title) ?? [])];
      const late = parents.filter((parent) => laneOf.get(parent) === lane && !earlier.has(parent));
      if (late.length) report.fail('plan', `Lane ${lane}: ${JSON.stringify(title)} must come after ${quote(late)}. A lane builds its slices in the order listed.`);
      for (const parent of parents) {
        const producer = laneOf.get(parent);
        if (producer && producer !== lane) upstream.set(parent, producer);
      }
      earlier.add(title);
    }
    schedule.push({ lane, slices: ordered, waits_for: [...upstream].map(([title, producer]) => ({ lane: producer, title })) });
    // A lane starts from the finished commit of everything it waits for in other lanes, then runs in order.
    titles.forEach((title, position) => {
      const before = position === 0 ? upstream.keys() : [titles[position - 1] ?? title];
      for (const parent of before) waits.get(title)?.add(parent);
    });
  }
  const cycle = findCycle(new Map([...waits].map(([title, parents]) => [title, [...parents].sort()])));
  if (cycle) report.fail('plan', `Lanes wait on each other: ${cycle.map((title) => JSON.stringify(title)).join(' -> ')}. A lane starts from the finished commit of every slice it waits for in another lane, so move a slice or split a lane.`);
  return schedule;
}

/** Where the default branch stands against the pinned base. A moved file means the keep-or-drop table is stale for it. */
function checkBase(root: string, base: string, files: Set<string>, report: Report): void {
  const baseTree = resolveCommit(root, base) ? tree(root, base) : null;
  if (!baseTree) {
    report.fail('plan', `base ${base.slice(0, 12)} is not in this checkout; fetch it`);
    return;
  }
  for (const path of files) {
    const kind = baseTree.get(path) ?? 'absent';
    if (kind !== 'file' && kind !== 'absent') report.fail('plan', `${path} is a ${kind} at the base; files lists exact files`);
  }
  const head = defaultBranchHead(root);
  if (!head || head.sha === base) return;
  if (!isAncestor(root, base, head.sha)) {
    report.note('plan', `base ${base.slice(0, 12)} is not on ${head.ref}; if it is another batch's commit, retest against ${head.ref} before integration`);
    return;
  }
  const moved = (changedFiles(root, base, head.sha) ?? []).filter((path) => files.has(path));
  if (moved.length) report.note('plan', `${head.ref} changed ${plural(moved.length, 'file')} this plan writes since the base (${listed(moved, 4)}); before dispatch, move the base to ${head.sha.slice(0, 12)} and reconcile`);
}

/** Checks plan.json against the step IDs flows.md defines. */
export function checkPlan(drawing: Drawing, report: Report, steps: Set<string>): PlanFacts {
  const facts: PlanFacts = { base: null, slices: [], lanes: 0, schedule: [] };
  const text = drawing.text('plan.json');
  if (text === null) {
    report.fail('plan', 'plan.json is missing: list each slice with its lane, steps, files and what it waits for');
    return facts;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    report.fail('plan', `plan.json: not valid JSON (${error instanceof Error ? error.message : error})`);
    return facts;
  }
  const before = report.fails.length;
  const { plan, problems } = readPlan(value);
  for (const problem of problems) report.fail('plan', `plan.json: ${problem}`);
  if (isMap(value) && typeof value.base === 'string' && SHA.test(value.base)) facts.base = value.base;
  if (!plan) return facts;

  const { slices } = plan;
  facts.slices = slices;
  const titles = slices.map((slice) => slice.title);
  const twice = [...new Set(titles.filter((title, index) => titles.indexOf(title) !== index))];
  if (twice.length) {
    report.fail('plan', `slice titles repeat: ${quote(twice)}`);
    return facts;
  }

  if (steps.size) {
    const cited = new Set(slices.flatMap((slice) => slice.steps));
    for (const slice of slices) {
      const unknown = slice.steps.filter((id) => !steps.has(id));
      if (unknown.length) report.fail('plan', `${JSON.stringify(slice.title)} cites ${listed(unknown)}, which flows.md does not define`);
    }
    const uncited = [...steps].filter((id) => !cited.has(id));
    if (uncited.length) report.note('plan', `${plural(uncited.length, 'drawn step')} in no slice (${listed(uncited, 8)}); confirm the base already has ${uncited.length === 1 ? 'it' : 'them'}`);
  }

  for (const slice of slices) {
    const unknown = slice.depends_on.filter((title) => title === slice.title || !titles.includes(title));
    if (unknown.length) report.fail('plan', `${JSON.stringify(slice.title)} waits for ${quote(unknown)}, which is not another slice of this plan`);
  }
  const cycle = findCycle(new Map(slices.map((slice) => [slice.title, slice.depends_on.filter((title) => titles.includes(title))])));
  if (cycle) report.fail('plan', `Slices wait on each other: ${cycle.map((title) => JSON.stringify(title)).join(' -> ')}`);
  if (report.fails.length > before) return facts;

  facts.schedule = checkLanes(slices, report);
  facts.lanes = facts.schedule.length;
  if (drawing.root) checkBase(drawing.root, plan.base, new Set(slices.flatMap((slice) => slice.files)), report);
  if (report.fails.length === before) {
    report.ok('plan', `${plural(slices.length, 'slice')} in ${plural(facts.lanes, 'lane')}: one lane per file, dependencies in order, every step drawn`);
  }
  return facts;
}
