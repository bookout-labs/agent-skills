#!/usr/bin/env node
// Keep this checkout (and any extra repos) current, then re-link anything new with install.ts.
//
// Usage:
//   node sync.ts [sync] [--config <file>] [--extra-repo <dir>]... [--home <dir>] [--dry-run]
//   node sync.ts print-plist|install-agent|uninstall-agent|status [--config <file>] [--extra-repo <dir>]... [--home <dir>] [--interval <seconds>]
//
// A repo is pulled only when it is on its default branch with a clean working tree, and only with
// `git pull --ff-only`, so local work is never touched. Anything else is logged and skipped.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadAgentToolsConfig } from './bin/config.ts';

const REPO = import.meta.dirname;
const PULL_TIMEOUT_MS = 30_000;
export const DEFAULT_INTERVAL = 1800;
export const LAUNCHD_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
const COMMANDS = ['sync', 'print-plist', 'install-agent', 'uninstall-agent', 'status'] as const;
type Command = (typeof COMMANDS)[number];

export interface SyncOptions {
  home: string;
  config?: string;
  extraRepos: string[];
  dryRun: boolean;
  interval: number;
}

const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

function git(dir: string, args: string[], timeout = 10_000): { ok: boolean; out: string } {
  const result = spawnSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (result.error) return { ok: false, out: result.error.message };
  return { ok: result.status === 0, out };
}

function defaultBranch(dir: string): string {
  const head = git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return head.ok && head.out.startsWith('origin/') ? head.out.slice('origin/'.length) : 'main';
}

const firstLine = (text: string): string => text.split('\n').find((line) => line.trim()) ?? 'unknown error';

/** Fast-forward one repo if, and only if, it is clean and on its default branch. Never throws. */
export function syncRepo(dir: string, dryRun: boolean): 'pulled' | 'current' | 'skipped' | 'failed' {
  const branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch.ok) {
    log(`error ${dir}: not a git repository (${firstLine(branch.out)})`);
    return 'failed';
  }
  const status = git(dir, ['status', '--porcelain']);
  const main = defaultBranch(dir);
  if (!status.ok || status.out !== '' || branch.out !== main) {
    log(`skip ${dir} (dirty or non-main: on ${branch.out}${status.out ? ', uncommitted changes' : ''})`);
    return 'skipped';
  }
  if (dryRun) {
    log(`would pull ${dir} (origin ${main}, fast-forward only)`);
    return 'current';
  }
  const before = git(dir, ['rev-parse', 'HEAD']).out;
  const pull = git(dir, ['pull', '--ff-only', '--quiet', 'origin', main], PULL_TIMEOUT_MS);
  if (!pull.ok) {
    log(`error ${dir}: pull failed, local state kept (${firstLine(pull.out)})`);
    return 'failed';
  }
  const after = git(dir, ['rev-parse', 'HEAD']).out;
  log(before === after ? `current ${dir}` : `pulled ${dir} ${before.slice(0, 7)}..${after.slice(0, 7)}`);
  return before === after ? 'current' : 'pulled';
}

function installArgs(options: SyncOptions): string[] {
  return [join(REPO, 'install.ts'), '--home', options.home, ...(options.config ? ['--config', options.config] : [])];
}

/** Run install.ts --check, then install.ts when links drifted. Returns false on install failure. */
export function relink(options: SyncOptions): boolean {
  const check = spawnSync(process.execPath, [...installArgs(options), '--check'], { encoding: 'utf8' });
  if (check.status === 0) {
    log('links current');
    return true;
  }
  if (check.status !== 2) {
    log(`error install.ts --check exited ${check.status}: ${firstLine(`${check.stderr}${check.stdout}`)}`);
    return false;
  }
  if (options.dryRun) {
    log('would run install.ts (links drifted)');
    return true;
  }
  const run = spawnSync(process.execPath, installArgs(options), { encoding: 'utf8' });
  const summary = run.stdout.trim().split('\n').at(-1) ?? '';
  if (run.status !== 0) {
    log(`error install.ts exited ${run.status}: ${firstLine(`${run.stderr}${run.stdout}`)}`);
    return false;
  }
  log(`install.ts: ${summary}`);
  return true;
}

export function sync(options: SyncOptions): number {
  for (const dir of [REPO, ...options.extraRepos]) syncRepo(dir, options.dryRun);
  return relink(options) ? 0 : 1;
}

// ---- LaunchAgent ----

export function label(options: SyncOptions): string {
  const env = options.config ? { ...process.env, AGENT_TOOLS_CONFIG: options.config } : process.env;
  return `${loadAgentToolsConfig(env, options.home).launchdPrefix}.agent-skills-sync`;
}

const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function plist(options: SyncOptions): string {
  const args = ['/usr/bin/env', 'node', join(REPO, 'sync.ts'), 'sync', '--home', options.home];
  if (options.config) args.push('--config', options.config);
  for (const dir of options.extraRepos) args.push('--extra-repo', dir);
  const logFile = join(options.home, 'Library', 'Logs', 'agent-skills-sync.log');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(label(options))}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${LAUNCHD_PATH}</string>`,
    '    <key>GIT_TERMINAL_PROMPT</key>',
    '    <string>0</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>StartInterval</key>',
    `  <integer>${options.interval}</integer>`,
    '  <key>StandardOutPath</key>',
    `  <string>${xml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

const plistPath = (options: SyncOptions): string => join(options.home, 'Library', 'LaunchAgents', `${label(options)}.plist`);

function lint(text: string): boolean {
  if (process.platform !== 'darwin') return true;
  const result = spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: text, encoding: 'utf8' });
  if (result.status !== 0) console.error(`plutil -lint failed: ${result.stdout}${result.stderr}`);
  return result.status === 0;
}

function launchctl(args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('launchctl', args, { encoding: 'utf8' });
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

function agent(command: Command, options: SyncOptions): number {
  if (process.platform !== 'darwin') {
    console.error(`${command} needs macOS (launchd); use print-plist elsewhere`);
    return 1;
  }
  const domain = `gui/${userInfo().uid}`;
  const service = `${domain}/${label(options)}`;
  const path = plistPath(options);
  if (command === 'status') {
    const printed = launchctl(['print', service]);
    console.log(`plist   ${existsSync(path) ? path : 'not installed'}`);
    console.log(`service ${printed.ok ? 'loaded' : 'not loaded'} (${service})`);
    for (const line of printed.out.split('\n').filter((l) => /^\s*(state|last exit code|runs) =/.test(l))) console.log(`        ${line.trim()}`);
    return 0;
  }
  const text = plist(options);
  if (command === 'install-agent' && !lint(text)) return 1;
  if (options.dryRun) {
    console.log(command === 'uninstall-agent' ? `would bootout ${service} and remove ${path}` : `would write ${path} and bootstrap ${service}`);
    return 0;
  }
  // bootout fails harmlessly when the service is not loaded.
  launchctl(['bootout', service]);
  if (command === 'uninstall-agent') {
    if (existsSync(path)) unlinkSync(path);
    console.log(`removed ${service}`);
    return 0;
  }
  mkdirSync(join(options.home, 'Library', 'LaunchAgents'), { recursive: true });
  mkdirSync(join(options.home, 'Library', 'Logs'), { recursive: true });
  writeFileSync(path, text);
  const boot = launchctl(['bootstrap', domain, path]);
  if (!boot.ok) {
    console.error(`launchctl bootstrap failed: ${boot.out}`);
    return 1;
  }
  console.log(`installed ${service} (every ${options.interval}s, log ~/Library/Logs/agent-skills-sync.log)`);
  return 0;
}

// ---- CLI ----

const USAGE = `Usage: node sync.ts [sync|print-plist|install-agent|uninstall-agent|status]
  [--config <file>] [--extra-repo <dir>]... [--home <dir>] [--dry-run] [--interval <seconds>]`;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function parse(argv: string[]): { command: Command; options: SyncOptions } {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'extra-repo': { type: 'string', multiple: true },
      home: { type: 'string' },
      'dry-run': { type: 'boolean' },
      interval: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) throw new Error('help');
  if (positionals.length > 1) throw new Error(`one command at a time, got ${positionals.join(' ')}`);
  const command = (positionals[0] ?? 'sync') as Command;
  if (!COMMANDS.includes(command)) throw new Error(`unknown command: ${command}`);
  const home = resolve(values.home ?? homedir());
  const expand = (path: string): string => resolve(path.replace(/^~(?=\/|$)/, home));
  const config = values.config ? expand(values.config) : undefined;
  if (config && !existsSync(config)) throw new Error(`config file not found: ${config}`);
  const extraRepos = (values['extra-repo'] ?? []).map(expand);
  for (const dir of extraRepos) if (!isDirectory(dir)) throw new Error(`--extra-repo is not a directory: ${dir}`);
  const interval = values.interval === undefined ? DEFAULT_INTERVAL : Number(values.interval);
  if (!Number.isInteger(interval) || interval < 60) throw new Error(`--interval must be a whole number of seconds >= 60, got ${values.interval}`);
  return { command, options: { home, config, extraRepos, dryRun: values['dry-run'] ?? false, interval } };
}

function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parse(argv);
  } catch (error) {
    const message = (error as Error).message;
    if (message !== 'help') console.error(message);
    console.log(USAGE);
    return message === 'help' ? 0 : 1;
  }
  const { command, options } = parsed;
  try {
    if (command === 'sync') return sync(options);
    if (command === 'print-plist') {
      const text = plist(options);
      process.stdout.write(text);
      return lint(text) ? 0 : 1;
    }
    return agent(command, options);
  } catch (error) {
    console.error(`sync failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
