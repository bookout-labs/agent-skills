# Fix brief · {{fill: batch}}

- round: 1
- candidate: {{fill: 40-hex integration head the fixes start from}}
- review: {{fill: path to the review that passed check-review}}

FORBIDDEN: no new saved field, flag, guard, retry or halt that the approved drawing does not name. If a fix needs one, stop that fix and add the decision to the question list.

`tw check-fix <this file> --review <review>` must pass before dispatch.

## Fixes

Copy each `-> fix` line from the review, unchanged.

- {{fill: F01 · code · path / likelihood / cost -> fix · drawn: step}}

## Carried, not built

Copy every other finding, unchanged. A note never starts a fix.

- {{fill: F02 · trace · path / likelihood / cost -> note}}

## Report

Give the fix branch and head, each fix's proof command with its result, and confirm that no undrawn field, flag, guard, retry or halt was added.
