---
name: prose-audit
description: "Audit all unstructured agent-facing prose in a repo (AGENTS.md, CLAUDE.md, skills, rules, architecture/spec docs), replace mechanically enforceable claims with types, lints, and tests, run a pre-registered 3x3 blinded ablation eval, and delete every doc or rule that fails to earn its context window. Use for /prose-audit, periodic doc hygiene, or shrinking agent instructions."
---

# Prose Audit & Blinded Ablation

Audit all unstructured agent-facing text in the repository, move enforceable rules into executable checks, and prove empirically which remaining prose earns its context window.

## 1. Inventory & Classify (Read-Only)

Scan all agent-facing text (`AGENTS.md`, `CLAUDE.md`, `README.md`, `.claude/`, `.agents/`, `.cursor/`, `docs/**/*.md`, and any repo skill/rule/spec markdown). Record exact file count, byte size, line count, and references from tests/scripts/workflows.

Classify every file and every rule/claim into one of three buckets:
1. **Restates code or types -> Delete:** already encoded in source, schema, types, or existing checks.
2. **Mechanically enforceable -> Enforce, then delete:** move into an existing linter, compiler option, typed API, database constraint, or test (never add redundant CI jobs, hooks, or process machinery), then delete the prose.
3. **Irreducible judgment call -> Keep candidate:** concise domain/product rule automated checks cannot catch. Only candidates proceed to Step 3.

Keep human-facing visual assets or live external references clearly separated from agent instructions before deleting anything.

## 2. Enforce & Draft Candidate Conditions

- Implement mechanical enforcements in the repo's existing check suite first (types, lints, DB constraints, hermetic tests).
- Delete obvious dead prose (stale/retired systems, one-off verification receipts, code restatements).
- Prepare three clean commits (or worktree snapshots) that differ **only** in the agent-facing text under test:
  - **A (Full):** current instructions, skills, and docs.
  - **B (Domain-only):** pruned root + concise domain-only guidance (no restatements, no skills).
  - **C (Minimal root):** minimal root instructions only (irreducible repo-wide guardrails; 0 skills, 0 extra docs).

## 3. Pre-Registered Blinded Ablation Eval

Lock the protocol **before** running any replicate:
- **Tasks:** pick 1–2 representative real tasks from the repo with objective automated probe tests and a concrete numeric rubric (e.g., 0–20).
- **Pre-registered prune rule:** drop the larger text set unless its median score beats the smaller set by at least **+2 points** (and does not regress automated probe pass rate).
- **Replicates:** run **3 fresh isolated replicates per condition** (9 runs per task) on clean worktrees differing only in A / B / C.
- **Leak audit:** inspect every replicate's tool transcript to record which doc/skill files were actually opened vs untouched in context, and confirm zero cross-condition leakage.
- **Blinded grading:** strip branch names, commit SHAs, commit messages, and condition labels; grade anonymized diffs + built artifacts + automated probe results with a separate cross-family judge model using the locked rubric.

## 4. Scorecard & Prune

Report:
- Per-condition median/min/max scores, probe pass rates, and byte/token footprint.
- Which docs and skills were never opened across all replicates.
- Concrete examples where extra prose helped vs hurt (distraction, over-engineering, stale claims).

Apply the pre-registered prune rule without rationalization:
- Delete every doc, section, and skill that fails the cut.
- Turn any recurring failure mode observed in the eval into a **test, type, constraint, or lint** — never new prose.
