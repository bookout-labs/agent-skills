#!/usr/bin/env node
// Link this repository's skills, bin tools and rules into an agent home directory.
//
// Usage: node install.ts [--config <private-config.json>] [--dry-run] [--check] [--home <dir>]
//
//   skills/<name>   -> <home>/.agents/skills/<name>
//   bin/<file>      -> <home>/.claude/orchestrate/bin/<file>   (test-*.ts excluded)
//   rules/<file>    -> <home>/.claude/rules/<file> and <home>/.gemini/config/rules/<file>
//   --config <path> -> <home>/.config/agent-tools.json points at <path>
//
// Re-running is safe. Anything already at a target that is not the right link is moved, never deleted,
// into <home>/.local/share/agent-skills-backup-<timestamp>/. --check changes nothing and exits 2 on drift.

import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export interface Link {
  source: string;
  target: string;
}

export interface Options {
  repo: string;
  home: string;
  config?: string;
  dryRun?: boolean;
  check?: boolean;
  /** Fixed timestamp for the backup folder; defaults to now. */
  stamp?: string;
  log?: (line: string) => void;
}

export interface Result {
  linked: Link[];
  unchanged: Link[];
  backedUp: { target: string; backup: string }[];
  drifted: { link: Link; reason: string }[];
  backupDir: string | null;
}

const entries = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => name !== '.DS_Store').sort();
  } catch {
    return [];
  }
};

export function plan(repo: string, home: string, config?: string): Link[] {
  const links: Link[] = [];
  for (const name of entries(join(repo, 'skills'))) {
    if (statSync(join(repo, 'skills', name)).isDirectory()) links.push({ source: join(repo, 'skills', name), target: join(home, '.agents', 'skills', name) });
  }
  for (const name of entries(join(repo, 'bin'))) {
    if (/^test-.*\.ts$/.test(name)) continue;
    links.push({ source: join(repo, 'bin', name), target: join(home, '.claude', 'orchestrate', 'bin', name) });
  }
  for (const name of entries(join(repo, 'rules'))) {
    links.push({ source: join(repo, 'rules', name), target: join(home, '.claude', 'rules', name) });
    links.push({ source: join(repo, 'rules', name), target: join(home, '.gemini', 'config', 'rules', name) });
  }
  if (config) links.push({ source: config, target: join(home, '.config', 'agent-tools.json') });
  return links;
}

type State = 'ok' | 'missing' | 'wrong-link' | 'occupied';

function state(link: Link): State {
  let info;
  try {
    info = lstatSync(link.target);
  } catch {
    return 'missing';
  }
  if (!info.isSymbolicLink()) return 'occupied';
  return resolve(dirname(link.target), readlinkSync(link.target)) === link.source ? 'ok' : 'wrong-link';
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

export function install(options: Options): Result {
  const log = options.log ?? ((line: string) => console.log(line));
  const home = resolve(options.home);
  const config = options.config ? resolve(options.config.replace(/^~(?=\/|$)/, home)) : undefined;
  if (config && !options.check && !existsSync(config)) throw new Error(`config file not found: ${config}`);
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = join(home, '.local', 'share', `agent-skills-backup-${stamp}`);
  const result: Result = { linked: [], unchanged: [], backedUp: [], drifted: [], backupDir: null };

  for (const link of plan(resolve(options.repo), home, config)) {
    const shown = `~/${relative(home, link.target)}`;
    const current = state(link);
    if (current === 'ok') {
      result.unchanged.push(link);
      if (options.check) log(`ok      ${shown}`);
      continue;
    }
    if (options.check) {
      const reason = current === 'missing' ? 'missing' : current === 'wrong-link' ? `points at ${readlinkSync(link.target)}` : 'is a real file or folder, not a link';
      result.drifted.push({ link, reason });
      log(`DRIFT   ${shown} ${reason}`);
      continue;
    }
    const prefix = options.dryRun ? 'would ' : '';
    if (current !== 'missing') {
      const backup = join(backupRoot, relative(home, link.target));
      log(`${prefix}backup  ${shown} -> ~/${relative(home, backup)}`);
      if (!options.dryRun) {
        mkdirSync(dirname(backup), { recursive: true });
        // rename keeps the original intact; a cross-device move is refused rather than copied and deleted.
        renameSync(link.target, backup);
      }
      result.backedUp.push({ target: link.target, backup });
      result.backupDir = backupRoot;
    }
    log(`${prefix}link    ${shown} -> ${link.source}`);
    if (!options.dryRun) {
      mkdirSync(dirname(link.target), { recursive: true });
      symlinkSync(link.source, link.target, isDirectory(link.source) ? 'dir' : 'file');
    }
    result.linked.push(link);
  }
  return result;
}

function main(argv: string[]): number {
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    if (at < 0) return undefined;
    const next = argv[at + 1];
    if (!next || next.startsWith('--')) throw new Error(`${flag} needs a value`);
    return next;
  };
  const known = new Set(['--config', '--dry-run', '--check', '--home', '--help', '-h']);
  const unknown = argv.filter((arg, index) => arg.startsWith('-') && !known.has(arg) && !['--config', '--home'].includes(argv[index - 1] ?? ''));
  if (argv.includes('--help') || argv.includes('-h') || unknown.length) {
    if (unknown.length) console.error(`unknown option: ${unknown.join(' ')}`);
    console.log('Usage: node install.ts [--config <private-config.json>] [--dry-run] [--check] [--home <dir>]');
    return unknown.length ? 1 : 0;
  }
  try {
    const check = argv.includes('--check');
    const result = install({ repo: import.meta.dirname, home: value('--home') ?? homedir(), config: value('--config'), dryRun: argv.includes('--dry-run'), check });
    if (check) {
      console.log(result.drifted.length ? `RESULT: DRIFT (${result.drifted.length} of ${result.drifted.length + result.unchanged.length} links)` : `RESULT: OK (${result.unchanged.length} links)`);
      return result.drifted.length ? 2 : 0;
    }
    console.log(`${argv.includes('--dry-run') ? 'dry run: ' : ''}${result.linked.length} linked, ${result.unchanged.length} already current, ${result.backedUp.length} backed up${result.backupDir ? ` to ${result.backupDir}` : ''}`);
    return 0;
  } catch (error) {
    console.error(`install failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
