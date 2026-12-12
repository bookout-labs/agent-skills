import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { batchKeyOf, blueprintSlug, boardReadout, hasBlueprintThemeBridge, phaseForGate } from './board-model.mjs';

const templates = dirname(fileURLToPath(import.meta.url));
// The contract names the runtime: the files a board runs on, and the data files an upgrade must never touch.
const { runtime } = JSON.parse(readFileSync(join(templates, 'board-contract.json'), 'utf8'));
const files = runtime.files;
const usage = `Usage:
  node init-board.mjs --dir <board-dir> --project <name> [--title <title>] [--port <port>] [--github <owner/repo>] [--coordinator-thread-file <path>] [--mode standard|time-warp] [--manifest <json>] [--verify] [--force]
  node init-board.mjs upgrade --dir <board-dir> [--dry-run] [--no-restart] [--force]
  node init-board.mjs rollback --dir <board-dir> [--no-restart]`;
const isText = value => typeof value === 'string' && value.trim().length > 0;
const json = value => JSON.stringify(value, null, 2) + '\n';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const strictNotes = result => result.stdout.split('\n').filter(line => /^\s*note:/.test(line));

function readManifest(input) {
  if (input === undefined) return { data: {}, root: process.cwd() };
  const file = input.trimStart().startsWith('{') ? null : resolve(input);
  const data = JSON.parse(file ? readFileSync(file, 'utf8') : input);
  if (!isObject(data)) throw Error('Manifest must be a JSON object');
  for (const [name, value] of Object.entries(data)) {
    if (name === 'blueprints') {
      if (!Array.isArray(value)) throw Error('Manifest blueprints must be an array');
    } else if (!['config', 'state', 'guide'].includes(name)) {
      throw Error(`Unknown manifest field "${name}". Put project records inside "state", settings inside "config" and stories inside "guide".`);
    } else if (!isObject(value)) throw Error(`Manifest ${name} must be a JSON object`);
  }
  return { data, root: file ? dirname(file) : process.cwd() };
}

const glossary = [
  ['Workstream', 'One deliverable with its own stages and progress. Open it to see the work behind the number.'],
  ['Progress', 'The wheel averages all workstreams equally. It reaches 100% only after the work and rollout are complete.'],
  ['Stage', 'One step a workstream must complete. Open it to see the checks or tasks behind its status.'],
  ['Building', 'Work has started and there is more to finish.'],
  ['In review', 'The change is being checked before it can move forward.'],
  ['Blocked', 'Work cannot continue until a specific problem is resolved.'],
  ['Done', 'The tracked work is complete. A separate release may still be needed.'],
  ['Live', 'People can use the result where they work. Merging a change alone does not confirm this.'],
  ['Rollout', 'The remaining steps to make a change available to the people who need it.'],
  ['ETA', 'The latest estimate for when the work will finish. An overdue estimate needs an update.'],
  ['Waiting on you', 'Decisions or actions that only you can take. Open a decision to send an answer.'],
].map(([term, definition]) => ({ term, definition }));

const gatePurposes = new Map([
  ['pr', 'Open the proposed change so a reviewer can check it.'],
  ['merged', 'Confirm the approved change has been merged. Check the release separately.'],
  ['live', 'Confirm people can use the released change where they work.'],
  ['ci', 'Run the automated checks and record the results.'],
]);

function workflow(batches, defaults, supplied) {
  const tracked = new Map();
  for (const batch of batches) {
    for (const gate of Object.keys(batch.gates ?? {})) if (!tracked.has(gate)) tracked.set(gate, batch);
  }
  const definitions = defaults.map(([id, gate, purpose]) => ({ id, gate, label: gate, purpose }));
  const phaseFor = ([gate, batch], index) => {
    const phase = phaseForGate(gate, { phaseDefinitions: definitions });
    const id = /^merged$/i.test(gate) ? 'merged' : phase.id || `step-${index + 1}`;
    const purpose = phase.purpose ?? gatePurposes.get(id) ?? `${batch.name} requires this step before it can be marked done.`;
    return { id, gate, label: gate, purpose };
  };
  const phaseDefinitions = supplied ?? (tracked.size ? Array.from(tracked, phaseFor) : definitions);
  if (!Array.isArray(phaseDefinitions)) throw Error('Manifest guide.phaseDefinitions must be an array');
  const stages = phaseDefinitions.map(({ gate, label, purpose }) => {
    const batch = tracked.get(gate);
    return {
      title: label, tag: 'Stage', icon: 'checklist', purpose,
      ...(batch && { examples: [{ title: batch.name, detail: batch.explain?.what, jump: { tab: 'runs', batch: batchKeyOf(batch) } }] }),
    };
  });
  return { phaseDefinitions, stages };
}

function seed(values, manifest) {
  const projectName = values.project.trim();
  const mode = values.mode ?? manifest.config?.mode ?? 'standard';
  if (!['standard', 'time-warp'].includes(mode)) throw Error('--mode must be standard or time-warp');
  const timeWarp = mode === 'time-warp';
  const phases = [
    timeWarp ? ['gate-1', 'Gate 1', 'Get approval for the drawing and what stays or goes.']
      : ['plan', 'Plan', 'Agree on what to deliver and how to check it.'],
    ['build', 'Build', 'Implement the agreed work.'],
    ...(timeWarp ? [
      ['gate-2', 'Gate 2', 'Check the expected outcomes before running the walkthrough.'],
      ['gate-3', 'Gate 3', 'Verify the review, fixes and rerun. Get permission to merge the reviewed version.'],
      ['merged', 'Merged', 'Confirm that the approved version was merged.'],
    ] : [['review', 'Review', 'Check the result and address findings.']]),
    ['release', 'Release', 'Verify that people can use the result where they work.'],
  ];
  const github = values.github?.match(/^([a-z0-9-]+)\/((?!\.{1,2}$)[\w.-]+)$/i);
  if (values.github !== undefined && !github) throw Error('--github must be owner/repo');
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535)) {
    throw Error('--port must be a whole number from 0 to 65535');
  }
  const config = {
    title: 'Progress Board', port: 4718, ...manifest.config, projectName, mode,
    ...(values.title !== undefined ? { title: values.title } : {}),
    ...(values.port !== undefined ? { port: Number(values.port) } : {}),
    ...(github ? { githubOwner: github[1], githubRepo: github[2] } : {}),
    ...(values['coordinator-thread-file'] ? { coordinatorThreadFile: values['coordinator-thread-file'] } : {}),
  };
  const batch = {
    id: 'first-workstream', name: 'Define the first deliverable', progress: 0,
    gates: Object.fromEntries((manifest.guide?.phaseDefinitions?.map(phase => phase.gate) ??
      phases.map(([, gate]) => gate)).map(gate => [gate, 'pending'])),
    explain: {
      what: `Choose the first result people should be able to see in ${projectName}.`,
      why: 'A specific result gives the team something it can check before release.',
      now: 'Describe who needs the result and how to verify it.',
    },
  };
  const state = {
    ui_version: 8, models: {}, batches: [batch], needs_owner: [], ci: [], quality: [], fleet: [],
    milestones: [], rollout: [], dag_explain: {},
    ...manifest.state,
  };
  if (!Array.isArray(state.batches) || !state.batches.length || !state.batches.every(isObject)) {
    throw Error('Manifest state.batches must be a nonempty array of workstreams');
  }
  const guide = {
    ...workflow(state.batches, phases, manifest.guide?.phaseDefinitions),
    batchStories: Object.fromEntries(state.batches.map(entry => [batchKeyOf(entry), {
      generated: true, summary: entry.explain?.what, beforeLabel: 'Why it matters', before: entry.explain?.why,
      afterLabel: 'Current status', after: entry.explain?.now,
    }])),
    findings: [], layers: [], glossary: [{ category: 'Reading this board', entries: glossary }],
    ...manifest.guide,
  };
  if (state.brief === undefined) {
    const { headline, flight } = boardReadout(state, guide);
    state.brief = {
      generated: true, updated_at: new Date().toISOString(), headline, live: [], on_you: [],
      in_flight: flight.map(({ title, note, batch }) => ({ title, note, batch })),
    };
  }
  if (timeWarp && !manifest.state?.batches && !manifest.guide?.batches && !manifest.guide?.demo) {
    const first = state.batches[0];
    const key = batchKeyOf(first);
    const row = { id: 'T01', title: 'Define what success looks like', line: 1,
      summary: `Name who will use ${projectName}, what they will do and what they should see.` };
    guide.batches = [{ id: key, label: 'First deliverable', title: first.name, status: 'Pending', source: 'Draft plan', rows: [row] }];
    guide.demo = { batch: key, row: row.id, backwards: [['Visible result', row.summary]], steps: [
      { icon: 'checklist', title: 'Choose one example', detail: 'Describe the starting point and the action a person takes.',
        output: 'Write down the result a reviewer can check.' },
    ], real: 'Check the result with the intended user when the work is ready.', mock: 'A drawing can show the plan before a working version exists.' };
  }
  return { config, state, guide };
}

const summaryFields = [['What happens', 'what'], ['Why it matters', 'why'], ['How edge cases are protected', 'edgeCases']];

// Keep approved viewers byte-identical. Only their referenced drawings and static resources belong on the board.
function copyBlueprint(source, target, dir) {
  if (!isText(source) || !lstatSync(source).isDirectory()) throw Error('Blueprint dir must be a real directory');
  const root = realpathSync(source);
  const paths = new Set();
  function copy(name, allowed) {
    if (!isText(name) || !allowed.test(name) || !name.split('/').every(part => /^[a-z0-9][a-z0-9._-]*$/i.test(part))) {
      throw Error(`Invalid blueprint asset "${name}". Use local paths inside the drawing folder.`);
    }
    const file = join(root, name);
    if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw Error(`Blueprint asset "${name}" must be a regular file`);
    if (paths.has(name)) return;
    paths.add(name);
    mkdirSync(dirname(join(target, name)), { recursive: true });
    copyFileSync(file, join(target, name), constants.COPYFILE_EXCL);
  }
  copy('index.html', /^index\.html$/);
  const html = readFileSync(join(target, 'index.html'), 'utf8');
  const localPath = ref => ref.split(/[?#]/, 1)[0].replace(/^\.\//, '');
  const data = /<script\b(?=[^>]*\sid=["'](?:blueprint-data|blueprint)["'])(?=[^>]*\stype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script\s*>/i.exec(html);
  if (data) {
    const viewer = JSON.parse(data[1]);
    for (const section of viewer.sections ?? []) {
      if (section.diagram !== undefined) copy(section.diagram, /\.svg$/i);
    }
    for (const link of viewer.links ?? []) {
      if (isText(link.href) && !/^(?:https?:|#)/i.test(link.href)) copy(localPath(link.href), /\.(md|mmd|svg|png)$/i);
    }
  }
  for (const [, ref] of html.matchAll(/<(?:img|script|link)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    if (!ref.startsWith('data:')) copy(localPath(ref), /\.(svg|png|css|js)$/i);
  }
  return [...paths].map(path => join(dir, path));
}

function scaffoldBlueprint(mount, source, stage) {
  if (!mount || typeof mount.slug !== 'string' || !blueprintSlug.test(mount.slug)) throw Error('Each blueprint needs a safe slug');
  const { slug, label = slug, publishedDocsUrl } = mount;
  const dir = join('blueprints', slug);
  const target = join(stage, dir);
  const settings = { slug, label, dir, ...(publishedDocsUrl ? { publishedDocsUrl } : {}) };
  mkdirSync(target, { recursive: true });
  if (mount.dir !== undefined) {
    if (mount.diagrams !== undefined) throw Error(`Blueprint "${slug}" must choose a drawing folder or a diagrams list`);
    if (!isText(mount.dir)) throw Error(`Blueprint "${slug}" needs a drawing folder`);
    return { mount: settings, paths: copyBlueprint(resolve(source, mount.dir), target, dir) };
  }
  const { diagrams } = mount;
  if (!Array.isArray(diagrams) || !diagrams.length) throw Error(`Blueprint "${slug}" needs a dir or at least one diagram with an SVG`);
  const paths = [join(dir, 'index.html')];
  const sections = diagrams.map((entry, index) => {
    if (!isText(entry?.title) || summaryFields.some(([, key]) => !isText(entry[key]))) {
      throw Error(`Blueprint "${slug}" diagram ${index + 1} needs a title and all three summary fields`);
    }
    const diagram = `drawing-${index + 1}.svg`;
    if (!isText(entry.svg) || !entry.svg.toLowerCase().endsWith('.svg') || !lstatSync(resolve(source, entry.svg)).isFile()) {
      throw Error(`Blueprint "${slug}" diagram ${index + 1} needs a local SVG file`);
    }
    copyFileSync(resolve(source, entry.svg), join(target, diagram), constants.COPYFILE_EXCL);
    paths.push(join(dir, diagram));
    return {
      id: `section-${index + 1}`, label: entry.title, diagram, alt: entry.alt ?? entry.title,
      intro: entry.intro, stage: entry.stage ?? null,
      cards: { what: entry.what, why: entry.why, edges: entry.edgeCases },
    };
  });
  const viewer = readFileSync(join(templates, 'blueprint-viewer.html'), 'utf8');
  const dataSlot = /(<script\b[^>]*\bid=["']blueprint["'][^>]*>)[\s\S]*?(<\/script\s*>)/i;
  if (!dataSlot.test(viewer) || !hasBlueprintThemeBridge(viewer)) {
    throw Error('Blueprint viewer needs its JSON data slot and the same-origin theme bridge');
  }
  const data = json({ title: label, intro: mount.intro, sections }).replaceAll('<', '\\u003c');
  const rendered = viewer.replace(dataSlot, (_, start, end) => `${start}\n${data}${end}`);
  writeFileSync(join(target, 'index.html'), rendered, { flag: 'wx' });
  return { mount: settings, paths };
}

// These records survive a forced rebuild. Never carry them across projects or into an unidentified board.
function checkHistory(root, config) {
  const history = ['owner-replies.json', '.last-viewed.json'].filter(name => lstatSync(join(root, name), { throwIfNoEntry: false }));
  if (!history.length) return;
  const file = join(root, 'config.json');
  const previous = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const identity = ['projectName', 'storagePrefix', 'githubOwner', 'githubRepo'];
  if (!previous || identity.some(key => previous[key] !== config[key]) ||
      previous.liveSync?.t3?.projectId !== config.liveSync?.t3?.projectId) {
    throw Error(`Refusing to reuse project history (${history.join(', ')}) for another project. Choose a fresh --dir.`);
  }
}

function publish(stage, destination, paths, force, config) {
  let destinationStat;
  try { destinationStat = lstatSync(destination); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!destinationStat) {
    renameSync(stage, destination);
    return;
  }
  if (!destinationStat.isDirectory()) {
    throw Error('The board destination must be a real directory');
  }
  const root = realpathSync(destination);
  checkHistory(root, config);
  for (const file of paths) {
    const target = join(root, file);
    for (let parent = dirname(target); parent !== root; parent = dirname(parent)) {
      if (!parent.startsWith(root + sep)) throw Error(`Invalid scaffold path "${file}"`);
      if (existsSync(parent) && realpathSync(parent) !== parent) throw Error(`Refusing linked directory "${relative(root, parent)}"`);
    }
    let stat;
    try { stat = lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat && (!force || !stat.isFile() || stat.isSymbolicLink())) {
      throw Error(`Destination already contains "${file}"${force ? '' : ' (use --force to replace generated files)'}`);
    }
  }
  const backup = mkdtempSync(join(stage, '.backup-'));
  const saved = [];
  const moved = [];
  let keepBackup = false;
  try {
    for (const file of paths) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target)) {
        const copy = join(backup, file);
        mkdirSync(dirname(copy), { recursive: true });
        copyFileSync(target, copy, constants.COPYFILE_EXCL);
        saved.push(file);
      }
      renameSync(join(stage, file), target);
      moved.push(file);
    }
  } catch (error) {
    try {
      for (const file of moved.reverse()) {
        if (saved.includes(file)) renameSync(join(backup, file), join(root, file));
        else rmSync(join(root, file));
      }
    } catch (rollback) {
      keepBackup = true;
      const recovery = join(dirname(stage), basename(backup));
      renameSync(backup, recovery);
      throw Error(`Scaffold write and rollback failed. Original files are in "${recovery}": ${rollback.message}`, { cause: error });
    }
    throw error;
  } finally {
    if (!keepBackup) rmSync(backup, { recursive: true, force: true });
  }
}

const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const sameFile = (a, b) => existsSync(a) && existsSync(b) && sha(a) === sha(b);
const runtimeOf = dir => {
  try { return JSON.parse(readFileSync(join(dir, 'board-contract.json'), 'utf8')).runtime?.version ?? 'before 2026.12.09'; } catch { return 'unknown'; }
};

// One hash over every data file, so an upgrade can show it changed none of them.
function dataFingerprint(board) {
  const hash = createHash('sha256');
  let count = 0;
  const add = (path, name) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isDirectory()) {
      for (const entry of readdirSync(path).sort()) add(join(path, entry), `${name}/${entry}`);
    } else if (info.isFile()) {
      hash.update(name).update('\0').update(readFileSync(path));
      count++;
    }
  };
  for (const name of runtime.data) add(join(board, name), name);
  return { count, digest: hash.digest('hex') };
}

function boardDir(values) {
  if (!isText(values.dir)) throw Error(usage);
  const board = realpathSync(resolve(values.dir));
  if (board === realpathSync(templates)) throw Error('Point --dir at a board, not at the template it is upgraded from');
  for (const file of ['config.json', 'state.json']) {
    if (!existsSync(join(board, file))) throw Error(`${board} is not a board: it has no ${file}`);
  }
  return board;
}

function service(board, command) {
  const script = join(templates, 'board-service.mjs');
  const result = spawnSync(process.execPath, [script, command, '--dir', board], { encoding: 'utf8', timeout: 60_000 });
  let report = null;
  try { report = JSON.parse(result.stdout.trim().split('\n').at(-1)); } catch {}
  return { ok: result.status === 0, report, message: (result.stderr || result.stdout).trim() };
}

// The launchd job that serves this directory, or the reason there is none to restart.
function servedBy(board, values) {
  if (values['no-restart'] || process.platform !== 'darwin') return { hint: 'Restart the board server to load it.' };
  const { report } = service(board, 'status');
  if (!report?.loaded) return { hint: 'No board service is loaded for this directory. Start it with board-service.mjs start --dir <board-dir>.' };
  if (report.serves === false) return { hint: `${report.label} serves another directory with this folder name, so nothing was restarted.` };
  return { report };
}

function restart(board) {
  const restarted = service(board, 'restart');
  if (!restarted.ok) throw Error(restarted.message);
}

async function servedRuntime(url) {
  try {
    const response = await fetch(new URL('api/health', url), { signal: AbortSignal.timeout(3000) });
    return response.ok ? (await response.json()).runtime ?? null : null;
  } catch { return null; }
}

function swapIn(source, target) {
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    copyFileSync(source, temporary, constants.COPYFILE_EXCL);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const backupRoot = board => join(board, '.runtime-backup');
function backups(board) {
  const root = backupRoot(board);
  if (!existsSync(root)) return [];
  if (!lstatSync(root).isDirectory()) throw Error('Runtime backups must be stored in a real directory');
  return readdirSync(root).filter(name => /^\d{4}(?:-\d\d){2}T\d\d(?:-\d\d){2}-\d{3}Z$/.test(name) &&
    lstatSync(join(root, name)).isDirectory() && lstatSync(join(root, name, 'manifest.json'), { throwIfNoEntry: false })?.isFile()).sort();
}

function checkRuntimeTargets(board, names) {
  const seen = new Set();
  for (const file of names) {
    if (!files.includes(file) || seen.has(file)) throw Error(`Unexpected file "${file}" in the saved runtime`);
    seen.add(file);
    const stat = lstatSync(join(board, file), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw Error(`Expected a regular runtime file at "${file}"`);
  }
}

function restore(board, backup) {
  const manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8'));
  if (!Array.isArray(manifest.replaced) || !Array.isArray(manifest.added)) throw Error('Invalid saved runtime manifest');
  checkRuntimeTargets(board, [...manifest.replaced, ...manifest.added]);
  for (const file of manifest.replaced) {
    if (!lstatSync(join(backup, file)).isFile()) throw Error(`Cannot restore "${file}" without a regular backup file`);
  }
  for (const file of manifest.replaced) swapIn(join(backup, file), join(board, file));
  for (const file of manifest.added) rmSync(join(board, file), { force: true });
  rmSync(backup, { recursive: true, force: true });
  if (!readdirSync(backupRoot(board)).length) rmdirSync(backupRoot(board));
  return manifest;
}

// Replaces a board's runtime with this template's and writes no data file. The server restarts on the new
// runtime before the page changes, so an open board reloads once, onto a page its server can already serve.
async function upgrade(values) {
  const board = boardDir(values);
  checkRuntimeTargets(board, files);
  const changed = files.filter(file => !sameFile(join(templates, file), join(board, file)));
  const from = runtimeOf(board);
  if (!changed.length) return console.log(`${board} already runs runtime ${runtime.version}. Nothing to do.`);
  const validate = (script, extra = []) => existsSync(script)
    ? spawnSync(process.execPath, [script, 'validate', '--strict', '--dir', board, ...extra], { encoding: 'utf8' }) : { status: 1, stderr: 'no updater' };
  const next = validate(join(templates, 'board-update.mjs'), ['--contract', join(templates, 'board-contract.json')]);
  if (next.status !== 0) {
    const current = validate(join(board, 'board-update.mjs'));
    const detail = (next.stderr || next.stdout).trim();
    if (current.status === 0 && !values.force) {
      throw Error(`This board's data passes its current runtime but not ${runtime.version}:\n  ${detail}\nNothing was changed. Fix the data, or pass --force to upgrade anyway.`);
    }
    console.log(`note: strict validation does not pass${current.status === 0 ? '' : ' (it did not before the upgrade either)'}: ${detail}`);
  } else for (const note of strictNotes(next)) console.log(note);
  console.log(`${board}\n  runtime ${from} → ${runtime.version}\n  ${changed.length} of ${files.length} runtime files change: ${changed.join(', ')}`);
  if (values['dry-run']) return console.log('  Dry run: nothing was written.');

  const before = dataFingerprint(board);
  const previous = backups(board);
  const backup = join(backupRoot(board), new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(backupRoot(board), { recursive: true });
  mkdirSync(backup);
  const replaced = changed.filter(file => existsSync(join(board, file)));
  for (const file of replaced) copyFileSync(join(board, file), join(backup, file));
  writeFileSync(join(backup, 'manifest.json'), json({ at: new Date().toISOString(), from, to: runtime.version,
    replaced, added: changed.filter(file => !replaced.includes(file)) }));
  const { report, hint } = servedBy(board, values);
  try {
    for (const file of changed.filter(file => file !== 'index.html')) swapIn(join(templates, file), join(board, file));
    if (report) restart(board);
    if (changed.includes('index.html')) swapIn(join(templates, 'index.html'), join(board, 'index.html'));
  } catch (error) {
    restore(board, backup);
    if (report) service(board, 'restart');
    throw Error(`The new runtime did not go in, and the previous one was restored: ${error.message}`);
  }
  for (const old of previous.slice(0, -2)) rmSync(join(backupRoot(board), old), { recursive: true, force: true });
  const after = dataFingerprint(board);
  console.log(after.digest === before.digest
    ? `  Data untouched: ${after.count} files, sha256 ${after.digest.slice(0, 16)}… before and after`
    : '  Data changed while the upgrade ran: another writer updated the board. The upgrade itself writes no data file.');
  console.log(`  Previous runtime saved in ${backup}`);
  if (report) {
    const serving = await servedRuntime(report.url);
    console.log(serving === runtime.version ? `  Restarted ${report.label}: ${report.url} now serves runtime ${serving}`
      : `  Restarted ${report.label}, but ${report.url} reports runtime ${serving ?? 'unknown'}. Check ${report.log}`);
  } else console.log(`  ${hint}`);
  console.log(`  Verify: node ${join(templates, 'verify-board.mjs')} --dir ${board} --require-all`);
  console.log(`  Undo:   node ${join(templates, 'init-board.mjs')} rollback --dir ${board}`);
}

function rollback(values) {
  const board = boardDir(values);
  const latest = backups(board).at(-1);
  if (!latest) throw Error(`${board} has no saved runtime to roll back to`);
  const manifest = restore(board, join(backupRoot(board), latest));
  console.log(`${board}\n  runtime ${manifest.to} → ${manifest.from} (saved ${manifest.at})`);
  const { report, hint } = servedBy(board, values);
  if (report) restart(board);
  console.log(`  ${report ? `Restarted ${report.label} at ${report.url}` : hint}`);
}

try {
  for (const file of files) {
    if (!/^\w[\w.-]*$/.test(file) || runtime.data.includes(file)) throw Error(`Invalid runtime filename "${file}" in board-contract.json`);
  }
  const options = Object.fromEntries(['dir', 'project', 'title', 'port', 'github', 'coordinator-thread-file', 'mode', 'manifest']
    .map(name => [name, { type: 'string' }]));
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ...options, force: { type: 'boolean' }, help: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, 'no-restart': { type: 'boolean' }, verify: { type: 'boolean' } } });
  const [command] = positionals;
  if (positionals.length > 1 || (command !== undefined && !['upgrade', 'rollback'].includes(command))) throw Error(usage);
  if (values.help) console.log(usage);
  else if (values['dry-run'] && command !== 'upgrade') throw Error('--dry-run is only supported for upgrade. Nothing was changed.');
  else if (values.verify && command) throw Error('--verify is for creation. Run verify-board.mjs --require-all after an upgrade or rollback.');
  else if (command === 'upgrade') await upgrade(values);
  else if (command === 'rollback') rollback(values);
  else {
    if (!isText(values.dir) || !isText(values.project)) throw Error(usage);
    const destination = resolve(values.dir);
    const { data, root } = readManifest(values.manifest);
    const { config, state, guide } = seed(values, data);
    const blueprints = data.blueprints ?? config.blueprints ?? [];
    if (!Array.isArray(blueprints)) throw Error('Manifest blueprints must be an array');
    mkdirSync(dirname(destination), { recursive: true });
    const stage = mkdtempSync(join(dirname(destination), '.board-scaffold-'));
    try {
      const drawings = blueprints.map(mount => scaffoldBlueprint(mount, root, stage));
      config.blueprints = drawings.map(drawing => drawing.mount);
      for (const file of files) copyFileSync(join(templates, file), join(stage, file));
      for (const [file, value] of Object.entries({ 'config.json': config, 'state.json': state, 'how-it-works.json': guide })) {
        writeFileSync(join(stage, file), json(value));
      }
      const checked = spawnSync(process.execPath, [join(stage, 'board-update.mjs'), 'validate', '--strict'], { encoding: 'utf8' });
      if (checked.error) throw checked.error;
      if (checked.status !== 0) throw Error(checked.stderr.trim() || checked.stdout.trim() || 'Strict validation failed');
      const notes = strictNotes(checked);
      if (notes.length) throw Error(`Resolve these data notes before creating the board:\n${notes.join('\n')}`);
      if (values.verify) {
        const result = spawnSync(process.execPath, [join(templates, 'verify-board.mjs'), '--dir', stage, '--require-all'], { stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw Error('Board verification failed or skipped a check. Nothing was published.');
        // An automated test is not the owner's first view of a Time Warp board.
        rmSync(join(stage, '.last-viewed.json'), { force: true });
      }
      const paths = [...files, 'config.json', 'state.json', 'how-it-works.json', ...drawings.flatMap(drawing => drawing.paths)];
      publish(stage, destination, paths, values.force, config);
      console.log(`Created ${destination} (${values.verify ? 'all staged checks' : 'strict data validation'} passed)`);
      if (!data.state?.batches) console.log('Starter plan only. Replace the first deliverable with the actual work before sharing.');
      if (!values.verify) console.log(`Verify: node ${join(templates, 'verify-board.mjs')} --dir ${destination} --require-all`);
    } finally {
      rmSync(stage, { force: true, recursive: true });
    }
  }
} catch (error) {
  console.error(`init-board: ${error.message}`);
  process.exitCode = 1;
}
