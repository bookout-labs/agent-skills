// Detached macOS launchd service for the Command Board. Modeled on progress-board's board-service.mjs.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const usage = 'Usage: node command-service.mjs <start|restart|status|stop|print-plist> [--dir <board-dir>] [--port <port>] [--name <slug>] [--server <path>]';
const home = homedir();
const pathFrom = (dir, file) => file.startsWith('~/') ? resolve(home, file.slice(2)) : resolve(dir, file);

// LaunchAgent label prefix from the private agent-tools config. Self-contained because this file is copied into live board folders.
// Search order matches bin/config.ts: $AGENT_TOOLS_CONFIG, then ~/.config/agent-tools.json, then 'com.agent-skills'.
function launchdPrefix(env = process.env) {
  const explicit = env.AGENT_TOOLS_CONFIG;
  const path = explicit ? pathFrom(process.cwd(), explicit) : join(home, '.config', 'agent-tools.json');
  if (!existsSync(path)) {
    if (explicit) throw Error(`AGENT_TOOLS_CONFIG not found: ${path}`);
    return 'com.agent-skills';
  }
  const prefix = JSON.parse(readFileSync(path, 'utf8'))?.launchdPrefix ?? 'com.agent-skills';
  if (typeof prefix !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(prefix)) throw Error(`launchdPrefix must be reverse-DNS like com.example, got ${JSON.stringify(prefix)}`);
  return prefix;
}

function serviceOptions(values) {
  const dir = pathFrom(process.cwd(), values.dir ?? process.cwd());
  const slug = values.name ?? 'command-board';
  if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(slug)) throw Error('--name must match ^[a-z0-9][a-z0-9-]{0,48}$');
  const config = join(dir, 'config.json');
  const rawPort = values.port ?? (existsSync(config) ? JSON.parse(readFileSync(config, 'utf8'))?.port : undefined) ?? 4725;
  const port = Number(rawPort);
  if (!/^\d{4,5}$/.test(String(rawPort)) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error('Port must be an integer from 1024 to 65535');
  }
  const label = `${launchdPrefix()}.${slug}`;
  const url = `http://127.0.0.1:${port}/`;
  return {
    dir, label, port, url, healthUrl: url + 'api/health',
    server: pathFrom(process.cwd(), values.server ?? join(dir, 'server.mjs')),
    plist: join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    log: join(home, 'Library', 'Logs', `${slug}.log`),
  };
}

function xml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\r': '&#13;' };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/u.test(String(value))) throw Error('Invalid character in plist value');
  return String(value).replace(/[&<>"'\r]/g, char => entities[char]);
}

const samePath = (left, right) => { try { return realpathSync(left) === realpathSync(right); } catch { return false; } };

// launchd keeps the path it was given; a versioned Cellar path breaks on the next `brew upgrade`.
function stableNodePath() {
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (existsSync(candidate) && samePath(candidate, process.execPath)) return candidate;
  }
  return process.execPath;
}

function plistXml({ dir, label, log, port, server }) {
  const nodeBin = stableNodePath();
  const path = [...new Set([dirname(nodeBin), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(':');
  const string = value => `<string>${xml(value)}</string>`;
  const entry = (key, value) => `<key>${xml(key)}</key>${value}`;
  const env = { PATH: path, HOME: home, COMMAND_BOARD_PORT: port };
  const entries = {
    Label: string(label),
    ProgramArguments: `<array>${[nodeBin, server, '--dir', dir].map(string).join('')}</array>`,
    WorkingDirectory: string(dir),
    EnvironmentVariables: `<dict>${Object.entries(env).map(([key, value]) => entry(key, string(value))).join('')}</dict>`,
    RunAtLoad: '<true/>',
    KeepAlive: '<true/>',
    ThrottleInterval: '<integer>2</integer>',
    StandardOutPath: string(log),
    StandardErrorPath: string(log),
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(entries).map(([key, value]) => '  ' + entry(key, value)).join('\n')}
</dict>
</plist>
`;
}

function run(file, args, absent = () => false) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 15000 });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout;
  if (absent(result)) return null;
  throw Error(`${basename(file)} ${args.join(' ')}: ${result.stderr.trim() || `exit ${result.status ?? result.signal}`}`);
}

const launchctl = (args, absent) => run('/bin/launchctl', args, absent);
const noMatch = ({ status, stderr }) => status === 1 && !stderr.trim();

function serviceState(target) {
  const info = launchctl(['print', target], ({ status }) => status === 113);
  const pid = info?.match(/^\s*pid = (\d+)$/m)?.[1];
  return { loaded: info !== null, pid: pid ? Number(pid) : null };
}

const listeners = port => (run('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], noMatch) ?? '')
  .split(/\s+/).filter(Boolean).map(Number);

function unlinkOptional(file) {
  try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function writePlist(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o644, flag: 'wx' });
    chmodSync(temporary, 0o644);
    renameSync(temporary, file);
  } finally {
    unlinkOptional(temporary);
  }
}

async function healthy(url) {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(500) });
    await response.body?.cancel();
    return response.status === 200;
  } catch { return false; }
}

function ownsPort(port, pid) {
  const owners = pid ? listeners(port) : [];
  return owners.length === 1 && owners[0] === pid;
}

async function waitFor(test, ms) {
  const until = Date.now() + ms;
  do {
    if (await test()) return true;
    await delay(Math.min(150, Math.max(0, until - Date.now())));
  } while (Date.now() < until);
  return false;
}

async function main() {
  const flags = ['dir', 'port', 'name', 'server'];
  const { values, positionals } = parseArgs({ options: Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])), allowPositionals: true });
  const [command] = positionals;
  if (positionals.length !== 1 || !['start', 'restart', 'status', 'stop', 'print-plist'].includes(command)) throw Error(usage);
  const service = serviceOptions(values);
  const desired = plistXml(service);
  if (command === 'print-plist') return process.stdout.write(desired);
  if (process.platform !== 'darwin') throw Error('The Command Board service requires a macOS GUI login session');
  const { label, log, plist, port, url, healthUrl } = service;
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const summary = { label, plist, url, port, log };
  const state = serviceState(target);
  if (command === 'status') {
    return console.log(JSON.stringify({ ...summary, ...state, healthy: ownsPort(port, state.pid) && await healthy(healthUrl) }));
  }
  const report = status => console.log(JSON.stringify({ ok: true, status, ...summary }));
  if (command === 'stop') {
    if (state.loaded) launchctl(['bootout', target], () => !serviceState(target).loaded);
    unlinkOptional(plist);
    return report('stopped');
  }
  const matches = existsSync(plist) && readFileSync(plist).equals(Buffer.from(desired));
  if (command === 'start' && matches && ownsPort(port, state.pid) && await healthy(healthUrl)) return report('already_running');
  realpathSync(service.server);
  const foreign = listeners(port).filter(pid => pid !== state.pid);
  if (foreign.length) throw Error(`Port ${port} is held by PID ${foreign.join(', ')}, which is not ${label}`);
  mkdirSync(dirname(log), { recursive: true });
  if (!state.loaded || !matches) {
    if (!matches) writePlist(plist, desired);
    if (state.loaded) launchctl(['bootout', target], () => !serviceState(target).loaded);
    if (!await waitFor(() => listeners(port).length === 0, 2000)) throw Error(`Port ${port} did not become free`);
    // bootstrap starts the job through RunAtLoad; a kickstart -k here would kill that first launch.
    launchctl(['bootstrap', domain, plist]);
  } else {
    launchctl(['kickstart', '-k', target]);
  }
  if (!await waitFor(async () => await healthy(healthUrl) && ownsPort(port, serviceState(target).pid), 8000)) {
    throw Error(`Command board did not become healthy at ${healthUrl}. See ${log}`);
  }
  report(command === 'restart' ? 'restarted' : 'started');
}

try { await main(); } catch (error) {
  console.error(`command-service: ${error.message}`);
  process.exitCode = 1;
}
