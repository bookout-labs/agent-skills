import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function board(t, env = {}) {
  const root = await mkdtemp(join(tmpdir(), 'board-http-'));
  const file = name => join(root, name);
  const save = async (name, data) => {
    await writeFile(file(name + '.next'), typeof data === 'string' ? data : JSON.stringify(data));
    await rename(file(name + '.next'), file(name));
  };
  for (const name of ['server.mjs', 'board-model.mjs', 'board.css', 'board.js', 'index.html']) {
    await copyFile(join(import.meta.dirname, '..', 'templates', name), file(name));
  }
  await save('config.json', { projectName: 'Sample', githubOwner: 'example', githubRepo: 'sample',
    liveSync: { enabled: false, fileLeasesPath: 'leases.json' } });
  await save('state.json', { batches: [{ name: 'First' }] });
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: root, env: { DASHBOARD_PORT: '0', PATH: '', ...env }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill();
      await stopped;
    }
    await rm(root, { recursive: true, force: true });
  });
  const [banner] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(15000) });
  const base = 'http://127.0.0.1:' + String(banner).match(/localhost:(\d+)/)[1];
  return { root, save, get: (path, init) => fetch(base + path, { signal: AbortSignal.timeout(15000), ...init }) };
}

test('runtime assets compress, revalidate and invalidate after a same-length replacement', async t => {
  const { save, get } = await board(t);
  const request = (encoding, tag) => get('/board.css', { headers: {
    'Accept-Encoding': encoding, ...(tag && { 'If-None-Match': tag }),
  } });
  const first = await request('gzip');
  assert.equal(first.headers.get('content-encoding'), 'gzip');
  assert.equal(first.headers.get('vary'), 'Accept-Encoding');
  const css = await first.text();
  const tag = first.headers.get('etag');
  assert.ok(tag);
  assert(Number(first.headers.get('content-length')) < Buffer.byteLength(css));
  assert.equal((await request('gzip', tag)).status, 304);
  const plain = await request('gzip;q=0, identity');
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), css);
  const edited = css.replace(/[a-z]/, '1');
  await save('board.css', edited);
  const next = await request('gzip', tag);
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.get('etag'), tag);
  assert.equal(await next.text(), edited);
  const state = await get('/api/state');
  assert.equal(state.headers.get('cache-control'), 'no-store');
  assert.equal((await state.json()).batches[0].name, 'First');
});

test('paused sources stay off, host-side links stay disabled and a broken config cannot crash the server', async t => {
  const { save, get } = await board(t);
  const sync = async () => (await get('/api/live-sync')).json();
  assert.deepEqual(await sync(), { enabled: false });
  const link = await get('/api/open-url', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://github.com/example/sample/pull/1' }) });
  assert.equal(link.status, 400);
  await save('config.json', { snapshotAt: '2026-01-01T12:00:00Z', liveSync: { fileLeasesPath: 'leases.json' } });
  assert.deepEqual(await sync(), { enabled: false });
  await save('config.json', '{');
  assert.deepEqual(await sync(), { enabled: false });
  await save('config.json', { projectName: 'Recovered' });
  assert.equal((await (await get('/api/state')).json()).config.projectName, 'Recovered');
});

test('verification reads an archive without activating sources, saving replies or counting a visit', async t => {
  const { root, get, save } = await board(t, { DASHBOARD_OFFLINE: '1' });
  const snapshotAt = '2026-01-01T12:00:00Z';
  await save('config.json', { projectName: 'Snapshot', snapshotAt, liveSync: { fileLeasesPath: 'leases.json' } });
  await save('leases.json', { leases: [{ glob: 'src/**' }] });
  assert.equal((await (await get('/api/state')).json()).config.snapshotAt, snapshotAt);
  assert.deepEqual(await (await get('/api/live-sync')).json(), { enabled: false });
  const receipt = [{ id: 'pending', title: 'Choice', answer: 'Yes', saved_at: snapshotAt, delivered: false }];
  await save('owner-replies.json', receipt);
  const before = await readdir(root);
  const page = await get('/', { headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' } });
  assert.equal(page.status, 200);
  await page.text();
  assert.equal((await get('/api/owner-reply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'pending', resend: true }) })).status, 403);
  assert.deepEqual(await readdir(root), before);
  assert.equal(await readFile(join(root, 'owner-replies.json'), 'utf8'), JSON.stringify(receipt));
});

test('an open board receives atomic edits, versioned guides and shared model changes', async t => {
  const { get, save } = await board(t);
  const stream = (await get('/api/events')).body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  async function next() {
    while (!pending.includes('\n\n')) {
      const { value, done } = await stream.read();
      if (done) return;
      pending += value;
    }
    const [frame, ...rest] = pending.split('\n\n');
    pending = rest.join('\n\n');
    const [name, payload] = frame.split('\n');
    return { type: name.slice(7), data: JSON.parse(payload.slice(6)) };
  }
  try {
    assert.equal((await next()).data.batches[0].name, 'First');
    assert.deepEqual(await next(), { type: 'live', data: { enabled: false } });
    await save('state.json', { batches: [{ name: 'Second' }] });
    assert.equal((await next()).data.batches[0].name, 'Second');
    await save('how-it-works.json', { phaseDefinitions: ['New'] });
    const guide = await next();
    assert.equal(guide.type, 'guide');
    assert.deepEqual(guide.data.phaseDefinitions, ['New']);
    assert.equal(guide.data.guide_mtime, (await (await get('/api/state')).json()).guide_mtime);
    await save('board-model.mjs', '// New calculations');
    assert.equal((await next()).type, 'reload');
    await save('state.json', '{');
    assert.equal(await next(), undefined, 'A broken snapshot must let the page fall back to polling');
  } finally {
    await stream.cancel();
  }
});
