import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { checkHygiene, frontmatter } from './check-hygiene.ts';

const REPO = join(import.meta.dirname, '..');
const SCRIPT = join(import.meta.dirname, 'check-hygiene.ts');
// Offending strings are assembled at runtime so this file stays clean under its own scan.
const j = (...parts: string[]): string => parts.join('');

let root: string;

function put(rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

const rules = (): string[] => checkHygiene(root).map((finding) => finding.rule);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hygiene-'));
  put('README.md', '# Example\n\nA clean repository.\n');
  put('skills/demo/SKILL.md', '---\nname: demo\ndescription: >-\n  A demo skill\n  over two lines.\n---\n\n# Demo\n');
  put('bin/tool.ts', 'export const ok = true;\n');
  put('scripts/run.ts', 'export const ok = true;\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('a clean repository', () => {
  test('passes every rule', () => {
    assert.deepEqual(checkHygiene(root), []);
  });

  test('passes with a valid blueprint copied from the template', () => {
    cpSync(join(REPO, 'blueprint-template'), join(root, 'skills/demo/blueprint'), { recursive: true });
    assert.deepEqual(checkHygiene(root), []);
  });

  test('the CLI exits 0', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /RESULT: PASS/);
  });
});

describe('private leaks', () => {
  test('a macOS home path fails', () => {
    put('docs/notes.md', `See ${j('/Us', 'ers/', 'someone')}/work for details.\n`);
    const findings = checkHygiene(root);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.rule, 'leak');
    assert.equal(findings[0]?.path, 'docs/notes.md:1');
  });

  test('the public GitHub Actions runner home passes', () => {
    put('docs/ci.log', `${j('/ho', 'me/', 'runner')}/work/repo/repo\n`);
    assert.deepEqual(checkHygiene(root), []);
  });

  test('any other Linux home path fails, including runner lookalikes', () => {
    put('docs/a.log', `${j('/ho', 'me/', 'alice')}/work\n`);
    put('docs/b.log', `${j('/ho', 'me/', 'runner2')}/work\n`);
    put('docs/c.log', `${j('/ho', 'me/', 'runner.alice')}/work\n`);
    assert.deepEqual(checkHygiene(root).map((finding) => finding.path).sort(), ['docs/a.log:1', 'docs/b.log:1', 'docs/c.log:1']);
  });

  test('a private key fails', () => {
    put('bin/key.ts', `const key = '-----${j('BEGIN ', 'OPENSSH ', 'PRIVATE KEY')}-----';\n`);
    assert.deepEqual(rules(), ['leak']);
  });

  test('a GitHub token fails', () => {
    put('scripts/env.ts', `const token = '${j('gh', 'p_')}${'a'.repeat(36)}';\n`);
    assert.deepEqual(rules(), ['leak']);
  });

  test('a private company term fails in any case', () => {
    put('skills/demo/notes.md', `${j('Doctor', 'CRE')} only.\n`);
    assert.deepEqual(rules(), ['leak']);
  });

  test('files under node_modules and .git are ignored', () => {
    put('node_modules/pkg/index.ts', `${j('/ho', 'me/', 'someone')}\n`);
    put('.git/config', `${j('/ho', 'me/', 'someone')}\n`);
    assert.deepEqual(checkHygiene(root), []);
  });

  test('the CLI exits 1 on a leak', () => {
    put('docs/notes.md', `${j('/Us', 'ers/', 'someone')}\n`);
    const run = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /RESULT: FAIL/);
  });
});

describe('TypeScript gate', () => {
  test('an .mjs file in bin/ fails', () => {
    put('bin/old.mjs', 'export {};\n');
    assert.deepEqual(checkHygiene(root).map((finding) => [finding.rule, finding.path]), [['typescript', 'bin/old.mjs']]);
  });

  test('a .js file at the repo root or a .cjs file in scripts/ fails', () => {
    put('setup.js', '');
    put('scripts/nested/run.cjs', '');
    assert.deepEqual(rules(), ['typescript', 'typescript']);
  });

  test('JavaScript inside a skill is outside the gate', () => {
    put('skills/demo/scripts/legacy.mjs', 'export {};\n');
    assert.deepEqual(checkHygiene(root), []);
  });
});

describe('skill metadata', () => {
  test('a SKILL.md without frontmatter fails', () => {
    put('skills/demo/SKILL.md', '# Demo\n');
    assert.deepEqual(checkHygiene(root).map((finding) => finding.message), ['no YAML frontmatter']);
  });

  test('frontmatter without a description fails', () => {
    put('skills/demo/SKILL.md', '---\nname: demo\n---\n');
    assert.deepEqual(checkHygiene(root).map((finding) => finding.message), ['frontmatter has no `description`']);
  });

  test('a skill directory without SKILL.md fails', () => {
    mkdirSync(join(root, 'skills/empty'));
    assert.deepEqual(checkHygiene(root).map((finding) => [finding.path, finding.message]), [['skills/empty/SKILL.md', 'missing SKILL.md']]);
  });

  test('frontmatter reads inline, quoted and folded values', () => {
    assert.deepEqual(frontmatter('---\nname: "x"\ndescription: >-\n  one\n  two\n---\nbody'), { name: 'x', description: 'one two' });
  });
});

describe('blueprints', () => {
  test('a blueprint whose diagram was never rendered fails', () => {
    cpSync(join(REPO, 'blueprint-template'), join(root, 'skills/demo/blueprint'), { recursive: true });
    unlinkSync(join(root, 'skills/demo/blueprint/views/01-overview.svg'));
    const findings = checkHygiene(root);
    assert.ok(findings.length > 0);
    assert.ok(findings.every((finding) => finding.rule === 'blueprint' && finding.path === 'skills/demo/blueprint'));
    assert.ok(findings.some((finding) => /01-overview\.svg is missing/.test(finding.message)));
  });

  test('a blueprint page that loads a remote script fails', () => {
    cpSync(join(REPO, 'blueprint-template'), join(root, 'skills/demo/blueprint'), { recursive: true });
    put('skills/demo/blueprint/index.html', '<!doctype html><title>x</title><script src="https://cdn.example.com/a.js"></script>');
    assert.ok(checkHygiene(root).some((finding) => finding.rule === 'blueprint' && /offline/.test(finding.message)));
  });
});

describe('gallery and README', () => {
  const skills = readdirSync(join(REPO, 'skills')).filter((name) => statSync(join(REPO, 'skills', name)).isDirectory());
  const gallery = readFileSync(join(REPO, 'docs/index.html'), 'utf8');
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8');

  test('list every skill and link a blueprint exactly when one exists', () => {
    for (const name of skills) {
      const card = gallery.match(new RegExp(`<article class="card" data-skill="${name}">[\\s\\S]*?</article>`))?.[0];
      assert.ok(card, `gallery card for ${name}`);
      assert.ok(readme.includes(`[${name}](skills/${name}/SKILL.md)`), `README row for ${name}`);
      const blueprint = `skills/${name}/blueprint/index.html`;
      const has = existsSync(join(REPO, blueprint));
      assert.equal(card.includes(`href="../${blueprint}"`), has, `gallery blueprint link for ${name}`);
      assert.equal(card.includes('Blueprint planned'), !has, `gallery planned badge for ${name}`);
      assert.equal(readme.includes(`(${blueprint})`), has, `README blueprint link for ${name}`);
    }
    assert.equal((gallery.match(/<article class="card"/g) ?? []).length, skills.length, 'no cards for removed skills');
  });
});
