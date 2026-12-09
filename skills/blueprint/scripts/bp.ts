#!/usr/bin/env node
// bp: scaffold, render, build and check a plain-English blueprint page. Run `bp help` for the commands.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkBlueprint } from './lib/check.ts';
import { buildBlueprint } from './lib/page.ts';
import { renderBlueprint } from './lib/render.ts';
import type { Report } from './lib/report.ts';
import { UsageError } from './lib/report.ts';
import { scaffold } from './lib/scaffold.ts';

const HELP = `bp <command> <dir> [options]

  init <dir> [--title <text>]
      Scaffold blueprint.json and a starter views/01-overview.mmd with {{fill: …}} slots.
  render <dir> [--chrome <path>] [--no-overlap-check]
      Render every diagram to SVG in a real browser and fail on any label overlap or connector crossing.
  build <dir> [--root <source-root>] [--inline <out.html>]
      Write <dir>/index.html. --root counts each listed file's lines; --inline also writes a T3 chat fragment.
  check <dir> [--root <source-root>] [--strict]
      Check the spec, slots, pictures, page, plain wording and privacy. --root checks listed files exist;
      --strict makes every note a failure.

Each command exits 0 on pass, 1 on fail, 2 on a usage error. Add --json for JSON.`;

const OPTIONS = {
  title: { type: 'string' },
  chrome: { type: 'string' },
  'no-overlap-check': { type: 'boolean' },
  root: { type: 'string' },
  inline: { type: 'string' },
  strict: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

const COMMANDS: Record<string, (dir: string, flags: Flags) => Report> = {
  init: (dir, flags) => scaffold(dir, { title: flags.title }),
  render: (dir, flags) => renderBlueprint(dir, { chrome: flags.chrome, overlapCheck: !flags['no-overlap-check'] }),
  build: (dir, flags) => buildBlueprint(dir, { root: flags.root, inline: flags.inline }),
  check: (dir, flags) => checkBlueprint(dir, { root: flags.root, strict: flags.strict }),
};

interface Output {
  write(text: string): unknown;
}

export function runCli(argv: string[], { stdout = process.stdout, stderr = process.stderr }: { stdout?: Output; stderr?: Output } = {}): number {
  try {
    const { values: flags, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    const [name, dir] = positionals;
    if (flags.help || !name || name === 'help') {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    const command = COMMANDS[name];
    if (!command) throw new UsageError(`Unknown command ${name}.`);
    if (!dir) throw new UsageError('Name the blueprint folder.');
    const report = command(dir, flags);
    stdout.write(`${flags.json ? JSON.stringify(report, null, 2) : report.render()}\n`);
    return report.passed ? 0 : 1;
  } catch (error) {
    const usage = error instanceof UsageError || (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'));
    if (!usage) throw error;
    stderr.write(`bp: ${error.message}\nRun \`bp help\`.\n`);
    return 2;
  }
}

const [, entry = ''] = process.argv;
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) process.exitCode = runCli(process.argv.slice(2));
