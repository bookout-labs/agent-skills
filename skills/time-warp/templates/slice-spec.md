# Slice · {{fill: the exact title in plan.json}}

## Gate 1 Proof

- drawing: {{fill: drawing folder, relative to the checkout}}
- approved_drawing_sha: {{fill: 40-hex commit the owner approved}}
- human_approval_ref: {{fill: the owner's words, with where and when}}
- keep_or_drop_approved: {{fill: yes, with the reference}}
- board: {{fill: Progress Board directory, or omit if headless}}
- gate1_receipt: {{fill: the GATE1 PASS line from check-gate1 --at the approved commit --board <board-dir>}}

Before any edit, run `tw check-proof <this file>`, where `tw` is the command the shared worker brief gives. If it does not exit 0, change nothing and report its last line: `BLOCKED: Gate 1 unverified`.

## Build

- Branch and base: {{fill: lane branch and the commit it starts from}}
- Not in this slice: {{fill: adjacent work to leave alone}}

Read the whole approved drawing folder and the shared worker brief first. plan.json at the approved commit gives this slice its steps, its files and what it waits for. Write only those files.

## Acceptance

Whoever writes these follows three rules. State the exact values that tell a right result from a wrong one: the literal, the fixture value, the boundary. Never dictate a code edit, an expression or a function to write. Cite a file for every fact that comes from outside this checkout, or ask.

- {{fill: step ID, then one observable result with its exact values and the check that shows it}}

## Report

Give the branch and head, the steps implemented, the files changed, and each acceptance line's check with its result. List open risks against their step. If an undrawn choice blocks part of the slice, name that part and finish the rest.
