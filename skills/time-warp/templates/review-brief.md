# Whole-design review · {{fill: batch}}

You are fresh to this batch. Read the shared worker brief first.

- candidate: {{fill: 40-hex integrated head}}
- drawing_sha: {{fill: 40-hex approved drawing}}
- diff_base: {{fill: 40-hex, from `git merge-base <default branch> <candidate>`}}
- Read: the drawing folder, the original brief, the expected trace, the run log, the check results and the question list.

CI is green at this commit; do not rerun the full CI suite.

Review `diff_base..candidate` against the drawing, one stage at a time. Trace every failed check and trace row to its cause: the code, the trace, the test rig, or a question the drawing does not answer. Compare the trace's final result with the original intent. A code finding cites a rule the drawing already states.

## Settled

- {{fill: one line per settled ruling or resolved finding, with its source. Disagreeing with one is a note.}}

## Report

Write your findings as JSON in the shape `~/.claude/orchestrate/bin/weigh-schema.json` gives, then weigh them with `node ~/.claude/orchestrate/bin/weigh.ts --input <findings.json> --repo . --commit <candidate>`.

Begin the report with these four lines, then paste its output. Put `F01 · <cause> ·` in front of each line it printed, and add `· drawn: <step>` after each fix. The cause is `code`, `trace`, `rig` or `question`. Only a `code` finding can be a fix, so mark any other cause `note`. `tw check-review <report>` must pass before you send it.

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
