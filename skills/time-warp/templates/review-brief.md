# Whole-design review · {{fill: batch}}

You are fresh to this batch. Read the shared worker brief first.

- candidate: {{fill: 40-hex integrated head}}
- drawing_sha: {{fill: 40-hex approved drawing}}
- diff_base: {{fill: 40-hex, from `git merge-base <default branch> <candidate>`}}
- Read: the drawing folder, the original brief, the expected trace, the run log, the check results and the question list.

Work at the candidate. Compare the drawing commit with the owner's approval and the candidate with the run log. Refresh the default branch reference before computing the merge base. Reuse passing checks only for this exact commit. Identify any missing checks.

Review the full `diff_base..candidate` against the approved drawing. Start with the owner's intended result. Pick the highest-risk handoff and follow one concrete value from input through saved state to the real consumer. Check the refusal or retry that could make a passing demo misleading.

Account for every failed or skipped row and each downstream result that relied on a stand-in. Distinguish a code defect from a wrong expectation, a broken test rig or a choice the drawing leaves open. For a code defect give a reproducible counterexample, its expected result and the step or ruling that decides it.

## Settled

- {{fill: one line per settled ruling or resolved finding, with its source. Disagreeing with one is a note.}}

## Report

Write your findings as JSON in the shape `~/.claude/orchestrate/bin/weigh-schema.json` gives, then weigh them with `node ~/.claude/orchestrate/bin/weigh.ts --input <findings.json> --repo . --commit <candidate>`.

Begin the report with the four fields below. Use `changes` if a code fix remains, otherwise `clean`. Label each weighed line with a unique ID and a cause (`code`, `trace`, `rig` or `question`). Keep its location and title. Only a `code` finding can be a fix. Cite its exact step ID from `flows.md` or ruling ID from `decisions.md`, such as `DN-1` or `D-1`. Route each other cause as a note. Keep the citation summary from the weigher.

Run `tw check-review <report> --drawing <drawing> --at <approved-sha> --repo .` in the candidate checkout. Use the full commit from the owner's approval for `--at`. Resolve any failures before delivery.

```text
- candidate: <commit>
- drawing_sha: <commit>
- diff_base: <commit>
- verdict: clean or changes

## Fix (dispatch)
- F01 · code · <inputs and state that reach it> / every run / lost work -> fix (src/save.ts:12 — <title>) · drawn: <step or ruling it restores>

## Notes (do not dispatch)
- F02 · trace · <path> / some runs / misleading text -> note (no location — <title>)
- F03 · question · <path> / only after a named unusual event / halted run -> note (src/show.ts:4 — <title>)
```

Add a `### F01` section only where a finding needs its evidence shown.
