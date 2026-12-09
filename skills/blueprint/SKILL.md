---
name: blueprint
description: "Build a plain-English, interactive blueprint page for any system: Mermaid ELK diagrams drawn and collision-checked in a real browser, three summary cards per view, a per-stage strip and full tab of the major TypeScript files, mountable on a Progress Board or shown inline in T3 chat. Use for /blueprint, a how-it-works page, or an owner-facing system drawing."
---

# Blueprint

One `blueprint.json` plus one Mermaid file per view becomes one offline page. The diagrams and the summary cards speak the reader's language. Code lives only in the file strip under each view and in the Major TypeScript Files tab.

`bp` below means `node <this skill's folder>/scripts/bp.ts`. `bp help` lists every option.

| Step | Command | Passes when |
| --- | --- | --- |
| 1. Scaffold | `bp init <dir> --title "<name>"` | `blueprint.json` and `views/01-overview.mmd` exist. Fill every `{{fill: …}}` slot. |
| 2. Draw | `bp render <dir>` | Every view renders to SVG with 0 label overlaps and 0 connector crossings. |
| 3. Assemble | `bp build <dir> --root <source>` | `<dir>/index.html` is written, with line counts read from the real files. |
| 4. Check | `bp check <dir> --root <source> --strict` | `RESULT: PASS (0 fail, 0 note)`. |

Each command exits 0 on pass, 1 on fail and 2 on a usage error, and takes `--json`. A `FAIL` line blocks. A `note` never blocks unless you pass `--strict`, but read each one. Repeat steps 2 to 4 after any edit; `bp check` names a stale picture or page.

## Writing the spec

Start from what `bp init` writes; [templates/blueprint.json](templates/blueprint.json) shows every field. One view per stage: a short nav label, a heading, a one-sentence lead, the diagram, its alt text read aloud, and the three cards: *What happens*, *Why it matters*, *How edge cases are protected*. `safeguards`, `modules` and `links` are optional.

- **`modules`** lists every major `.ts` file in groups, each with its role and what it consists of. With `--root`, `bp build` counts the lines and `bp check` fails on any listed file that does not exist. Without a root, give `lines` yourself.
- **`files`** on a view is that stage's strip: the few files that power it, each with a short summary. List the same files in `modules`, or `bp check` notes it.
- Wrap code names in backticks in any text field. They render as `<code>`, the only place a file name, flag or identifier may appear.
- `links` are relative paths to engineering docs, shown in the footer.

## Drawing the views

Write each diagram for the person who approves the system, not the person who builds it.

- Say what the reader sees and does, in plain words. No file names, CLI flags, function calls, `snake_case` names, status codes or commit ids on a diagram; `bp check` fails each one.
- Keep the `%%{init: {"layout": "elk", "flowchart": {"htmlLabels": false}}}%%` line the template starts with.
- Use dashed arrows (`-.->`) for loops back and failure paths, and label every branch out of a check.
- Give each node one class from the palette. The page legend shows the same five.

| Class | Shape | Use it for |
| --- | --- | --- |
| `stage` | `["…"]` | A main stage of the system |
| `step` | `["…"]` | A smaller step inside a stage |
| `worker` | `(["…"])` | A person or agent doing the work |
| `gate` | `{{"…"}}` | A check, decision or hard stop |
| `terminal` | `(["…"])` | Where it starts and the outcome |

When `bp render` names a collision, reword the long label, split the node, or reorder the edges, then render again. Never pass `--no-overlap-check` for a page someone will approve.

`bp render` runs the pinned Mermaid CLI through `npx` against local Chrome. It looks at `--chrome`, then `CHROME_PATH`, then an installed Chrome or Chromium, then the newest Playwright Chromium. The first run needs the network to fetch the Mermaid CLI package; later runs use the npx cache.

## Showing the page

- **Progress Board.** Mount `<dir>/index.html` as the board's blueprint. The page posts `foreman-ready` to its parent and follows the light or dark theme the board sends back in `foreman-live`, from its own origin only. On its own it follows the system theme, `?theme=dark`, or its toggle.
- **T3 chat.** Run `bp build <dir> --inline <out.html>` and pass that file to `html_preview`, then `html_render`. The fragment has no page background or outer card, uses T3's `--foreground`, `--card`, `--border`, `--primary`, `--secondary` and `--muted-foreground`, and carries the pictures inline with the same tabs, zoom and pan.

## Keep it shareable

`bp check` fails on any home-directory path or secret in the folder and on any external URL in the page or pictures. Use made-up examples in a public repository, and refer to real records by ID only.

This skill's own blueprint is in [blueprint/](blueprint/blueprint.json): run `bp render blueprint`, `bp build blueprint --root .` and `bp check blueprint --root . --strict` from this folder.
