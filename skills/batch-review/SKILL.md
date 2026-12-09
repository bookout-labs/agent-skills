---
name: batch-review
description: Build a private interactive HTML batch review for owner decisions, including conflicting proposals, supersessions, comments and a receipt delivered to the T3 coordinator. Use when an owner needs to decide a batch of items.
---

# Batch review

Use this when an owner needs to make decisions across a batch. Write each item in plain language and state what the choice changes. Put conflicts, supersessions and any other choices that need early attention in **Start Here · Needs Your Call**.

## Set up a review

1. Create a private directory under the private root (`$AGENT_PRIVATE_ROOT`, else `privateRoot` in `~/.config/agent-tools.json` or `$AGENT_TOOLS_CONFIG`, else `~/private-work/`) with mode `0700`. Copy [server.mjs](templates/server.mjs), [index.html](templates/index.html) and [tokens.css](templates/tokens.css) into it. Keep the data, thread marker, drafts and receipt under the private root; the server refuses files elsewhere. Never commit them to a public repository.
2. Create `data.json` using [data.example.json](templates/data.example.json) as the schema. Give each item a stable ID, category, title, summary and allowed decisions. Set `priority: true` for early calls. Supply two labeled `comparison` entries for a conflict or supersession and include a `toggle` only when it records a separate choice. Each card already has a comment field. Keep the reusable example synthetic.
3. From the T3 coordinator, write its thread ID on the first line of a private `coordinator-thread` file. Set `REVIEW_COORDINATOR_THREAD_FILE` to that file. When omitted or missing, the server uses `T3CODE_THREAD_ID` if available. Launch with the T3-provided ACP environment for in-turn delivery. On a trusted local owner machine, set `REVIEW_T3_CLI` to the installed `t3` launcher to support submissions after the coordinator's turn ends. The server uses the configured thread only. It calls `T3_ACP_MCP_NODE` with the optional `T3_ACP_MCP_ENTRYPOINT`, then `acp-mcp-call t3_thread_send`. When T3 reports an inactive ACP caller or rejects its credential at the HTTP boundary, the owner-authenticated CLI can queue the message. Keep T3 credentials in the environment.
4. Run `PORT=4739 REVIEW_COORDINATOR_THREAD_FILE=./coordinator-thread node server.mjs` from the private directory, with `REVIEW_T3_CLI` configured if needed. `REVIEW_DATA_FILE` and `REVIEW_RECEIPT_FILE` override `data.json` and `receipt.json`. Open the printed loopback URL.

## Review experience

- The header shows `brandName` from `data.json`, else from the agent-tools config, else `Batch Review`. Use `tokens.css` throughout. Keep the deep navy `#111419` dark background, warm grey `#e6e4df` light background, DM Sans system fallback stack and orange `#f57f29` for the primary action and focus. Use the calm status roles with text labels.
- Keep the three live readings above the tabs. Show a stacked decisions bar, category bars that open a filtered catalogue, and reviewed versus pending progress. Count a decision only when the owner selects it.
- Keep side-by-side comparisons, explicit decisions and comments on the priority cards. Keep the full master-detail catalogue searchable. In the catalogue, `j` and `k` navigate, `a`, `h` and `d` choose Approve, Hold and Deny where allowed, and `c` focuses the comment.
- Submit saves a private atomic `0600` receipt before attempting coordinator delivery. Only an acknowledged T3 send is shown as delivered. Retry uses the saved submission. **Copy Summary** works for manual delivery even if the coordinator is unavailable.

## Verify before sharing

Use the synthetic dataset and a mock ACP executable to check `GET /`, `GET /api/review-data`, `POST /api/save-draft` and `POST /api/submit-review`. Confirm wrong Host, missing Origin and foreign Origin writes are rejected. Check the receipt mode and confirm a retry of an acknowledged submission sends nothing new. Verify both themes at 420×800 and 1280×800 in Chrome for horizontal overflow, console errors and page errors. Close the verification server when finished.
