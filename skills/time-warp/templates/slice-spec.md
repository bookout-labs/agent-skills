# Slice · {{fill: the exact title in plan.json}}

## Gate 1 Proof

- drawing: {{fill: drawing folder, relative to the checkout}}
- approved_drawing_sha: {{fill: 40-hex commit the owner approved}}
- human_approval_ref: {{fill: the owner's words, with where and when}}
- keep_or_drop_approved: {{fill: yes, with the reference}}
- board: {{fill: Progress Board directory, or omit if headless}}
- gate1_receipt: {{fill: the GATE1 PASS line from check-gate1 --at the approved commit --board <board-dir>}}

Before editing, run `tw check-proof <this file>` from the lane checkout using the command in the shared brief. Repeat each `--repo <label>=<checkout>` mapping the designer used for other repositories. If the check fails, change nothing and report `BLOCKED: Gate 1 unverified` with the reason.

The coordinator verifies the owner's words at the source. The tool checks the recorded reference is present and replays the plan and probes against Git. A passing line alone cannot grant approval.

## Build

- Branch and base: {{fill: lane branch and the commit it starts from}}
- Not in this slice: {{fill: adjacent work to leave alone}}

Read the shared brief and the drawing at the approved commit. Compare the lane, steps and files printed by the check with your assignment. If they disagree, resolve the mismatch with the coordinator before editing. Write only those files. Check `plan.json` for prerequisites and confirm each required producer commit is in your branch before relying on it.

## Acceptance

Whoever writes these follows three rules. State the exact values that tell a right result from a wrong one: the literal, the fixture value, the boundary. Never dictate a code edit, an expression or a function to write. Cite a file for every fact that comes from outside this checkout, or ask.

- {{fill: step ID, then one observable result with its exact values and the check that shows it}}

## Report

Give the branch and head, the steps implemented, the files changed, and each acceptance line's check with its result. List open risks against their step. If an undrawn choice blocks part of the slice, name that part and finish the rest.
