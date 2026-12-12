# Expected trace · {{fill: batch}}

- drawing_sha: {{fill: 40-hex approved commit}}
- scenario: {{fill: the synthetic issue, in one line}}
- fixture: {{fill: fixture version and starting state}}

Use the approved drawing alone. Keep checkpoint IDs from verification.md as the corresponding row IDs, even when two checks cite the same step. Where a checkpoint specifies Preview text, include that exact phrase in Result or Effects. Write the final result first and work backward, then list the rows in run order. Keep shared setup under Fixture, once. Expect an exact value only where the drawing gives one. Otherwise state the type or the predicate. `tw check-trace` must pass before the run.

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

## Runner instructions

Freeze this file before the first observation. In the clean candidate checkout, use `tw check-trace <trace> --drawing <drawing> --at <approved> --start-log <new-log>` for a separate log. Never copy the results from a previous run. Complete the generated rows in order, keeping the header intact.

| Status | Actual and evidence | Input differences | Stand-in applied |
| --- | --- | --- | --- |
| pass | Observed result and evidence location | none, or describe changed input in a diagnostic run | none |
| fail-first | First discrepancy with matching inputs | none | What was substituted and any remaining difference, or gap |
| fail-after-stand-in | Failure after a substitution | Which earlier row changed which input | Substitution and any remaining difference, or gap |
| not-exercised | Why the row was unreachable | Missing prerequisite, or none | none |

On a gap, leave dependent rows unexercised. Continue independent rows. Check `--run <log>` instead of `--start-log`. Only the final rerun adds `--unaided` and requires pass, original inputs and no stand-ins on every row.
