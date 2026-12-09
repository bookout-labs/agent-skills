# Expected trace · {{fill: batch}}

- drawing_sha: {{fill: 40-hex approved commit}}
- scenario: {{fill: the synthetic issue, in one line}}
- fixture: {{fill: fixture version and starting state}}

Derive every row from the approved drawing alone. Write the final result first and work backward, then list the rows in run order. Keep shared setup under Fixture, once. Expect an exact value only where the drawing gives one. Otherwise state the type or the predicate. `tw check-trace` must pass before the run.

## Final result

{{fill: the terminal state, the visible artifacts and the proof it finished}}

## Fixture

{{fill: synthetic identities and starting records}}

## Row S01 · {{fill: step title}}

- **Drawing** {{fill: step IDs, with flows.md:line}}
- **Inputs** {{fill: values, types and identities this step reads}}
- **Result** {{fill: the result type and value, or the named refusal}}
- **Saved fields** {{fill: name, type and value or predicate, saying absent, null or empty. "None" if it writes nothing.}}
- **Effects** {{fill: what the next step or a person can observe. "None" if nothing.}}
- **Next** {{fill: the next row ID, or end}}
- **Stand-in** {{fill: the result, saved state and effects to put in place if this row fails. Use **Gap** instead when the drawing allows none, and name the rows it prevents.}}
- **Check** {{fill: the checker writes "agree" or "corrected: <what changed and the step that decides it>"}}

## Run log

The runner copies this table to its own log. Status is `pass`, `fail-first` (the inputs matched the trace), `fail-after-stand-in` (name the changed input) or `not-exercised`. `tw check-trace <trace> --run <log>` checks it, and `--unaided` checks the rerun.

| Row | Actual and evidence | Input differences | Status | Stand-in applied and what was left over |
| --- | --- | --- | --- | --- |
| S01 | {{fill: result, field or halt, with evidence}} | none | pass | none |
