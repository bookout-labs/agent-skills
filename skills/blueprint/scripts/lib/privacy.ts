// A blueprint is meant to be shared, so machine home paths and secrets fail. It never prints the matched value.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { plural } from './report.ts';
import type { Report } from './report.ts';

const TEXT = /\.(?:md|ya?ml|json|html?|mmd|svg|txt|csv|ts)$/i;
const GENERIC_HOMES = new Set(['runner', 'user', 'username', 'example', 'node', 'ubuntu', 'root', 'app', 'you', 'me', 'name']);
const HOME = /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)([A-Za-z0-9._-]+)[\\/]/g;
const SECRETS: [string, RegExp][] = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['API key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['assigned secret', /\b(?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["'][A-Za-z0-9/+_=-]{24,}["']/i],
];

export const walk = (folder: string, prefix = ''): string[] => readdirSync(folder, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? (entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : walk(join(folder, entry.name), `${prefix}${entry.name}/`)) : [`${prefix}${entry.name}`]));

export function leaks(text: string): string[] {
  const found: string[] = [];
  const homes = [...text.matchAll(HOME)].filter((match) => !GENERIC_HOMES.has((match[1] ?? '').toLowerCase()));
  if (homes.length) found.push(`${plural(homes.length, 'home-directory path')}; use a relative path`);
  for (const [kind, pattern] of SECRETS) if (pattern.test(text)) found.push(`looks like it holds a ${kind}`);
  return found;
}

export function checkPrivacy(dir: string, report: Report): void {
  const files = walk(dir).filter((name) => TEXT.test(name));
  const before = report.fails.length;
  for (const name of files) for (const leak of leaks(readFileSync(join(dir, name), 'utf8'))) report.fail('privacy', `${name}: ${leak}`);
  if (report.fails.length === before) report.ok('privacy', `${plural(files.length, 'file')}: no home path or secret`);
}
