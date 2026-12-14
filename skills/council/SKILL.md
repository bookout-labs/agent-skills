---
name: council
description: >-
  Run a three-model cross-provider council (Gemini 4 Neon, Codex GPT-6.2 Sol,
  Claude Opus 5.5 at xhigh effort) for scored reviews, category-based hill
  climbing, and optional competitive UI benchmarking. Trigger when the user
  says "council", "/council", "council review", or "council hill climb".
---

# Council

Run an independent three-model review panel across three distinct providers to
score, critique, and iteratively hill-climb code, designs, or UI.

## 1. Panel & Reasoning Effort

Call `orchestrator_capabilities` once per thread before the first
`delegate_task`. Resolve the exact IDs dynamically—never silently substitute a
missing provider or model; report the blocker instead.

Default panel (all at **`xhigh`** reasoning effort unless the user specifies
otherwise):

| Seat | Provider | Target Model | Effort Option |
| :--- | :--- | :--- | :--- |
| Neon | `antigravity` | `gemini-4-neon` | `thought_level: "xhigh"` |
| Sol | `codex` | `gpt-6.2-sol` | `reasoningEffort: "xhigh"` |
| Opus | `claudeAgent` | `claude-opus-5-5` | `effort: "xhigh"` |

- Honor any custom models or effort levels the user explicitly names.
- Never add throwaway or joke delegates; every seat's score counts.

## 2. Core Rules

1. **Read-only reviewers, single builder:** Launch every council member via
   `delegate_task` with `role: "review"`, `mode: "async"`, and a new
   `clientRequestId` per round. Never use `t3_thread_send`, `create_threads`,
   or `t3_thread_launch` for review. Reviewers must not edit files or spawn
   subagents. The coordinator synthesizes findings, makes edits, and commits.
2. **Fresh sessions every round:** Every review pass starts fresh delegates so
   prior scores and conversation history cannot anchor the next judgment.
3. **Target-blind scoring (anti-sycophancy):** Never tell reviewers the target
   score (e.g., "we need 9.0"), the round number, or previous round scores.
   Ask for strict, independent 1–10 scores (0.1 precision) and the specific
   defects holding each category back from a 10.
4. **Never invent scores:** If a delegate omits a score, record `no score` and
   do not count it as passing.
5. **Deterministic floor first:** Before every council round, run the repo's
   required checks (tests, typecheck, lint, design-principle checks). Never
   send a broken build to the council.
6. **Active scope, taste & disagreement triage:** Fight scope creep and protect
   owner invariants (such as repo design principles or intentional brand and
   semantic color—watch out for models over-desaturating UI into grayscale).
   Resolve findings with one triage rule:
   - **2+ delegates agree** → fix (unless it violates an Owner Invariant).
   - **1 delegate flags a verifiable defect** (confirmed in the crop or code) → fix.
   - **1 delegate flags a conflicting taste preference** → decline, log under
     `Declined to hold scope`, and add the Owner Invariant to the next brief so
     that seat stops deducting for it.
7. **Every category clears the bar:** For hill climbs, the stop condition is
   **every single scored category ≥ target** (not just the average) from **all
   three delegates on the exact same final commit SHA**.
8. **Stall, oscillation & revert guards:** Commit before every score pass; if a
   change regresses a passing category without net gain, revert cleanly. If the
   lowest category stalls or oscillates for **2 consecutive rounds** (or two
   seats give contradictory asks on the same element), stop looping and resolve
   using the locked visual North Star + design principles (only escalating to an
   Owner Call for genuine product-direction conflicts).
9. **Autonomous craft judgment & continuous shipping:** For screen hill-climbs,
   do **not** pause or block waiting for the owner to approve mockups, council
   rounds, or single-screen PR merges. The coordinator locks a concrete visual
   North Star mockup up front, judges craft internally with the three-model
   council against that North Star and deterministic floor, and ships
   continuously.

## 3. Modes

### A. Council Review (Code, Plan, or Design)
Run all three delegates in parallel on the scoped diff, doc, or screenshots.
Ask each for a 1–10 score (overall or per category) plus concrete ranked
findings. Synthesize consensus findings, disagreements, and recommended next
steps. If you apply fixes, start a fresh round.

### B. Hill-Climb Loop (Two Phases)
Use a dedicated branch or worktree. Commit each verified jump so regressions
are easy to revert.

- **Phase 1 — Self-Baseline Climb (default start):** Compare only baseline vs.
  current build (no external competitor references). Climb until every category
  reaches the target threshold (default **≥ 9.0**) across all three delegates
  on the same commit. Stabilize and checkpoint before starting Phase 2.
- **Phase 2 — Competitive Benchmarking (opt-in, separate branch/worktree):**
  Include curated screenshots of reference apps in the review packet. Require
  the app to both meet the category threshold and outscore every reference app
  across categories.

### Gated Progression (Save Tokens on Multi-Round Climbs)
Do not invoke all three models on rough early passes unless the user asks for
full parallel from Round 1:

1. **Stage 1 (Lead reviewer):** Iterate with 1 delegate (default: Sol, or the
   fastest available seat) until every category meets the target.
2. **Stage 2 (Second reviewer):** Bring in the 2nd delegate (default: Opus).
   Fix its findings and re-verify until both pass.
3. **Stage 3 (Full council sign-off):** Run **all three delegates in parallel**
   on the exact same final commit SHA with fresh captures. If any delegate
   scores any category below target, fix, commit, and re-run all three on the
   new SHA.

Record skipped seats in earlier rounds as `not run`.

## 4. UI Capture & Dynamic Evidence Protocol

Reusable scripts beside this skill:
- `scripts/capture.mjs` (`--manifest <file> --out <round-dir>` or `--self-test`): captures the viewport/pointer matrix, 1:1 crops, `Rest | Hover | Focus | Active` strips, WAAPI/CDP motion filmstrips, and writes `floor.json` + `floor-summary.md`.
- `scripts/callout.mjs` (`--spec <spec.json> --out <callout.png>`): renders annotated before/after callouts with numbered arrows and legend.

When the subject is UI, static idle screenshots alone cannot evaluate
responsiveness, interactive components, or motion. Every UI council run uses a
frozen manifest plus dynamic evidence:

0. **Visual North Star mockup (Round 0, mandatory for UI/screen work):** Before
   editing screen code or running climb rounds, build a real, high-fidelity
   HTML/CSS visual screen mockup using the app's actual design tokens and
   synthetic records (covering desktop/phone, dark/light, and key states — never
   Mermaid flow diagrams alone). Render it to preview/PNG and archive it under
   `<run-dir>/mockups/` as the concrete visual target for both the builder and
   the council. Judge and lock it internally without blocking on the owner.
1. **Frozen capture manifest (Round 0):** Lock the exact capture list once and
   reuse it unchanged every round so scores cannot be gamed by dropping hard
   views. Include:
   - **Viewport & pointer matrix:** desktop tight (`1280×640`), standard
     (`1440×900`), wide (`1920×1080`) with fine pointer, plus mobile (`390×844`)
     with **coarse/touch emulation** (`hasTouch: true` / `pointer: coarse` so
     touch-target and typography media queries actually fire), across both dark
     and light themes (and collapsible rails open vs. closed where applicable).
   - **Stress & interactive states:** long truncating names, overdue/status
     badges, open drawers/side panels, modals, dropdowns/pickers, inline edits,
     and loading/empty/error states—not just tidy default screens.
   - **Interactive state strips:** 1:1 side-by-side crops of key controls in
     `Rest | Hover | Keyboard :focus-visible | Active/Selected`.
   - **Motion filmstrip contact sheets:** record key transitions (drawer/modal
     open, hover/focus, drag/reorder) via **Playwright video / CDP screencast**
     (or Web Animations API `currentTime` scrubbing—avoid flaky `setTimeout`
     screenshots) and slice 4–6 exact timestamped keyframes (`0ms / 50ms /
     120ms / 250ms / settled`) with `ffmpeg` into one PNG so all three models
     can judge easing, timing, and layout stability reliably.
2. **Programmatic UI floor (before every council round):**
   - **Responsiveness:** zero horizontal overflow (`scrollWidth <= clientWidth`)
     at every breakpoint, desktop one-screen fit where specified, and mobile
     coarse-pointer interactive targets ≥ `44×44px`.
   - **Interactivity & accessibility:** `axe-core` audit, keyboard `Tab` /
     `Escape` / focus-return verification, and zero console errors or unexpected
     layout shifts (CLS) on click/toggle.
   - **Motion:** inspect computed `transition-duration` / `animation-duration`
     tokens, run an **idle pixel-diff check** (verifying nothing flashes or
     pulses at rest), and verify `prefers-reduced-motion: reduce`.
   - **Attach the floor summary to every brief:** Include exact numbers (`axe`
     violations, min mobile target px, max overflow px, desktop fit delta,
     transition durations, idle diff %, reduced-motion pass/fail) so delegates
     score non-static categories on hard measurements + visuals.
3. **Surface budget, composite sheets & sentinel guard:** Cap each council pass
   at **~10–16 high-signal images** so vision models inspect every pixel
   instead of skimming. Pack responsive/theme grids, interactive state strips,
   and motion filmstrips into single labeled composite PNGs while keeping 1:1
   detail crops unscaled. For multi-screen apps, climb in two layers:
   - **Layer 1 (Shell & shared tokens):** Climb on a small **3-screen sentinel
     set** first to lock global typography, colors, spacing, radii, focus
     rings, and motion curves.
   - **Layer 2 (Per-screen passes):** Keep edits screen-local. Whenever a pass
     touches a shared CSS or token file, automatically re-run the programmatic
     floor + sentinel visual diff on already-passed screens so earlier `9.0+`
     screens never silently regress.
4. **Audit captures before sending:** Inspect every image yourself first. Fix
   capture-script bugs (blank backdrops, mid-animation glitches, stuck
   spinners, clipped viewports) before the council sees them so reviewers never
   waste a round scoring capture artifacts.
5. **Include 1:1 crops:** Provide full-resolution 1:1 crops of dense UI regions
   (headers, toolbars, inputs, cards, tables, small text) alongside full-page
   shots so downscaling never causes false clipping or sharpness deductions.
6. **Blind A/B check on milestones:** On Stage 3 full-council sign-off rounds,
   present baseline and current captures as **blinded Option A / Option B**
   (randomized order) so delegates must genuinely prefer the new build without
   knowing which is newer.
7. **Annotated before/after callouts:** At milestones and in the final report,
   produce annotated before/after visual comparisons (numbered arrows + brief
   legend of what changed) so the owner can inspect subtle improvements at a
   glance.

## 5. UI Scoring Rubrics

Use the user's custom categories if provided; otherwise default to the
**Expanded 14** rubric so responsiveness, interactivity, accessibility, and
motion are scored explicitly from Round 1:

- **Expanded 14 (default UI rubric):**
  1. Typography
  2. Color & contrast
  3. Spacing & rhythm
  4. Alignment
  5. Iconography
  6. Hierarchy & information density
  7. Consistency
  8. Interaction states
  9. Craft & polish
  10. Light/dark parity
  11. Accessibility
  12. Responsive behavior
  13. Motion
  14. Copy & voice
  *(plus Overall)*

- **Core 7 (optional lightweight rubric when requested):**
  1. Typography · 2. Hierarchy · 3. Spacing & density · 4. Color & contrast ·
  5. Iconography · 6. Consistency & polish · 7. Clarity *(plus Overall)*

## 6. Delegate Review Prompt Template

Give every delegate the exact same read-only brief (omitting target score,
round number, and prior scores):

- Scope & exact commit SHA (and image file paths for UI, including 1:1 crops,
  interactive state strips, motion filmstrips, and programmatic floor results).
- Explicit instruction: read-only, do not edit files, do not spawn subagents.
- Owner invariants to respect (do not penalize intentional design rulings).
- **Calibration anchors (include verbatim to prevent score drift):**
  - `6` = functional but visibly rough or inconsistent
  - `7` = clean default/template quality
  - `8` = strong shipped SaaS with noticeable polish gaps
  - `9` = craft-tier (Linear-grade), only subtle micro-polish remaining
  - `9.5+` = zero visible defects across every viewport, theme, and 1:1 crop
- Required output structure:
  1. **Scores table:** 1–10 (to 0.1) for each category + Overall (and columns
     for baseline / Option A vs. B / reference apps when supplied). If a
     category is not observable from the supplied visuals and programmatic
     floor report, write `no evidence` instead of guessing (does not count as
     passing).
  2. **Visible deltas:** Cite what concretely improved or regressed between the
     compared builds (no score bumps without visible evidence).
  3. **Ranked defects:** Concrete, evidence-backed issues holding each category
     back from a 10 (naming exact view/file/crop and what is wrong).
  4. **Capture defects (if any):** Flag anything that looks like a screenshot
     artifact separately from product defects.

## 7. Run Archive (`<run-dir>`) & Reporting Format

Keep all council artifacts (manifests, captures, raw delegate reviews, and
ledgers) **outside any public repository**—prefer the project's private plans
repo (e.g., `council/<YYYY-MM-DD>-<scope>/`) or `~/.council-runs/<project>/<run-id>/`:

```text
<run-dir>/
  manifest.json      # Frozen Round-0 routes, viewports, crops, transitions, owner invariants
  ledger.json        # Machine-readable round-by-round scores, SHAs, programmatic floor metrics
  ledger.md          # Human-readable summary (ready to paste into a PR description)
  rounds/
    r0-baseline/     # Baseline shots, 1:1 crops, state strips, motion filmstrips, floor.json
    r1/ ... rN/      # Per-round captures + raw Neon/Sol/Opus review markdown
  callouts/          # Annotated before/after visual diff PNGs
```

Keep raw uncompressed videos and temporary repo clones out of git; commit only
the compact manifests, ledgers, reviews, PNGs, and callouts.

If the work is on an open PR, update the **PR description** with a
`## Council review` section (do not spam round-by-round PR comments). If there
is no PR, put the same section in the final reply.

```markdown
## Council review

Rounds: N | Final SHA: `<sha>` | Target: ≥ 9.0 every category

| Delegate | Round 1 | Round 2 | Round 3 |
| :--- | :---: | :---: | :---: |
| Gemini 4 Neon | not run | not run | 9.2/10 |
| Codex GPT-6.2 Sol | 7.4/10 | 8.8/10 | 9.1/10 |
| Claude Opus 5.5 | not run | 8.7/10 | 9.3/10 |

### Final category scores (`<sha>`)

| Category | Neon | Sol | Opus |
| :--- | :---: | :---: | :---: |
| Typography | 9.2 | 9.1 | 9.4 |
| ... | ... | ... | ... |
| **Lowest category** | **9.1** | **9.0** | **9.2** |
| **Overall** | **9.2** | **9.1** | **9.3** |

- **Applied:** concise list of verified improvements.
- **Declined to hold scope / Owner invariants kept:** explicit list with reasons.
```
