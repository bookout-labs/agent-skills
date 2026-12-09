import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { approve, family, receipt, Refusal, type GhRunner } from "./approve.ts";

const here = dirname(fileURLToPath(import.meta.url));
const HEAD = "0123456789abcdef0123456789abcdef01234567";

function fakeGh({
  head = HEAD,
  state = "OPEN",
  review,
}: { head?: string; state?: string; review?: Record<string, unknown> } = {}) {
  const calls: string[][] = [];
  const gh: GhRunner = (args) => {
    calls.push(args);
    if (args[0] === "repo") return "example-org/example-repo\n";
    if (args[0] === "pr") return JSON.stringify({ headRefOid: head, state });
    if (args[0] === "api") {
      return JSON.stringify(review ?? { state: "APPROVED", commit_id: head, html_url: "https://x/1" });
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, calls, log: () => {} };
}

test("family inference by normalized prefix", () => {
  const cases = {
    claude: ["claude-opus-5-5", "Opus-5.5", "sonnet-5-5", "fable-5-2", "haiku", "anthropic/claude-opus-5-5"],
    codex: ["gpt-6.2-sol-high", "gpt5", "codex", "sol", "astra-1", "terra", "o1", "o3-mini", "o4"],
    gemini: ["gemini-4-neon", "neon", "carbon", "hydrogen-2"],
    grok: ["grok-4.7", "grok-4.7-build-fast"],
    unknown: ["llama-4", "", "o2", "solar", "gp"],
  };
  for (const [want, models] of Object.entries(cases)) {
    for (const m of models) assert.equal(family(m), want, m);
  }
});

test("cross-family pair approves without a reason", () => {
  const f = fakeGh();
  const out = approve(["42", "--builder", "gpt-6.2-sol-high", "--reviewer", "claude-opus-5-5"], f);
  assert.equal(out.submitted, true);
  assert.match(out.body, /cross_family=yes reason=none/);
});

test("same-family pair is refused without a reason, allowed with one", () => {
  const argv = ["42", "--builder", "claude-opus-5-5", "--reviewer", "sonnet-5-5"];
  const f = fakeGh();
  assert.throws(() => approve(argv, f), (e: unknown) => e instanceof Refusal && /same family \(claude\)/.test(e.message));
  assert.equal(f.calls.length, 0, "refusal happens before any gh call");
  assert.throws(() => approve([...argv, "--reason", "   "], fakeGh()), Refusal);
  const out = approve([...argv, "--reason", "no codex slot free"], fakeGh());
  assert.match(out.body, /cross_family=no reason="no codex slot free"/);
});

test("unknown family is refused without a reason", () => {
  assert.throws(() => approve(["1", "--builder", "llama-4", "--reviewer", "gpt-6"], fakeGh()), /unknown model family/);
});

test("--builder and --reviewer reject whitespace, newlines, and parentheses", () => {
  for (const bad of ["Claude Opus 5.5", "opus\nfake", "opus(claude)", "gemini 4"]) {
    assert.throws(() => approve(["1", "--builder", bad, "--reviewer", "gpt-6"], fakeGh()), Refusal, bad);
    assert.throws(() => approve(["1", "--builder", "gpt-6", "--reviewer", bad], fakeGh()), Refusal, bad);
  }
});

test("--repo rejects dot path segments", () => {
  for (const bad of ["../foo", "foo/..", "./foo", "foo/."]) {
    assert.throws(
      () => approve(["1", "--repo", bad, "--builder", "gpt-6", "--reviewer", "opus"], fakeGh()),
      Refusal,
      bad,
    );
  }
});

test("--head mismatch is refused and nothing is posted", () => {
  const f = fakeGh();
  assert.throws(
    () => approve(["7", "--builder", "gpt-6", "--reviewer", "opus", "--head", "deadbee"], f),
    (e: unknown) => e instanceof Refusal && /not the reviewed deadbee/.test(e.message),
  );
  assert.ok(!f.calls.some((c) => c[0] === "api"));
});

test("--head matches by prefix or full sha, case-insensitive", () => {
  for (const head of [HEAD.slice(0, 7), HEAD, HEAD.toUpperCase()]) {
    const out = approve(["7", "--builder", "gpt-6", "--reviewer", "opus", "--head", head], fakeGh());
    assert.equal(out.head, HEAD);
  }
});

test("a closed PR is refused", () => {
  assert.throws(
    () => approve(["7", "--builder", "gpt-6", "--reviewer", "opus"], fakeGh({ state: "MERGED" })),
    /MERGED, not OPEN/,
  );
});

test("receipt is one machine-parseable line", () => {
  const line = receipt({
    head: HEAD,
    builder: "gpt-6.2-sol-high",
    reviewer: "claude-opus-5-5",
    families: { builder: "codex", reviewer: "claude", cross: true, reason: "" },
  });
  assert.equal(
    line,
    `Review-Receipt: head=${HEAD} builder=gpt-6.2-sol-high(codex) reviewer=claude-opus-5-5(claude) cross_family=yes reason=none`,
  );
  const quoted = receipt({
    head: HEAD,
    builder: "opus",
    reviewer: "sonnet",
    families: { builder: "claude", reviewer: "claude", cross: false, reason: 'a "b"\nc' },
  });
  assert.ok(!quoted.includes("\n"));
  assert.match(quoted, /reason="a \\"b\\"\\nc"$/);
  const re =
    /^Review-Receipt: head=([0-9a-f]{40}) builder=(\S+)\((\w+)\) reviewer=(\S+)\((\w+)\) cross_family=(yes|no) reason=(none|".*")$/;
  assert.match(line, re);
  assert.match(quoted, re);
});

test("submit posts APPROVE on the exact commit with the receipt body", () => {
  const f = fakeGh();
  const out = approve(["42", "--repo", "o/r", "--builder", "gpt-6", "--reviewer", "opus", "--note", "CI green"], f);
  const api = f.calls.find((c) => c[0] === "api")!;
  assert.deepEqual(api.slice(0, 8), [
    "api",
    "-X",
    "POST",
    "repos/o/r/pulls/42/reviews",
    "-f",
    `commit_id=${HEAD}`,
    "-f",
    "event=APPROVE",
  ]);
  assert.equal(api[9], `body=${out.body}`);
  assert.match(out.body, /^Approved at [0-9a-f]{40}\.\nCI green\n\nReview-Receipt: /);
  assert.ok(!f.calls.some((c) => c[0] === "repo"), "explicit --repo skips repo lookup");
});

test("a review GitHub recorded on another commit is reported as a failure", () => {
  const f = fakeGh({ review: { state: "APPROVED", commit_id: "f".repeat(40) } });
  assert.throws(() => approve(["42", "--builder", "gpt-6", "--reviewer", "opus"], f), /expected APPROVED at/);
});

test("--dry-run reads the PR but posts nothing", () => {
  const f = fakeGh();
  const logs: string[] = [];
  const out = approve(["42", "--builder", "gpt-6", "--reviewer", "opus", "--dry-run"], {
    ...f,
    log: (m) => logs.push(m),
  });
  assert.equal(out.submitted, false);
  assert.ok(!f.calls.some((c) => c[0] === "api"));
  assert.ok(f.calls.some((c) => c[0] === "pr"));
  assert.match(logs.join("\n"), /dry run: would approve example-org\/example-repo#42/);
});

test("argument errors are refusals", () => {
  for (const argv of [
    [],
    ["42"],
    ["42", "--builder", "opus"],
    ["42", "--builder", "opus", "--reviewer", "gpt", "--head", "xyz"],
    ["42", "--bogus"],
    ["42", "--builder"],
  ]) {
    assert.throws(() => approve(argv, fakeGh()), Refusal, JSON.stringify(argv));
  }
});

test("CLI exits 2 on a refusal before touching gh", () => {
  const r = spawnSync(process.execPath, [join(here, "approve.ts"), "42", "--builder", "opus", "--reviewer", "sonnet"], {
    encoding: "utf8",
    env: { ...process.env, PATH: "" },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^approve: .*same family/);
});

test("bot-token.sh rejects bad input with a concise stderr error and no stdout", () => {
  for (const bad of ["not a repo", "../foo", "foo/.."]) {
    const r = spawnSync(join(here, "bot-token.sh"), ["--repo", bad], { encoding: "utf8" });
    assert.equal(r.status, 1, bad);
    assert.equal(r.stdout, "", bad);
    assert.match(r.stderr, /^bot-token: repo must be OWNER\/NAME/, bad);
  }
  const dir = mkdtempSync(join(tmpdir(), "bot-token-"));
  const withRepo = join(dir, "with-repo.json");
  const noRepo = join(dir, "no-repo.json");
  writeFileSync(withRepo, JSON.stringify({ defaultRepo: "example-org/example-repo" }));
  writeFileSync(noRepo, JSON.stringify({}));
  const unset = spawnSync(join(here, "bot-token.sh"), [], {
    encoding: "utf8",
    env: { ...process.env, AGENT_TOOLS_CONFIG: noRepo },
  });
  assert.equal(unset.status, 1);
  assert.equal(unset.stdout, "");
  assert.match(unset.stderr, /^bot-token: no default repo configured; pass --repo/);
  const missing = spawnSync(join(here, "bot-token.sh"), [], {
    encoding: "utf8",
    env: { ...process.env, AGENT_TOOLS_CONFIG: withRepo, AGENT_BOT_APP_ID: "1", AGENT_BOT_KEY_PATH: "/nonexistent.pem" },
  });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /App key not readable/);
  assert.doesNotThrow(() => execFileSync("bash", ["-n", join(here, "bot-token.sh")]));
});
