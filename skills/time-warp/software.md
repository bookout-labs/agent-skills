# Time Warp for software

**Build forward. Predict backward. Meet at the same observable result.** The owner approves one drawing. Independent builders and a trace writer work from it at the same time. The coordinator brings them together for one integrated scenario, one whole-design review and one PR.

Use this for a connected outcome. Keep a small isolated edit on the repository's normal path unless the owner asks for Time Warp. A request to inspect the skill or an existing plan is read-only unless edits are requested. A design-only request ends at Gate 1.

| Stop | What must be true | Who releases the stop |
| --- | --- | --- |
| 1 · Before building | The committed drawing passes, including the mounted board. | The owner approves that commit and its keep-or-drop table. |
| 2 · Before running the scenario | The independent prediction passes, the rig is ready and the lanes are integrated. | The coordinator checks all three. No extra owner vote. |
| 3 · Before merging | Whole-design review, fixes if needed, full suite and unaided replay cover the final work. | The owner authorizes the exact final head. |

Never combine stops. A passing tool checks records. It cannot supply a human decision, observe a test on its own or authorize a release.

## Start or resume

- The coordinator reads the owner's actual request, repository instructions and existing drawing. Name the person, the change they should notice, how they could tell it failed and what stays untouched. Reuse prior work after checking its pins.
- Use Node 24+ and Git. `tw` means `node <this skill's folder>/scripts/tw.ts`. Give workers the full command, setup, boundaries and report format once. `tw help` lists options. Exit 1 blocks, 2 means correct the invocation. Read notes. Use `--json` for automation.
- Start or reopen the `progress-board` skill. Keep its blueprint, current work, blockers and owner decisions accurate at dispatch, integration, review and release. Keep briefs, run logs and real data outside public source. Use synthetic records throughout.
- Give each role fresh context and only the inputs it needs. The designer never builds. Keep the prediction team blind to code, builder answers and run output until their expectations are settled. If a required worker or tool is unavailable, name the limitation and continue independent work. Never claim an independent check you did yourself.

## Gate 1 · Draw the result

1. The designer runs `tw init docs/<feature>` once. Fill the slots. In `flows.md` give each step a stable ID, permitted actor, input, result or refusal, saved state and visible effects. Never renumber. In `current-state.md` show what stays, changes or goes with evidence. Probe kept units as present and new units as absent at the base.
2. Put one revealing example in `verification.md`. Follow a value through its real producer, storage and consumer. Change one condition that could expose a plausible wrong result, such as a duplicate submission, revoked permission or late response. Specify what must **stay unchanged**. Put essential step IDs in the Checkpoint table. Cover unrelated branches with focused tests. See the [worked example](references/replay.md).
3. Give the owner a plain-language picture in `index.html` and `views/*.mmd`. Keep technical IDs, filenames and status codes off the picture. Model simultaneous actors with `pstack/statechart` first where available. Render each diagram with `mmdc -i <name>.mmd -o <name>.svg`. **For any UI or screen work, Gate 1 MUST ALSO include a real visual HTML/CSS screen mockup** using the app's design tokens and synthetic data (showing desktop + phone, dark + light, and key states/views, rendered to preview/PNG as the concrete visual North Star — never Mermaid flow diagrams alone). Check the example's actual numbers against the picture, mockup, ruling, flow and expected test. For the key example, pair the table’s `Preview text` with a plain `<span data-checkpoint="S02">` in the page and the matching trace row. Follow every changed decision through those four places.
4. Keep the base, slice order, steps, exact files including tests and generated files, and prerequisites in `plan.json`. Start with one lane. Split where separate writers can finish useful work independently. Give each file one lane. For a shared interface, agree on one example input, output and refusal. If a consumer needs real producer code, declare the dependency. Inspect `tw lanes <drawing>` before offering the plan.
5. Refresh the default branch. Reconcile changed files and stale base references. Run `tw lock <drawing>` after editing probes. Check locally, commit the drawing and make that commit available to workers. Mount the whole committed folder on the board. Add a `needs_owner` card with ID `gate1-<first 12 hex of commit>`, title and summary. Open the board in preview after mounting. Run `tw check-gate1 <drawing> --at <commit> --board <board-dir>`. Use `--private-markers <file>` for private names. A local check without the board is a rehearsal.
6. **Stop.** Show the owner the picture, keep-or-drop table, tradeoffs and recommended answers, full commit and `GATE1 PASS` line with `board=<port>`. End the turn before dispatch. Verify the owner's words at the source.

Only the owner changes the approved design. On a change, map affected steps to slices, examples and trace rows. Preserve unrelated work. Reconcile, commit, repeat Gate 1, refresh all briefs and invalidate stale results. A question alone changes nothing.

## Build and predict in parallel

**Coordinator.** Use the full approved SHA for `<approved>` throughout. Run `tw lanes <drawing> --at <approved>`. Launch ready lanes and the writer together. One fresh builder and branch per lane, slices in order. A waiting lane starts as soon as its named producer commits are included. Record its start SHA after prerequisites. Claim files if a lease ledger is in use.

**Builders.** Use [one brief per slice](templates/slice-spec.md). Run `tw check-proof <brief>` before editing. On `BLOCKED: Gate 1 unverified` change nothing. Compare the printed assignment with the brief. Prove each acceptance case with focused tests. Send undrawn choices to the coordinator for `questions.md` with an example, options, costs and recommendation. Finish unblocked work. No per-slice PRs or reviews.

**Coordinator.** Before integrating each handoff, run `tw lanes <drawing> --at <approved> --lane <id> --from <start> --head <finished>`. Check unused paths and reconcile scope conflicts. This compares committed changes only. Merge once onto the integration branch. Remove temporary adapters, regenerate outputs, test real producer-to-consumer behavior and run the full suite. For dependencies across batches, use a small reviewed producer PR, merge its exact commit without cherry-picking, pin fixtures by commit and SHA-256 and retest against landed main.

## Gate 2 · Settle the prediction before seeing results

1. A fresh writer uses [expected-trace.md](templates/expected-trace.md) and the approved drawing alone. Write the final user-visible result first. Work backward to the initial state, then order the rows forward. A different checker independently predicts the hardest handoff before reading the writer's answer. Reconcile each row against a drawn step. Check fixture reset, permissions, commands, time limits and isolation.
2. **Stop** until `tw check-trace <trace> --drawing <drawing> --at <approved>` passes and integration is ready. Freeze that trace. In the clean candidate checkout repeat the command with `--start-log <new-log>`. This creates a blank table tied to HEAD and the trace.
3. A fresh runner executes the scenario once. Record actual observations, including wrong results. Use only the prescribed synthetic stand-in to reach later steps. Respect gaps. Never patch production or change expectations to fit output. Repeat the command with `--run <log>` in place of `--start-log`. A valid diagnostic log can contain failures.

## Gate 3 · Review once, fix together, replay unaided

1. A fresh [reviewer](templates/review-brief.md), preferably from another model family, weighs the whole diff using `weigh-findings`. Run `tw check-review <report> --drawing <drawing> --at <approved> --repo .` at the candidate. The coordinator reweighs findings. Correct trace or rig errors at their source, settle expectations independently again and repeat affected checks. Route product choices to the owner.
2. For code fixes only, use [one fix brief](templates/fix-brief.md) from that candidate. Run `tw check-fix <brief> --review <report> --drawing <drawing> --at <approved>` before dispatch. Skip this branch if clean. A fresh checker verifies the fixes and scope. If the same failure persists, investigate its premise before another round. No third fix round.
3. On the final clean head run the full suite, restore the original fixture, create a **new** log as above and replay without help. Require `tw check-trace <trace> --drawing <drawing> --at <approved> --run <rerun> --unaided`. Compare the end state to the owner's original request.
4. Open one PR with size, findings and dispositions. **Stop.** Show the owner the observed result, check lines, residual risks, open decisions and exact head. Follow [release and handoff](references/replay.md#release-and-handoff) only after authorization. A changed head requires fresh checks and a fresh yes. Verify the deployed behavior before reporting it live.
