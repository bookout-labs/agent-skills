---
name: app-audit
description: "Audit application views, data and journeys against a canonical App Map. Run a 14-point craft audit and live spatial probe, apply deterministic grade caps, and triage fixes in a six-tab Audit Board. Use for /app-audit, app redesigns, or grading every screen."
---

# App Audit

A repeatable audit that turns "the app feels off" into a graded roster of every view, a map of how the app fits together, and a triaged fix plan the owner can approve from a local board. It works on any stack. Nothing here assumes a framework, a database or a host.

The output is an **audit directory** (`<audit-dir>`) with this shape:

```
<audit-dir>/
  app-map.json  app-map.md  roster.json          Phase 0 (contract for every lens)
  map/layer1.svg  map/layer2-<domain>.svg ...    Phase 0 (rendered Mermaid ELK maps)
  map/*.mmd                                      Phase 0 (Mermaid sources)
  lens-a-data.json  lens-a-data.md               Phase 1, Lens A
  lens-b-visual-spatial.json  lens-b-*.md        Phase 1, Lens B
  lens-c-actions-journeys.json  lens-c-*.md      Phase 1, Lens C
  screenshots/<view-id>-desktop.png  ...-phone.png
  audit-unified.json                             Phase 2 (built, never hand-edited)
  decisions.json  receipts/                      Phase 3 (written by the board)
```

**Keep `<audit-dir>` outside any public repository.** It holds screenshots and store statistics from a live system. Commit nothing from it until the privacy scan in the Verification Checklist passes.

## Templates

All in `templates/` beside this file. Zero npm dependencies; Node 20+.

| File | Purpose |
| --- | --- |
| `rubric.json` | Grade rules, the 14-point checklist and browser thresholds. Copy to the audit directory to override scoring. |
| `build-unified.mjs` | `node build-unified.mjs --dir <audit-dir> [--strict]` joins the map and lenses into `audit-unified.json`. `--self-test` checks caps, design evidence and wave conflicts. |
| `spatial-probe.mjs` | Measures layout, native touch targets, themes, keyboard focus and design principles. Use the same invocation in Lens B and the PR acceptance criteria. |
| `server.mjs` | Serves the board on `127.0.0.1`. |
| `index.html` | The six-tab Audit Board. The server serves `<audit-dir>/board/index.html` when present, else this file. |

Use the templates in place, or copy them into `<audit-dir>/board/` if the audit needs its own edits.

---

## Phase 0 — Discovery, layered App Map, canonical roster

Goal: every later step reads one shared contract, so no two lenses ever grade different things under the same name.

### 0.1 Discover

Read the code; do not guess from the UI alone. Record a `file:line` for every item.

- **Views**: router config and route files, page directories, navigation menus, tab sets, modals and drawers opened by state, deep-link handlers, desktop windows. A tab or modal that holds its own job is its own view.
- **Endpoints**: server routes, RPC handlers, GraphQL resolvers, background jobs, webhooks, and what each view calls (grep the fetch/client layer).
- **Styles**: global stylesheets, design tokens, theme files, component-scoped CSS, utility config. Count distinct radii, font sizes, colors and spacing values here; Lens B needs them.
- **Stores**: database schemas and migrations, ORM models, caches, object storage, local storage keys, third-party sources.

Useful one-liners (adapt to the stack): `rg -n "path:|route\(|createBrowserRouter|<Route" src`, `rg -n "fetch\(|axios|\.get\(|\.post\(" src`, `rg -n "CREATE TABLE|model |schema\(" .`, `rg -c "border-radius" -g '*.css'`.

### 0.2 Layer 3 first: the machine graph

Write `<audit-dir>/app-map.json`. It is the contract; the SVGs are drawn from it.

```json
{
  "app": { "name": "Example App", "base_url": "http://127.0.0.1:3000" },
  "views": [
    { "id": "orders-list", "name": "Orders list", "route": "/orders", "domain": "orders", "kind": "screen", "file": "src/routes/orders.tsx:14" }
  ],
  "nodes": [
    { "id": "orders-list", "kind": "view", "label": "Orders list", "domain": "orders", "file": "src/routes/orders.tsx:14" },
    { "id": "api-orders", "kind": "endpoint", "label": "GET /api/orders", "domain": "orders", "file": "server/orders.ts:40" },
    { "id": "db-orders", "kind": "store", "label": "orders table", "domain": "orders", "file": "db/schema.sql:88" }
  ],
  "edges": [
    { "from": "orders-list", "to": "api-orders", "type": "reads", "file": "src/routes/orders.tsx:31" },
    { "from": "api-orders", "to": "db-orders", "type": "reads", "file": "server/orders.ts:52" }
  ],
  "layers": [
    { "id": "layer1", "title": "System Atlas", "file": "layer1.svg", "level": 1, "overlaps": 0, "crossings": 0 },
    { "id": "layer2-orders", "title": "Orders", "file": "layer2-orders.svg", "level": 2, "overlaps": 0, "crossings": 0 }
  ]
}
```

- For wave planning, list shared sources and screenshot baselines in view `files[]` and `baselines[]`, or link views to stylesheet, script, or baseline nodes by id.
- Use edge types such as `reads`, `writes`, `navigates_to`, `gated_by`, `syncs_from`, `redirects_to`, and `uses` for shared assets.
- Every edge names two existing node ids (`build-unified.mjs` warns otherwise).
- Also write `app-map.md`: one short section per domain listing its views, endpoints and stores with `file:line`, so an agent can grep it without parsing JSON.

### 0.3 Layers 1 and 2: Mermaid ELK SVGs

- **Layer 1 — System Atlas**: one diagram, domains and the major stores/externals only (8–20 nodes). It answers "what are the big parts and how does data move between them".
- **Layer 2 — Domain Zooms**: one diagram per domain, 10–25 nodes each, views → endpoints → stores. Split a domain that needs more than 25 nodes.
- Labels are plain English ("Orders list", "Saves an order"), never raw identifiers. Use node ids equal to the `app-map.json` ids so the board's inspector can find them.

Each `.mmd` file starts with:

```
---
config:
  layout: elk
  htmlLabels: false
  flowchart:
    htmlLabels: false
---
flowchart LR
```

Render (ELK ships inside mermaid-cli 11.4.2):

```
npx -y @mermaid-js/mermaid-cli@11.4.2 -i map/layer1.mmd -o map/layer1.svg -c mermaid.json -p puppeteer.json
```

with `mermaid.json` = `{"htmlLabels": false, "flowchart": {"htmlLabels": false}}`. `-p puppeteer.json` is only needed when Puppeteer cannot download its own browser: `{"executablePath": "<path to an installed Chrome or Chromium>", "headless": "shell"}`. `htmlLabels: false` keeps labels as SVG text, so the SVG renders anywhere and the board can measure it.

**Every SVG must have 0 node overlaps and 0 edge crossings.** Open the board's App Map tab: the toolbar reports `N overlaps · M crossings` for the loaded layer, and `window.auditMapCheck()` returns `{nodes, edges, overlaps, crossings}` for browser automation. To fix a non-zero result: change `LR`/`TB`, reorder node declarations, split the diagram, or add an intermediate node. Record the final counts in `layers[]`.

### 0.4 Lock the roster

Write `roster.json` = `{ "views": [ ...the views[] array... ] }` and freeze it. **Do not launch any lens until the roster is locked.** If a lens finds a view the roster missed, it reports it as a finding; the coordinator adds it to the roster and the other lenses score it before Phase 2. `build-unified.mjs` warns on any lens id not in the roster and any roster view a lens skipped.

---

## Phase 1 — Three parallel specialist lenses

Run the three lenses in parallel (separate agents or sessions). Each gets: the roster, `app-map.json`, `rubric.json`, how to reach the running app, and its section below. Each writes `<audit-dir>/lens-<x>-*.json` (machine contract) and a short `.md` with its reasoning. Scores are 0–5 per `rubric.json`; a lens that thinks in 0–100 divides by 20.

Every lens entry may carry `findings[]`:

```json
{ "id": "orders-list-b1", "title": "Status column overflows at 390px", "priority": "P1", "bucket": "wave0", "file": "src/routes/orders.css:22", "evidence": "screenshots/orders-list-phone.png" }
```

`bucket` is `wave0` (surgical, independent), `time_warp` (cross-cutting refactor across many views) or `standalone` (independent but larger). `disposition` is `keep | merge | hide | retire`.

### Lens A — Data and source map → `lens-a-data.json`

Read-only against the live or production store. **Never write.** Use a read-only role or replica where possible; run only `SELECT`/`COUNT`/schema queries; never print personal records, only counts and ratios.

- For each view: which store/column feeds each visible field, its fill rate across the records the view shows, and whether the view reads the store the code says it does.
- Across stores: row counts, orphan tables (no reader in `app-map.json`), dead tables (no rows or no writes in a long time), broken or missing constraints and gates (foreign keys, NOT NULL, uniqueness, access checks the UI relies on).
- Scores: `data` (real, correct, current records shown; 0 = empty, fake or wrong), `complete` (fields and states the job needs are present and filled).

```json
{
  "views": [
    { "view_id": "orders-list", "scores": { "data": 4, "complete": 3 }, "disposition": "keep",
      "sources": [ { "field": "Status", "store": "orders", "column": "status", "fill_pct": 98, "file": "server/orders.ts:52" } ],
      "findings": [], "notes": "..." }
  ],
  "stores": [ { "name": "orders", "kind": "table", "rows": 1200, "fill_pct": 91, "status": "used", "read_by": ["orders-list"], "notes": "" } ],
  "constraints": [ { "name": "orders.customer_id -> customers.id", "status": "missing", "notes": "orphans possible" } ]
}
```

Store `status`: `used | orphan | dead`. Constraint `status`: `ok | broken | missing`.

### Lens B — Visual craft → `lens-b-visual-spatial.json`

Use a populated or state-specific fixture. Run the probe on each roster view. Preserve the JSON in the Lens B entry and add `scores` (`spatial`, `format`), disposition and findings.

```sh
node <skill-dir>/templates/spatial-probe.mjs --url <url> --view-id <id> \
  --click '<optional selector>' --wait-for '<ready selector>' \
  --screenshot-dir <audit-dir>/screenshots --out <temporary-view-evidence.json>
```

- The probe runs the desktop and native coarse-pointer portrait/landscape matrix in `rubric.json`. It captures canonical 1440×900 and 390×844 shots plus the other theme/viewport combinations. Use `--workspace false` for screens designed to page-scroll.
- Auto-detection uses CSS and theme markup. Use `--themes light,dark,color-assist-dark` or `--config` with a `themes` array of objects such as `{"name":"Color Assist Dark","scheme":"dark","contrast":"more","click":["#appearance","#assist-dark"],"wait_for":"[data-theme=assist-dark]"}`. A theme can set a root `attribute` or `class` and specify a `target`. Supply shipped themes and setup selectors when detection cannot reach them.
- Preserve the view and state command in the PR acceptance criteria. To audit empty or loading states, use `--empty-state` or `--loading-state --delay-api '/api/projects*'`. Config can provide `state.kind`, ordered `state.steps` using `click` and `wait_for`, `wait_for_hydrated`, `actionable: false` for read-only empties, and `selectors` for app-specific surfaces and placeholders.
- Review the 14-point checklist alongside the probe. For S11 use the actual pane seams, for S12 compare both scroll positions, for S13 dock then visit and leave detail at phone size, and for S14 close layered dialogs and switch records while a request is pending. Record reproducible paths in findings.

### Lens C — Actions, speed, journeys, consistency → `lens-c-actions-journeys.json`

- **Controls**: click every interactive control on every view; record total and working. A control that does nothing, errors, or saves without the change persisting is broken.
- **State survival**: for each view, does the state survive a deep link (paste the URL in a new tab), a reload, and a remount (navigate away and back)?
- **Speed**: time to usable content (first meaningful records) on a warm load; note slow endpoints.
- **Journeys**: the 3–8 jobs users come to do, end to end across views (e.g. find a record, edit it, see the change everywhere). Status `pass | partial | fail`.
- **Consistency**: the same record, count, label or action shown on two screens must agree. Status `pass | fail`.
- **When the project installs `e2e`:** Lens B/C agents may drive synthetic views through the registered `e2e` MCP server (`open_session`, `call`, `close_session`) for live screenshots, semantic locator checks, and interactive exploration, or run `e2e explore` locally on synthetic fixtures to surface extra edge-case defects (never against production data or in required PR CI).
- Scores: `actions` (0 = nothing on the view works), `effective` (0 = the job this view exists for cannot be done), `speed`.

```json
{
  "views": [
    { "view_id": "orders-list", "scores": { "actions": 4, "effective": 4, "speed": 3 }, "disposition": "keep",
      "controls": { "total": 12, "working": 11 }, "latency_ms": 820,
      "state_survival": { "deep_link": true, "reload": true, "remount": false }, "findings": [], "notes": "..." }
  ],
  "journeys": [ { "id": "j1", "name": "Find and update an order", "views": ["orders-list", "order-detail"], "status": "partial", "steps": ["Search: pass", "Save: fail"], "notes": "" } ],
  "consistency": [ { "id": "k1", "check": "Open-order count matches between list and dashboard", "status": "fail", "views": ["orders-list", "dashboard"], "notes": "" } ]
}
```

---

## Phase 2 — Deterministic weighted, hard-capped scoring and triage

```
node <skill-dir>/templates/build-unified.mjs --dir <audit-dir>
```

Use the emitted grades and cap reasons. The hard cap covers zero or missing Data, Actions and Effective scores. The craft cap uses the Lens B spatial, theme and design evidence and preserves raw scores for review. Schedule parallel work using `wave_conflicts`: disjoint views can proceed independently and connected groups sharing files need one owner or a sequenced plan.

The builder assigns disposition, priority and Wave 0, Time-Warp or standalone buckets. Resolve validation warnings or record why they stand before showing the board. Use `--strict` to fail on warnings.

---

## Phase 3 — The six-tab Audit Board

```
node "<skill-dir>/templates/board-service.mjs" start --kind audit --dir "<audit-dir>" \
  --server "<skill-dir>/templates/server.mjs" --coordinator-thread-file "<coordinator-thread-file>"
```

- Pass `--port` to override 4750 and `--server` to select a customized server. The macOS user service returns the loopback URL. Repeat `start` to reuse it after a handoff.
- **Routes**: `/` (board), `/api/audit`, `/api/map` (`app-map.json` + layer list), `/api/decisions`, `POST /api/decision`, `/screenshots/<file>` and `/map/<file>`. File routes accept one plain filename with an allowed extension, and resolve with `realpath` on both the root and the file, so `..`, encoded slashes and symlinks pointing outside the folder are refused (400/403/404).
- The decision bar and per-view comments save locally and relay to the thread named in the coordinator file. Update the file at each handoff. Omit `--coordinator-thread-file` for a board without a coordinator.

Tabs:

1. **Overview & Plan** — views scored, average, grade distribution, grade caps and shared files, the three plan buckets, decision bar and history, validation warnings.
2. **App Map** — layer switcher, pan (drag), zoom (wheel, +/−), Fit, 100%, node search, node inspector (kind, `file:line`, in/out edges), live overlap/crossing count.
3. **All Views** — sortable, filterable table of every view and dimension; a row opens a modal with desktop/phone screenshots, raw and effective scores, cap reasons, overlaps, findings, speed and state survival, and a comment box.
4. **Journeys & Consistency** — Lens C journeys and cross-screen checks.
5. **AI-Slop & Spatial** — checklist hits, spatial probe counts and design principles.
6. **Data Source Map** — stores (rows, fill, used/orphan/dead), constraints, and sources per view.

The board supports light and dark themes. Its tabs are document-style views with vertical page scroll.

In T3 Code, open it in the Preview drawer with `preview_open(target: { kind: "environment-port", port: <port> })`; otherwise give the user the URL.

---

## Verification Checklist (mandatory before reporting the audit)

- [ ] `node build-unified.mjs --self-test` and `node spatial-probe.mjs --self-test` pass. Check that the unified craft reasons match Lens B evidence.
- [ ] `build-unified.mjs --dir <audit-dir>` reports no unresolved warnings; every roster view has all seven scores.
- [ ] Every map SVG reports **0 overlaps · 0 crossings** on the App Map tab (or `auditMapCheck()`), and `layers[]` records it.
- [ ] Probe every board tab for zero console errors, horizontal overflow, contrast failures and undersized coarse-pointer targets.
- [ ] Traversal is refused: `curl --path-as-is http://127.0.0.1:<port>/map/../app-map.json`, `/screenshots/..%2Fdecisions.json` and a symlink planted in `screenshots/` pointing outside all return 400/403/404.
- [ ] A test decision saves to `decisions.json`, writes a receipt, and reports the relay status honestly.
- [ ] **Privacy scan before any commit to a repository**: grep the files you intend to commit for real names, emails, phone numbers, addresses, tokens, internal hostnames and record contents; screenshots of live data are never committed to a public repository. Prefer committing only the skill templates and aggregate findings.

## Pitfalls

- Grading before the roster is locked: lenses drift onto different view ids and the join silently drops scores.
- Scoring from screenshots alone: a view can look complete over an empty or stale store. Lens A must trace each field to its source.
- Treating hard-capped views as "polish" work: a D/F with Data = 0 is a data or wiring bug, usually Wave 0 or a Time-Warp data batch.
- Writing to the live store during Lens A. It is read-only, always.
- Hand-editing `audit-unified.json`. Fix the lens file and rebuild.
