#!/usr/bin/env node
// Self-test for the walkthrough scripts. Synthetic data only, built in throwaway temp dirs outside git.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const EXTRACT = join(here, 'extract-frames.mjs');
const CHECK = join(here, 'check-waves.mjs');
const temps = [];
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}\n     ${error.message}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
const eq = (a, b, what) => assert(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const tempDir = tag => {
  const d = mkdtempSync(join(tmpdir(), `walkthrough-${tag}-`));
  temps.push(d);
  return d;
};
const node = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const extract = args => {
  const r = node(EXTRACT, [...args, '--json']);
  return { status: r.status, stderr: r.stderr, manifest: r.status === 0 ? JSON.parse(r.stdout) : null };
};
const ffmpeg = args => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);

function makeRecording(root, prompt) {
  const dir = join(root, 'recording');
  mkdirSync(join(dir, 'Screenshots'), { recursive: true, mode: 0o700 });
  ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=10', '-pix_fmt', 'yuv420p', join(dir, 'Recording.mp4')]);
  ffmpeg(['-ss', '2', '-i', join(dir, 'Recording.mp4'), '-frames:v', '1', join(dir, 'Screenshots', '00_02.jpg')]);
  if (prompt != null) writeFileSync(join(dir, 'Prompt.html'), prompt);
  return dir;
}

const PROMPT = `<!doctype html><html><head><style>p::after{content:"00:01"}</style><script>const t="[00:04]";</script></head><body>
<h2>Synthetic walkthrough</h2>
<p>[00:02] Open the sample list.</p><img src="Screenshots/00_02.jpg">
<p>[00:03] Point at the header &amp; filter.</p>
<p>[00:05] Rename the first column.</p>
<p>[00:06] Same column, new width.</p>
<p>[00:09] Save and close at 3:15 sharp.</p>
<p>[00:09] Repeated marker.</p>
</body></html>`;

try {
  const base = tempDir('extract');
  const rec = makeRecording(base, PROMPT);

  test('extract: parses bracketed Prompt.html timestamps, ignoring script/style and bare prose times', () => {
    const { status, stderr, manifest } = extract(['--dir', rec, '--window', '2', '--dry-run']);
    assert(status === 0, stderr);
    eq(manifest.spokenTimestamps, ['00:02', '00:03', '00:05', '00:06', '00:09'], 'spoken');
    eq(manifest.existingScreenshots, ['Screenshots/00_02.jpg'], 'screenshots');
    assert(Math.abs(manifest.durationSeconds - 10) < 0.2, `duration ${manifest.durationSeconds}`);
    eq(manifest.extracted, [], 'dry run extracts nothing');
    assert(!existsSync(join(rec, 'ExtraFrames')), 'dry run must not create ExtraFrames');
  });

  test('extract: skips covered 00:02/00:03, coalesces 00:05+00:06, extracts 00:09', () => {
    const { status, stderr, manifest } = extract(['--dir', rec, '--window', '2']);
    assert(status === 0, stderr);
    eq(manifest.extracted.map(e => [e.path, e.covers]), [['ExtraFrames/00_05.jpg', ['00:05', '00:06']], ['ExtraFrames/00_09.jpg', ['00:09']]], 'extracted');
    eq(readdirSync(join(rec, 'ExtraFrames')).sort(), ['00_05.jpg', '00_09.jpg'], 'files on disk');
    eq(manifest.timeline.map(t => t.frame), ['Screenshots/00_02.jpg', 'Screenshots/00_02.jpg', 'ExtraFrames/00_05.jpg', 'ExtraFrames/00_05.jpg', 'ExtraFrames/00_09.jpg'], 'timeline');
  });

  test('extract: re-run is idempotent; --force re-extracts', () => {
    const again = extract(['--dir', rec, '--window', '2']);
    assert(again.status === 0, again.stderr);
    eq(again.manifest.extracted, [], 'nothing new');
    eq(again.manifest.skippedExisting.map(e => e.path), ['ExtraFrames/00_05.jpg', 'ExtraFrames/00_09.jpg'], 'skipped');
    const forced = extract(['--dir', rec, '--window', '2', '--force']);
    assert(forced.status === 0, forced.stderr);
    eq(forced.manifest.extracted.length, 2, 'forced count');
  });

  test('extract: a wider window lets the gesture screenshot cover 00:05 and 00:06', () => {
    const { status, stderr, manifest } = extract(['--dir', rec, '--window', '4', '--out', 'Wide', '--dry-run']);
    assert(status === 0, stderr);
    eq(manifest.planned.map(p => [p.path, p.covers]), [['Wide/00_09.jpg', ['00:09']]], 'planned (00:05/00:06 sit within 4s of the 00:02 shot)');
  });

  test('extract: --timestamps handles HH:MM:SS, dedupes, sorts, clamps past the end of the video', () => {
    const { status, stderr, manifest } = extract(['--dir', rec, '--window', '0', '--timestamps', '1:02:15, 00:07,0:07', '--out', 'Clamp']);
    assert(status === 0, stderr);
    eq(manifest.spokenTimestamps, ['00:07', '01:02:15'], 'spoken');
    const late = manifest.extracted.find(e => e.spoken === '01:02:15');
    assert(late && late.path === 'Clamp/01_02_15.jpg', 'HH_MM_SS filename');
    assert(late.seconds <= manifest.durationSeconds - 0.1 + 1e-9, `clamped seconds ${late.seconds}`);
    assert(existsSync(join(rec, 'Clamp', '01_02_15.jpg')), 'clamped frame written');
  });

  test('extract: falls back to a .vtt transcript when Prompt.html is absent', () => {
    const dir = join(tempDir('vtt'), 'recording');
    mkdirSync(dir);
    writeFileSync(join(dir, 'captions.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nhello\n\n01:00:04.500 --> 01:00:06.000\nlater\n');
    const { status, stderr, manifest } = extract(['--dir', dir, '--dry-run']);
    assert(status === 0, stderr);
    eq(manifest.spokenTimestamps, ['00:01', '01:00:04'], 'cue starts');
    eq(manifest.durationSeconds, null, 'no video in dry run');
  });

  test('extract: fails clearly when Recording.mp4 is missing outside --dry-run', () => {
    const dir = join(tempDir('novideo'), 'recording');
    mkdirSync(dir);
    writeFileSync(join(dir, 'notes.txt'), 'at 00:04 the panel opens');
    const r = extract(['--dir', dir]);
    assert(r.status !== 0 && /Recording\.mp4 not found/.test(r.stderr), r.stderr);
  });

  test('extract: refuses a recording inside a git repository', () => {
    const repo = tempDir('repo');
    mkdirSync(join(repo, '.git'));
    const nested = join(repo, 'private', 'recording');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'Prompt.html'), '<p>[00:01] hi</p>');
    const r = extract(['--dir', nested, '--dry-run']);
    assert(r.status !== 0 && /inside the git repository/.test(r.stderr), `status ${r.status}: ${r.stderr}`);
  });

  test('extract: refuses a symlink that leads into a git repository', () => {
    const repo = tempDir('repo2');
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, 'rec'));
    writeFileSync(join(repo, 'rec', 'Prompt.html'), '<p>[00:01] hi</p>');
    const link = join(tempDir('link'), 'rec');
    symlinkSync(join(repo, 'rec'), link);
    const r = extract(['--dir', link, '--dry-run']);
    assert(r.status !== 0 && /inside the git repository/.test(r.stderr), `status ${r.status}: ${r.stderr}`);
  });

  test('extract: refuses --out ../escape, an absolute --out, and a symlinked --out leaving the recording', () => {
    const dotdot = extract(['--dir', rec, '--out', '../escape']);
    assert(dotdot.status !== 0 && /escapes the recording directory/.test(dotdot.stderr), dotdot.stderr);
    assert(!existsSync(join(base, 'escape')), 'escape dir must not exist');
    const abs = extract(['--dir', rec, '--out', join(base, 'abs')]);
    assert(abs.status !== 0 && /subdirectory of the recording/.test(abs.stderr), abs.stderr);
    symlinkSync(tempDir('outside'), join(rec, 'Sneaky'));
    const sneaky = extract(['--dir', rec, '--out', 'Sneaky/frames']);
    assert(sneaky.status !== 0 && /through a symlink/.test(sneaky.stderr), sneaky.stderr);
  });

  test('extract: refuses to overwrite an existing symlinked frame file even with --force', () => {
    const outsideFile = join(tempDir('outside-file'), 'target.jpg');
    writeFileSync(outsideFile, 'untouched');
    const symDir = join(rec, 'SymFrames');
    mkdirSync(symDir, { recursive: true });
    symlinkSync(outsideFile, join(symDir, '00_09.jpg'));
    const r = extract(['--dir', rec, '--out', 'SymFrames', '--timestamps', '00:09', '--force']);
    assert(r.status !== 0 && /is a symlink/.test(r.stderr), `status ${r.status}: ${r.stderr}`);
    assert(readFileSync(outsideFile, 'utf8') === 'untouched', 'symlink target was overwritten');
  });

  test('extract: rejects malformed --timestamps like bare 17 or 4-part timecodes', () => {
    for (const bad of ['17', '1:2:3:4', '00:65', 'abc']) {
      const r = extract(['--dir', rec, '--timestamps', bad, '--dry-run']);
      assert(r.status !== 0 && /bad timestamp/.test(r.stderr), `${bad}: status ${r.status} ${r.stderr}`);
    }
  });

  // ---- check-waves ----
  const plans = tempDir('plans');
  const checkPlan = (name, plan) => {
    const file = join(plans, `${name}.json`);
    writeFileSync(file, JSON.stringify(plan));
    const r = node(CHECK, ['--plan', file, '--json']);
    return { status: r.status, result: JSON.parse(r.stdout) };
  };
  const wave = (id, track, files, extra = {}) => ({ id, name: `Wave ${id}`, track, files, ...extra });
  const VALID = {
    recording: 'synthetic-walkthrough',
    owner_questions: ['Should the sample list default to newest first?'],
    waves: [
      wave('A1', 'app', ['app/src/list/List.tsx', './app/src/list/list.css'], { eta: '2026-12-08T14:00:00-06:00' }),
      wave('E1', 'engine', ['engine/api/list.ts'], { eta: '2026-12-08T20:00:00Z' }),
      wave('A2', 'app', ['app/src/list/List.tsx', 'app/tests/list.test.ts'], { dependsOn: ['A1', 'E1'], eta: '2026-12-09T09:30:00.000+00:00', ambiguous: true }),
    ],
  };

  test('waves: valid App+Engine parallel plan with ETAs passes and reports stages', () => {
    const { status, result } = checkPlan('valid', VALID);
    assert(status === 0, JSON.stringify(result.errors));
    eq(result.stages, [['A1', 'E1'], ['A2']], 'stages');
    eq(result.parallelPairs, 1, 'parallel pairs');
  });

  test('waves: overlapping files between parallel waves fail with ids and paths', () => {
    const plan = structuredClone(VALID);
    plan.waves[1] = wave('E1', 'engine', ['engine/api/list.ts', 'app/src/list/list.css']);
    const { status, result } = checkPlan('overlap', plan);
    assert(status === 1, 'expected failure');
    assert(result.errors.some(e => /parallel waves A1 and E1 share files: app\/src\/list\/list\.css/.test(e)), JSON.stringify(result.errors));
  });

  test('waves: a directory owned by one parallel wave collides with a file under it', () => {
    const plan = structuredClone(VALID);
    plan.waves[1] = wave('E1', 'engine', ['app/src/']);
    const { status, result } = checkPlan('dir', plan);
    assert(status === 1 && result.errors.some(e => /A1 and E1/.test(e)), JSON.stringify(result.errors));
  });

  test('waves: sequential waves (transitive dependsOn) may share files', () => {
    const plan = structuredClone(VALID);
    plan.waves.push(wave('A3', 'app', ['app/src/list/List.tsx'], { dependsOn: ['A2'] }));
    const { status, result } = checkPlan('sequential', plan);
    assert(status === 0, JSON.stringify(result.errors));
  });

  test('waves: dependency cycles fail', () => {
    const plan = { recording: 'r', waves: [wave('X', 'app', ['a.ts'], { dependsOn: ['Y'] }), wave('Y', 'engine', ['b.ts'], { dependsOn: ['X'] })] };
    const { status, result } = checkPlan('cycle', plan);
    assert(status === 1 && result.errors.some(e => /cycle among waves: X, Y/.test(e)), JSON.stringify(result.errors));
  });

  test('waves: Feb 30, timezone-less and prose ETAs fail', () => {
    for (const eta of ['2026-02-30T10:00:00Z', '2026-12-08T14:00:00', 'tomorrow afternoon', '2026-12-08']) {
      const plan = { recording: 'r', waves: [wave('A', 'app', ['a.ts'], { eta })] };
      const { status, result } = checkPlan('eta', plan);
      assert(status === 1 && result.errors.some(e => /eta must be ISO-8601/.test(e)), `${eta}: ${JSON.stringify(result.errors)}`);
    }
  });

  test('waves: bad ids, tracks, paths and unknown dependsOn fail', () => {
    const plan = {
      recording: 'r',
      waves: [wave('A', 'web', ['../secret.ts']), wave('A', 'app', ['x.ts']), wave('B', 'engine', ['/abs/path.ts']), wave('C', 'app', [], { dependsOn: ['Z'] })],
    };
    const { status, result } = checkPlan('bad', plan);
    assert(status === 1, 'expected failure');
    for (const needle of ['track must be', 'climbs out', 'duplicate wave id: A', 'absolute path', 'files must be a non-empty array', 'unknown wave "Z"']) {
      assert(result.errors.some(e => e.includes(needle)), `missing "${needle}" in ${JSON.stringify(result.errors)}`);
    }
  });

  test('waves: case-differing paths collide across parallel waves (macOS APFS)', () => {
    const plan = { recording: 'r', waves: [wave('A1', 'app', ['README.md']), wave('E1', 'engine', ['readme.md'])] };
    const { status, result } = checkPlan('case-collision', plan);
    assert(status === 1 && result.errors.some(e => /A1 and E1/.test(e)), JSON.stringify(result.errors));
  });

  test('waves: more than 3 owner_questions warns without failing', () => {
    const plan = { ...structuredClone(VALID), owner_questions: ['q1', 'q2', 'q3', 'q4'] };
    const { status, result } = checkPlan('questions', plan);
    assert(status === 0, JSON.stringify(result.errors));
    assert(result.warnings.some(w => /1–3 genuine product ambiguities/.test(w)), JSON.stringify(result.warnings));
  });
} finally {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
}

const total = passed + failures.length;
console.log(`\n${passed}/${total} passed${failures.length ? `; failed: ${failures.join(' | ')}` : ''}`);
process.exit(failures.length ? 1 : 0);
