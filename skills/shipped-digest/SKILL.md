---
name: shipped-digest
description: "Build a one-page 'What Just Shipped' HTML digest (before/after screenshots, one-line changelog, live-route and PR links) after a wave deploys to production, so the owner can review it in 90 seconds. Use for /shipped-digest or right after a production deploy."
---

# Shipped Digest

Run this once a wave is live in production. One self-contained `.html` per wave.

## Workflow

1. **Collect** for each shipped change: a stable `id`, a title, one plain-English changelog line a non-engineer understands, the live `route`, the PR URL, and before/after screenshots. Capture "after" on production; "before" comes from the previous release (a new screen has only "after").
2. **Keep screenshots private.** Put the manifest and its screenshots in one folder outside every git repo (for example `~/shipped-digests/<date>-<wave>/`). Image paths in the manifest are relative to that folder.
3. **Write the manifest**, starting from `templates/digest.example.json`. `baseUrl` is the production app origin (`productionBaseUrl` in `~/.config/agent-tools.json` or `$AGENT_TOOLS_CONFIG`, e.g. `https://app.example.com`); routes are relative paths like `/deals`.
4. **Build:**

   ```bash
   node ~/.agents/skills/shipped-digest/scripts/build-digest.mjs \
     --manifest ~/shipped-digests/2026-12-07-wave-12/digest.json \
     --out ~/shipped-digests/2026-12-07-wave-12/digest.html
   ```

   Exit 0 prints the written path. Exit 2 lists every manifest problem; fix them all and rerun. The builder refuses an output or screenshot inside a git repository. `--allow-repo` overrides that only when the repo is private and the owner asked for it.
   `--from-prs` reads each item's `prUrl` body (`gh pr view --json body`) and fills a missing `changelog` from the first paragraph under `## What changed and why`, plus `risk`, `howToCheck` (`Success:`/`Failure:` lines) and `rollback` when the PR has them. Hand-written fields win; an older PR without those headings still needs a hand-written `changelog`.
   `--relative-images` links screenshots instead of embedding them (for a Progress Board that serves the folder); the default embeds them so the file works offline anywhere.
5. **Show it:** `html_preview` + `html_render` with the output path in T3, the Preview drawer, or mount it in the Progress Board as an iframe (it answers the board's `foreman-ready` / `foreman-live` theme handshake; append `#theme=dark` to the src to paint dark from the first frame). Send the owner the path and the item count, nothing more.

## Verify

```bash
node --test ~/.agents/skills/shipped-digest/scripts/test-digest.mjs ~/.agents/skills/shipped-digest/scripts/test-pr-explanation.ts
```

Require 0 failures and 0 skips on Studio. The browser suite drives Playwright's cached Chromium (or `DIGEST_CHROME`) and skips only when no Chromium exists.
