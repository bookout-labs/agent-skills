# Skill Blueprint Template

A blueprint is a one-page, offline explanation of how a skill works, written for someone who will never read its code. It lives at `skills/<name>/blueprint/` and is listed in the gallery at `docs/index.html`.

## Layout

```
skills/<name>/blueprint/
  index.html            the page
  views/01-overview.mmd Mermaid source for each diagram
  views/01-overview.svg the rendered picture, shown by index.html
```

## Start

1. Copy this folder to `skills/<name>/blueprint/`.
2. Edit `views/01-overview.mmd`; add `02-…`, `03-…` for more views.
3. Render each source to an SVG beside it, for example `npx -p @mermaid-js/mermaid-cli mmdc -i views/01-overview.mmd -o views/01-overview.svg -b white`.
4. In `index.html`, add one section and one navigation link per view, and fill in its three cards.
5. Under each view's cards, list the TypeScript files that power that stage in its **Major TypeScript files powering this stage** strip: one pill per file, `<code>path/to/file.ts</code>` plus a role of three to six plain words, and a "See all N modules →" link to `#modules`.
6. Fill the **Major TypeScript Files** tab (`#modules`): group the files by stage, and give each a card with its path, line count, a short role and one or two plain sentences on what it does. The pills and this tab must name the same files.
7. Run `node scripts/check-hygiene.ts` from the repo root and fix everything it names.

## Rules the check enforces

- **Offline.** No remote scripts, styles, fonts or images.
- **Three cards under every view:** "What happens", "Why it matters", "How edge cases are protected".
- **Plain words only.** No file paths, file names, code identifiers, function calls, status codes or commit hashes on the diagrams or in the page text. Text inside `<code>` is exempt, which is why file paths appear only in the file pills and module cards.
- **Pictures are current and readable.** Every `.mmd` has a rendered `.svg` that contains all its labels, every `.svg` is shown by the page, and no shapes overlap or fall off the canvas.
- **Theme sync.** The page has a Light/Dark toggle and, when framed by a Progress Board, posts `foreman-ready` and takes its theme from `foreman-live` (checking the message origin).

## Judgment the check cannot make

Draw what the reader needs to trust the skill: where it starts, where it stops to ask or check, and what it hands back. Keep each view small enough to read at Fit zoom, and keep card text to two or three sentences.
