---
name: walkthrough
description: Turn an owner's screen+voice walkthrough recording (Recording.mp4, Prompt.html transcript, Screenshots/) into conflict-free parallel App/Engine waves, a focused 1–3 question batch review, and live Progress Board ETAs. Use for /walkthrough or when the owner hands over a recording folder.
---

# Walkthrough

A recording folder holds `Recording.mp4`, a timestamped transcript (`Prompt.html` with `[MM:SS]` markers, or a `.txt`/`.vtt`/`.srt`), and `Screenshots/MM_SS.jpg` captured at the owner's gestures. The spoken words carry the intent; the frames show what they pointed at. The output is a wave plan that builders can run in parallel without touching each other's files.

Scripts live in `scripts/` next to this file. Run `node scripts/test-walkthrough.mjs` after changing either script.

## 1. Privacy boundary and intake

- Recordings are private business material. They live only under the private root (`$AGENT_PRIVATE_ROOT`, else `privateRoot` in `~/.config/agent-tools.json`, default `~/private-work/`) as `<private-root>/<recording>/`, mode `0700`. Never copy a recording, transcript line, frame, client or deal name into a repository, issue, PR, commit message, skill or board text.
- `extract-frames.mjs` refuses any `--dir` or output path inside a git repository (lexical path and realpath) and any `--out` that leaves the recording through `..` or a symlink. Do not work around a refusal; move the folder.
- Plans, briefs and board copy describe the change in product terms ("the list screen sorts by date"), never by quoting the recording.

## 2. Fill the visual gaps, then read

```bash
node scripts/extract-frames.mjs --dir ~/private-work/<recording> --dry-run   # preview
node scripts/extract-frames.mjs --dir ~/private-work/<recording> [--window 4] [--json]
```

- Every spoken timestamp with no gesture screenshot within `±window` seconds gets one frame in `ExtraFrames/` (same `MM_SS.jpg` naming). Nearby misses coalesce into one frame. Re-runs skip existing frames; `--force` re-extracts. `--timestamps 00:17,1:02:15` overrides the transcript.
- A dense transcript plans hundreds of frames at the default window. Raise `--window` (8–15) for a first pass and extract at 4 only for the stretches that matter.
- The `--json` `timeline` maps every spoken timestamp to its nearest frame. Read the transcript in order with that frame open. Write each request down as: what the owner wants, which screen, App or Engine, and the frame that proves it.

## 3. Plan conflict-free App/Engine waves

Write `plan.json` in the recording folder (it stays private):

```json
{
  "recording": "<recording folder name>",
  "owner_questions": ["One genuine product ambiguity"],
  "waves": [
    { "id": "A1", "name": "List screen sort control", "track": "app",
      "files": ["app/src/list/"], "eta": "2026-12-08T14:00:00-06:00" },
    { "id": "E1", "name": "Sort order in the list query", "track": "engine",
      "files": ["engine/api/list.ts"], "eta": "2026-12-08T16:00:00-06:00" },
    { "id": "A2", "name": "List screen tests", "track": "app", "dependsOn": ["A1", "E1"],
      "files": ["app/src/list/", "app/tests/list.test.ts"], "ambiguous": true }
  ]
}
```

```bash
node scripts/check-waves.mjs --plan ~/private-work/<recording>/plan.json
```

- Exit 0 means every pair of waves that can run at the same time owns disjoint files (a directory owns everything under it), `dependsOn` is acyclic, and every `eta` passes the Progress Board's ISO check. The printed stages are the dispatch order. On a file conflict, split the file's work into a later wave or add a `dependsOn`; never let two parallel builders share a file.
- Mark `ambiguous: true` on a wave blocked by an owner question. Unblocked waves dispatch now.
- **Major UI redesign: 30-second screenshot check before any test rewrite.** When a wave changes a screen's layout, the builder first ships the screen, captures it at the owner's viewport, and puts it beside the recording frame. Only after that matches does the test wave rewrite selectors and snapshots. Make the test wave `dependsOn` the redesign wave so the checker enforces the order.

## 4. Focused owner batch review

Most of a walkthrough is unambiguous; build it. Ask only the 1–3 questions where two reasonable readings lead to different products (`check-waves` warns above 3). Each question gets a frame-backed `comparison` of the two readings.

Run `/batch-review`: a `0700` directory under the private root, `data.json` with one item per question (`priority: true`, two `comparison` entries, allowed decisions), the coordinator thread file, and `server.mjs` on a loopback port. Dispatch unblocked waves while the review is open; release `ambiguous` waves when the receipt arrives.

## 5. Live Progress Board with wave ETAs

Run `/progress-board`. Ensure the detached board service is running with `node <board-dir>/board-service.mjs start --dir <board-dir> --port <port>` (idempotent `launchd` service so 400K seat handoffs never drop the board), then open the drawer.

```bash
node <board-dir>/board-update.mjs set-gate --batch <batch> --gate Build --status building \
  --now "App and Engine waves are building in parallel." --eta 2026-12-08T16:00:00-06:00
node <board-dir>/board-update.mjs set-fleet --match "List screen sort" --status building --eta 2026-12-08T14:00:00-06:00
node <board-dir>/board-update.mjs set-brief --headline "<one sentence a partner could repeat>" \
  --flight "List screen sorting :: App and Engine halves building in parallel. :: <batch> :: 2026-12-08T16:00:00-06:00" \
  --on-you "Answer the open walkthrough questions :: The review has the side-by-side frames."
node <board-dir>/board-update.mjs validate --strict
```

- One fleet row per wave, titled by the job and its state; every active wave carries the plan's `eta`. Move an ETA the moment the estimate changes and clear it with `--eta ''` when the wave finishes.
- Board copy uses product words only; nothing from the recording.
