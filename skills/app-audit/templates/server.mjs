#!/usr/bin/env node
// App Audit Board server. Zero dependencies. Binds 127.0.0.1 only.
//   node server.mjs --dir <audit-dir>          (or AUDIT_DIR=<audit-dir>)
// Port: AUDIT_PORT when set and free; otherwise the first free port from AUDIT_PORT_START (default 4750).
import { createServer } from "node:http";
import { constants } from "node:fs";
import { access, readFile, writeFile, rename, realpath, readdir, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve, sep, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const argDir = process.argv.indexOf("--dir");
const ROOT = resolve(argDir > -1 ? process.argv[argDir + 1] : process.env.AUDIT_DIR || process.cwd());
const INDEX = [join(ROOT, "board", "index.html"), join(HERE, "index.html")];
const DECISIONS = join(ROOT, "decisions.json");
const RECEIPTS = join(ROOT, "receipts");
const MAX_BODY = 64 * 1024;
const OPTIONS = new Set(["approve_plan", "wave0_first", "time_warp_first", "comment"]);
const TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};
const ALLOWED = { screenshots: [".png", ".jpg", ".jpeg", ".webp"], map: [".svg", ".json", ".md", ".png"] };
const HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-frame-options": "SAMEORIGIN",
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  const extra = type.startsWith("image/svg") ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:" } : {};
  res.writeHead(status, { "content-type": type, ...HEADERS, ...extra });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

// Serves one file from <ROOT>/<area>/ only. realpath on both sides defeats symlink escapes.
async function contained(res, area, rawName) {
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return send(res, 400, { error: "bad path" });
  }
  if (!name || /[\\/\0]/.test(name) || name.includes("..")) return send(res, 400, { error: "bad path" });
  const ext = extname(name).toLowerCase();
  if (!ALLOWED[area].includes(ext)) return send(res, 403, { error: "forbidden type" });
  let base, file;
  try {
    base = await realpath(join(ROOT, area));
    file = await realpath(join(base, name));
  } catch {
    return send(res, 404, { error: "not found" });
  }
  if (!file.startsWith(base + sep)) return send(res, 403, { error: "forbidden" });
  send(res, 200, await readFile(file), TYPES[ext]);
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function mapPayload() {
  const map = await readJsonFile(join(ROOT, "app-map.json"), null);
  let files = [];
  try {
    files = (await readdir(join(ROOT, "map"))).filter((f) => f.endsWith(".svg")).sort();
  } catch {}
  const layers = map?.layers?.length
    ? map.layers
    : files.map((f) => ({ id: f.replace(/\.svg$/, ""), title: f.replace(/\.svg$/, ""), file: f }));
  return { map, layers, files };
}

function readBody(req) {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}

async function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
  await rename(tmp, file);
}

function which(cmd) {
  return new Promise((ok) => execFile("/usr/bin/env", ["which", cmd], (err, out) => ok(err ? null : out.trim() || null)));
}

async function coordinatorThread() {
  const marker = process.env.AUDIT_COORDINATOR_THREAD_FILE;
  if (marker) {
    const content = await readFile(resolve(ROOT, marker), "utf8").catch(() => "");
    const thread = content.split(/\r?\n/, 1)[0].trim().split(/\s+/, 1)[0];
    if (thread) return thread;
  }
  return process.env.AUDIT_T3_THREAD?.trim();
}

async function defaultT3Cli() {
  const pathCli = await which("t3");
  if (pathCli) return pathCli;
  const localCli = join(homedir(), ".local", "bin", "t3");
  return access(localCli, constants.X_OK).then(() => localCli, () => null);
}

async function relay(message) {
  const thread = await coordinatorThread();
  if (!thread) return { status: "skipped", reason: "Coordinator thread not configured; decision saved locally" };
  const cli = process.env.AUDIT_T3_CLI || (await defaultT3Cli());
  if (!cli) return { status: "skipped", reason: "t3 CLI not found; decision saved locally" };
  return new Promise((ok) =>
    execFile(cli, ["thread", "send", "--json", thread, message], { timeout: 15000 }, (err, stdout) =>
      ok(err ? { status: "failed", reason: String(err.message).slice(0, 300) } : { status: "sent", thread, output: String(stdout).slice(0, 500) }),
    ),
  );
}

async function decision(req, res) {
  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { error: "invalid JSON" });
  }
  const option = String(input?.option || "");
  const comment = String(input?.comment || "").slice(0, 4000).trim();
  const viewId = input?.view_id ? String(input.view_id).slice(0, 200) : null;
  if (!OPTIONS.has(option)) return send(res, 400, { error: "unknown option" });
  if (option === "comment" && !comment) return send(res, 400, { error: "comment is empty" });

  const record = { id: randomUUID(), at: new Date().toISOString(), option, label: String(input.label || option).slice(0, 200), view_id: viewId, comment };
  const store = await readJsonFile(DECISIONS, { decisions: [] });
  store.decisions.push(record);
  await atomicWrite(DECISIONS, store);

  const message = `App Audit decision: ${record.label}${viewId ? ` (view ${viewId})` : ""}${comment ? `\nComment: ${comment}` : ""}\n(saved ${record.at}, id ${record.id})`;
  const relayed = await relay(message);
  await mkdir(RECEIPTS, { recursive: true, mode: 0o700 });
  await atomicWrite(join(RECEIPTS, `decision-${record.at.replace(/[:.]/g, "-")}-${record.id.slice(0, 8)}.json`), { record, message, relay: relayed });
  send(res, 200, { saved: true, record, relay: relayed });
}

async function handle(req, res) {
  // Refuse traversal before URL parsing normalizes it away.
  if (/\.\.|%2e%2e|%2f|%5c|%00/i.test(req.url)) return send(res, 400, { error: "bad path" });
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;
  if (req.method === "GET" && path === "/api/health") return send(res, 200, { ok: true, dir: ROOT });
  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    for (const file of INDEX) {
      try {
        return send(res, 200, await readFile(file), "text/html; charset=utf-8");
      } catch {}
    }
    return send(res, 404, { error: "index.html not found" });
  }
  if (req.method === "GET" && path === "/api/audit") {
    const audit = await readJsonFile(join(ROOT, "audit-unified.json"), null);
    return audit ? send(res, 200, audit) : send(res, 404, { error: "audit-unified.json not found; run build-unified.mjs" });
  }
  if (req.method === "GET" && path === "/api/map") return send(res, 200, await mapPayload());
  if (req.method === "GET" && path === "/api/decisions") return send(res, 200, await readJsonFile(DECISIONS, { decisions: [] }));
  if (req.method === "POST" && path === "/api/decision") return decision(req, res);
  for (const area of Object.keys(ALLOWED))
    if (req.method === "GET" && path.startsWith(`/${area}/`)) return contained(res, area, req.url.split("?")[0].slice(area.length + 2));
  send(res, 404, { error: "not found" });
}

const server = createServer((req, res) =>
  handle(req, res).catch((err) => {
    if (!res.headersSent) send(res, 500, { error: String(err.message || err) });
  }),
);

const start = Number(process.env.AUDIT_PORT_START || 4750);

function listen(port, last, explicit) {
  const retry = (err) => {
    if (err.code !== "EADDRINUSE" && err.code !== "EACCES") throw err;
    if (explicit) {
      console.warn(`port ${port} is busy; scanning from ${start}`);
      return listen(start, start + 200, false);
    }
    if (port >= last) throw new Error(`no free port between ${start} and ${last}`);
    listen(port + 1, last, false);
  };
  server.once("error", retry);
  server.listen(port, "127.0.0.1");
  server.once("listening", () => server.off("error", retry));
}

server.on("listening", () => console.log(`App Audit Board: http://127.0.0.1:${server.address().port}/  (audit dir ${ROOT})`));
if (process.env.AUDIT_PORT) listen(Number(process.env.AUDIT_PORT), Number(process.env.AUDIT_PORT), true);
else listen(start, start + 200, false);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
