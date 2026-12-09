// A drawing lands in a repository other people read. This scan keeps machine paths, secrets and the
// caller's own list of private names out of it. It never prints the matched value.

import { existsSync, readFileSync } from 'node:fs';
import type { Drawing } from './git.ts';
import { listed, plural, UsageError } from './report.ts';
import type { Report } from './report.ts';

const TEXT = /\.(?:md|ya?ml|json|html?|mmd|svg|txt|csv)$/i;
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
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const RESERVED = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;

/** One literal per line, matched without regard to case. `/…/` lines are regular expressions. `#` starts a comment. */
export function readMarkers(path: string | undefined): RegExp[] {
  if (!path) return [];
  if (!existsSync(path)) throw new UsageError(`No private marker file at ${path}.`);
  return readFileSync(path, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
    .map((line) => (/^\/.+\/$/.test(line) ? new RegExp(line.slice(1, -1), 'i') : new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')));
}

export function checkPrivacy(drawing: Drawing, report: Report, markers: RegExp[]): void {
  const before = report.fails.length;
  const domains = new Set<string>();
  let scanned = 0;
  for (const name of drawing.names().filter((file) => TEXT.test(file))) {
    const text = drawing.text(name);
    if (text === null) continue;
    scanned += 1;
    const homes = [...text.matchAll(HOME)].filter((match) => !GENERIC_HOMES.has((match[1] ?? '').toLowerCase()));
    if (homes.length) report.fail('privacy', `${name}: ${plural(homes.length, 'home-directory path')}; use a checkout-relative path`);
    for (const [kind, pattern] of SECRETS) {
      if (pattern.test(text)) report.fail('privacy', `${name}: looks like it holds a ${kind}`);
    }
    const lines = text.split('\n');
    markers.forEach((marker, index) => {
      const at = lines.findIndex((line) => marker.test(line));
      if (at >= 0) report.fail('privacy', `${name}:${at + 1}: private marker #${index + 1} appears`);
    });
    for (const [, domain = ''] of text.matchAll(EMAIL)) {
      if (!RESERVED.test(domain)) domains.add(domain.toLowerCase());
    }
  }
  if (domains.size) report.note('privacy', `email addresses at ${listed([...domains].sort(), 4)}; made-up records should use example.test`);
  if (report.fails.length === before) {
    report.ok('privacy', `${plural(scanned, 'file')}: no home path, secret${markers.length ? ` or any of ${plural(markers.length, 'private marker')}` : ''}`);
  }
}
