#!/usr/bin/env node
// Extract a video frame for every spoken timestamp that no gesture screenshot already covers.
// Zero dependencies beyond Node and ffmpeg/ffprobe. Refuses to touch anything inside a git repository.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const IMAGE = /^(\d{2})_(\d{2})(?:_(\d{2}))?\.(jpe?g|png|webp)$/i;
const BRACKETED = /\[(\d{1,2}(?::\d{2}){1,2})\]/g;
const BARE = /(?<![\d:])(\d{1,2}(?::\d{2}){1,2})(?![\d:])/g;
const CUE = /^\s*(\d{1,2}:)?(\d{2}):(\d{2})[.,]\d{1,3}\s*-->/gm;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const opts = { window: 4, out: 'ExtraFrames', dryRun: false, force: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--dir') opts.dir = value();
    else if (arg === '--window') opts.window = Number(value());
    else if (arg === '--out') opts.out = value();
    else if (arg === '--timestamps') opts.timestamps = value();
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (!opts.dir) throw new UsageError('--dir <recording-dir> is required');
  if (!Number.isFinite(opts.window) || opts.window < 0) throw new UsageError('--window must be a non-negative number of seconds');
  return opts;
}

const STRICT_TIME = /^\d{1,2}:\d{2}(?::\d{2})?$/;

export function toSeconds(text) {
  if (typeof text !== 'string' || !STRICT_TIME.test(text)) return null;
  const parts = text.split(':').map(Number);
  if (parts.some(n => !Number.isInteger(n) || n < 0)) return null;
  const [s, m, h = 0] = parts.reverse();
  if (s > 59 || (parts.length === 3 && m > 59)) return null;
  return h * 3600 + m * 60 + s;
}

export function label(sec, joiner = ':') {
  const t = Math.floor(sec);
  const pad = n => String(n).padStart(2, '0');
  const h = Math.floor(t / 3600);
  const body = [pad(Math.floor(t / 60) % 60), pad(t % 60)];
  return (h > 0 ? [pad(h), ...body] : body).join(joiner);
}

const uniqueSorted = list => [...new Set(list.filter(n => n != null))].sort((a, b) => a - b);

export function htmlToText(html) {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// Bracketed `[MM:SS]` markers are the transcript's own timestamps; bare times are a fallback for plain notes.
export function timestampsFromText(text) {
  const bracketed = [...text.matchAll(BRACKETED)].map(m => toSeconds(m[1]));
  if (bracketed.some(n => n != null)) return uniqueSorted(bracketed);
  return uniqueSorted([...text.matchAll(BARE)].map(m => toSeconds(m[1])));
}

export function timestampsFromCues(text) {
  return uniqueSorted([...text.matchAll(CUE)].map(m => (m[1] ? Number(m[1].slice(0, -1)) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3])));
}

function spokenTimestamps(dir, override) {
  if (override != null) {
    const parsed = override.split(',').map(s => s.trim()).filter(Boolean).map(s => {
      const sec = toSeconds(s);
      if (sec == null) throw new UsageError(`bad timestamp in --timestamps: ${s}`);
      return sec;
    });
    return { source: '--timestamps', seconds: uniqueSorted(parsed) };
  }
  const prompt = join(dir, 'Prompt.html');
  if (existsSync(prompt)) return { source: 'Prompt.html', seconds: timestampsFromText(htmlToText(readFileSync(prompt, 'utf8'))) };
  for (const name of readdirSync(dir).sort()) {
    const lower = name.toLowerCase();
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    if (lower.endsWith('.vtt') || lower.endsWith('.srt')) return { source: name, seconds: timestampsFromCues(readFileSync(path, 'utf8')) };
    if (lower.endsWith('.txt')) return { source: name, seconds: timestampsFromText(readFileSync(path, 'utf8')) };
  }
  throw new UsageError(`no Prompt.html, .txt, .vtt or .srt in ${dir}; pass --timestamps`);
}

function frames(dir, sub) {
  const path = join(dir, sub);
  if (!existsSync(path)) return [];
  return readdirSync(path).flatMap(name => {
    const m = IMAGE.exec(name);
    if (!m) return [];
    const [h, mm, ss] = m[3] == null ? [0, m[1], m[2]] : [m[1], m[2], m[3]];
    const sec = toSeconds(`${h}:${mm}:${ss}`);
    return sec == null ? [] : [{ seconds: sec, path: `${sub}/${name}` }];
  }).sort((a, b) => a.seconds - b.seconds);
}

// Walk the lexical path and its realpath up to the root; any `.git` entry means a repository.
export function gitRepoAbove(path) {
  const starts = new Set([resolve(path)]);
  let probe = resolve(path);
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  starts.add(realpathSync(probe));
  for (const start of starts) {
    for (let d = start; ; d = dirname(d)) {
      if (existsSync(join(d, '.git'))) return d;
      if (dirname(d) === d) break;
    }
  }
  return null;
}

const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
};

export function resolveOut(realDir, out) {
  if (isAbsolute(out)) throw new UsageError(`--out must be a subdirectory of the recording: ${out}`);
  const target = resolve(realDir, out);
  if (!inside(realDir, target)) throw new UsageError(`--out escapes the recording directory: ${out}`);
  let probe = target;
  while (!existsSync(probe)) probe = dirname(probe);
  const real = realpathSync(probe);
  if (real !== realDir && !inside(realDir, real)) throw new UsageError(`--out resolves outside the recording directory through a symlink: ${out}`);
  if (probe === target && !statSync(target).isDirectory()) throw new UsageError(`--out is not a directory: ${out}`);
  return target;
}

// Spoken times with no gesture screenshot within ±window, grouped so one frame covers each run of nearby times.
export function planMissing(spoken, shots, window) {
  const missing = spoken.filter(t => !shots.some(s => Math.abs(s.seconds - t) <= window));
  const groups = [];
  for (const t of missing) {
    const last = groups.at(-1);
    if (last && t - last.at <= window) last.covers.push(t);
    else groups.push({ at: t, covers: [t] });
  }
  return groups;
}

function probeDuration(video) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', video], { encoding: 'utf8' });
  const duration = Number(out.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`ffprobe could not read a duration from ${video}`);
  return duration;
}

export function run(opts) {
  const dir = resolve(opts.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`recording directory not found: ${opts.dir}`);
  const realDir = realpathSync(dir);
  for (const path of [dir, realDir]) {
    const repo = gitRepoAbove(path);
    if (repo) throw new UsageError(`refusing: ${path} is inside the git repository ${repo}. Keep recordings outside every repository.`);
  }
  const outDir = resolveOut(realDir, opts.out);
  const outRepo = gitRepoAbove(outDir);
  if (outRepo) throw new UsageError(`refusing: output ${outDir} is inside the git repository ${outRepo}`);
  const outSub = relative(realDir, outDir).split(sep).join('/');

  const spoken = spokenTimestamps(realDir, opts.timestamps);
  const shots = frames(realDir, 'Screenshots');
  const video = join(realDir, 'Recording.mp4');
  let duration = null;
  if (existsSync(video)) duration = probeDuration(video);
  else if (!opts.dryRun) throw new UsageError(`Recording.mp4 not found in ${realDir} (use --dry-run to plan without it)`);
  const clamp = t => (duration == null ? t : Math.min(Math.max(0, t), Math.max(0, duration - 0.1)));

  const extracted = [];
  const skippedExisting = [];
  const planned = [];
  const groups = planMissing(spoken.seconds, shots, opts.window);
  if (!opts.dryRun && groups.length) mkdirSync(outDir, { recursive: true, mode: 0o700 });
  for (const g of groups) {
    const sec = clamp(g.at);
    const file = `${outSub}/${label(g.at, '_')}.jpg`;
    const entry = { spoken: label(g.at), seconds: sec, covers: g.covers.map(t => label(t)), path: file };
    const outFile = join(realDir, file);
    let existingLstat = null;
    try { existingLstat = lstatSync(outFile); } catch {}
    if (existingLstat?.isSymbolicLink()) {
      throw new UsageError(`refusing: output frame ${outFile} is a symlink`);
    }
    if (existingLstat && !opts.force) skippedExisting.push(entry);
    else if (opts.dryRun) planned.push(entry);
    else {
      const args = ['-hide_banner', '-loglevel', 'error', ...(opts.force ? ['-y'] : []), '-ss', String(sec), '-i', video, '-frames:v', '1', '-q:v', '2', outFile];
      execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      if (!existsSync(outFile)) throw new Error(`ffmpeg wrote no frame for ${entry.spoken}`);
      extracted.push(entry);
    }
  }

  const visual = [...shots, ...frames(realDir, outSub), ...planned.map(p => ({ seconds: toSeconds(p.spoken), path: p.path, planned: true }))];
  const timeline = spoken.seconds.map(t => {
    const near = visual.reduce((best, f) => (!best || Math.abs(f.seconds - t) < Math.abs(best.seconds - t) ? f : best), null);
    return { spoken: label(t), seconds: t, frame: near?.path ?? null, offsetSeconds: near ? near.seconds - t : null, ...(near?.planned ? { planned: true } : {}) };
  });
  return {
    recording: realDir,
    source: spoken.source,
    dryRun: opts.dryRun,
    durationSeconds: duration,
    existingScreenshots: shots.map(s => s.path),
    spokenTimestamps: spoken.seconds.map(t => label(t)),
    extracted,
    planned,
    skippedExisting,
    timeline,
  };
}

function summary(m) {
  const lines = [
    `recording  ${m.recording}`,
    `duration   ${m.durationSeconds == null ? 'unknown (no Recording.mp4)' : `${m.durationSeconds.toFixed(1)}s`}`,
    `spoken     ${m.spokenTimestamps.length} timestamps from ${m.source}`,
    `screens    ${m.existingScreenshots.length} gesture screenshots`,
    `extracted  ${m.extracted.length}${m.dryRun ? ` (dry run: ${m.planned.length} planned)` : ''}, already present ${m.skippedExisting.length}`,
    '',
  ];
  for (const t of m.timeline) lines.push(`${t.spoken.padStart(8)}  ${t.frame ?? '(no frame)'}${t.offsetSeconds ? ` (${t.offsetSeconds > 0 ? '+' : ''}${t.offsetSeconds}s)` : ''}${t.planned ? ' [planned]' : ''}`);
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const manifest = run(opts);
    console.log(opts.json ? JSON.stringify(manifest, null, 2) : summary(manifest));
  } catch (error) {
    console.error(`extract-frames: ${error.message}`);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}
