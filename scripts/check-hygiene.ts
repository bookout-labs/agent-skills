#!/usr/bin/env node
// Repository hygiene gate: no private strings, complete skill metadata, TypeScript-only scripts, valid blueprints.
// Usage: node scripts/check-hygiene.ts [--root <dir>] [--json]
// Exit 0 when clean, 1 when any check fails.

import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { checkBlueprint } from '../skills/time-warp/scripts/lib/blueprint.ts';
import type { Drawing } from '../skills/time-warp/scripts/lib/git.ts';
import { Report } from '../skills/time-warp/scripts/lib/report.ts';

export interface Finding {
  rule: 'leak' | 'skill-metadata' | 'typescript' | 'blueprint';
  path: string;
  message: string;
}

const SKIP_DIRS = new Set(['.git', 'node_modules']);

// Every pattern is assembled from pieces so this file never matches itself.
const j = (...parts: string[]): string => parts.join('');
export const LEAK_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: 'macOS home path', pattern: new RegExp(j('/', 'Us', 'ers/[A-Za-z0-9._-]+')) },
  // The public GitHub Actions runner home is the only exempt account; every other Linux user stays blocked.
  { name: 'Linux home path', pattern: new RegExp(j('/', 'ho', 'me/(?!runner(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+')) },
  { name: 'tailnet host', pattern: new RegExp(j('\\.', 'ts', '\\.net\\b')) },
  { name: 'Slack member or DM ID', pattern: new RegExp(j('\\b[DU]', '0[A-Z0-9]{8,}\\b')) },
  { name: 'private term', pattern: new RegExp(j('carr', '-local'), 'i') },
  { name: 'private term', pattern: new RegExp(j('doctor', 'cre'), 'i') },
  { name: 'private term', pattern: new RegExp(j('bookout', '-labs-', 'foreman'), 'i') },
  { name: 'private term', pattern: new RegExp(j('mac', '-studio'), 'i') },
  { name: 'private term', pattern: new RegExp(j('jbook', 'out'), 'i') },
  { name: 'private key', pattern: new RegExp(j('BEGIN (?:RSA |EC |OPENSSH )?', 'PRIVATE', ' KEY')) },
  { name: 'GitHub token', pattern: new RegExp(j('gh', '[pousr]_[A-Za-z0-9]{20,}')) },
  { name: 'GitHub token', pattern: new RegExp(j('github', '_pat_', '[A-Za-z0-9_]{20,}')) },
];

const toPosix = (path: string): string => path.split(sep).join('/');

function walk(dir: string, root: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, root, out);
    else if (entry.isFile()) out.push(toPosix(relative(root, full)));
  }
  return out;
}

export function checkLeaks(root: string, files = walk(root, root)): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const buffer = readFileSync(join(root, file));
    if (buffer.includes(0)) continue; // binary
    const lines = buffer.toString('utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const { name, pattern } of LEAK_PATTERNS) {
        const hit = line.match(pattern)?.[0];
        if (hit !== undefined) findings.push({ rule: 'leak', path: `${file}:${index + 1}`, message: `${name}: ${JSON.stringify(hit)}` });
      }
    });
  }
  return findings;
}

/** Top-level keys of a YAML frontmatter block; values may be inline, quoted or block scalars. */
export function frontmatter(text: string): Record<string, string> | null {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!match) return null;
  const fields: Record<string, string> = {};
  let key: string | null = null;
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const top = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (top) {
      key = top[1] ?? '';
      const value = (top[2] ?? '').trim();
      fields[key] = /^[>|][+-]?$/.test(value) ? '' : value.replace(/^(["'])([\s\S]*)\1$/, '$2');
    } else if (key && /^\s+\S/.test(line)) {
      fields[key] = `${fields[key] ?? ''} ${line.trim()}`.trim();
    }
  }
  return fields;
}

const directories = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
};

export function checkSkills(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const name of directories(join(root, 'skills'))) {
    const path = `skills/${name}/SKILL.md`;
    let text: string;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch {
      findings.push({ rule: 'skill-metadata', path, message: 'missing SKILL.md' });
      continue;
    }
    const fields = frontmatter(text);
    if (!fields) {
      findings.push({ rule: 'skill-metadata', path, message: 'no YAML frontmatter' });
      continue;
    }
    for (const key of ['name', 'description']) {
      if (!fields[key]) findings.push({ rule: 'skill-metadata', path, message: `frontmatter has no \`${key}\`` });
    }
  }
  return findings;
}

const JS_FILE = /\.(?:mjs|cjs|js)$/;

export function checkTypeScript(root: string, files = walk(root, root)): Finding[] {
  return files
    .filter((file) => JS_FILE.test(file) && (!file.includes('/') || file.startsWith('bin/') || file.startsWith('scripts/')))
    .map((file) => ({ rule: 'typescript' as const, path: file, message: 'JavaScript file where TypeScript (.ts) is required' }));
}

/** A blueprint folder read from the working tree, in the shape the time-warp validator expects. */
function folderDrawing(root: string, rel: string): Drawing {
  const absolute = join(root, rel);
  const isFile = (name: string): boolean => {
    try {
      return lstatSync(join(absolute, name)).isFile();
    } catch {
      return false;
    }
  };
  return {
    root,
    rel,
    at: null,
    label: rel,
    names: () => walk(absolute, absolute).sort(),
    has: isFile,
    bytes: (name) => (isFile(name) ? readFileSync(join(absolute, name)) : null),
    text: (name) => (isFile(name) ? readFileSync(join(absolute, name), 'utf8') : null),
  };
}

export function blueprintFolders(root: string): string[] {
  const folders = directories(join(root, 'skills')).map((name) => `skills/${name}/blueprint`);
  folders.push('blueprint-template');
  return folders.filter((rel) => {
    try {
      return statSync(join(root, rel)).isDirectory();
    } catch {
      return false;
    }
  });
}

export function checkBlueprints(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const rel of blueprintFolders(root)) {
    const report = new Report('blueprint', rel, {});
    checkBlueprint(folderDrawing(root, rel), report, []);
    for (const item of report.fails) findings.push({ rule: 'blueprint', path: rel, message: item.message });
  }
  return findings;
}

export function checkHygiene(root: string): Finding[] {
  const files = walk(root, root);
  return [...checkLeaks(root, files), ...checkSkills(root), ...checkTypeScript(root, files), ...checkBlueprints(root)];
}

function main(argv: string[]): number {
  const at = argv.indexOf('--root');
  const root = resolve(at >= 0 && argv[at + 1] ? argv[at + 1] ?? '.' : join(import.meta.dirname, '..'));
  const findings = checkHygiene(root);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ root, passed: findings.length === 0, findings }, null, 2));
  } else {
    for (const finding of findings) console.log(`FAIL  ${finding.rule.padEnd(14)}  ${finding.path}  ${finding.message}`);
    console.log(findings.length ? `RESULT: FAIL (${findings.length} finding${findings.length === 1 ? '' : 's'})` : 'RESULT: PASS (leaks, skill metadata, TypeScript gate, blueprints)');
  }
  return findings.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
