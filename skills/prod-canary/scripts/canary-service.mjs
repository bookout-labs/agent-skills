#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadAgentToolsConfig } from '../../../bin/config.ts';
import { canaryPaths, writePrivateFile } from './run-canary.mjs';

const NODE = '/opt/homebrew/bin/node';
const RUNNER = fileURLToPath(new URL('./run-canary.mjs', import.meta.url));
const USAGE = 'Usage: node canary-service.mjs <install|start|restart|status|stop|print-plist> [--config <file>] [--state <file>] [--interval <seconds>] [--name <slug>]';
const HOME = homedir();

function options() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    config: { type: 'string' }, state: { type: 'string' }, interval: { type: 'string' }, name: { type: 'string' },
  } });
  const [command] = positionals;
  if (positionals.length !== 1 || !['install', 'start', 'restart', 'status', 'stop', 'print-plist'].includes(command)) throw Error(USAGE);
  const { configFile, stateFile } = canaryPaths(values.config, values.state);
  const seconds = values.interval ?? '1800';
  const interval = Number(seconds);
  if (!/^\d+$/.test(seconds) || interval < 300 || interval > 2147483647) throw Error('--interval must be an integer from 300 to 2147483647 seconds');
  const slug = values.name ?? 'default';
  if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(slug)) throw Error('--name must be a lowercase slug of up to 49 characters');
  const base = `${loadAgentToolsConfig().launchdPrefix}.prod-canary`;
  const label = values.name ? `${base}.${slug}` : base;
  return {
    command, configFile, stateFile, interval, label,
    log: join(HOME, 'Library', 'Logs', `prod-canary-${slug}.log`),
    plist: join(HOME, 'Library', 'LaunchAgents', `${label}.plist`),
  };
}

function xml(value) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(value)) throw Error('Invalid character in plist value');
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\r': '&#13;' };
  return value.replace(/[&<>"'\r]/g, char => entities[char]);
}

const string = value => `<string>${xml(value)}</string>`;

function renderPlist({ configFile, stateFile, interval, label, log }) {
  const args = [NODE, RUNNER, '--config', configFile, '--state', stateFile];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(label)}
  <key>ProgramArguments</key><array>${args.map(string).join('')}</array>
  <key>WorkingDirectory</key>${string(dirname(configFile))}
  <key>EnvironmentVariables</key><dict>
    <key>HOME</key>${string(HOME)}
    <key>PATH</key>${string('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${interval}</integer>
  <key>ProcessType</key><string>Background</string>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>StandardOutPath</key>${string(log)}
  <key>StandardErrorPath</key>${string(log)}
</dict>
</plist>
`;
}

function run(file, args, { input, missingStatus } = {}) {
  const result = spawnSync(file, args, { input, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  if (result.error) throw Error(`${basename(file)} ${args[0]}: ${result.error.code ?? 'failed'}`);
  if (result.status === 0) return result.stdout;
  if (result.status !== null && result.status === missingStatus) return null;
  throw Error(`${basename(file)} ${args[0]}: ${result.stderr.trim() || `exit ${result.status ?? result.signal}`}`);
}

const launchctl = (args, opts) => run('/bin/launchctl', args, opts);

function ifPresent(action) {
  try {
    return action();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function main() {
  const service = options();
  const { command, configFile, interval, label, log, plist } = service;
  const content = renderPlist(service);
  if (command === 'print-plist') {
    if (process.platform === 'darwin') run('/usr/bin/plutil', ['-lint', '-'], { input: content });
    return process.stdout.write(content);
  }
  if (process.platform !== 'darwin') throw Error('Canary services require a macOS GUI login session');
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const info = launchctl(['print', target], { missingStatus: 113 });
  const loaded = info !== null;
  const installed = ifPresent(() => readFileSync(plist, 'utf8'));
  const report = status => console.log(JSON.stringify({ status, label, plist, log, interval }));
  if (command === 'status') {
    const pid = info?.match(/^\s*pid = (\d+)$/m)?.[1];
    console.log(JSON.stringify({ loaded, installed: installed !== null, pid: pid ? Number(pid) : null, label, plist, log }));
    return;
  }
  if (command === 'stop') {
    if (loaded) launchctl(['bootout', target]);
    ifPresent(() => unlinkSync(plist));
    return report('stopped');
  }
  if (!ifPresent(() => statSync(configFile))?.isFile()) throw Error('Canary config file must exist');
  const matches = installed === content;
  if (loaded && command === 'install' && !matches) throw Error('Use restart to update the installed plist while the service is loaded');
  if (loaded && command === 'start' && matches) return report('already_started');
  run('/usr/bin/plutil', ['-lint', '-'], { input: content });
  mkdirSync(dirname(log), { recursive: true });
  const logFd = openSync(log, 'a', 0o600);
  try { fchmodSync(logFd, 0o600); } finally { closeSync(logFd); }
  if (!matches) writePrivateFile(plist, content);
  if (command === 'install') return report('installed');
  if (loaded) launchctl(['bootout', target]);
  launchctl(['bootstrap', domain, plist]);
  return report(command === 'restart' ? 'restarted' : 'started');
}

try {
  main();
} catch (error) {
  console.error(`canary-service: ${error.message}`);
  process.exitCode = 1;
}
