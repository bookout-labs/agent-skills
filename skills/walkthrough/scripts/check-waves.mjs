#!/usr/bin/env node
// Validate a walkthrough wave plan: unique ids, App/Engine tracks, acyclic dependsOn,
// disjoint files across every pair of waves that can run in parallel, and board-valid ETAs.
import { readFileSync, realpathSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

// Same shape as progress-board's isIsoTime (templates/board-model.mjs).
const ISO_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/;
const TRACKS = new Set(['app', 'engine']);
const MAX_OWNER_QUESTIONS = 3;

export function isIsoTime(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_TIME.exec(value);
  if (!m || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute, second = 0] = m.slice(1, 7).map(n => (n == null ? 0 : Number(n)));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

export function normalizeFile(file) {
  if (typeof file !== 'string' || !file.trim()) return { error: 'empty file path' };
  if (file.startsWith('/') || file.startsWith('\\') || /^[A-Za-z]:/.test(file)) return { error: `absolute path: ${file}` };
  const raw = file.replace(/\\/g, '/');
  if (raw.split('/').includes('..')) return { error: `path climbs out with "..": ${file}` };
  const norm = posix.normalize(raw).replace(/\/+$/, '');
  if (!norm || norm === '.') return { error: `path names the whole repository: ${file}` };
  return { path: norm };
}

// A path owns itself and everything under it (case-insensitive for macOS APFS), so `README.md` / `readme.md` and `src/app` / `src/app/x.ts` collide.
const collide = (a, b) => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
};

export function checkPlan(plan) {
  const errors = [];
  const warnings = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return { ok: false, errors: ['plan must be a JSON object'], warnings };
  if (typeof plan.recording !== 'string' || !plan.recording.trim()) errors.push('recording must be a non-empty string');
  if (plan.owner_questions !== undefined) {
    if (!Array.isArray(plan.owner_questions)) errors.push('owner_questions must be an array');
    else if (plan.owner_questions.length > MAX_OWNER_QUESTIONS) {
      warnings.push(`owner_questions has ${plan.owner_questions.length} items. Keep batch review focused on 1–3 genuine product ambiguities.`);
    }
  }
  if (!Array.isArray(plan.waves) || plan.waves.length === 0) {
    errors.push('waves must be a non-empty array');
    return { ok: false, errors, warnings };
  }

  const waves = new Map();
  plan.waves.forEach((w, i) => {
    const where = `waves[${i}]`;
    if (!w || typeof w !== 'object') return errors.push(`${where} must be an object`);
    const id = typeof w.id === 'string' && w.id.trim() ? w.id : null;
    if (!id) return errors.push(`${where}.id must be a non-empty string`);
    if (waves.has(id)) return errors.push(`duplicate wave id: ${id}`);
    if (typeof w.name !== 'string' || !w.name.trim()) errors.push(`${id}: name must be a non-empty string`);
    if (!TRACKS.has(w.track)) errors.push(`${id}: track must be "app" or "engine", got ${JSON.stringify(w.track)}`);
    const files = new Set();
    if (!Array.isArray(w.files) || w.files.length === 0) errors.push(`${id}: files must be a non-empty array`);
    else for (const f of w.files) {
      const n = normalizeFile(f);
      if (n.error) errors.push(`${id}: ${n.error}`);
      else files.add(n.path);
    }
    if (w.dependsOn !== undefined && !Array.isArray(w.dependsOn)) errors.push(`${id}: dependsOn must be an array`);
    if (w.eta !== undefined && !isIsoTime(w.eta)) errors.push(`${id}: eta must be ISO-8601 with a real date and an explicit timezone, got ${JSON.stringify(w.eta)}`);
    if (w.ambiguous !== undefined && typeof w.ambiguous !== 'boolean') errors.push(`${id}: ambiguous must be a boolean`);
    waves.set(id, { id, files: [...files], deps: Array.isArray(w.dependsOn) ? w.dependsOn : [] });
  });

  for (const w of waves.values()) {
    for (const d of w.deps) {
      if (d === w.id) errors.push(`${w.id}: depends on itself`);
      else if (!waves.has(d)) errors.push(`${w.id}: dependsOn names unknown wave ${JSON.stringify(d)}`);
    }
  }
  if (errors.length) return { ok: false, errors, warnings };

  // Kahn's algorithm: whatever never reaches in-degree zero sits on a cycle.
  const indegree = new Map([...waves.keys()].map(id => [id, waves.get(id).deps.length]));
  const children = new Map([...waves.keys()].map(id => [id, []]));
  for (const w of waves.values()) for (const d of w.deps) children.get(d).push(w.id);
  const stages = [];
  let ready = [...waves.keys()].filter(id => indegree.get(id) === 0);
  const order = [];
  while (ready.length) {
    stages.push(ready);
    order.push(...ready);
    const next = [];
    for (const id of ready) for (const c of children.get(id)) if (indegree.set(c, indegree.get(c) - 1).get(c) === 0) next.push(c);
    ready = next;
  }
  if (order.length !== waves.size) {
    const cyclic = [...waves.keys()].filter(id => !order.includes(id));
    return { ok: false, errors: [`dependency cycle among waves: ${cyclic.join(', ')}`], warnings };
  }

  const ancestors = new Map();
  for (const id of order) {
    const set = new Set();
    for (const d of waves.get(id).deps) { set.add(d); for (const a of ancestors.get(d)) set.add(a); }
    ancestors.set(id, set);
  }
  const ids = [...waves.keys()];
  let parallelPairs = 0;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const [a, b] = [ids[i], ids[j]];
      if (ancestors.get(a).has(b) || ancestors.get(b).has(a)) continue;
      parallelPairs++;
      const overlap = waves.get(a).files.flatMap(fa => waves.get(b).files.filter(fb => collide(fa, fb)).map(fb => (fa === fb ? fa : `${fa} <> ${fb}`)));
      if (overlap.length) errors.push(`parallel waves ${a} and ${b} share files: ${overlap.join(', ')}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, waves: waves.size, parallelPairs, stages };
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--plan');
  const json = args.includes('--json');
  if (at === -1 || !args[at + 1]) {
    console.error('usage: node check-waves.mjs --plan <plan.json> [--json]');
    process.exit(2);
  }
  let result;
  try {
    result = checkPlan(JSON.parse(readFileSync(args[at + 1], 'utf8')));
  } catch (error) {
    result = { ok: false, errors: [`cannot read plan: ${error.message}`], warnings: [] };
  }
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const w of result.warnings) console.log(`warning: ${w}`);
    for (const e of result.errors) console.log(`error: ${e}`);
    if (result.ok) {
      console.log(`ok: ${result.waves} waves, ${result.parallelPairs} parallel pairs with disjoint files`);
      result.stages.forEach((s, i) => console.log(`stage ${i + 1}: ${s.join(', ')}`));
    }
  }
  process.exit(result.ok ? 0 : 1);
}
