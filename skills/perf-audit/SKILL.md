---
name: perf-audit
description: "Run deterministic Worker bundle, test shard, route driver-call, payload, and PostgreSQL EXPLAIN (ANALYZE, BUFFERS) budgets against a repository. Use for /perf-audit, performance regression checks, and automatic build-time budget wiring."
---

# Performance Audit

Run the deterministic performance runner on local source with Node 20+. Use `--mode fast` after every build, `--mode routes --diff <ref>` on database/route changes, and `--mode full` for deep audits. Keep private measurements out of public repositories.

## Run the runner

Use the repository's synced copy (`scripts/perf-probe/perf-probe.mjs`) when available, or copy [the portable runner](templates/perf-probe.mjs) and start from [the example budgets](templates/budgets.example.json).

```sh
node templates/perf-probe.mjs --dir <repo> --self-test
node templates/perf-probe.mjs --dir <repo> --mode fast --out <report.json> --markdown <summary.md>
node templates/perf-probe.mjs --dir <repo> --mode routes --diff origin/main --out <report.json>
node templates/perf-probe.mjs --dir <repo> --mode routes --changed --groups deals,home
node templates/perf-probe.mjs --dir <repo> --mode full --write-baseline <baseline.json>
node templates/perf-probe.mjs --dir <repo> --mode full --baseline <baseline.json>
```

- `--mode fast` runs `bundle` and `shards` (seconds, no database). Reuse the normal build output (`dist/`) rather than triggering a second build.
- `--mode routes` runs `routes` and `plans` against a disposable local PostgreSQL database with representative synthetic data. With `--diff <ref>` or `--changed`, it checks changed files against `routes.sharedWatchPaths` and each group's `watchPaths`, skipping database boot immediately (`skipped: true`, exit `0`) when no watched files changed.
- `--mode full` runs `bundle`, `shards`, `routes`, `plans`, and optional `static` (`code-probe.mjs` probes `P15,P16,P22` when configured).
- `--checks <csv>` runs an explicit subset (`bundle,shards,routes,plans,static`). `--groups <csv>` narrows route groups.
- Exit codes: `0` pass, `1` budget or regression failure, `2` config, adapter, or invocation error.

## Automatic build wiring (high impact, low waste)

Wire the runner where it catches regressions early without slowing down routine edits:

1. **Every PR & main static check (~1–2s, no DB):** run `--self-test`, then `--mode fast` right after the normal build (reusing `dist/`), writing `--markdown` into the job summary.
2. **Database/route PRs & main push (~8–15s, reuses running CI DB):** run `--mode routes --diff "$BASE_SHA"` on PRs (ensure `$BASE_SHA` is fetched; non-matching PRs skip in `<0.1s`) and full `--mode routes` on `push` / `merge_group`.
3. **Large-plan integration & Foreman Verify (once per batch, never per slice):** invoke `perf:fast` and `perf:routes -- --diff origin/main` in the repo's `verify_skill` (e.g. `.claude/skills/verify-engine/SKILL.md`) and at Time-Warp Gate 3 on the integrated candidate before review.

## Synthetic route adapter contract

Point `routes.command` in `<repo>/.perf-audit.json` at a local adapter invoked with `--groups <csv>` that prints `{ "<group>": { "<route>": { status, driverCalls, rawBytes, gzipBytes, plans: [...] } } }` on stdout.

- Measure through real mounted route handlers and capture `EXPLAIN (ANALYZE, BUFFERS, SETTINGS, FORMAT JSON)` inside the real transaction context (leave database-level `jit = on` on the throwaway DB so dropping a scoped `SET LOCAL jit = off` fails loudly).
- Gate only on deterministic metrics (`status`, `driverCalls`, `rawBytes`/`gzipBytes`, `jitFunctions`, `sharedHitBlocks + sharedReadBlocks`, nested subplan `Actual Loops`) — never fail CI on wall-clock timing noise.
- Emit only route labels, counts, and opaque SQL fingerprints — strip all bind values and private literals.
- Pin the Node release when comparing gzip sizes so the bundled `zlib` version stays constant.

## Verification checklist

- [ ] `--self-test` exits `0` on Node 20+ with zero database or network access.
- [ ] `--mode fast` passes on the real build artifact and fails when minification is disabled or bundle size exceeds ceiling.
- [ ] `--mode routes --diff HEAD` skips the database adapter immediately.
- [ ] At least two live reverted mutations fail loudly (e.g. dropping `SET LOCAL jit = off` breaches `requireJitOff`; adding a redundant query breaches `maxDriverCalls`).
- [ ] `--write-baseline` followed by `--baseline` passes a clean round trip, and report outputs contain zero bind values or private data.
