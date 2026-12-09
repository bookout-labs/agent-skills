#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { constants, closeSync, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { expandHome, loadAgentToolsConfig } from '../../../bin/config.ts';
import { atomicWrite, generatorOptions, integer, outputPath, pathFrom, privateDirectory, unlinkOptional } from './generate-scorecard.mjs';

const NODE = '/opt/homebrew/bin/node';
const home = homedir();
const generator = fileURLToPath(new URL('./generate-scorecard.mjs', import.meta.url));
const pathFlags = ['handoffs-dir', 'prs-fixture', 'coordinator-thread-file'];
const generatorFlags = ['repos', ...pathFlags, 'ledgers', 'days', 'doctor-repos', 'notify'];
const options = {
  ...Object.fromEntries(['out-dir', ...generatorFlags, 'help'].map(flag => [flag, generatorOptions[flag]])),
  ...Object.fromEntries(['name', 'weekday', 'hour', 'minute'].map(flag => [flag, { type: 'string' }])),
};
const usage = 'Usage: node scorecard-service.mjs <start|restart|status|stop|print-plist> [--out-dir <private-dir>] [--name <slug>] [--weekday 0] [--hour 22] [--minute 0] [--repos <owner/repo,...>] [--handoffs-dir <path>] [--ledgers <path,...>] [--prs-fixture <json>] [--days 7] [--doctor-repos <owner/repo,...>] [--coordinator-thread-file <path>] [--notify]';

function settings(values) {
  const dir = outputPath(values['out-dir'] ?? expandHome(loadAgentToolsConfig().scorecard.outDir));
  const slug = values.name;
  if (slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,48}$/.test(slug)) throw Error('--name must be a lowercase slug');
  const base = `${loadAgentToolsConfig().launchdPrefix}.factory-scorecard`;
  const label = slug ? `${base}.${slug}` : base;
  const calendar = {
    Weekday: integer(values.weekday ?? '0', 0, 7, 'weekday'),
    Hour: integer(values.hour ?? '22', 0, 23, 'hour'),
    Minute: integer(values.minute ?? '0', 0, 59, 'minute'),
  };
  if (values.notify && !values['coordinator-thread-file']) throw Error('--notify requires --coordinator-thread-file');
  if (values.days !== undefined) integer(values.days, 1, 36500, 'days');

  const args = [NODE, generator, '--out-dir', dir];
  for (const flag of generatorFlags) {
    const value = values[flag];
    if (!value) continue;
    args.push(`--${flag}`);
    if (flag === 'notify') continue;
    if (flag === 'ledgers') args.push(value.split(',').map(part => part.trim()).filter(Boolean).map(pathFrom).join(','));
    else args.push(pathFlags.includes(flag) ? pathFrom(value) : value);
  }
  return {
    dir, label, calendar, args,
    plist: join(home, 'Library', 'LaunchAgents', label + '.plist'),
    log: join(dir, label + '.log'),
  };
}

function string(value) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(value)) throw Error('Invalid character in plist value');
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\r': '&#13;' };
  return `<string>${value.replace(/[&<>"'\r]/g, character => entities[character])}</string>`;
}

function plistXml({ dir, label, calendar, args, log }) {
  const entry = (key, value) => `<key>${key}</key>${value}`;
  const dict = entries => `<dict>\n${Object.entries(entries).map(([key, value]) => '  ' + entry(key, value)).join('\n')}\n</dict>`;
  const calendarXml = dict(Object.fromEntries(Object.entries(calendar).map(([key, value]) => [key, `<integer>${value}</integer>`])));
  const path = [dirname(NODE), join(home, '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${dict({
  Label: string(label),
  ProgramArguments: `<array>${args.map(string).join('')}</array>`,
  WorkingDirectory: string(dir),
  EnvironmentVariables: dict({ PATH: string(path), HOME: string(home) }),
  StartCalendarInterval: calendarXml,
  ThrottleInterval: '<integer>2</integer>',
  Umask: '<integer>63</integer>',
  StandardOutPath: string(log),
  StandardErrorPath: string(log),
})}
</plist>
`;
}

function run(file, args, { input, missing } = {}) {
  const result = spawnSync(file, args, { input, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (missing?.(result)) return null;
  throw Error(`${basename(file)} ${args[0]}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? result.signal}`}`);
}

const launchctl = (args, options) => run('/bin/launchctl', args, options);
const installed = target => launchctl(['print', target], { missing: ({ status }) => status === 113 });
const logMode = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function prepareLog(path) {
  const fd = openSync(path, logMode, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Select an output directory with a regular, private service log');
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

function savedPlist(path) {
  try { return readFileSync(path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function main() {
  const { positionals, values } = parseArgs({ options, allowPositionals: true });
  const [command] = positionals;
  if (values.help) return console.log(usage);
  if (positionals.length !== 1 || !['start', 'restart', 'status', 'stop', 'print-plist'].includes(command)) throw Error(usage);
  const config = settings(values);
  const { dir, label, calendar, plist, log } = config;
  const desired = plistXml(config);
  if (command === 'print-plist') {
    if (process.platform === 'darwin') run('/usr/bin/plutil', ['-lint', '-'], { input: desired });
    process.stdout.write(desired);
    return;
  }
  if (process.platform !== 'darwin') throw Error('Scorecard scheduling requires macOS');
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const report = state => console.log(JSON.stringify({ label, calendar, plist, log, ...state }));

  const state = installed(target);
  if (command === 'status') {
    const pid = state?.match(/^\s*pid = (\d+)$/m)?.[1];
    return report({ loaded: state !== null, pid: pid ? Number(pid) : null });
  }
  const bootout = () => launchctl(['bootout', target], { missing: () => installed(target) === null });
  if (command === 'stop') {
    if (state !== null) bootout();
    unlinkOptional(plist);
    return report({ status: 'stopped' });
  }

  run('/usr/bin/plutil', ['-lint', '-'], { input: desired });
  const previous = savedPlist(plist);
  if (command === 'start' && state !== null && previous === desired) return report({ status: 'already_scheduled' });
  privateDirectory(dir);
  prepareLog(log);
  mkdirSync(dirname(plist), { recursive: true });
  if (state !== null) bootout();
  if (previous !== desired) atomicWrite(plist, desired);
  launchctl(['bootstrap', domain, plist]);
  report({ status: command === 'restart' ? 'rescheduled' : 'scheduled' });
}

try { main(); } catch (error) {
  console.error(`scorecard-service: ${error.message}`);
  process.exitCode = 1;
}
