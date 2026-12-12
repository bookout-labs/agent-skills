# One example from decision to release

The owner asks for a weekly coverage screen. “Include our shared account. When I switch weeks, keep showing the week I picked.”

A demo with just two personal accounts looks right even if the implementation drops every shared account. Adding one shared account makes that mistake visible. Giving the two weeks different counts also reveals a late response that overwrites the new week.

## What the owner sees

> This week, 3 of 3 accounts are covered. Next week, 1 of 3 is covered. Switch to next week while this week is loading. Next week stays on screen, even when the first request finishes late.

Show these same values in the picture. On a change from “personal accounts only” to “include shared,” update the ruling, both denominators in the picture, the flow and the fixture assertions together. A fresh person should be able to calculate the numbers from the fixture.

## How to split the work

The read service owns the account list and its tests. The screen owns selection, rendering and its tests. Both can start when they agree on the week, the three account IDs, their coverage values and a non-writing refusal for an unauthorized viewer. If the screen imports an unpublished type from the service, declare that producer slice as a prerequisite instead. Use the real service when integrating. A mock can reproduce a wrong assumption on both sides.

## Prediction and replay

The writer sees the approved drawing and fixture only. The final result is **next week selected, 1 of 3 covered, no saved records changed**. Working backward, that requires next week's result to survive a late response, a second selection while a request is pending and two deliberately different responses. Put the actions in execution order in the drawing and trace. The checker derives the counts and last visible week independently.

| Checkpoint | Step | Action | Expected |
| --- | --- | --- | --- |
| S01 | WC-1 | Open this week | Two personal accounts and one shared account give 3 of 3. |
| S02 | WC-2 | Refresh this week and hold the response. Select next week. | Next week appears with 1 of 3. |
| S03 | WC-2 | Release the held response. | Next week still shows 1 of 3. No record changes. |

A row ID such as `S03` in the **Checkpoint** column binds that case to the same trace row and its step IDs. The two cases for WC-2 need separate observations. Older descriptive checkpoint labels require step coverage only. For an exact value, add a `Preview text` column. Enter `1 of 3` on S03 and leave the other cells empty. Put `<span data-checkpoint="S03">1 of 3</span>` in the page. Use a plain text span with that single attribute. Gate 1 compares the static text. Gate 2 requires the same phrase in the matching prediction's Result or Effects. Check the rendered page and the real app separately.

Other drawn steps appear as coverage notes. Check their focused tests or state the gap.

A trace row for S03 would read as follows.

```md
## Row S03 · The earlier response arrives last

- **Drawing** WC-2
- **Inputs** next week selected, this week's held response with three covered accounts
- **Result** selection remains next week, coverage remains 1 of 3
- **Saved fields** None
- **Effects** the week label and count agree, no writes
- **Next** end
- **Gap** This is the terminal observation. No later row depends on it.
- **Check** agree
```

The runner controls response order through the test harness. Avoid timing guesses. Suppose S01 counted only two accounts. In isolation, inject the correct three-account response if S01's approved stand-in allows it. Continue to S03. If the late response replaces the screen, record both discrepancies, whether inputs differed and the evidence. Reproduce the second independently before assigning its cause. Without an authorized stand-in, mark dependent rows `not-exercised` and explain why.

## Commands for the runner

Use absolute paths for the skill script and private artifacts. Set `TW` to the script, `D` to the drawing directory, `A` to the approved full SHA, `T` to the settled trace file and `R` to a new private log path. Run from the candidate checkout.

```sh
node "$TW" check-trace "$T" --drawing "$D" --at "$A" --start-log "$R"
# Run the scenario. Fill the new log with actual observations and evidence.
node "$TW" check-trace "$T" --drawing "$D" --at "$A" --run "$R"
```

After review, point `R` at a fresh path. Repeat the first command on the final head, restore the fixture, run the scenario again, fill the new log, then add `--unaided` to the second command. Keep the trace unchanged. An edited trace or a different head needs a new log. Run on a clean checkout with controlled dependencies. The check compares tracked state, the recorded commit, trace digest, order, statuses and evidence fields. It cannot inspect untracked build inputs or judge whether an observation is true.

## Release and handoff

- The coordinator keeps one PR. Where the installed bot tools apply, use the configured bot for the build PR. A local worker uses `GH_TOKEN="$(~/.claude/orchestrate/bin/bot-token.sh --repo <owner/repo>)"` for the relevant GitHub command. For a cloud worker, the coordinator opens the PR from the worker's branch. Follow the repository's delivery rules.
- After the owner's explicit authorization, compare the PR head again. Use `node ~/.claude/orchestrate/bin/approve.ts <pr> --repo <owner/repo> --builder <model> --reviewer <model> --head <sha>` for the pinned review receipt. Use the merge queue and `merge-queue-guard` on check failure or ejection. Confirm the deployed revision and perform the agreed read-only check. Report a queued or merged release as such until verified.
- For a takeover give the outcome, drawing path, full approval SHA and source, board folder and port, lane starts and heads, integration head, last check results, open questions, missing proof and next independent action. Reopen the board and verify Git and the owner's actual words. Recheck the committed drawing without recreating resolved cards. Recheck the latest evidence at the head it describes. Reuse unaffected work.
- For a short retrospective, record when work started and finished, time waiting for the owner, which distinct faults the first pass revealed and which surfaced only later. If an escaped defect shares a pattern, improve the smallest relevant fixture or check.
