---
name: progress-board
description: "Create, populate, audit, verify, upgrade or maintain a local Progress Board for any project. Use for /progress-board, when starting a /time-warp software build, and at coordinator handoffs or takeovers where a board is in use."
---

# Progress Board

Give the owner a five-second answer at phone width. How far along are we? What can I use? What changed, what is still open, and do I need to act? Every answer should lead to the work or evidence behind it.

Use **one shared runtime**. All projects use the files listed in [the contract](templates/board-contract.json) ([map](templates/board-contract.svg)). Change project data, stories and drawings in the board directory. Make interface, calculation and performance changes in the skill, test them once across boards and upgrade each copy. Avoid per-project HTML, CSS and script forks.

In commands, substitute the absolute paths for `<skill>` (this skill's `templates/` directory), `<board>` (a private project directory) and `<manifest>` (the input JSON). Use a free port and Node 24 or later. Serving the page needs no package install or external network. Browser verification has additional requirements below.

## Start with the evidence

1. Check the handoff and existing board directory first. Reuse the project's board and port. Run `node <board>/board-update.mjs status` and check the actual merged changes, deployed version, latest tests, open tasks, release steps and owner replies against it. Record the cutoff for a historical report.
2. Choose one workstream per outcome the owner can recognize. Give it a stable ID and short label, its real gates and a defensible percentage. Keep separate rollout steps for work that still stands between completion and availability. Use the actual project vocabulary, with no invented workers, approvals, dates, timings or proof.
3. Write one or two short sentences for the headline, ideally under 140 characters, at most 220. Lead with what changed for the user and the next constraint. For example, “Partners can download statements. Scheduled delivery is waiting for your choice of pilot team.” Put detail in linked rows.
4. Check the links and counts. Each in-flight row should point to the right batch. Link each release, finding and decision to its supporting record where available. Use `issue_url` and `pr_url` for work outside `config.githubRepo`. A matching issue number in another repository proves nothing.

## Create and serve

Use [the small manifest](examples/manifest.json) as a starting shape. [Settings](templates/config.example.json), [project records](templates/state.example.json) and [the guide](templates/how-it-works.example.json) show a fuller fictional project. Keep its sample facts out of real boards.

| Manifest field | Supply |
|---|---|
| `state` | `batches`, optional authored `brief`, `needs_owner`, rollout, milestones, jobs, quality and measured results. A raw state file must be wrapped inside `state`. |
| `config` | Project settings, repository, timeline, optional dependency graph and sources. For an archive set `snapshotAt` to the original ISO timestamp and `liveSync.enabled` to false. Preserve the old readout date and move historical questions into history. |
| `guide` | Phase definitions, stories, findings, glossary and any expected walkthrough rows. The generator can derive a basic guide from the supplied work. Replace generic entries with project-specific examples. |
| `blueprints` | An array of mounts with a unique `slug`, `label` and either an approved viewer folder `dir` or a `diagrams` array. Paths resolve relative to the manifest. Use only reviewed local files. |

```bash
node <skill>/init-board.mjs --dir <board> --project "<Name>" --port <port> --manifest <manifest> --verify
```

For a Time Warp software build, add `--mode time-warp`. Mount the committed drawing directory with `dir`, keep the real `guide.batches` rows and `guide.demo` keyed to that work, and add observed `state.trace_results` only after a run. Follow the Time Warp stops for the drawing, expected trace and review. Add an owner decision at each stop. For Gate 1, use `gate1-<first 12 hex of commit>` as the card ID and include a title and summary. Open the newly mounted board for the owner before running `tw check-gate1 <drawing> --at <commit> --board <board>`. Follow the software build instructions for approval. Update at every gate, dispatch, review and pull request.

Without a manifest the command makes a planning board with one pending deliverable. Replace it before reporting active work. Without an authored brief the generator derives status from the current work. It calls completed work **Finished**. An authored release list is required for **Live for partners**.

Creation validates in a staging directory. `--verify` also runs the full suite there and stops before publishing on a failure, skipped check or strict note. A browser test never counts as the owner's first view. For an existing project, use the upgrade path below. Avoid `--force` for routine updates.

- On macOS, start or reuse the service with `node <skill>/board-service.mjs start --dir <board> --port <port>`.
- Elsewhere, run `node <board>/server.mjs` and use the loopback address it prints. For local review without source reads, replies, clipboard writes or view receipts, set `DASHBOARD_OFFLINE=1` on that process.
- When opening the board for the owner, use `preview_status` and `preview_open(target: { kind: "environment-port", port: <port> }, open: true)` where available. Confirm `visible === true` and a `tabId`. A local browser can use `http://localhost:<port>/` on the serving machine.

## Keep the readout honest

Run `status` before the owner looks, after each merge and at handoff. Resolve discrepancies and explain real blockers and gaps. Keep unresolved work visible. Use `node <board>/board-update.mjs --help` for flags. The following commands run from the board directory.

| Change | Command or rule |
|---|---|
| Reconcile live sources | `node board-update.mjs sync --dry-run`, inspect, then `node board-update.mjs sync`. Only fresh matching pull requests and tracked job updates persist. Confirm release separately. |
| Record progress | Use `set-gate` or `set-task` with `--now` in the same command. Use `set-fleet` for tracked jobs. Update `--eta` with a realistic ISO timestamp including the offset. Clear a withdrawn estimate with `--eta ""` and explain the uncertainty. |
| Write the summary | Use `set-brief --headline "…"` with repeatable `--live`, `--flight` and `--on-you` rows in the form `"Title :: note :: batch"`. A flight row may end in `:: eta`. Check availability where the owner works before claiming a release. |
| Refresh one fact | `set-brief --merge --headline "…"` keeps other rows. Matching titles update in place. `--drop "title part"` removes a row. Only re-stamp with `--merge` alone after checking every fact. Never refresh the date of a historical report to clear a warning. |
| Request a decision | Use `set-owner-ask` for a concrete choice only the owner can make. Include the trade-off, options and supporting facts. Avoid duplicating it in `on_you`. Use `clear-owner-ask` after action and log the result. |

The owner can press **W**, choose an option by digit and send a note. The board saves a receipt privately in `owner-replies.json`. Confirm delivery to the current coordinator. If delivery fails, the owner can retry or copy the reply. A saved reply alone does not prove receipt. Snapshots keep replies local.

**Progress math.** Select the wheel to inspect the calculation. Each workstream contributes equally. The board rounds the mean down and caps unfinished workstreams at 99%. Open gates, tasks and slices affect completion. Any unfinished rollout step or active tracked job caps the total at 99%. Discovered workers are informational. The task bar counts tasks separately. Never infer a release from a merge or a complete task bar.

**Evidence.** Use `explain.what`, `why` and `now` on each batch, section, task, active job, rollout step and standalone map node. State the current result or blocker in plain language. Keep hashes, run IDs and internal detail in `head`, task notes and decision facts. Name tools only where they help the owner understand the work.

- A milestone is one sentence. Text after `→` says what it unlocked. A batch story explains the previous experience, new outcome and phases. Include one per batch and a glossary of 10–14 terms the owner sees.
- A finding describes the risk to a user, who caught it, the fix and how it was checked. Separate aggregate counts from individual findings. Keep first-run results and reruns distinct.
- In `slices`, mark a skill verified only with evidence. Keep an explicitly deferred task pending with `deferredReason`. For a historical check with missing proof use pending and `unverifiedReason`. These exceptions stay visible. Active checks and blockers must stay open.
- For a new diagram supply local `svg`, `title`, `what`, `why`, `edgeCases` and useful alternative text. Label actions in the owner's words. Verify fit, zoom and legibility on a phone.

## Prove the result

```bash
node <board>/board-update.mjs status
node <skill>/verify-board.mjs --dir <board> --require-all
```

Use the **skill's verifier** so it compares every shared file with the canonical copy. Run it with `--dir <skill>` for the example. Add `--url http://127.0.0.1:<port>` to check the running service instead of the isolated test server. Report exact counts. Require zero failures, zero skips and no strict notes. A diagnostic `--skip-browser` run cannot certify a board.

Use Playwright beside the verifier or set `BOARD_PLAYWRIGHT` to its package directory. Chromium can also use local Chrome via `BOARD_CHROME`. Mounted drawings require a second pass in Playwright WebKit. On Linux, the shared verifier also supports native WebKitGTK for that pass with `BOARD_WEBKIT_GTK=1`, Python 3 with PyGObject, WebKit2 4.1 and a display. Use `xvfb-run -a` on a headless host. Both engines run the same drawing assertions.

Check the result against the source records at 420×800. Confirm the headline is complete, the first decision is reachable, the percentage makes sense and the next step is specific. Inspect dark mode and open a real proof link. A passing suite cannot tell whether the words are true.

### Keep these owner requirements across releases

- At 1440×900, 420×800 and 390×844 in both themes, place the wheel beside **Where things stand**, above the availability, flight and owner lists. Show an amber **!** exactly when the owner has an action. Preserve keyboard navigation and visible focus.
- Reserve blue for building, green for done, purple for review, amber for waiting and red for blocked. Pair each with text or an icon. Use separate identity colors.
- Keep initial work bounded. On a healthy start, use one event stream and one guide request. Load details on demand. Keep polling as a fallback. Check startup requests, element counts and timing across releases.
- Keep assets local. External destinations use real links with `target="_blank"` and `rel="noopener noreferrer"`. The server refuses host-side URL launches. Blueprints send `foreman-ready` and apply same-origin `foreman-live` theme messages to the root theme and color scheme before display.
- Preserve the API and model used by Command Board. Make changes additive. Keep private board data, reply history and coordinator settings out of public source control.

## Upgrade and hand off

```bash
node <skill>/init-board.mjs upgrade --dir <board> --dry-run
node <skill>/init-board.mjs upgrade --dir <board>
node <skill>/verify-board.mjs --dir <board> --require-all
```

Review the dry run and preserve older records before any data migration. Upgrade replaces the shared runtime, checks the data fingerprint, backs up replaced files in `.runtime-backup/` and restarts a managed service. Restart a foreground server manually. Upgrade leaves project JSON and mounted viewers intact. Check drawings separately. To restore the previous runtime use `node <skill>/init-board.mjs rollback --dir <board>`. A runtime rollback does not undo a data edit.

- **Outgoing coordinator** runs status, reconciles the readout and records the board path, port, outstanding decisions and verification counts in the handoff and successor's launch prompt.
- **Incoming coordinator** loads the existing board first, writes the new T3 thread ID to `coordinatorThreadFile`, starts the service, runs `node <board>/board-update.mjs set-seat --seat <seat>` and checks the owner's preview. A background thread rechecks visibility on its first turn. For a software build that needs a board, create one if the project lacks one.
