// The skill's prose and its tool must agree, it ships TypeScript only, nothing private ships in the folder,
// and its own dogfooded blueprint stays green.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { checkBlueprint } from '../scripts/lib/check.ts';
import { leaks, walk } from '../scripts/lib/privacy.ts';
import { assertClean, cli, SKILL } from './helpers.ts';

const files = walk(SKILL);
const read = (name: string): string => readFileSync(join(SKILL, name), 'utf8');
const help = cli('help').out;
const commands = [...help.matchAll(/^ {2}([a-z][a-z0-9-]+) /gm)].map((match) => match[1] ?? '');

describe('SKILL.md', () => {
  test('names exactly the commands the tool has, and every one of them', () => {
    assert.deepEqual(commands, ['init', 'render', 'build', 'check']);
    const skill = read('SKILL.md');
    for (const [, command = ''] of skill.matchAll(/`bp ([a-z][a-z0-9-]*)/g)) assert.ok(commands.includes(command) || command === 'help', `SKILL.md names \`bp ${command}\``);
    for (const command of commands) assert.ok(skill.includes(`bp ${command}`), command);
  });

  test('names only options the tool has', () => {
    const options = new Set(help.match(/--[a-z][a-z-]*/g));
    for (const [snippet] of read('SKILL.md').matchAll(/`bp [^`]*`/g)) {
      for (const option of snippet.match(/--[a-z][a-z-]*/g) ?? []) assert.ok(options.has(option), `${option} in ${snippet}`);
    }
  });

  test('links only to files that exist, and stays short enough to scan', () => {
    for (const [, link = ''] of read('SKILL.md').matchAll(/\]\(([^)#]+)\)/g)) assert.ok(existsSync(join(SKILL, link)), link);
    const size = Buffer.byteLength(read('SKILL.md'));
    assert.ok(size < 6_500, `${size} bytes`);
  });
});

describe('the skill folder', () => {
  test('ships TypeScript only, with an executable entry point', () => {
    assert.deepEqual(files.filter((name) => /\.(?:mjs|cjs|js)$/.test(name)), []);
    assert.match(read('scripts/bp.ts'), /^#!\/usr\/bin\/env node\n/);
    assert.equal(JSON.parse(read('package.json')).type, 'module');
  });

  test('holds no home-directory path or secret', () => {
    for (const name of files.filter((file) => !/\.png$/.test(file))) assert.deepEqual(leaks(read(name)), [], name);
  });

  test('its own blueprint passes the strict check, every script file listed', () => {
    assertClean(checkBlueprint(join(SKILL, 'blueprint'), { root: SKILL, strict: true }));
    const spec = JSON.parse(read('blueprint/blueprint.json')) as { modules: { items: { path: string }[] }[] };
    const listed = spec.modules.flatMap((group) => group.items.map((item) => item.path)).sort();
    assert.deepEqual(listed, files.filter((name) => /^scripts\/.*\.ts$/.test(name)).sort());
  });
});
