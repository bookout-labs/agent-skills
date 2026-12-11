import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  batchKeyOf, batchState, blueprintSlug, boardAttention, boardReadout, formatAge, formatStamp, gateName, gateStatus,
  hasBlueprintThemeBridge, isEtaValue, overallProgress, overlayLiveSync, phaseActivity, phaseForGate, phaseTasks,
  progressGaps, reviewCounts, storyForBatch,
} from './board-model.mjs';

const traceStatuses = ['pass', 'note', 'fail', 'blocked', 'pending', 'settled'];
const readOnly = ['validate', 'status'];
const statuses = ['done', 'building', 'review', 'blocked', 'pending'];
const commands = {
  validate: ['strict', 'allow-derived-brief', 'contract'],
  status: ['json', 'url', 'live'],
  sync: ['url', 'live', 'dry-run'],
  'set-trace-result': ['batch', 'row', 'status', 'note'],
  'set-gate': ['batch', 'gate', 'status', 'note', 'now', 'progress', 'head', 'milestone', 'complete-phase-tasks', 'eta'],
  'set-fleet': ['match', 'status', 'eta', 'note', 'now'],
  'set-task': ['batch', 'match', 'status', 'progress', 'note', 'now', 'owner'],
  'set-quality': ['label', 'done', 'total', 'resolved', 'breakdown', 'batch'],
  'set-slice': ['batch', 'slice', 'status', 'progress', 'summary', 'skill', 'evidence', 'output'],
  'add-milestone': ['label', 'at'],
  'set-owner-ask': ['id', 'title', 'summary', 'url', 'detail', 'option'],
  'clear-owner-ask': ['id'],
  'set-seat': ['seat', 'note'],
  'set-brief': ['headline', 'live', 'flight', 'on-you', 'merge', 'drop'],
  'clear-brief': [],
};

function checkStatus(status, where) {
  if (!statuses.includes(status)) {
    throw Error(`${where} has invalid status ${JSON.stringify(status) ?? '(missing)'} (use ${statuses.join(', ')})`);
  }
  return status;
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkEta(value, where) {
  if (!isEtaValue(value)) throw Error(`${where} has invalid eta ${JSON.stringify(value)} (use an ISO-8601 date and time such as 2026-12-08T14:00:00-06:00)`);
}

// An empty --eta clears the estimate.
function setEta(item, value, where) {
  if (value === '') delete item.eta;
  else {
    checkEta(value, where);
    item.eta = value;
  }
}

function checkCounts(counts, where) {
  if (!Number.isSafeInteger(counts?.done) || !Number.isSafeInteger(counts?.total) ||
      counts.done < 0 || counts.done > counts.total) {
    throw Error(`${where} requires whole counts with 0 <= done <= total`);
  }
}

function checkGate(batch, phase, status, story, quality) {
  const { reason } = phaseActivity(batch, phase, status, story, quality);
  if (reason) throw Error(`Batch ${batchKeyOf(batch)}: gate "${phase.gate ?? phase.id}" is done with ${reason}`);
}

function validate(state, config, guide) {
  const batches = state.batches ?? [];
  const quality = state.quality ?? [];
  const batchIds = new Set(batches.flatMap(batch => [batchKeyOf(batch), ...(batch.issue == null ? [] : [String(batch.issue)])]));
  for (const metric of quality) {
    checkCounts(metric, `Quality metric "${metric.label}"`);
    if (metric.resolved !== undefined && (!Number.isSafeInteger(metric.resolved) || metric.resolved < metric.done || metric.resolved > metric.total)) {
      throw Error(`Quality metric "${metric.label}" requires done <= resolved <= total`);
    }
  }

  for (const batch of batches) {
    const where = `Batch ${batchKeyOf(batch)}`;
    const story = storyForBatch(batch, guide);
    if (batch.status !== undefined) checkStatus(batch.status, where);
    checkEta(batch.eta, where);
    if (batch.review_counts !== undefined) {
      checkCounts(batch.review_counts, `${where} review_counts`);
      const metric = quality.find(item => item.label === story?.reviewMetric);
      if (metric && (metric.done !== batch.review_counts.done || metric.total !== batch.review_counts.total)) {
        throw Error(`${where}: review_counts disagrees with quality metric "${metric.label}"`);
      }
    }
    if (story?.reviewCounts !== undefined) checkCounts(story.reviewCounts, `${where} legacy reviewCounts`);

    for (const section of batch.sections ?? []) {
      if (section.status !== undefined) checkStatus(section.status, `${where} section "${section.name}"`);
      for (const task of section.tasks ?? []) {
        const taskWhere = `${where} task "${task.label}"`;
        checkStatus(task.status, taskWhere);
        if (!isText(task.owner) && !isText(task.model)) throw Error(`${taskWhere} is missing an owner or model`);
      }
    }
    const sliceIds = new Set();
    for (const slice of batch.slices ?? []) {
      const sliceWhere = `${where} slice "${slice.id}"`;
      if (!isText(slice.id) || sliceIds.has(slice.id)) throw Error(`${where} has a missing or duplicate slice id "${slice.id}"`);
      sliceIds.add(slice.id);
      checkStatus(slice.status, sliceWhere);
      for (const task of slice.tasks ?? []) checkStatus(task.status, `${sliceWhere} task "${task.label}"`);
      for (const skill of slice.skills ?? []) checkStatus(skill.status, `${sliceWhere} skill "${skill.name}"`);
      if (batch.progress === 100 && slice.status !== 'done') throw Error(`${where}: progress is 100% while ${sliceWhere} is ${slice.status}`);
    }
    for (const [id, status] of Object.entries(story?.phaseStatuses ?? {})) checkStatus(status, `${where} guide phase "${id}"`);
    for (const phase of guide.phaseDefinitions ?? []) {
      if (gateStatus(batch, phase.gate ?? phase.id) === undefined) {
        checkGate(batch, phase, story?.phaseStatuses?.[phase.id], story, quality);
      }
    }
    for (const [name, status] of Object.entries(batch.gates ?? {})) {
      checkStatus(status, `${where} gate "${name}"`);
      checkGate(batch, phaseForGate(name, guide), status, story, quality);
      if (batch.progress === 100 && status !== 'done') {
        throw Error(`${where}: progress is 100% while gate "${name}" is ${status}`);
      }
    }
  }

  if (state.brief !== undefined) {
    const brief = state.brief;
    if (!brief || typeof brief !== 'object' || Array.isArray(brief)) throw Error('brief must be an object');
    if (brief.headline !== undefined && !isText(brief.headline)) throw Error('brief.headline must be text');
    for (const key of ['live', 'in_flight', 'on_you']) {
      if (brief[key] === undefined) continue;
      if (!Array.isArray(brief[key]) || brief[key].some(row => !isText(row?.title))) {
        throw Error(`brief.${key} must be a list of rows with a title`);
      }
    }
    for (const row of brief.in_flight ?? []) checkEta(row.eta, `brief.in_flight "${row.title}"`);
  }

  for (const node of config.dag?.nodes ?? []) {
    if (node.status !== undefined) checkStatus(node.status, `DAG node "${node.id}"`);
    const batchId = String(node.batch ?? node.id);
    const standalone = node.batch == null && (node.status !== undefined || node.progress !== undefined);
    if (!standalone && !batchIds.has(batchId)) {
      throw Error(`DAG node "${node.id}" points to unknown batch "${batchId}"`);
    }
  }
  for (const entries of [state.fleet, state.rollout, state.milestones]) {
    for (const item of entries ?? []) {
      if (item.status !== undefined) checkStatus(item.status, item.label ?? item.lane ?? item.title ?? 'Status entry');
    }
  }
  for (const worker of state.fleet ?? []) checkEta(worker.eta, `Fleet "${worker.lane}"`);
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const validators = {
  text: isText,
  string: value => typeof value === 'string',
  object: isRecord,
  array: Array.isArray,
  'nonempty-array': value => Array.isArray(value) && value.length > 0,
  key: value => isText(value) || Number.isSafeInteger(value),
  port: value => Number.isInteger(value) && value >= 0 && value <= 65535,
  count: value => Number.isSafeInteger(value) && value >= 0,
  positive: value => Number.isFinite(value) && value > 0,
  percent,
  point: value => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite),
  slug: value => typeof value === 'string' && blueprintSlug.test(value),
  status: value => statuses.includes(value),
  'trace-status': value => traceStatuses.includes(value),
  'board-mode': value => ['standard', 'time-warp'].includes(value),
  explain: value => isRecord(value) && ['what', 'why', 'now'].every(key => isText(value[key])),
  timestamp: value => isText(value) && Number.isFinite(Date.parse(value)),
  eta: isEtaValue,
  boolean: value => typeof value === 'boolean',
};

function indexBy(rows, keyOf, where) {
  if (!Array.isArray(rows)) throw Error(`${where} must be an array`);
  const index = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!isText(key) || index.has(key)) throw Error(`${where} contains a missing or duplicate key "${key}"`);
    index.set(key, row);
  }
  return index;
}

function checkContract(contract) {
  if (contract.version !== 1) throw Error('Unsupported board-contract.json version');
  const nodes = indexBy(contract.nodes, row => row?.id, 'Contract nodes');
  const edges = indexBy(contract.edges, row => row?.id, 'Contract edges');
  const invariants = indexBy(contract.invariants, row => row?.id, 'Contract invariants');
  if (!invariants.has('strict-data') || !invariants.has('overview-progress')) throw Error('Contract is missing required invariants');
  for (const [id, edge] of edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) throw Error(`Unknown endpoint on contract edge "${id}"`);
    if (edge.type === 'join' && (!isText(edge.source) || !isText(edge.target))) {
      throw Error(`Contract join "${id}" needs source and target fields`);
    }
  }
  for (const id of ['config', 'state', 'guide', 'replies', 'blueprint']) {
    const node = nodes.get(id);
    if (!isText(node?.path) || !Array.isArray(node.fields)) throw Error(`Missing contract store "${id}"`);
    for (const field of node.fields) {
      if (!isText(field?.path) || !Object.hasOwn(validators, field.type)) throw Error(`Invalid field in contract store "${id}"`);
    }
  }
  for (const mode of ['standard', 'time_warp']) {
    const definition = contract.modes?.[mode];
    if (!Array.isArray(definition?.requires) || definition.requires.some(id => !nodes.has(id))) {
      throw Error(`Missing or invalid contract mode "${mode}"`);
    }
  }
  return nodes;
}

function checkFields(data, node) {
  function check(value, [key, ...rest], path, field) {
    if (key === '*') {
      if (value && typeof value === 'object') {
        for (const [id, row] of Object.entries(value)) check(row, rest, `${path}.${id}`, field);
      }
    } else if (key !== undefined) {
      if (value === undefined) return;
      check(value?.[key], rest, `${path}.${key}`, field);
    } else if ((value !== undefined || field.required) && !validators[field.type](value)) {
      const shape = field.type === 'explain' ? 'an explain object with non-empty what, why, and now' : field.type;
      throw Error(`${path} requires ${shape}`);
    }
  }
  for (const field of node.fields) check(data, field.path.split('.'), node.path, field);
}

const issueKey = value => String(value ?? '').replace(/^#(?=\d+$)/, '');
function guideTrace(guide, batch) {
  const story = storyForBatch(batch, guide);
  const key = issueKey(story?.traceIssue ?? batchKeyOf(batch));
  return (guide.batches ?? []).find(entry => batchKeyOf(entry) === key || issueKey(entry.issue) === key);
}

function validateStrict({ state, config, guide, directory, nodes, values }) {
  for (const [key, data] of Object.entries({ config, state, guide })) checkFields(data, nodes.get(key));
  const repliesFile = join(directory, nodes.get('replies').path);
  if (existsSync(repliesFile)) {
    const replies = JSON.parse(readFileSync(repliesFile, 'utf8'));
    if (!Array.isArray(replies)) throw Error('owner-replies.json must be an array');
    checkFields(replies, nodes.get('replies'));
    for (const reply of replies) {
      if (!isText(reply.id) || !isText(reply.title) || !(isText(reply.option) || isText(reply.answer))) {
        throw Error('owner-replies.json contains an incomplete reply');
      }
    }
  }
  if (!values['allow-derived-brief'] && !state.brief) throw Error('state.json.brief is required (or use --allow-derived-brief)');
  const batches = indexBy(state.batches, batchKeyOf, 'Batches');
  const issues = new Set(state.batches.filter(batch => batch.issue != null).map(batch => String(batch.issue)));
  const quality = indexBy(state.quality ?? [], metric => metric.label, 'Quality metrics');
  const mounts = indexBy(config.blueprints ?? [], mount => mount.slug, 'Blueprints');
  const stories = guide.batchStories;
  const registered = (row, where) => {
    const names = [row.owner, row.model].filter(value => value !== undefined);
    if (!names.length || names.some(name => !isText(name) || name.toLowerCase() === 'cloud' || !Object.hasOwn(state.models, name))) {
      throw Error(`${where} has an unregistered owner or model`);
    }
  };

  for (const [key, batch] of batches) {
    if (!Object.hasOwn(stories, key)) throw Error(`Batch "${key}" is missing a canonical batch story`);
    for (const task of (batch.sections ?? []).flatMap(section => section.tasks)) {
      registered(task, `Task "${task.label}"`);
    }
    for (const slice of batch.slices ?? []) if (slice.owner !== undefined) registered(slice, `Slice "${slice.id}"`);
  }
  for (const worker of state.fleet ?? []) registered(worker, `Fleet "${worker.lane}"`);
  for (const [key, story] of Object.entries(stories)) {
    if (!batches.has(key)) throw Error(`Story "${key}" points to an unknown canonical batch`);
    if (story.blueprint !== undefined && !mounts.has(story.blueprint)) {
      throw Error(`Story "${key}" points to unknown blueprint "${story.blueprint}"`);
    }
    for (const field of ['reviewMetric', 'traceMetric']) {
      if (story[field] !== undefined && !quality.has(story[field])) {
        throw Error(`Story "${key}" ${field} points to unknown quality label "${story[field]}"`);
      }
    }
    if (story.traceIssue !== undefined && !guideTrace(guide, batches.get(key))) {
      throw Error(`Story "${key}" points to unknown guide trace "${story.traceIssue}"`);
    }
  }
  for (const finding of guide.findings ?? []) {
    const key = issueKey(finding.batch);
    if (!batches.has(key) && !issues.has(key)) throw Error(`Finding "${finding.title}" points to unknown batch "${finding.batch}"`);
  }
  for (const run of state.ci ?? []) {
    if (run.batch !== undefined && !batches.has(String(run.batch))) throw Error(`CI run "${run.label}" points to unknown batch "${run.batch}"`);
  }
  for (const [key, results] of Object.entries(state.trace_results ?? {})) {
    const batch = batches.get(key);
    if (!batch) throw Error(`Trace results point to unknown batch "${key}"`);
    const rows = new Set(guideTrace(guide, batch)?.rows.map(row => row.id));
    for (const row of Object.keys(results)) {
      if (!rows.has(row)) throw Error(`Trace result "${key}/${row}" points to an unknown guide row`);
    }
  }
  if (guide.demo) {
    const key = issueKey(guide.demo.batch);
    const trace = guide.batches?.find(entry => batchKeyOf(entry) === key || issueKey(entry.issue) === key || entry.label === guide.demo.batch);
    if (!trace?.rows.some(row => row.id === guide.demo.row)) throw Error('Guide demo points to an unknown trace row');
  }

  for (const [slug, mount] of mounts) {
    const folder = resolve(realpathSync(directory), mount.dir);
    const index = join(folder, 'index.html');
    if (!existsSync(index) || realpathSync(index) !== index || !statSync(index).isFile()) {
      throw Error(`Blueprint "${slug}" requires a regular index.html inside its mount`);
    }
    if (!hasBlueprintThemeBridge(readFileSync(index, 'utf8'))) {
      throw Error(`Blueprint "${slug}" is missing the foreman-ready / foreman-live theme bridge`);
    }
  }

  const dag = indexBy(config.dag?.nodes ?? [], node => String(node.id), 'DAG nodes');
  for (const [id, node] of dag) {
    if (batches.has(String(node.batch ?? id))) continue;
    if (node.batch != null || (node.progress === undefined && node.status === undefined)) {
      throw Error(`DAG node "${id}" points to unknown canonical batch "${node.batch ?? id}"`);
    }
    if (!validators.explain(Object.hasOwn(state.dag_explain ?? {}, id) && state.dag_explain[id])) {
      throw Error(`Standalone DAG node "${id}" needs dag_explain with non-empty what, why, and now`);
    }
  }
  for (const edge of config.dag?.edges ?? []) {
    if (!Array.isArray(edge) || edge.length !== 2 || edge.some(id => !dag.has(String(id)))) {
      throw Error(`DAG edge ${JSON.stringify(edge)} has an unknown endpoint`);
    }
  }
}

function dataNotes(state, config, guide) {
  const notes = [];
  for (const batch of state.batches) {
    const key = batchKeyOf(batch);
    const counted = reviewCounts(batch, storyForBatch(batch, guide), state.quality)?.total;
    const written = (guide.findings ?? []).filter(finding => {
      const id = issueKey(finding.batch);
      return id === key || id === String(batch.issue);
    }).length;
    if (counted !== undefined && counted !== written) notes.push(`Batch "${key}" has ${counted} counted review catches and ${written} written findings`);
  }
  const timeWarp = config.mode === 'time-warp' || Boolean(guide.batches?.length || guide.demo) ||
    state.batches.some(batch => Object.keys(batch.gates).some(gate => /^gate\s*[12]$/i.test(gate)));
  if (timeWarp && (!guide.batches?.length || !guide.demo)) notes.push('Time-Warp boards need guide.batches and a guide.demo walkthrough');
  const tested = state.batches.some(batch => batch.seconds > 0 || /\b\d+\s*\/\s*\d+|\b(pass(?:ed)?|complete(?:d)?|green)\b/i.test(batch.tests ?? '') ||
    Object.entries(batch.gates).some(([gate, status]) => /^(?:test|tests|ci|verify|verification|stage\s*3)$/i.test(gate) && status === 'done'));
  if (tested && !state.ci?.length) notes.push('Completed checks have no recorded state.ci timing');
  return notes;
}

function setTraceResult(state, guide, values) {
  const batch = findBatch(state, required(values, 'batch'));
  const row = required(values, 'row');
  const status = required(values, 'status');
  if (!traceStatuses.includes(status)) throw Error(`--status must be one of ${traceStatuses.join(', ')}`);
  const trace = guideTrace(guide, batch);
  if (!trace?.rows.some(entry => entry.id === row)) throw Error(`Unknown guide trace row "${row}" for batch "${batchKeyOf(batch)}"`);
  const result = { status, ...(values.note !== undefined ? { note: required(values, 'note') } : {}) };
  const key = batchKeyOf(batch);
  const results = state.trace_results ?? {};
  const prior = Object.hasOwn(results, key) ? results[key] : {};
  state.trace_results = { ...results, [key]: { ...prior, [row]: result } };
}

function parseCommand() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === 'help') {
    console.log(`Usage: node board-update.mjs <command> [flags] [--dir <board-dir>] [--force]\n\n${Object.entries(commands)
      .map(([name, flags]) => `  ${name.padEnd(17)}${flags.map(flag => `--${flag}`).join(' ')}`.trimEnd()).join('\n')}\n
Rows for set-brief are "Title :: note :: batch" (--flight adds ":: eta"). Statuses: ${statuses.join(', ')}. Times are ISO-8601 with a T.
status prints what the owner sees, what has drifted from the work, and the command that fixes each item.`);
    return null;
  }
  if (!Object.hasOwn(commands, command)) throw Error('Choose a command. Run node board-update.mjs --help.');
  const flags = ['dir', ...commands[command]];
  if (!readOnly.includes(command)) flags.push('force');
  const multiple = command === 'set-brief' ? ['live', 'flight', 'on-you', 'drop'] : ['detail', 'option'];
  const options = Object.fromEntries(flags.map(flag => [
    flag, {
      type: ['force', 'complete-phase-tasks', 'strict', 'allow-derived-brief', 'json', 'dry-run', 'merge'].includes(flag) ? 'boolean' : 'string',
      multiple: multiple.includes(flag),
    },
  ]));
  const { values } = parseArgs({ args, options });
  return { command, values };
}

function required(values, key) {
  if (!isText(values[key])) throw Error(`--${key} is required`);
  return values[key];
}

function numberFlag(values, key) {
  const value = required(values, key);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw Error(`--${key} must be a non-negative whole number`);
  }
  return number;
}

function progressFlag(values) {
  const progress = numberFlag(values, 'progress');
  if (progress > 100) throw Error('--progress must be between 0 and 100');
  return progress;
}

function findBatch(state, id) {
  const batches = state.batches ?? [];
  const batch = batches.find(batch => batchKeyOf(batch) === id) ??
    batches.find(batch => batch.issue != null && String(batch.issue) === id);
  if (!batch) throw Error(`Unknown batch "${id}"`);
  return batch;
}

function readJson(file, optional = false) {
  try {
    const raw = readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('expected a JSON object');
    return { raw, data };
  } catch (error) {
    if (optional && error.code === 'ENOENT') return { data: {} };
    throw Error(`${file}: ${error.message}`);
  }
}

function writeState(file, state, raw) {
  const indent = raw.match(/^([ \t]+)"/m)?.[1] ?? '';
  const lineEnding = raw.includes('\r\n') ? '\r\n' : '\n';
  const trailing = raw.match(/[ \t\r\n]*$/)[0];
  const json = JSON.stringify(state, null, indent).replace(/\n/g, lineEnding) + trailing;
  const temporary = `${file}.${randomUUID()}.tmp`;
  const mode = statSync(file).mode & 0o777;
  try {
    writeFileSync(temporary, json, { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function addMilestone(state, label, at = new Date().toISOString(), extra = {}) {
  if (!/^\d{4}-\d\d-\d\dT/.test(at) || !Number.isFinite(Date.parse(at))) {
    throw Error('--at must be an ISO date and time');
  }
  (state.milestones ??= []).unshift({ at, label, ...extra });
}

function setGate(state, guide, values) {
  const batch = findBatch(state, required(values, 'batch'));
  const gate = required(values, 'gate');
  const status = checkStatus(values.status, '--status');
  const phase = phaseForGate(gate, guide);
  const name = gateName(batch, gate) ?? gateName(batch, phase.gate ?? phase.id) ?? phase.gate ?? gate;
  batch.gates = { ...batch.gates, [name]: status };
  if (values.note !== undefined) batch.phase_notes = { ...batch.phase_notes, [phase.id]: values.note };
  if (values.now !== undefined) batch.explain = { ...batch.explain, now: required(values, 'now') };
  if (values.head !== undefined) batch.head = values.head;
  if (values.progress !== undefined) batch.progress = progressFlag(values);
  if (values['complete-phase-tasks']) {
    for (const task of phaseTasks(batch, phase)) Object.assign(task, { status: 'done', progress: 100 });
  }
  if (values.milestone !== undefined) addMilestone(state, values.milestone, undefined, { batch: batchKeyOf(batch), status });
  if (values.eta !== undefined) setEta(batch, values.eta, '--eta');
}

function setFleet(state, values) {
  const match = required(values, 'match').toLowerCase();
  const matched = (state.fleet ?? []).filter(worker => String(worker.lane).toLowerCase().includes(match));
  if (matched.length !== 1) throw Error(`--match "${values.match}" matched ${matched.length} fleet jobs. Use a unique lane substring.`);
  if (['status', 'eta', 'note', 'now'].every(flag => values[flag] === undefined)) throw Error('set-fleet needs --status, --eta, --note or --now');
  const [worker] = matched;
  if (values.status !== undefined) worker.status = checkStatus(values.status, '--status');
  if (values.eta !== undefined) setEta(worker, values.eta, '--eta');
  if (values.note !== undefined) Object.assign(worker, { lastUpdate: required(values, 'note'), updatedAt: new Date().toISOString() });
  if (values.now !== undefined) worker.explain = { ...worker.explain, now: required(values, 'now') };
}

function setTask(state, values) {
  const batch = findBatch(state, required(values, 'batch'));
  const match = required(values, 'match').toLowerCase();
  const tasks = (batch.sections ?? []).flatMap(section => section.tasks ?? []);
  const matched = tasks.filter(task => String(task.label).toLowerCase().includes(match));
  if (matched.length !== 1) {
    throw Error(`--match "${values.match}" matched ${matched.length} tasks in batch ${batchKeyOf(batch)}. Use a unique label substring.`);
  }
  const [task] = matched;
  task.status = checkStatus(values.status, '--status');
  if (values.progress !== undefined) task.progress = progressFlag(values);
  else if (task.status === 'done') task.progress = 100;
  if (values.note !== undefined) task.note = values.note;
  if (values.owner !== undefined) task.owner = required(values, 'owner');
  if (values.now !== undefined) task.explain = { ...task.explain, now: values.now };
}

function setQuality(state, guide, values) {
  const label = required(values, 'label');
  const counts = { done: numberFlag(values, 'done'), total: numberFlag(values, 'total') };
  checkCounts(counts, `Quality metric "${label}"`);
  const extra = {};
  if (values.resolved !== undefined) extra.resolved = numberFlag(values, 'resolved');
  if (values.breakdown !== undefined) extra.detail = required(values, 'breakdown');
  const batch = values.batch === undefined ? null : findBatch(state, required(values, 'batch'));
  const reviewMetric = batch && storyForBatch(batch, guide)?.reviewMetric;
  if (reviewMetric && reviewMetric !== label) {
    throw Error(`Batch ${batchKeyOf(batch)} uses review metric "${reviewMetric}", not "${label}"`);
  }
  const quality = state.quality ??= [];
  const metric = quality.find(item => item.label === label);
  if (metric) {
    Object.assign(metric, counts, extra);
    if (values.resolved === undefined) delete metric.resolved;
    if (values.breakdown === undefined) delete metric.detail;
  } else quality.push({ label, ...counts, ...extra });
  for (const entry of state.batches ?? []) {
    if (entry === batch || (entry.review_counts && storyForBatch(entry, guide)?.reviewMetric === label)) {
      entry.review_counts = { ...counts };
    }
  }
}

// Updates one slice in place. With --skill, --status and --evidence describe that skill's verification instead of the slice.
function setSlice(state, values) {
  const batch = findBatch(state, required(values, 'batch'));
  const id = required(values, 'slice');
  const slice = (batch.slices ?? []).find(entry => entry.id === id);
  if (!slice) throw Error(`Batch ${batchKeyOf(batch)} has no slice "${id}"`);
  if (values.progress !== undefined) slice.progress = progressFlag(values);
  if (values.summary !== undefined) slice.summary = required(values, 'summary');
  if (values.output !== undefined) slice.output = { ...slice.output, summary: required(values, 'output') };
  if (values.skill === undefined) {
    if (values.status !== undefined) slice.status = checkStatus(values.status, `Slice "${id}"`);
    return;
  }
  const name = required(values, 'skill');
  const skills = slice.skills ??= [];
  const skill = skills.find(entry => entry.name === name) ?? skills[skills.push({ name }) - 1];
  skill.status = checkStatus(values.status ?? 'done', `Slice "${id}" skill "${name}"`);
  if (values.evidence !== undefined) skill.evidence = required(values, 'evidence');
}

function setOwnerAsk(state, values) {
  const ask = { id: required(values, 'id'), title: required(values, 'title'), summary: required(values, 'summary') };
  if (values.url !== undefined) ask.url = values.url;
  if (values.detail) ask.details = values.detail;
  if (values.option) ask.options = values.option;
  const asks = state.needs_owner ??= [];
  const index = asks.findIndex(item => item.id === ask.id);
  if (index === -1) asks.unshift(ask);
  else asks[index] = ask;
}

// "Title :: note :: batch" becomes one readout row; note and batch are optional. --flight also takes ":: eta".
function briefRows(entries = [], flag) {
  return entries.map(entry => {
    const [title, note, batch, eta] = entry.split('::').map(part => part.trim());
    if (!title) throw Error(`--${flag} needs a title before "::"`);
    if (flag === 'flight' && eta) checkEta(eta, `--flight "${title}"`);
    return { title, ...(note ? { note } : {}), ...(batch ? { batch } : {}), ...(flag === 'flight' && eta ? { eta } : {}) };
  });
}

// Without --merge the command writes the whole readout. With it, only what is passed changes: a list flag adds rows (a row with the
// same title is replaced where it stands), --drop removes rows by title from every list, and passing nothing else re-stamps a readout
// that is still true.
function setBrief(state, values) {
  const lists = { live: briefRows(values.live, 'live'), in_flight: briefRows(values.flight, 'flight'), on_you: briefRows(values['on-you'], 'on-you') };
  if (!values.merge) {
    if (values.drop?.length) throw Error('--drop needs --merge');
    state.brief = { updated_at: new Date().toISOString(), headline: required(values, 'headline'), ...lists };
    return;
  }
  const current = state.brief;
  if (!current || typeof current !== 'object') throw Error('--merge needs an existing readout; write one with set-brief --headline first');
  const drops = (values.drop ?? []).map(text => {
    if (!isText(text)) throw Error('--drop needs part of a row title');
    return text.trim().toLowerCase();
  });
  const merged = {};
  const titleOf = row => String(row?.title ?? '').toLowerCase();
  for (const [key, added] of Object.entries(lists)) {
    const rows = (Array.isArray(current[key]) ? current[key] : []).filter(row => !drops.some(drop => titleOf(row).includes(drop)));
    for (const row of added) {
      const at = rows.findIndex(existing => titleOf(existing) === titleOf(row));
      if (at < 0) rows.push(row);
      else rows[at] = row;
    }
    merged[key] = rows;
  }
  for (const drop of drops) {
    const before = Object.keys(lists).flatMap(key => Array.isArray(current[key]) ? current[key] : []);
    if (!before.some(row => String(row?.title ?? '').toLowerCase().includes(drop))) throw Error(`--drop "${drop}" matched no readout row`);
  }
  state.brief = { ...current, updated_at: new Date().toISOString(),
    ...(values.headline !== undefined ? { headline: required(values, 'headline') } : {}), ...merged };
}

const commitHash = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
const unfinished = /\b(?:waiting (?:on|for)|awaiting|in (?:the )?(?:\w+ )?(?:merge )?queue|(?:is|are|still|now|check|review|tests?) running|running[.!]?$|being built|is building|ready (?:for|to)|next up|next step|once .{0,40}(?:merges|lands))\b/i;

// Advice, never a failure: owner-facing copy that reads as stale or as engineering shorthand.
function lint(state) {
  const warnings = [];
  const copy = (where, explain, finished) => {
    for (const [key, text] of Object.entries(explain ?? {})) {
      if (typeof text !== 'string') continue;
      if (commitHash.test(text)) warnings.push(`${where} ${key}: has a commit hash; keep those in task notes`);
      if (finished && key === 'now' && unfinished.test(text)) warnings.push(`${where} now: reads as unfinished, but everything under it is done`);
    }
  };
  for (const batch of state.batches ?? []) {
    const where = `Batch ${batchKeyOf(batch)}`;
    const gates = Object.values(batch.gates ?? {});
    if (commitHash.test(batch.name ?? '')) warnings.push(`${where} name: has a commit hash`);
    copy(where, batch.explain, false);
    for (const section of batch.sections ?? []) {
      const tasks = section.tasks ?? [];
      copy(`${where} section "${section.name}"`, section.explain, tasks.length > 0 && tasks.every(task => task.status === 'done') && gates.every(status => status === 'done'));
      for (const task of tasks) copy(`${where} task "${task.label}"`, task.explain, task.status === 'done');
    }
  }
  for (const step of state.rollout ?? []) {
    if (commitHash.test(`${step.label} ${step.note ?? ''}`)) warnings.push(`Rollout "${step.label}": has a commit hash`);
    copy(`Rollout "${step.label}"`, step.explain, step.status === 'done');
  }
  for (const worker of state.fleet ?? []) {
    if (commitHash.test(worker.lane ?? '')) warnings.push(`Fleet "${worker.lane}": has a commit hash in its title`);
  }
  for (const [id, explain] of Object.entries(state.dag_explain ?? {})) copy(`Map box "${id}"`, explain, false);
  const brief = state.brief;
  if (brief) {
    const rows = [...(brief.live ?? []), ...(brief.in_flight ?? []), ...(brief.on_you ?? [])];
    if (commitHash.test([brief.headline, ...rows.flatMap(row => [row.title, row.note])].join(' '))) warnings.push('Brief: has a commit hash');
    const written = Date.parse(brief.updated_at);
    const newer = (state.milestones ?? []).filter(entry => Date.parse(entry.at) > written).length;
    if (newer) warnings.push(`Brief: ${newer} milestone${newer === 1 ? '' : 's'} logged since it was written; refresh it with set-brief or remove it with clear-brief`);
  }
  return warnings;
}

const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/;
// The live reading comes from the running board (so its cache and sources are reused), or from a saved file for tests.
async function readLive(values, config) {
  if (values.live !== undefined) return readJson(resolve(required(values, 'live'))).data;
  const origin = values.url ?? `http://127.0.0.1:${config.port ?? 4718}`;
  if (!loopback.test(origin)) throw Error('--url must be http://127.0.0.1:<port> or http://localhost:<port>');
  try {
    const response = await fetch(origin + '/api/live-sync', { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    throw Error(`Could not read ${origin}/api/live-sync (${error.cause?.code ?? error.message}). Start the board or pass --url.`);
  }
}

const liveOnly = ['livePull', 'liveGateNotes', 'liveDeployment', 'liveModel'];
// Saves what GitHub and T3 already know: merged or opened pull requests move their gates, and tracked jobs take their live status.
function applyLive(state, live, guide) {
  const changes = [];
  if (!live?.enabled) return changes;
  const board = overlayLiveSync(structuredClone(state), live, guide);
  (state.batches ?? []).forEach((batch, index) => {
    const next = board.batches[index];
    const key = batchKeyOf(batch);
    const merge = gateName(batch, 'Merged');
    const mergedNow = merge !== undefined && batch.gates[merge] !== 'done' && next.gates?.[merge] === 'done';
    for (const [gate, status] of Object.entries(next.gates ?? {})) {
      if (batch.gates?.[gate] === status) continue;
      changes.push(`Batch ${key}: ${gate} ${batch.gates?.[gate] ?? 'unset'} → ${status}`);
      batch.gates = { ...batch.gates, [gate]: status };
    }
    for (const field of ['pr', 'pr_url', 'progress', 'status']) {
      if (next[field] === undefined || next[field] === batch[field]) continue;
      changes.push(`Batch ${key}: ${field} ${batch[field] ?? 'unset'} → ${next[field]}`);
      batch[field] = next[field];
    }
    if (mergedNow) addMilestone(state, `PR #${next.pr} merged`, undefined, { batch: key, status: 'done' });
  });
  (state.fleet ?? []).forEach((worker, index) => {
    const next = board.fleet[index];
    if (!next || next.status === worker.status) return;
    changes.push(`Fleet "${worker.lane}": ${worker.status} → ${next.status}`);
    Object.assign(worker, { status: next.status, ...(next.lastUpdate ? { lastUpdate: next.lastUpdate } : {}),
      ...(next.updatedAt ? { updatedAt: next.updatedAt } : {}) });
    if (worker.explain && next.lastUpdate) worker.explain = { ...worker.explain, now: next.lastUpdate };
  });
  for (const row of [...(state.batches ?? []), ...(state.fleet ?? [])]) for (const field of liveOnly) delete row[field];
  return changes;
}

const headlineLimit = 220;
// One screen of truth for the coordinator: what the owner sees, what has drifted from the work, and the command that fixes each.
function boardStatus(state, config, guide, live, file) {
  const board = live?.enabled ? overlayLiveSync(state, live, guide) : state;
  const progress = overallProgress(board, guide);
  const gaps = progressGaps(board, guide);
  const readout = boardReadout(board, guide);
  const attention = boardAttention(board, guide);
  const unsaved = live?.enabled ? applyLive(structuredClone(state), live, guide) : [];
  const advice = [];
  if (!state.brief) advice.push({ title: 'No written readout', detail: 'The board is deriving one from batch status.', fix: 'set-brief --headline … --live … --flight …' });
  if ((state.brief?.headline?.length ?? 0) > headlineLimit) advice.push({ title: 'The headline is long',
    detail: `${state.brief.headline.length} characters; one or two sentences read in five seconds (aim under ${headlineLimit}).`, fix: 'set-brief --merge --headline …' });
  for (const batch of state.batches ?? []) {
    const gates = Object.values(batch.gates ?? {});
    const done = gates.filter(status => status === 'done').length;
    if (gates.length && batch.progress >= 90 && batchState(batch, guide, state.quality) !== 'done' && done * 2 < gates.length) {
      advice.push({ title: `Batch ${batchKeyOf(batch)} reads ${batch.progress}%`, detail: `Only ${done} of ${gates.length} stages are done; the wheel averages this number.`,
        fix: `set-gate --batch ${batchKeyOf(batch)} … --progress <honest %>` });
    }
  }
  if (unsaved.length) advice.push({ title: 'GitHub and T3 are ahead of the saved board', detail: unsaved.join('; '), fix: 'sync' });
  const boardDir = dirname(file);
  if (config.mode === 'time-warp' && existsSync(join(boardDir, 'server.mjs')) && !existsSync(join(boardDir, '.last-viewed.json'))) {
    const port = config.port ?? 4718;
    advice.push({
      title: 'Board not opened in preview drawer yet',
      detail: `No browser view recorded yet. Call preview_open(target: { kind: "environment-port", port: ${port} }, open: true) so the owner can see it.`,
    });
  }
  const saved = statSync(file).mtimeMs;
  return {
    project: config.projectName ?? 'Progress Board', percent: progress.percent, done: progress.done, total: progress.total,
    stillOpen: gaps.summary || null, headline: readout.headline, writtenAt: readout.writtenAt, savedAt: new Date(saved).toISOString(),
    liveSync: live?.enabled ? 'read' : live ? 'off' : 'not read',
    counts: { live: readout.live.length, inFlight: readout.flight.length, waitingOnYou: readout.onYou.length + (state.needs_owner ?? []).length },
    attention, advice, clean: !attention.length && !advice.length,
  };
}

function printStatus(report) {
  const line = (mark, item) => {
    console.log(`  ${mark} ${item.title}${item.detail ? ` — ${item.detail}` : ''}`);
    if (item.fix) console.log(`      fix: node board-update.mjs ${item.fix}`);
  };
  console.log(`${report.project}: ${report.percent}% built · ${report.done} of ${report.total} workstreams finished`);
  if (report.stillOpen) console.log(`Still open: ${report.stillOpen}`);
  console.log(`Readout: ${report.counts.live} live · ${report.counts.inFlight} in flight · ${report.counts.waitingOnYou} waiting on the owner` +
    (report.writtenAt ? ` · written ${formatStamp(report.writtenAt)} (${formatAge(report.writtenAt)})` : ' · derived from batch status'));
  console.log(`Board data saved ${formatAge(report.savedAt)} · live sources ${report.liveSync}`);
  const groups = [['blocked', 'Blocked', '✗'], ['late', 'Running late', '!'], ['readout', 'Readout out of step with the work', '!'], ['estimate', 'Missing estimates', '·']];
  for (const [level, title, mark] of groups) {
    const items = report.attention.filter(item => item.level === level);
    if (!items.length) continue;
    console.log(`${title}:`);
    for (const item of items) line(mark, item);
  }
  if (report.advice.length) {
    console.log('Advice:');
    for (const item of report.advice) line('·', item);
  }
  console.log(report.clean ? 'Nothing to fix: the board matches the work.' : `${report.attention.length + report.advice.length} thing${report.attention.length + report.advice.length === 1 ? '' : 's'} to look at.`);
}

function mutate(state, guide, command, values) {
  switch (command) {
    case 'set-trace-result': return setTraceResult(state, guide, values);
    case 'set-gate': return setGate(state, guide, values);
    case 'set-task': return setTask(state, values);
    case 'set-fleet': return setFleet(state, values);
    case 'set-quality': return setQuality(state, guide, values);
    case 'set-slice': return setSlice(state, values);
    case 'add-milestone': return addMilestone(state, required(values, 'label'), values.at);
    case 'set-owner-ask': return setOwnerAsk(state, values);
    case 'clear-owner-ask': {
      const id = required(values, 'id');
      state.needs_owner = (state.needs_owner ?? []).filter(ask => ask.id !== id);
      return;
    }
    case 'set-brief': return setBrief(state, values);
    case 'clear-brief':
      delete state.brief;
      return;
    case 'set-seat':
      state.snapshot_note = `Live Coordinator Snapshot · ${required(values, 'seat')} · ${values.note ?? 'auto-refreshes every 4s'}`;
      return;
  }
}

async function run({ command, values }) {
  const directory = resolve(values.dir ?? fileURLToPath(new URL('.', import.meta.url)));
  const examples = readOnly.includes(command) && !existsSync(join(directory, 'state.json')) &&
    existsSync(join(directory, 'state.example.json'));
  const suffix = examples ? '.example.json' : '.json';
  const file = join(directory, 'state' + suffix);
  const lock = file + '.lock';
  let handle;
  try {
    if (!readOnly.includes(command)) {
      try {
        handle = openSync(lock, 'wx', 0o600);
      } catch (error) {
        if (error.code === 'EEXIST') throw Error(`State update in progress (${lock}). Retry when it finishes.`);
        throw error;
      }
    }
    const { raw, data: state } = readJson(file);
    const { data: config } = readJson(join(directory, 'config' + suffix), !values.strict);
    const { data: guide } = readJson(join(directory, 'how-it-works' + suffix), !values.strict);
    if (command === 'status') {
      // The live reading is a bonus: a stopped board still gets its saved-state report.
      const live = await readLive(values, config).catch(error => values.url || values.live ? Promise.reject(error) : null);
      const report = boardStatus(state, config, guide, live, file);
      if (values.json) console.log(JSON.stringify(report, null, 2));
      else printStatus(report);
      return;
    }
    if (command === 'validate') {
      const localContract = join(directory, 'board-contract.json');
      const contractFile = values.contract ? resolve(values.contract) : values.strict || existsSync(localContract) ? localContract
        : fileURLToPath(new URL('./board-contract.json', import.meta.url));
      const { data: contract } = readJson(contractFile);
      const nodes = checkContract(contract);
      if (values.strict) validateStrict({ state, config, guide, directory, nodes, values });
    }
    let changes;
    if (command === 'sync') changes = applyLive(state, await readLive(values, config), guide);
    else mutate(state, guide, command, values);
    if (!values.force) validate(state, config, guide);
    if (command === 'sync') {
      for (const change of changes) console.log(`  ${change}`);
      if (!changes.length) return console.log('Nothing to sync: the saved board already matches GitHub and T3.');
      if (values['dry-run']) return console.log(`${changes.length} change${changes.length === 1 ? '' : 's'} not written (--dry-run).`);
    }
    if (command !== 'validate') writeState(file, state, raw);
    console.log(command === 'validate' ? `Valid: ${file}` : `Updated: ${file}${values.force ? ' (validation skipped)' : ''}`);
    if (command === 'validate') {
      const warnings = [...lint(state), ...(values.strict ? dataNotes(state, config, guide) : [])];
      for (const warning of warnings) console.log(`  note: ${warning}`);
      if (warnings.length) console.log(`${warnings.length} note${warnings.length === 1 ? '' : 's'} above. They never block an update.`);
    }
  } finally {
    if (handle !== undefined) {
      closeSync(handle);
      unlinkSync(lock);
    }
  }
}

try {
  const invocation = parseCommand();
  if (invocation) await run(invocation);
} catch (error) {
  console.error(`board-update: ${error.message}`);
  process.exitCode = 1;
}
