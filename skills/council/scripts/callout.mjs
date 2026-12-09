#!/usr/bin/env node
/**
 * Annotated Before/After Visual Diff Callout Renderer
 *
 * Usage:
 *   node callout.mjs --spec <spec.json> --out <callout.png> [--playwright-dir DIR]
 *
 * Spec JSON shape:
 * {
 *   "title": "Home — Round 0 vs Round 4",
 *   "subtitle": "SHA abc1234",
 *   "beforeImage": "/abs/path/before.png",
 *   "afterImage": "/abs/path/after.png",
 *   "callouts": [
 *     { "n": 1, "xPct": 18, "yPct": 12, "dx": -36, "dy": -24, "text": "Header height tightened from 64px to 48px" }
 *   ]
 * }
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const [k, inline] = argv[i].slice(2).split(/=(.*)/s, 2);
    const val = inline ?? argv[++i];
    opts[k.replaceAll("-", "_")] = val;
  }
  return opts;
}

function resolvePlaywright(extraDir) {
  const dirs = [
    extraDir,
    join(process.cwd(), "node_modules"),
    join(process.cwd(), "app", "node_modules"),
  ].filter(Boolean);
  for (const dir of dirs) {
    if (existsSync(join(dir, "playwright"))) {
      return createRequire(join(dir, "_council_callout.js"))("playwright");
    }
  }
  throw new Error("Could not resolve 'playwright'. Pass --playwright-dir <node_modules>.");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.spec || !opts.out) throw new Error("Usage: node callout.mjs --spec <spec.json> --out <callout.png>");
  const spec = JSON.parse(readFileSync(resolve(opts.spec), "utf8"));
  const beforeData = `data:image/png;base64,${readFileSync(resolve(spec.beforeImage)).toString("base64")}`;
  const afterData = `data:image/png;base64,${readFileSync(resolve(spec.afterImage)).toString("base64")}`;

  const { chromium } = resolvePlaywright(opts.playwright_dir ? resolve(opts.playwright_dir) : null);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1800, height: 1200 }, deviceScaleFactor: 1 });

  await page.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: #0c0e12; color: #eceff4; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Inter", sans-serif; display: inline-block; width: 1680px; }
  .hdr { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 14px; }
  .title { font-size: 16px; font-weight: 600; }
  .sub { font-size: 12px; color: #9aa4b2; font-family: ui-monospace, Menlo, monospace; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .pane { background: #141820; border: 1px solid #262c38; border-radius: 8px; overflow: hidden; }
  .label { padding: 6px 10px; background: #171c26; border-bottom: 1px solid #232936; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #b8c2d0; }
  .stage { position: relative; }
  .stage img { display: block; width: 100%; height: auto; }
  svg.overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .legend { margin-top: 14px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 18px; background: #141820; border: 1px solid #262c38; border-radius: 8px; padding: 12px 14px; }
  .item { display: flex; align-items: flex-start; gap: 8px; }
  .badge { flex: 0 0 auto; width: 20px; height: 20px; border-radius: 999px; background: #e11d48; color: #fff; font-size: 11px; font-weight: 700; display: grid; place-items: center; }
</style></head>
<body>
  <div class="hdr"><div class="title"></div><div class="sub"></div></div>
  <div class="pair">
    <div class="pane"><div class="label">Before (Baseline)</div><div class="stage"><img id="img-before" /></div></div>
    <div class="pane"><div class="label">After (Current)</div><div class="stage" id="after-stage"><img id="img-after" /><svg class="overlay" id="svg"></svg></div></div>
  </div>
  <div class="legend" id="legend"></div>
</body></html>`);

  await page.evaluate(
    async ({ spec, beforeData, afterData }) => {
      document.querySelector(".title").textContent = spec.title || "Before / After Callouts";
      document.querySelector(".sub").textContent = spec.subtitle || "";
      const imgB = document.getElementById("img-before");
      const imgA = document.getElementById("img-after");
      await Promise.all([
        new Promise((r) => { imgB.onload = r; imgB.src = beforeData; }),
        new Promise((r) => { imgA.onload = r; imgA.src = afterData; }),
      ]);
      const rect = imgA.getBoundingClientRect();
      const svg = document.getElementById("svg");
      svg.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
      const ns = "http://www.w3.org/2000/svg";
      const defs = document.createElementNS(ns, "defs");
      const marker = document.createElementNS(ns, "marker");
      marker.setAttribute("id", "arrow");
      marker.setAttribute("markerWidth", "8");
      marker.setAttribute("markerHeight", "8");
      marker.setAttribute("refX", "6");
      marker.setAttribute("refY", "3");
      marker.setAttribute("orient", "auto");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", "M0,0 L6,3 L0,6 Z");
      path.setAttribute("fill", "#e11d48");
      marker.append(path);
      defs.append(marker);
      svg.append(defs);

      const legend = document.getElementById("legend");
      for (const c of spec.callouts || []) {
        const tx = (c.xPct / 100) * rect.width;
        const ty = (c.yPct / 100) * rect.height;
        const sx = Math.max(14, Math.min(rect.width - 14, tx + (c.dx ?? -42)));
        const sy = Math.max(14, Math.min(rect.height - 14, ty + (c.dy ?? -28)));

        const line = document.createElementNS(ns, "line");
        line.setAttribute("x1", sx);
        line.setAttribute("y1", sy);
        line.setAttribute("x2", tx);
        line.setAttribute("y2", ty);
        line.setAttribute("stroke", "#e11d48");
        line.setAttribute("stroke-width", "2.5");
        line.setAttribute("marker-end", "url(#arrow)");
        svg.append(line);

        const circle = document.createElementNS(ns, "circle");
        circle.setAttribute("cx", sx);
        circle.setAttribute("cy", sy);
        circle.setAttribute("r", "12");
        circle.setAttribute("fill", "#e11d48");
        svg.append(circle);

        const txt = document.createElementNS(ns, "text");
        txt.setAttribute("x", sx);
        txt.setAttribute("y", sy + 4);
        txt.setAttribute("text-anchor", "middle");
        txt.setAttribute("fill", "#ffffff");
        txt.setAttribute("font-size", "12");
        txt.setAttribute("font-weight", "700");
        txt.textContent = String(c.n);
        svg.append(txt);

        const row = document.createElement("div");
        row.className = "item";
        row.innerHTML = `<span class="badge">${c.n}</span><span></span>`;
        row.querySelector("span:last-child").textContent = c.text;
        legend.append(row);
      }
    },
    { spec, beforeData, afterData },
  );

  await page.locator("body").screenshot({ path: resolve(opts.out) });
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
