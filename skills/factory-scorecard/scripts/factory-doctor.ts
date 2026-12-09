#!/usr/bin/env node
// Repository settings check (K10): one line per item, PASS or FAIL with the exact fix. Read-only.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadAgentToolsConfig } from '../../../bin/config.ts';

type Json = any;
export type Api = (path: string) => Json;
export type Status = 'PASS' | 'FAIL' | 'WARN';
export interface Check { status: Status; item: string; fix?: string }
export interface DoctorOptions {
  api?: Api;
  appAccess?: (repo: string) => boolean | null;
  // Filenames in the orchestration bin directory; null or omitted skips the .ts-everywhere check.
  binFiles?: string[] | null;
  binDir?: string;
  // GitHub App slug to look for; defaults to appSlug in the agent-tools config.
  appSlug?: string;
}

export const DEFAULT_BIN_DIR = join(homedir(), '.claude', 'orchestrate', 'bin');
const RULESET = 'protect-main';
const BOT_TOKEN = join(DEFAULT_BIN_DIR, 'bot-token.sh');

class ApiError extends Error {}

export function liveApi(path: string): Json {
  try {
    return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (error: any) {
    throw new ApiError((error.stderr?.toString() ?? error.message).trim().split('\n').at(-1));
  }
}

// A fixture maps each API path to its JSON response, or to {"__error": "<message>"}.
export function fixtureApi(fixture: Record<string, Json>): Api {
  return path => {
    if (!(path in fixture)) throw new ApiError(`no fixture for ${path}`);
    const value = fixture[path];
    if (value && typeof value === 'object' && '__error' in value) throw new ApiError(String(value.__error));
    return value;
  };
}

// Mint (and discard) an installation token scoped to the repo; success proves the App can reach it.
export function liveAppAccess(repo: string): boolean | null {
  if (!existsSync(BOT_TOKEN)) return null;
  try {
    return execFileSync(BOT_TOKEN, ['--repo', repo], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch {
    return false;
  }
}

const patch = (repo: string, body: unknown): string => `gh api -X PATCH repos/${repo} --input - <<<'${JSON.stringify(body)}'`;
const rulesetFix = (repo: string, id: number, what: string): string => `${what} in ruleset ${RULESET}: gh api repos/${repo}/rulesets/${id} --jq '{rules,bypass_actors}' > r.json, edit r.json, then gh api -X PUT repos/${repo}/rulesets/${id} --input r.json`;

export function doctor(repo: string, { api = liveApi, appAccess = liveAppAccess, binFiles = null, binDir = DEFAULT_BIN_DIR, appSlug }: DoctorOptions = {}) {
  const checks: Check[] = [];
  const add = (status: Status, item: string, fix?: string) => checks.push(fix ? { status, item, fix } : { status, item });
  const read = (path: string): { value?: Json; error?: string } => {
    try { return { value: api(path) }; } catch (error: any) { return { error: error.message }; }
  };

  const list = read(`repos/${repo}/rulesets`);
  const summary = Array.isArray(list.value) ? list.value.find((r: Json) => r.name === RULESET) : null;
  const ruleset = summary ? read(`repos/${repo}/rulesets/${summary.id}`) : null;
  if (list.error || ruleset?.error) {
    add('FAIL', `ruleset ${RULESET} readable`, `grant admin read on ${repo}; gh said: ${list.error ?? ruleset?.error}`);
  } else if (!summary) {
    add('FAIL', `ruleset ${RULESET} exists`, `create a branch ruleset named ${RULESET} targeting the default branch: Settings > Rules > Rulesets > New branch ruleset`);
  } else {
    const rs = ruleset!.value;
    const id: number = summary.id;
    const rule = (type: string): Json => (rs.rules ?? []).find((r: Json) => r.type === type);
    const pr = rule('pull_request')?.parameters ?? {};
    add(rs.enforcement === 'active' ? 'PASS' : 'FAIL', `ruleset ${RULESET} enforcement active`,
      `gh api -X PUT repos/${repo}/rulesets/${id} -f enforcement=active`);
    add(pr.required_approving_review_count >= 1 ? 'PASS' : 'FAIL', `required approving reviews >= 1 (now ${pr.required_approving_review_count ?? 'none'})`,
      rulesetFix(repo, id, 'set pull_request.parameters.required_approving_review_count to 1'));
    add(pr.dismiss_stale_reviews_on_push === true ? 'PASS' : 'FAIL', 'dismiss stale reviews on push',
      rulesetFix(repo, id, 'set pull_request.parameters.dismiss_stale_reviews_on_push to true'));
    add(pr.require_code_owner_review === true ? 'PASS' : 'FAIL', 'code owner review required',
      rulesetFix(repo, id, 'set pull_request.parameters.require_code_owner_review to true'));
    // With one required approval, this setting demands a second human approval after any bot push: a merge deadlock.
    add(pr.require_extra_approval_for_unattributed_changes !== true ? 'PASS' : 'FAIL', 'no extra approval for unattributed changes',
      rulesetFix(repo, id, 'set pull_request.parameters.require_extra_approval_for_unattributed_changes to false'));
    add(rule('merge_queue') ? 'PASS' : 'FAIL', 'merge queue enabled', rulesetFix(repo, id, 'add a merge_queue rule'));
    const contexts = (rule('required_status_checks')?.parameters?.required_status_checks ?? []).map((c: Json) => c.context);
    add(contexts.includes('check') ? 'PASS' : 'FAIL', 'required status check "check"',
      rulesetFix(repo, id, 'add {"context":"check"} to required_status_checks.parameters.required_status_checks'));
    const admins = (rs.bypass_actors ?? []).filter((a: Json) => a.actor_type === 'OrganizationAdmin'
      || (a.actor_type === 'RepositoryRole' && a.actor_id === 5));
    if (!admins.length) add('PASS', 'no admin bypass');
    else {
      const modes = [...new Set(admins.map((a: Json) => a.bypass_mode ?? 'always'))].join(',');
      add('WARN', `admin bypass active (${modes})`, rulesetFix(repo, id, 'remove the OrganizationAdmin / admin role entry from bypass_actors'));
    }
  }

  const meta = read(`repos/${repo}`);
  const sa = meta.value?.security_and_analysis ?? {};
  const enabled = (key: string): boolean => sa[key]?.status === 'enabled';
  if (meta.error) add('FAIL', 'repository readable', `check gh auth and access to ${repo}; gh said: ${meta.error}`);
  else {
    add(enabled('secret_scanning') ? 'PASS' : 'FAIL', 'secret scanning enabled',
      patch(repo, { security_and_analysis: { secret_scanning: { status: 'enabled' } } }));
    add(enabled('secret_scanning_push_protection') ? 'PASS' : 'FAIL', 'secret scanning push protection enabled',
      patch(repo, { security_and_analysis: { secret_scanning_push_protection: { status: 'enabled' } } }));
  }

  const codeql = read(`repos/${repo}/code-scanning/default-setup`);
  const codeqlOn = codeql.value?.state === 'configured';
  add(codeqlOn ? 'PASS' : 'FAIL', `CodeQL default setup configured${codeqlOn ? '' : ` (now ${codeql.value?.state ?? codeql.error})`}`,
    `gh api -X PATCH repos/${repo}/code-scanning/default-setup -f state=configured`);

  let dependabot = meta.value ? enabled('dependabot_security_updates') : false;
  if (!dependabot) dependabot = read(`repos/${repo}/automated-security-fixes`).value?.enabled === true;
  add(dependabot ? 'PASS' : 'FAIL', 'Dependabot security updates enabled', `gh api -X PUT repos/${repo}/automated-security-fixes`);

  const owner = repo.split('/')[0];
  const installs = read(`orgs/${owner}/installations`);
  const APP = appSlug ?? loadAgentToolsConfig().appSlug;
  const install = installs.value?.installations?.find((i: Json) => i.app_slug === APP);
  const appFix = `install ${APP} on ${repo}: https://github.com/organizations/${owner}/settings/installations${install ? `/${install.id}` : ''}`;
  if (installs.error) add('FAIL', `GitHub App ${APP} installed`, `could not list installations for ${owner} (${installs.error}); ${appFix}`);
  else if (!install) add('FAIL', `GitHub App ${APP} installed`, appFix);
  else if (install.repository_selection === 'all') add('PASS', `GitHub App ${APP} installed (all repositories)`);
  else {
    const access = appAccess(repo);
    if (access === true) add('PASS', `GitHub App ${APP} installed and can reach ${repo}`);
    else if (access === false) add('FAIL', `GitHub App ${APP} can reach ${repo}`, `add ${repo} to the selected repositories: ${appFix}`);
    else add('PASS', `GitHub App ${APP} installed (selected repositories; repo access not verified without bot-token.sh)`);
  }

  const vars = read(`repos/${repo}/actions/variables?per_page=100`);
  const leftover: string[] = (vars.value?.variables ?? []).map((v: Json) => v.name).filter((name: string) => name.startsWith('FOREMAN_')).sort();
  if (vars.error) add('FAIL', 'repository variables readable', `check gh auth for ${repo}; gh said: ${vars.error}`);
  else add(leftover.length ? 'FAIL' : 'PASS', leftover.length ? `leftover FOREMAN_* variables: ${leftover.join(', ')}` : 'no leftover FOREMAN_* variables',
    leftover.map(name => `gh variable delete ${name} --repo ${repo}`).join(' && '));

  // TypeScript everywhere (owner ruling 2026-12-09): orchestration scripts are .ts, never .mjs.
  if (binFiles) {
    const mjs = binFiles.filter(name => name.endsWith('.mjs')).sort();
    add(mjs.length ? 'FAIL' : 'PASS', mjs.length ? `.mjs scripts in ${binDir}: ${mjs.join(', ')}` : `no .mjs scripts in ${binDir}`,
      'convert to .ts per typescript-everywhere.md');
  }

  return { repo, ok: checks.every(c => c.status !== 'FAIL'), failures: checks.filter(c => c.status === 'FAIL').length, checks };
}

export const line = (c: Check): string => (c.status === 'PASS' ? `PASS ${c.item}` : `${c.status} ${c.item} -> ${c.fix}`);

function main(): void {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    repo: { type: 'string' }, 'app-slug': { type: 'string' }, fixture: { type: 'string' }, 'bin-dir': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: factory-doctor.ts [--repo OWNER/NAME] [--app-slug SLUG] [--fixture <responses.json>] [--bin-dir <dir>] [--json]');
    return;
  }
  const settings = loadAgentToolsConfig();
  const repo = values.repo ?? positionals[0] ?? settings.defaultRepo;
  if (!repo) throw Error('no default repo configured; pass --repo OWNER/NAME');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error(`--repo must be OWNER/NAME, got: ${repo}`);
  const binDir = resolve(values['bin-dir'] ?? DEFAULT_BIN_DIR);
  const options: DoctorOptions = { binDir, appSlug: values['app-slug'] ?? settings.appSlug };
  if (values.fixture) {
    const fixture = JSON.parse(readFileSync(resolve(values.fixture), 'utf8'));
    options.api = fixtureApi(fixture);
    options.appAccess = () => fixture.__appAccess ?? null;
    // Fixture runs check the bin directory only when the fixture lists it or --bin-dir names one.
    options.binFiles = fixture.__binFiles ?? (values['bin-dir'] ? readdirSync(binDir) : null);
  } else {
    options.binFiles = readdirSync(binDir);
  }
  const report = doctor(repo, options);
  console.log(values.json ? JSON.stringify(report) : report.checks.map(line).join('\n'));
  if (!report.ok) process.exitCode = 2;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); } catch (error: any) {
    console.error(`factory-doctor: ${error.message}`);
    process.exitCode = 1;
  }
}
