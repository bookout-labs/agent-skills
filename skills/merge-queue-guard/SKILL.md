---
name: merge-queue-guard
description: Classify CI failures and merge-queue ejections, recover confirmed unrelated flakes once per PR head, and surface recurring flakes for front-of-queue fixes. Use on a CI or merge-queue wake or for a manual evaluation.
---

Run once per wake or manual request. Point every coordinator at the same `flake-ledger.json` on a shared filesystem. The directory must already exist.

Check that the wake still applies to the current open PR and that the required merge queue is in use. Skip healthy queued PRs. Read the current head, base, merge state, and changed paths.

```sh
gh pr view "$PR" --repo "$REPO" --json state,isDraft,baseRefName,headRefOid,mergeable,mergeStateStatus
gh pr diff "$PR" --repo "$REPO" --name-only
```

Set `HEAD_SHA` to `headRefOid`, `TOUCHED` to comma-delimited changed paths, and `FAILING` to a CSV of stable test IDs or a JSON array of objects with `testId`, `file`, and `checkName`. Pass `[]` if any failed check cannot be attributed to a test. Build it with `node scripts/ci-failures.ts --repo "$REPO" --run-id "$RUN_ID" --format guard`, which reads the run's JUnit artifacts plus a bounded window of `gh run view --log-failed` for every failed job those reports do not cover, and prints `[]` when a failed check names no test or a JUnit report is unreadable. `--format markdown` prints the same failures, with up to 14 lines each, as the opening of a fix brief. Set `GUARD` to this skill's `scripts/mq-guard.mjs` and `LEDGER` to the shared ledger path.

```sh
node "$GUARD" evaluate --ledger "$LEDGER" --repo "$REPO" --pr "$PR" --sha "$HEAD_SHA" \
  --touched "$TOUCHED" --failing "$FAILING" --mergeable "$MERGEABLE" --merge-state "$MERGE_STATE" --json
node "$GUARD" record-flake --ledger "$LEDGER" --repo "$REPO" --pr "$PR" --sha "$HEAD_SHA" \
  --test "$TEST" --file "$TEST_FILE" --check "$CHECK" --known --json
node "$GUARD" escalations --ledger "$LEDGER" --repo "$REPO" --hours 24 --json
node "$GUARD" resolve-flake --ledger "$LEDGER" --repo "$REPO" --test "$TEST" --json
```

- Add `--apply` to execute the planned recovery. Use `--record-flake` to save a suspect sighting for review, including during a dry run. Use `record-flake --known` for a reviewed test or repeat `evaluate --known-flake "$TEST"` to confirm specific IDs for this wake.
- Add `--sync-behind` only on request or when branch policy requires an update. A successful sync changes the head, so use fresh CI evidence and the new head in the next evaluation.
- Route each `ESCALATE_FRONT_OF_QUEUE` test to the front of the coordinator's fix queue. Resolve its ledger entry when the fix merges. Route `already_retried_escalate` for PR investigation.
- A retry is reserved before the GitHub request. If GitHub returns an error, check the live PR before deciding how to recover. Retry receipts survive seven-day sighting retention. If a killed writer leaves a ledger lock, verify that no writer is active before clearing it.
