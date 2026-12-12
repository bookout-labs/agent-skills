# Fix brief · {{fill: batch}}

- round: 1
- candidate: {{fill: 40-hex integration head the fixes start from}}
- review: {{fill: path to the review that passed check-review}}

FORBIDDEN: no new saved field, flag, guard, retry or halt that the approved drawing does not name. If a fix needs one, stop that fix and add the decision to the question list.

Copy the reviewed candidate and every labelled line exactly, including its location, title and drawn ID. Use the full drawing commit from the owner's approval for `--at`. Run `tw check-fix <this file> --review <review> --drawing <drawing> --at <approved-sha>` before dispatch. Start the fix branch at the reviewed candidate. If its head differs before the first edit, report the mismatch.

## Fixes

For each fix, reproduce the failure on the candidate, then prove the same case passes after the change. Group findings with a shared cause into one correction and keep each ID.

- {{fill: F01 · code · path / likelihood / cost -> fix · drawn: step}}

## Carried, not built

Carry every note. A note never starts a fix. If none remain, remove the example line below.

- {{fill: F02 · trace · path / likelihood / cost -> note}}

## Report

Give the fix branch and head. For each ID include the proof command, its before and after results and any unverified behavior. Confirm that the changes stay within the approved drawing.
