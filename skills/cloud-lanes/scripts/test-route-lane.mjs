#!/usr/bin/env node
// Self-test for route-lane.mjs. Run: node test-route-lane.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Pin synthetic settings so the user's private config never leaks into (or breaks) this test.
const settingsDir = mkdtempSync(join(tmpdir(), 'route-lane-settings-'));
process.env.AGENT_TOOLS_CONFIG = join(settingsDir, 'agent-tools.json');
writeFileSync(process.env.AGENT_TOOLS_CONFIG, JSON.stringify({
  privatePathPatterns: ['private-work'],
  slack: { dotChannelId: 'DM_CHANNEL_EXAMPLE', dotMention: '<@BOT_USER_EXAMPLE>' },
}));
const { planRoutes, pathsOverlap, parseArgs } = await import('./route-lane.mjs');

const ROUTER = join(dirname(fileURLToPath(import.meta.url)), 'route-lane.mjs');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const one = (task, opts) => planRoutes([task], opts).plan[0];
const byId = (result) => Object.fromEntries(result.plan.map((p) => [p.id, p]));

// Local-only guards.
for (const kind of ['playwright', 'docker', 'postgres', 'browser', 'ui', 'migration', 'ops']) {
  test(`kind ${kind} -> local-studio`, () => {
    assert.equal(one({ title: 'x', kind, files: ['src/a.ts'] }).lane, 'local-studio');
  });
}
test('--private-data flag -> local-studio and cloudBlocked', () => {
  const p = one({ title: 'x', kind: 'docs', files: ['README.md'], privateData: true });
  assert.equal(p.lane, 'local-studio');
  assert.equal(p.cloudBlocked, true);
});
test('configured private path (any case) -> local-studio and cloudBlocked', () => {
  const p = one({ title: 'x', kind: 'refactor', files: ['Private-Work/deals/q3.json'] });
  assert.equal(p.lane, 'local-studio');
  assert.equal(p.cloudBlocked, true);
});
test('.env file -> cloudBlocked', () => {
  assert.equal(one({ title: 'x', kind: 'static', files: ['app/.env.local'] }).cloudBlocked, true);
});
test('needsLocalDb / needsBrowser / needsDocker / needsHostOps -> local-studio', () => {
  for (const flag of ['needsLocalDb', 'needsBrowser', 'needsDocker', 'needsHostOps']) {
    assert.equal(one({ title: 'x', kind: 'unit', files: ['src/a.ts'], [flag]: true }).lane, 'local-studio', flag);
  }
});
test('migration / e2e / Dockerfile / .sql / .envrc paths force local even for static kinds', () => {
  for (const f of ['db/migrations/0001.ts', 'e2e/login.spec.ts', 'Dockerfile', 'Dockerfile.dev', 'compose.override.yml', 'schema/views.sql', 'playwright.config.ts', '.envrc', '.env-local']) {
    assert.equal(one({ title: 'x', kind: 'static', files: [f] }, { prefer: 'codex-cloud' }).lane, 'local-studio', f);
  }
});
test('local guards win over --prefer', () => {
  assert.equal(one({ title: 'x', kind: 'playwright', files: ['a.ts'] }, { prefer: 'claude-cloud' }).lane, 'local-studio');
});
test('private-data task is never placed on a cloud lane in a big batch', () => {
  const tasks = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, title: 'x', kind: 'unit', files: [`src/m${i}.py`] }));
  tasks.push({ id: 'p', title: 'x', kind: 'unit', files: ['src/p.py'], privateData: true });
  assert.equal(byId(planRoutes(tasks)).p.lane, 'local-studio');
});

// 2-slot local concurrency.
test('3rd local task queues to wave 2 with 2 local slots', () => {
  const r = planRoutes(['a', 'b', 'c'].map((id) => ({ id, title: id, kind: 'playwright', files: [`e2e/${id}.spec.ts`] })));
  assert.deepEqual(r.plan.map((p) => p.wave), [1, 1, 2]);
  assert.equal(r.deferrals[0].id, 'c');
  assert.match(r.deferrals[0].because[0], /local-studio full/);
});
test('--local-slots 3 fits three local tasks in wave 1', () => {
  const r = planRoutes(['a', 'b', 'c'].map((id) => ({ id, title: id, kind: 'docker', files: [`${id}/Dockerfile`] })), { localSlots: 3 });
  assert.deepEqual(r.plan.map((p) => p.wave), [1, 1, 1]);
});
test('cloud tasks do not consume local slots', () => {
  const r = planRoutes([
    { id: 'l1', title: 'x', kind: 'postgres', files: ['a.sql'] },
    { id: 'l2', title: 'x', kind: 'postgres', files: ['b.sql'] },
    { id: 'c1', title: 'x', kind: 'unit', files: ['src/c.py'] },
  ]);
  assert.deepEqual(r.plan.map((p) => [p.lane, p.wave]), [['local-studio', 1], ['local-studio', 1], ['codex-cloud', 1]]);
});

// Cloud routing.
test('front-end refactor -> claude-cloud', () => {
  assert.equal(one({ title: 'x', kind: 'refactor', files: ['web/components/Card.tsx', 'web/card.css'] }).lane, 'claude-cloud');
});
test('backend unit test -> codex-cloud', () => {
  assert.equal(one({ title: 'x', kind: 'unit', files: ['src/foreman/dispatch.py'] }).lane, 'codex-cloud');
});
test('complexity fix and static check -> codex-cloud', () => {
  assert.equal(one({ title: 'x', kind: 'complexity', files: ['src/server/route.ts'] }).lane, 'codex-cloud');
  assert.equal(one({ title: 'x', kind: 'static', files: ['src/lib/util.ts'] }).lane, 'codex-cloud');
});
test('cross-cutting chore -> dot-codex', () => {
  assert.equal(one({ title: 'x', kind: 'docs', files: ['docs/'], crossCutting: true }).lane, 'dot-codex');
});
test('--prefer overrides cloud affinity (including cross-cutting & front-end) while local guards still win', () => {
  const r = byId(planRoutes([
    { id: 'b', title: 'x', kind: 'unit', files: ['src/b.py'] },
    { id: 'f', title: 'x', kind: 'refactor', files: ['src/F.tsx'] },
    { id: 'c', title: 'x', kind: 'docs', files: ['docs/d.md'], crossCutting: true },
  ], { prefer: 'codex-cloud' }));
  assert.equal(r.b.lane, 'codex-cloud');
  assert.equal(r.f.lane, 'codex-cloud');
  assert.equal(r.c.lane, 'codex-cloud');
});
test('equivalent dot paths and repo-root "." collide across waves', () => {
  const r1 = byId(planRoutes([
    { id: 'a', title: 'A', kind: 'unit', files: ['src/a.py'] },
    { id: 'b', title: 'B', kind: 'playwright', files: ['src/./a.py'] },
  ]));
  assert.notEqual(r1.a.wave, r1.b.wave);
  const r2 = byId(planRoutes([
    { id: 'a', title: 'A', kind: 'unit', files: ['.'] },
    { id: 'b', title: 'B', kind: 'unit', files: ['src/a.py'] },
  ]));
  assert.notEqual(r2.a.wave, r2.b.wave);
});
test('batch of 3 default cloud tasks round-robins across all three cloud lanes', () => {
  const r = planRoutes(['a', 'b', 'c'].map((id) => ({ id, title: id, kind: 'unit', files: [`src/${id}.py`] })));
  assert.equal(r.options.balanced, true);
  assert.deepEqual(r.plan.map((p) => p.lane), ['codex-cloud', 'claude-cloud', 'dot-codex']);
  assert.deepEqual(r.plan.map((p) => p.wave), [1, 1, 1]);
});
test('batch of 2 cloud tasks is not balanced', () => {
  const r = planRoutes(['a', 'b'].map((id) => ({ id, title: id, kind: 'unit', files: [`src/${id}.py`] })));
  assert.deepEqual(r.plan.map((p) => p.lane), ['codex-cloud', 'codex-cloud']);
});
test('dot-codex runs one job per wave; round-robin skips a full Dot lane', () => {
  const r = planRoutes(Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, title: 'x', kind: 'docs', files: [`docs/${i}.md`] })));
  const dotWave1 = r.plan.filter((p) => p.lane === 'dot-codex' && p.wave === 1);
  assert.equal(dotWave1.length, 1);
  assert.ok(r.plan.every((p) => p.wave === 1), 'six tasks fit wave 1 across 3+3+1 cloud slots');
});
test('strong Dot affinity queues a second cross-cutting job to wave 2', () => {
  const r = planRoutes(['a', 'b'].map((id) => ({ id, title: id, kind: 'refactor', files: [`${id}/`], crossCutting: true })));
  assert.deepEqual(r.plan.map((p) => [p.lane, p.wave]), [['dot-codex', 1], ['dot-codex', 2]]);
});

// Collect hints use only verified commands.
test('collect hints per lane', () => {
  assert.match(one({ title: 'x', kind: 'refactor', files: ['a.tsx'] }).collect, /claude --teleport/);
  assert.match(one({ title: 'x', kind: 'unit', files: ['a.py'] }).collect, /codex cloud status .* codex cloud diff .* codex cloud apply/);
  assert.match(one({ title: 'x', kind: 'docs', files: ['a.md'], crossCutting: true }).collect, /BUILT: PR <url> HEAD <sha>/);
});
test('dispatch hints per lane', () => {
  assert.match(one({ title: 'x', kind: 'refactor', files: ['a.tsx'] }).dispatch, /^claude --cloud /);
  assert.match(one({ title: 'x', kind: 'unit', files: ['a.py'] }).dispatch, /^codex cloud exec --env <ENV_ID> --branch /);
  assert.match(one({ title: 'x', kind: 'docs', files: ['a.md'], crossCutting: true }).dispatch, /^Slack DM DM_CHANNEL_EXAMPLE: "<@BOT_USER_EXAMPLE> \[orch\]/);
});
test('unset Slack settings fall back to placeholders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'route-lane-empty-'));
  const file = join(dir, 'agent-tools.json');
  writeFileSync(file, '{}');
  const out = execFileSync('node', ['--input-type=module', '-e',
    `import { dispatchHint } from ${JSON.stringify(ROUTER)}; console.log(dispatchHint('dot-codex', { title: 't' }, 1));`],
    { encoding: 'utf8', env: { ...process.env, AGENT_TOOLS_CONFIG: file } });
  assert.match(out, /^Slack DM <SLACK_DM_CHANNEL>: "<DOT_MENTION> \[orch\]/);
});

// Cross-family review.
test('Claude-built -> codex reviewer', () => {
  const p = one({ title: 'x', kind: 'docs', files: ['ui/Readme.tsx'] });
  assert.deepEqual([p.lane, p.builderFamily, p.reviewerFamily], ['claude-cloud', 'claude', 'codex']);
});
test('Codex-built and Dot-built -> claude reviewer', () => {
  assert.equal(one({ title: 'x', kind: 'unit', files: ['a.py'] }).reviewerFamily, 'claude');
  assert.equal(one({ title: 'x', kind: 'docs', files: ['a.md'], crossCutting: true }).reviewerFamily, 'claude');
});
test('local builder family defaults to codex and can be flipped', () => {
  assert.equal(one({ title: 'x', kind: 'ui', files: ['a.tsx'] }).reviewerFamily, 'claude');
  assert.equal(one({ title: 'x', kind: 'ui', files: ['a.tsx'], builderFamily: 'claude' }).reviewerFamily, 'codex');
});

// File conflicts.
test('pathsOverlap is case-insensitive and directory-aware', () => {
  assert.ok(pathsOverlap('Src/App.TS', './src/app.ts'));
  assert.ok(pathsOverlap('src/lib', 'SRC/LIB/x.ts'));
  assert.ok(!pathsOverlap('src/lib', 'src/library.ts'));
});
test('same file in different case across local + cloud is never concurrent', () => {
  const r = planRoutes([
    { id: 'loc', title: 'x', kind: 'playwright', files: ['src/Checkout.ts'] },
    { id: 'cld', title: 'x', kind: 'unit', files: ['SRC/checkout.ts'] },
  ]);
  const p = byId(r);
  assert.equal(p.loc.wave, 1);
  assert.equal(p.cld.wave, 2);
  assert.match(r.deferrals[0].because[0], /overlaps loc/);
});
test('directory claim blocks a file inside it in the same wave', () => {
  const r = byId(planRoutes([
    { id: 'a', title: 'x', kind: 'refactor', files: ['src/api/'] },
    { id: 'b', title: 'x', kind: 'unit', files: ['src/API/users.py'] },
  ]));
  assert.notEqual(r.a.wave, r.b.wave);
});
test('disjoint files share a wave', () => {
  const r = planRoutes([
    { id: 'a', title: 'x', kind: 'unit', files: ['src/a.py'] },
    { id: 'b', title: 'x', kind: 'unit', files: ['src/b.py'] },
  ]);
  assert.deepEqual(r.plan.map((p) => p.wave), [1, 1]);
});
test('unscoped task (no files) runs alone in its wave', () => {
  const r = planRoutes([
    { id: 'a', title: 'x', kind: 'unit', files: ['src/a.py'] },
    { id: 'u', title: 'x', kind: 'docs' },
  ]);
  assert.equal(byId(r).u.wave, 2);
});

// Input validation.
test('rejects unknown kind, grok prefer, duplicate ids, bad slots', () => {
  assert.throws(() => one({ title: 'x', kind: 'grok' }), /kind/);
  assert.throws(() => planRoutes([{ title: 'x', kind: 'docs' }], { prefer: 'grok' }), /--prefer/);
  assert.throws(() => planRoutes([{ id: 'a', title: 'x', kind: 'docs' }, { id: 'a', title: 'y', kind: 'docs' }]), /duplicate/);
  assert.throws(() => planRoutes([{ title: 'x', kind: 'docs' }], { localSlots: 0 }), /local-slots/);
});
test('plan is deterministic', () => {
  const tasks = Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, title: 'x', kind: i % 3 ? 'unit' : 'playwright', files: [`f${i % 4}.py`] }));
  assert.deepEqual(planRoutes(tasks), planRoutes(tasks));
});
test('parseArgs rejects unknown flags and missing values', () => {
  assert.throws(() => parseArgs(['--bogus']), /unknown/);
  assert.throws(() => parseArgs(['--kind']), /needs a value/);
});

// CLI end to end.
test('CLI single-task --json', () => {
  const out = JSON.parse(execFileSync('node', [ROUTER, '--title', 'Fix lint', '--kind', 'static', '--files', 'src/a.ts,src/b.ts', '--json'], { encoding: 'utf8' }));
  assert.equal(out.plan[0].lane, 'codex-cloud');
  assert.deepEqual(out.plan[0].files, ['src/a.ts', 'src/b.ts']);
});
test('CLI single-task --private-data', () => {
  const out = JSON.parse(execFileSync('node', [ROUTER, '--title', 'x', '--kind', 'docs', '--private-data', '--json'], { encoding: 'utf8' }));
  assert.equal(out.plan[0].lane, 'local-studio');
});
test('CLI --tasks file with --prefer and --local-slots, text output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'route-lane-'));
  const file = join(dir, 'tasks.json');
  writeFileSync(file, JSON.stringify({ tasks: [
    { id: 'a', title: 'A', kind: 'unit', files: ['a.py'] },
    { id: 'b', title: 'B', kind: 'playwright', files: ['e2e/b.spec.ts'] },
  ] }));
  const out = execFileSync('node', [ROUTER, '--tasks', file, '--local-slots', '1', '--prefer', 'claude-cloud'], { encoding: 'utf8' });
  assert.match(out, /a \[claude-cloud wave 1\]/);
  assert.match(out, /b \[local-studio wave 1\]/);
  assert.match(out, /built by claude -> codex reviewer/);
});
test('CLI exits 2 on bad input', () => {
  const r = spawnSync('node', [ROUTER, '--title', 'x', '--kind', 'nope'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /kind "nope"/);
});

let passed = 0;
const failures = [];
for (const [name, fn] of tests) {
  try { fn(); passed += 1; } catch (error) { failures.push([name, error]); }
}
for (const [name, error] of failures) console.error(`FAIL ${name}\n  ${error.message}`);
console.log(`${passed}/${tests.length} passed`);
process.exitCode = failures.length === 0 ? 0 : 1;
