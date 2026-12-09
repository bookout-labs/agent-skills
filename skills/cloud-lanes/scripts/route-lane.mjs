#!/usr/bin/env node
// Deterministic task-to-lane router and wave planner for /cloud-lanes.
// Zero dependencies. Pure planner: it never launches a job.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAgentToolsConfig } from '../../../bin/config.ts';

export const LANES = ['local-studio', 'claude-cloud', 'codex-cloud', 'dot-codex'];
export const CLOUD_LANES = ['claude-cloud', 'codex-cloud', 'dot-codex'];
export const KINDS = [
  'playwright', 'docker', 'postgres', 'browser', 'ui', 'migration', 'ops',
  'static', 'complexity', 'refactor', 'unit', 'docs',
];
const LOCAL_KINDS = new Set(['playwright', 'docker', 'postgres', 'browser', 'ui', 'migration', 'ops']);
const ROTATION = ['codex-cloud', 'claude-cloud', 'dot-codex'];
const BUILDER_FAMILY = { 'claude-cloud': 'claude', 'codex-cloud': 'codex', 'dot-codex': 'codex' };
const OTHER_FAMILY = { claude: 'codex', codex: 'claude' };

// Private settings ($AGENT_TOOLS_CONFIG or ~/.config/agent-tools.json): privatePathPatterns, slack.dotChannelId/dotMention.
const SETTINGS = loadAgentToolsConfig();
const escapeRe = (s) => s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PRIVATE_PATH = [
  ...SETTINGS.privatePathPatterns.map((dir) => new RegExp(`(^|/)${escapeRe(dir)}(/|$)`)),
  /(^|\/)\.env(?:$|[^/]*)/,
];
const DOT_CHANNEL = SETTINGS.slack.dotChannelId || '<SLACK_DM_CHANNEL>';
const DOT_MENTION = SETTINGS.slack.dotMention || '<DOT_MENTION>';
const LOCAL_PATH = [
  [/(^|\/)playwright\.config\.[cm]?[jt]s$/, 'Playwright config'],
  [/(^|\/)(e2e|playwright)(\/|$)/, 'Playwright/e2e suite'],
  [/(^|\/)(dockerfile(?:$|\.[^/]*)|[^/]*compose[^/]*\.ya?ml)$/, 'Docker file'],
  [/(^|\/)migrations?(\/|$)/, 'DB migration'],
  [/\.sql$/, 'SQL file'],
];
const FRONTEND_PATH = /(\.(tsx|jsx|css|scss|sass|less|html|vue|svelte)$)|((^|\/)(components|ui|styles)(\/|$))/;

export function normalizePath(p) {
  const cleaned = String(p).trim().toLowerCase().replace(/\\/g, '/');
  if (!cleaned) return '';
  return posix.normalize(cleaned).replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.';
}

export function pathsOverlap(a, b) {
  const x = normalizePath(a);
  const y = normalizePath(b);
  if (!x || !y || x === '.' || y === '.') return true;
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
}

function toFiles(files) {
  if (files == null) return [];
  const list = Array.isArray(files) ? files : String(files).split(',');
  return list.map((f) => String(f).trim()).filter(Boolean);
}

export function normalizeTask(raw, index) {
  if (!raw || typeof raw !== 'object') throw new Error(`task ${index + 1}: not an object`);
  const kind = String(raw.kind ?? '').toLowerCase();
  if (!KINDS.includes(kind)) {
    throw new Error(`task ${index + 1}: kind "${raw.kind}" is not one of ${KINDS.join('|')}`);
  }
  if (raw.builderFamily != null && !Object.hasOwn(OTHER_FAMILY, raw.builderFamily)) {
    throw new Error(`task ${index + 1}: builderFamily must be claude|codex`);
  }
  return {
    id: String(raw.id ?? `t${index + 1}`),
    title: String(raw.title ?? '').trim() || `task ${index + 1}`,
    kind,
    files: toFiles(raw.files),
    privateData: Boolean(raw.privateData),
    needsLocalDb: Boolean(raw.needsLocalDb),
    needsBrowser: Boolean(raw.needsBrowser),
    needsDocker: Boolean(raw.needsDocker),
    needsHostOps: Boolean(raw.needsHostOps),
    crossCutting: Boolean(raw.crossCutting),
    builderFamily: raw.builderFamily ?? null,
  };
}

// Returns { lane: 'local-studio' | null, cloudBlocked, reasons, affinity }.
export function classifyTask(task) {
  const reasons = [];
  let cloudBlocked = false;
  const paths = task.files.map(normalizePath);

  if (task.privateData) { cloudBlocked = true; reasons.push('private data flag'); }
  for (const p of paths) {
    if (PRIVATE_PATH.some((re) => re.test(p))) { cloudBlocked = true; reasons.push(`private path ${p}`); }
  }
  if (LOCAL_KINDS.has(task.kind)) reasons.push(`kind ${task.kind} needs the Studio`);
  if (task.needsLocalDb) reasons.push('needs local DB');
  if (task.needsBrowser) reasons.push('needs browser');
  if (task.needsDocker) reasons.push('needs Docker');
  if (task.needsHostOps) reasons.push('needs Studio host ops');
  for (const p of paths) {
    for (const [re, label] of LOCAL_PATH) if (re.test(p)) reasons.push(`${label} ${p}`);
  }
  if (reasons.length > 0) return { lane: 'local-studio', cloudBlocked, reasons, affinity: null };

  if (task.crossCutting) {
    return { lane: null, cloudBlocked, reasons: ['cross-cutting async chore'], affinity: { lane: 'dot-codex', strong: true } };
  }
  const frontend = paths.filter((p) => FRONTEND_PATH.test(p));
  if (frontend.length > 0 && frontend.length * 2 >= paths.length) {
    return { lane: null, cloudBlocked, reasons: ['front-end files (T21 Opus affinity)'], affinity: { lane: 'claude-cloud', strong: true } };
  }
  return { lane: null, cloudBlocked, reasons: [`${task.kind} task (T8/T21 Sol affinity)`], affinity: { lane: 'codex-cloud', strong: false } };
}

export function dispatchHint(lane, task, wave) {
  switch (lane) {
    case 'local-studio':
      return `Studio wave ${wave}: delegate_task isolation:"worktree" (pstack builder) for "${task.title}"`;
    case 'claude-cloud':
      return `claude --cloud "<self-contained brief: ${task.title}>" -n ${task.id}`;
    case 'codex-cloud':
      return `codex cloud exec --env <ENV_ID> --branch <batch-branch> "<self-contained brief: ${task.title}>"`;
    case 'dot-codex':
      return `Slack DM ${DOT_CHANNEL}: "${DOT_MENTION} [orch] <self-contained brief: ${task.title}>" (one Dot job at a time)`;
    default:
      throw new Error(`unknown lane ${lane}`);
  }
}

export function collectHint(lane) {
  switch (lane) {
    case 'local-studio':
      return 'delegate_task completion report -> PR URL + head SHA';
    case 'claude-cloud':
      return 'claude --teleport <session_id> (or open the PR the session pushed) -> gh pr view <url> --json headRefOid';
    case 'codex-cloud':
      return 'codex cloud status <TASK_ID> && codex cloud diff <TASK_ID> && codex cloud apply <TASK_ID> -> commit on a branch, open PR';
    case 'dot-codex':
      return 'slack_read_thread for "BUILT: PR <url> HEAD <sha>" -> gh pr view <url> --json headRefOid must equal <sha>';
    default:
      throw new Error(`unknown lane ${lane}`);
  }
}

function conflictsWith(task, placed) {
  if (task.files.length === 0 || placed.files.length === 0) return 'unscoped task runs alone in its wave';
  for (const a of task.files) {
    for (const b of placed.files) {
      if (pathsOverlap(a, b)) return `${normalizePath(a)} overlaps ${placed.id}:${normalizePath(b)}`;
    }
  }
  return null;
}

export function planRoutes(rawTasks, opts = {}) {
  const localSlots = opts.localSlots ?? 2;
  const cloudSlots = opts.cloudSlots ?? 3;
  const prefer = opts.prefer ?? null;
  if (!Number.isInteger(localSlots) || localSlots < 1) throw new Error('--local-slots must be a positive integer');
  if (!Number.isInteger(cloudSlots) || cloudSlots < 1) throw new Error('--cloud-slots must be a positive integer');
  if (prefer !== null && !CLOUD_LANES.includes(prefer)) {
    throw new Error(`--prefer must be one of ${CLOUD_LANES.join('|')}`);
  }
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) throw new Error('no tasks');

  const capacity = { 'local-studio': localSlots, 'claude-cloud': cloudSlots, 'codex-cloud': cloudSlots, 'dot-codex': 1 };
  const tasks = rawTasks.map(normalizeTask);
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.id)) throw new Error(`duplicate task id ${t.id}`);
    ids.add(t.id);
  }
  const classified = tasks.map((t) => ({ task: t, ...classifyTask(t) }));
  const cloudCount = classified.filter((c) => c.lane === null).length;
  const balanced = prefer === null && cloudCount >= 3;

  const waves = []; // waves[w] = [{ id, lane, files }]
  const deferrals = [];
  let rotation = 0;

  const earliestWave = (task, lane) => {
    const notes = [];
    for (let w = 0; ; w += 1) {
      const placed = waves[w] ?? [];
      const laneUsed = placed.filter((p) => p.lane === lane).length;
      if (laneUsed >= capacity[lane]) { notes.push(`wave ${w + 1}: ${lane} full`); continue; }
      const clash = placed.map((p) => conflictsWith(task, p)).find(Boolean);
      if (clash) { notes.push(`wave ${w + 1}: ${clash}`); continue; }
      return { wave: w, notes };
    }
  };

  const plan = classified.map(({ task, lane, cloudBlocked, reasons, affinity }) => {
    let chosen = lane;
    const why = [...reasons];
    if (chosen === null) {
      if (prefer) {
        chosen = prefer;
        why.push(`--prefer ${prefer}`);
      } else if (affinity.strong) {
        chosen = affinity.lane;
      } else if (balanced) {
        const order = ROTATION.map((_, i) => ROTATION[(rotation + i) % ROTATION.length]);
        let best = null;
        for (const candidate of order) {
          const { wave } = earliestWave(task, candidate);
          if (best === null || wave < best.wave) best = { lane: candidate, wave };
        }
        chosen = best.lane;
        rotation = (ROTATION.indexOf(chosen) + 1) % ROTATION.length;
        why.push(`balanced round-robin (${cloudCount} cloud tasks)`);
      } else {
        chosen = affinity.lane;
      }
    }
    const { wave, notes } = earliestWave(task, chosen);
    if (notes.length > 0) deferrals.push({ id: task.id, lane: chosen, wave: wave + 1, because: notes });
    (waves[wave] ??= []).push({ id: task.id, lane: chosen, files: task.files });
    const builderFamily = chosen === 'local-studio' ? (task.builderFamily ?? 'codex') : BUILDER_FAMILY[chosen];
    return {
      id: task.id,
      title: task.title,
      kind: task.kind,
      lane: chosen,
      wave: wave + 1,
      cloudBlocked,
      reasons: why,
      files: task.files,
      dispatch: dispatchHint(chosen, task, wave + 1),
      collect: collectHint(chosen),
      builderFamily,
      reviewerFamily: OTHER_FAMILY[builderFamily],
    };
  });

  const lanes = Object.fromEntries(LANES.map((l) => [l, plan.filter((p) => p.lane === l).map((p) => p.id)]));
  return {
    options: { localSlots, cloudSlots, dotSlots: 1, prefer, balanced },
    waves: waves.map((placed, i) => ({ wave: i + 1, tasks: placed.map((p) => `${p.id}@${p.lane}`) })),
    lanes,
    deferrals,
    plan,
  };
}

const USAGE = `usage:
  node route-lane.mjs --tasks <tasks.json> [--local-slots 2] [--cloud-slots 3] [--prefer claude-cloud|codex-cloud|dot-codex] [--json]
  node route-lane.mjs --title <text> --kind <${KINDS.join('|')}> [--files <csv>]
      [--private-data] [--needs-local-db] [--needs-browser] [--needs-docker] [--needs-host-ops] [--cross-cutting] [--json]`;

const BOOL_FLAGS = {
  '--private-data': 'privateData', '--needs-local-db': 'needsLocalDb', '--needs-browser': 'needsBrowser',
  '--needs-docker': 'needsDocker', '--needs-host-ops': 'needsHostOps', '--cross-cutting': 'crossCutting',
};
const VALUE_FLAGS = new Set(['--tasks', '--local-slots', '--cloud-slots', '--prefer', '--title', '--kind', '--files', '--id']);

export function parseArgs(argv) {
  const out = { json: false, single: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') { out.json = true; continue; }
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg in BOOL_FLAGS) { out.single[BOOL_FLAGS[arg]] = true; continue; }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      i += 1;
      if (arg === '--tasks') out.tasks = value;
      else if (arg === '--local-slots') out.localSlots = Number(value);
      else if (arg === '--cloud-slots') out.cloudSlots = Number(value);
      else if (arg === '--prefer') out.prefer = value;
      else out.single[arg.slice(2)] = value;
      continue;
    }
    throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function loadTasks(args) {
  if (args.tasks) {
    if (Object.keys(args.single).length > 0) throw new Error('--tasks cannot be combined with single-task flags');
    const data = JSON.parse(readFileSync(args.tasks, 'utf8'));
    return Array.isArray(data) ? data : data.tasks;
  }
  if (!args.single.title || !args.single.kind) throw new Error('need --tasks or both --title and --kind');
  return [args.single];
}

function renderText(result) {
  const lines = [];
  for (const { wave, tasks } of result.waves) lines.push(`wave ${wave}: ${tasks.join(', ')}`);
  lines.push('');
  for (const p of result.plan) {
    lines.push(`${p.id} [${p.lane} wave ${p.wave}] ${p.title}${p.cloudBlocked ? '  (CLOUD BLOCKED: private data)' : ''}`);
    lines.push(`  why:      ${p.reasons.join('; ')}`);
    lines.push(`  dispatch: ${p.dispatch}`);
    lines.push(`  collect:  ${p.collect}`);
    lines.push(`  review:   built by ${p.builderFamily} -> ${p.reviewerFamily} reviewer`);
  }
  for (const d of result.deferrals) lines.push(`deferred ${d.id} to wave ${d.wave}: ${d.because.join('; ')}`);
  return lines.join('\n');
}

export function main(argv) {
  const args = parseArgs(argv);
  if (args.help) return { code: 0, out: USAGE };
  const result = planRoutes(loadTasks(args), {
    localSlots: args.localSlots, cloudSlots: args.cloudSlots, prefer: args.prefer,
  });
  return { code: 0, out: args.json ? JSON.stringify(result, null, 2) : renderText(result) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { code, out } = main(process.argv.slice(2));
    process.stdout.write(`${out}\n`);
    process.exitCode = code;
  } catch (error) {
    process.stderr.write(`route-lane: ${error.message}\n${USAGE}\n`);
    process.exitCode = 2;
  }
}
