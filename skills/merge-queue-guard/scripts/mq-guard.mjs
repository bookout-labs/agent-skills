#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HOUR = 3_600_000;
const WINDOW_HOURS = 24;
const RETENTION_HOURS = 7 * 24;
const ESCALATE = 'ESCALATE_FRONT_OF_QUEUE';

const testKey = ({ repo, testId }) => JSON.stringify([repo.toLowerCase(), testId]);
const headKey = ({ repo, pr, headSha }) => JSON.stringify([repo.toLowerCase(), Number(pr), headSha.toLowerCase()]);
const flakeKey = (hit) => JSON.stringify([testKey(hit), headKey(hit)]);
const at = (timestamp) => new Date(timestamp).getTime();

export function emptyLedger() {
  return { version: 1, flakes: [], reEnqueues: [], escalations: [] };
}

export function readLedger(path) {
  let contents;
  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyLedger();
    throw error;
  }
  const ledger = JSON.parse(contents);
  const isText = (value) => typeof value === 'string' && value.trim().length > 0;
  const isTime = (value) => isText(value) && Number.isFinite(at(value));
  const isTest = (value) => value && isText(value.repo) && isText(value.testId);
  const isHead = (value) => value && isText(value.repo) && Number.isSafeInteger(value.pr)
    && value.pr > 0 && isText(value.headSha) && isTime(value.at);

  if (ledger?.version !== 1
    || !Array.isArray(ledger.flakes) || !ledger.flakes.every((hit) => isHead(hit) && isTest(hit))
    || !Array.isArray(ledger.reEnqueues) || !ledger.reEnqueues.every((hit) => isHead(hit) && Array.isArray(hit.testIds))
    || !Array.isArray(ledger.escalations) || !ledger.escalations.every((entry) => isTest(entry)
      && isTime(entry.firstAt) && isTime(entry.lastAt) && ['open', 'resolved'].includes(entry.status))
    || (ledger.knownFlakes !== undefined && (!Array.isArray(ledger.knownFlakes)
      || !ledger.knownFlakes.every((entry) => isText(entry) || isTest(entry))))) {
    throw new Error('Invalid version 1 flake ledger');
  }
  return ledger;
}

export function pruneLedger(ledger, now) {
  const cutoff = at(now) - RETENTION_HOURS * HOUR;
  return {
    ...ledger,
    flakes: ledger.flakes.filter((hit) => at(hit.at) >= cutoff),
    escalations: ledger.escalations.filter((entry) => at(entry.lastAt) >= cutoff),
    // These entries enforce the per-head limit even after the sightings expire.
    reEnqueues: ledger.reEnqueues,
  };
}

function saveLedger(path, ledger, now) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(pruneLedger(ledger, now), null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    renamed = true;
  } finally {
    if (!renamed) unlinkSync(temporary);
  }
}

function withLedgerLock(path, work) {
  const lock = `${path}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Ledger is locked at ${lock}`);
    throw error;
  }
  try {
    return work(readLedger(path));
  } finally {
    rmdirSync(lock);
  }
}

export function recordSightings(ledger, sightings) {
  const flakes = [...ledger.flakes];
  const seen = new Set(flakes.map(flakeKey));
  for (const sighting of sightings) {
    const key = flakeKey(sighting);
    if (seen.has(key)) continue;
    seen.add(key);
    flakes.push(sighting);
  }
  return { ...ledger, flakes };
}

export function rollingEscalations(ledger, { repo, now = new Date(), hours = WINDOW_HOURS } = {}) {
  const end = at(now);
  const start = end - hours * HOUR;
  const resolved = new Map(ledger.escalations.filter((entry) => entry.status === 'resolved')
    .map((entry) => [testKey(entry), at(entry.lastAt)]));
  const groups = new Map();
  const seen = new Set();
  const ordered = [...ledger.flakes].sort((a, b) => at(a.at) - at(b.at));

  for (const hit of ordered) {
    const key = flakeKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    const timestamp = at(hit.at);
    if (timestamp < start || timestamp > end || (repo && hit.repo.toLowerCase() !== repo.toLowerCase())) continue;
    const group = testKey(hit);
    if (timestamp <= (resolved.get(group) ?? -Infinity)) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(hit);
  }

  return [...groups.values()].filter((hits) => hits.length >= 2).map((hits) => ({
    testId: hits[0].testId,
    repo: hits[0].repo.toLowerCase(),
    count24h: hits.length,
    firstAt: hits[0].at,
    lastAt: hits.at(-1).at,
    prs: [...new Set(hits.map((hit) => hit.pr))].sort((a, b) => a - b),
    status: 'open',
  })).sort((a, b) => b.count24h - a.count24h || testKey(a).localeCompare(testKey(b)));
}

function refreshEscalations(ledger, now) {
  const resolved = ledger.escalations.filter((entry) => entry.status === 'resolved');
  const open = new Map(ledger.escalations.filter((entry) => entry.status === 'open')
    .map((entry) => [testKey(entry), entry]));
  for (const entry of rollingEscalations(ledger, { now })) open.set(testKey(entry), entry);
  return { ...ledger, escalations: [...open.values(), ...resolved] };
}

export function resolveEscalation(ledger, identity) {
  const key = testKey(identity);
  const existing = ledger.escalations.find((entry) => testKey(entry) === key && entry.status === 'open');
  if (!existing) return ledger;
  const lastAt = ledger.flakes.filter((hit) => testKey(hit) === key)
    .reduce((latest, hit) => at(hit.at) > at(latest) ? hit.at : latest, existing.lastAt);
  const updated = {
    ...ledger,
    escalations: [
      ...ledger.escalations.filter((entry) => testKey(entry) !== key),
      { ...existing, lastAt, status: 'resolved' },
    ],
  };
  if (ledger.knownFlakes) {
    updated.knownFlakes = ledger.knownFlakes.filter((entry) => typeof entry === 'string' || testKey(entry) !== key);
  }
  return updated;
}

function normalizePath(value) {
  return posix.normalize(value.trim().replaceAll('\\', '/')).toLowerCase();
}

function testPath(test) {
  if (test.file) return normalizePath(test.file);
  const id = test.testId.split(/::|:(?=\d|\s)|\s+>\s+/u, 1)[0];
  return /\.[a-z\d]+$/iu.test(id) ? normalizePath(id) : undefined;
}

function overlapsTouched(path, touchedPaths) {
  if (!path) return false;
  const absolute = (file) => posix.isAbsolute(file) || /^[a-z]:\//u.test(file);
  return touchedPaths.some((touched) => {
    if (touched === path) return true;
    if (!touched.includes('/') || !path.includes('/')) return posix.basename(touched) === posix.basename(path);
    if (absolute(touched) === absolute(path)) return false;
    return absolute(touched) ? touched.endsWith(`/${path}`) : path.endsWith(`/${touched}`);
  });
}

function knownTests(ledger, repo, overrides) {
  const resolved = new Set(ledger.escalations
    .filter((entry) => entry.status === 'resolved' && entry.repo.toLowerCase() === repo)
    .map((entry) => entry.testId));
  const ids = (ledger.knownFlakes ?? []).flatMap((entry) => {
    if (typeof entry === 'string') return resolved.has(entry) ? [] : [entry];
    return entry.repo.toLowerCase() === repo ? [entry.testId] : [];
  });
  return new Set([...ids, ...overrides]);
}

export function classifyEjection({
  repo, pr, headSha, mergeable, mergeStateStatus, touchedFiles, failingTests,
  ledger, knownFlakes = [],
}) {
  if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') {
    return { action: 'needs_conflict_fix', classification: 'conflict_or_behind' };
  }
  const behind = mergeStateStatus === 'BEHIND';
  if (failingTests.length === 0) {
    return { action: 'needs_investigation', classification: behind ? 'conflict_or_behind' : 'unknown_failure' };
  }
  const touchedPaths = touchedFiles.map(normalizePath);
  const overlaps = failingTests.some((test) => {
    if (overlapsTouched(testPath(test), touchedPaths)) return true;
    if (test.file) return false;
    const key = testKey({ repo, testId: test.testId });
    return ledger.flakes.some((hit) => hit.fileHint && testKey(hit) === key
      && overlapsTouched(normalizePath(hit.fileHint), touchedPaths));
  });
  if (overlaps) {
    return { action: 'real_regression', classification: 'real_regression' };
  }
  const known = knownTests(ledger, repo.toLowerCase(), knownFlakes);
  if (!failingTests.every((test) => known.has(test.testId))) {
    return { action: 'suspect_flake_review', classification: behind ? 'conflict_or_behind' : 'suspect_flake' };
  }
  const current = headKey({ repo, pr, headSha });
  const tried = ledger.reEnqueues.some((entry) => headKey(entry) === current);
  return {
    action: tried ? 'already_retried_escalate' : 'auto_re_enqueue',
    classification: 'known_unrelated_flake',
  };
}

function reportEscalations(ledger, options) {
  const hours = options.hours ?? WINDOW_HOURS;
  return rollingEscalations(ledger, options).map(({ count24h, ...entry }) => ({
    action: ESCALATE,
    ...entry,
    count: count24h,
    windowHours: hours,
    ...(hours === WINDOW_HOURS ? { count24h } : {}),
  }));
}

function defaultExecutor(file, args) {
  execFileSync(file, args, { stdio: ['ignore', 'ignore', 'pipe'] });
}

export function evaluate(input, { executor = defaultExecutor, now = new Date() } = {}) {
  const { ledgerPath, repo, pr, headSha, apply, syncBehind, recordFlake, failingTests } = input;
  const identity = { repo, pr, headSha, at: new Date(now).toISOString() };

  function plan(ledger) {
    const classification = classifyEjection({ ...input, ledger });
    const commands = [];
    if (syncBehind && input.mergeable === 'MERGEABLE' && input.mergeStateStatus === 'BEHIND') {
      commands.push(['gh', 'pr', 'update-branch', String(pr), '--repo', repo]);
    } else if (classification.action === 'auto_re_enqueue') {
      commands.push(['gh', 'pr', 'merge', String(pr), '--repo', repo,
        '--auto', '--squash', '--match-head-commit', headSha]);
    }

    const confirmed = classification.classification === 'known_unrelated_flake';
    const sightings = confirmed || (recordFlake && classification.action === 'suspect_flake_review')
      ? failingTests.map(({ testId, file, checkName }) => ({
        testId, ...identity, ...(file && { fileHint: file }), ...(checkName && { checkName }),
      })) : [];
    const observed = recordSightings(ledger, sightings);
    if (recordFlake || apply) {
      const retry = apply && commands[0]?.[2] === 'merge';
      const updated = retry ? {
        ...observed,
        reEnqueues: [...observed.reEnqueues, { ...identity, testIds: [...new Set(failingTests.map((test) => test.testId))] }],
      } : observed;
      if (retry || sightings.length) saveLedger(ledgerPath, refreshEscalations(updated, now), now);
    }

    return { ...classification, commands, dryRun: !apply, escalations: reportEscalations(observed, { repo, now }) };
  }

  const result = (apply || recordFlake)
    ? withLedgerLock(ledgerPath, plan) : plan(readLedger(ledgerPath));
  if (apply) {
    for (const [file, ...args] of result.commands) {
      try {
        executor(file, args);
      } catch (error) {
        const detail = String(error.stderr ?? '').trim() || error.message;
        throw new Error(`${file} ${args.join(' ')} failed: ${detail}`, { cause: error });
      }
    }
  }
  return result;
}

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const common = { ledger: string, json: boolean, repo: string, help: boolean };
const subcommands = {
  'record-flake': { pr: string, sha: string, test: string, file: string, check: string, known: boolean },
  'resolve-flake': { test: string },
  escalations: { hours: string },
  evaluate: {
    pr: string, sha: string, touched: string, failing: string, mergeable: string, 'merge-state': string,
    apply: boolean, 'sync-behind': boolean, 'record-flake': boolean,
    'known-flake': { type: 'string', multiple: true },
  },
};

function required(value, name) {
  if (!value?.trim()) throw new Error(`--${name} is required`);
  return value.trim();
}

function parseRepo(value) {
  const repo = required(value, 'repo');
  if (!/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/iu.test(repo)) throw new Error('--repo must be owner/repo');
  return repo.toLowerCase();
}

function parseHead(values, repo, now) {
  const rawPr = required(values.pr, 'pr');
  const pr = Number(rawPr);
  if (!/^[1-9]\d*$/u.test(rawPr) || !Number.isSafeInteger(pr)) throw new Error('--pr must be a positive integer');
  const headSha = required(values.sha, 'sha').toLowerCase();
  if (!/^[a-f\d]{1,64}$/u.test(headSha)) throw new Error('--sha must be hexadecimal');
  return { repo, pr, headSha, at: new Date(now).toISOString() };
}

function csv(input) {
  return input.split(',').map((value) => value.trim()).filter(Boolean);
}

function parseFailures(input) {
  const tests = /^\s*[\[{]/u.test(input) ? JSON.parse(input) : csv(input);
  if (!Array.isArray(tests)) throw new Error('--failing JSON must be an array');
  return tests.map((item) => {
    if (typeof item === 'string' && item.trim()) return { testId: item.trim() };
    if (!item || typeof item.testId !== 'string' || !item.testId.trim()
      || ['file', 'checkName'].some((field) => item[field] !== undefined && typeof item[field] !== 'string')) {
      throw new Error('--failing must list test IDs or objects with testId and optional file and checkName');
    }
    return { testId: item.testId.trim(), file: item.file?.trim(), checkName: item.checkName?.trim() };
  });
}

function parseState(value, name, valid) {
  if (value === undefined || valid.includes(value)) return value;
  throw new Error(`--${name} must be one of ${valid.join(', ')}`);
}

const usage = `Usage: node mq-guard.mjs <command> --ledger <path> [--json]
  record-flake --repo <owner/repo> --pr <n> --sha <sha> --test <id> [--file <path>] [--check <name>] [--known]
  resolve-flake --repo <owner/repo> --test <id>
  escalations [--repo <owner/repo>] [--hours 24]
  evaluate --repo <owner/repo> --pr <n> --sha <sha> --touched <csv> --failing <csv-or-json>
           [--mergeable MERGEABLE|CONFLICTING|UNKNOWN] [--merge-state CLEAN|BEHIND|DIRTY|BLOCKED|DRAFT|HAS_HOOKS|UNKNOWN|UNSTABLE]
           [--known-flake <id>]... [--record-flake] [--sync-behind] [--apply]`;

export function runCli(argv, { now = new Date(), executor, write = console.log } = {}) {
  const [command, ...args] = argv;
  if (!command || command === '--help') {
    write(usage);
    return;
  }
  if (!Object.hasOwn(subcommands, command)) throw new Error(`Unknown command ${command}`);
  const { values } = parseArgs({ args, options: { ...common, ...subcommands[command] } });
  if (values.help) {
    write(usage);
    return;
  }
  const ledgerPath = resolve(required(values.ledger, 'ledger'));
  const repo = command === 'escalations' && values.repo === undefined ? undefined : parseRepo(values.repo);
  let result;

  if (command === 'evaluate') {
    if (values.touched === undefined || values.failing === undefined) throw new Error('--touched and --failing are required');
    result = evaluate({
      ...parseHead(values, repo, now),
      ledgerPath,
      touchedFiles: csv(values.touched),
      failingTests: parseFailures(values.failing),
      mergeable: parseState(values.mergeable, 'mergeable', ['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
      mergeStateStatus: parseState(values['merge-state'], 'merge-state',
        ['CLEAN', 'BEHIND', 'DIRTY', 'BLOCKED', 'DRAFT', 'HAS_HOOKS', 'UNKNOWN', 'UNSTABLE']),
      knownFlakes: (values['known-flake'] ?? []).map((id) => required(id, 'known-flake')),
      recordFlake: values['record-flake'],
      syncBehind: values['sync-behind'],
      apply: values.apply,
    }, { executor, now });
  } else if (command === 'escalations') {
    const hours = Number(values.hours ?? WINDOW_HOURS);
    if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours must be positive');
    result = { escalations: reportEscalations(readLedger(ledgerPath), { repo, hours, now }) };
  } else {
    const identity = { repo, testId: required(values.test, 'test') };
    result = withLedgerLock(ledgerPath, (ledger) => {
      if (command === 'resolve-flake') {
        const updated = resolveEscalation(refreshEscalations(ledger, now), identity);
        saveLedger(ledgerPath, refreshEscalations(updated, now), now);
        const escalation = updated.escalations.find((entry) => testKey(entry) === testKey(identity));
        return { action: escalation ? 'resolved' : 'no_escalation', ...identity };
      }
      const sighting = {
        ...identity, ...parseHead(values, repo, now),
        ...(values.file && { fileHint: values.file }),
        ...(values.check && { checkName: values.check }),
      };
      const updated = recordSightings(ledger, [sighting]);
      if (values.known) {
        updated.knownFlakes = [
          ...(ledger.knownFlakes ?? []).filter((entry) => typeof entry === 'string' || testKey(entry) !== testKey(identity)),
          identity,
        ];
      }
      const refreshed = refreshEscalations(updated, now);
      saveLedger(ledgerPath, refreshed, now);
      return { action: 'recorded', ...identity, escalations: reportEscalations(refreshed, { repo, now }) };
    });
  }

  if (values.json) {
    write(JSON.stringify(result));
  } else {
    if (result.action) {
      const details = [result.action, result.classification, result.testId, result.dryRun ? 'dry-run' : undefined];
      write(details.filter(Boolean).join(' '));
    }
    for (const argv of result.commands ?? []) write(argv.join(' '));
    for (const { action, repo, testId, count, windowHours } of result.escalations ?? []) {
      write(`${action} ${repo} ${testId} (${count} hits in ${windowHours}h)`);
    }
  }
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
