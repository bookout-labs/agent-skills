---
name: factory-scorecard
description: Run or schedule the weekly AI Factory Friction Audit and prepare three priority Batch Review decisions from merged PRs, CI failures, merge-queue ledgers and handoffs.
---

# Weekly AI Factory Scorecard

Keep each run under `scorecard.outDir` from `~/.config/agent-tools.json` (or `$AGENT_TOOLS_CONFIG`; default `<privateRoot>/factory-scorecard`, i.e. `~/private-work/factory-scorecard/`) and keep the skill directory synthetic. `factory-doctor.ts` takes its default repo and App slug from `defaultRepo` and `appSlug` there, or `--repo` / `--app-slug`. Set the source variables to the repositories and private paths for the project.

```bash
skill="$HOME/.agents/skills/factory-scorecard"
private="$HOME/private-work/factory-scorecard"   # match scorecard.outDir
sources=(--repos "$SCORECARD_REPOS" --handoffs-dir "$SCORECARD_HANDOFFS" --ledgers "$SCORECARD_LEDGERS" --doctor-repos "$SCORECARD_DOCTOR_REPOS")
```

The summary also carries all-model spend (`scripts/spend-ledger.ts`, priced from `~/.claude/orchestrate/bin/model-rates.json`; unknown prices stay unpriced), review receipts, test-strength runs and repository settings (`scripts/factory-doctor.ts`). Both scripts run alone with `--help`.

## Sunday 22:00 local time

Run once from the owner's macOS GUI session with authenticated `gh`.

```bash
/opt/homebrew/bin/node "$skill/scripts/scorecard-service.mjs" start --out-dir "$private" "${sources[@]}"
```

Use the same arguments with `restart` to change sources or schedule, and use `status` or `stop` to manage the launch agent. For a Monday-ready notice, append `--notify --coordinator-thread-file "$private/coordinator-thread"` and keep the active T3 thread token on line 1.

## Manual audit

```bash
/opt/homebrew/bin/node "$skill/scripts/generate-scorecard.mjs" --out-dir "$private" "${sources[@]}"
```

Use `--now` for a historical cutoff. The first-pass percentage uses final check results and changes-requested reviews because reruns can replace earlier check results.

## Monday Batch Review

Read the dated Markdown summary and copy the matching `data.json` into a private per-week review directory. Use the date on the summary as `audit_date` to keep decisions tied to their dataset.

```bash
review="$private/review-$audit_date"
(umask 077; mkdir -p "$review")
test -f "$review/data.json" || install -m 600 "$private/data.json" "$review/data.json"
PORT=4739 REVIEW_DATA_FILE="$review/data.json" REVIEW_RECEIPT_FILE="$review/receipt.json" \
  REVIEW_COORDINATOR_THREAD_FILE="$private/coordinator-thread" REVIEW_T3_CLI="$HOME/.local/bin/t3" \
  /opt/homebrew/bin/node "$HOME/.agents/skills/batch-review/templates/server.mjs"
```

Open the loopback URL and follow [Batch Review](../batch-review/SKILL.md) to collect Approve, Hold or Deny decisions.
