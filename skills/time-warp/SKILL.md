---
name: time-warp
description: "Build a large plan as one batch from a human-approved drawing. Use for /time-warp, a large plan that needs parallel build lanes, or a request to build it all together."
---

# Time Warp

One approved drawing, one batch of build lanes, one whole-design review, one PR. The coordinator runs it. There are three hard stops, and each has a check that must exit 0 first. Never skip a stop or fold two together.

`tw` below means `node <this skill's folder>/scripts/tw.ts`. Put that full command in the shared worker brief. `tw help` lists every option.

| Stage | Who | Passes when | Then |
| --- | --- | --- | --- |
| **Gate 1** Drawing | A designer, never a builder | `tw check-gate1 <drawing> --at <commit>` prints `GATE1 PASS` | **Stop.** The owner approves that commit and its keep-or-drop table. |
| Build | One fresh builder per lane | Each builder's `tw check-proof <brief>` prints `GATE1 PROOF OK`, and every lane is on the integration branch | Gate 2 |
| **Gate 2** Expected trace | A fresh writer, then a fresh checker | `tw check-trace <trace> --drawing <drawing>` | **Stop.** Run nothing until it passes. |
| **Gate 3** Review and merge | A fresh reviewer, then one fix branch | `tw check-review`, `tw check-fix`, and `tw check-trace <trace> --run <rerun log> --unaided` | **Stop.** The owner authorizes merging that exact head. |

A `FAIL` line blocks. A `note` line never blocks, but read each one.

At the start and at every takeover, run the `progress-board` skill. Mount `<drawing>/index.html` as its blueprint. Update the board at every gate, dispatch, review and PR. Add a decision card at each stop and for each owner question.

## Roles

- The **designer** owns the whole drawing and its reasons. The **coordinator** owns the plan, dispatch, integration, verification, and any decision the drawing already answers. The **owner** approves the drawing, rules on every change to it, and authorizes the merge.
- Every other job goes to a fresh worker with one job: build a lane, write the trace, check the trace, run it, review, or fix.
- Keep one shared worker brief with the standing orders, setup, forbidden actions, verification, report format and the `tw` command. Every dispatch points to it and adds only the goal, checkout, pinned head and assigned slice.
- A local worker pushes and opens PRs as the bot, with `GH_TOKEN="$(~/.claude/orchestrate/bin/bot-token.sh --repo <owner/repo>)"`. A cloud worker pushes its branch, and the coordinator opens the PR as the bot.

## Gate 1: the drawing

1. `tw init docs/<feature>` scaffolds the folder. The designer fills every `{{fill: …}}` slot.
   - `flows.md`: every step, with a stable ID and its inputs, result, saved fields and effects. Never renumber a step.
   - `current-state.md`: the keep-or-drop table with evidence, and one probe row per kept unit (`present`) and per new unit (`absent`).
   - `plan.json`: the base commit the lanes start from, and each slice's lane, steps, files and prerequisites.
   - `index.html` and `views/*.mmd`: the picture the owner approves, in the owner's words. Put no file name, identifier or status code on it. Render each `.mmd` to the `.svg` beside it with Mermaid CLI (`mmdc -i <name>.mmd -o <name>.svg`). For a flow with several actors acting at once, model it with `pstack/statechart` first.
2. Run `tw lock <drawing>` after any probe row changes. Commit and push.
3. Mount `<drawing>` on the Progress Board, add the Gate 1 `needs_owner` card, start the board, open it in the preview drawer with `preview_open`, then run `tw check-gate1 <drawing> --at <commit> --board <board-dir>`. It must print `GATE1 PASS` with `board=<port>`. It runs every probe at the base and proves the check with three negative controls. It checks that no two lanes write one file and that the slice order can run. It checks the page, pictures, privacy, mounted blueprint, Gate 1 decision card, and that the board was actually opened in preview. Pass `--private-markers <file>` to add names that must never appear. If a note says the default branch changed files the plan writes, move the base and reconcile before you ask.
4. **Stop.** Show the owner the page, the drawing commit, the keep-or-drop table, each open question with a recommendation, and the `GATE1 PASS` line. End the turn. Dispatch nothing until the owner approves that commit.

Only the owner's own words change an approved drawing. Commit the change, rerun `check-gate1`, and give every active builder the new line.

## Build: the lanes

- A **lane** is one builder, one branch, and the slices `plan.json` gives it, in the order listed. A file belongs to one lane. List every file a slice writes, tests and generated files included.
- **How many lanes.** Use one lane until the batch touches more than five separate screens or modules. Then split it into two or three lanes on separate files. It is still one drawing, one review and one PR. Where a file-lease ledger is in use, claim each lane's files before dispatch.
- **Prerequisites.** Put slices that depend on each other in one lane, in order. A lane that waits for a slice in another lane starts from that slice's finished commit.
- **Across batches.** When two batches share a contract or a file, the producing batch lands it as its own small reviewed PR. A consuming lane may start early by merging the exact producer commit. Record its full SHA, never cherry-pick, and retest against the landed default branch before integration. Pin shared fixtures by commit and SHA-256.
- **Dispatch.** Write one brief per slice from [slice-spec.md](templates/slice-spec.md) and fill its Gate 1 Proof. The builder runs `tw check-proof <brief>` before any edit. On `BLOCKED: Gate 1 unverified` it changes nothing and reports that line.
- **No per-slice reviews.** Skip spec, drawing and code review rounds per slice. Keep the target branch and the merge queue clear of this batch.
- **Questions.** An undrawn choice goes in `questions.md` with the current behavior, an example, the options, their costs and a recommendation. The builder finishes the drawn part. Keep unblocked work moving.
- **Integrate.** Merge the finished lanes onto one integration branch. Check for lost or doubled edits, regenerate generated files, and replace every provisional adapter or made-up route with the real paired contract. Run the full suite and the repository's whole-batch checks once here, never per slice.

## Gate 2: the expected trace

1. While the lanes build, a fresh writer fills [expected-trace.md](templates/expected-trace.md) from the approved drawing alone and one synthetic scenario. Write the final result first, work backward, then list the rows in run order.
2. A second fresh agent checks every row against the drawing and writes `agree` or `corrected: …` on it. Check the test rig against the new drawing too: fixtures, commands, permissions and time limits.
3. `tw check-trace <trace> --drawing <drawing>` must pass. **Stop** until it does.
4. Run the scenario once on the integrated head. On a failed row, record it, apply that row's stand-in in the test environment, and continue, so one pass finds every bug. `tw check-trace <trace> --run <log>` must pass.

## Gate 3: review, fix once, merge

1. Send one fresh reviewer [review-brief.md](templates/review-brief.md). Prefer another model family. `tw check-review <review> --drawing <drawing> --repo .` must pass. It requires every finding to be weighed by the `weigh-findings` rule, and reads the labelled lines `weigh.ts` prints. Only a code finding with a concrete path and a drawn rule can be a fix. The coordinator weighs each finding again. To change a verdict, change the line in the review and rerun the check.
2. Put every fix on one fix branch from the integration head, briefed from [fix-brief.md](templates/fix-brief.md). `tw check-fix <brief> --review <review>` must pass before dispatch. It refuses a note in the fix list, a missing scope boundary, and a third round. A fresh checker confirms the fixes and that nothing undrawn was added.
3. Rerun the full suite and the same scenario from the same starting state. `tw check-trace <trace> --run <rerun log> --unaided` must pass.
4. Open one PR for the build and the fixes. State its size and carry every finding's disposition. **Stop.** Give the owner the checked head, the check lines, the notes and the open decisions. Approve only the head the owner authorized, with `node ~/.claude/orchestrate/bin/approve.ts <pr> --repo <owner/repo> --builder <model> --reviewer <model> --head <sha>`, which pins that commit and posts a `Review-Receipt:` line. Then merge it through the merge queue. A changed head needs fresh checks and a fresh yes. On a CI failure or a queue ejection, use `merge-queue-guard`.

## Rotation

The state is in Git and in the check lines, so a handoff is short. Give the drawing folder and approved commit, the integration and lane heads, the active and finished jobs, the last line of each check, the open questions and pending rulings, anything unverified, and the Progress Board folder and port. The successor reruns `tw check-gate1 <drawing> --at <approved commit>` and the latest trace or review check instead of trusting the note. Then it reopens the board and checks every relayed instruction against the owner's own words.
