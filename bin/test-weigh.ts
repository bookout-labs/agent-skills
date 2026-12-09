// node --test bin/test-weigh.ts   (set FOREMAN_REPO to a Foreman checkout to run the cross-check)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  COSTS,
  LIKELIHOODS,
  TABLE,
  gitTree,
  line,
  weigh,
  type Cost,
  type Disposition,
  type Likelihood,
  type ReviewFinding,
} from "./weigh.ts";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "weigh.ts");
const FOREMAN = process.env.FOREMAN_REPO;

// Independent literal of src/foreman/finding.py TABLE ("blocking" written as fix).
const EXPECTED: [Likelihood, Cost, Disposition][] = [
  ["every run", "wrong merge", "fix"],
  ["every run", "lost work", "fix"],
  ["every run", "halted run", "fix"],
  ["every run", "wasted spend", "fix"],
  ["every run", "misleading text", "note"],
  ["some runs", "wrong merge", "fix"],
  ["some runs", "lost work", "fix"],
  ["some runs", "halted run", "fix"],
  ["some runs", "wasted spend", "note"],
  ["some runs", "misleading text", "note"],
  ["only after a named unusual event", "wrong merge", "fix"],
  ["only after a named unusual event", "lost work", "fix"],
  ["only after a named unusual event", "halted run", "note"],
  ["only after a named unusual event", "wasted spend", "note"],
  ["only after a named unusual event", "misleading text", "note"],
];

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const repo = (() => {
  const dir = mkdtempSync(join(tmpdir(), "weigh-test-"));
  tempDirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "weigh@test.invalid");
  git("config", "user.name", "weigh test");
  mkdirSync(join(dir, "subdir"));
  writeFileSync(join(dir, "subdir", "nested.ts"), "alpha\nbeta\n");
  writeFileSync(join(dir, "app.ts"), "one\ntwo\nthree\n");
  writeFileSync(join(dir, "nonl.txt"), "a\nb");
  git("add", ".");
  git("commit", "-q", "-m", "fixture");
  const first = git("rev-parse", "HEAD").trim();
  writeFileSync(join(dir, "later.ts"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "later");
  return { dir, first };
})();

const finding = (overrides: Record<string, unknown> = {}): ReviewFinding =>
  ({
    kind: "breakage",
    title: "caller loses its retry",
    path: "a queued job re-enters run() after a crash",
    likelihood: "every run",
    cost: "wrong merge",
    location: "app.ts:2",
    evidence: "two",
    ...overrides,
  }) as ReviewFinding;

const one = (overrides: Record<string, unknown>, tree = gitTree(repo.dir)) => {
  const result = weigh([finding(overrides)], tree);
  return [...result.fixes, ...result.notes][0];
};

const cli = (args: string[], input: string) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: "utf8" });

test("the table has exactly the 15 cells of finding.py", () => {
  assert.deepEqual(LIKELIHOODS, ["every run", "some runs", "only after a named unusual event"]);
  assert.deepEqual(COSTS, ["wrong merge", "lost work", "halted run", "wasted spend", "misleading text"]);
  const cells = LIKELIHOODS.flatMap((l) => COSTS.map((c) => [l, c, TABLE[l][c]]));
  assert.deepEqual(cells, EXPECTED);
});

for (const [likelihood, cost, expected] of EXPECTED) {
  test(`cell ${likelihood} x ${cost} -> ${expected}`, () => {
    const weighed = one({ likelihood, cost });
    assert.equal(weighed.disposition, expected);
    assert.equal(weighed.reason, null);
  });
}

test("the table matches finding.py on origin/main when the Foreman checkout is present", (t) => {
  if (!FOREMAN) {
    t.skip("FOREMAN_REPO is not set");
    return;
  }
  let source: string;
  try {
    source = execFileSync("git", ["-C", FOREMAN, "show", "origin/main:src/foreman/finding.py"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    t.skip(`no Foreman checkout at ${FOREMAN}`);
    return;
  }
  const body = source.slice(source.indexOf("TABLE:"), source.indexOf("\n}\n", source.indexOf("TABLE:")));
  const parsed: [string | null, string, string][] = [];
  let row: string | null = null;
  for (const textLine of body.split("\n")) {
    const opens = textLine.match(/^\s*"([^"]+)": \{$/);
    const cell = textLine.match(/^\s*"([^"]+)": "(blocking|note)",$/);
    if (opens) row = opens[1];
    else if (cell) parsed.push([row, cell[1], cell[2] === "blocking" ? "fix" : "note"]);
  }
  assert.equal(parsed.length, 15);
  assert.deepEqual(parsed, EXPECTED);
});

test("null, empty and blank paths are always notes", () => {
  for (const path of [null, "", "   "]) {
    const weighed = one({ path });
    assert.equal(weighed.disposition, "note");
    assert.equal(weighed.reason, "no_concrete_path");
    assert.equal(weighed.demoted, true);
  }
  const absent = finding() as unknown as Record<string, unknown>;
  delete absent.path;
  assert.throws(() => weigh([absent]), /missing path/);
});

test("blank evidence is rejected per schema minLength", () => {
  assert.throws(() => weigh([finding({ evidence: "" })]), /evidence must be a non-empty string/);
  assert.throws(() => weigh([finding({ evidence: "   " })]), /evidence must be a non-empty string/);
});

test("a finding with no citation and no failing command is unverified", () => {
  const weighed = one({ location: null, command: null });
  assert.equal(weighed.disposition, "note");
  assert.equal(weighed.reason, "unverified_evidence");
});

test("a patch finding needs a cites line; a failing command does not prove a patch", () => {
  const byCommand = one({ kind: "patch", command: "npm test", evidence: "FAIL" });
  assert.equal(byCommand.reason, "unverified_evidence");
  const byCites = one({ kind: "patch", cites: "app.ts:3" });
  assert.equal(byCites.disposition, "fix");
});

test("a cited file that does not exist or is a directory is an invalid citation", () => {
  assert.equal(one({ location: "missing.ts:1" }).reason, "invalid_citation");
  assert.equal(one({ location: "subdir:1" }).reason, "invalid_citation");
  assert.equal(one({ location: "./:1" }).reason, "invalid_citation");
  assert.equal(one({ location: "subdir/nested.ts:2" }).disposition, "fix");
});

test("a cited line past the end of the file is an invalid citation", () => {
  assert.equal(one({ location: "app.ts:3" }).disposition, "fix");
  assert.equal(one({ location: "app.ts:4" }).reason, "invalid_citation");
  assert.equal(one({ location: "nonl.txt:2" }).disposition, "fix");
  assert.equal(one({ location: "nonl.txt:3" }).reason, "invalid_citation");
});

test("a malformed citation is an invalid citation, even beside a failing command", () => {
  const weighed = one({ location: "app.ts", command: "npm test", evidence: "FAIL" });
  assert.equal(weighed.reason, "invalid_citation");
});

test("citations are checked at --commit, not at HEAD", () => {
  assert.equal(one({ location: "later.ts:1" }).disposition, "fix");
  assert.equal(one({ location: "later.ts:1" }, gitTree(repo.dir, repo.first)).reason, "invalid_citation");
});

test("a valid file:line citation is accepted", () => {
  const weighed = one({ location: "./app.ts:1" });
  assert.equal(weighed.disposition, "fix");
  assert.equal(weighed.demoted, false);
});

test("a failing command with observed output is accepted without a citation", () => {
  const weighed = one({ location: null, command: "node -e 'process.exit(1)'", evidence: "exit 1" });
  assert.equal(weighed.disposition, "fix");
});

test("a table note is not counted as demoted and does not print demoted suffix", () => {
  const result = weigh([finding({ cost: "misleading text", path: null })], gitTree(repo.dir));
  assert.equal(result.notes[0].demoted, false);
  assert.equal(result.summary.demoted, 0);
  assert.ok(!line(result.notes[0]).includes("; demoted:"));
});

test("invalid enums are rejected", () => {
  assert.throws(() => weigh([finding({ likelihood: "rarely" })]), /likelihood must be one of/);
  assert.throws(() => weigh([finding({ cost: "embarrassment" })]), /cost must be one of/);
  assert.throws(() => weigh([finding({ kind: "style" })]), /kind must be one of/);
});

const MIXED = JSON.stringify({
  findings: [
    finding(),
    finding({ title: "rare stop", likelihood: "only after a named unusual event", cost: "halted run" }),
    finding({ title: "no path", path: null }),
    finding({ title: "ghost line", location: "app.ts:99" }),
  ],
});

test("markdown output prints T23 lines under Fix and Notes", () => {
  const run = cli(["--repo", repo.dir], MIXED);
  assert.equal(run.status, 0, run.stderr);
  const sha = execFileSync("git", ["-C", repo.dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(
    run.stdout,
    [
      "## Fix (dispatch)",
      "- a queued job re-enters run() after a crash / every run / wrong merge -> fix (app.ts:2 — caller loses its retry)",
      "",
      "## Notes (do not dispatch)",
      "- a queued job re-enters run() after a crash / only after a named unusual event / halted run -> note (app.ts:2 — rare stop)",
      "- No concrete path / every run / wrong merge -> note (app.ts:2 — no path; demoted: no_concrete_path)",
      "- a queued job re-enters run() after a crash / every run / wrong merge -> note (app.ts:99 — ghost line; demoted: invalid_citation)",
      "",
      `4 findings: 1 fix, 3 note, 2 demoted. Citations checked at ${sha}.`,
      "",
    ].join("\n"),
  );
});

test("--json output is structured", () => {
  const run = cli(["--json", "--repo", repo.dir, "--commit", repo.first], MIXED);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.summary, { total: 4, fixes: 1, notes: 3, demoted: 2, commit: repo.first });
  assert.deepEqual(
    result.fixes.map((f: { title: string }) => f.title),
    ["caller loses its retry"],
  );
  assert.deepEqual(
    result.notes.map((f: { reason: string | null }) => f.reason),
    [null, "no_concrete_path", "invalid_citation"],
  );
});

test("--input reads a file and --fail-on-fix exits 2 only when a fix remains", () => {
  const dir = mkdtempSync(join(tmpdir(), "weigh-input-"));
  tempDirs.push(dir);
  const file = join(dir, "findings.json");
  writeFileSync(file, MIXED);
  assert.equal(cli(["--input", file, "--fail-on-fix"], "").status, 2);
  const notesOnly = JSON.stringify([finding({ path: null })]);
  assert.equal(cli(["--fail-on-fix"], notesOnly).status, 0);
});

test("bad input and a bad commit exit 1", () => {
  assert.equal(cli([], "not json").status, 1);
  assert.equal(cli([], JSON.stringify([finding({ cost: "x" })])).status, 1);
  assert.equal(cli(["--repo", repo.dir, "--commit", "nope"], "[]").status, 1);
  assert.equal(cli(["--commit", "HEAD"], "[]").status, 1);
});
