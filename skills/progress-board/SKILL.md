---
name: progress-board
description: "Launch, populate, verify, or maintain a local Progress Board for any project. Use for /progress-board, when starting a /time-warp software build, and at coordinator handoffs or takeovers where a board is in use."
---

# Progress Board

A local page the owner reads in five seconds at drawer width: how far the project is, what is live, what is in flight, what is blocked, and what waits on them. It needs Node and nothing from the network.

`templates/` is the runtime. Shapes, joins and invariants live in `templates/board-contract.json` ([map](templates/board-contract.svg)) and the example JSON files; `verify-board.mjs` enforces them. This file covers only what a check cannot decide.

`<skill>` below is this skill's `templates` directory. `<board>` is the board directory.

## Commands

| When | Command |
|---|---|
| Create a board (private directory, outside public source control) | `node <skill>/init-board.mjs --dir <board> --project "<Name>" --port <port> [--mode time-warp] [--manifest <manifest.json>]` |
| Serve it (macOS user service; repeat to reuse) | `node <skill>/board-service.mjs start --dir <board> --port <port>` |
| See what the owner sees and what has drifted | `node <board>/board-update.mjs status` |
| Save what GitHub and T3 already show | `node <board>/board-update.mjs sync` |
| Change one thing | `node <board>/board-update.mjs --help` lists every command and flag |
| Prove it | `node <skill>/verify-board.mjs --dir <board>` |
| Adopt a newer runtime | `node <skill>/init-board.mjs upgrade --dir <board>` |

A manifest holds the project's current `config`, `state`, `guide` and optional `blueprints`; use the example files as shape references and the project's records as evidence. A board made without one starts with a single pending workstream: fill it before reporting an active project, and leave timing and proof empty until a run has happened.

Open the drawer with `preview_status`, then `preview_open(target: { kind: "environment-port", port: <port> }, open: true)`. Share `http://localhost:<port>/` for a separate browser.

## Keep it true

`status` is the loop. It prints the wheel, what is still open, and every place the board disagrees with the work, each with the command that fixes it:

- **Blocked** and **running late** are what the owner sees as call-outs in the hero.
- **Readout out of step**: active work the written readout omits, work it still lists in flight after it finished, updates logged since it was written, or a readout more than a day old. The board marks such a readout "May be out of date" with its date and age, and adds the omitted work itself. Fix it rather than leaving the mark.
- **Missing estimates**: active work without an `eta`.

Run `status` before every handoff, after every merge, and whenever the owner is about to look. Aim for `clean`.

- Write the readout with `set-brief` at launch and handoff. Between those, `set-brief --merge` changes only what you pass: a row with an existing title is replaced where it stands, `--drop <title part>` removes a row, and `--merge` alone re-stamps a readout that is still true.
- Change `now` in the same command that changes a status (`set-gate --now`, `set-task --now`). A merged batch that still says "waiting on review" is the most common defect.
- Give every active batch and job an `eta` and move it when the estimate moves. A passed estimate left in place misleads more than none.
- `sync` writes merged and opened pull requests and tracked job statuses into `state.json`. The page already overlays them live; `sync` makes them survive a restart and reach the Command Board.
- An update that fails validation leaves `state.json` untouched. `--force` skips the consistency check and should stay rare.

## What the owner reads

These are judgment calls no validator makes.

- **Live** means a person can use it today where they work. Merged is not live. Live in the engine with the screen unmerged is in flight; say which half is live.
- **The headline** is one or two sentences a partner could repeat to the other partner. The board shows all of it, so a long one pushes everything else down.
- **Waiting on you** is for things only the owner can do. Yes-or-no decisions go in `needs_owner` cards (`set-owner-ask`) and join the same list. Clear a card once it is acted on.
- **Name a batch for what it gives people**: "Save guidance from a workspace chat", not a version tag. Put the handle people say aloud in `batch.label`.
- **No commit hashes, run IDs or internal codes** in anything read first: batch names, `explain` fields, rollout and milestone labels, fleet titles, the readout, decision titles. Pull request numbers are fine; they are links. Hashes belong in `batch.head`, task `note` and decision `facts`.
- **Use the owner's words** for places and steps. Do not name the database vendor, CI provider or reviewer model where "the database", "the tests" or "an independent reviewer" will do.
- **`explain: { what, why, now }`** goes on every batch, section, task, active fleet job, rollout step and non-batch map node. `what` and `why` rarely change; `now` changes with the status, and a finished item says what happened in the past tense.
- **Milestones** are one plain sentence; text after `→` is shown as what it unlocked.
- **Review catches** (`findings[]`) read as a short story: what could have gone wrong for a partner, who caught it, what changed, how it was checked.
- **The Guide** names real tools, counts and links. "Every test passes" teaches nothing. Give the Glossary the 10 to 14 terms the owner sees on the board.
- **Progress is never typed in to look good.** The wheel averages `batch.progress`, caps a batch at 99 until every gate is done, and reads 100% only when every batch and every rollout step is done. Represent active work as a batch so the wheel cannot sit at 100% while something is still in flight.

`validate --strict` prints `note:` lines for copy that looks stale or carries a hash. Clear them before handing off.

## Handoff and takeover

A coordinator taking over a project loads its board without being asked.

- **Outgoing:** run `status`, fix what it lists, and record `<board>` and `<port>` in the handoff note and the successor's launch prompt.
- **Incoming, first actions:** write the new T3 thread ID to the configured `coordinatorThreadFile`; run `board-service.mjs start`; run `board-update.mjs set-seat --seat <seat>`; open the board first with `preview_open`, and confirm `visible === true` with a `tabId`. A thread that boots in the background re-checks on its first turn.
- A project without a board gets one here.

## Owner rulings the runtime keeps

A redesign may restyle these. It may not drop them. The verifier checks each at 1440×900, 420×800 and 390×844, in Light and Dark.

- **The progress wheel sits beside the "Where things stand" headline, above Live for partners, In flight and Waiting on you.** It is the first thing the owner looks at, and they asked for it back by name after one redesign removed it. An amber `!` on its rim appears exactly when something waits on them.
- **Status colors carry meaning and nothing else uses them**: blue building, green done, purple in review, orange or yellow waiting, red blocked. Batch identity colors stay off that spectrum (rose, blush, taupe, pewter, magenta, cocoa).
- **Nothing loads from the network.** No web fonts, no CDN. The page's policy lets it reach only the board.
- **Every external link is a real `<a target="_blank" rel="noopener noreferrer">`.** A click routed through the server would open on the machine running the board, not the owner's phone. `/api/open-url` remains only to refuse.
- **Mounted Blueprints follow the board theme with no white flash in Dark.** Each drawing posts `{ type: 'foreman-ready' }` to its parent on load and applies `theme` from `foreman-live` messages of its own origin to `document.documentElement.dataset.theme` and `style.colorScheme`. The scaffolder's viewer does this; a hand-built drawing must too.
- **The Command Board reads this board's API and `board-model.mjs`.** Fields and endpoints are only ever added.

## Optional parts

Each is off until its data exists. Shapes are in the contract and `state.example.json`, `config.example.json` and `how-it-works.example.json`.

- **Blueprints** (`config.blueprints[]`, files under `<board>/blueprints/<slug>/`): drawings a non-engineer can read. Label boxes with what the user sees and arrows with what happens next; no file paths, identifiers or status codes; three short cards under each drawing (what happens, why it matters, how edge cases are protected).
- **Batch stories** (`how-it-works.json` `batchStories`, `phaseDefinitions`): the Before/After story, gauges and phase breakdown on each batch. Write one for every batch.
- **Slices** (`batches[].slices[]`): the full plan inside a batch, with tasks, verified skills, files and proof. Mark a skill done only with evidence.
- **Time-Warp tracer** (`guide.batches`, `guide.demo`, `state.trace_results`): expected trace rows and observed outcomes.
- **Live sync** (`config.liveSync`): the production release, recent pull requests with checks, file leases grouped by holder, and the coordinator's T3 workers. With `coordinatorThreadFile` set, workers the coordinator has delegated appear on their own; `fleet[].threadId` tracks one explicitly. Keep worker titles and status lines free of private records.
- **Multi-repo boards**: set `issue_url` and `pr_url` on any batch outside `config.githubRepo`, or its links point at the wrong repository.

## Decisions

A `needs_owner` card shows its options as numbered answers. The owner picks one (or presses its digit), adds a note if they want, and sends; `W` jumps to the first card. The server relays the reply to the active coordinator thread and saves a receipt in `<board>/owner-replies.json`. A reply the coordinator did not receive stays saved, says why, and offers **Send again** and **Copy reply**.

## Verify

```bash
node <skill>/verify-board.mjs --dir <board>          # a board
node <skill>/verify-board.mjs --dir <skill>          # the template, on its example data
```

Report the exact pass count. Require zero failures, zero skipped checks and no `note:` in the `Strict data contract` row. The verifier starts its own loopback server; `--url http://127.0.0.1:<port>` checks a running one instead and fails if that server is on an older runtime than the directory.

Browser checks use Playwright when it is installed beside the verifier or named by `BOARD_PLAYWRIGHT=<path to the playwright package>`, and local Chrome otherwise. The WebKit Blueprint check needs Playwright; without it that row is skipped, which does not meet the bar.

Then read the first screen at 420×800 against what you know is true today. Passing checks do not make a stale readout honest; `status` and your own eyes do.

## Upgrade

```bash
node <skill>/init-board.mjs upgrade --dir <board> [--dry-run]
node <skill>/init-board.mjs rollback --dir <board>
```

`upgrade` replaces the runtime files named in the contract and writes no data file. It refuses if data that passes the board's current validator would fail the new one, keeps the replaced files in `<board>/.runtime-backup/`, restarts the board's service on the new server before swapping the page so an open board reloads once, restores the old runtime if the new server does not start, and prints a fingerprint of the data before and after. Verify afterwards.

To change the look for one project, edit `--accent`, `--accent-ink` and the font stack at the top of that board's `board.css`; an upgrade replaces the file, so keep the change small and reapply it.
