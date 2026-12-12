// Show the work that can start together and check the exact commit range a builder hands back.
import { stepIds } from './gate1.ts';
import { git, isAncestor, openDrawing, resolveCommit } from './git.ts';
import { unfilled } from './markdown.ts';
import { checkPlan } from './plan.ts';
import type { Lane } from './plan.ts';
import { listed, plural, Report, UsageError } from './report.ts';

interface LaneOptions {
  at?: string;
  lane?: string;
  from?: string;
  head?: string;
}

interface LaneFacts {
  drawing: string | null;
  base: string | null;
  schedule: Lane[];
  shared_steps: { step: string; lanes: string[] }[];
  scope: { lane: string; from: string; head: string; changed: string[]; outside: string[]; unused: string[] } | null;
}

/** Show all immediate starts first, then producers before consumers. Only explicit waits constrain dispatch. */
function dispatchOrder(schedule: Lane[]): Lane[] {
  const ordered = schedule.filter((item) => !item.waits_for.length);
  const waiting = new Map(schedule.filter((item) => item.waits_for.length).map((item) => [item.lane, item]));
  function add(name: string): void {
    const item = waiting.get(name);
    if (!item) return;
    waiting.delete(name);
    for (const parent of item.waits_for) add(parent.lane);
    ordered.push(item);
  }
  for (const name of waiting.keys()) add(name);
  return ordered;
}

function checkScope(report: Report<LaneFacts>, root: string, approved: string, name: string, start: string, end: string): void {
  const lane = report.facts.schedule.find((item) => item.lane === name);
  if (!lane) return report.fail('scope', `unknown lane ${name}. Choose ${listed(report.facts.schedule.map((item) => item.lane))}`);
  const from = resolveCommit(root, start);
  const head = resolveCommit(root, end);
  if (!from || !head) return report.fail('scope', `${!from ? '--from ' + start : '--head ' + end} is not a commit in this checkout`);
  if (!isAncestor(root, approved, from)) return report.fail('scope', '--from must include the approved drawing commit');
  if (!isAncestor(root, from, head)) return report.fail('scope', '--head must descend from --from');

  // Disable rename detection so moving a file checks both the deleted path and the new one.
  const diff = git(root, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', from, head, '--']);
  if (diff.status !== 0) return report.fail('scope', `could not compare lane commits: ${diff.stderr.trim()}`);
  const changed = new Set(diff.stdout.split('\0').filter(Boolean));
  const allowed = new Set(lane.slices.flatMap((slice) => slice.files));
  const outside = [...changed.difference(allowed)];
  const unused = [...allowed.difference(changed)];
  report.facts.scope = { lane: name, from, head, changed: [...changed], outside, unused };
  const range = `${name} ${from.slice(0, 12)}..${head.slice(0, 12)}`;
  if (outside.length) report.fail('scope', `${range} changed files outside its plan: ${listed(outside)}`);
  else report.ok('scope', `${range} changed ${plural(changed.size, 'file')} within its plan`);
  if (unused.length) report.note('scope', `planned files with no net change: ${listed(unused)}. Confirm the assigned work is covered`);
}

export function lanes(dir: string, { at, lane, from, head }: LaneOptions = {}): Report<LaneFacts> {
  const compare = [lane, from, head].some((flag) => flag !== undefined);
  if (compare && !(at && lane && from && head)) throw new UsageError('To check a lane, supply --at <approved> --lane <name> --from <start> --head <finished> together.');
  const drawing = openDrawing(dir, at);
  const report = new Report<LaneFacts>('lanes', drawing.label, { drawing: drawing.at, base: null, schedule: [], shared_steps: [], scope: null });
  const steps = stepIds(drawing.text('flows.md'));
  if (!steps.ids.size) report.fail('flows', 'flows.md defines no stable step IDs');
  if (steps.duplicates.length) report.fail('flows', `step IDs repeat: ${listed(steps.duplicates)}`);
  if (unfilled(drawing.text('plan.json') ?? '').length) report.fail('plan', 'fill the open slots in plan.json before scheduling lanes');
  const plan = checkPlan(drawing, report, steps.ids);
  if (!report.passed) return report;
  const { facts } = report;
  facts.base = plan.base;
  facts.schedule = dispatchOrder(plan.schedule);
  const owners = new Map<string, Set<string>>();
  for (const slice of plan.slices) {
    for (const step of slice.steps) {
      if (!owners.has(step)) owners.set(step, new Set());
      owners.get(step)?.add(slice.lane);
    }
  }
  for (const [step, names] of owners) if (names.size > 1) facts.shared_steps.push({ step, lanes: [...names] });

  if (lane && from && head && drawing.at && drawing.root) {
    checkScope(report, drawing.root, drawing.at, lane, from, head);
    return report;
  }
  for (const item of facts.schedule) {
    const titles = item.slices.map((slice) => slice.title).join(' → ');
    const waits = item.waits_for.map((parent) => `${parent.lane} “${parent.title}”`).join(', ');
    report.ok(waits ? 'after' : 'start', `${item.lane}${waits ? ' waits for ' + waits : ' has no prerequisites'} · ${titles}`);
  }
  for (const { step, lanes } of facts.shared_steps) report.note('handoff', `${step} spans ${lanes.join(', ')}. Check them together on the integrated build`);
  return report;
}
