import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const usage = 'Usage: node board-service.mjs <start|restart|status|stop|print-plist> [--dir <board-dir>] [--port <port>] [--kind <progress|audit>] [--name <slug>] [--coordinator-thread-file <path>] [--t3-cli <path>] [--server <path>]';
const flags = ['dir', 'port', 'kind', 'name', 'coordinator-thread-file', 't3-cli', 'server'];
const cliOptions = Object.fromEntries(flags.map(flag => [flag, { type: 'string' }]));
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

function boardOptions(values) {
  const dir = pathFrom(process.cwd(), values.dir ?? process.cwd());
  const config = join(dir, 'config.json');
  const kind = values.kind ?? (existsSync(config) ? 'progress' : 'audit');
  if (!['progress', 'audit'].includes(kind)) throw Error('--kind must be progress or audit');
  const slug = values.name ?? basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 49).replace(/-$/, '');
  if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(slug)) throw Error('Use --name with a slug matching ^[a-z0-9][a-z0-9-]{0,48}$');
  const label = `${launchdPrefix()}.board.${slug}`;
  const rawPort = values.port ?? (kind === 'audit' ? 4750 : JSON.parse(readFileSync(config, 'utf8'))?.port ?? 4718);
  const port = Number(rawPort);
  if (!/^\d{4,5}$/.test(String(rawPort)) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error('Port must be an integer from 1024 to 65535');
  }
  const server = pathFrom(process.cwd(), values.server ?? join(dir, 'server.mjs'));
  const t3 = pathFrom(process.cwd(), values['t3-cli'] ?? join(home, '.local/bin/t3'));
  const url = `http://127.0.0.1:${port}/`;
  return {
    dir, kind, label, port, server, t3, url,
    healthUrl: url + (kind === 'progress' ? 'api/state' : 'api/health'),
    threadFile: values['coordinator-thread-file'] && pathFrom(dir, values['coordinator-thread-file']),
    plist: join(home, 'Library', 'LaunchAgents', label + '.plist'),
    log: join(home, 'Library', 'Logs', `board-${slug}.log`),
  };
}

function xml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\r': '&#13;' };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(String(value))) throw Error('Invalid character in plist value');
  return String(value).replace(/[&<>"'\r]/g, char => entities[char]);
}

function stableNodePath() {
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (existsSync(candidate) && samePath(candidate, process.execPath)) return candidate;
  }
  return process.execPath;
}

function plistXml({ dir, kind, label, log, port, server, t3, threadFile }) {
  const nodeBin = stableNodePath();
  const path = [...new Set([dirname(nodeBin), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(':');
  const env = { PATH: path, HOME: home };
  const args = [nodeBin, server];
  if (kind === 'progress') {
    Object.assign(env, { DASHBOARD_PORT: port, DASHBOARD_T3_CLI: t3 });
  } else {
    args.push('--dir', dir);
    Object.assign(env, { AUDIT_PORT: port, AUDIT_T3_CLI: t3, AUDIT_DIR: dir });
    if (threadFile) env.AUDIT_COORDINATOR_THREAD_FILE = threadFile;
  }
  const string = value => `<string>${xml(value)}</string>`;
  const entry = (key, value) => `<key>${xml(key)}</key>${value}`;
  const entries = {
    Label: string(label),
    ProgramArguments: `<array>${args.map(string).join('')}</array>`,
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
const missingService = ({ status }) => status === 113;
const noMatch = ({ status, stderr }) => status === 1 && !stderr.trim();
const lsof = args => run('/usr/sbin/lsof', args, noMatch);

function serviceState(target) {
  const info = launchctl(['print', target], missingService);
  const pid = info?.match(/^\s*pid = (\d+)$/m)?.[1];
  return { loaded: info !== null, pid: pid ? Number(pid) : null };
}

function listeners(port) {
  return (lsof(['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN']) ?? '').split(/\s+/).filter(Boolean).map(Number);
}

function samePath(left, right) {
  try { return realpathSync(left) === realpathSync(right); } catch { return false; }
}

function isLegacyBoard(pid, { dir, kind, server }) {
  const output = run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'ucomm=', '-o', 'command='], noMatch);
  const match = output?.trim().match(/^(\d+)\s+node\s+(.+)$/s);
  if (!match || Number(match[1]) !== process.getuid()) return false;
  const command = match[2];
  const args = command.startsWith(process.execPath + ' ')
    ? command.slice(process.execPath.length + 1)
    : command.match(/^(?:\S+\/)?node (.+)$/s)?.[1];
  if (!args) return false;
  const parts = kind === 'audit' ? args.split(' --dir ') : [args];
  if (kind === 'audit' && parts.length !== 2) return false;
  const [script, auditDir] = parts;
  const cwd = [script, auditDir].some(path => path && !path.startsWith('/'))
    ? lsof(['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])?.match(/^n(.+)$/m)?.[1]
    : '/';
  return Boolean(cwd && samePath(resolve(cwd, script), server) && (!auditDir || samePath(resolve(cwd, auditDir), dir)));
}

function bootout(target) {
  launchctl(['bootout', target], () => !serviceState(target).loaded);
}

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

// The board directory an installed job serves. Two boards whose folders share a name share a label.
function servedDir(file) {
  return run('/usr/bin/plutil', ['-extract', 'WorkingDirectory', 'raw', '-n', '-o', '-', file], () => true)?.trim() || null;
}

function installedPlist(file) {
  try { return readFileSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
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
  const { values, positionals } = parseArgs({ options: cliOptions, allowPositionals: true });
  const [command] = positionals;
  if (positionals.length !== 1 || !['start', 'restart', 'status', 'stop', 'print-plist'].includes(command)) throw Error(usage);
  const board = boardOptions(values);
  const desired = plistXml(board);
  if (command === 'print-plist') return process.stdout.write(desired);
  if (process.platform !== 'darwin') throw Error('Board services require a macOS GUI login session');
  const { label, log, plist, port, url, healthUrl } = board;
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const summary = { label, plist, url, port, log };
  const state = serviceState(target);
  if (command === 'status') {
    const served = installedPlist(plist) ? servedDir(plist) : null;
    console.log(JSON.stringify({ ...summary, ...state, serves: served ? samePath(served, board.dir) : null,
      healthy: ownsPort(port, state.pid) && await healthy(healthUrl) }));
    return;
  }
  const report = status => console.log(JSON.stringify({
    ok: true,
    status,
    ...summary,
    ...(status !== 'stopped' ? { next: `Call preview_open(target: { kind: "environment-port", port: ${port} }, open: true) so the owner sees the board in their drawer.` } : {}),
  }));
  const installed = installedPlist(plist);
  const matches = installed?.equals(Buffer.from(desired));
  if (installed && !matches) {
    const dir = servedDir(plist);
    if (dir && dir !== board.dir && !samePath(dir, board.dir)) throw Error(`${label} belongs to another board. Use --name to choose a different slug`);
  }
  if (command === 'stop') {
    if (state.loaded) bootout(target);
    unlinkOptional(plist);
    return report('stopped');
  }
  if (command === 'start' && matches && ownsPort(port, state.pid) && await healthy(healthUrl)) {
    return report('already_running');
  }
  realpathSync(board.server);
  const legacy = listeners(port).filter(pid => pid !== state.pid);
  const managed = legacy.length ? (launchctl(['list']).match(/^\d+(?=\s)/gm) ?? []).map(Number) : [];
  for (const pid of legacy) {
    const managedElsewhere = managed.includes(pid);
    if ((managedElsewhere || !isLegacyBoard(pid, board)) && listeners(port).includes(pid)) {
      const reason = managedElsewhere ? 'which belongs to another launchd service' : 'whose command does not identify this board';
      throw Error(`Port ${port} is held by PID ${pid}, ${reason}`);
    }
  }
  for (const pid of legacy) {
    if (managed.includes(pid) || !isLegacyBoard(pid, board)) continue;
    try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  mkdirSync(dirname(log), { recursive: true });
  const mustBootstrap = !state.loaded || !matches;
  if (!matches) writePlist(plist, desired);
  if (mustBootstrap) {
    if (state.loaded) bootout(target);
    if (!await waitFor(() => listeners(port).length === 0, 2000)) throw Error(`Port ${port} did not become free`);
    launchctl(['bootstrap', domain, plist]);
  } else {
    if (legacy.length && !await waitFor(() => listeners(port).length <= (state.pid ? 1 : 0), 2000)) {
      throw Error(`Port ${port} did not become free`);
    }
    launchctl(['kickstart', '-k', target]);
  }
  if (!await waitFor(async () => await healthy(healthUrl) && ownsPort(port, serviceState(target).pid), 8000)) {
    throw Error(`Board did not become healthy at ${healthUrl}. See ${log}`);
  }
  report(command === 'restart' ? 'restarted' : 'started');
}

try { await main(); } catch (error) {
  console.error(`board-service: ${error.message}`);
  process.exitCode = 1;
}
