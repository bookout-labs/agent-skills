---
name: time-warp
description: "Use for /time-warp, an explicit request to time-warp a project, or a large software build that needs coordinated parallel work. Define the finish, predict backward, rehearse forward and verify before commitment. Works for decisions, deals, events, operations, creative work, research, personal goals and software."
---

# Time Warp

Start at the moment the work has to succeed. Predict what someone should be able to observe before looking at what the team produced. Build forward, compare the two, and let the owner decide what to commit to.

## Choose the path by the outcome

- **Decisions, plans and deliverables.** Follow the project method below. Use the materials and tools the project already has. A document, a conversation or a piece of paper is enough. Keep private material private.
- **Software implementation.** For a code change under Time Warp, read and follow [the software workflow](software.md) in full. Its three stops, independent roles, board, checks and exact approval requirements remain in force. An isolated edit follows the normal repository process unless Time Warp is requested.
- **Mixed work.** Keep one outcome for the person receiving the result. Apply the software workflow to the code portion. Verify the handoff to the rest of the project. Permission to ship code alone never authorizes a separate spend, public announcement or customer commitment.

A request to review the method, critique a plan or teach someone how to use it does not trigger a build. For planning only, deliver the requested plan and label any future checks as proposed. For ongoing work, start with the latest actual decision, revision and evidence. Reuse them when still applicable.

## Run a project

Read [the field guide](README.md) as needed. Work from what the user has supplied, fill what you can, and surface only decisions that would change the outcome or permission to proceed. A quick project can fit in one reply. Use a [copyable sheet](templates/project.md) or [offline worksheet](project.html) for handoffs and longer work. See [four worked examples](references/project-examples.md).

### 1 · Agree on the finish

Write one concrete scene with a beneficiary, observable result, deadline or decision point, and a constraint that must remain true. Show the smallest example that distinguishes success from a plausible mistake. Identify the owner and the exact action being considered. Resolve material choices with a recommendation and the evidence behind it.

For exploration, define the next question and what evidence would change the direction. Leave the answer open. For recurring work, pick one cycle and decide which signal to check afterward.

**Stop before committing the work.** Check the owner agreed to this outcome and scope. A clear request may already establish both. Preserve the source and version. Keep proposed choices distinct from accepted ones.

### 2 · Predict backward, work forward

From the final observation ask, “What had to be true just before that?” Repeat to the starting conditions. Turn the answers into a short sequence of actions, handoffs and observations. Change one condition that could disprove the plan. State what must stay unchanged.

Where possible, a separate person or fresh agent predicts from the agreed goal and original evidence while others prepare the work. Withhold their draft, conclusion and observed results from the predictor. When working alone, record predictions first and label them self-checked. If the draft is already known, disclose that and seek an outside comparison or a source the draft did not use.

Assign one responsible person to each handoff. Parallelize work that can finish independently. Make the dependency explicit when one person needs another's output.

**Stop before rehearsal.** Preserve the prediction and the version being tried. Confirm the starting state and how to reset safely. Resolve disagreements about expectations before seeing results.

### 3 · Rehearse, correct and decide

Try the whole journey in a safe setting. Record the first mismatch and its evidence. In a rehearsal only, a temporary substitute may expose later problems. Name what depended on it. For a forecast, compare assumptions and test a range. For an irreversible action, use a reversible preview and state what remains unknowable.

Distinguish a problem in the work, the prediction, the rehearsal or the owner's goal. Fix the cause, keep the old evidence, then repeat from the original conditions without help. Revisit the affected earlier stop if the goal or prediction changes.

**Stop before release or commitment.** Give a recommendation of go, revise or hold. Identify exactly what was verified, what remains uncertain, the version, action, audience, cost or limits and who can authorize it. Respect the user's existing authority and instructions. Record the real decision separately from your recommendation. After authorized action, check the outcome in the real setting or name who will check it and when.

## What to return

Lead with the result or decision needed. Show the strongest predicted versus observed comparison, the remaining risk, and one next action with its owner. Avoid empty forms, invented approvals, hypothetical results presented as observations and repeated requests for settled decisions.

## Optional tools

`tw` means `node <this skill's folder>/scripts/tw.ts` with Node 24+. The general project method works on paper. The software workflow uses the checks below.

- `tw project <file.md> --title <name>` creates a blank project sheet without a repository.
- For software, use `tw init`, `tw lock` and `tw check-gate1` for the drawing, `tw lanes` and `tw check-proof` for [assignments](templates/slice-spec.md), `tw check-trace` for [predictions and runs](templates/expected-trace.md), `tw check-review` for [review](templates/review-brief.md) and `tw check-fix` for [fixes](templates/fix-brief.md). Follow the full instructions in [software.md](software.md).
