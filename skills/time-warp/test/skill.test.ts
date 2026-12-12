// The skill's prose and its tool must agree, and nothing private may ship in the folder.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { cli, SKILL } from './helpers.ts';

const walk = (folder: string, prefix = ''): string[] => readdirSync(folder, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));

const files = walk(SKILL);
const read = (name: string): string => readFileSync(join(SKILL, name), 'utf8');
const help = cli('help').out;
const commands = [...help.matchAll(/^ {2}([a-z][a-z0-9-]+) /gm)].map((match) => match[1] ?? '');
const prose = files.filter((name) => name.endsWith('.md'));
const links = (name: string): string[] => [...read(name).matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)]
  .map((match) => match[1] ?? '').filter((link) => !/^[a-z]+:/i.test(link));

describe('Time Warp guides and templates', () => {
  test('name only commands the tool has', () => {
    assert.deepEqual(commands, ['init', 'project', 'lock', 'check-gate1', 'lanes', 'check-proof', 'check-trace', 'check-review', 'check-fix']);
    for (const name of prose) {
      for (const [, command = ''] of read(name).matchAll(/`tw ([a-z][a-z0-9-]*)/g)) assert.ok(commands.includes(command) || command === 'help', `${name} names \`tw ${command}\``);
    }
  });

  test('name only options the tool has', () => {
    const options = new Set(help.match(/--[a-z][a-z-]*/g));
    for (const name of prose) {
      for (const [line] of read(name).matchAll(/`tw [^`]*`/g)) {
        for (const option of line.match(/--[a-z][a-z-]*/g) ?? []) assert.ok(options.has(option), `${name} names ${option} in ${line}`);
      }
    }
  });

  test('SKILL.md names every command, so none is undocumented', () => {
    const skill = read('SKILL.md');
    for (const command of commands) assert.ok(skill.includes(`tw ${command}`), command);
  });

  test('relative links resolve from each document', () => {
    for (const name of prose) {
      for (const link of links(name)) assert.ok(existsSync(join(SKILL, dirname(name), link)), `${name} → ${link}`);
    }
  });

  test('both paths and every brief are reachable from the skill', () => {
    const linked = links('SKILL.md');
    const briefs = files.filter((name) => /^templates\/[^/]+\.md$/.test(name));
    for (const target of ['README.md', 'project.html', 'references/project-examples.md', 'software.md', ...briefs]) {
      assert.ok(linked.includes(target), target);
    }
  });

  test('SKILL.md stays short enough to scan', () => {
    assert.ok(Buffer.byteLength(read('SKILL.md')) < 10_000, `${Buffer.byteLength(read('SKILL.md'))} bytes`);
  });
});

describe('the skill folder', () => {
  test('holds no home-directory path, machine name or secret', () => {
    const home = /(?:\/Users\/|\/home\/)(?!runner\/)[A-Za-z0-9._-]+\//;
    const secret = /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,})/;
    for (const name of files) {
      const text = read(name);
      assert.doesNotMatch(text, home, name);
      assert.doesNotMatch(text, secret, name);
    }
  });

  test('ships TypeScript only, with an executable entry point', () => {
    assert.deepEqual(files.filter((name) => /\.(?:mjs|cjs|js)$/.test(name)), []);
    assert.match(read('scripts/tw.ts'), /^#!\/usr\/bin\/env node\n/);
  });
});
