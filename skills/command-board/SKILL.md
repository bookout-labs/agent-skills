---
name: command-board
description: "Launch or verify the private Command Board: one mobile-first screen over several local Progress Boards (App, Engine, Tools, optional Marketing) with combined progress and ETAs, a 1-tap 'Waiting on You' inbox, and a 'What Just Shipped' feed. Use for /command-board or when the owner wants every lane on one phone screen."
---

# Command Board

Aggregates local Progress Boards (see the `progress-board` skill) into one page. It reads each lane's `/api/state`, `/api/live-sync` and `/how-it-works.json`, and computes progress with progress-board's own `board-model.mjs`, so both boards show the same numbers. Decisions proxy to the lane's `POST /api/owner-reply`.

## Setup

```sh
BOARD=~/boards/command
mkdir -p "$BOARD/digests"
cp ~/.agents/skills/command-board/templates/{server.mjs,index.html,command-service.mjs} "$BOARD/"
cp ~/.agents/skills/command-board/templates/config.example.json "$BOARD/config.json"   # then set real lane ports
node ~/.agents/skills/command-board/templates/verify-command-board.mjs                  # must end "0 failed, 0 skipped"
node "$BOARD/command-service.mjs" start --dir "$BOARD"                                  # detached launchd job, 127.0.0.1:4725
tailscale serve --bg --https=4725 http://127.0.0.1:4725                                 # tailnet-only HTTPS
```

- Lane `url` must be `http://127.0.0.1:<port>` or `http://localhost:<port>`; the server refuses anything else. `publicUrl` is only the "Open board" link.
- Put `/shipped-digest` HTML files in `digestsDir`; they appear under **Shipped**.
- `command-service.mjs start|restart|status|stop|print-plist`; `--name <slug>` runs a second board.
- Never use Funnel, never bind another address, and leave the existing Serve ports 443 and 8443 alone.
- If `playwright` is not importable, run the verifier with `PLAYWRIGHT_MODULE=/path/to/node_modules/playwright`.
- If progress-board lives elsewhere, pass `--board-model <path>` (or `COMMAND_BOARD_MODEL`) to the server and the verifier.
