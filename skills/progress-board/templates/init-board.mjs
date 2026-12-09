import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { batchKeyOf, blueprintSlug, hasBlueprintThemeBridge } from './board-model.mjs';

const templates = dirname(fileURLToPath(import.meta.url));
// The contract names the runtime: the files a board runs on, and the data files an upgrade must never touch.
const { runtime } = JSON.parse(readFileSync(join(templates, 'board-contract.json'), 'utf8'));
const files = runtime.files;
const usage = `Usage:
  node init-board.mjs --dir <board-dir> --project <name> [--title <title>] [--port <port>] [--github <owner/repo>] [--coordinator-thread-file <path>] [--mode standard|time-warp] [--manifest <json>] [--force]
  node init-board.mjs upgrade --dir <board-dir> [--dry-run] [--no-restart] [--force]
  node init-board.mjs rollback --dir <board-dir> [--no-restart]`;
const isText = value => typeof value === 'string' && value.trim().length > 0;
const json = value => JSON.stringify(value, null, 2) + '\n';
const draftTime = '1970-01-01T00:00:00.000Z';

function readManifest(input) {
  if (!input) return { data: {}, root: process.cwd() };
  const file = input.trimStart().startsWith('{') ? null : resolve(input);
  const data = JSON.parse(file ? readFileSync(file, 'utf8') : input);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Manifest must be a JSON object');
  return { data, root: file ? dirname(file) : process.cwd() };
}

function seed(values, manifest) {
  const projectName = values.project.trim();
  const mode = values.mode ?? manifest.config?.mode ?? 'standard';
  if (!['standard', 'time-warp'].includes(mode)) throw Error('--mode must be standard or time-warp');
  const timeWarp = mode === 'time-warp';
  const phases = [
    ...(timeWarp ? [
      ['gate-1', 'Gate 1', 'Agree on the experience and what it promises.'],
      ['gate-2', 'Gate 2', 'Approve the expected outcomes for the walkthrough.'],
    ] : [['plan', 'Plan', 'Agree on what to deliver and how to check it.']]),
    ['build', 'Build', 'Implement the agreed work.'],
    ['review', 'Review', 'Check the result and address findings.'],
    ['release', 'Release', 'Confirm the change is ready for use.'],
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
    id: 'first-workstream', name: 'First workstream', progress: 0,
    gates: Object.fromEntries(phases.map(([, gate]) => [gate, 'pending'])),
    explain: {
      what: `Plan and deliver the first workstream for ${projectName}.`,
      why: 'The first scope gives everyone a shared outcome and a way to check it.',
      now: 'The workstream scope is awaiting a decision.',
    },
  };
  const state = {
    ui_version: 8, models: {}, batches: [batch], needs_owner: [], ci: [], quality: [], fleet: [],
    milestones: [], rollout: [], dag_explain: {},
    brief: {
      updated_at: draftTime, headline: `${projectName} is ready to plan its first workstream.`,
      live: [], in_flight: [{ title: batch.name, note: batch.explain.now, batch: batch.id }], on_you: [],
    },
    ...manifest.state,
  };
  const guide = {
    phaseDefinitions: phases.map(([id, gate, purpose]) => ({ id, gate, label: gate, purpose })),
    batchStories: Object.fromEntries(state.batches.map(entry => [batchKeyOf(entry), {
      summary: entry.explain?.what, before: entry.explain?.now, after: entry.explain?.why,
    }])),
    findings: [], layers: [], glossary: [],
    stages: phases.map(([, gate, purpose]) => ({
      title: gate, tag: gate === 'Release' ? 'Delivery' : 'Workstream', icon: 'checklist', purpose,
      owner: 'The workstream team', blocker: 'The team records the outcome before moving on.',
    })),
    ...manifest.guide,
  };
  if (timeWarp && !manifest.guide?.batches && !manifest.guide?.demo) {
    const first = state.batches[0];
    const key = batchKeyOf(first);
    const row = { id: 'T01', title: 'Confirm the first scope', line: 1,
      summary: 'The first workstream records its agreed outcome and how to check it.' };
    guide.batches = [{ id: key, label: key, title: first.name, status: 'Pending', source: 'Project planning', rows: [row] }];
    guide.demo = { batch: key, row: row.id, backwards: [['Visible result', row.summary]], steps: [
      { icon: 'checklist', title: 'Read the approved scope', detail: 'Look for the agreed outcome.', output: 'The outcome and its check are both recorded.' },
    ], real: 'Read the approved scope when it is available.', mock: 'A sample scope can show the format.' };
  }
  return { config, state, guide };
}

const summaryFields = [['What happens', 'what'], ['Why it matters', 'why'], ['How edge cases are protected', 'edgeCases']];
const drawing = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 105" role="img" aria-label="Agree on the work, then check the result" fill="none" stroke="currentColor">
<rect x="10" y="29" width="214" height="47" rx="6"/><path d="M224 52h106m-8-6 8 6-8 6"/><rect x="330" y="29" width="220" height="47" rx="6"/>
<g fill="currentColor" stroke="none" font-family="system-ui" font-size="16" text-anchor="middle"><text x="117" y="58">Agree on the work</text><text x="440" y="58">Check the result</text></g></svg>`;

function scaffoldBlueprint(mount, source, stage) {
  if (!mount || typeof mount.slug !== 'string' || !blueprintSlug.test(mount.slug)) throw Error('Each blueprint needs a safe slug');
  const { slug, label = slug, publishedDocsUrl } = mount;
  const dir = join('blueprints', slug);
  const target = join(stage, dir);
  mkdirSync(target, { recursive: true });
  const defaultSummary = {
    what: 'Agree on what the workstream will deliver, then check the result.',
    why: 'A shared scope gives everyone the same outcome to work toward.',
    edgeCases: 'Open questions stay visible until the team records an answer.',
  };
  const diagrams = mount.diagrams ?? [{ title: label, ...defaultSummary }];
  if (!Array.isArray(diagrams) || !diagrams.length) throw Error(`Blueprint "${slug}" needs at least one diagram`);
  const paths = [join(dir, 'index.html')];
  const sections = diagrams.map((entry, index) => {
    if (!isText(entry?.title) || summaryFields.some(([, key]) => !isText(entry[key]))) {
      throw Error(`Blueprint "${slug}" diagram ${index + 1} needs a title and all three summary fields`);
    }
    const diagram = `drawing-${index + 1}.svg`;
    if (entry.svg !== undefined) {
      if (!isText(entry.svg) || !entry.svg.toLowerCase().endsWith('.svg')) throw Error('Diagram svg must name a local SVG file');
      copyFileSync(resolve(source, entry.svg), join(target, diagram), constants.COPYFILE_EXCL);
    } else {
      writeFileSync(join(target, diagram), drawing, { flag: 'wx' });
    }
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
  return { mount: { slug, label, dir, ...(publishedDocsUrl ? { publishedDocsUrl } : {}) }, paths };
}

function publish(stage, destination, paths, force) {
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
const backups = board => existsSync(backupRoot(board))
  ? readdirSync(backupRoot(board)).filter(name => existsSync(join(backupRoot(board), name, 'manifest.json'))).sort() : [];

function restore(board, backup) {
  const manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8'));
  for (const file of [...manifest.replaced, ...manifest.added]) {
    if (!/^\w[\w.-]*$/.test(file)) throw Error(`Unexpected file "${file}" in the saved runtime`);
  }
  for (const file of manifest.replaced) swapIn(join(backup, file), join(board, file));
  for (const file of manifest.added) rmSync(join(board, file), { force: true });
  rmSync(backup, { recursive: true, force: true });
  if (!backups(board).length) rmSync(backupRoot(board), { recursive: true, force: true });
  return manifest;
}

// Replaces a board's runtime with this template's and writes no data file. The server restarts on the new
// runtime before the page changes, so an open board reloads once, onto a page its server can already serve.
async function upgrade(values) {
  const board = boardDir(values);
  const changed = files.filter(file => !sameFile(join(templates, file), join(board, file)));
  const from = runtimeOf(board);
  if (!changed.length) return console.log(`${board} already runs runtime ${runtime.version}. Nothing to do.`);
  const validate = (script, extra = []) => existsSync(script)
    ? spawnSync(process.execPath, [script, 'validate', '--strict', '--dir', board, ...extra], { encoding: 'utf8' }) : { status: 1, stderr: 'no updater' };
  const current = validate(join(board, 'board-update.mjs'));
  const next = validate(join(templates, 'board-update.mjs'), ['--contract', join(templates, 'board-contract.json')]);
  if (next.status !== 0) {
    const detail = (next.stderr || next.stdout).trim();
    if (current.status === 0 && !values.force) {
      throw Error(`This board's data passes its current runtime but not ${runtime.version}:\n  ${detail}\nNothing was changed. Fix the data, or pass --force to upgrade anyway.`);
    }
    console.log(`note: strict validation does not pass${current.status === 0 ? '' : ' (it did not before the upgrade either)'}: ${detail}`);
  }
  console.log(`${board}\n  runtime ${from} → ${runtime.version}\n  ${changed.length} of ${files.length} runtime files change: ${changed.join(', ')}`);
  if (values['dry-run']) return console.log('  Dry run: nothing was written.');

  const before = dataFingerprint(board);
  const backup = join(backupRoot(board), new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(backup, { recursive: true });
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
  for (const old of backups(board).slice(0, -3)) rmSync(join(backupRoot(board), old), { recursive: true, force: true });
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
  console.log(`  Verify: node ${join(templates, 'verify-board.mjs')} --dir ${board}`);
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
  const options = Object.fromEntries(['dir', 'project', 'title', 'port', 'github', 'coordinator-thread-file', 'mode', 'manifest']
    .map(name => [name, { type: 'string' }]));
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ...options, force: { type: 'boolean' }, help: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, 'no-restart': { type: 'boolean' } } });
  const [command] = positionals;
  if (positionals.length > 1 || (command !== undefined && !['upgrade', 'rollback'].includes(command))) throw Error(usage);
  if (values.help) console.log(usage);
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
      const paths = [...files, 'config.json', 'state.json', 'how-it-works.json', ...drawings.flatMap(drawing => drawing.paths)];
      publish(stage, destination, paths, values.force);
      console.log(`Created ${destination} (strict validation passed)`);
      for (const line of checked.stdout.split('\n').filter(line => /^  note:/.test(line))) console.log(line);
    } finally {
      rmSync(stage, { force: true, recursive: true });
    }
  }
} catch (error) {
  console.error(`init-board: ${error.message}`);
  process.exitCode = 1;
}
