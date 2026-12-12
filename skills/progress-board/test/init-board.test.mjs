import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const templates = join(import.meta.dirname, '../templates');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (path, data) => writeFileSync(path, JSON.stringify(data));
const cli = (...args) => spawnSync(process.execPath, [join(templates, 'init-board.mjs'), ...args], { encoding: 'utf8' });
function ok(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'scaffold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const board = join(root, 'board');
  const create = (manifest, ...args) => {
    const file = join(root, 'manifest.json');
    if (manifest) write(file, manifest);
    return cli('--dir', board, '--project', 'Sample', ...args, ...(manifest ? ['--manifest', file] : []));
  };
  return { root, board, create, state: () => read(join(board, 'state.json')), guide: () => read(join(board, 'how-it-works.json')) };
}
const batch = (id, progress, gate) => ({
  id, name: `Report ${id}`, progress, gates: { Build: gate, Merged: progress === 100 ? 'done' : 'pending' },
  explain: { what: 'Export a report.', why: 'Read it offline.', now: `The build is ${gate}.` },
});

for (const mode of ['standard', 'time-warp']) test(`A new ${mode} board distinguishes a plan from work in flight`, t => {
  const { create, state, guide, board } = fixture(t);
  ok(create(null, '--mode', mode));
  const { brief, batches, ci, quality } = state();
  assert.equal(batches.length, 1);
  assert.equal(brief.generated, true);
  assert.deepEqual([brief.live, brief.in_flight, brief.on_you, ci, quality], [[], [], [], [], []]);
  assert.ok(Date.parse(brief.updated_at) > 0);
  assert.equal(!!guide().demo, mode === 'time-warp');
  if (mode === 'time-warp') assert.deepEqual(Object.keys(batches[0].gates),
    ['Gate 1', 'Build', 'Gate 2', 'Gate 3', 'Merged', 'Release']);
  assert.deepEqual(guide().phaseDefinitions.map(phase => phase.gate), Object.keys(batches[0].gates));
  const { runtime } = read(join(templates, 'board-contract.json'));
  for (const file of runtime.files) assert.deepEqual(readFileSync(join(board, file)), readFileSync(join(templates, file)));
});

test('An imported project without an authored readout uses its own work and never treats merged as live', t => {
  const { create, state, guide } = fixture(t);
  const batches = [batch('export', 100, 'done'), batch('access', 50, 'building'), batch('print', 0, 'pending')];
  ok(create({ state: { batches } }));
  const { brief } = state();
  assert.deepEqual(brief.in_flight.map(row => row.batch), ['access']);
  assert.deepEqual(brief.live, []);
  assert.doesNotMatch(brief.headline, /first workstream/i);
  assert.deepEqual(guide().phaseDefinitions.map(phase => phase.gate), ['Build', 'Merged']);
  assert.equal(guide().batchStories.export.generated, true);
  assert.equal(guide().batchStories.export.after, batches[0].explain.now);
});

test('Merged and live are separate stages and proof is never invented for a completed import', t => {
  const { create, state, guide } = fixture(t);
  const work = batch('download', 100, 'done');
  work.gates.Live = 'done';
  ok(create({ state: { batches: [work] } }));
  const { brief } = state();
  assert.deepEqual(brief.live, []);
  assert.deepEqual(brief.in_flight, []);
  assert.match(brief.headline, /finished/);
  const [, merged, live] = guide().phaseDefinitions;
  assert.notEqual(merged.id, live.id);
  assert.notEqual(merged.purpose, live.purpose);
});

test('An authored project keeps its exact readout, workflow, stories and approved diagrams', t => {
  const { create, state, guide, root, board } = fixture(t);
  const example = key => read(join(templates, `${key}.example.json`));
  const input = { state: example('state'), config: example('config'), guide: example('how-it-works') };
  const dir = input.config.blueprints[0].dir;
  cpSync(join(templates, dir), join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, 'private.md'), 'Unrelated file.');
  writeFileSync(join(root, dir, 'notes.md'), '## Scope');
  const viewer = join(root, dir, 'index.html');
  writeFileSync(viewer, readFileSync(viewer, 'utf8').replace('"sections":', '"links": [{"href": "notes.md#scope"}], "sections":'));
  ok(create(input));
  assert.deepEqual(state().brief, input.state.brief);
  assert.deepEqual(guide(), input.guide);
  for (const asset of ['index.html', 'drawing-1.svg', 'notes.md']) {
    assert.deepEqual(readFileSync(join(board, dir, asset)), readFileSync(join(root, dir, asset)));
  }
  assert(!existsSync(join(board, dir, 'private.md')));
});

test('Missing and linked diagrams fail before publishing a board', t => {
  const { create, board, root } = fixture(t);
  const dir = join(root, 'drawing');
  cpSync(join(templates, 'blueprints/workspace-exports'), dir, { recursive: true });
  const input = { blueprints: [{ slug: 'export', dir: 'drawing' }] };
  const asset = join(dir, 'drawing-1.svg');
  rmSync(asset);
  assert.notEqual(create(input).status, 0);
  symlinkSync(join(templates, 'blueprints/workspace-exports/drawing-1.svg'), asset);
  assert.notEqual(create(input).status, 0);
  assert(!existsSync(board));
});

test('A custom viewer requires a real local drawing with the authored explanation', t => {
  const { create, board, root } = fixture(t);
  const diagram = { title: 'Approve a report', what: 'Read it.', why: 'Check totals.', edgeCases: 'Flag a missing total.' };
  const input = { blueprints: [{ slug: 'approval', diagrams: [diagram] }] };
  assert.notEqual(create(input).status, 0);
  const source = join(templates, 'blueprints/workspace-exports/drawing-1.svg');
  diagram.svg = 'chart.svg';
  cpSync(source, join(root, diagram.svg));
  ok(create(input));
  const folder = join(board, 'blueprints/approval');
  assert.deepEqual(readFileSync(join(folder, 'drawing-1.svg')), readFileSync(source));
  assert(readFileSync(join(folder, 'index.html'), 'utf8').includes(diagram.edgeCases));
});

test('Invalid manifest shape and missing proof never silently produce a starter board', t => {
  const { create, board } = fixture(t);
  for (const manifest of [{ batches: [] }, { state: [] }, { config: 'name' }, { guide: null }]) {
    assert.notEqual(create(manifest).status, 0);
  }
  const result = create({ state: { batches: [{ ...batch('export', 100, 'done'), tests: '12 / 12' }] } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /timing/);
  assert(!existsSync(board));
});

test('A dry run cannot create a board or apply a rollback', t => {
  const { board, create } = fixture(t);
  create(null, '--dry-run');
  assert(!existsSync(board));
  ok(create());
  writeFileSync(join(board, 'board.css'), '/* older board */');
  ok(cli('upgrade', '--dir', board, '--no-restart'));
  cli('rollback', '--dry-run', '--dir', board, '--no-restart');
  assert.deepEqual(readFileSync(join(board, 'board.css')), readFileSync(join(templates, 'board.css')));
});

test('A damaged backup cannot restore part of the runtime or remove a project file', t => {
  const { board, state, create } = fixture(t);
  ok(create());
  const original = state();
  writeFileSync(join(board, 'board.css'), '/* older board */');
  ok(cli('upgrade', '--dir', board, '--no-restart'));
  const backups = join(board, '.runtime-backup');
  const file = join(backups, readdirSync(backups)[0], 'manifest.json');
  write(file, { ...read(file), added: ['state.json'] });
  assert.notEqual(cli('rollback', '--dir', board, '--no-restart').status, 0);
  assert.deepEqual(state(), original);
  assert.deepEqual(readFileSync(join(board, 'board.css')), readFileSync(join(templates, 'board.css')));
});

test('Upgrade and rollback preserve data and never replace a linked runtime file', t => {
  const { board, create, root } = fixture(t);
  ok(create());
  const css = join(board, 'board.css');
  rmSync(css);
  symlinkSync(join(templates, 'board.css'), css);
  assert.notEqual(cli('upgrade', '--dir', board, '--no-restart').status, 0);
  rmSync(css);
  const previous = '/* older board */';
  writeFileSync(css, previous);
  const data = ['state.json', 'config.json', 'how-it-works.json'].map(file => join(board, file));
  const snapshot = () => data.map(file => readFileSync(file, 'utf8'));
  const original = snapshot();
  ok(cli('upgrade', '--dir', board, '--no-restart'));
  const marker = join(root, 'board/.runtime-backup/keep.txt');
  writeFileSync(marker, 'keep');
  assert.deepEqual(snapshot(), original);
  ok(cli('rollback', '--dir', board, '--no-restart'));
  assert.equal(readFileSync(css, 'utf8'), previous);
  assert.equal(readFileSync(marker, 'utf8'), 'keep');
  assert.deepEqual(snapshot(), original);
});

test('Rollback checks every filename and destination before replacing the first file', t => {
  const { board, create } = fixture(t);
  ok(create());
  const page = join(board, 'index.html');
  const css = join(board, 'board.css');
  writeFileSync(page, '<title>Previous board</title>');
  rmSync(css);
  ok(cli('upgrade', '--dir', board, '--no-restart'));
  const backups = join(board, '.runtime-backup');
  const file = join(backups, readdirSync(backups)[0], 'manifest.json');
  const manifest = read(file);
  function refuse() {
    assert.notEqual(cli('rollback', '--dir', board, '--no-restart').status, 0);
    assert.deepEqual(readFileSync(page), readFileSync(join(templates, 'index.html')));
    assert(existsSync(file));
  }
  for (const invalid of [{ added: ['board.css', 'board.css'] }, { replaced: ['index.html', 'index.html'] }, { added: ['index.html'] }]) {
    write(file, { ...manifest, ...invalid });
    refuse();
  }
  write(file, manifest);
  rmSync(css);
  symlinkSync(join(templates, 'board.css'), css);
  refuse();
  rmSync(css);
  mkdirSync(css);
  refuse();
});

for (const name of ['owner-replies.json', '.last-viewed.json']) test(`Forced creation cannot attach another project's ${name}`, t => {
  const { board, create, state } = fixture(t);
  ok(create());
  const before = state();
  const history = join(board, name);
  write(history, name === 'owner-replies.json' ? [] : { opened_at: new Date().toISOString() });
  const saved = readFileSync(history);
  for (const args of [['--project', 'Other'], ['--project', 'Sample', '--github', 'example/another-repo']]) {
    const result = cli('--dir', board, '--force', ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /history|another project/);
    assert.deepEqual(readFileSync(history), saved);
    assert.deepEqual(state(), before);
  }
  ok(create(null, '--force'));
  assert.deepEqual(readFileSync(history), saved);
  rmSync(join(board, 'config.json'));
  assert.notEqual(create(null, '--force').status, 0);
  assert.deepEqual(readFileSync(history), saved);
});
