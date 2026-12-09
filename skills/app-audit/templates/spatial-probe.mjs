#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RUBRIC = JSON.parse(readFileSync(join(HERE, "rubric.json"), "utf8"));
const RULES = RUBRIC.spatial_probe;
const PRINCIPLES = Object.keys(RUBRIC.design_principles);
const FAILURE_FIELDS = ["occluded", "small_targets", "contrast_failures", "focus_failures", "sticky_tab_failures"];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const delayPatterns = (patterns) => asList(patterns).map((pattern) => {
  const escaped = pattern.split("*").map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&")).join(".*");
  return new RegExp(escaped);
});
const startLayoutObserver = () => {
  window.__probeShifts = [];
  if (PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
    new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) if (!entry.hadRecentInput)
        window.__probeShifts.push({ time: entry.startTime, value: entry.value });
    }).observe({ type: "layout-shift", buffered: true });
  }
};
const expression = (fn, args) => `(${fn})(...${JSON.stringify(args)})`;

function options(argv) {
  const flags = new Set(["url", "out", "config", "view-id", "workspace", "themes", "click", "wait-for", "screenshot-dir", "playwright", "self-test", "empty-state", "loading-state", "delay-api"]);
  const cli = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].slice(2).split(/=(.*)/s, 2);
    if (!argv[i].startsWith("--") || !flags.has(flag)) throw Error(`Unknown argument ${argv[i]}`);
    if (["self-test", "empty-state", "loading-state"].includes(flag)) { cli[flag.replaceAll("-", "_")] = true; continue; }
    const key = flag.replaceAll("-", "_");
    const next = argv[i + 1];
    const value = inline ?? (flag === "workspace" && (!next || next.startsWith("--")) ? "true" : argv[++i]);
    if (!value || value.startsWith("--")) throw Error(`--${flag} needs a value`);
    if (flag === "workspace") {
      if (!["true", "false"].includes(value)) throw Error("--workspace expects true or false");
      cli.workspace = value === "true";
    } else if (["click", "wait-for", "delay-api"].includes(flag)) (cli[key] ||= []).push(value);
    else cli[key] = value;
  }
  const config = cli.config ? JSON.parse(readFileSync(cli.config, "utf8")) : {};
  const opts = { workspace: true, ...config, ...cli };
  opts.delay_api ??= config.state?.delay_api;
  opts.kind = cli.empty_state ? "empty" : cli.loading_state || cli.delay_api ? "loading" : config.state?.kind || config.kind;
  if (cli.empty_state && (cli.loading_state || cli.delay_api)) throw Error("Choose either an empty or a loading state");
  return opts;
}

const asList = (value) => value == null ? [] : Array.isArray(value) ? value : [value];

function chromiumPath() {
  if (process.env.PROBE_CHROME) {
    if (!existsSync(process.env.PROBE_CHROME)) throw Error("PROBE_CHROME does not exist");
    return process.env.PROBE_CHROME;
  }
  const caches = [process.env.PLAYWRIGHT_BROWSERS_PATH === "0" ? null : process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), "Library/Caches/ms-playwright"), join(homedir(), ".cache/ms-playwright")];
  const binaries = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-linux64/chrome", "chrome-linux/chrome", "chrome-win64/chrome.exe", "chrome-win/chrome.exe",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell", "chrome-headless-shell-mac-x64/chrome-headless-shell",
    "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell",
    "chrome-headless-shell-win64/chrome-headless-shell.exe",
  ];
  const cached = caches.filter((dir) => dir && existsSync(dir)).flatMap((dir) => readdirSync(dir)
    .filter((entry) => /^chromium(?:_headless_shell)?-\d+$/.test(entry))
    .sort((a, b) => Number(b.split("-").at(-1)) - Number(a.split("-").at(-1)))
    .flatMap((entry) => binaries.map((binary) => join(dir, entry, binary))));
  return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ...cached,
    ...(process.env.PATH || "").split(delimiter).flatMap((dir) => ["google-chrome", "chromium", "chromium-browser", "chrome.exe"].map((exe) => join(dir, exe))),
  ].find((file) => existsSync(file));
}

async function findPlaywright(explicit) {
  const here = createRequire(import.meta.url);
  const cwd = createRequire(join(process.cwd(), "spatial-probe.mjs"));
  const modulePaths = (process.env.NODE_PATH || "").split(delimiter).filter(Boolean);
  const find = (name) => {
    for (const req of [cwd, here]) {
      try { return req.resolve(name); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
    }
    for (const dir of modulePaths) {
      try { return here.resolve(join(resolve(dir), name)); } catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
    }
    return null;
  };
  const explicitPath = explicit && (isAbsolute(explicit) || existsSync(explicit));
  let entry;
  if (explicitPath) {
    const path = resolve(explicit);
    entry = [path, join(path, "playwright"), join(path, "playwright-core")].map(find).find(Boolean);
  } else entry = explicit ? find(explicit) : find("playwright") || find("playwright-core");
  if (explicit && !entry) throw Error(`Could not resolve Playwright at ${explicit}`);
  if (!entry) return null;
  const loaded = await import(pathToFileURL(entry));
  return loaded.chromium ? loaded : loaded.default;
}

async function playwrightBrowser(playwright, executablePath) {
  const browser = await playwright.chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  return {
    driver: "playwright", close: () => browser.close(),
    async page(viewport, theme, config = {}) {
      const { width, height, touch } = viewport;
      const context = await browser.newContext({
        viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme.scheme,
        contrast: theme.contrast === "more" ? "more" : "no-preference", deviceScaleFactor: 1,
      });
      try {
        if (config.kind === "loading") await context.addInitScript(startLayoutObserver);
        const page = await context.newPage();
        const devtools = await context.newCDPSession(page);
        const delays = delayPatterns(config.delay_api);
        let activeDelays = 0, delayCount = 0;
        if (delays.length) await page.route("**/*", async (route) => {
          if (!["fetch", "xhr"].includes(route.request().resourceType()) || !delays.some((pattern) => pattern.test(route.request().url())))
            return route.continue();
          delayCount++;
          activeDelays++;
          try { await sleep(config.delay_ms ?? 3500); await route.continue(); }
          finally { activeDelays--; }
        });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
        return {
          errors, close: () => context.close(),
          reduced: () => page.emulateMedia({ reducedMotion: "reduce" }),
          pseudo: pseudoController((method, params) => devtools.send(method, params)),
          delayStatus: () => ({ activeDelays, delayCount }),
          async goto(url) {
            const response = await page.goto(url, { waitUntil: config.kind === "loading" ? "domcontentloaded" : "load", timeout: 15000 });
            if (response && !response.ok()) throw Error(`HTTP ${response.status()} at ${url}`);
          },
          evaluate: (fn, ...args) => page.evaluate(expression(fn, args)),
          click: (selector) => (touch ? page.locator(selector).first().tap({ timeout: 6000 }) : page.locator(selector).first().click({ timeout: 6000 })),
          tab: (reverse) => page.keyboard.press(reverse ? "Shift+Tab" : "Tab"),
          screenshot: (path) => page.screenshot({ path }),
        };
      } catch (error) {
        await context.close();
        throw error;
      }
    },
  };
}

function devtools(send, subscribe) {
  const pending = new Map();
  const listeners = new Set();
  let next = 0;
  subscribe((message) => {
    if (message.id) pending.get(message.id)?.(message);
    else for (const listener of listeners) listener(message);
  });
  return {
    listeners,
    send(method, params = {}, sessionId) {
      return new Promise((accept, reject) => {
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error(`DevTools timed out on ${method}`));
        }, 12000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          pending.delete(id);
          if (message.error) reject(Error(`${method}: ${message.error.message}`));
          else accept(message.result);
        });
        send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
  };
}

function pseudoController(send) {
  let root;
  const ids = new Map();
  return async (selector, forcedPseudoClasses) => {
    if (!root) {
      await send("DOM.enable");
      await send("CSS.enable");
      root = (await send("DOM.getDocument")).root.nodeId;
    }
    if (!ids.has(selector)) ids.set(selector, (await send("DOM.querySelector", { nodeId: root, selector })).nodeId);
    const nodeId = ids.get(selector);
    if (nodeId) await send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses });
    return Boolean(nodeId);
  };
}

async function cdpBrowser(executable) {
  const profile = mkdtempSync(join(tmpdir(), "spatial-probe-chrome-"));
  const useSocket = typeof WebSocket === "function";
  const child = spawn(executable, [
    "--headless=new", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    useSocket ? "--remote-debugging-port=0" : "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "about:blank",
  ], { stdio: useSocket ? ["ignore", "ignore", "pipe"] : ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let spawnError;
  child.on("error", (error) => { spawnError = error; });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s) => { stderr = (stderr + s).slice(-8192); });
  let socket;
  const close = async () => {
    socket?.close();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { await exited; } finally { clearTimeout(kill); }
    }
    for (const stream of child.stdio) stream?.destroy();
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  };
  let client;
  try {
    if (useSocket) {
      const endpoint = await poll(() => {
        if (spawnError || child.exitCode !== null) throw Error(spawnError?.message || stderr || "Chrome exited");
        return stderr.match(/DevTools listening on (ws:\/\/\S+)/)?.[1];
      }, "Chrome DevTools");
      socket = new WebSocket(endpoint);
      await new Promise((accept, reject) => {
        const timer = setTimeout(() => reject(Error("DevTools WebSocket timed out")), 8000);
        socket.addEventListener("open", () => { clearTimeout(timer); accept(); }, { once: true });
        socket.addEventListener("error", () => { clearTimeout(timer); reject(Error("DevTools WebSocket failed")); }, { once: true });
      });
      client = devtools((data) => socket.send(data), (receive) => {
        socket.addEventListener("message", (event) => receive(JSON.parse(event.data)));
      });
    } else {
      // Early Node 20 releases lack a global WebSocket. Chrome also exposes CDP over a local pipe.
      child.stdio[3].on("error", () => {});
      client = devtools((data) => child.stdio[3].write(data + "\0"), (receive) => {
        let buffer = "";
        child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
          const frames = (buffer + chunk).split("\0");
          buffer = frames.pop();
          for (const frame of frames) receive(JSON.parse(frame));
        });
      });
    }
    await client.send("Browser.getVersion");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    driver: useSocket ? "cdp-websocket" : "cdp-pipe", close,
    async page({ width, height, touch }, theme, config = {}) {
      const { browserContextId } = await client.send("Target.createBrowserContext");
      let listener;
      const dispose = async () => {
        client.listeners.delete(listener);
        await client.send("Target.disposeBrowserContext", { browserContextId });
      };
      try {
        const { targetId } = await client.send("Target.createTarget", { url: "about:blank", browserContextId });
        const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
        const send = (method, params) => client.send(method, params, sessionId);
        const errors = [];
        const httpErrors = [];
        const delays = delayPatterns(config.delay_api);
        let activeDelays = 0, delayCount = 0;
        const delayTimers = new Set();
        const media = [
          { name: "prefers-color-scheme", value: theme.scheme }, { name: "prefers-contrast", value: theme.contrast || "no-preference" },
        ];
        listener = (event) => {
          if (event.sessionId !== sessionId) return;
          const { method, params } = event;
          if (method === "Fetch.requestPaused") {
            activeDelays++; delayCount++;
            const timer = setTimeout(async () => {
              delayTimers.delete(timer);
              try { await send("Fetch.continueRequest", { requestId: params.requestId }); }
              catch (error) { errors.push(error.message); }
              finally { activeDelays--; }
            }, config.delay_ms ?? 3500);
            delayTimers.add(timer);
          }
          if (method === "Runtime.exceptionThrown") errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
          if (method === "Runtime.consoleAPICalled" && params.type === "error")
            errors.push(params.args.map((a) => a.value ?? a.description ?? a.type).join(" "));
          if (method === "Log.entryAdded" && params.entry.level === "error" && params.entry.source !== "javascript") errors.push(params.entry.text);
          if (method === "Network.responseReceived" && params.type === "Document" && params.response.status >= 400)
            httpErrors.push(`HTTP ${params.response.status} at ${params.response.url}`);
        };
        client.listeners.add(listener);
        for (const domain of ["Page", "Runtime", "Log", "Network"]) await send(`${domain}.enable`);
        await send("Emulation.setDeviceMetricsOverride", { width, height, mobile: touch, deviceScaleFactor: 1 });
        await send("Emulation.setTouchEmulationEnabled", { enabled: touch, ...(touch ? { maxTouchPoints: 5 } : {}) });
        await send("Emulation.setEmulatedMedia", { features: media });
        if (config.kind === "loading") await send("Page.addScriptToEvaluateOnNewDocument", { source: expression(startLayoutObserver, []) });
        if (delays.length) await send("Fetch.enable", { patterns: asList(config.delay_api).flatMap((pattern) =>
          ["XHR", "Fetch"].map((resourceType) => ({ urlPattern: `*${pattern}*`, resourceType }))) });
        const evaluate = async (fn, ...args) => {
          const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: expression(fn, args), awaitPromise: true, returnByValue: true });
          if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
          return result.value;
        };
        return {
          evaluate, errors, async close() {
            for (const timer of delayTimers) clearTimeout(timer);
            await dispose();
          },
          reduced: () => send("Emulation.setEmulatedMedia", { features: [...media, { name: "prefers-reduced-motion", value: "reduce" }] }),
          pseudo: pseudoController(send),
          delayStatus: () => ({ activeDelays, delayCount }),
          async goto(url) {
            httpErrors.length = 0;
            let loaded = false;
            const onLoad = (event) => { if (event.sessionId === sessionId && event.method === (config.kind === "loading" ? "Page.domContentEventFired" : "Page.loadEventFired")) loaded = true; };
            client.listeners.add(onLoad);
            try {
              const result = await send("Page.navigate", { url });
              if (result.errorText) throw Error(result.errorText);
              if (result.loaderId) await poll(() => loaded, `page load at ${url}`, 15000);
              if (httpErrors.length) throw Error(httpErrors[0]);
            } finally { client.listeners.delete(onLoad); }
          },
          async click(selector) {
            const point = await poll(() => evaluate((s) => {
              const el = document.querySelector(s);
              if (!el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || el.matches(":disabled,[aria-disabled=true]")) return null;
              el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
              const rect = el.getBoundingClientRect();
              const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
              const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
              const hit = document.elementFromPoint(x, y);
              return hit && el.contains(hit) ? { x, y } : null;
            }, selector), `clickable ${selector}`);
            if (touch) {
              await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
              await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            } else {
              await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
              await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
            }
          },
          async tab(reverse) {
            const key = (type, code, codeNumber, modifiers) => send("Input.dispatchKeyEvent", {
              type, code, key: code === "ShiftLeft" ? "Shift" : code, windowsVirtualKeyCode: codeNumber, modifiers,
            });
            if (reverse) await key("rawKeyDown", "ShiftLeft", 16, 8);
            await key("rawKeyDown", "Tab", 9, reverse ? 8 : 0);
            await key("keyUp", "Tab", 9, reverse ? 8 : 0);
            if (reverse) await key("keyUp", "ShiftLeft", 16, 0);
          },
          async screenshot(path) {
            const { data } = await send("Page.captureScreenshot", { format: "png" });
            writeFileSync(path, Buffer.from(data, "base64"));
          },
        };
      } catch (error) {
        await dispose();
        throw error;
      }
    },
  };
}

async function openBrowser(explicit) {
  const playwright = await findPlaywright(explicit);
  const executable = chromiumPath();
  if (playwright) {
    try { return await playwrightBrowser(playwright, process.env.PROBE_CHROME || (existsSync(playwright.chromium.executablePath()) ? undefined : executable)); }
    catch (error) { if (!executable || explicit) throw error; }
  }
  if (executable) return cdpBrowser(executable);
  throw Error("No Chromium browser found. Set PROBE_CHROME or --playwright to an existing browser installation.");
}

async function poll(test, label, timeout = 6500) {
  const end = Date.now() + timeout;
  do {
    const value = await test();
    if (value) return value;
    await sleep(50);
  } while (Date.now() < end);
  throw Error(`Timed out waiting for ${label}`);
}

function themeDescriptor(raw) {
  const theme = typeof raw === "string" ? { name: raw } : raw;
  if (typeof theme?.name !== "string" || !theme.name.trim()) throw Error("Each theme needs a name");
  const key = theme.name.trim().toLowerCase().replace(/\s+/g, "-");
  return {
    scheme: /dark/i.test(key) ? "dark" : "light",
    ...( /contrast|color-assist/i.test(key) ? { contrast: "more" } : {}),
    ...theme, key, auto: theme.auto ?? (typeof raw === "string"),
  };
}

function discoverThemes() {
  const themes = new Set(["light", "dark"]);
  const styles = (rules) => {
    for (const rule of rules) {
      if (rule.conditionText?.includes("prefers-contrast: more")) themes.add("high-contrast");
      for (const match of (rule.selectorText || "").matchAll(/\[data-theme\s*=\s*["']?([\w-]+)["']?\]|\.(dark|light|high-contrast|color-assist[\w-]*)\b/g))
        themes.add(match[1] || match[2]);
      if (rule.cssRules) styles(rule.cssRules);
    }
  };
  for (const sheet of document.styleSheets) {
    try { styles(sheet.cssRules); } catch (error) { if (error.name !== "SecurityError") throw error; }
  }
  for (const el of document.querySelectorAll("[data-theme],[data-set-theme],[data-theme-value],select[name=theme] option")) {
    const value = el.dataset.setTheme || el.dataset.themeValue || el.dataset.theme || el.value;
    if (value && !/^(auto|system|default)$/i.test(value)) themes.add(value);
  }
  return [...themes];
}

async function applyTheme(page, theme) {
  const clicks = [...asList(theme.click)];
  if (theme.auto && !clicks.length) {
    const selector = await page.evaluate((key) => {
      for (const attribute of ["data-set-theme", "data-theme-value", "data-theme"]) {
        const selector = `button[${attribute}="${CSS.escape(key)}"],[role=button][${attribute}="${CSS.escape(key)}"]`;
        if ([...document.querySelectorAll(selector)].some((el) => el.checkVisibility() && el.getClientRects().length)) return selector;
      }
      return null;
    }, theme.key);
    if (selector) clicks.push(selector);
  }
  if (theme.attribute !== undefined || theme.class || (theme.auto && !clicks.length)) {
    await page.evaluate(({ attribute, class: classes, target, auto, key, scheme }) => {
      let root = target ? document.querySelector(target) : document.documentElement;
      if (!root) throw Error(`Missing theme target ${target}`);
      if (attribute !== undefined) {
        for (const [name, value] of Object.entries(typeof attribute === "string" ? { "data-theme": attribute } : attribute)) {
          if (value === null) root.removeAttribute(name);
          else root.setAttribute(name, value);
        }
      }
      for (const name of Array.isArray(classes) ? classes : classes?.split(/\s+/) || []) root.classList.add(name);
      if (!auto) return;
      if (document.body?.hasAttribute("data-theme") && !root.hasAttribute("data-theme")) root = document.body;
      const matching = [];
      const scan = (rules) => {
        for (const rule of rules) {
          if (rule.selectorText) matching.push(rule.selectorText);
          if (rule.cssRules) scan(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try { scan(sheet.cssRules); } catch (error) { if (error.name !== "SecurityError") throw error; }
      }
      if (root.hasAttribute("data-theme") || matching.some((selector) => /\[data-theme(?:\s|=|\])/.test(selector)))
        root.setAttribute("data-theme", key);
      if (matching.some((selector) => new RegExp(`\\\\.${CSS.escape(key)}(?![\\\\w-])`).test(selector))) {
        root.classList.remove("light", "dark", "high-contrast", "color-assist-light", "color-assist-dark");
        root.classList.add(scheme, key);
      }
    }, theme);
  }
  for (const selector of clicks) await page.click(selector);
  if (theme.wait_for) await visibleSelector(page, theme.wait_for);
}

function visibleSelector(page, selector) {
  return poll(() => page.evaluate((s) => [...document.querySelectorAll(s)]
    .some((el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getClientRects().length), selector), selector);
}

function installInspection(rules, config) {
  const { selectors = {} } = config;
  const controls = "button,a[href],input:not([type=hidden]),select,textarea,summary,[role=tab],[role=button]";
  const candidates = `${controls},[tabindex],[contenteditable],iframe`;
  const drawerSelector = "dialog[open],[role=dialog],[data-drawer],aside";
  const barsSelector = "header,footer,nav,aside,thead,th,[role=banner],[role=navigation],[role=columnheader],[data-sticky-header],[data-fixed-chrome]";
  const root = document.documentElement;
  const page = document.scrollingElement;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const colors = new Map();
  const ids = new WeakMap();
  let nextId = 0;
  const all = (selector, node = document) => [...node.querySelectorAll(selector)];
  const css = (el, pseudo) => getComputedStyle(el, pseudo);
  const rect = (el) => el.getBoundingClientRect();
  const px = (v) => parseFloat(v) || 0;
  const rounded = (n) => Math.round(n * 100) / 100;
  const viewport = () => ({ left: 0, top: 0, right: root.clientWidth, bottom: root.clientHeight });
  const range = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
  const intersect = (a, b) => range(Math.max(a.left, b.left), Math.max(a.top, b.top), Math.min(a.right, b.right), Math.min(a.bottom, b.bottom));
  const overlaps = (box, tolerance = 0) => box.width > tolerance && box.height > tolerance;
  const ancestor = (el) => el.parentElement || el.getRootNode().host || null;

  function label(el) {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts = [];
    for (let node = el; node && node !== root; node = ancestor(node)) {
      const parent = ancestor(node);
      if (node.id) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
      const siblings = parent ? [...parent.children].filter((child) => child.localName === node.localName) : [];
      parts.unshift(node.localName + (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : ""));
    }
    return parts.join(" > ") || "html";
  }

  function clientBox(el) {
    const bounds = rect(el);
    const { clientLeft, clientTop, clientWidth, clientHeight } = el;
    const left = bounds.left + clientLeft, top = bounds.top + clientTop;
    return range(left, top, left + clientWidth, top + clientHeight);
  }

  const modal = all("dialog:modal").at(-1);
  function rendered(el) {
    return Boolean(el?.checkVisibility({
      opacityProperty: true, visibilityProperty: true,
    }) && rect(el).width > 0 && rect(el).height > 0);
  }

  function clipWithAncestors(el, box, always = false) {
    const fixed = css(el).position === "fixed" || el.matches("dialog:modal");
    if (el.matches("dialog:modal")) return box;
    for (let a = ancestor(el); a && a !== page; a = ancestor(a)) {
      const style = css(a);
      if (fixed && style.transform === "none" && style.contain === "none" && style.filter === "none" && style.perspective === "none") continue;
      const limits = always ? /hidden|clip|auto|scroll/ : /hidden|clip/;
      if (!limits.test(style.overflowX) && !limits.test(style.overflowY)) continue;
      const clip = clientBox(a);
      const margin = px(style.overflowClipMargin);
      const clipX = limits.test(style.overflowX), clipY = limits.test(style.overflowY);
      box = range(clipX ? Math.max(box.left, clip.left - margin) : box.left,
        clipY ? Math.max(box.top, clip.top - margin) : box.top,
        clipX ? Math.min(box.right, clip.right + margin) : box.right,
        clipY ? Math.min(box.bottom, clip.bottom + margin) : box.bottom);
      if (!overlaps(box) || a.matches("dialog:modal")) break;
    }
    return box;
  }

  function auditable(el) {
    if (!rendered(el) || !overlaps(clipWithAncestors(el, rect(el)))) return false;
    const box = rect(el);
    if (box.bottom + scrollY <= 0) return false;
    if (box.right + scrollX <= 0 && css(scrollport(el, "x")).direction !== "rtl") return false;
    if (css(el).position === "fixed" && !overlaps(intersect(box, viewport()))) return false;
    return !modal || modal.contains(el);
  }

  function interactive(el) {
    return auditable(el) && !el.closest("[inert],[aria-hidden=true],[aria-disabled=true]") && !el.matches(":disabled");
  }

  function paintedBars() {
    return all("*").filter((el) => {
      const style = css(el);
      if (style.position !== "fixed" && style.position !== "sticky") return false;
      if (!rendered(el) || el.matches(drawerSelector) && !el.matches("aside")) return false;
      if (el.matches(barsSelector)) return true;
      const { width, height } = rect(el);
      const wideBar = width >= height * 2 && width >= root.clientWidth * 0.25;
      const tallBar = height >= width * 2 && height >= root.clientHeight * 0.25;
      return wideBar || tallBar;
    });
  }

  function barEdge(el, box, bounds) {
    const style = css(el);
    if (box.width >= box.height) {
      if (style.bottom !== "auto" && box.bottom >= bounds.bottom - px(style.bottom) - 2) return "bottom";
      if (style.top !== "auto" && box.top <= bounds.top + px(style.top) + 2) return "top";
    }
    if (box.height >= box.width) {
      if (style.right !== "auto" && box.right >= bounds.right - px(style.right) - 2) return "right";
      if (style.left !== "auto" && box.left <= bounds.left + px(style.left) + 2) return "left";
    }
    return null;
  }

  function scrollport(el, axis) {
    for (let a = ancestor(el); a && a !== page; a = ancestor(a)) {
      if (/auto|scroll|hidden|overlay/.test(axis === "x" ? css(a).overflowX : css(a).overflowY)) return a;
    }
    return page;
  }

  function spatial(touch) {
    const overflow_px = Math.max(0, root.scrollWidth - innerWidth);
    const page_scroll_px = Math.max(0, root.scrollHeight - innerHeight);
    const densities = all(selectors.density ||
      "[data-record],[data-row],[role=row],tbody tr,[data-value],main li,main dd,main button,main input,main select,main textarea")
      .filter((el) => !el.closest("header,footer,nav,thead,[role=columnheader]") && auditable(el))
      .map((el) => intersect(clipWithAncestors(el, rect(el), true), viewport())).filter((box) => overlaps(box));
    const cuts = [...new Set(densities.flatMap((box) => [box.left, box.right]))].sort((a, b) => a - b);
    let area = 0;
    for (let i = 1; i < cuts.length; i++) {
      const [left, right] = [cuts[i - 1], cuts[i]];
      const bands = densities.filter((box) => box.left < right && box.right > left).sort((a, b) => a.top - b.top);
      let end = 0;
      for (const band of bands) {
        area += (right - left) * Math.max(0, band.bottom - Math.max(end, band.top));
        end = Math.max(end, band.bottom);
      }
    }
    const above_fold_density_pct = rounded(100 * area / Math.max(1, root.clientWidth * root.clientHeight));
    const small_targets = [], occluded = [];
    if (!touch) return { overflow_px, page_scroll_px, above_fold_density_pct, small_targets, occluded };

    const targets = all(controls).filter(interactive).map((el) => ({
      el, box: rect(el), visibleBox: clipWithAncestors(el, rect(el), true), neighbors: [],
    })).sort((a, b) => a.box.left - b.box.left);
    for (let i = 0; i < targets.length; i++) {
      const a = targets[i];
      for (let j = i + 1; j < targets.length && targets[j].box.left < a.box.right; j++) {
        const b = targets[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const hit = intersect(a.visibleBox, b.visibleBox);
        if (!overlaps(hit, rules.touch_overlap_tolerance_px)) continue;
        a.neighbors.push({ target: label(b.el), width_px: rounded(hit.width), height_px: rounded(hit.height) });
        b.neighbors.push({ target: label(a.el), width_px: rounded(hit.width), height_px: rounded(hit.height) });
      }
      const { width, height } = a.box;
      if (width < rules.touch_target_min_px || height < rules.touch_target_min_px || a.neighbors.length) {
        small_targets.push({ target: label(a.el), width_px: rounded(width), height_px: rounded(height), overlaps: a.neighbors });
      }
    }

    const bars = paintedBars();
    if (!bars.length) return { overflow_px, page_scroll_px, above_fold_density_pct, small_targets, occluded };
    const lastByPort = new Map();
    const rows = selectors.rows || "tr,[role=row],li,[role=listitem],[data-row],[data-record],main article,main dd,main > section > :last-child";
    for (const el of all(rows)) {
      if (!auditable(el) || el.closest("header,footer,nav,thead,[role=banner],[role=navigation]")) continue;
      if (!el.textContent.trim() && !el.matches(controls) && !el.querySelector(`img,svg,${controls}`)) continue;
      const port = scrollport(el, "y");
      if (!lastByPort.has(port)) lastByPort.set(port, new Map());
      lastByPort.get(port).set(el.closest("table,[role=table],[role=grid],ul,ol,[role=list]") || port, el);
    }
    // Plain flex/grid workspaces often use unannotated divs for the final content pane.
    for (const el of all("main, [role=main]")) {
      const last = [...el.children].filter(auditable).at(-1);
      if (last && !lastByPort.has(scrollport(last, "y"))) lastByPort.set(scrollport(last, "y"), new Map([[el, last]]));
    }
    const drawers = all(drawerSelector).filter(auditable);
    const ends = all("tr > :last-child,[role=row] > :last-child,col:last-child," + (selectors.right_edge || "[data-right-edge]"))
      .filter(auditable);
    const rightByPort = new Map();
    for (const el of ends) {
      const port = scrollport(el, "x");
      if (!rightByPort.has(port)) rightByPort.set(port, []);
      rightByPort.get(port).push(el);
    }
    function check(el, kind, allowed) {
      const bounds = viewport();
      const box = intersect(clipWithAncestors(el, rect(el), true), bounds);
      if (!overlaps(box)) return;
      for (const bar of bars) {
        if (bar === el || bar.contains(el) || el.contains(bar)) continue;
        const boundsForBar = css(bar).position === "sticky" && scrollport(bar, "y") !== page
          ? clientBox(scrollport(bar, "y")) : bounds;
        const chrome = intersect(clipWithAncestors(bar, rect(bar), true), bounds);
        if (!overlaps(chrome)) continue;
        const side = barEdge(bar, chrome, boundsForBar);
        if (!allowed.includes(side)) continue;
        const hit = intersect(box, chrome);
        if (!overlaps(hit)) continue;
        const x = (hit.left + hit.right) / 2, y = (hit.top + hit.bottom) / 2;
        const stack = document.elementsFromPoint(x, y);
        const barIndex = stack.findIndex((node) => bar.contains(node));
        const elIndex = stack.findIndex((node) => el.contains(node));
        if (barIndex < 0 || (elIndex >= 0 && elIndex < barIndex) || (elIndex < 0 && modal && modal.contains(el))) continue;
        const target = label(el), chromeLabel = label(bar);
        if (!occluded.some((entry) => entry.target === target && entry.chrome === chromeLabel && entry.kind === kind)) {
          occluded.push({ target, kind, chrome: chromeLabel, side, width_px: rounded(hit.width), height_px: rounded(hit.height) });
        }
      }
    }
    function atEnd(port, axis, fn) {
      const left = port.scrollLeft, top = port.scrollTop;
      const prop = axis === "x" ? "scrollLeft" : "scrollTop";
      // Logical end may use negative scrollLeft in RTL.
      port.scrollTo({ left: axis === "x" ? (css(port).direction === "rtl" ? -port.scrollWidth : port.scrollWidth) : left,
        top: axis === "y" ? port.scrollHeight : top, behavior: "instant" });
      try { fn(); } finally {
        if (port[prop] !== (axis === "x" ? left : top)) port.scrollTo({ left, top, behavior: "instant" });
      }
    }
    for (const drawer of drawers) check(drawer, "drawer", ["top", "bottom", "left", "right"]);
    for (const [port, group] of lastByPort) atEnd(port, "y", () => {
      for (const el of group.values()) check(el, "last_item", ["top", "bottom", "left", "right"]);
    });
    for (const [port, cells] of rightByPort) {
      atEnd(port, "x", () => {
        for (const el of cells) check(el, "edge_cell", ["left", "right"]);
        for (const verticalPort of new Set(cells.map((el) => scrollport(el, "y")))) atEnd(verticalPort, "y", () => {
          for (const el of cells) if (scrollport(el, "y") === verticalPort) check(el, "edge_cell", ["left", "right", "bottom"]);
        });
      });
    }
    return { overflow_px, page_scroll_px, above_fold_density_pct, small_targets, occluded };
  }

  function color(value) {
    if (!colors.has(value)) {
      const rgb = value.match(/^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/);
      if (rgb) colors.set(value, [+rgb[1], +rgb[2], +rgb[3], rgb[4] === undefined ? 1 : +rgb[4]]);
      else {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "transparent";
        ctx.fillStyle = value;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        colors.set(value, [r, g, b, a / 255]);
      }
    }
    return colors.get(value);
  }

  function over(front, back) {
    const a = front[3] + back[3] * (1 - front[3]);
    if (!a) return [0, 0, 0, 0];
    return [0, 1, 2].map((i) => (front[i] * front[3] + back[i] * back[3] * (1 - front[3])) / a).concat(a);
  }

  function paint(el, foreground) {
    let ink = foreground, surface = [0, 0, 0, 0];
    for (let a = el; a; a = ancestor(a)) {
      const style = css(a);
      const behind = color(style.backgroundColor);
      if (surface[3] < 1 && style.backgroundImage !== "none") {
        coverage.add(`${label(a)} has a background image or gradient`);
        return null;
      }
      const opacity = Number(style.opacity);
      ink = over(ink, behind);
      surface = over(surface, behind);
      ink[3] *= opacity;
      surface[3] *= opacity;
    }
    // Resolve the browser canvas using the computed color scheme, including UA dark mode.
    const base = color(css(root).colorScheme.includes("dark") &&
      (!css(root).colorScheme.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches) ? "rgb(18, 18, 18)" : "white");
    return [over(ink, base), over(surface, base)];
  }

  const luminance = (c) => c.slice(0, 3).map((value) => value / 255)
    .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  function ratio(a, b) {
    const one = luminance(a), two = luminance(b);
    return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
  }
  function svgSurface(el) {
    const text = el.closest("text");
    if (!text) return [0, 0, 0, 0];
    const box = rect(el);
    const point = new DOMPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
    for (let branch = text; branch?.parentElement instanceof SVGElement; branch = branch.parentElement) {
      for (let sibling = branch.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (!(sibling instanceof SVGGeometryElement) || !rendered(sibling)) continue;
        const fill = css(sibling);
        if (fill.fill === "none") continue;
        const matrix = sibling.getScreenCTM();
        if (!matrix || !sibling.isPointInFill(point.matrixTransform(matrix.inverse()))) continue;
        const shade = [...color(fill.fill)];
        shade[3] *= Number(fill.fillOpacity) * Number(fill.opacity);
        return shade;
      }
    }
    return [0, 0, 0, 0];
  }

  const coverage = new Set();
  const contrast = [];
  const contrastKeys = new Set();
  function checkContrast(el, type, state, pair, minimum) {
    if (!pair) return;
    const value = ratio(...pair);
    if (value >= minimum) return;
    const target = label(el);
    const key = JSON.stringify([target, type, rounded(value), minimum]);
    if (contrastKeys.has(key)) return;
    contrastKeys.add(key);
    contrast.push({ target, type, state, ratio: rounded(value), minimum });
  }

  function plainText(el) {
    return [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue.trim());
  }
  function textContrast(el, state, pseudo) {
    const style = css(el, pseudo);
    const min = px(style.fontSize) >= 24 || (px(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700)
      ? rules.large_text_contrast_min : rules.text_contrast_min;
    const rgba = [...color(el instanceof SVGElement ? style.fill : style.color)];
    if (pseudo) {
      rgba[3] *= Number(style.opacity);
      const pseudoSurface = color(style.backgroundColor);
      const pair = paint(el, over(rgba, pseudoSurface));
      const background = paint(el, pseudoSurface);
      checkContrast(el, pseudo, state, pair && background && [pair[0], background[0]], min);
    } else if (el instanceof SVGElement) {
      rgba[3] *= Number(style.fillOpacity);
      const backing = svgSurface(el);
      const pair = paint(el, over(rgba, backing));
      const background = paint(el, backing);
      checkContrast(el, "text", state, pair && background && [pair[0], background[0]], min);
    } else checkContrast(el, "text", state, paint(el, rgba), min);
  }

  const borders = 'button.primary,button[data-primary],[role=button].primary,[data-variant=primary],[data-primary=true],input:not([type=hidden]),select,textarea,.chip,[data-chip],[role=option]';
  function controlContrast(el, state) {
    if (el.matches("input:not([type=button],[type=submit],[type=reset],[type=checkbox],[type=radio],[type=range],[type=file],[type=color]), textarea") && el.hasAttribute("placeholder")) {
      textContrast(el, state, "::placeholder");
    }
    if (!el.matches(borders) || el.matches(":disabled,[aria-disabled=true]")) return;
    const style = css(el);
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      const border = color(style[`border${side}Color`]);
      if (border[3] && px(style[`border${side}Width`]) > 0 && !/none|hidden/.test(style[`border${side}Style`])) {
        const background = color(style.backgroundColor);
        const painted = style.backgroundClip.split(",").at(-1).trim() === "border-box" ? over(border, background) : [...border];
        painted[3] *= Number(style.opacity);
        checkContrast(el, "border", state, paint(ancestor(el), painted), rules.component_contrast_min);
      }
    }
  }

  function contrastOf(el, state) {
    if (plainText(el) || el.matches("input:not([type=hidden],[type=checkbox],[type=radio],[type=range],[type=color]),select,textarea")) {
      if (!el.matches("input[placeholder],textarea[placeholder]") || el.value) textContrast(el, state);
    }
    controlContrast(el, state);
  }

  function styleRings(el) {
    const style = css(el);
    const list = [];
    if (style.outlineStyle === "solid") {
      list.push({ type: "outline", color: style.outlineColor, width: px(style.outlineWidth), offset: px(style.outlineOffset), x: 0, y: 0 });
    }
    // Match comma-separated layers while preserving commas in computed color functions.
    for (const part of style.boxShadow.match(/(?:[^,(]+|\([^)]*\))+/g) || []) {
      const col = part.match(/\w+\([^)]*\)/)?.[0];
      if (!col) continue;
      const [x, y, blur, spread = 0] = part.replace(col, "").match(/-?[\d.]+px/g)?.map(px) || [];
      if (blur === 0 && spread > 0) list.push({ type: "shadow", color: col, width: spread - Math.max(Math.abs(x), Math.abs(y)), offset: part.includes("inset") ? -spread : 0, x, y });
    }
    return list;
  }

  const baseline = new WeakMap();
  const focusFailures = new Map(), stickyFailures = new Map();
  let keyboardTargets = 0;

  function describeState(el) {
    return el.matches(":active") ? "active" : el.matches("[aria-selected=true],[aria-pressed=true],[aria-current]:not([aria-current=false]),:checked") ? "selected" : "default";
  }

  function begin() {
    for (const el of all("*")) {
      if (!auditable(el) || el.closest("script,style,noscript,template,option")) continue;
      contrastOf(el, describeState(el));
      const scroller = (el.scrollWidth > el.clientWidth && /auto|scroll/.test(css(el).overflowX)) ||
        (el.scrollHeight > el.clientHeight && /auto|scroll/.test(css(el).overflowY));
      if ((el.matches(candidates) || scroller) && interactive(el)) {
        baseline.set(el, styleRings(el));
        keyboardTargets++;
      }
    }
    return { keyboardTargets };
  }

  function sameRing(a, b) {
    return a.color === b.color && a.width === b.width && a.offset === b.offset && a.x === b.x && a.y === b.y && a.type === b.type;
  }

  function focusRing(el) {
    if (!el.matches(":focus-visible")) return { reason: "keyboard focus does not match :focus-visible" };
    const rings = styleRings(el);
    const box = rect(el);
    let failure = { reason: "no distinct solid focus ring", width_px: Math.max(0, ...rings.map((ring) => ring.width)) };
    for (const ring of rings) {
      if (ring.width < rules.focus_ring_min_px || (baseline.get(el) || []).some((prior) => sameRing(ring, prior))) continue;
      const outside = ring.width + ring.offset;
      const pair = paint(outside <= 0 ? el : ancestor(el), color(ring.color));
      if (!pair) {
        failure = { reason: "focus ring surface could not be measured", width_px: ring.width };
        continue;
      }
      const value = ratio(...pair);
      if (value < rules.component_contrast_min) {
        failure = { reason: "low-contrast focus ring", width_px: ring.width, ratio: rounded(value) };
        continue;
      }
      const outer = range(box.left - outside + ring.x, box.top - outside + ring.y,
        box.right + outside + ring.x, box.bottom + outside + ring.y);
      const clip = clipWithAncestors(el, outer, true);
      if (clip.width < outer.width - 0.1 || clip.height < outer.height - 0.1) {
        failure = { reason: "clipped focus ring", width_px: ring.width, ratio: rounded(value) };
        continue;
      }
      return null;
    }
    return failure;
  }

  function reverseClearance(el) {
    const box = rect(el);
    const errors = [];
    for (const header of paintedBars()) {
      if (header === el || header.contains(el) || el.contains(header)) continue;
      const port = scrollport(header, "y");
      const fixed = css(header).position === "fixed";
      if (!fixed && port !== page && !port.contains(el)) continue;
      const portBox = fixed || port === page ? viewport() : clientBox(port);
      const bounds = intersect(rect(header), portBox);
      if (!overlaps(bounds) || barEdge(header, bounds, portBox) !== "top") continue;
      const hit = intersect(bounds, box);
      if (!overlaps(hit)) continue;
      const stack = document.elementsFromPoint((hit.left + hit.right) / 2, (hit.top + hit.bottom) / 2);
      const hi = stack.findIndex((node) => header.contains(node));
      const ei = stack.findIndex((node) => el.contains(node));
      if (hi < 0 || (ei >= 0 && ei < hi)) continue;
      const container = fixed ? page : port;
      const style = css(container);
      const paddingValue = style.scrollPaddingBlockStart;
      const padding = px(paddingValue) * (paddingValue.endsWith("%") ? container.clientHeight / 100 : 1);
      errors.push({ header: label(header), overlap_px: rounded(hit.height), scroll_padding_block_start_px: rounded(padding) });
    }
    return errors;
  }

  function focused(reverse) {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!el || el === document.body || el === root) return 0;
    if (!ids.has(el)) ids.set(el, ++nextId);
    if (!interactive(el)) return ids.get(el);
    const target = label(el);
    const ring = focusRing(el);
    if (ring) focusFailures.set(target, { target, ...ring });
    contrastOf(el, "focus-visible");
    for (const child of all("*", el)) if (auditable(child)) contrastOf(child, "focus-visible");
    if (reverse) for (const error of reverseClearance(el)) stickyFailures.set(`${target}|${error.header}`, { target, ...error });
    return ids.get(el);
  }

  const principles = Object.fromEntries(config.principles.map((key) => [key, { checked: true, failures: [] }]));
  const fail = (key, el, reason, details = {}) => {
    principles[key].failures.push({ target: el ? label(el) : "document", reason, ...details });
  };
  const defaultSurface = "[data-task-surface],[data-workspace-pane],[data-pane],[role=tabpanel],main,dialog[open],[role=dialog]";
  const surfaceSelector = selectors.surface || defaultSurface;
  const semantic = selectors.semantic || '[data-status],[role=status],[role=alert],[data-semantic],[class*="status-"],.success,.warning,.danger,.error,.ok,[data-variant=success],[data-variant=warning],[data-variant=danger]';
  const skeletonSelector = selectors.skeleton || '[data-skeleton],.skeleton,[class*="skeleton-"]';
  const onScreen = (el) => auditable(el) && overlaps(intersect(clipWithAncestors(el, rect(el), true), viewport()));
  const primary = '[data-primary]:not([data-primary=false]),.primary,.btn-primary,[data-variant=primary]';
  const action = `button,[role=button],[role=tab],summary,input[type=submit],input[type=reset],input[type=button],a[href]`;
  const affordanceProps = ["backgroundColor", "backgroundImage", "color", "borderTopColor", "borderBottomColor",
    "borderTopWidth", "borderBottomWidth", "textDecorationLine", "boxShadow", "opacity", "transform", "filter"];
  const affordanceSignature = (el) => {
    const base = css(el);
    return affordanceProps.map((name) => base[name]);
  };
  const actionCandidates = [];
  const motionCandidates = [];
  const paintHue = (painted) => {
    const [r, g, b, alpha] = painted.map((value, i) => i === 3 ? value : value / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), diff = max - min;
    if (alpha < 0.15 || !diff || diff / (1 - Math.abs(max + min - 1)) <= rules.accent_saturation) return null;
    return (60 * (max === r ? (g - b) / diff : max === g ? 2 + (b - r) / diff : 4 + (r - g) / diff) + 360) % 360;
  };
  const hueDistance = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  const blandText = (el) => el.textContent.trim().replace(/\s+/g, " ");
  const milliseconds = (str) => str.split(",").map((val) => px(val) * (val.trim().endsWith("ms") ? 1 : 1000));
  function motionOf(el) {
    const style = css(el);
    const transition = style.transitionProperty === "none" ? 0 : Math.max(...milliseconds(style.transitionDuration));
    const animation = style.animationName === "none" ? 0 : Math.max(...milliseconds(style.animationDuration));
    const repeating = animation > 0 && (style.animationIterationCount.includes("infinite") || /bounce|pulse|wiggle/i.test(style.animationName)
      && style.animationIterationCount.split(",").some((part) => px(part) > 1));
    return { transition_ms: transition, animation_ms: animation, repeating };
  }

  function design() {
    const content = all("*").filter(onScreen);
    const scopes = new Map();
    const families = new Set();
    const hues = [];
    const semanticColors = asSemantic();
    const containers = "header,nav,main,section,article,aside,footer,div,table,td,th,fieldset,form,[role=tabpanel],[data-pane]";
    const affordance = (el, style) => {
      const fill = paint(ancestor(el), color(style.backgroundColor));
      if ((fill && ratio(...fill) >= 1.2) || style.textDecorationLine.includes("underline")) return true;
      return ["Top", "Right", "Bottom", "Left"].some((side) => {
        const shade = color(style[`border${side}Color`]);
        if (!shade[3] || !px(style[`border${side}Width`]) || /none|hidden/.test(style[`border${side}Style`])) return false;
        const pair = paint(ancestor(el), shade);
        return pair && ratio(...pair) >= rules.component_contrast_min;
      });
    };
    const stateSelectors = { hover: new Set(), active: new Set() };
    function findStates(rules) {
      for (const rule of rules) {
        for (const selector of (rule.selectorText || "").match(/(?:[^,(]+|\([^)]*\))+/g) || []) {
          for (const hit of selector.matchAll(/:(hover|active)(?![\w-])/g)) {
            let base = selector.slice(0, hit.index).trim().replace(/:(?:is|where|not|has)\([^)]*$/, "");
            if (!base) base = "*";
            try { document.querySelector(base); stateSelectors[hit[1]].add(base); } catch (error) {
              if (error.name !== "SyntaxError") throw error;
            }
          }
        }
        if (rule.cssRules) findStates(rule.cssRules);
      }
    }
    for (const sheet of document.styleSheets) {
      try { findStates(sheet.cssRules); } catch (error) { if (error.name !== "SecurityError") throw error; }
    }
    const siblingGroups = new Map();
    for (const el of content) {
      if (el instanceof SVGElement || el.closest("script,style,noscript,template,option")) continue;
      const style = css(el), parent = ancestor(el);
      if (plainText(el) || el.matches("input:not([type=hidden]),select,textarea")) families.add(px(style.fontSize));
      const isAction = el.matches(action) && interactive(el);
      const background = color(style.backgroundColor);
      const fillHue = paintHue(background);
      if (isAction && (el.matches(primary) || fillHue !== null && color(style.color)[3] > 0) && background[3] >= 0.6) {
        const surface = el.closest(surfaceSelector) || document.body;
        if (!scopes.has(surface)) scopes.set(surface, []);
        scopes.get(surface).push(el);
      }

      if (el.matches(containers)) {
        const properties = ["margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right",
          "padding-bottom", "padding-left", "row-gap", "column-gap"];
        const offGrid = {};
        for (const prop of properties) {
          const value = el.computedStyleMap().get(prop);
          if (value?.unit !== "px") continue;
          const n = Math.abs(value.value);
          if (!rules.allowed_spacing_px.includes(n) && n % rules.spacing_grid_px !== 0) offGrid[prop] = value.value;
        }
        if (Object.keys(offGrid).length) fail("grid_spacing", el, "off-grid spacing", { spacing_px: offGrid });
        const isCell = el.matches("td,th,[role=cell],[role=gridcell]");
        const isSection = el.matches("section,article,aside,fieldset,.panel,[data-section],[data-workspace-pane]") &&
          (background[3] > 0 || px(style.borderTopWidth) > 0 || el.matches(".panel,[data-section],[data-workspace-pane]"));
        if ((isCell || isSection) && blandText(el)) {
          const inner = ["Top", "Right", "Bottom", "Left"].filter((side) => px(style[`padding${side}`]) < rules.min_inner_spacing_px);
          if (inner.length) fail("breathing_room", el, "inner padding below minimum", { sides: inner, minimum_px: rules.min_inner_spacing_px });
        }
        const markedPane = el.matches("[data-pane],[data-workspace-pane]");
        const nestedPane = el.matches(".panel,.card") && parent?.closest(".panel,.card,[data-pane],[data-workspace-pane]");
        if (parent && config.workspace !== false && !config.touch && (markedPane || nestedPane && px(style.borderRadius) > 2)) {
          const outer = ["Top", "Right", "Bottom", "Left"];
          const gutter = Math.max(...outer.flatMap((side) => [px(css(parent)[`padding${side}`]), px(style[`margin${side}`])]));
          if (gutter > 0) fail("breathing_room", el, "workspace pane has an outer gutter", { gutter_px: gutter });
        }
      }
      if (parent && !/absolute|fixed|sticky/.test(style.position) && !el.matches("br,wbr,option") && !el.closest("[data-overlay]")) {
        if (!siblingGroups.has(parent)) siblingGroups.set(parent, []);
        siblingGroups.get(parent).push(el);
      }

      if (!el.closest(semantic) && !el.closest(skeletonSelector)) {
        const paints = isAction || plainText(el) ? [background, color(style.color), color(style.borderBottomColor)] : [background];
        for (const painted of paints) {
          if (semanticColors.some((value) => value.every((channel, i) => Math.abs(channel - painted[i]) < 0.02))) continue;
          const hue = paintHue(painted);
          if (hue !== null && !hues.some((other) => hueDistance(other, hue) <= rules.accent_hue_tolerance_deg)) hues.push(hue);
        }
        if (fillHue !== null && !(isAction || el.closest(controls)) && !semanticColors.some((value) =>
          value.every((channel, i) => Math.abs(channel - background[i]) < 0.02))) fail("accent_discipline", el, "decorative saturated fill");
      }

      if (interactive(el) && el.matches(controls)) {
        const inspect = Object.entries(stateSelectors).filter(([, values]) => [...values].some((selector) => el.matches(selector))).map(([state]) => state);
        const missingAffordance = isAction && !affordance(el, style);
        if (missingAffordance || inspect.length) {
          actionCandidates.push({ target: label(el), style: affordanceSignature(el), missingAffordance,
            states: missingAffordance ? ["hover", "active"] : inspect, watch_transition: motionOf(el).transition_ms > 0 });
        }
      }
      if (interactive(el) && el.matches(controls)) {
        const motion = motionOf(el);
        if (motion.transition_ms || motion.animation_ms) motionCandidates.push(el);
        if (motion.animation_ms > rules.max_animation_ms || motion.transition_ms > rules.max_transition_ms || motion.repeating)
          fail("micro_interaction", el, "slow or repeating interaction motion", motion);
        if (isAction) optical(el);
      } else if (!el.closest(skeletonSelector) && motionOf(el).repeating) {
        motionCandidates.push(el);
        fail("micro_interaction", el, "repeating decorative animation", motionOf(el));
      }
      const borderTreatments = new Set(["Top", "Right", "Bottom", "Left"]
        .filter((side) => px(style[`border${side}Width`]) > 0 && color(style[`border${side}Color`])[3])
        .map((side) => `${style[`border${side}Width`]} ${style[`border${side}Color`]}`));
      const multipleBadges = el.querySelectorAll(":scope > .badge,:scope > [data-badge]").length > 1;
      const effects = [
        style.boxShadow !== "none" && "box shadow",
        /gradient\(/.test(style.backgroundImage) && "gradient",
        style.backdropFilter !== "none" && "backdrop filter",
        borderTreatments.size > 1 && "competing borders",
        multipleBadges && "stacked badges",
      ].filter(Boolean);
      if (effects.length > rules.max_decorative_effects) fail("restraint", el, "stacked decorative effects", { effects });
    }
    function asSemantic() {
      return (config.semantic_colors || []).map(color);
    }
    for (const [parent, children] of siblingGroups) {
      if (children.length < 2) continue;
      const style = css(parent);
      if (parent.matches("[data-section],[data-pane],[data-workspace-pane],.panel")) {
        const axes = [];
        if (style.display.includes("flex")) axes.push(style.flexDirection.startsWith("column") ? "rowGap" : "columnGap");
        if (style.display.includes("grid")) {
          if (style.gridTemplateRows.includes(" ")) axes.push("rowGap");
          if (style.gridTemplateColumns.includes(" ")) axes.push("columnGap");
        }
        for (const axis of axes) if (px(style[axis]) < rules.min_inner_spacing_px)
          fail("breathing_room", parent, "inner section gap below minimum", { axis, gap_px: px(style[axis]) });
      }
      const boxes = children.map((el) => ({ el, box: rect(el) })).sort((a, b) => a.box.top - b.box.top);
      for (let i = 0; i < boxes.length; i++) {
        const a = boxes[i];
        for (let j = i + 1; j < boxes.length && boxes[j].box.top < a.box.bottom; j++) {
          const b = boxes[j];
          if (!overlaps(intersect(a.box, b.box), 0.5)) continue;
          let collision;
          for (const part of a.el.getClientRects()) {
            collision = [...b.el.getClientRects()].map((other) => intersect(part, other)).find((hit) => overlaps(hit, 0.5));
            if (collision) break;
          }
          if (collision) fail("breathing_room", a.el, "sibling content overlaps", {
            sibling: label(b.el), width_px: rounded(collision.width), height_px: rounded(collision.height),
          });
        }
      }
    }
    for (const [surface, items] of scopes) {
      if (items.length > rules.max_primary_ctas) fail("hierarchy", surface, "competing accent-filled primary actions", { controls: items.map(label) });
    }
    const headings = new Map();
    for (const heading of content.filter((el) => el.matches("h1,h2,h3,h4,h5,h6,[role=heading]") && blandText(el))) {
      const surface = heading.closest(surfaceSelector) || document.body;
      if (!headings.has(surface)) headings.set(surface, heading);
    }
    for (const [surface, heading] of headings) {
      const text = all("p,td,dd,[data-body-text]", surface).find((el) => onScreen(el) && blandText(el));
      if (!text) continue;
      const titleStyle = css(heading), bodyStyle = css(text);
      if (px(titleStyle.fontSize) < px(bodyStyle.fontSize) + 2 && Number(titleStyle.fontWeight) < Number(bodyStyle.fontWeight) + 100)
        fail("hierarchy", heading, "heading and body lack scale or weight separation", { body: label(text) });
    }
    if (families.size > rules.max_type_sizes) fail("type_scale", null, "too many computed text sizes", { sizes_px: [...families].sort((a, b) => a - b) });
    if (hues.length > rules.max_accent_hues) fail("accent_discipline", null, "multiple saturated accent hues", { hues: hues.map(rounded) });

    principles.empty_state.checked = config.kind === "empty";
    principles.loading_state.checked = config.kind === "loading";
    if (config.kind === "empty") {
      const emptySelector = selectors.empty || "[data-empty-state],.empty-state,[role=status]";
      const surface = all(emptySelector).find(onScreen) || all("[role=tabpanel],main,dialog[open]").find(onScreen) || document.body;
      const explanation = all("p,[data-empty-description],div", surface).find((el) => onScreen(el)
        && plainText(el) && blandText(el).length >= rules.empty_explanation_min_chars && /[\p{L}]+\s+[\p{L}]+/u.test(blandText(el)));
      const directCopy = [...surface.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join(" ").trim();
      if (!explanation && !(directCopy.length >= rules.empty_explanation_min_chars && /[\p{L}]+\s+[\p{L}]+/u.test(directCopy)))
        fail("empty_state", surface, "missing plain-language empty-state explanation");
      if (config.actionable !== false && !(surface.matches(action) || all(action, surface).some((el) => onScreen(el) && interactive(el))))
        fail("empty_state", surface, "missing starting or reset action");
    }
    return actionCandidates;
  }

  function optical(el) {
    const icon = all("svg,img,[data-icon]", el).find(onScreen);
    if (!icon) return;
    let painted = rect(icon);
    if (icon instanceof SVGGraphicsElement) {
      const b = icon.getBBox(), matrix = icon.getScreenCTM();
      if (matrix && b.width > 0 && b.height > 0) {
        const center = new DOMPoint(b.x + b.width / 2, b.y + b.height / 2).matrixTransform(matrix);
        painted = { left: center.x, right: center.x, top: center.y, bottom: center.y };
      }
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text;
    while (walker.nextNode()) {
      if (!walker.currentNode.nodeValue.trim() || walker.currentNode.parentElement.closest("svg,[aria-hidden=true],.sr-only,.visually-hidden")) continue;
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      const bounds = range.getBoundingClientRect();
      if (overlaps(bounds)) { text = bounds; break; }
    }
    const alignment = text || rect(el);
    const dy = Math.abs((painted.top + painted.bottom - alignment.top - alignment.bottom) / 2);
    const dx = text ? 0 : Math.abs((painted.left + painted.right - alignment.left - alignment.right) / 2);
    if (Math.max(dy, dx) > rules.max_icon_drift_px) fail("optical_alignment", el, "icon paint is off center", { x_px: rounded(dx), y_px: rounded(dy) });
  }

  function loadingStart() {
    const skeletons = all(skeletonSelector).filter(onScreen);
    const reference = selectors.hydrated || "main,[role=main],[role=tabpanel]";
    const layout = all(reference).find(onScreen) || document.body;
    const shaped = skeletons.some((el) => {
      const box = rect(el);
      return box.width >= 44 && (box.width >= 2 * box.height || box.width >= 80 && box.height >= 48);
    });
    if (!shaped) fail("loading_state", layout, "visible loading state lacks a layout-shaped skeleton");
    return { height: rect(layout).height, reference, shaped, started: performance.now() };
  }

  function loadingEnd(start, observedHydration) {
    const layout = all(start.reference).find(onScreen) || document.body;
    const jump = rounded(Math.abs(rect(layout).height - start.height));
    const shifts = (window.__probeShifts || []).filter((entry) => entry.time >= start.started);
    let cls = 0, session = 0, first = 0, last = 0;
    for (const entry of shifts) {
      if (!session || entry.time - last >= 1000 || entry.time - first >= 5000) { first = entry.time; session = 0; }
      session += entry.value;
      cls = Math.max(cls, session);
      last = entry.time;
    }
    principles.loading_state.measurements = { hydrated: observedHydration, cls: rounded(cls), height_jump_px: jump };
    if (observedHydration && (jump > rules.max_loading_height_jump_px || cls > rules.max_loading_cls))
      fail("loading_state", layout, "loading skeleton shifts when data arrives", { cls: rounded(cls), height_jump_px: jump });
    if (!observedHydration) coverage.add("Loading hydration was not observed. Configure wait_for_hydrated or delay_api.");
  }

  function reducedMotion() {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) throw Error("Browser did not emulate reduced motion");
    for (const el of motionCandidates) {
      const motion = motionOf(el);
      if (motion.animation_ms > rules.max_reduced_motion_ms || motion.transition_ms > rules.max_reduced_motion_ms || motion.repeating)
        fail("micro_interaction", el, "motion is not reduced", motion);
    }
  }

  window.__spatialProbe = {
    spatial, begin, focused, design, loadingStart, loadingEnd, reducedMotion,
    hasSkeleton: () => all(skeletonSelector).some(onScreen),
    interactionStyle(selector, state) {
      const el = document.querySelector(selector);
      if (!el) return null;
      contrastOf(el, state);
      for (const child of all("*", el)) if (auditable(child)) contrastOf(child, state);
      return affordanceSignature(el);
    },
    finishAffordance: (selector) => { const el = document.querySelector(selector); if (el) fail("affordance", el, "action lacks a visible affordance"); },
    report() {
      principles.contrast.failures = [
        ...contrast, ...[...focusFailures.values()].map((entry) => ({ ...entry, type: "focus_ring" })),
        ...[...stickyFailures.values()].map((entry) => ({ ...entry, type: "sticky_header" })),
      ];
      for (const result of Object.values(principles)) result.pass = !result.failures.length;
      return {
        contrast_failures: contrast, focus_failures: [...focusFailures.values()],
        sticky_tab_failures: [...stickyFailures.values()], probe_notes: [...coverage],
        design_principles: principles,
      };
    },
  };
}

const probeCall = (method, ...args) => window.__spatialProbe[method](...args);
const frame = () => new Promise((done) => {
  const timer = setTimeout(done, 100);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); done(); }));
});

async function keyboardWalk(page, keyboardTargets, reverse) {
  if (!keyboardTargets) return;
  const seen = new Set();
  for (let step = 0; step < keyboardTargets * 2 + 8; step++) {
    await page.tab(reverse);
    await page.evaluate(frame);
    const current = await page.evaluate(probeCall, "focused", reverse);
    if (seen.has(current)) break;
    seen.add(current);
  }
}

async function checkInteractionStates(page, candidates) {
  for (const { target, style, states, missingAffordance, watch_transition } of candidates) {
    let changed = false;
    for (const pseudo of states) {
      if (!await page.pseudo(target, [pseudo])) break;
      if (watch_transition) await page.evaluate(frame);
      const painted = await page.evaluate(probeCall, "interactionStyle", target, pseudo);
      changed ||= painted?.some((value, index) => value !== style[index]);
    }
    await page.pseudo(target, []);
    if (missingAffordance && !changed) await page.evaluate(probeCall, "finishAffordance", target);
  }
}

async function measurePage(page, options, viewport, theme, screenshots, firstTheme) {
  await page.goto(options.url);
  await applyTheme(page, theme);
  for (const selector of asList(options.click)) await page.click(selector);
  for (const selector of asList(options.wait_for)) await visibleSelector(page, selector);
  for (const step of options.state?.steps || []) {
    if (step.click) await page.click(step.click);
    if (step.wait_for) await visibleSelector(page, step.wait_for);
  }
  await page.evaluate(() => window.scrollTo({ left: 0, top: 0, behavior: "instant" }));
  await page.evaluate(frame);
  const input = await page.evaluate(() => ({
    coarse_pointer: matchMedia("(pointer: coarse)").matches, touch_points: navigator.maxTouchPoints,
    inner_width: innerWidth, inner_height: innerHeight,
    theme_attribute: document.documentElement.getAttribute("data-theme") || document.body?.getAttribute("data-theme"),
    color_scheme: getComputedStyle(document.documentElement).colorScheme,
  }));
  if (viewport.touch && (!input.coarse_pointer || !input.touch_points)) throw Error("Browser failed to emulate a native coarse pointer");
  await page.evaluate(installInspection, RULES, { ...options, touch: viewport.touch, principles: PRINCIPLES });
  const loadingStart = options.kind === "loading" ? await page.evaluate(probeCall, "loadingStart") : null;
  const spatial = await page.evaluate(probeCall, "spatial", viewport.touch);
  if (options.screenshot_dir) {
    const key = `${viewport.width}x${viewport.height}`;
    const suffix = firstTheme && key === "1440x900" ? "desktop" : firstTheme && key === "390x844" ? "phone" : `${safeName(theme.key)}-${key}`;
    const file = `${safeName(options.view_id || "view")}-${suffix}.png`;
    await page.screenshot(join(options.screenshot_dir, file));
    if (suffix === "desktop" || suffix === "phone") screenshots[suffix] = file;
    spatial.screenshot = file;
  }
  const candidates = await page.evaluate(probeCall, "design");
  if (loadingStart) {
    const ready = options.state?.wait_for_hydrated || options.wait_for_hydrated;
    let hydrated = false;
    if (ready) { await visibleSelector(page, ready); hydrated = true; }
    else if (asList(options.delay_api).length) {
      try {
        await poll(async () => {
          const { delayCount, activeDelays } = page.delayStatus();
          return delayCount > 0 && !activeDelays && !await page.evaluate(probeCall, "hasSkeleton");
        }, "loading hydration", (options.delay_ms ?? 3500) + 5000);
        hydrated = true;
      } catch (error) { if (!error.message.startsWith("Timed out waiting")) throw error; }
    }
    await page.evaluate(frame);
    await page.evaluate(probeCall, "loadingEnd", loadingStart, hydrated);
  }
  await checkInteractionStates(page, candidates);
  const { keyboardTargets } = await page.evaluate(probeCall, "begin");
  await keyboardWalk(page, keyboardTargets, false);
  await keyboardWalk(page, keyboardTargets, true);
  await page.reduced();
  await page.evaluate(probeCall, "reducedMotion");
  return { ...input, ...spatial, ...await page.evaluate(probeCall, "report"), console_errors: [...new Set(page.errors)] };
}

function safeName(value) {
  return String(value).replace(/[^a-z0-9_.-]/gi, "-").replace(/^\.+/, "") || "view";
}

function summarize(runs, desktopScrollOnly = false) {
  const results = Object.fromEntries(PRINCIPLES.map((id) => [id, { pass: true, checked: false, failures: [], measurements: [] }]));
  for (const run of runs) for (const [id, result] of Object.entries(run.design_principles)) {
    const summary = results[id];
    summary.checked ||= result.checked;
    summary.pass &&= result.pass;
    const context = { viewport: run.viewport, theme: run.theme };
    summary.failures.push(...result.failures.map((finding) => ({ ...finding, ...context })));
    if (result.measurements) summary.measurements.push({ ...result.measurements, ...context });
  }
  for (const result of Object.values(results)) if (!result.measurements.length) delete result.measurements;
  const findings = {
    overflow_px: Math.max(0, ...runs.map((r) => r.overflow_px)),
    page_scroll_px: Math.max(0, ...runs.filter((r) => !desktopScrollOnly || !r.touch).map((r) => r.page_scroll_px)),
    above_fold_density_pct: runs.length ? Math.min(...runs.map((r) => r.above_fold_density_pct)) : 0,
    design_principles: results,
    design_summary: {
      checked: Object.values(results).filter((r) => r.checked).length,
      failed: Object.values(results).filter((r) => !r.pass).length,
      findings: Object.values(results).reduce((count, r) => count + r.failures.length, 0),
    },
    console_errors: [...new Set(runs.flatMap((r) => r.console_errors))],
    probe_notes: [...new Set(runs.flatMap((r) => r.probe_notes))],
  };
  for (const field of FAILURE_FIELDS) findings[field] = runs.flatMap((r) => r[field].map((failure) => ({
    ...failure, viewport: r.viewport, theme: r.theme,
  })));
  return findings;
}

async function probe(browser, options, viewports = RULES.viewports) {
  if (!options.url) throw Error("Usage: spatial-probe.mjs --url <url> [--out <file>] [--config <file>]");
  const url = new URL(options.url);
  if (!["http:", "https:"].includes(url.protocol)) throw Error("Probe URLs must use HTTP or HTTPS");
  if (options.screenshot_dir) mkdirSync(options.screenshot_dir, { recursive: true });
  const screenshots = {};
  let configured = typeof options.themes === "string" ? options.themes.split(",").map((name) => name.trim()).filter(Boolean) : options.themes;
  if (!configured?.length || configured === "auto" || configured.length === 1 && configured[0] === "auto") {
    const page = await browser.page(viewports[0], { scheme: "light" });
    try { await page.goto(options.url); configured = await page.evaluate(discoverThemes); }
    finally { await page.close(); }
  }
  const descriptors = configured.map(themeDescriptor);
  if (new Set(descriptors.map((theme) => theme.key)).size !== descriptors.length) throw Error("Theme names must be unique");
  const matrices = [];
  for (const viewport of viewports) {
    const viewportId = `${viewport.width}x${viewport.height}`;
    for (const [index, theme] of descriptors.entries()) {
      const page = await browser.page(viewport, theme, options);
      try {
        matrices.push({ viewport: viewportId, theme: theme.name, touch: viewport.touch,
          ...await measurePage(page, options, viewport, theme, screenshots, index === 0) });
      } catch (error) {
        throw Error(`${viewportId}, ${theme.name}: ${error.message}`, { cause: error });
      } finally { await page.close(); }
    }
  }
  return {
    view_id: options.view_id ?? null, workspace: options.workspace, driver: browser.driver, screenshots,
    ...summarize(matrices, true),
    viewports: viewports.map(({ width, height, touch }) => {
      const id = `${width}x${height}`;
      const results = matrices.filter((run) => run.viewport === id);
      return { id, width, height, touch, ...summarize(results), themes: Object.fromEntries(results.map((run) => [run.theme, run])) };
    }),
    themes: descriptors.map(({ name, scheme }) => ({ name, scheme, ...summarize(matrices.filter((run) => run.theme === name)) })),
  };
}

function fixture(broken, state) {
  const empty = state === "empty";
  const loading = state === "loading";
  const content = empty ? broken ? "<section data-empty-state></section>"
    : "<section data-empty-state><p>No projects match these filters.</p><button>Reset filters</button></section>"
    : loading ? broken ? '<div id="load"><span role="progressbar">Loading</span></div>'
      : '<div id="load"><div data-skeleton></div></div>'
    : `<section id="actions" ${broken ? 'class="panel"' : ""}><h2>Projects</h2><p>Project records appear here.</p>
      <button class="primary" id="first">Open</button>${broken ? '<button class="primary">Edit</button><button class="primary">Remove</button>' : ""}
      <input id="hint" placeholder="Find a project">
      ${broken ? '<button id="flat">Hidden affordance</button><button id="icon"><svg width="24" height="24"><rect x="14" y="0" width="5" height="5"/></svg>Archive</button><div id="stacked">Decoration</div><div id="sizes"><span>One</span> <span>Two</span> <span>Three</span> <span>Four</span> <span>Five</span> <span>Six</span></div><section id="nested" class="panel"><p>Nested pane</p></section>' : ""}
      </section>
      <section id="scroller"><header id="header">Projects</header><div class="clip"><button id="clipped">First project</button></div>
      <div class="spacer"></div><button id="later">Another project</button><div class="spacer"></div></section>
      <table><tbody><tr id="last"><td>Record A</td><td id="right-cell">Record B</td></tr></tbody></table>
      ${broken ? '<aside data-drawer id="drawer">Details</aside><nav id="side">Tools</nav><nav id="bottom">Navigation</nav><div id="bleed"></div>' : ""}`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><title>Spatial fixtures</title><style>
    :root { color-scheme: light; --bg:white; --fg:#191919; --line:#626262; --accent:#164eac }
    :root[data-theme=dark] { color-scheme:dark; --bg:#141414; --fg:#f5f5f5; --line:#aaa; --accent:#789df7 }
    :root[data-theme=color-assist-light] { --accent:#174895 }
    * { box-sizing:border-box }
    body { margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 Arial,sans-serif }
    main { padding:16px }
    h2 { margin:0 0 8px;font-size:24px }
    p { margin:8px 0 }
    button,input { color:var(--fg);background:var(--bg);border:1px solid var(--line);padding:8px;min-height:44px;min-width:44px;font:inherit;margin:0 8px 8px 0 }
    input::placeholder { color:var(--fg); opacity:1 }
    button:focus-visible,input:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
    button.primary { background:var(--accent); color:var(--bg);border-color:var(--accent) }
    #scroller { height:176px;overflow:auto;scroll-padding-block-start:48px;padding:0 8px 8px }
    #header { position:sticky;top:0;z-index:1;background:var(--bg);height:40px;padding:8px 0 }
    .clip { padding:8px }
    .spacer { height:176px }
    td { padding:8px }
    [data-skeleton] { height:96px; width:min(100%,240px); background:#8885 }
    #load:not(:has([data-skeleton])) { min-height:96px }
    ${broken ? `
      #actions { padding:13px }
      h2 { font:inherit }
      #hint::placeholder { color:#8885 }
      #hint { border-color: #8884 }
      #first:active { color:var(--accent); transition:none }
      #first { animation:pulse .6s infinite;transition: color .3s }
      @keyframes pulse { from { opacity:.8 } to { opacity:1 } }
      #header { height:72px; padding-inline:0 }
      #scroller { scroll-padding-block-start:0 }
      .clip { overflow:hidden;padding:0 }
      #clipped { margin-left:0 }
      #later { margin-top:-8px }
      #flat { background:transparent;border:0 }
      #icon svg { vertical-align:top }
      #stacked { background:linear-gradient(#a22470,#a44b27);box-shadow:0 2px 4px #555; color:white }
      #sizes span:nth-child(1){font-size:9px} #sizes span:nth-child(2){font-size:10px}
      #sizes span:nth-child(3){font-size:11px} #sizes span:nth-child(4){font-size:12px}
      #sizes span:nth-child(5){font-size:13px} #sizes span:nth-child(6){font-size:14px}
      #nested { border-radius:8px;background:lime }
      #bleed { width:calc(100vw + 32px); height:1px }
      @media (pointer:fine) { #bleed { height:100vh } }
      #drawer,#side,#bottom { display:none }
      @media (pointer:coarse) {
        #first { min-width:0;min-height:0; width:32px; height:28px; padding:0; margin-right:-6px }
        #bottom, #side { display:block; position:fixed; background:var(--bg); z-index:4 }
        #bottom { height:64px; bottom:0; left:0; right:0 }
        #side { width:56px; top:0; right:0; height:75vh }
        #drawer { display:block; position:fixed; right:0; bottom:0; height:96px; width:96px; background:var(--bg); z-index:3 }
        main { padding-bottom:0 } table { width:100%; }
      }` : ""}
  </style><main>${content}</main>
  ${loading ? `<script>fetch("/fixture-api").then(r=>r.text()).then(()=>{document.querySelector("#load").innerHTML='<p id="hydrated" style="height:${broken ? 224 : 80}px">Project records are ready.</p>'});</script>` : ""}`;
}

function boardRoutes() {
  const views = [{
    view_id: "orders", name: "Orders", route: "/orders", domain: "orders", grade: "A", pct: 100,
    disposition: "keep", disposition_votes: { a: "keep", b: "keep", c: "keep" }, priority: "P2",
    scores: Object.fromEntries(Object.keys(RUBRIC.dimensions).map((dim) => [dim, 5])),
    findings: [], data: { sources: [{ field: "Status", store: "orders", column: "status" }] },
    visual: { screenshots: {}, slop: [], overflow_px: 0, above_fold_density_pct: 50 },
    actions: { controls: { total: 2, working: 2 }, state_survival: {} },
  }];
  const layers = [{ id: "orders", title: "Orders", file: "orders.svg" }];
  const audit = {
    generated_at: "2026-01-01T00:00:00Z", app: { name: "Fixture" }, views,
    rubric: RUBRIC, slop_checklist: RUBRIC.slop_checklist, map: { nodes: 1 },
    summary: { views: 1, avg_pct: 100, distribution: { A: 1, B: 0, C: 0, D: 0, F: 0 }, slop_counts: {} },
    plan: {}, journeys: [{ name: "Find an order", status: "pass", views: ["orders"], steps: ["Open Orders"] }],
    consistency: [],
    data: { stores: [{ name: "orders", kind: "table", rows: 1, fill_pct: 100, status: "used" }], constraints: [] },
  };
  const map = { layers, map: { nodes: [{ id: "orders", label: "Orders", kind: "view" }], edges: [] } };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 44"><g class="node" id="flowchart-orders-0"><rect width="120" height="44" fill="white"/><text x="8" y="27">Orders</text></g></svg>';
  return new Map([
    ["/index.html", ["text/html", readFileSync(join(HERE, "index.html"), "utf8")]],
    ["/api/audit", ["application/json", JSON.stringify(audit)]],
    ["/api/map", ["application/json", JSON.stringify(map)]],
    ["/api/decisions", ["application/json", '{"decisions":[]}']],
    ["/map/orders.svg", ["image/svg+xml", svg]],
  ]);
}

async function selfTest(browser) {
  const routes = new Map();
  for (const state of ["workspace", "empty", "loading"]) {
    routes.set(`/broken-${state}`, fixture(true, state));
    routes.set(`/clean-${state}`, fixture(false, state));
  }
  const board = boardRoutes();
  const server = createServer((req, res) => {
    if (board.has(req.url)) {
      const [type, content] = board.get(req.url);
      res.writeHead(200, { "content-type": type + "; charset=utf-8" });
      return res.end(content);
    }
    if (req.url === "/fixture-api") return res.end("hydrated");
    if (!routes.has(req.url)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(routes.get(req.url));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  const check = (ok, label) => { if (!ok) failed++; console.log(`${ok ? "ok" : "FAIL"} ${label}`); };
  try {
    const desktop = RULES.viewports.find((v) => v.width === 1440);
    const phones = RULES.viewports.filter((v) => [390, 844].includes(v.width));
    const broken = await probe(browser, { workspace: true, url: base + "/broken-workspace" }, [desktop, ...phones]);
    const clean = await probe(browser, { workspace: true, url: base + "/clean-workspace" });
    check(broken.overflow_px > 0, "horizontal overflow");
    check(broken.page_scroll_px > 0, "workspace desktop page scroll");
    check(broken.occluded.some((r) => r.kind === "last_item" && r.side === "bottom"), "mobile bottom navigation obscures last row");
    check(broken.occluded.some((r) => r.kind === "drawer"), "mobile drawer occlusion");
    check(broken.occluded.some((r) => r.kind === "edge_cell" && r.side === "right"), "mobile side bar obscures right-hand cells");
    check(broken.small_targets.some((r) => r.target === "#first" && r.width_px < 44 && r.height_px < 44), "native coarse pointer target below 44x44");
    check(broken.small_targets.some((r) => r.overlaps.length), "overlapping touch targets");
    check(broken.contrast_failures.some((r) => r.type === "::placeholder"), "low-contrast placeholder");
    check(broken.contrast_failures.some((r) => r.type === "text"), "low-contrast text");
    check(broken.contrast_failures.some((r) => r.target === "#hint" && r.type === "border"), "low-contrast painted input border");
    check(broken.contrast_failures.some((r) => r.target === "#first" && r.state === "active"), "low-contrast active control");
    check(broken.focus_failures.some((r) => r.target === "#clipped" && /clipped/.test(r.reason)), "clipped focus ring");
    check(broken.sticky_tab_failures.some((r) => r.header === "#header"), "Shift+Tab sticky-header trap");
    check(broken.themes.some((r) => r.name === "color-assist-light"), "custom theme auto-detection");
    for (const key of PRINCIPLES.filter((id) => !["empty_state", "loading_state"].includes(id))) {
      const evidence = broken.design_principles[key].failures;
      check(evidence.length > 0, `design ${key} (${evidence.length} findings)`);
    }
    for (const key of FAILURE_FIELDS) {
      check(!clean[key].length, `clean matrix ${key} = ${clean[key].length}`);
      if (clean[key].length) console.error(JSON.stringify(clean[key].slice(0, 2)));
    }
    check(clean.overflow_px === 0 && clean.page_scroll_px === 0 && clean.console_errors.length === 0, "clean matrix: 0px overflow, 0px desktop scroll, 0 console errors");
    check(clean.design_summary.failed === 0, `clean matrix: ${clean.design_summary.checked} design checks, ${clean.design_summary.failed} failed`);
    if (clean.design_summary.failed) console.error(JSON.stringify(Object.fromEntries(Object.entries(clean.design_principles).filter(([, r]) => !r.pass).map(([id, r]) => [id, r.failures.slice(0, 4)]))));
    for (const state of ["empty", "loading"]) for (const bad of [true, false]) {
      const tested = await probe(browser, {
        url: base + `/${bad ? "broken" : "clean"}-${state}`, workspace: true, kind: state, themes: ["light"],
        ...(state === "loading" ? { delay_api: ["/fixture-api"], delay_ms: 650, wait_for_hydrated: "#hydrated" } : {}),
      }, [desktop]);
      const evidence = tested.design_principles[`${state}_state`];
      check(evidence.checked && evidence.pass !== bad && (bad || tested.design_summary.failed === 0),
        `${bad ? "broken" : "clean"} ${state} state (${evidence.failures.length} findings)`);
      if (state === "loading") check(evidence.measurements.every((m) => m.hydrated) &&
        (bad ? evidence.failures.some((f) => f.height_jump_px > RULES.max_loading_height_jump_px) : tested.design_summary.failed === 0),
      `${bad ? "broken" : "clean"} hydration measured`);
    }
    for (const tab of ["overview", "map", "views", "journeys", "slop", "data"]) {
      const content = tab === "map" ? "#stage svg" : tab === "overview" ? "#tab-overview .decision" : `#tab-${tab} table`;
      const tested = await probe(browser, {
        url: base + "/index.html", workspace: false, themes: ["light", "dark"], state: { steps: [
          { wait_for: "#tab-overview .decision" }, { click: `[data-tab="${tab}"]` }, { wait_for: content },
        ] },
      }, [desktop, phones[0]]);
      const total = FAILURE_FIELDS.reduce((sum, field) => sum + tested[field].length, 0);
      check(!tested.overflow_px && !tested.console_errors.length && !tested.design_summary.failed && !total,
        `Audit Board ${tab}: ${tested.overflow_px}px overflow, ${tested.console_errors.length} console errors, ${total} probe failures, ${tested.design_summary.failed} design principles failed`);
      if (tested.design_summary.failed) console.error(JSON.stringify(Object.fromEntries(
        Object.entries(tested.design_principles).filter(([, result]) => !result.pass).map(([id, result]) => [id, result.failures.slice(0, 2)]),
      )));
    }
  } finally {
    await new Promise((done) => server.close(done));
  }
  if (failed) throw Error(`${failed} spatial probe self-test checks failed`);
  console.log(`spatial probe self-test passed (${browser.driver})`);
}

async function main() {
  const opts = options(process.argv.slice(2));
  const browser = await openBrowser(opts.playwright);
  try {
    if (opts.self_test) return await selfTest(browser);
    const result = await probe(browser, opts);
    const json = JSON.stringify(result, null, 2) + "\n";
    if (opts.out) {
      writeFileSync(opts.out, json);
      console.log(`wrote ${opts.out}: ${result.viewports.length} viewports, ${result.themes.length} themes, ${result.overflow_px}px overflow, ${result.console_errors.length} console errors, ${result.design_summary.failed} design principles failed`);
    } else process.stdout.write(json);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
