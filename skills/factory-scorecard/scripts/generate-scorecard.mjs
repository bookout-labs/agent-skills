#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DAY = 86_400_000;
const PR_LIMIT = 50;
const PR_FIELDS = 'number,title,url,createdAt,mergedAt,reviews,statusCheckRollup';
const REPO = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);
const CHURN = {
  scope_or_escape_guards: [
    'Scope and escape paths',
    /\b(?:scope (?:creep|drift|leak|guard|mismatch)|out.of.scope|escape (?:guard|path|hatch)|path traversal|(?:missing|out of|outside (?:the)?) scope|un(?:guarded|scoped))\b/i,
    'Add a check at the affected boundary and a regression case that exercises the rejected path.',
  ],
  test_flake_or_selector_drift: [
    'Flakes and selector drift',
    /\b(?:flakes?|flaky|flakiness|selector (?:drift|broke|mismatch)|(?:stale|brittle|unstable) selectors?|intermittent (?:test|failure))\b/i,
    'Replace selector or timing assumptions in the affected flow with role-based locators and observable readiness checks.',
  ],
  static_complexity_or_lint: [
    'Complexity and lint',
    /\b(?:lint(?:ing|er)?|eslint|ruff|cyclomatic|cognitive complexity|complexity (?:limit|budget)|static analysis)\b/i,
    'Run the existing lint and complexity checks on changed files before requesting review.',
  ],
  schema_or_contract_mismatch: [
    'Schema and contract mismatches',
    /\b(?:schema|contract|payload)\b.{0,40}\b(?:mismatch|drift|invalid|missing|changed|breaking|incompatib\w*)\b|\b(?:invalid|incompatib\w*|missing|breaking)\b.{0,30}\b(?:schema|contract|payload)\b/i,
    'Add a producer-to-consumer test that runs the changed payload through the existing contract validator.',
  ],
  ci_or_env_timeout: [
    'CI and environment timeouts',
    /\b(?:time[ -]?outs?|timed out|runner (?:capacity|unavailable)|environment (?:unavailable|drift)|queue (?:delay|stall))\b/i,
    'Record setup and execution timings in the affected CI job, then fix the slow phase and verify it against the existing timeout.',
  ],
  missing_edge_case_validation: [
    'Missing edge-case validation',
    /\b(?:edge[- ]cases?|missing validation|validation gap|unhandled (?:input|empty|null|error)|boundary (?:case|condition))\b/i,
    'Add a boundary-case test through the public entry point for the input that triggered review.',
  ],
};
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ranked = (counts, key) => counts.sort((a, b) => b.count - a.count || order(a[key], b[key])).slice(0, 3);
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const iso = value => new Date(value).toISOString();
const cleanId = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim() : '';
const dateOnly = date => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(time(date)) && iso(time(date)).startsWith(date);
const localDate = date => [date.getFullYear(), date.getMonth() + 1, date.getDate()]
  .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-');

const strings = [
  'out-dir', 'repos', 'handoffs-dir', 'ledgers', 'prs-fixture', 'days', 'now', 'coordinator-thread-file',
  'claude-dir', 'codex-dir', 'rates', 'doctor-repos', 'doctor-fixture',
];
const scripts = dirname(fileURLToPath(import.meta.url));
const RECEIPT = /^Review-Receipt: head=[0-9a-f]{7,40} builder=\S+\((claude|codex|gemini|grok|unknown)\) reviewer=\S+\((claude|codex|gemini|grok|unknown)\) cross_family=(yes|no) reason=(none|"(?:[^"\\]|\\.)+")$/;
const ADVISORY_FLAGS = new Set([...FAILED, 'NEUTRAL']);
const booleans = ['notify', 'allow-repo', 'json', 'help'];
export const generatorOptions = Object.fromEntries([
  ...strings.map(key => [key, { type: 'string' }]),
  ...booleans.map(key => [key, { type: 'boolean' }]),
]);
export const pathFrom = value => resolve(value.startsWith('~/') ? join(homedir(), value.slice(2)) : value);
const list = value => [...new Set((value ?? '').split(',').map(part => part.trim()).filter(Boolean))];

export function integer(value, min, max, flag) {
  const number = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw Error(`--${flag} must be an integer from ${min} to ${max}`);
  }
  return number;
}

export function unlinkOptional(path) {
  try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function lstatOptional(path) {
  try { return lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function ancestors(path) {
  const paths = [path];
  while (dirname(path) !== path) {
    path = dirname(path);
    paths.push(path);
  }
  return paths;
}

export function outputPath(value, allowRepo = false) {
  if (!value?.trim()) throw Error('--out-dir is required');
  const requested = pathFrom(value);
  const lexical = ancestors(requested);
  const existing = lexical.find(path => lstatOptional(path));
  const anchor = realpathSync(existing);
  if (!statSync(anchor).isDirectory()) throw Error('--out-dir must be a directory');
  const canonical = resolve(anchor, relative(existing, requested));
  if (allowRepo) return canonical;

  const blocked = () => Error('Refusing --out-dir inside a Git repository. Use a private directory outside Git.');
  for (const path of new Set([...lexical, ...ancestors(canonical)])) {
    if (lstatOptional(join(path, '.git'))) throw blocked();
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.LC_ALL = 'C';
  try {
    execFileSync('git', ['-C', anchor, 'rev-parse', '--absolute-git-dir'], { env, timeout: 5_000, stdio: 'pipe' });
  } catch (error) {
    if (error.status === 128 && /not a git repository/i.test(error.stderr?.toString() ?? '')) return canonical;
    throw Error('Could not verify that --out-dir is outside Git');
  }
  throw blocked();
}

export function privateDirectory(path, allowRepo = false) {
  const canonical = outputPath(path, allowRepo);
  mkdirSync(canonical, { recursive: true, mode: 0o700 });
  if (outputPath(canonical, allowRepo) !== canonical) throw Error('--out-dir changed during setup');
  chmodSync(canonical, 0o700);
  return canonical;
}

export function atomicWrite(path, text) {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    unlinkOptional(temporary);
  }
}

function timeWindow(values) {
  const days = integer(values.days ?? '7', 1, 36500, 'days');
  const now = values.now === undefined ? Date.now() : time(values.now);
  if (!Number.isFinite(now) || (values.now !== undefined && (
    !dateOnly(values.now.slice(0, 10)) ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.test(values.now)
  ))) throw Error('--now must be an ISO date or a timestamp with a time zone');
  const start = now - days * DAY;
  return { start, now, inWindow: at => Number.isFinite(at) && start <= at && at <= now };
}

function readJson(path, label, optional = false) {
  try {
    return JSON.parse(readFileSync(pathFrom(path), 'utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw Error(`Could not read ${label} JSON`);
  }
}

function invoke(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function github(args) {
  return invoke('gh', args);
}

function pullRows(values, repos, gaps, window) {
  if (values['prs-fixture']) {
    const rows = readJson(values['prs-fixture'], 'PR fixture');
    if (!Array.isArray(rows)) throw Error('PR fixture must be an array of PRs');
    return rows;
  }
  const since = new Date(window.start).toISOString().slice(0, 10);
  return repos.flatMap(repo => {
    let rows;
    try {
      rows = JSON.parse(github(['pr', 'list', '--repo', repo, '--state', 'merged', '--search', `merged:>=${since}`, '--limit', String(PR_LIMIT), '--json', PR_FIELDS]));
    } catch {
      throw Error(`Could not list merged PRs for ${repo}`);
    }
    if (!Array.isArray(rows)) throw Error(`Invalid merged PR response for ${repo}`);
    if (rows.length === PR_LIMIT) gaps.prListsAtLimit++;
    return rows.map(pr => ({ ...pr, repo }));
  });
}

function mergedPulls(rows, window) {
  const seen = new Set();
  return rows.flatMap(pr => {
    const merged = time(pr?.mergedAt);
    if (!window.inWindow(merged)) return [];
    const created = time(pr.createdAt);
    const repo = (pr.repo ?? pr.url?.match(/^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/)?.[1] ?? '').toLowerCase();
    if (!REPO.test(repo) || !Number.isSafeInteger(pr.number) || pr.number < 1 || !Number.isFinite(created) || created > merged) {
      throw Error('Invalid in-window merged PR identity or timestamps');
    }
    const key = `${repo}#${pr.number}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const reviews = pr.reviews ?? [];
    const failedChecks = (pr.statusCheckRollup ?? []).filter(check => FAILED.has(check.conclusion ?? check.state));
    return [{ ...pr, repo, reviews, failedChecks, minutes: (merged - created) / 60_000 }];
  });
}

function ledgerEvents(paths, window) {
  const flakes = new Map();
  const reEnqueues = new Set();
  const known = new Map();
  function remember(repo, testId) {
    if (!known.has(repo)) known.set(repo, new Set());
    known.get(repo).add(testId);
  }
  function visit(record) {
    if (!record || !REPO.test(record.repo ?? '') || !Number.isSafeInteger(record.pr) || record.pr < 1 ||
      typeof record.headSha !== 'string' || !record.headSha.trim() || !Number.isFinite(time(record.at))) {
      throw Error('Invalid version 1 flake ledger event');
    }
    return { repo: record.repo.toLowerCase(), pr: record.pr, head: record.headSha.toLowerCase(), at: time(record.at) };
  }
  for (const path of paths) {
    const ledger = readJson(path, 'flake ledger', true);
    if (ledger === null) continue;
    if (ledger.version !== 1 || !Array.isArray(ledger.flakes) || !Array.isArray(ledger.reEnqueues)) {
      throw Error('Invalid version 1 flake ledger');
    }
    for (const record of ledger.flakes) {
      const { repo, pr, head, at } = visit(record);
      const testId = cleanId(record.testId);
      if (!testId) throw Error('Invalid test ID in flake ledger');
      remember(repo, testId);
      if (window.inWindow(at)) flakes.set(JSON.stringify([repo, pr, head, testId]), { repo, pr, testId });
    }
    for (const record of ledger.reEnqueues) {
      const { repo, pr, head, at } = visit(record);
      if (window.inWindow(at)) reEnqueues.add(JSON.stringify([repo, pr, head]));
    }
    for (const entry of ledger.knownFlakes ?? []) {
      if (typeof entry === 'string' && cleanId(entry)) remember('*', cleanId(entry));
      if (REPO.test(entry?.repo ?? '') && cleanId(entry.testId)) remember(entry.repo.toLowerCase(), cleanId(entry.testId));
    }
  }
  return { flakes: [...flakes.values()], reEnqueues: reEnqueues.size, known };
}

function evidenceInLogs(log, known) {
  const ids = new Set();
  for (const line of log.split('\n')) {
    const explicit = line.match(/\bflaky\s+(?:test|check)\s*[:=]\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([\w./:@#-]+))/i);
    const id = cleanId(explicit && explicit.slice(1).find(Boolean));
    if (id) ids.add(id);
    if (/\b(?:FAIL(?:ED|URE)?|flaky|retry(?:ing| attempt)?|timed out)\b/i.test(line)) {
      for (const pattern of known) {
        if (pattern.expression.test(line)) ids.add(pattern.testId);
      }
    }
  }
  return ids;
}

function actionJob(check, repo) {
  const action = check.detailsUrl?.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/jobs?\/(\d+)(?:[?#].*)?$/i);
  if (action?.[1].toLowerCase() === repo) return { run: action[2], attempt: action[3], job: action[4] };
}

function ciFlakes(prs, ledger, window, offline, gaps) {
  const fromLedger = new Set(ledger.flakes.map(({ repo, pr, testId }) => JSON.stringify([repo, pr, testId])));
  const logs = new Map();
  const found = new Map();
  for (const pr of prs) {
    const knownIds = new Set([...(ledger.known.get(pr.repo) ?? []), ...(ledger.known.get('*') ?? [])]);
    const patterns = [...knownIds].map(testId => ({
      testId,
      expression: new RegExp(`(?<![\\w./:-])${testId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w./:-])`),
    }));
    for (const check of pr.failedChecks) {
      const at = check.completedAt || check.startedAt;
      if (at && !window.inWindow(time(at))) continue;
      const name = cleanId(check.name ?? check.context);
      const job = actionJob(check, pr.repo);
      const jobKey = job ? JSON.stringify([pr.repo, job.run, job.attempt, job.job]) : `${pr.repo}#${pr.number}:${name}`;
      let log = offline && typeof check.log === 'string' ? check.log : '';
      if (!offline && job) {
        if (!logs.has(jobKey)) {
          try {
            logs.set(jobKey, github(['run', 'view', job.run, '--repo', pr.repo, '--job', job.job,
              ...(job.attempt ? ['--attempt', job.attempt] : []), '--log-failed']));
          } catch {
            gaps.ciLogsUnavailable++;
            logs.set(jobKey, '');
          }
        }
        log = logs.get(jobKey);
      }
      const ids = evidenceInLogs(log, patterns);
      const markedName = cleanId(name.replace(/^(?:\[(?:flaky|flake)\]|flaky:)\s*|\s*\((?:flaky|flake)\)$/gi, ''));
      if (!ids.size && (knownIds.has(name) || (markedName && markedName !== name))) {
        ids.add(knownIds.has(name) ? name : markedName);
      }
      for (const testId of ids) {
        if (fromLedger.has(JSON.stringify([pr.repo, pr.number, testId]))) continue;
        const key = JSON.stringify([jobKey, testId]);
        if (!found.has(key)) found.set(key, []);
        found.get(key).push({ repo: pr.repo, pr: pr.number, testId });
      }
    }
  }
  return [...ledger.flakes.map(entry => [entry]), ...found.values()];
}

function topFlakes(occurrences) {
  const flakes = new Map();
  for (const entries of occurrences) {
    const { testId } = entries[0];
    if (!flakes.has(testId)) flakes.set(testId, { testId, count: 0, repos: new Set(), prs: new Set() });
    const flake = flakes.get(testId);
    flake.count++;
    for (const { repo, pr } of entries) {
      flake.repos.add(repo);
      flake.prs.add(`${repo}#${pr}`);
    }
  }
  return ranked([...flakes.values()].map(flake => ({
    ...flake, repos: [...flake.repos].sort(order), prs: [...flake.prs].sort(order),
  })), 'testId');
}

function* handoffLines(dir, window) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* handoffLines(path, window);
    if (!entry.isFile() || !/handoff.*\.(?:md|markdown)$/i.test(entry.name)) continue;
    const date = entry.name.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (dateOnly(date ?? '')) {
      const day = new Date(`${date}T00:00:00`);
      const tomorrow = new Date(day);
      tomorrow.setDate(day.getDate() + 1);
      if (day.getTime() > window.now || tomorrow.getTime() <= window.start) continue;
    } else if (!window.inWindow(statSync(path).mtimeMs)) continue;
    yield* readFileSync(path, 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm, '').split('\n');
  }
}

function inlineComments(prs, window, gaps) {
  const byRepo = new Map();
  for (const { repo, number } of prs) {
    if (!byRepo.has(repo)) byRepo.set(repo, new Set());
    byRepo.get(repo).add(number);
  }
  return [...byRepo].flatMap(([repo, numbers]) => {
    try {
      const since = encodeURIComponent(iso(window.start - 1_000));
      const pages = JSON.parse(github(['api', '--paginate', '--slurp', `repos/${repo}/pulls/comments?since=${since}&per_page=100`]));
      return pages.flat().filter(comment => numbers.has(Number(comment.pull_request_url?.match(/\/(\d+)$/)?.[1]))
        && window.inWindow(time(comment.created_at))).map(comment => comment.body);
    } catch {
      gaps.inlineReviewsUnavailable++;
      return [];
    }
  });
}

function reviewChurn(prs, handoffsDir, window, offline, gaps) {
  const counts = Object.entries(CHURN).map(([cause, [label]]) => ({ cause, label, count: 0 }));
  const patterns = Object.values(CHURN).map(([, pattern]) => pattern);
  function count(text) {
    if (typeof text !== 'string') return;
    for (const [index, pattern] of patterns.entries()) {
      if (pattern.test(text)) counts[index].count++;
    }
  }
  let reviewFixRounds = 0;
  for (const pr of prs) {
    for (const review of pr.reviews) {
      if (review.submittedAt && !window.inWindow(time(review.submittedAt))) continue;
      if (review.state === 'CHANGES_REQUESTED') reviewFixRounds++;
      count(review.body);
    }
    for (const comment of pr.reviewComments ?? []) {
      if (!comment.createdAt || window.inWindow(time(comment.createdAt))) count(comment.body);
    }
  }
  if (!offline) for (const body of inlineComments(prs, window, gaps)) count(body);

  let handoffFixRoundMentions = 0;
  let handoffEjectionMentions = 0;
  if (handoffsDir) {
    for (const line of handoffLines(pathFrom(handoffsDir), window)) {
      count(line);
      if (/\b(?:fix|review)[ -]rounds?\b|\bchanges requested\b/i.test(line)) handoffFixRoundMentions++;
      if (/\b(?:eject(?:ed|ion|ions)|re[- ]?enqueu(?:e|ed|es|ing))\b/i.test(line)) handoffEjectionMentions++;
    }
  }
  return {
    topChurnCauses: ranked(counts.filter(entry => entry.count > 0), 'cause'),
    reviewFixRounds, handoffFixRoundMentions, handoffEjectionMentions,
  };
}

function card({ id, category, title, current, fix }) {
  return {
    id, category, title, summary: fix, priority: true,
    comparison: [{ label: 'Current friction', text: current }, { label: 'Proposed fix', text: fix }],
    options: ['approve', 'hold', 'deny'],
  };
}

function proposals(flakes, churn) {
  const flakeCards = flakes.map(({ testId, count }) => ({
    id: `flake-${createHash('sha256').update(testId).digest('hex').slice(0, 16)}`,
    category: 'CI reliability', title: `Stabilize ${testId}`,
    current: `${testId} appeared in ${count} flake sightings.`,
    fix: 'Reproduce the named test or check on the same revision, fix the nondeterministic condition, and verify it in repeated CI runs.',
  }));
  const churnCards = churn.map(({ cause, label, count }) => ({
    id: cause.replaceAll('_', '-'), category: 'Review churn', title: label,
    current: `${count} review or handoff mentions covered this issue.`, fix: CHURN[cause][2],
  }));
  const evidence = [
    ...flakeCards.slice(0, 1), ...churnCards.slice(0, 2), ...flakeCards.slice(1), ...churnCards.slice(2),
  ];
  const fallback = [
    ['capture-first-run', 'Capture first-run CI results', 'Record each PR’s first CI conclusion before reruns or later commits replace it.'],
    ['capture-review-rounds', 'Tag review fix rounds', 'Add one cause tag to each requested-changes review round in the next weekly handoff.'],
    ['capture-ejections', 'Link merge-queue ejections to failed checks', 'Record the failing check and run link for each ejection in the next weekly handoff.'],
  ].map(([id, title, fix]) => ({
    id, title, fix, category: 'Measurement', current: 'This window had too few ranked findings to support another targeted fix.',
  }));
  return [...evidence, ...fallback].slice(0, 3).map(card);
}

// K9: a valid receipt names both families and gives a reason when they match or are unknown.
export function receiptStatus(pr) {
  const lines = pr.reviews.filter(review => review.state === 'APPROVED').flatMap(review => (review.body ?? '').split(/\r?\n/).map(line => line.trim()))
    .filter(line => line.startsWith('Review-Receipt:'));
  if (!lines.length) return 'missing';
  return lines.some(line => {
    const match = line.match(RECEIPT);
    if (!match) return false;
    const [, builder, reviewer, cross, reason] = match;
    const differs = builder !== 'unknown' && reviewer !== 'unknown' && builder !== reviewer;
    return (cross === 'yes') === differs && (differs || reason !== 'none');
  }) ? 'valid' : 'malformed';
}

function reviewReceipts(prs) {
  const counts = { valid: 0, missing: 0, malformed: 0 };
  const lacking = [];
  for (const pr of prs) {
    const status = receiptStatus(pr);
    counts[status]++;
    if (status !== 'valid') lacking.push(`${pr.repo}#${pr.number}`);
  }
  return { mergedPrs: prs.length, ...counts, lacking: lacking.sort(order).slice(0, 10) };
}

// K6: the advisory test-strength job; flagged means it finished with anything but success or skipped.
function testStrength(prs) {
  let ran = 0;
  let flagged = 0;
  for (const pr of prs) {
    const checks = (pr.statusCheckRollup ?? []).filter(check => /test-strength/i.test(check.name ?? check.context ?? ''));
    if (!checks.length) continue;
    ran++;
    if (checks.some(check => ADVISORY_FLAGS.has(check.conclusion ?? check.state))) flagged++;
  }
  return { mergedPrs: prs.length, ran, flagged, active: ran > 0 };
}

function runScript(name, args, timeout) {
  try {
    return JSON.parse(execFileSync(process.execPath, [join(scripts, name), ...args, '--json'], {
      encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (error) {
    if (error.status === 2 && error.stdout) return JSON.parse(error.stdout);
    return { error: (error.stderr?.toString().trim().split('\n').at(-1)) || `${name} failed` };
  }
}

// K7: optional; an offline (fixture) run measures spend only from directories passed explicitly.
function spend(values, window, mergedPrs, offline) {
  if (offline && !values['claude-dir'] && !values['codex-dir']) return { skipped: 'offline run without --claude-dir or --codex-dir' };
  // An empty directory argument tells the ledger to skip that source.
  const dir = (flag, fallback) => (values[flag] ? pathFrom(values[flag]) : offline ? '' : fallback);
  return runScript('spend-ledger.ts', [
    '--days', String(integer(values.days ?? '7', 1, 3650, 'days')), '--now', iso(window.now),
    '--claude-dir', dir('claude-dir', join(homedir(), '.claude', 'projects')),
    '--codex-dir', dir('codex-dir', join(homedir(), '.codex', 'sessions')), '--merged-prs', String(mergedPrs),
    ...(values.rates ? ['--rates', pathFrom(values.rates)] : []),
  ], 300_000);
}

// K10: optional; runs only for the repositories named in --doctor-repos.
function settingsHealth(values) {
  const repos = list(values['doctor-repos']);
  if (repos.some(repo => !REPO.test(repo))) throw Error('--doctor-repos must contain owner/repo names');
  const fixture = values['doctor-fixture'] ? ['--fixture', pathFrom(values['doctor-fixture'])] : [];
  return repos.map(repo => ({ repo, ...runScript('factory-doctor.ts', ['--repo', repo, ...fixture], 120_000) }));
}

function scorecard(values, window) {
  const repos = list(values.repos).map(repo => repo.toLowerCase());
  if (repos.some(repo => !REPO.test(repo))) throw Error('--repos must contain owner/repo names');
  const offline = Boolean(values['prs-fixture']);
  const gaps = { prListsAtLimit: 0, ciLogsUnavailable: 0, inlineReviewsUnavailable: 0 };
  const prs = mergedPulls(pullRows(values, [...new Set(repos)], gaps, window), window);
  const durations = prs.map(pr => pr.minutes).sort((a, b) => a - b);
  const count = durations.length;
  const median = count ? (durations[Math.floor((count - 1) / 2)] + durations[Math.floor(count / 2)]) / 2 : null;
  const clean = prs.filter(pr => !pr.failedChecks.length && !pr.reviews.some(review => review.state === 'CHANGES_REQUESTED')).length;
  const ledger = ledgerEvents(list(values.ledgers), window);
  const flakes = topFlakes(ciFlakes(prs, ledger, window, offline, gaps));
  const review = reviewChurn(prs, values['handoffs-dir'], window, offline, gaps);

  return {
    window: { start: iso(window.start), end: iso(window.now) },
    mergedPrs: count, medianPrMinutes: median, firstPassCiGreenPct: count ? clean * 100 / count : null,
    mergeQueueReEnqueues: ledger.reEnqueues,
    topFlakes: flakes, ...review, gaps, proposedFixes: proposals(flakes, review.topChurnCauses),
    spend: spend(values, window, count, offline),
    reviewReceipts: reviewReceipts(prs),
    testStrength: testStrength(prs),
    settingsHealth: settingsHealth(values),
  };
}

const markdownText = value => value.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])
  .replace(/[\\*_\x60\[\]]/g, '\\$&');

function markdown(data, date) {
  const number = value => value === null ? 'n/a' : new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);
  const listOrNone = rows => rows.length ? rows.map(row => `- ${row}`) : ['- None recorded.'];
  const gaps = [
    data.gaps.prListsAtLimit && `${data.gaps.prListsAtLimit} PR lists reached the ${PR_LIMIT}-row limit`,
    data.gaps.ciLogsUnavailable && `${data.gaps.ciLogsUnavailable} failed job logs unavailable`,
    data.gaps.inlineReviewsUnavailable && `${data.gaps.inlineReviewsUnavailable} repositories missing inline review comments`,
  ].filter(Boolean);
  return [
    `# Weekly AI Factory Scorecard · ${date}`, '',
    `Window ${data.window.start} to ${data.window.end}.`, '',
    `- **Merged PRs** ${data.mergedPrs}`,
    `- **Median PR time to live** ${number(data.medianPrMinutes)}${data.medianPrMinutes === null ? '' : ' minutes'}`,
    `- **First-pass CI green** ${number(data.firstPassCiGreenPct)}${data.firstPassCiGreenPct === null ? '' : '%'} (final checks and review history)`,
    `- **Merge-queue re-enqueues** ${data.mergeQueueReEnqueues} recorded, with ${data.handoffEjectionMentions} ejection or re-enqueue mentions in handoffs`,
    `- **Review fix rounds** ${data.reviewFixRounds} requested-changes reviews and ${data.handoffFixRoundMentions} handoff mentions`,
    ...(gaps.length ? [`- **Coverage gaps** ${gaps.join(', ')}`] : []), '',
    '## Top flakes', '',
    ...listOrNone(data.topFlakes.map(({ testId, count }) => `${markdownText(testId)} · ${count}`)), '',
    '## Top review-churn causes', '',
    ...listOrNone(data.topChurnCauses.map(({ label, count }) => `${label} · ${count}`)), '',
    '## All-model spend', '', ...spendLines(data.spend, number), '',
    '## Review receipts', '', ...receiptLines(data.reviewReceipts), '',
    '## Test-strength (advisory)', '', ...strengthLines(data.testStrength), '',
    '## Repository settings', '', ...settingsLines(data.settingsHealth), '',
    '## Monday decisions', '',
    ...data.proposedFixes.map(({ title, summary }, i) => `${i + 1}. **${markdownText(title)}.** ${summary}`), '',
  ].join('\n');
}

const dollars = value => `$${new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;

function spendLines(spend, number) {
  if (spend.skipped) return [`- Not measured: ${spend.skipped}.`];
  if (spend.error) return [`- Not measured: ${markdownText(spend.error)}.`];
  const sources = Object.entries(spend.bySource).map(([source, s]) => `${source} ${dollars(s.usd)}`).join(', ');
  const perPr = spend.perMergedPr?.usdPerPr;
  return [
    `- **Weekly spend** ${dollars(spend.totalUsd)} priced${sources ? ` (${sources})` : ''}`,
    `- **Per merged PR** ${perPr === null || perPr === undefined ? 'n/a' : dollars(perPr)} across ${spend.perMergedPr?.mergedPrs ?? 0} merged PRs`,
    spend.unpricedModels.length
      ? `- **Unpriced** ${spend.unpricedModels.map(m => `${markdownText(m.model)} (${m.source}) ${number(Object.values(m.tokens).reduce((a, b) => a + b, 0))} tokens`).join(', ')}; the totals above exclude them`
      : '- **Unpriced** none',
  ];
}

function receiptLines(r) {
  return [
    `- **Valid** ${r.valid} of ${r.mergedPrs} merged PRs · **Missing** ${r.missing} · **Malformed** ${r.malformed}`,
    ...(r.lacking.length ? [`- **Without a valid receipt** ${r.lacking.map(markdownText).join(', ')}`] : []),
  ];
}

function strengthLines(t) {
  return t.active
    ? [`- **Ran** on ${t.ran} of ${t.mergedPrs} merged PRs · **Flagged** ${t.flagged}`]
    : [`- 0 / not yet active (no test-strength check on ${t.mergedPrs} merged PRs)`];
}

function settingsLines(reports) {
  if (!reports.length) return ['- Not checked: pass --doctor-repos to run factory-doctor.'];
  return reports.flatMap(report => {
    if (report.error) return [`- **${markdownText(report.repo)}** not checked: ${markdownText(report.error)}`];
    const passed = report.checks.filter(c => c.status === 'PASS').length;
    return [
      `- **${markdownText(report.repo)}** ${passed} of ${report.checks.length} pass`,
      ...report.checks.filter(c => c.status !== 'PASS').map(c => `  - ${c.status} ${markdownText(c.item)} -> \`${c.fix.replaceAll('`', "'")}\``),
    ];
  });
}

function coordinator(path) {
  if (!path) throw Error('--notify requires --coordinator-thread-file');
  let token;
  try {
    token = readFileSync(pathFrom(path), 'utf8').split(/\r?\n/, 1)[0].trim().split(/\s+/, 1)[0];
  } catch {
    throw Error('Could not read the coordinator thread file');
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(token)) throw Error('Invalid coordinator thread token on line 1');
  return token;
}

function main() {
  const { values } = parseArgs({ options: generatorOptions });
  if (values.help) {
    console.log('Usage: node generate-scorecard.mjs --out-dir <private-dir> [--repos <owner/repo,...>] [--handoffs-dir <path>] [--ledgers <path,...>] [--prs-fixture <json>] [--days 7] [--now <ISO>] [--coordinator-thread-file <path>] [--notify] [--allow-repo] [--json] [--claude-dir <path>] [--codex-dir <path>] [--rates <model-rates.json>] [--doctor-repos <owner/repo,...>] [--doctor-fixture <json>]');
    return;
  }
  const dir = outputPath(values['out-dir'], values['allow-repo']);
  const window = timeWindow(values);
  const thread = values.notify && coordinator(values['coordinator-thread-file']);
  const data = scorecard(values, window);
  const date = localDate(new Date(window.now));
  const summary = `scorecard-${date}.md`;
  const batch = {
    title: `Weekly AI Factory Scorecard · ${date}`,
    description: `Review three proposed fixes from the audit through ${data.window.end}. See ${summary} for the weekly measures.`,
    items: data.proposedFixes,
  };
  privateDirectory(dir, values['allow-repo']);
  atomicWrite(join(dir, summary), markdown(data, date));
  atomicWrite(join(dir, 'data.json'), JSON.stringify(batch, null, 2) + '\n');
  if (thread) {
    try {
      invoke(process.env.FACTORY_SCORECARD_T3_CLI || 't3', [
        'thread', 'send', thread, `Monday’s Weekly AI Factory Scorecard is ready for /batch-review. See ${summary} and data.json in the private scorecard directory.`,
      ]);
    } catch {
      throw Error('Scorecard files were saved. T3 did not confirm the Monday notice.');
    }
  }
  if (values.json) console.log(JSON.stringify(data));
  else console.log(`Wrote ${join(dir, summary)} and ${join(dir, 'data.json')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) {
    console.error(`generate-scorecard: ${error.message}`);
    process.exitCode = 1;
  }
}
