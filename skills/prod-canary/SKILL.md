---
name: prod-canary
description: Configure, verify, and schedule a private read-only production data canary on an always-on Mac. Use to check known live records and alert the active T3 coordinator when invariants drift or recover.
---

Create the private canary directory with mode `0700`; `run-canary.mjs` defaults `--config` to `prodCanary.configPath` from `~/.config/agent-tools.json` (or `$AGENT_TOOLS_CONFIG`), else `~/private-work/prod-canary/canary.json`. Keep live configuration, record IDs, credentials, coordinator pointers, and state in private storage outside repositories and this skill. Keep examples here synthetic. Use [canary.example.json](templates/canary.example.json) as the config schema. Paths within the configuration resolve relative to the config file, and the auth file uses dotenv syntax. Use check IDs and titles suitable for coordinator messages.

From this skill directory, use Node 22.15 or newer.

```sh
/opt/homebrew/bin/node scripts/test-canary.mjs
/opt/homebrew/bin/node scripts/run-canary.mjs --config ~/private-work/prod-canary/canary.json --dry-run
/opt/homebrew/bin/node scripts/canary-service.mjs print-plist --config ~/private-work/prod-canary/canary.json
```

With the live config in place, run `canary-service.mjs start` with the same config flag in the Mac Studio GUI session. The launchd `StartInterval` defaults to 1,800 seconds. Use `--interval` to set an interval of at least 300 seconds. `install` stages the LaunchAgent for the next login, `start` loads it, `restart` reloads it, `status` reports whether it is loaded, and `stop` unloads and removes it. Keep one state path per scheduled instance. Use `--dry-run` for manual inspection while the service is active.
