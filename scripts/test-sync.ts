import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

const REPO = join(import.meta.dirname, '..');
// The fixture checkout carries the real sync.ts and install.ts, so sync relinks from its own tree.
const FIXTURE_FILES = ['sync.ts', 'install.ts', 'bin/config.ts'];

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sync-test-'));
  home = join(root, 'home');
  mkdirSync(home);
  env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.AGENT_TOOLS_CONFIG;
  delete env.AGENT_PRIVATE_ROOT;
  writeFileSync(join(root, 'gitconfig'), '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A bare remote plus two clones: `local` (what sync manages) and `upstream` (another machine pushing). */
function remoteWithClones(name: string, seed: (dir: string) => void): { local: string; upstream: string } {
  const bare = join(root, `${name}.git`);
  git(root, 'init', '--quiet', '--bare', '-b', 'main', bare);
  const upstream = join(root, `${name}-upstream`);
  git(root, 'clone', '--quiet', bare, upstream);
  git(upstream, 'checkout', '--quiet', '-b', 'main');
  seed(upstream);
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '--quiet', '-m', 'seed');
  git(upstream, 'push', '--quiet', 'origin', 'main');
  const local = join(root, `${name}-local`);
  git(root, 'clone', '--quiet', bare, local);
  return { local, upstream };
}

function pushCommit(upstream: string, file: string, text: string): string {
  write(join(upstream, file), text);
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '--quiet', '-m', `add ${file}`);
  git(upstream, 'push', '--quiet', 'origin', 'main');
  return git(upstream, 'rev-parse', 'HEAD');
}

const skillsRepo = () =>
  remoteWithClones('agent-skills', (dir) => {
    for (const file of FIXTURE_FILES) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      copyFileSync(join(REPO, file), join(dir, file));
    }
    write(join(dir, 'skills/alpha/SKILL.md'), '---\nname: alpha\ndescription: test\n---\n');
  });

const runSync = (local: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(local, 'sync.ts'), ...args, '--home', home], { env, encoding: 'utf8' });

const linked = (skill: string): boolean => {
  try {
    return lstatSync(join(home, '.agents/skills', skill)).isSymbolicLink();
  } catch {
    return false;
  }
};

describe('sync', () => {
  test('a clean main checkout fast-forwards and links a newly added skill', () => {
    const { local, upstream } = skillsRepo();
    const head = pushCommit(upstream, 'skills/beta/SKILL.md', '---\nname: beta\ndescription: test\n---\n');
    const result = runSync(local);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /pulled /);
    assert.equal(git(local, 'rev-parse', 'HEAD'), head);
    assert.ok(linked('alpha') && linked('beta'), result.stdout);
    const again = runSync(local);
    assert.equal(again.status, 0);
    assert.match(again.stdout, /current .*\n.*links current/);
  });

  test('a dirty working tree is skipped and the edit kept', () => {
    const { local, upstream } = skillsRepo();
    const before = git(local, 'rev-parse', 'HEAD');
    pushCommit(upstream, 'skills/beta/SKILL.md', '---\nname: beta\ndescription: test\n---\n');
    write(join(local, 'skills/alpha/SKILL.md'), 'local edit\n');
    const result = runSync(local);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /skip .* \(dirty or non-main/);
    assert.equal(git(local, 'rev-parse', 'HEAD'), before);
    assert.equal(readFileSync(join(local, 'skills/alpha/SKILL.md'), 'utf8'), 'local edit\n');
    assert.ok(!linked('beta'));
  });

  test('a non-main branch is skipped and left in place', () => {
    const { local, upstream } = skillsRepo();
    git(local, 'checkout', '--quiet', '-b', 'feature');
    const before = git(local, 'rev-parse', 'HEAD');
    pushCommit(upstream, 'skills/beta/SKILL.md', '---\nname: beta\ndescription: test\n---\n');
    const result = runSync(local);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /skip .* \(dirty or non-main: on feature/);
    assert.equal(git(local, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
    assert.equal(git(local, 'rev-parse', 'HEAD'), before);
  });

  test('an unreachable remote is logged and the run still exits 0', () => {
    const { local } = skillsRepo();
    git(local, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    const result = runSync(local);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /error .*pull failed, local state kept/);
  });

  test('--dry-run pulls and links nothing', () => {
    const { local, upstream } = skillsRepo();
    const before = git(local, 'rev-parse', 'HEAD');
    pushCommit(upstream, 'notes.txt', 'x\n');
    const result = runSync(local, '--dry-run');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /would pull/);
    assert.match(result.stdout, /would run install\.ts/);
    assert.equal(git(local, 'rev-parse', 'HEAD'), before);
    assert.ok(!linked('alpha'));
  });

  test('--extra-repo pulls when clean and is skipped when dirty', () => {
    const { local } = skillsRepo();
    const extra = remoteWithClones('private', (dir) => write(join(dir, 'README.md'), 'private\n'));
    const head = pushCommit(extra.upstream, 'settings.json', '{}\n');
    const clean = runSync(local, '--extra-repo', extra.local);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(git(extra.local, 'rev-parse', 'HEAD'), head);

    const next = pushCommit(extra.upstream, 'more.json', '{}\n');
    write(join(extra.local, 'README.md'), 'mine\n');
    const dirty = runSync(local, '--extra-repo', extra.local);
    assert.equal(dirty.status, 0, dirty.stderr);
    assert.match(dirty.stdout, new RegExp(`skip ${extra.local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(dirty or non-main`));
    assert.notEqual(git(extra.local, 'rev-parse', 'HEAD'), next);
    assert.equal(readFileSync(join(extra.local, 'README.md'), 'utf8'), 'mine\n');
  });

  test('invalid arguments exit 1', () => {
    const { local } = skillsRepo();
    assert.equal(runSync(local, '--nope').status, 1);
    assert.equal(runSync(local, '--extra-repo', join(root, 'missing')).status, 1);
    assert.equal(runSync(local, '--config', join(root, 'missing.json')).status, 1);
  });
});

/** Minimal well-formedness check: every open tag closes in order. */
function assertBalancedXml(text: string): void {
  const stack: string[] = [];
  for (const [tag] of text.replace(/<\?[^>]*\?>|<!DOCTYPE[^>]*>/g, '').matchAll(/<[^>]+>/g)) {
    if (tag.endsWith('/>')) continue;
    const name = tag.match(/^<\/?([A-Za-z]+)/)?.[1] ?? '';
    if (tag.startsWith('</')) assert.equal(stack.pop(), name, `unbalanced ${tag}`);
    else stack.push(name);
  }
  assert.deepEqual(stack, []);
}

describe('print-plist', () => {
  test('emits a valid LaunchAgent with the configured label, schedule, config and extra repos', () => {
    const config = join(root, 'agent-tools.json');
    writeFileSync(config, JSON.stringify({ launchdPrefix: 'com.example.test' }));
    const extra = join(root, 'extra');
    mkdirSync(extra);
    const result = spawnSync(process.execPath, [join(REPO, 'sync.ts'), 'print-plist', '--home', home, '--config', config, '--extra-repo', extra, '--interval', '900'], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const text = result.stdout;
    assert.match(text, /<string>com\.example\.test\.agent-skills-sync<\/string>/);
    assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(text, /<key>StartInterval<\/key>\s*<integer>900<\/integer>/);
    assert.ok(text.includes(`<string>--config</string>\n    <string>${config}</string>`));
    assert.ok(text.includes(`<string>--extra-repo</string>\n    <string>${extra}</string>`));
    assert.ok(text.includes('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'));
    assert.ok(text.includes(join(home, 'Library/Logs/agent-skills-sync.log')));
    assertBalancedXml(text);
    if (process.platform === 'darwin') {
      const file = join(root, 'agent.plist');
      writeFileSync(file, text);
      const lint = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' });
      assert.equal(lint.status, 0, lint.stdout);
    }
  });

  test('defaults to the generic label and a 30 minute interval', () => {
    const result = spawnSync(process.execPath, [join(REPO, 'sync.ts'), 'print-plist', '--home', home], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /<string>com\.agent-skills\.agent-skills-sync<\/string>/);
    assert.match(result.stdout, /<integer>1800<\/integer>/);
    assert.ok(!result.stdout.includes('--config'));
    assert.ok(!existsSync(join(home, 'Library/LaunchAgents')), 'print-plist writes nothing');
  });

  test('rejects an interval under a minute', () => {
    const result = spawnSync(process.execPath, [join(REPO, 'sync.ts'), 'print-plist', '--home', home, '--interval', '5'], { env, encoding: 'utf8' });
    assert.equal(result.status, 1);
  });
});
