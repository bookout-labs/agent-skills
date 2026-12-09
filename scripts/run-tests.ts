#!/usr/bin/env node
// Runs every unit test suite that needs no browser: scripts/test-*.ts, bin/test-*.ts and the skills' own suites.
// Suites that drive Playwright or Puppeteer are skipped here; run those locally with a browser installed.
// Usage: node scripts/run-tests.ts [--list]

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const TEST_FILE = /^(?:test-.+|.+\.test)\.(?:ts|mjs)$/;
const BROWSER = /\bfrom\s+['"](?:playwright|@playwright\/test|puppeteer)['"]|\bimport\(\s*['"](?:playwright|puppeteer)['"]/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (TEST_FILE.test(entry.name)) out.push(full);
  }
  return out;
}

export function suites(root = ROOT): { run: string[]; skipped: string[] } {
  const all = ['scripts', 'bin', 'skills'].flatMap((dir) => { try { return walk(join(root, dir)); } catch { return []; } }).sort();
  const skipped = all.filter((file) => BROWSER.test(readFileSync(file, 'utf8')));
  return { run: all.filter((file) => !skipped.includes(file)).map((file) => relative(root, file)), skipped: skipped.map((file) => relative(root, file)) };
}

if (import.meta.main) {
  const { run, skipped } = suites();
  for (const file of skipped) console.log(`skip (needs a browser): ${file}`);
  if (process.argv.includes('--list')) {
    for (const file of run) console.log(file);
  } else {
    const result = spawnSync(process.execPath, ['--test', ...run], { cwd: ROOT, stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
  }
}
