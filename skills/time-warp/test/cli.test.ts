// The command line: exit codes, output shape and every subcommand end to end.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Item } from '../scripts/lib/report.ts';
import { cli, currentState, makeRepo, SKILL, tempDir, template } from './helpers.ts';
import type { DrawingFixture, Repo } from './helpers.ts';

let repo: Repo;
let good: DrawingFixture;
let broken: DrawingFixture;
before(() => {
  repo = makeRepo();
  good = repo.drawing();
  broken = repo.drawing({ files: (files) => { delete files['glossary.md']; } });
});
after(() => repo.remove());

const COMMANDS = ['init', 'project', 'lock', 'check-gate1', 'lanes', 'check-proof', 'check-trace', 'check-review', 'check-fix'];

describe('usage', () => {
  test('help lists every command and exits 0', () => {
    for (const argv of [['help'], ['--help'], ['-h'], []]) {
      const { code, out } = cli(...argv);
      assert.equal(code, 0);
      for (const command of COMMANDS) assert.match(out, new RegExp(`^  ${command} `, 'm'), command);
    }
  });

  test('an unknown command exits 2', () => {
    const { code, err, out } = cli('check-gate2', good.path);
    assert.deepEqual([code, out], [2, '']);
    assert.match(err, /^tw: Unknown command check-gate2\.\nRun `tw help`\.\n$/);
  });

  test('an unknown flag exits 2', () => {
    const { code, err } = cli('check-gate1', good.path, '--strict');
    assert.equal(code, 2);
    assert.match(err, /Unknown option '--strict'/);
  });

  test('a missing argument exits 2 and says what to name', () => {
    const wanted: Record<string, RegExp> = { init: /Name a folder for the drawing/, project: /Name a file for the project sheet/, lock: /Name a drawing folder/, 'check-gate1': /Name a drawing folder/, lanes: /Name a drawing folder/, 'check-proof': /Name the brief/, 'check-trace': /Name the expected trace/, 'check-review': /Name the review/, 'check-fix': /Name the fix brief/ };
    for (const command of COMMANDS) {
      const { code, err } = cli(command);
      assert.equal(code, 2, command);
      assert.match(err, wanted[command] ?? /^$/, command);
    }
  });

  test('a file or folder that is not there exits 2', () => {
    const missing = join(repo.root, 'nowhere');
    for (const argv of [['check-gate1', missing], ['lock', missing], ['check-proof', missing], ['check-trace', missing], ['check-review', missing], ['check-fix', missing], ['check-gate1', good.path, '--private-markers', missing], ['check-gate1', good.path, '--at', 'no-such-commit']]) {
      const { code, err } = cli(...argv);
      assert.equal(code, 2, argv.join(' '));
      assert.match(err, /^tw: /, argv.join(' '));
    }
  });

  test('refuses ignored, empty and ambiguous constraints', () => {
    for (const args of [['--at', 'HEAD', '--at', 'main'], ['--at', ''], ['--unaided'], ['extra']]) {
      assert.equal(cli('check-gate1', good.path, ...args).code, 2, args.join(' '));
    }
  });

  test('--repo takes label=checkout', () => {
    const { code, err } = cli('check-gate1', good.path, '--repo', 'just-a-path');
    assert.equal(code, 2);
    assert.match(err, /--repo takes <label>=<checkout>/);
  });
});

describe('project', () => {
  test('creates just the sheet in new folders outside Git, with the supplied title and JSON output', (t) => {
    const root = tempDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'Field notes', '2026');
    const file = join(dir, '7.md');
    const title = 'Café $& Co. — 10 a.m. opening';
    const result = spawnSync(process.execPath, [join(SKILL, 'scripts/tw.ts'), 'project', 'Field notes/2026/7.md', '--title', title, '--json'], {
      cwd: root, env: { ...process.env, PATH: '' }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.command, report.passed, report.facts], ['project', true, { file, title }]);
    assert.deepEqual(readdirSync(dir), ['7.md']);
    assert.equal(readFileSync(file, 'utf8'), '# ' + title + template('project.md').slice('# Time Warp project'.length));
  });

  test('keeps the default sheet intact in a checkout and never overwrites later edits', () => {
    const file = join(repo.root, 'project.md');
    const result = cli('project', file);
    assert.equal(result.code, 0);
    assert.match(result.out, /Describe the finished outcome/);
    assert.equal(readFileSync(file, 'utf8'), template('project.md'));
    writeFileSync(file, 'Already filled in');
    const again = cli('project', file, '--title', 'Another project');
    assert.equal(again.code, 2);
    assert.match(again.err, /already exists/);
    assert.equal(readFileSync(file, 'utf8'), 'Already filled in');
  });

  test('rejects empty and multiline headings, and software-only flags', () => {
    const file = join(repo.root, 'bad-title.md');
    for (const args of [['--title', ' '], ['--title', 'One\nTwo'], ['--base', 'HEAD']]) {
      assert.equal(cli('project', file, ...args).code, 2);
    }
  });
});

describe('check-gate1', () => {
  test('exits 0 and ends with the receipt line', () => {
    const { code, out } = cli('check-gate1', good.path);
    assert.equal(code, 0);
    const lines = out.trimEnd().split('\n');
    assert.match(lines.at(-2) ?? '', /^RESULT: PASS \(0 fail, \d+ notes?\)$/);
    assert.match(lines.at(-1) ?? '', /^GATE1 PASS drawing=working tree base=[0-9a-f]{12} probes=4 controls=3\/3 slices=2 lanes=2 open_questions=0 tree=[0-9a-f]{12}$/);
  });

  test('exits 1 and says FAIL in the receipt', () => {
    const { code, out } = cli('check-gate1', broken.path);
    assert.equal(code, 1);
    assert.match(out, /^ {2}FAIL {2}files +glossary\.md is missing$/m);
    assert.match(out.trimEnd().split('\n').at(-1) ?? '', /^GATE1 FAIL /);
  });

  test('--json prints one JSON document with the same verdict', () => {
    const { code, out } = cli('check-gate1', broken.path, '--json');
    const report: { command: string; passed: boolean; fails: number; items: Item[]; facts: { receipt: string } } = JSON.parse(out);
    assert.equal(code, 1);
    assert.deepEqual([report.command, report.passed, report.fails > 0], ['check-gate1', false, true]);
    assert.ok(report.items.some((item) => item.level === 'fail' && item.area === 'files'));
    assert.match(report.facts.receipt, /^GATE1 FAIL /);
  });

  test('--base pins probes for a drawing that has no plan', () => {
    const drawing = repo.drawing({ files: (files) => { delete files['plan.json']; } });
    const pinned = cli('check-gate1', drawing.path, '--base', repo.base);
    assert.match(pinned.out, /4\/4 probes match/);
    const loose = cli('check-gate1', drawing.path);
    assert.match(loose.out, /no pinned commit for repo/);
  });
});

describe('lock', () => {
  test('writes the lock line, then reports it unchanged', () => {
    const drawing = repo.drawing({ files: (files, spec) => { files['current-state.md'] = currentState(spec.probes, { lock: false }); } });
    const first = cli('lock', drawing.path);
    assert.equal(first.code, 0);
    assert.match(first.out, /Probe lock: 4 [0-9a-f]{12}$/m);
    const text = readFileSync(join(drawing.path, 'current-state.md'), 'utf8');
    assert.match(text, /^Probe lock: 4 [0-9a-f]{12}\n\n```text$/m);
    const second = cli('lock', drawing.path);
    assert.match(second.out, /Probe lock: 4 [0-9a-f]{12} \(unchanged\)/);
    assert.equal(readFileSync(join(drawing.path, 'current-state.md'), 'utf8'), text);
    assert.equal(cli('check-gate1', drawing.path).code, 0);
  });

  test('replaces a stale lock after a row is added', () => {
    const drawing = repo.drawing({
      files: (files, spec) => { files['current-state.md'] = currentState(spec.probes).replace('```text\n', '```text\nK-keep|repo|present|src/legacy/keep.ts|export const keep\n'); },
    });
    assert.equal(cli('check-gate1', drawing.path).code, 1);
    assert.match(cli('lock', drawing.path).out, /Probe lock: 5 /);
    assert.equal(readFileSync(join(drawing.path, 'current-state.md'), 'utf8').match(/^Probe lock:/gm)?.length, 1);
    assert.equal(cli('check-gate1', drawing.path).code, 0);
  });

  test('refuses to lock a malformed table and writes nothing', () => {
    const drawing = repo.drawing({ files: (files) => { files['current-state.md'] = files['current-state.md'].replace('```text\n', '```text\nnot a probe row\n'); } });
    const before = readFileSync(join(drawing.path, 'current-state.md'), 'utf8');
    const { code, out } = cli('lock', drawing.path);
    assert.equal(code, 1);
    assert.match(out, /expected id\|repo\|present or absent\|path\|regex Nothing was written\./);
    assert.equal(readFileSync(join(drawing.path, 'current-state.md'), 'utf8'), before);
  });
});

describe('the other commands, end to end', () => {
  test('init then check-gate1 fails until the slots are filled', () => {
    const dir = join(repo.root, 'docs/new-plan');
    const made = cli('init', dir, '--title', 'New plan');
    assert.equal(made.code, 0);
    assert.match(made.out, /wrote 10 files, step IDs NP-1…, base [0-9a-f]{12}/);
    assert.match(made.out, /fill every \{\{fill: …\}\} slot, render views\/\*\.mmd to \.svg, run `tw lock docs\/new-plan`, then `tw check-gate1 docs\/new-plan`/);
    assert.equal(cli('check-gate1', dir).code, 1);
    const again = cli('init', dir);
    assert.equal(again.code, 2);
    assert.match(again.err, /already holds/);
  });

  test('check-proof prints the builder\'s go or stop line last', () => {
    const drawing = repo.drawing();
    const approved = repo.commit('approved');
    const receipt = cli('check-gate1', drawing.path, '--at', approved).out.trimEnd().split('\n').at(-1) ?? '';
    const brief = (name: string, line: string): string => {
      const file = join(repo.root, name);
      writeFileSync(file, `## Gate 1 Proof\n\n- drawing: ${drawing.dir}\n- approved_drawing_sha: ${approved}\n- human_approval_ref: "Approved" in the plan thread\n- keep_or_drop_approved: yes\n- gate1_receipt: ${line}\n`);
      return file;
    };
    const go = cli('check-proof', brief('go.md', receipt), '--repo', repo.root);
    assert.equal(go.code, 0);
    assert.equal(go.out.trimEnd().split('\n').at(-1), `GATE1 PROOF OK ${approved.slice(0, 12)}`);
    const stop = cli('check-proof', brief('stop.md', ''), '--repo', repo.root);
    assert.equal(stop.code, 1);
    assert.equal(stop.out.trimEnd().split('\n').at(-1), 'BLOCKED: Gate 1 unverified');
  });

  test('check-trace, check-review and check-fix pass and fail through the CLI', () => {
    const approved = repo.commit('drawing approved for review');
    const trace = join(repo.root, 'cli-trace.md');
    writeFileSync(trace, `- drawing_sha: ${approved}\n\n## Final result\n\nOne note.\n\n## Row S01 · Save\n\n- **Drawing** DN-1\n- **Inputs** text\n- **Result** saved\n- **Saved fields** text\n- **Effects** one note\n- **Next** end\n- **Stand-in** insert the row\n- **Check** agree\n`);
    const log = join(repo.root, 'cli-run.md');
    assert.equal(cli('lanes', good.path, '--at', approved).code, 0);
    assert.equal(cli('lanes', good.path, '--at', approved, '--lane', 'lane-a', '--from', approved, '--head', approved).code, 0);
    const args = ['check-trace', trace, '--drawing', good.path, '--at', approved];
    assert.equal(cli(...args, '--start-log', log).code, 0);
    writeFileSync(log, readFileSync(log, 'utf8').replace(/^\| S01 .*$/m, '| S01 | refused blank | none | fail-first | inserted the row |'));
    assert.equal(cli(...args, '--run', log).code, 0);
    const unaided = cli(...args, '--run', log, '--unaided');
    assert.equal(unaided.code, 1);
    assert.match(unaided.out, /not unaided: S01 fail-first/);

    const review = join(repo.root, 'cli-review.md');
    const finding = '- F01 · code · a blank note / every run / it is saved -> fix · drawn: DN-1';
    writeFileSync(review, `- candidate: ${approved}\n- drawing_sha: ${approved}\n- diff_base: ${repo.base}\n- verdict: changes\n\n${finding}\n- F02 · rig · the clock / some runs / a late save -> note\n`);
    assert.equal(cli('check-review', review, '--drawing', good.path, '--repo', repo.root).code, 0);

    const fix = join(repo.root, 'cli-fix.md');
    writeFileSync(fix, `- candidate: ${approved}\n- round: 1\n\nFORBIDDEN: no new saved field, flag, guard, retry or halt the drawing does not name.\n\n${finding}\n`);
    const dropped = cli('check-fix', fix, '--review', review, '--drawing', good.path);
    assert.equal(dropped.code, 1);
    assert.match(dropped.out, /missing F02/);
    writeFileSync(fix, `${readFileSync(fix, 'utf8')}- F02 · rig · the clock / some runs / a late save -> note\n`);
    assert.equal(cli('check-fix', fix, '--review', review, '--drawing', good.path).code, 0);
  });
});

describe('the installed script', () => {
  const script = join(SKILL, 'scripts/tw.ts');
  const env = { ...process.env };

  test('runs as a process, sets the exit code, and finishes well inside two seconds', () => {
    const started = process.hrtime.bigint();
    const pass = spawnSync(process.execPath, [script, 'check-gate1', good.path], { encoding: 'utf8', env });
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /GATE1 PASS /);
    assert.ok(elapsed < 2000, `check-gate1 took ${Math.round(elapsed)} ms`);
    assert.equal(spawnSync(process.execPath, [script, 'check-gate1', broken.path], { encoding: 'utf8', env }).status, 1);
    assert.equal(spawnSync(process.execPath, [script, 'nonsense'], { encoding: 'utf8', env }).status, 2);
  });

  test('runs through a symlink on PATH', () => {
    const link = join(repo.root, 'tw');
    symlinkSync(script, link);
    const result = spawnSync(process.execPath, [link, 'help'], { encoding: 'utf8', env });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^tw <command> \[options\]/);
  });

  test('is executable', () => {
    assert.equal(spawnSync(script, ['help'], { encoding: 'utf8', env }).status, 0);
  });
});
