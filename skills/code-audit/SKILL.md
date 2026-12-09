---
name: code-audit
description: "Run a read-only static audit of code craft, architecture, security, reliability and testing with 22 deterministic probes. Use for a repository audit, PR blast radius, or a fingerprinted ratchet."
---

# Code Audit

Run the probe on local source with Node 20+. Use a full audit for a repository inventory and a diff audit when reviewing a change. Use [app-audit](../app-audit/SKILL.md) for live views, browser journeys and spatial evidence.

## Run the probe

Run these commands from the skill directory. Keep reports and baselines private until reviewed.

```sh
node templates/code-probe.mjs --dir <repo> --all --out <report.json>
node templates/code-probe.mjs --dir <repo> --diff <ref> --out <report.json>
node templates/code-probe.mjs --dir <repo> --changed --out <report.json>
node templates/code-probe.mjs --dir <repo> --write-baseline <baseline.json>
node templates/code-probe.mjs --dir <repo> --baseline <baseline.json> --out <report.json>
node templates/code-probe.mjs --self-test --dir <repo>
```

`--diff` compares the working tree with the named commit. `--changed` compares with HEAD and includes untracked, non-ignored files. Both use repository-wide context and limit findings to changed files and findings with related evidence in those files. Review the blast radius against the task scope. Set `scopePaths` to make that comparison explicit.

`--probes P04,P13` narrows a run. Use `--feature-map <file>` to provide an alternate Feature Map. Use `--out` to save the JSON or read it on stdout. Exit codes are 0 for a clean run, 1 for findings and 2 for a scan or invocation error. With `--baseline`, only new findings affect the exit code. Regenerate a baseline after reviewing the change to what it accepts.

The probe loads `oxc-parser` from the target repository when available. Self-tests exercise the tokenizer and also exercise Oxc when the target has a usable local installation. Review parser warnings before weighing findings.

## Probe catalog

[The rubric](templates/rubric.json) defines thresholds, severities, score deductions, caps and the default conventions.

| ID | Evidence |
| --- | --- |
| P01 | Function nesting and cognitive complexity |
| P02 | Pass-through exports and wrapper sprawl |
| P03 | Retry bounds, delay and jitter |
| P04 | Idempotency on write routes and mutating clients |
| P05 | Hardwired I/O and clocks in domain code |
| P06 | Repeated contracts across packages |
| P07 | Unreferenced canonical tables and columns |
| P08 | Low-signal tests, unreferenced CSS and commented code |
| P09 | Overlapping dependency operations and workspace version skew |
| P10 | Coupled state and linked TLA+ models |
| P11 | Stale documentation references and repeated schema prose |
| P12 | Feature Map coverage against routes, tables and tests |
| P13 | Route authorization and tenant or portal row boundaries |
| P14 | Swallowed errors and unchecked fetch responses |
| P15 | Unbounded queries, queries in loops and fetch cancellation |
| P16 | Atomic writes and external I/O inside transactions |
| P17 | Unvalidated request data and direct JSON casts |
| P18 | DOM sinks, server HTML interpolation, dynamic SQL and private literals |
| P19 | Ambiguous calendar dates and floating-point money |
| P20 | Test clocks, randomness, fixed ports and Chromium launch |
| P21 | Model bounds, validated output, guarded sends and inbound deduplication |
| P22 | Locking migrations and heavy eager client imports |

## Calibrate with repository conventions

Use `<repo>/.code-audit.json` or choose an alternate file with `--config <file>`. Start from the relevant keys in [the rubric](templates/rubric.json). Array overrides replace the named default. Object overrides merge by key.

```json
{
  "scopePaths": ["engine/orders/**", "app/orders/**"],
  "subsystems": { "orders": ["engine/orders/**", "app/orders/**"] },
  "probes": {
    "P01": { "thresholds": { "maxDepth": 4 } },
    "P22": { "ignore": ["app/diagram-host.ts"] }
  }
}
```

Give Feature Map entries unique `id` values and use `routes`, `tables` and `tests` arrays. A route can include its HTTP method or `PAGE`. Test entries accept repository paths or globs. When the report includes a feature map warning, use the discovered inventory to review coverage.

Weigh each finding against the source before triage. Record one line in the form `path / likelihood / cost -> fix or note`. Trace middleware, validation, transaction ownership and query bounds across calls where necessary. Keep unsupported or low-cost findings as notes. Use the common contract and inventories in the JSON report when handing evidence to the Audit Board.

## Verification checklist

- [ ] `--self-test` passes all 22 probes in the tokenizer and Oxc modes.
- [ ] The report names the parser, starts from the intended Git ref and includes the intended scope.
- [ ] Review severity caps, parser warnings and representative findings against source.
- [ ] Confirm a baseline round trip suppresses the same fingerprints and returns exit 0.
- [ ] Check artifacts for private paths and identifiers before sharing.
