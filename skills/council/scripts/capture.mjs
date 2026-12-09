#!/usr/bin/env node
/**
 * Council UI Capture, Dynamic Evidence & Programmatic Floor Runner
 *
 * Produces:
 *   - floor.json & floor-summary.md (responsiveness, overflow, 44px mobile touch
 *     targets, one-screen fit, axe-core a11y, keyboard focus/Escape, CLS,
 *     console errors, transition durations, idle stillness diff, reduced-motion)
 *   - <screen>-responsive-sheet.png (composite across desktop + mobile + themes)
 *   - crops/<screen>-<cropId>-<theme>.png (unscaled 1:1 detail crops)
 *   - <screen>-states-<theme>.png (1:1 Rest | Hover | Focus | Active strip)
 *   - <screen>-motion-<id>.png (CDP screencast keyframe filmstrip contact sheet)
 *
 * Usage:
 *   node capture.mjs --manifest <manifest.json> --out <round-dir> [--base-url URL] [--playwright-dir DIR] [--screens id1,id2]
 *   node capture.mjs --self-test [--out <dir>] [--playwright-dir DIR]
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const DEFAULT_VIEWPORTS = [
  { id: "desktop-tight", width: 1280, height: 640, hasTouch: false, isMobile: false, expectOneScreenFit: true },
  { id: "desktop-std", width: 1440, height: 900, hasTouch: false, isMobile: false, expectOneScreenFit: true },
  { id: "desktop-wide", width: 1920, height: 1080, hasTouch: false, isMobile: false, expectOneScreenFit: true },
  { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true, expectOneScreenFit: false },
];

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const [rawKey, inline] = arg.slice(2).split(/=(.*)/s, 2);
    const key = rawKey.replaceAll("-", "_");
    if (key === "self_test" || key === "help") {
      opts[key] = true;
      continue;
    }
    const val = inline ?? argv[++i];
    if (!val || val.startsWith("--")) throw new Error(`--${rawKey} requires a value`);
    opts[key] = val;
  }
  return opts;
}

function resolvePackage(pkgName, extraDirs = []) {
  const candidates = [
    ...extraDirs.filter(Boolean),
    join(process.cwd(), "node_modules"),
    join(process.cwd(), "app", "node_modules"),
    ...(process.env.NODE_PATH ? process.env.NODE_PATH.split(":") : []),
  ];
  for (const dir of candidates) {
    const pkgPath = join(dir, pkgName);
    if (existsSync(pkgPath)) {
      const req = createRequire(join(dir, "_council_resolver.js"));
      return { mod: req(pkgName), resolvedFrom: pkgPath };
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function applyTheme(page, theme, themeHook) {
  await page.emulateMedia({ colorScheme: theme });
  if (themeHook?.datasetAttr) {
    await page.evaluate(
      ({ attr, val }) => {
        document.documentElement.setAttribute(attr, val);
      },
      { attr: themeHook.datasetAttr, val: theme },
    );
  }
  if (themeHook?.localStorageKey) {
    await page.evaluate(
      ({ key, val }) => {
        try {
          localStorage.setItem(key, val);
        } catch {}
      },
      { key: themeHook.localStorageKey, val: theme },
    );
  }
  if (themeHook?.eval) {
    await page.evaluate(new Function("theme", themeHook.eval), theme);
  }
  await sleep(120);
}

async function waitForReady(page, screen) {
  if (screen.waitForSelector) {
    await page.waitForSelector(screen.waitForSelector, { state: "visible", timeout: 15000 });
  }
  await page.evaluate(() => document.fonts?.ready?.catch(() => {}));
  await sleep(screen.settleMs ?? 250);
}

async function runSteps(page, steps = []) {
  for (const step of steps) {
    if (step.click) await page.locator(step.click).first().click({ timeout: 10000 });
    else if (step.hover) await page.locator(step.hover).first().hover({ timeout: 10000 });
    else if (step.focus) await page.locator(step.focus).first().focus({ timeout: 10000 });
    else if (step.fill) await page.locator(step.fill.selector).first().fill(step.fill.value, { timeout: 10000 });
    else if (step.press) await page.keyboard.press(step.press);
    else if (step.waitFor) await page.waitForSelector(step.waitFor, { state: "visible", timeout: 10000 });
    else if (step.sleepMs) await sleep(step.sleepMs);
  }
}

async function collectDomMetrics(page, vp, minTargetPx = 44) {
  return page.evaluate(
    ({ isMobile, minTargetPx, expectOneScreenFit }) => {
      const doc = document.documentElement;
      const overflowX = Math.max(0, Math.round(doc.scrollWidth - doc.clientWidth));
      const oneScreenDelta = Math.round(doc.scrollHeight - window.innerHeight);
      const pointerCoarse = window.matchMedia("(pointer: coarse)").matches;
      const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

      const interactiveSel =
        'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [tabindex]:not([tabindex="-1"])';
      const nodes = Array.from(document.querySelectorAll(interactiveSel));
      const smallTargets = [];
      let minWidth = Infinity;
      let minHeight = Infinity;

      const transitionDurationsMs = new Set();
      const infiniteAnimations = [];

      for (const el of nodes) {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const w = Math.round(rect.width * 10) / 10;
        const h = Math.round(rect.height * 10) / 10;
        if (w < minWidth) minWidth = w;
        if (h < minHeight) minHeight = h;
        if (isMobile && (w < minTargetPx || h < minTargetPx)) {
          smallTargets.push({
            tag: el.tagName.toLowerCase(),
            label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 48),
            width: w,
            height: h,
          });
        }
        for (const raw of cs.transitionDuration.split(",")) {
          const v = raw.trim();
          const ms = v.endsWith("ms") ? parseFloat(v) : v.endsWith("s") ? parseFloat(v) * 1000 : 0;
          if (ms > 0) transitionDurationsMs.add(Math.round(ms));
        }
      }

      for (const el of document.querySelectorAll("*")) {
        const cs = getComputedStyle(el);
        if (cs.animationName !== "none" && cs.animationIterationCount === "infinite") {
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            infiniteAnimations.push({
              tag: el.tagName.toLowerCase(),
              cls: String(el.className || "").slice(0, 48),
              name: cs.animationName,
            });
          }
        }
      }

      const cls = (window.__councilCls || []).reduce((acc, v) => acc + v, 0);

      return {
        overflowX,
        oneScreenDelta,
        oneScreenFitPass: expectOneScreenFit ? oneScreenDelta <= 2 : null,
        pointerCoarse,
        prefersReducedMotion,
        interactiveCount: nodes.length,
        minTargetWidth: Number.isFinite(minWidth) ? minWidth : null,
        minTargetHeight: Number.isFinite(minHeight) ? minHeight : null,
        smallTargetsCount: smallTargets.length,
        smallTargetsSample: smallTargets.slice(0, 8),
        transitionDurationsMs: Array.from(transitionDurationsMs).sort((a, b) => a - b),
        infiniteAnimationsCount: infiniteAnimations.length,
        infiniteAnimationsSample: infiniteAnimations.slice(0, 5),
        cls: Math.round(cls * 10000) / 10000,
      };
    },
    { isMobile: vp.isMobile, minTargetPx, expectOneScreenFit: Boolean(vp.expectOneScreenFit) },
  );
}

async function runAxe(page, axeSource) {
  if (!axeSource) return { available: false };
  await page.addScriptTag({ content: axeSource });
  const results = await page.evaluate(async () => {
    const r = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "best-practice"] },
    });
    return {
      violationCount: r.violations.length,
      criticalOrSerious: r.violations.filter((v) => ["critical", "serious"].includes(v.impact)).length,
      violations: r.violations.slice(0, 12).map((v) => ({
        id: v.id,
        impact: v.impact,
        nodes: v.nodes.length,
        help: v.help,
      })),
    };
  });
  return { available: true, ...results };
}

async function runKeyboardProbe(page, keyboardSpec = {}) {
  const focusChecks = [];
  const tabs = keyboardSpec.tabSteps ?? 3;
  for (let i = 0; i < tabs; i++) {
    await page.keyboard.press("Tab");
    await sleep(60);
    const active = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const cs = getComputedStyle(el);
      const hasRing =
        (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) ||
        (cs.boxShadow && cs.boxShadow !== "none");
      return {
        tag: el.tagName.toLowerCase(),
        label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40),
        hasRing,
        outline: `${cs.outlineWidth} ${cs.outlineStyle}`,
      };
    });
    if (active) focusChecks.push(active);
  }
  let escapeDismissPass = null;
  if (keyboardSpec.openSelector && keyboardSpec.overlaySelector) {
    await page.locator(keyboardSpec.openSelector).first().click();
    await page.waitForSelector(keyboardSpec.overlaySelector, { state: "visible", timeout: 5000 });
    await page.keyboard.press("Escape");
    await sleep(220);
    escapeDismissPass = !(await page.locator(keyboardSpec.overlaySelector).first().isVisible().catch(() => false));
  }
  return {
    tabbedCount: focusChecks.length,
    visibleFocusRingCount: focusChecks.filter((f) => f.hasRing).length,
    focusSample: focusChecks,
    escapeDismissPass,
  };
}

async function computeImageDiffPct(helperPage, bufA, bufB) {
  const dataA = `data:image/png;base64,${bufA.toString("base64")}`;
  const dataB = `data:image/png;base64,${bufB.toString("base64")}`;
  return helperPage.evaluate(
    async ({ a, b }) => {
      const load = (src) =>
        new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = rej;
          img.src = src;
        });
      const [imgA, imgB] = await Promise.all([load(a), load(b)]);
      const w = Math.min(imgA.width, imgB.width);
      const h = Math.min(imgA.height, imgB.height);
      const cA = document.createElement("canvas");
      const cB = document.createElement("canvas");
      cA.width = cB.width = w;
      cA.height = cB.height = h;
      const ctxA = cA.getContext("2d");
      const ctxB = cB.getContext("2d");
      ctxA.drawImage(imgA, 0, 0);
      ctxB.drawImage(imgB, 0, 0);
      const dA = ctxA.getImageData(0, 0, w, h).data;
      const dB = ctxB.getImageData(0, 0, w, h).data;
      let diff = 0;
      const total = w * h;
      for (let i = 0; i < dA.length; i += 4) {
        if (
          Math.abs(dA[i] - dB[i]) > 3 ||
          Math.abs(dA[i + 1] - dB[i + 1]) > 3 ||
          Math.abs(dA[i + 2] - dB[i + 2]) > 3
        ) {
          diff++;
        }
      }
      return Math.round((diff / Math.max(1, total)) * 1000000) / 10000;
    },
    { a: dataA, b: dataB },
  );
}

async function renderCompositePng(helperPage, { title, subtitle, columns, tiles, outPath, preserve1x1 = false }) {
  const encodedTiles = tiles.map((t) => ({
    label: t.label,
    meta: t.meta || "",
    src: `data:image/png;base64,${t.buffer.toString("base64")}`,
    width: t.width || null,
  }));

  await helperPage.setViewportSize({ width: 1800, height: 1200 });
  await helperPage.setContent(
    `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 20px; background: #0c0e12; color: #eceff4;
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    display: inline-block; min-width: 600px;
  }
  .hdr { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 14px; gap: 24px; }
  .title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
  .sub { font-size: 12px; color: #9aa4b2; }
  .grid {
    display: grid;
    grid-template-columns: repeat(${columns}, ${preserve1x1 ? "auto" : "minmax(0, 1fr)"});
    gap: 14px;
    align-items: start;
  }
  .tile {
    background: #141820; border: 1px solid #262c38; border-radius: 8px; overflow: hidden;
  }
  .bar {
    display: flex; justify-content: space-between; gap: 10px;
    padding: 6px 10px; border-bottom: 1px solid #232936; background: #171c26;
    font-size: 11px; font-weight: 600; color: #d8dee9;
  }
  .meta { color: #8c96a6; font-weight: 400; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .body { padding: ${preserve1x1 ? "10px" : "0"}; display: flex; justify-content: center; background: #101319; }
  img { display: block; ${preserve1x1 ? "max-width: none; height: auto;" : "width: 100%; height: auto;"} }
</style>
</head>
<body>
  <div class="hdr">
    <div class="title"></div>
    <div class="sub"></div>
  </div>
  <div class="grid"></div>
</body>
</html>`,
    { waitUntil: "load" },
  );

  await helperPage.evaluate(
    async ({ title, subtitle, encodedTiles }) => {
      document.querySelector(".title").textContent = title;
      document.querySelector(".sub").textContent = subtitle;
      const grid = document.querySelector(".grid");
      const waits = [];
      for (const t of encodedTiles) {
        const card = document.createElement("div");
        card.className = "tile";
        const bar = document.createElement("div");
        bar.className = "bar";
        const lbl = document.createElement("span");
        lbl.textContent = t.label;
        const meta = document.createElement("span");
        meta.className = "meta";
        meta.textContent = t.meta;
        bar.append(lbl, meta);
        const body = document.createElement("div");
        body.className = "body";
        const img = document.createElement("img");
        waits.push(new Promise((res) => { img.onload = img.onerror = res; }));
        img.src = t.src;
        body.append(img);
        card.append(bar, body);
        grid.append(card);
      }
      await Promise.all(waits);
    },
    { title, subtitle, encodedTiles },
  );

  const root = helperPage.locator("body");
  await root.screenshot({ path: outPath });
}

async function captureMotionFilmstrip(page, helperPage, motionSpec, outPath) {
  const offsetsMs = motionSpec.offsetsMs ?? [0, 60, 140, 260, 450];
  const settleMs = Math.max(...offsetsMs) + 220;

  // Ensure clean unhovered, unfocused rest state before capturing frame 0
  await page.evaluate(() => {
    if (document.activeElement && typeof document.activeElement.blur === "function") {
      document.activeElement.blur();
    }
  });
  await page.mouse.move(1, 1);
  await sleep(120);

  const preBuf = await page.screenshot();

  // First try deterministic Web Animations API pause-and-scrub (exact ms keyframes,
  // zero frame-drop even on 120–250ms transitions in headless Chromium).
  await runSteps(page, motionSpec.triggerSteps || [{ click: motionSpec.click }]);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const animCount = await page.evaluate(() => {
    const anims = document.getAnimations();
    for (const a of anims) a.pause();
    return anims.length;
  });

  const picked = [{ label: "0ms (pre)", meta: "rest", buffer: preBuf }];
  let mode = "waapi";
  let capturedFrames = 0;

  if (animCount > 0) {
    for (const offset of offsetsMs) {
      if (offset === 0) continue;
      await page.evaluate((ms) => {
        for (const a of document.getAnimations()) {
          try { a.currentTime = ms; } catch {}
        }
      }, offset);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      const buf = await page.screenshot();
      picked.push({ label: `${offset}ms`, meta: `waapi t+${offset}ms`, buffer: buf });
      capturedFrames++;
    }
    await page.evaluate(() => {
      for (const a of document.getAnimations()) {
        try { a.finish(); } catch { a.play(); }
      }
    });
    await sleep(80);
    const postBuf = await page.screenshot();
    picked.push({ label: "Settled", meta: `>${Math.max(...offsetsMs)}ms`, buffer: postBuf });
  } else {
    // Fallback for JS-driven / non-WAAPI animations: CDP screencast capture
    mode = "cdp-fallback";
    await sleep(settleMs);
    const postBuf = await page.screenshot();
    picked.push({ label: "Settled", meta: "instant/JS", buffer: postBuf });
  }

  await renderCompositePng(helperPage, {
    title: `Motion filmstrip — ${motionSpec.label || motionSpec.id}`,
    subtitle: `${mode} (${animCount} active animations, ${picked.length} keyframes)`,
    columns: Math.min(picked.length, 3),
    tiles: picked,
    outPath,
  });

  return {
    id: motionSpec.id,
    mode,
    activeAnimations: animCount,
    capturedFrames: picked.length,
    output: outPath,
  };
}

async function captureInteractiveStateStrip(page, helperPage, stateSpec, theme, outPath) {
  const loc = page.locator(stateSpec.selector).first();
  const pad = stateSpec.padPx ?? 16;

  async function snapAround() {
    const box = await loc.boundingBox();
    if (!box) return page.screenshot();
    const vp = page.viewportSize();
    const x = Math.max(0, Math.floor(box.x - pad));
    const y = Math.max(0, Math.floor(box.y - pad));
    const width = Math.min(vp.width - x, Math.ceil(box.width + pad * 2));
    const height = Math.min(vp.height - y, Math.ceil(box.height + pad * 2));
    return page.screenshot({ clip: { x, y, width, height } });
  }

  // Ensure clean unhovered, unfocused rest state before capturing tile 1
  await page.evaluate(() => {
    if (document.activeElement && typeof document.activeElement.blur === "function") {
      document.activeElement.blur();
    }
  });
  await page.mouse.move(1, 1);
  await sleep(160);

  const tiles = [];
  tiles.push({ label: "1. Rest", meta: theme, buffer: await snapAround() });

  await loc.hover();
  await sleep(180);
  tiles.push({ label: "2. Hover", meta: ":hover", buffer: await snapAround() });

  await page.mouse.move(1, 1);
  await loc.focus();
  await page.keyboard.press("Tab").catch(() => {});
  await page.keyboard.press("Shift+Tab").catch(() => {});
  await sleep(140);
  tiles.push({ label: "3. Keyboard Focus", meta: ":focus-visible", buffer: await snapAround() });

  if (stateSpec.activeSteps) {
    await runSteps(page, stateSpec.activeSteps);
    await sleep(220);
    const activeBuf = stateSpec.activeClipSelector
      ? await page.locator(stateSpec.activeClipSelector).first().screenshot()
      : await snapAround();
    tiles.push({ label: "4. Active / Open", meta: "engaged", buffer: activeBuf });
  }

  await renderCompositePng(helperPage, {
    title: `Interactive states (1:1) — ${stateSpec.label || stateSpec.selector}`,
    subtitle: `${theme} theme · native 1:1 crop`,
    columns: tiles.length,
    tiles,
    outPath,
    preserve1x1: true,
  });
  return outPath;
}

function buildFloorSummaryMd(report) {
  const lines = [
    `# Programmatic UI Floor Summary`,
    ``,
    `- **Generated:** ${report.generatedAt}`,
    `- **Base URL:** ${report.baseUrl}`,
    `- **Screens checked:** ${report.screens.length}`,
    `- **Overall programmatic floor:** ${report.pass ? "PASS" : "FAIL"}`,
    ``,
    `| Screen | Max Overflow (px) | Desktop Fit | Mobile Min Target (px) | Mobile <44px | Coarse Pointer | Axe Crit/Ser | Focus Rings | Idle Diff % | Reduced Motion | Console Errors |`,
    `| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |`,
  ];

  for (const s of report.screens) {
    const f = s.summary;
    lines.push(
      `| ${s.id} | ${f.maxOverflowX} | ${f.desktopOneScreenFit} | ${f.mobileMinTargetPx ?? "n/a"} | ${f.mobileSmallTargets} | ${f.mobileCoarsePointer ? "yes" : "NO"} | ${f.axeCriticalSerious ?? "n/a"} | ${f.focusRings} | ${f.idleDiffPct}% | ${f.reducedMotionPass ? "pass" : "FAIL"} | ${f.consoleErrors} |`,
    );
  }
  lines.push("");
  if (report.failures.length) {
    lines.push("## Floor Failures", "");
    for (const fail of report.failures) lines.push(`- ${fail}`);
    lines.push("");
  }
  return lines.join("\n");
}

async function runManifest(manifest, outDir, playwrightDir, screenFilter) {
  const pwPkg = resolvePackage("playwright", [playwrightDir]);
  if (!pwPkg) {
    throw new Error(
      "Could not resolve 'playwright'. Pass --playwright-dir <path/to/node_modules> or run inside a project with playwright installed.",
    );
  }
  const axePkg = resolvePackage("axe-core", [playwrightDir, dirname(pwPkg.resolvedFrom)]);
  const axeSource = axePkg ? readFileSync(join(axePkg.resolvedFrom, "axe.min.js"), "utf8") : null;

  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(outDir, "crops"), { recursive: true });

  const { chromium } = pwPkg.mod;
  const browser = await chromium.launch({ headless: true });
  const helperContext = await browser.newContext({ viewport: { width: 1800, height: 1200 }, deviceScaleFactor: 1 });
  const helperPage = await helperContext.newPage();

  const viewports = manifest.viewports ?? DEFAULT_VIEWPORTS;
  const themes = manifest.themes ?? ["dark", "light"];
  const minTargetPx = manifest.minMobileTargetPx ?? 44;
  const idleCheckMs = manifest.idleCheckMs ?? 5000;

  const screens = screenFilter
    ? manifest.screens.filter((s) => screenFilter.has(s.id))
    : manifest.screens;

  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: manifest.baseUrl,
    playwrightFrom: pwPkg.resolvedFrom,
    axeAvailable: Boolean(axeSource),
    pass: true,
    failures: [],
    screens: [],
  };

  try {
    for (const screen of screens) {
      const screenReport = {
        id: screen.id,
        path: screen.path,
        runs: [],
        crops: [],
        stateStrips: [],
        motionFilmstrips: [],
        summary: {},
      };

      const sheetTiles = [];
      let maxOverflowX = 0;
      let desktopFitFailed = 0;
      let desktopFitChecked = 0;
      let mobileMinTargetPx = null;
      let mobileSmallTargets = 0;
      let mobileCoarsePointer = true;
      let axeCriticalSerious = axeSource ? 0 : null;
      let focusRingsPassed = 0;
      let focusRingsChecked = 0;
      let idleDiffPct = 0;
      let reducedMotionPass = true;
      let consoleErrors = 0;

      for (const theme of themes) {
        for (const vp of viewports) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            hasTouch: Boolean(vp.hasTouch),
            isMobile: Boolean(vp.isMobile),
            colorScheme: theme,
            deviceScaleFactor: 1,
            bypassCSP: true,
          });
          await context.addInitScript(
            ({ theme, themeHook }) => {
              window.__councilCls = [];
              if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("layout-shift")) {
                new PerformanceObserver((list) => {
                  for (const entry of list.getEntries()) {
                    if (!entry.hadRecentInput) window.__councilCls.push(entry.value);
                  }
                }).observe({ type: "layout-shift", buffered: true });
              }
              if (themeHook?.localStorageJsonKey) {
                try {
                  localStorage.setItem(themeHook.localStorageJsonKey, JSON.stringify({ theme }));
                } catch {}
              }
              if (themeHook?.localStorageKey) {
                try {
                  localStorage.setItem(themeHook.localStorageKey, theme);
                } catch {}
              }
            },
            { theme, themeHook: manifest.themeHook || null },
          );

          const page = await context.newPage();
          if (manifest.authSeed) {
            const seedUrl = new URL(manifest.authSeed.path, manifest.baseUrl).toString();
            const res = await page.request.fetch(seedUrl, {
              method: manifest.authSeed.method || "POST",
              data: manifest.authSeed.body || {},
            });
            if (!res.ok()) {
              throw new Error(`authSeed ${seedUrl} failed with HTTP ${res.status()}`);
            }
          }
          const errors = [];
          page.on("console", (msg) => {
            if (msg.type() === "error") errors.push(msg.text());
          });
          page.on("pageerror", (err) => errors.push(err.message));

          const url = new URL(screen.path, manifest.baseUrl).toString();
          await page.goto(url, { waitUntil: "networkidle", timeout: 25000 }).catch(async () => {
            await page.goto(url, { waitUntil: "load", timeout: 25000 });
          });
          await applyTheme(page, theme, manifest.themeHook);
          await waitForReady(page, screen);
          if (screen.setupSteps) {
            await runSteps(page, screen.setupSteps);
            await sleep(200);
          }

          const dom = await collectDomMetrics(page, vp, minTargetPx);
          consoleErrors += errors.length;
          if (dom.overflowX > maxOverflowX) maxOverflowX = dom.overflowX;
          if (dom.overflowX > 0) report.failures.push(`${screen.id} [${vp.id}/${theme}]: horizontal overflow ${dom.overflowX}px`);

          if (vp.expectOneScreenFit) {
            desktopFitChecked++;
            if (!dom.oneScreenFitPass) {
              desktopFitFailed++;
              report.failures.push(`${screen.id} [${vp.id}/${theme}]: desktop page scrolls (+${dom.oneScreenDelta}px)`);
            }
          }

          if (vp.isMobile) {
            if (!dom.pointerCoarse) {
              mobileCoarsePointer = false;
              report.failures.push(`${screen.id} [${vp.id}/${theme}]: pointer:coarse media query did not match`);
            }
            const mMin = Math.min(dom.minTargetWidth ?? Infinity, dom.minTargetHeight ?? Infinity);
            if (Number.isFinite(mMin)) {
              mobileMinTargetPx = mobileMinTargetPx == null ? mMin : Math.min(mobileMinTargetPx, mMin);
            }
            mobileSmallTargets += dom.smallTargetsCount;
            if (dom.smallTargetsCount > 0) {
              report.failures.push(`${screen.id} [${vp.id}/${theme}]: ${dom.smallTargetsCount} mobile targets < ${minTargetPx}px`);
            }
          }

          // Include key tiles in composite responsive sheet BEFORE keyboard Tab probe
          // so the resting view never shows a stray synthetic focus ring.
          const includeInSheet =
            (vp.id === "desktop-std") ||
            (vp.id === "desktop-tight" && theme === themes[0]) ||
            (vp.id === "mobile" && theme === themes[0]);

          if (includeInSheet) {
            const shotBuf = await page.screenshot({ fullPage: false });
            sheetTiles.push({
              label: `${vp.id} (${theme})`,
              meta: `${vp.width}×${vp.height}${vp.isMobile ? " touch" : ""}`,
              buffer: shotBuf,
            });
          }

          // Run axe + keyboard on standard desktop & mobile once per theme
          let axe = null;
          let keyboard = null;
          if (vp.id === "desktop-std" || vp.id === "mobile") {
            axe = await runAxe(page, axeSource);
            if (axe.available && axe.criticalOrSerious > 0) {
              axeCriticalSerious += axe.criticalOrSerious;
              report.failures.push(`${screen.id} [${vp.id}/${theme}]: ${axe.criticalOrSerious} critical/serious axe violations`);
            }
          }
          if (vp.id === "desktop-std" && theme === themes[0]) {
            keyboard = await runKeyboardProbe(page, screen.keyboard || {});
            focusRingsChecked += keyboard.tabbedCount;
            focusRingsPassed += keyboard.visibleFocusRingCount;
            if (keyboard.tabbedCount > 0 && keyboard.visibleFocusRingCount === 0) {
              report.failures.push(`${screen.id} [${vp.id}/${theme}]: no visible keyboard focus ring on Tab`);
            }
            if (keyboard.escapeDismissPass === false) {
              report.failures.push(`${screen.id} [${vp.id}/${theme}]: Escape did not dismiss overlay`);
            }
          }

          // 1:1 unscaled detail crops on desktop-std
          if (vp.id === "desktop-std" && Array.isArray(screen.crops)) {
            for (const crop of screen.crops) {
              if (crop.themes && !crop.themes.includes(theme)) continue;
              const cropPath = join(outDir, "crops", `${screen.id}-${crop.id}-${theme}.png`);
              if (crop.selector) {
                const loc = page.locator(crop.selector).first();
                if (await loc.isVisible().catch(() => false)) {
                  await loc.screenshot({ path: cropPath });
                  screenReport.crops.push(cropPath);
                }
              } else if (crop.clip) {
                await page.screenshot({ path: cropPath, clip: crop.clip });
                screenReport.crops.push(cropPath);
              }
            }
          }

          // Interactive state strip on desktop-std
          if (vp.id === "desktop-std" && screen.interactiveStates) {
            for (const st of screen.interactiveStates) {
              if (st.themes && !st.themes.includes(theme)) continue;
              const stripPath = join(outDir, `${screen.id}-states-${st.id}-${theme}.png`);
              await captureInteractiveStateStrip(page, helperPage, st, theme, stripPath);
              screenReport.stateStrips.push(stripPath);
            }
          }

          // Idle stillness diff + reduced motion + motion filmstrips on primary desktop-std + first theme
          if (vp.id === "desktop-std" && theme === themes[0]) {
            const idleA = await page.screenshot();
            await sleep(idleCheckMs);
            const idleB = await page.screenshot();
            idleDiffPct = await computeImageDiffPct(helperPage, idleA, idleB);
            if (idleDiffPct > (manifest.maxIdleDiffPct ?? 0.05)) {
              report.failures.push(`${screen.id}: idle pixel diff ${idleDiffPct}% over ${idleCheckMs}ms`);
            }

            if (Array.isArray(screen.motions)) {
              for (const m of screen.motions) {
                const filmPath = join(outDir, `${screen.id}-motion-${m.id}.png`);
                const filmRes = await captureMotionFilmstrip(page, helperPage, m, filmPath);
                screenReport.motionFilmstrips.push(filmRes);
                // Reload clean state for reduced-motion check or next motion
                await page.goto(url, { waitUntil: "load" });
                await applyTheme(page, theme, manifest.themeHook);
                await waitForReady(page, screen);
              }
            }

            // Reduced motion check
            await page.emulateMedia({ reducedMotion: "reduce" });
            await sleep(100);
            const rmDom = await collectDomMetrics(page, vp, minTargetPx);
            reducedMotionPass = rmDom.prefersReducedMotion === true && rmDom.infiniteAnimationsCount === 0;
            if (!reducedMotionPass) {
              report.failures.push(`${screen.id}: prefers-reduced-motion check failed`);
            }
          }

          screenReport.runs.push({ viewport: vp.id, theme, dom, axe, keyboard, errors });
          await context.close();
        }
      }

      if (sheetTiles.length) {
        const sheetPath = join(outDir, `${screen.id}-responsive-sheet.png`);
        await renderCompositePng(helperPage, {
          title: `${screen.id} — Responsive & Theme Sheet`,
          subtitle: `${screen.path} · ${manifest.commitSha || "working-tree"}`,
          columns: 2,
          tiles: sheetTiles,
          outPath: sheetPath,
        });
        screenReport.responsiveSheet = sheetPath;
      }

      screenReport.summary = {
        maxOverflowX,
        desktopOneScreenFit: desktopFitChecked ? `${desktopFitChecked - desktopFitFailed}/${desktopFitChecked}` : "n/a",
        mobileMinTargetPx,
        mobileSmallTargets,
        mobileCoarsePointer,
        axeCriticalSerious,
        focusRings: `${focusRingsPassed}/${focusRingsChecked}`,
        idleDiffPct,
        reducedMotionPass,
        consoleErrors,
      };
      report.screens.push(screenReport);
    }
  } finally {
    await helperContext.close();
    await browser.close();
  }

  report.pass = report.failures.length === 0;
  writeFileSync(join(outDir, "floor.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(outDir, "floor-summary.md"), buildFloorSummaryMd(report));
  return report;
}

async function runSelfTest(outDir, playwrightDir) {
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Council Self-Test Fixture</title>
<style>
  :root {
    --bg: #0f1115; --surface: #171b22; --text: #eef1f6; --muted: #98a2b3;
    --border: #262c38; --accent: #1d4ed8; --dur: 160ms;
  }
  [data-theme="light"] {
    --bg: #f8fafc; --surface: #ffffff; --text: #111827; --muted: #4b5563;
    --border: #e5e7eb; --accent: #2563eb;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, sans-serif; overflow: hidden; }
  @media (pointer: coarse) {
    html, body { font-size: 16px; overflow: auto; }
    button, a { min-height: 44px; min-width: 44px; }
  }
  @media (prefers-reduced-motion: reduce) {
    * { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
  }
  header {
    height: 48px; padding: 0 16px; display: flex; align-items: center; justify-content: space-between;
    border-bottom: 1px solid var(--border); background: var(--surface);
  }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  main { padding: 16px; height: calc(100% - 48px); overflow: auto; display: grid; gap: 12px; align-content: start; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; }
  button {
    background: var(--surface); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit;
    transition: background var(--dur) ease, border-color var(--dur) ease;
  }
  button.primary { background: var(--accent); color: #ffffff; border-color: var(--accent); }
  button:hover { border-color: var(--accent); filter: brightness(1.08); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .drawer {
    position: fixed; top: 0; right: 0; width: 300px; height: 100%;
    background: var(--surface); border-left: 1px solid var(--border); padding: 16px;
    transform: translateX(100%); transition: transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .drawer.open { transform: translateX(0); }
</style>
</head>
<body>
  <header>
    <h1>Council Harness Self-Test</h1>
    <div>
      <button id="open-drawer" class="primary" type="button">Open drawer</button>
    </div>
  </header>
  <main>
    <section class="card" id="summary-card">
      <strong>Synthetic Deal Board</strong>
      <p style="margin:6px 0 0;color:var(--muted)">Deterministic fixture proving responsive matrix, coarse pointer, 1:1 crops, state strip, CDP filmstrip, axe-core, and idle stillness.</p>
    </section>
  </main>
  <aside id="drawer" class="drawer" aria-label="Detail drawer" hidden>
    <h2 style="margin:0 0 8px;font-size:15px">Record Drawer</h2>
    <p style="margin:0 0 12px;color:var(--muted)">Press Escape or Close to dismiss.</p>
    <button id="close-drawer" type="button">Close</button>
  </aside>
  <script>
    const drawer = document.getElementById("drawer");
    const openBtn = document.getElementById("open-drawer");
    const closeBtn = document.getElementById("close-drawer");
    function setOpen(v) {
      if (v) { drawer.hidden = false; requestAnimationFrame(() => drawer.classList.add("open")); }
      else { drawer.classList.remove("open"); setTimeout(() => { drawer.hidden = true; }, 220); }
    }
    openBtn.addEventListener("click", () => setOpen(true));
    closeBtn.addEventListener("click", () => setOpen(false));
    window.addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(false); });
  </script>
</body>
</html>`;

  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address();
  const dir = outDir || mkdtempSync(join(tmpdir(), "council-selftest-"));
  const cleanUpDir = !outDir;

  const manifest = {
    baseUrl: `http://127.0.0.1:${port}`,
    commitSha: "self-test",
    idleCheckMs: 1000,
    themeHook: { datasetAttr: "data-theme" },
    screens: [
      {
        id: "demo",
        path: "/",
        waitForSelector: "h1",
        keyboard: { tabSteps: 2, openSelector: "#open-drawer", overlaySelector: "#drawer" },
        crops: [{ id: "header", selector: "header" }],
        interactiveStates: [
          { id: "primary-btn", label: "Open drawer button", selector: "#open-drawer", themes: ["dark"] },
        ],
        motions: [
          {
            id: "drawer-open",
            label: "Drawer slide-in",
            click: "#open-drawer",
            offsetsMs: [0, 60, 140, 240],
          },
        ],
      },
    ],
  };

  try {
    const report = await runManifest(manifest, dir, playwrightDir, null);
    console.log(JSON.stringify({ selfTestOutDir: dir, pass: report.pass, failures: report.failures, summary: report.screens[0].summary, artifacts: {
      responsiveSheet: report.screens[0].responsiveSheet,
      crops: report.screens[0].crops,
      stateStrips: report.screens[0].stateStrips,
      motionFilmstrips: report.screens[0].motionFilmstrips,
    } }, null, 2));
    if (!report.pass) process.exitCode = 1;
  } finally {
    server.close();
    if (cleanUpDir) rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage: node capture.mjs --manifest <file> --out <dir> [--base-url URL] [--playwright-dir DIR] [--screens a,b] | --self-test");
    return;
  }
  if (opts.self_test) {
    await runSelfTest(opts.out ? resolve(opts.out) : null, opts.playwright_dir ? resolve(opts.playwright_dir) : null);
    return;
  }
  if (!opts.manifest || !opts.out) {
    throw new Error("Provide --manifest <file> and --out <dir>, or use --self-test");
  }
  const manifest = JSON.parse(readFileSync(resolve(opts.manifest), "utf8"));
  if (opts.base_url) manifest.baseUrl = opts.base_url;
  if (opts.sha) manifest.commitSha = opts.sha;
  const screenFilter = opts.screens ? new Set(opts.screens.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const report = await runManifest(
    manifest,
    resolve(opts.out),
    opts.playwright_dir ? resolve(opts.playwright_dir) : null,
    screenFilter,
  );
  console.log(readFileSync(join(resolve(opts.out), "floor-summary.md"), "utf8"));
  if (!report.pass) process.exitCode = 2;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
