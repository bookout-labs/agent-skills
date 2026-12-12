# Agent Skills

Sixteen reusable skills for coding agents (Claude Code, Codex, Gemini and others), plus the shared command-line tools and rules they rely on. Everything personal — names, repositories, channel IDs, private folders — lives in one private config file outside this repository.

Browse them visually in the offline gallery: [docs/index.html](docs/index.html).

For a project of any kind, start with the [Time Warp field guide](skills/time-warp/README.md). The [offline worksheet](skills/time-warp/project.html) works on its own, without an agent or installation.

## Quickstart

Requires Node 24 or newer; every script is plain TypeScript that Node runs directly, with no build step.

```sh
cp agent-tools.example.json ~/private-work/agent-tools.json   # then edit it
node install.ts --config ~/private-work/agent-tools.json
node install.ts --check                                        # exits 2 if any link has drifted
```

`install.ts` links this checkout into your home folder, so a `git pull` updates every agent at once:

| From this repo | Linked at |
| --- | --- |
| `skills/<name>` | `~/.agents/skills/<name>` |
| `bin/*` (not `test-*.ts`) | `~/.claude/orchestrate/bin/*` |
| `rules/*` | `~/.claude/rules/*` and `~/.gemini/config/rules/*` |
| `--config <file>` | `~/.config/agent-tools.json` |

Re-running is safe. Anything already at a target that is not the right link is moved — never deleted — into `~/.local/share/agent-skills-backup-<timestamp>/`. Use `--dry-run` to preview and `--home <dir>` to install somewhere else.

## Automatic Sync (macOS)

```sh
node sync.ts install-agent --config ~/private-work/agent-tools.json --extra-repo ~/private-work
```

Every 30 minutes (`--interval <seconds>`) a LaunchAgent fast-forwards this checkout and each `--extra-repo`, then runs `install.ts` to link anything new. A repo that is dirty or not on its default branch is skipped untouched. Logs go to `~/Library/Logs/agent-skills-sync.log`; `node sync.ts status`, `print-plist`, `uninstall-agent` and a one-off `node sync.ts --dry-run` are also available.

## Private config

Skills read their personal settings from `~/.config/agent-tools.json` (or the file named by `AGENT_TOOLS_CONFIG`) and fall back to generic defaults. [agent-tools.example.json](agent-tools.example.json) shows every key with placeholder values. Keep your real copy in a private folder and point `install.ts --config` at it.

## Skill Blueprint Convention

A skill may carry `blueprint/`: an offline page that explains how the skill works in plain language, with diagrams and three short cards under each one. Copy [blueprint-template/](blueprint-template/) to start; its [guide](blueprint-template/README.md) covers the rules, and `scripts/check-hygiene.ts` validates every blueprint.

## Skills

| Skill | What it is for | Blueprint |
| --- | --- | --- |
| [app-audit](skills/app-audit/SKILL.md) | Grades every screen of an app against one map of how the app fits together, then lays out a fix plan the owner can approve. | planned |
| [batch-review](skills/batch-review/SKILL.md) | Builds one interactive page where the owner makes a batch of decisions, with conflicts shown first and a receipt sent back. | planned |
| [blueprint](skills/blueprint/SKILL.md) | Turns a short spec and one diagram per stage into an offline, plain-language page showing how a system works; `bp init \| render \| build \| check` is the repeatable generator for every skill blueprint. | [blueprint](skills/blueprint/blueprint/index.html) |
| [cloud-lanes](skills/cloud-lanes/SKILL.md) | Decides which work stays on local machines and which goes to background cloud workers, and picks a reviewer from another model family. | planned |
| [code-audit](skills/code-audit/SKILL.md) | A read-only scan of a codebase's craft, architecture, security, reliability and tests, using repeatable probes. | planned |
| [command-board](skills/command-board/SKILL.md) | One phone-sized screen over several Progress Boards: combined progress, what waits on you, and what just shipped. | planned |
| [council](skills/council/SKILL.md) | Three models from different providers review the same work, score it, and climb toward a better version together. | planned |
| [factory-scorecard](skills/factory-scorecard/SKILL.md) | A weekly friction audit of the build pipeline from merged changes, failed checks and handoffs, ending in three priority decisions. | planned |
| [merge-queue-guard](skills/merge-queue-guard/SKILL.md) | Sorts failed checks into real breaks and flaky ones, retries a confirmed flake once, and flags the ones that keep coming back. | planned |
| [perf-audit](skills/perf-audit/SKILL.md) | Repeatable performance budgets for bundle size, test time, page routes, payloads and database query plans. | planned |
| [prod-canary](skills/prod-canary/SKILL.md) | A scheduled read-only look at known live records that raises an alert when something drifts and again when it recovers. | planned |
| [progress-board](skills/progress-board/SKILL.md) | A local page that shows in five seconds how far a project is, what is live, what is in flight, what is blocked and what waits on the owner. | planned |
| [prose-audit](skills/prose-audit/SKILL.md) | Moves enforceable rules out of agent instructions into checks, then runs a blinded test to keep only the writing that earns its place. | planned |
| [shipped-digest](skills/shipped-digest/SKILL.md) | A one-page summary of what just went live, with before and after pictures and links, readable in about ninety seconds. | planned |
| [time-warp](skills/time-warp/SKILL.md) | Predict the outcome, work backward and rehearse the whole project before committing. Use the [field guide](skills/time-warp/README.md) for decisions, events, creative work and more. | [software blueprint](skills/time-warp/blueprint/index.html) |
| [walkthrough](skills/walkthrough/SKILL.md) | Turns a screen-and-voice walkthrough recording into build waves that can run side by side and a short decision review. | planned |

## Checks

```sh
node scripts/check-hygiene.ts   # private strings, skill metadata, TypeScript-only scripts, blueprints
node scripts/run-tests.ts       # every unit test suite that needs no browser
```

CI runs both on every pull request and on pushes to `main`.
