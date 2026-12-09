#!/usr/bin/env node
// Approve a PR at its exact current commit and record who built it and who reviewed it.
// Usage: approve.ts <pr> --builder <model> --reviewer <model> [--repo OWNER/NAME]
//                   [--reason <why same family>] [--head <expected-sha>] [--note <line>]... [--dry-run]
// Runs gh with GH_TOKEN/GITHUB_TOKEN removed, so the approval comes from the stored gh login (Joe's account),
// never from a bot installation token a builder holds.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type ModelFamily = "claude" | "codex" | "gemini" | "grok" | "unknown";

export interface ParsedArgs {
  pr: number;
  repo?: string;
  builder: string;
  reviewer: string;
  reason?: string;
  head?: string;
  notes: string[];
  dryRun: boolean;
}

export interface FamilyPairing {
  builder: ModelFamily;
  reviewer: ModelFamily;
  cross: boolean;
  reason: string;
}

export type GhRunner = (args: string[]) => string;

export interface ApproveDeps {
  gh?: GhRunner;
  log?: (msg: string) => void;
}

const FAMILIES: readonly [ModelFamily, RegExp][] = [
  ["claude", /^(claude|opus|sonnet|fable|haiku)$/],
  ["codex", /^(gpt|codex|sol|astra|terra|o1|o3|o4)$/],
  ["gemini", /^(gemini|neon|carbon|hydrogen)$/],
  ["grok", /^grok$/],
];

const MODEL_ID = /^[^\s()]+$/;

export function family(model: unknown): ModelFamily {
  const name = String(model ?? "").toLowerCase().trim().split("/").pop() ?? "";
  let token = name.split(/[^a-z0-9]+/).find(Boolean) ?? "";
  if (!/^o\d$/.test(token)) token = token.replace(/\d+$/, "");
  return FAMILIES.find(([, re]) => re.test(token))?.[0] ?? "unknown";
}

export class Refusal extends Error {}

function isValidRepo(repo: string): boolean {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return false;
  const [owner, name] = repo.split("/");
  return owner !== "." && owner !== ".." && name !== "." && name !== "..";
}

export function parseArgs(argv: string[]): ParsedArgs {
  const opts: {
    pr?: number;
    repo?: string;
    builder?: string;
    reviewer?: string;
    reason?: string;
    head?: string;
    notes: string[];
    dryRun: boolean;
  } = { notes: [], dryRun: false };
  const valued: Record<string, "repo" | "builder" | "reviewer" | "reason" | "head"> = {
    "--repo": "repo",
    "--builder": "builder",
    "--reviewer": "reviewer",
    "--reason": "reason",
    "--head": "head",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--note" || arg in valued) {
      const value = argv[++i];
      if (value === undefined) throw new Refusal(`${arg} needs a value`);
      if (arg === "--note") opts.notes.push(value);
      else opts[valued[arg]] = value;
    } else if (/^\d+$/.test(arg) && opts.pr === undefined) opts.pr = Number(arg);
    else throw new Refusal(`unexpected argument: ${arg}`);
  }
  if (!opts.pr) throw new Refusal("give the PR number");
  if (!opts.builder || !opts.reviewer) throw new Refusal("--builder and --reviewer are required");
  if (!MODEL_ID.test(opts.builder)) {
    throw new Refusal(`--builder must be a single model token without spaces or parens, got: ${opts.builder}`);
  }
  if (!MODEL_ID.test(opts.reviewer)) {
    throw new Refusal(`--reviewer must be a single model token without spaces or parens, got: ${opts.reviewer}`);
  }
  if (opts.repo !== undefined && !isValidRepo(opts.repo)) {
    throw new Refusal(`--repo must be OWNER/NAME, got: ${opts.repo}`);
  }
  if (opts.head !== undefined && !/^[0-9a-f]{7,40}$/i.test(opts.head)) {
    throw new Refusal(`--head must be 7-40 hex characters, got: ${opts.head}`);
  }
  return opts as ParsedArgs;
}

export function pairing(builder: string, reviewer: string, reason?: string): FamilyPairing {
  const b = family(builder);
  const r = family(reviewer);
  const cross = b !== "unknown" && r !== "unknown" && b !== r;
  const why = reason?.trim() ?? "";
  if (!cross && !why) {
    const detail = b === "unknown" || r === "unknown" ? "an unknown model family" : `the same family (${b})`;
    throw new Refusal(`builder ${builder} and reviewer ${reviewer} are ${detail}; pass --reason <why> to approve anyway`);
  }
  return { builder: b, reviewer: r, cross, reason: why };
}

export function receipt({
  head,
  builder,
  reviewer,
  families,
}: {
  head: string;
  builder: string;
  reviewer: string;
  families: FamilyPairing;
}): string {
  const reason = families.reason ? JSON.stringify(families.reason) : "none";
  return `Review-Receipt: head=${head} builder=${builder}(${families.builder}) reviewer=${reviewer}(${families.reviewer}) cross_family=${families.cross ? "yes" : "no"} reason=${reason}`;
}

export function reviewBody({
  head,
  builder,
  reviewer,
  families,
  notes,
}: {
  head: string;
  builder: string;
  reviewer: string;
  families: FamilyPairing;
  notes: string[];
}): string {
  const lines = [`Approved at ${head}.`, ...notes.map((n) => n.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean)];
  return `${lines.join("\n")}\n\n${receipt({ head, builder, reviewer, families })}\n`;
}

export function defaultGh(args: string[]): string {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return execFileSync("gh", args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
}

export function approve(argv: string[], { gh = defaultGh, log = console.log }: ApproveDeps = {}) {
  const opts = parseArgs(argv);
  const families = pairing(opts.builder, opts.reviewer, opts.reason);
  const repo = opts.repo ?? gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
  const pr = JSON.parse(gh(["pr", "view", String(opts.pr), "--repo", repo, "--json", "headRefOid,state"])) as {
    headRefOid?: string;
    state?: string;
  };
  const head = String(pr.headRefOid ?? "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Refusal(`could not read the head commit of ${repo}#${opts.pr}`);
  if (pr.state !== "OPEN") throw new Refusal(`${repo}#${opts.pr} is ${pr.state}, not OPEN`);
  if (opts.head && !head.startsWith(opts.head.toLowerCase())) {
    throw new Refusal(`${repo}#${opts.pr} head is ${head}, not the reviewed ${opts.head}; review the new commit first`);
  }
  const body = reviewBody({ head, builder: opts.builder, reviewer: opts.reviewer, families, notes: opts.notes });
  const args = [
    "api",
    "-X",
    "POST",
    `repos/${repo}/pulls/${opts.pr}/reviews`,
    "-f",
    `commit_id=${head}`,
    "-f",
    "event=APPROVE",
    "-f",
    `body=${body}`,
  ];
  if (opts.dryRun) {
    log(`dry run: would approve ${repo}#${opts.pr} at ${head}\n\n${body}`);
    return { repo, head, body, submitted: false };
  }
  const review = JSON.parse(gh(args)) as { state?: string; commit_id?: string; html_url?: string };
  if (review.state !== "APPROVED" || review.commit_id !== head) {
    throw new Refusal(`GitHub recorded ${review.state} at ${review.commit_id}, expected APPROVED at ${head}`);
  }
  log(`approved ${repo}#${opts.pr} at ${head}: ${review.html_url ?? ""}`.trim());
  return { repo, head, body, submitted: true, review };
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    approve(process.argv.slice(2));
  } catch (error) {
    const err = error as { stderr?: Buffer | string; message: string };
    const message = error instanceof Refusal ? error.message : err.stderr?.toString().trim() || err.message;
    console.error(`approve: ${message}`);
    process.exit(error instanceof Refusal ? 2 : 1);
  }
}
