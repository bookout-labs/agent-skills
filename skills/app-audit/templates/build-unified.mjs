#!/usr/bin/env node
// Joins the App Map and the three lens files into audit-unified.json. Zero dependencies.
//   node build-unified.mjs --dir <audit-dir> [--rubric <file>] [--strict]
//   node build-unified.mjs --self-test
// Reads <audit-dir>/app-map.json (roster: <audit-dir>/roster.json when present),
// lens-a-data.json, lens-b-visual-spatial.json, lens-c-actions-journeys.json and rubric.json
// (<audit-dir>/rubric.json, else the copy beside this script). Repeatable and deterministic.
import { readFileSync, writeFileSync, renameSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, basename, resolve, posix } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GRADES = ["A", "B", "C", "D", "F"];
const BUCKETS = ["wave0", "time_warp", "standalone"];

function args(argv) {
  const out = { strict: false, selfTest: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") out.dir = argv[++i];
    else if (a === "--rubric") out.rubric = argv[++i];
    else if (a === "--strict") out.strict = true;
    else if (a === "--self-test") out.selfTest = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const readOptional = (file, fallback) => (existsSync(file) ? readJson(file) : fallback);

export function gradeView(scores, rubric) {
  const dims = rubric.dimensions;
  const max = rubric.scale.max;
  const missing = Object.keys(dims).filter((d) => !Number.isFinite(scores[d]));
  const value = (d) => (Number.isFinite(scores[d]) ? Math.min(max, Math.max(rubric.scale.min, scores[d])) : 0);
  const weighted = Object.entries(dims).reduce((t, [d, { weight }]) => t + value(d) * weight, 0);
  const pct = Math.round((weighted / (max * rubric.total_weight)) * 100);
  const raw = rubric.grades.find((g) => pct >= g.min_pct).grade;
  const cap = rubric.hard_cap;
  const zeros = cap.dimensions.filter((d) => value(d) === 0 && (cap.missing_counts_as_zero || Number.isFinite(scores[d])));
  if (!zeros.length) return { weighted: round2(weighted), pct, raw_grade: raw, grade: raw, cap_reason: null, missing };
  const ceiling = pct >= cap.cap_d_min_pct ? "D" : "F";
  const grade = GRADES.indexOf(raw) < GRADES.indexOf(ceiling) ? ceiling : raw;
  const label = zeros.map((d) => `${dims[d].label} = 0${Number.isFinite(scores[d]) ? "" : " (unscored)"}`).join(", ");
  return { weighted: round2(weighted), pct, raw_grade: raw, grade, cap_reason: `Hard cap: ${label}`, missing };
}

export function consensus(votes, rubric) {
  const rank = rubric.dispositions.intervention_rank;
  const valid = votes.filter((v) => v in rank);
  if (!valid.length) return "keep";
  const n = {};
  for (const v of valid) n[v] = (n[v] || 0) + 1;
  const top = Object.keys(n).sort((x, y) => n[y] - n[x] || rank[y] - rank[x])[0];
  return n[top] * 2 > valid.length ? top : valid.slice().sort((x, y) => rank[y] - rank[x])[0];
}

const round2 = (n) => Math.round(n * 100) / 100;
const byView = (lens) => new Map((lens?.views || []).map((v) => [v.view_id, v]));

function maxPixels(value) {
  if (Number.isFinite(value)) return Math.max(0, value);
  return Math.max(0, ...Object.values(value || {}).filter(Number.isFinite));
}

function desktopScroll(evidence) {
  if (evidence.workspace === false) return 0;
  const desktop = (evidence.viewports || []).filter((v) => v.touch === false || v.kind === "desktop");
  if (desktop.length) return Math.max(...desktop.map((v) => maxPixels(v.page_scroll_px)));
  const scroll = evidence.page_scroll_px;
  if (typeof scroll !== "object" || scroll === null) return maxPixels(scroll);
  return maxPixels(scroll.desktop ?? Object.fromEntries(
    Object.entries(scroll).filter(([key]) => /^(1024x768|1280x720|1440x900|1920x1080)$/.test(key)),
  ));
}

function designEvidence(input, rubric, warn) {
  const results = {};
  for (const [id, value] of Object.entries(input || {})) {
    if (!Object.hasOwn(rubric.design_principles || {}, id)) {
      warn(`unknown design principle ${id}`);
      continue;
    }
    const failures = Array.isArray(value) ? value : value?.failures;
    if (!Array.isArray(failures)) {
      warn(`design principle ${id} needs a failures array`);
      continue;
    }
    const pass = failures.length === 0;
    if (!Array.isArray(value) && (value.pass !== pass || value.checked === false && !pass))
      warn(`design principle ${id} has inconsistent pass or coverage evidence`);
    results[id] = { pass, checked: !pass || value.checked !== false, failures, ...(value.measurements ? { measurements: value.measurements } : {}) };
  }
  return results;
}

function designSummary(views, rubric) {
  return Object.fromEntries(Object.keys(rubric.design_principles || {}).map((id) => {
    const result = { checked: 0, failed: 0, findings: 0 };
    for (const view of views) {
      const check = view.visual.design_principles[id];
      if (!check) continue;
      result.checked += Number(check.checked);
      result.failed += Number(!check.pass);
      result.findings += check.failures.length;
    }
    return [id, result];
  }));
}

function scoreView(rawScores, evidence, rubric) {
  const scores = { ...rawScores };
  const craft = rubric.craft_cap;
  const craft_cap_reasons = [];
  for (const [dimension, rule] of Object.entries(craft?.dimensions || {})) {
    for (const [field, check] of Object.entries(rule.evidence)) {
      const value = evidence[field];
      const count = check === "workspace_desktop" ? desktopScroll(evidence)
        : check === "positive" ? maxPixels(value)
        : Array.isArray(value) ? value.length : 0;
      if (count > 0) craft_cap_reasons.push({ dimension, field, count, max_score: rule.max });
    }
    if (craft.design_principles) for (const [field, item] of Object.entries(rubric.design_principles || {})) {
      if (item.dimension !== dimension) continue;
      if (field === "contrast" && craft_cap_reasons.some((r) => r.dimension === dimension && rule.evidence[r.field])) continue;
      const count = evidence.design_principles?.[field]?.failures.length || 0;
      if (count) craft_cap_reasons.push({ dimension, field, count, max_score: rule.max });
    }
    if (Number.isFinite(scores[dimension]) && craft_cap_reasons.some((r) => r.dimension === dimension))
      scores[dimension] = Math.min(scores[dimension], rule.max);
  }
  const grade = gradeView(scores, rubric);
  if (craft_cap_reasons.length && GRADES.indexOf(grade.grade) < GRADES.indexOf(craft.grade_ceiling))
    grade.grade = craft.grade_ceiling;
  if (craft_cap_reasons.length) grade.raw_grade = gradeView(rawScores, rubric).raw_grade;
  return { raw_scores: rawScores, scores, ...grade, craft_cap_reasons };
}

function filesOf(item) {
  return [item?.file, ...(item?.files || []), ...(item?.baselines || [])].map((ref) => {
    const file = typeof ref === "string" ? ref : ref?.file ?? ref?.path;
    return file?.trim() && posix.normalize(file.trim().replace(/\\/g, "/").replace(/:\d+(?::\d+)?$/, ""));
  }).filter(Boolean);
}

function waveConflicts(map) {
  const nodes = new Map((map.nodes || []).map((node) => [node.id, node]));
  const views = new Map((map.views || []).map((view) => [view.id, new Set([...filesOf(view), ...filesOf(nodes.get(view.id))])]));
  for (const { from, to, type } of map.edges || []) {
    for (const [view, asset] of [[from, to], [to, from]]) {
      const node = nodes.get(asset);
      if (!views.has(view) || !node || views.has(asset)) continue;
      const files = filesOf(node);
      if (/stylesheet|baseline|asset|script|shared|^(css|js)$/i.test(node.kind || "") || /stylesheet|baseline|shared_asset/.test(type || "")
          || files.some((file) => /\.(?:css|s[ac]ss|less|[cm]?[jt]sx?)$/i.test(file) && !/endpoint|job|store|external|table/.test(node.kind || ""))) {
        for (const file of files) views.get(view).add(file);
      }
    }
  }
  const owners = new Map();
  for (const [id, files] of views) for (const file of files) {
    if (!owners.has(file)) owners.set(file, []);
    owners.get(file).push(id);
  }
  const shared_files = [...owners].filter(([, ids]) => ids.length > 1)
    .sort(([a], [b]) => a.localeCompare(b)).map(([file, ids]) => ({ file, views: ids.sort() }));
  const byId = new Map();
  const neighbors = new Map([...views.keys()].map((id) => [id, new Set()]));
  for (const { file, views: ids } of shared_files) for (const id of ids) {
    const others = ids.filter((other) => other !== id);
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({ file, shared_with: others });
    for (const other of others) neighbors.get(id).add(other);
  }
  const disjoint_views = [], coupled_groups = [];
  const visited = new Set();
  for (const id of [...views.keys()].sort()) {
    if (visited.has(id)) continue;
    if (!neighbors.get(id).size) {
      disjoint_views.push(id);
      continue;
    }
    const group = [id];
    visited.add(id);
    for (const member of group) for (const next of neighbors.get(member)) {
      if (visited.has(next)) continue;
      visited.add(next);
      group.push(next);
    }
    coupled_groups.push(group.sort());
  }
  return { byId, conflicts: { shared_files, disjoint_views, coupled_groups } };
}

function priorityOf(grade, disposition, findings, capped) {
  const levels = findings.map((f) => f.priority);
  if (levels.includes("P0") || (capped && disposition === "keep")) return "P0";
  if (["C", "D", "F"].includes(grade) || levels.includes("P1")) return "P1";
  return "P2";
}

function build(dir, rubricPath, warn) {
  const rubric = readJson(rubricPath);
  const map = readJson(join(dir, "app-map.json"));
  const { byId: sharedFiles, conflicts } = waveConflicts(map);
  const roster = readOptional(join(dir, "roster.json"), null)?.views || map.views || [];
  const A = readOptional(join(dir, "lens-a-data.json"), null);
  const B = readOptional(join(dir, "lens-b-visual-spatial.json"), null);
  const C = readOptional(join(dir, "lens-c-actions-journeys.json"), null);
  for (const [name, lens] of [["lens-a-data.json", A], ["lens-b-visual-spatial.json", B], ["lens-c-actions-journeys.json", C]])
    if (!lens) warn(`${name} is missing; its dimensions count as unscored`);

  const rosterIds = new Set(roster.map((v) => v.id));
  if (rosterIds.size !== roster.length) warn("roster has duplicate view ids");
  const mapViewIds = new Set((map.views || []).map((v) => v.id));
  for (const id of rosterIds) if (!mapViewIds.has(id)) warn(`roster view ${id} is not in app-map.json views[]`);
  const lenses = { a: byView(A), b: byView(B), c: byView(C) };
  for (const [key, m] of Object.entries(lenses))
    for (const id of m.keys()) if (!rosterIds.has(id)) warn(`lens ${key.toUpperCase()} scored ${id}, which is not in the roster`);

  const dimsByLens = {};
  for (const [d, def] of Object.entries(rubric.dimensions)) (dimsByLens[def.lens] ||= []).push(d);
  const shotsDir = join(dir, "screenshots");

  const views = roster.map((rv) => {
    const id = rv.id;
    const entries = { a: lenses.a.get(id), b: lenses.b.get(id), c: lenses.c.get(id) };
    const rawScores = {};
    for (const [lens, dims] of Object.entries(dimsByLens)) {
      const e = entries[lens];
      if (!e) warn(`lens ${lens.toUpperCase()} did not score ${id}`);
      for (const d of dims) {
        const s = e?.scores?.[d];
        if (s !== undefined && (!Number.isFinite(s) || s < rubric.scale.min || s > rubric.scale.max))
          warn(`${id} ${d}=${s} is outside ${rubric.scale.min}-${rubric.scale.max}`);
        rawScores[d] = Number.isFinite(s) ? s : null;
      }
    }
    const b = entries.b || {};
    const design_principles = designEvidence(b.design_principles, rubric, (message) => warn(`${id}: ${message}`));
    for (const note of b.probe_notes || []) warn(`${id}: ${note}`);
    if (b.console_errors?.length) warn(`${id}: probe captured ${b.console_errors.length} console error(s)`);
    const g = scoreView(rawScores, { ...b, workspace: b.workspace ?? rv.workspace, design_principles }, rubric);
    const votes = { a: entries.a?.disposition ?? null, b: entries.b?.disposition ?? null, c: entries.c?.disposition ?? null };
    const disposition = consensus(Object.values(votes), rubric);
    const findings = ["a", "b", "c"].flatMap((lens) =>
      (entries[lens]?.findings || []).map((f, i) => ({
        id: f.id || `${id}-${lens}${i + 1}`,
        lens,
        view_id: id,
        title: f.title,
        priority: f.priority || "P2",
        bucket: BUCKETS.includes(f.bucket) ? f.bucket : "standalone",
        file: f.file || null,
        evidence: f.evidence || null,
      })),
    );
    for (const f of findings) if (!f.title) warn(`${f.id} has no title`);
    if (["D", "F"].includes(g.grade) && disposition === "keep" && !findings.length)
      warn(`${id} is kept at grade ${g.grade} with no finding to fix it`);

    const screenshots = {};
    for (const kind of ["desktop", "phone"]) {
      const file = b.screenshots?.[kind];
      if (!file) continue;
      if (!existsSync(join(shotsDir, basename(file)))) warn(`${id} ${kind} screenshot missing: ${basename(file)}`);
      screenshots[kind] = `/screenshots/${encodeURIComponent(basename(file))}`;
    }
    const slop = (b.slop || []).map((s) => (typeof s === "string" ? { id: s, note: null } : { id: s.id, note: s.note ?? null }));
    const overflow = b.overflow_px ?? {};
    if (maxPixels(overflow) > 0) warn(`${id} overflows horizontally`);

    return {
      view_id: id,
      name: rv.name || id,
      route: rv.route || null,
      domain: rv.domain || null,
      kind: rv.kind || "screen",
      file: rv.file || null,
      ...g,
      shared_files: sharedFiles.get(id) || [],
      disjoint_wave_safe: !sharedFiles.has(id),
      disposition,
      disposition_votes: votes,
      priority: priorityOf(g.grade, disposition, findings, Boolean(g.cap_reason)),
      findings,
      data: { sources: entries.a?.sources || [], notes: entries.a?.notes || null },
      visual: {
        screenshots,
        above_fold_density_pct: b.above_fold_density_pct || {},
        overflow_px: overflow,
        page_scroll_px: b.page_scroll_px ?? null,
        workspace: b.workspace ?? rv.workspace ?? true,
        design_principles,
        probe_notes: b.probe_notes || [],
        console_errors: b.console_errors || [],
        occluded: b.occluded || [],
        small_targets: b.small_targets || [],
        contrast_failures: b.contrast_failures || [],
        focus_failures: b.focus_failures || [],
        sticky_tab_failures: b.sticky_tab_failures || [],
        viewports: b.viewports || [],
        themes: b.themes || [],
        slop,
        notes: b.notes || null,
      },
      actions: {
        controls: entries.c?.controls || null,
        latency_ms: entries.c?.latency_ms ?? null,
        state_survival: entries.c?.state_survival || {},
        notes: entries.c?.notes || null,
      },
    };
  });

  views.sort((x, y) => GRADES.indexOf(y.grade) - GRADES.indexOf(x.grade) || x.pct - y.pct || x.view_id.localeCompare(y.view_id));

  const count = (list, key) => list.reduce((t, x) => ((t[x[key]] = (t[x[key]] || 0) + 1), t), {});
  const distribution = Object.fromEntries(GRADES.map((g) => [g, 0]));
  for (const v of views) distribution[v.grade]++;
  const slopCounts = Object.fromEntries(rubric.slop_checklist.map((s) => [s.id, 0]));
  for (const v of views) for (const s of v.visual.slop) slopCounts[s.id] = (slopCounts[s.id] || 0) + 1;
  for (const id of Object.keys(slopCounts)) if (!rubric.slop_checklist.some((s) => s.id === id)) warn(`unknown slop id ${id}`);

  const plan = Object.fromEntries(BUCKETS.map((b) => [b, []]));
  const pOrder = ["P0", "P1", "P2"];
  for (const v of views) for (const f of v.findings) plan[f.bucket].push({ ...f, view_name: v.name, grade: v.grade });
  for (const b of BUCKETS) plan[b].sort((x, y) => pOrder.indexOf(x.priority) - pOrder.indexOf(y.priority) || x.id.localeCompare(y.id));

  const layers = (map.layers || []).map((l) => {
    if (l.file && !existsSync(join(dir, "map", basename(l.file)))) warn(`map layer ${l.id} file missing: ${l.file}`);
    if (l.overlaps > 0 || l.crossings > 0) warn(`map layer ${l.id} has ${l.overlaps} overlaps / ${l.crossings} crossings`);
    return l;
  });
  const nodeIds = new Set((map.nodes || []).map((n) => n.id));
  for (const e of map.edges || [])
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) warn(`edge ${e.from} -> ${e.to} names an unknown node`);

  return {
    generated_at: new Date().toISOString(),
    app: map.app || {},
    rubric: {
      dimensions: rubric.dimensions,
      grades: rubric.grades,
      hard_cap: rubric.hard_cap,
      craft_cap: rubric.craft_cap,
      design_principles: rubric.design_principles,
      scale: rubric.scale,
    },
    summary: {
      views: views.length,
      avg_pct: views.length ? Math.round(views.reduce((t, v) => t + v.pct, 0) / views.length) : 0,
      distribution,
      craft_capped: views.filter((v) => v.craft_cap_reasons.length).map((v) => v.view_id),
      hard_capped: views.filter((v) => v.cap_reason).map((v) => v.view_id),
      by_disposition: count(views, "disposition"),
      by_priority: count(views, "priority"),
      slop_counts: slopCounts,
      design_summary: designSummary(views, rubric),
      plan_counts: Object.fromEntries(BUCKETS.map((b) => [b, plan[b].length])),
    },
    views,
    wave_conflicts: conflicts,
    plan,
    journeys: C?.journeys || [],
    consistency: C?.consistency || [],
    data: { stores: A?.stores || [], constraints: A?.constraints || [], notes: A?.notes || null },
    slop_checklist: rubric.slop_checklist,
    map: { layers, nodes: (map.nodes || []).length, edges: (map.edges || []).length },
  };
}

function selfTest() {
  const rubric = readJson(join(HERE, "rubric.json"));
  const full = Object.fromEntries(Object.keys(rubric.dimensions).map((d) => [d, 5]));
  const cases = [
    [full, "A", false],
    [{ ...full, data: 0 }, "D", true],
    [{ ...full, actions: 0 }, "D", true],
    [{ ...full, effective: 0, data: 0 }, "D", true],
    [{ ...full, effective: 0, data: 0, actions: 0 }, "F", true],
    [{ ...full, format: 0, speed: 0, spatial: 2 }, "B", false],
    [{ ...full, data: null }, "D", true],
  ];
  let failed = 0;
  for (const [scores, want, capped] of cases) {
    const g = gradeView(scores, rubric);
    const ok = g.grade === want && Boolean(g.cap_reason) === capped;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${JSON.stringify(scores)} -> ${g.grade} (${g.pct}%) ${g.cap_reason || ""}`);
  }
  const dis = [
    [["keep", "keep", "hide"], "keep"],
    [["keep", "merge", "retire"], "retire"],
    [["merge", "merge", null], "merge"],
  ];
  for (const [votes, want] of dis) {
    const got = consensus(votes, rubric);
    if (got !== want) failed++;
    console.log(`${got === want ? "ok  " : "FAIL"} consensus ${JSON.stringify(votes)} -> ${got}`);
  }
  function check(label, ok) {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  }
  const evidenceCases = [
    ["overflow_px", { overflow_px: 1 }, "spatial"],
    ["legacy overflow_px", { overflow_px: { desktop: 0, phone: 2 } }, "spatial"],
    ["workspace desktop page_scroll_px", { page_scroll_px: 1, workspace: true }, "spatial"],
    ...["occluded", "small_targets"].map((field) => [field, { [field]: [{}] }, "spatial"]),
    ...["contrast_failures", "focus_failures", "sticky_tab_failures"].map((field) => [field, { [field]: [{}] }, "format"]),
  ];
  for (const [label, evidence, dimension] of evidenceCases) {
    const g = scoreView(full, evidence, rubric);
    const other = dimension === "spatial" ? "format" : "spatial";
    check(`${label} -> ${dimension} ${g.scores[dimension]}, grade ${g.grade}`,
      g.scores[dimension] === 3 && g.scores[other] === 5 && g.grade === "B" &&
      g.raw_scores[dimension] === 5 && g.craft_cap_reasons.length === 1);
  }
  const clean = scoreView(full, {}, rubric);
  check("clean view -> A", clean.grade === "A" && !clean.craft_cap_reasons.length);
  check("non-workspace and touch-only vertical scrolling -> A",
    scoreView(full, { workspace: false, page_scroll_px: 50 }, rubric).grade === "A" &&
    scoreView(full, { page_scroll_px: 50, viewports: [{ touch: false, page_scroll_px: 0 }, { touch: true, page_scroll_px: 50 }] }, rubric).grade === "A");
  check("hard cap stays stricter",
    scoreView({ ...full, data: 0 }, { focus_failures: [{}] }, rubric).grade === "D" &&
    scoreView({ ...full, data: 0, effective: 0, actions: 0 }, { overflow_px: 1 }, rubric).grade === "F");
  check("craft cap leaves lower scores and grades intact",
    scoreView({ ...full, spatial: 1, format: 1, complete: 0 }, { overflow_px: 1, focus_failures: [{}] }, rubric).grade === "C");
  for (const [id, item] of Object.entries(rubric.design_principles)) {
    const results = designEvidence({ [id]: { pass: false, failures: [{ reason: "synthetic failure" }] } }, rubric, () => {});
    const g = scoreView(full, { design_principles: results }, rubric);
    check(`design ${id} -> ${item.dimension} ${g.scores[item.dimension]}, grade ${g.grade}`,
      g.scores[item.dimension] === 3 && g.grade === "B" && g.craft_cap_reasons[0]?.field === id);
  }
  const notes = [];
  const design = designEvidence({ hierarchy: { pass: true, failures: [{}] }, contrast: { pass: true, checked: false, failures: [] }, unknown: [] }, rubric, (warning) => notes.push(warning));
  const summary = designSummary([{ visual: { design_principles: design } }], rubric);
  check("design aggregation validates evidence and excludes untested states",
    notes.length === 2 && summary.hierarchy.checked === 1 && summary.hierarchy.failed === 1 &&
    summary.hierarchy.findings === 1 && summary.contrast.checked === 0);
  const { byId, conflicts } = waveConflicts({
    views: [{ id: "a", file: "./view.tsx:10", baselines: ["./a.png:5"] },
      { id: "b", files: ["view.tsx:99:2"], baselines: ["a.png"] }, { id: "c", file: "third.tsx" }, { id: "d", file: "solo.tsx" }],
    nodes: [{ id: "css", kind: "stylesheet", file: "theme.css:2" }, { id: "api", kind: "endpoint", file: "api.ts:8" }],
    edges: [{ from: "b", to: "css" }, { from: "css", to: "c" }, { from: "c", to: "api" }, { from: "d", to: "api" }],
  });
  check("file overlap -> a/b/c coupled, d disjoint", JSON.stringify(conflicts) === JSON.stringify({
    shared_files: [{ file: "a.png", views: ["a", "b"] }, { file: "theme.css", views: ["b", "c"] }, { file: "view.tsx", views: ["a", "b"] }],
    disjoint_views: ["d"], coupled_groups: [["a", "b", "c"]],
  }) && JSON.stringify(byId.get("c")) === JSON.stringify([{ file: "theme.css", shared_with: ["b"] }]) && !byId.has("d"));
  process.exit(failed ? 1 : 0);
}

function main() {
  const opts = args(process.argv.slice(2));
  if (opts.selfTest) return selfTest();
  if (!opts.dir) throw new Error("usage: build-unified.mjs --dir <audit-dir> [--rubric <file>] [--strict]");
  const dir = resolve(opts.dir);
  const rubricPath = opts.rubric || (existsSync(join(dir, "rubric.json")) ? join(dir, "rubric.json") : join(HERE, "rubric.json"));
  const warnings = [];
  const unified = build(dir, rubricPath, (w) => warnings.push(w));
  unified.warnings = warnings;
  const out = join(dir, "audit-unified.json");
  const tmp = `${out}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(unified, null, 1));
  renameSync(tmp, out);
  const s = unified.summary;
  console.log(`wrote ${out}: ${s.views} views, avg ${s.avg_pct}%, grades ${GRADES.map((g) => `${g}${s.distribution[g]}`).join(" ")}, hard-capped ${s.hard_capped.length}, craft-capped ${s.craft_capped.length}`);
  for (const w of warnings) console.warn(`warning: ${w}`);
  if (opts.strict && warnings.length) process.exit(2);
  if (existsSync(join(dir, "screenshots")) && !readdirSync(join(dir, "screenshots")).length) console.warn("warning: screenshots/ is empty");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(String(err.message || err));
    process.exit(1);
  }
}
