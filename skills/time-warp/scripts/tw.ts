#!/usr/bin/env node
// tw: start a project sheet or scaffold a software drawing and check each gate.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkGate1 } from './lib/gate1.ts';
import { realPath } from './lib/git.ts';
import { lanes } from './lib/lanes.ts';
import { withLock } from './lib/probes.ts';
import { checkProof } from './lib/proof.ts';
import { Report, UsageError } from './lib/report.ts';
import { checkFix, checkReview } from './lib/review.ts';
import { scaffold, scaffoldProject } from './lib/scaffold.ts';
import { checkTrace } from './lib/trace.ts';

const HELP = `tw <command> [options]

  init <dir> [--title <text>] [--prefix <XX>] [--base <commit>]
      Scaffold a Gate 1 drawing folder.
  project <file.md> [--title <text>]
      Create one Time Warp sheet for any project. No Git checkout required.
  lock <dir>
      Write the probe lock line in current-state.md after the probe table changes.
  check-gate1 <dir> [--at <commit>] [--base <commit>] [--board <board-dir>] [--repo <label>=<checkout>]... [--private-markers <file>]
      Check the whole drawing folder: pages, base probes and their three negative controls, the build
      plan's lanes, the owner-facing blueprint, privacy, and (with --board) the mounted & opened Progress Board. --at reads the committed drawing.
  lanes <dir> [--at <commit> [--lane <id> --from <start> --head <finished>]]
      Show ordered assignments and cross-lane waits, or check one lane's committed changes against its file list.
  check-proof <brief.md> [--repo <checkout>] [--repo <label>=<checkout>]...
      Builder's first command. Verify the Gate 1 Proof block and rerun the base projection from the approved commit.
  check-trace <trace.md> [--drawing <dir> [--at <approved>]] [--start-log <new.md> | --run <log.md> [--unaided]]
      Check expectations against the committed drawing. With --drawing, create or check a log tied to HEAD
      and the exact trace. --unaided requires --drawing and --run. Without --drawing, inspect only.
  check-review <review.md> [--drawing <dir>] [--at <approved>] [--repo <checkout>]
      Check that every finding is weighed: path / likelihood / cost -> fix or note.
  check-fix <fix-brief.md> [--review <review.md>] [--drawing <dir>] [--at <approved>]
      Check the fix brief: only weighed fixes, the FORBIDDEN line, and the round cap.

Every check prints one line per result and exits 0 on pass, 1 on fail, 2 on a usage error. Add --json for JSON.`;

const OPTIONS = {
  at: { type: 'string' },
  base: { type: 'string' },
  repo: { type: 'string', multiple: true },
  'private-markers': { type: 'string' },
  board: { type: 'string' },
  title: { type: 'string' },
  prefix: { type: 'string' },
  drawing: { type: 'string' },
  lane: { type: 'string' },
  from: { type: 'string' },
  head: { type: 'string' },
  'start-log': { type: 'string' },
  run: { type: 'string' },
  unaided: { type: 'boolean' },
  review: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];
type Command = (target: string, flags: Flags) => Report;

function repoMap(entries: string[] = []): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of entries) {
    const cut = entry.indexOf('=');
    if (cut < 1 || cut === entry.length - 1 || map.has(entry.slice(0, cut))) throw new UsageError(`--repo takes <label>=<checkout>, not ${entry}.`);
    map.set(entry.slice(0, cut), realPath(entry.slice(cut + 1)));
  }
  return map;
}

function lock(dir: string): Report {
  const path = resolve(dir, 'current-state.md');
  if (!existsSync(path)) throw new UsageError(`No current-state.md in ${dir}.`);
  const report = new Report('lock', path, {});
  const before = readFileSync(path, 'utf8');
  try {
    const after = withLock(before);
    if (after !== before) writeFileSync(path, after);
    report.ok('probes', `${after.match(/^Probe lock:.*$/m)?.[0]}${after === before ? ' (unchanged)' : ''}`);
  } catch (error) {
    report.fail('probes', `${error instanceof Error ? error.message : error} Nothing was written.`);
  }
  return report;
}

// Each command's one positional argument, named for the usage error, and what it runs.
const COMMANDS: Record<string, [needs: string, run: Command]> = {
  init: ['a folder for the drawing', (dir, flags) => scaffold(dir, { title: flags.title, prefix: flags.prefix, base: flags.base })],
  project: ['a file for the project sheet', (file, flags) => scaffoldProject(file, flags.title)],
  lock: ['a drawing folder', lock],
  'check-gate1': ['a drawing folder', (dir, flags) => checkGate1(dir, {
    at: flags.at,
    base: flags.base,
    repos: repoMap(flags.repo),
    markersFile: flags['private-markers'] ?? process.env.TIME_WARP_PRIVATE_MARKERS,
    board: flags.board,
  })],
  lanes: ['a drawing folder', (dir, flags) => lanes(dir, flags)],
  'check-proof': ['the brief that holds the Gate 1 Proof', (file, flags) => {
    const paths = flags.repo?.filter((entry) => !entry.includes('=')) ?? [];
    if (paths.length > 1) throw new UsageError('Name the builder checkout once. Use --repo <label>=<checkout> for other repositories.');
    return checkProof(file, { repo: paths[0], repos: repoMap(flags.repo?.filter((entry) => entry.includes('='))) });
  }],
  'check-trace': ['the expected trace', (file, flags) => checkTrace(file, { ...flags, startLog: flags['start-log'] })],
  'check-review': ['the review', (file, flags) => checkReview(file, { at: flags.at, drawing: flags.drawing, repo: flags.repo?.[0] })],
  'check-fix': ['the fix brief', (file, flags) => checkFix(file, { at: flags.at, review: flags.review, drawing: flags.drawing })],
};

// Never silently ignore a constraint, especially a pin or an unaided rerun request.
const ALLOWED: Record<string, string[]> = {
  init: ['title', 'prefix', 'base'], project: ['title'], lock: [],
  'check-gate1': ['at', 'base', 'board', 'repo', 'private-markers'],
  lanes: ['at', 'lane', 'from', 'head'],
  'check-proof': ['repo'],
  'check-trace': ['drawing', 'at', 'run', 'unaided', 'start-log'],
  'check-review': ['drawing', 'at', 'repo'],
  'check-fix': ['drawing', 'at', 'review'],
};

interface Output {
  write(text: string): unknown;
}

export function runCli(argv: string[], { stdout = process.stdout, stderr = process.stderr }: { stdout?: Output; stderr?: Output } = {}): number {
  try {
    const { values: flags, positionals, tokens } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, tokens: true });
    const [name, target] = positionals;
    if (flags.help || !name || name === 'help') {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    const command = COMMANDS[name];
    if (!command || !Object.hasOwn(COMMANDS, name)) throw new UsageError(`Unknown command ${name}.`);
    const [needs, run] = command;
    if (!target) throw new UsageError(`Name ${needs}.`);
    if (positionals.length !== 2) throw new UsageError(`Unexpected argument ${positionals[2]}.`);
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option') continue;
      const key = token.name;
      if (key !== 'json' && !ALLOWED[name].includes(key)) throw new UsageError(`${name} does not take --${key}.`);
      if (token.value === '') throw new UsageError(`--${key} needs a value.`);
      if (seen.has(key) && !(key === 'repo' && ['check-gate1', 'check-proof'].includes(name))) throw new UsageError(`Use --${key} once.`);
      seen.add(key);
    }
    const report = run(target, flags);
    stdout.write(`${flags.json ? JSON.stringify(report, null, 2) : report.render()}\n`);
    // A check's receipt is its last line, so a brief or a handoff can quote one line.
    const receipt = 'receipt' in report.facts ? report.facts.receipt : null;
    if (!flags.json && typeof receipt === 'string') stdout.write(`${receipt}\n`);
    return report.passed ? 0 : 1;
  } catch (error) {
    const usage = error instanceof UsageError || (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'));
    if (!usage) throw error;
    stderr.write(`tw: ${error.message}\nRun \`tw help\`.\n`);
    return 2;
  }
}

const [, entry = ''] = process.argv;
if (import.meta.url === pathToFileURL(realPath(entry)).href) process.exitCode = runCli(process.argv.slice(2));
