import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { plan } from '../install.ts';

const REPO = join(import.meta.dirname, '..');
const INSTALL = join(REPO, 'install.ts');

let home: string;
const run = (...args: string[]) => spawnSync(process.execPath, [INSTALL, '--home', home, ...args], { encoding: 'utf8' });

const skills = readdirSync(join(REPO, 'skills')).filter((name) => statSync(join(REPO, 'skills', name)).isDirectory());
const links = () => plan(REPO, home);

function assertInstalled(): void {
  for (const link of links()) {
    assert.ok(lstatSync(link.target).isSymbolicLink(), `${link.target} is a link`);
    assert.equal(readlinkSync(link.target), link.source);
  }
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'install-home-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('plan', () => {
  test('covers every skill, non-test bin file and rule (twice)', () => {
    const targets = links().map((link) => link.target);
    for (const name of skills) assert.ok(targets.includes(join(home, '.agents/skills', name)), name);
    assert.ok(!targets.some((target) => /\/bin\/test-[^/]*\.ts$/.test(target)), 'test files are not installed');
    for (const name of readdirSync(join(REPO, 'rules'))) {
      assert.ok(targets.includes(join(home, '.claude/rules', name)));
      assert.ok(targets.includes(join(home, '.gemini/config/rules', name)));
    }
  });
});

describe('install', () => {
  test('a fresh install links everything and --check passes', () => {
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assertInstalled();
    const check = run('--check');
    assert.equal(check.status, 0, check.stdout);
    assert.match(check.stdout, /RESULT: OK/);
  });

  test('a second run changes nothing', () => {
    run();
    const again = run();
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^0 linked, \d+ already current, 0 backed up$/m);
    assert.ok(!existsSync(join(home, '.local/share')), 'no backup folder on an idempotent run');
    assertInstalled();
  });

  test('a pre-existing folder and a wrong link are moved to a backup, not deleted', () => {
    const skill = skills[0] ?? '';
    const occupied = join(home, '.agents/skills', skill);
    mkdirSync(occupied, { recursive: true });
    writeFileSync(join(occupied, 'mine.txt'), 'keep me');
    const rule = readdirSync(join(REPO, 'rules'))[0] ?? '';
    const wrong = join(home, '.claude/rules', rule);
    mkdirSync(join(home, '.claude/rules'), { recursive: true });
    symlinkSync('/nonexistent/elsewhere.md', wrong);

    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assertInstalled();
    const backups = readdirSync(join(home, '.local/share')).filter((name) => name.startsWith('agent-skills-backup-'));
    assert.equal(backups.length, 1);
    const backup = join(home, '.local/share', backups[0] ?? '');
    assert.equal(readFileSync(join(backup, '.agents/skills', skill, 'mine.txt'), 'utf8'), 'keep me');
    assert.equal(readlinkSync(join(backup, '.claude/rules', rule)), '/nonexistent/elsewhere.md');
  });

  test('--config links the private config file', () => {
    const config = join(home, 'private', 'agent-tools.json');
    mkdirSync(join(home, 'private'));
    writeFileSync(config, '{}\n');
    const result = run('--config', config);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readlinkSync(join(home, '.config/agent-tools.json')), config);
    assert.equal(run('--check', '--config', config).status, 0);
  });

  test('--config expands ~ against the chosen home and refuses a missing file', () => {
    mkdirSync(join(home, 'private'));
    writeFileSync(join(home, 'private', 'tools.json'), '{}\n');
    assert.equal(run('--config', '~/private/tools.json').status, 0);
    assert.equal(readlinkSync(join(home, '.config/agent-tools.json')), join(home, 'private', 'tools.json'));
    const missing = run('--config', join(home, 'absent.json'));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /config file not found/);
  });

  test('--dry-run reports the plan and writes nothing', () => {
    mkdirSync(join(home, '.agents/skills', skills[0] ?? ''), { recursive: true });
    const result = run('--dry-run');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /would link/);
    assert.match(result.stdout, /would backup/);
    assert.deepEqual(readdirSync(home).sort(), ['.agents']);
    assert.ok(!lstatSync(join(home, '.agents/skills', skills[0] ?? '')).isSymbolicLink());
  });
});

describe('--check', () => {
  test('exits 2 on an empty home', () => {
    const result = run('--check');
    assert.equal(result.status, 2);
    assert.match(result.stdout, /DRIFT .* missing/);
  });

  test('exits 2 when one link has drifted and changes nothing', () => {
    run();
    const target = links()[0]?.target ?? '';
    rmSync(target);
    mkdirSync(target);
    const result = run('--check');
    assert.equal(result.status, 2);
    assert.match(result.stdout, /is a real file or folder/);
    assert.match(result.stdout, /RESULT: DRIFT \(1 of /);
    assert.ok(statSync(target).isDirectory() && !lstatSync(target).isSymbolicLink());
  });
});

describe('agent-tools.example.json', () => {
  test('shows every setting the shared config loader reads, with the same shapes', async () => {
    const { DEFAULTS } = await import('../bin/config.ts');
    const example = JSON.parse(readFileSync(join(REPO, 'agent-tools.example.json'), 'utf8'));
    const shape = (value: unknown): unknown => (value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shape(inner)]).sort())
      : Array.isArray(value) ? 'array' : value === null ? 'string' : typeof value);
    assert.deepEqual(shape(example), shape(DEFAULTS));
  });
});
