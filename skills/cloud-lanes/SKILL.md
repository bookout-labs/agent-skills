---
name: cloud-lanes
description: Route coordinator work across the 2 local Mac Studio slots and three background cloud lanes (Claude Cloud, Codex Cloud, Dot from Codex), then dispatch, collect PRs and assign the cross-family reviewer. Use for /cloud-lanes, planning a wave, or deciding whether a task may leave the Studio.
---

# Cloud lanes

Owner approval: Joe 2026-12-07 (#10). Coordinator-level only.

## 1. Plan with the router

Never hand-route. The router is the rule; `scripts/test-route-lane.mjs` proves it.

```sh
node ~/.agents/skills/cloud-lanes/scripts/route-lane.mjs --tasks tasks.json [--local-slots 2] [--cloud-slots 3] [--prefer claude-cloud|codex-cloud|dot-codex] [--json]
node ~/.agents/skills/cloud-lanes/scripts/route-lane.mjs --title "..." --kind unit --files src/a.py,src/b.py [--private-data] [--needs-local-db] [--needs-browser] [--needs-docker] [--needs-host-ops] [--cross-cutting] [--json]
```

`tasks.json` is an array (or `{ "tasks": [...] }`) of `{ id, title, kind, files, privateData, needsLocalDb, needsBrowser, needsDocker, needsHostOps, crossCutting, builderFamily }`. List every file or directory a task may touch. A task with no files runs alone in its wave. Dispatch wave 1 only; re-plan after it lands.

| Lane | Gets | Builder → reviewer |
| --- | --- | --- |
| `local-studio` (2 slots) | private data (`privatePathPatterns` dirs, default `private-work/`; `.env*`; `--private-data`), Playwright/e2e, browser, live UI/visual checks (`ui`), Docker, Postgres, migrations/`.sql`, Studio host ops | codex (Sol) → claude; `builderFamily: claude` flips it |
| `claude-cloud` (3 slots) | front-end static work: half or more of the files are `.tsx/.jsx/.css/...` or under `components/ui/styles` | claude → codex |
| `codex-cloud` (3 slots) | backend/TS/Python static checks, complexity fixes, refactors, unit tests, docs | codex → claude |
| `dot-codex` (1 job at a time) | `crossCutting` repo-wide or backlog chores; also takes a round-robin share when a batch has 3+ cloud tasks and no `--prefer` | codex → claude |

Local guards beat `--prefer`. Two tasks whose paths overlap (case-insensitive, directory-aware) never share a wave, local or cloud.

## 2. Before any cloud dispatch

- Synthetic or repo code only. A `cloudBlocked` task stays on the Studio; never paste private business records, client/deal data or anything from the private root into a cloud brief or a public repo.
- Cloud workers cannot read Studio files, the plans repo or team memory. Write a self-contained brief with GOAL, SCOPE (the exact files), ACCEPTANCE, VERIFY (commands runnable in a clean checkout), FORBIDDEN, and the batch branch to push to.
- No Grok lane (T8 freeze). The router rejects it.

## 3. Dispatch and collect

- **PR identity & approvals (K1/K9):** Local builders push and open PRs with `GH_TOKEN="$(~/.claude/orchestrate/bin/bot-token.sh --repo <owner/repo>)"` (cloud workers push a branch only; the coordinator opens the PR with the bot token). After cross-family review, approve the exact reviewed commit via `node ~/.claude/orchestrate/bin/approve.ts <pr> --repo <owner/repo> --builder <model> --reviewer <model> --head <sha>`.

Flags below were read from `--help` on the Studio on 2026-12-07 (Claude Code 2.1.337, codex-cli 0.174.0). No live cloud job was run while building this skill, so the first real dispatch on each lane is also its smoke test: record the printed ID/URL and confirm the collect step works before batching.

**claude-cloud**
- Dispatch: `claude --cloud "<brief>" -n <task-id>` (`--cloud` takes a description, or a session ID / claude.ai/code URL to attach). `--environment <ccpool_...>` targets a self-hosted environment. `--bg` is a *local* background session, not a cloud lane.
- Collect: open the PR the session pushed, or `claude --teleport <session_id>` to pull the session onto the Studio and finish it there.

**codex-cloud**
- Dispatch: `codex cloud exec --env <ENV_ID> --branch <batch-branch> "<brief>"` (`--attempts N` for best-of-N).
- Collect: `codex cloud status <TASK_ID>`, `codex cloud diff <TASK_ID>`, `codex cloud apply <TASK_ID> [--attempt N]` into a fresh worktree on a branch, run VERIFY locally, open the PR. `codex cloud list --env <ENV_ID>` finds lost task IDs.
- Known gap: openai/codex #50182 — the CLI could not resolve the newer saved environments (the app and engine repos) in 0.172. If `exec` fails to find the environment, use chatgpt.com/codex in the Studio Chrome: pick the environment, GPT-6.2 Sol at High, paste the brief as one line; results live on that page, so collect by copying the PR link it creates.

**dot-codex** (no local CLI; `dot` is not installed and no Codex skill/config wires it)
- Dot is Codex driven over Slack. Dispatch: post in the DM `slack.dotChannelId` a message starting with `slack.dotMention` and `[orch]`, followed by the brief (both from `~/.config/agent-tools.json` or `$AGENT_TOOLS_CONFIG`; the router prints `<SLACK_DM_CHANNEL>` / `<DOT_MENTION>` when unset). One job at a time.
- Collect: read the job's thread (Slack `slack_read_thread`) for the terminal reply `BUILT: PR <url> HEAD <sha>`, then `gh pr view <url> --json headRefOid` must equal `<sha>`; a mismatch means the PR moved, so review the actual head.
- Dot can push to the app repo; write access to the engine repo is unconfirmed. Route engine tasks elsewhere until a Dot PR there has landed once.

## 4. Review every collected PR

Every cloud-built PR gets a fresh review from the router's `reviewerFamily` at the PR's head SHA (note in the review brief: CI is green at this commit, do not rerun it). Weigh findings deterministically with `node ~/.claude/orchestrate/bin/weigh.ts --repo <dir> --commit <head>` and dispatch only what prints under `Fix`. A cloud worker's own test report is not verification. Missing or failed collect is a halted task: re-plan it, don't re-dispatch blind, because the first job may still land.
