#!/usr/bin/env node
// Weigh review findings with Foreman's fixed table (src/foreman/finding.py) and evidence rule
// (src/foreman/stage_output.py Finding.blocking, ReviewFinding.validate_location). Dispatch only what prints under "Fix".
//
// Usage: weigh.ts [--input <file>] [--repo <dir> [--commit <ref>]] [--json] [--fail-on-fix]
// Input: weigh-schema.json findings array (or {"findings": [...]}) on stdin or --input.
// Exit: 0 weighed, 1 invalid input or arguments, 2 with --fail-on-fix when any finding is a fix.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type FindingKind = "scope" | "breakage" | "patch";
export type Likelihood = "every run" | "some runs" | "only after a named unusual event";
export type Cost = "wrong merge" | "lost work" | "halted run" | "wasted spend" | "misleading text";
export type Disposition = "fix" | "note";
export type DemotionReason = "no_concrete_path" | "invalid_citation" | "unverified_evidence";

export interface ReviewFinding {
  kind: FindingKind;
  title: string;
  path: string | null;
  likelihood: Likelihood;
  cost: Cost;
  location: string | null;
  cites?: string | null;
  command?: string | null;
  evidence: string;
}

export interface WeighedFinding extends ReviewFinding {
  table: Disposition;
  disposition: Disposition;
  demoted: boolean;
  reason: DemotionReason | null;
}

export interface WeighResult {
  fixes: WeighedFinding[];
  notes: WeighedFinding[];
  summary: {
    total: number;
    fixes: number;
    notes: number;
    demoted: number;
    commit: string | null;
  };
}

export interface GitTree {
  sha: string;
  lines(file: string): number | null;
}

interface Citation {
  file: string;
  line: number;
}

interface CliOptions {
  input: string | null;
  repo: string | null;
  commit: string | null;
  json: boolean;
  failOnFix: boolean;
}

const SCHEMA = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "weigh-schema.json"), "utf8"),
);
const FIELDS = SCHEMA.$defs.finding.properties;
export const KINDS: readonly FindingKind[] = FIELDS.kind.enum;
export const LIKELIHOODS: readonly Likelihood[] = FIELDS.likelihood.enum;
export const COSTS: readonly Cost[] = FIELDS.cost.enum;
const CITATION = new RegExp(SCHEMA.$defs.citation.pattern);

// Copied cell for cell from TABLE in src/foreman/finding.py; "blocking" is "fix" here.
export const TABLE: Record<Likelihood, Record<Cost, Disposition>> = {
  "every run": {
    "wrong merge": "fix",
    "lost work": "fix",
    "halted run": "fix",
    "wasted spend": "fix",
    "misleading text": "note",
  },
  "some runs": {
    "wrong merge": "fix",
    "lost work": "fix",
    "halted run": "fix",
    "wasted spend": "note",
    "misleading text": "note",
  },
  "only after a named unusual event": {
    "wrong merge": "fix",
    "lost work": "fix",
    "halted run": "note",
    "wasted spend": "note",
    "misleading text": "note",
  },
};

export class InvalidInput extends Error {}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

function validate(finding: unknown, index: number): asserts finding is ReviewFinding {
  const at = `finding ${index}`;
  if (finding === null || typeof finding !== "object" || Array.isArray(finding)) {
    throw new InvalidInput(`${at}: not an object`);
  }
  const record = finding as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(key in FIELDS));
  if (extra.length) throw new InvalidInput(`${at}: unknown field ${extra[0]}`);
  for (const key of SCHEMA.$defs.finding.required as string[]) {
    if (!(key in record)) throw new InvalidInput(`${at}: missing ${key}`);
  }
  if (!KINDS.includes(record.kind as FindingKind)) {
    throw new InvalidInput(`${at}: kind must be one of ${KINDS.join(", ")}`);
  }
  if (!LIKELIHOODS.includes(record.likelihood as Likelihood)) {
    throw new InvalidInput(`${at}: likelihood must be one of ${LIKELIHOODS.join(", ")}`);
  }
  if (!COSTS.includes(record.cost as Cost)) {
    throw new InvalidInput(`${at}: cost must be one of ${COSTS.join(", ")}`);
  }
  if (!text(record.title)) throw new InvalidInput(`${at}: title must be a non-empty string`);
  for (const key of ["path", "location", "cites", "command"]) {
    const value = record[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new InvalidInput(`${at}: ${key} must be a string or null`);
    }
  }
  if (!text(record.evidence)) throw new InvalidInput(`${at}: evidence must be a non-empty string`);
}

// file:line -> {file, line}, or null when the text is not a citation.
function parseCitation(value: unknown): Citation | null {
  const cited = text(value);
  if (!cited || !CITATION.test(cited)) return null;
  const split = cited.lastIndexOf(":");
  const file = cited.slice(0, split).replace(/^\.\//, "");
  if (!file) return null;
  return { file, line: Number(cited.slice(split + 1)) };
}

// Line counts of blob files at one commit, read with git; directories/submodules/missing files count as null.
export function gitTree(repo: string, commit = "HEAD"): GitTree {
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 28,
    });
  let sha: string;
  try {
    sha = git("rev-parse", "--verify", "--quiet", `${commit}^{commit}`).trim();
  } catch {
    throw new InvalidInput(`--commit ${commit} is not a commit in ${repo}`);
  }
  const counts = new Map<string, number | null>();
  return {
    sha,
    lines(file: string): number | null {
      if (!counts.has(file)) {
        let count: number | null = null;
        try {
          const content = git("cat-file", "blob", `${sha}:${file}`);
          count = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
        } catch {
          count = null;
        }
        counts.set(file, count);
      }
      return counts.get(file) ?? null;
    },
  };
}

// The table's answer, then Foreman's three demotions: no concrete path, a citation that does not exist at the reviewed
// commit, and no evidence (patch needs a cites line; scope and breakage need a failing command or a cited line).
export function weighOne(finding: ReviewFinding, tree: GitTree | null): WeighedFinding {
  const table = TABLE[finding.likelihood][finding.cost];
  const citationKeys = ["location", "cites"] as const;
  const given = citationKeys.filter((key) => text(finding[key]));
  const parsed = Object.fromEntries(given.map((key) => [key, parseCitation(finding[key])])) as Record<
    string,
    Citation | null
  >;
  const exists = (citation: Citation | null): boolean => {
    if (!citation) return false;
    if (!tree) return true;
    const count = tree.lines(citation.file);
    return count !== null && citation.line <= count;
  };
  const cited = (key: "location" | "cites"): boolean => key in parsed && exists(parsed[key]);
  const demonstrated = Boolean(text(finding.command) && text(finding.evidence));
  const evidenced =
    finding.kind === "patch" ? cited("cites") : demonstrated || cited("location") || cited("cites");
  let reason: DemotionReason | null = null;
  if (!text(finding.path)) reason = "no_concrete_path";
  else if (given.some((key) => !exists(parsed[key]))) reason = "invalid_citation";
  else if (!evidenced) reason = "unverified_evidence";
  return {
    ...finding,
    table,
    disposition: reason ? "note" : table,
    demoted: reason !== null && table === "fix",
    reason,
  };
}

export function weigh(findings: unknown, tree: GitTree | null = null): WeighResult {
  const list = Array.isArray(findings)
    ? findings
    : findings && typeof findings === "object"
      ? (findings as { findings?: unknown }).findings
      : undefined;
  if (!Array.isArray(list)) throw new InvalidInput('input must be a findings array or {"findings": [...]}');
  list.forEach(validate);
  const weighed = (list as ReviewFinding[]).map((finding) => weighOne(finding, tree));
  const fixes = weighed.filter((finding) => finding.disposition === "fix");
  const notes = weighed.filter((finding) => finding.disposition === "note");
  return {
    fixes,
    notes,
    summary: {
      total: weighed.length,
      fixes: fixes.length,
      notes: notes.length,
      demoted: weighed.filter((finding) => finding.demoted).length,
      commit: tree ? tree.sha : null,
    },
  };
}

export function line(finding: WeighedFinding): string {
  const path = text(finding.path) ?? "No concrete path";
  const where = text(finding.location) ?? "no location";
  const demoted = finding.demoted && finding.reason ? `; demoted: ${finding.reason}` : "";
  return `${path} / ${finding.likelihood} / ${finding.cost} -> ${finding.disposition} (${where} — ${finding.title.trim()}${demoted})`;
}

export function markdown(result: WeighResult): string {
  const section = (heading: string, items: WeighedFinding[]): string[] => [
    heading,
    ...(items.length ? items.map((item) => `- ${line(item)}`) : ["- none"]),
  ];
  const checked = result.summary.commit
    ? `Citations checked at ${result.summary.commit}.`
    : "Citations not checked against a commit (no --repo).";
  return [
    ...section("## Fix (dispatch)", result.fixes),
    "",
    ...section("## Notes (do not dispatch)", result.notes),
    "",
    `${result.summary.total} findings: ${result.summary.fixes} fix, ${result.summary.notes} note, ${result.summary.demoted} demoted. ${checked}`,
  ].join("\n");
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { input: null, repo: null, commit: null, json: false, failOnFix: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      if (i + 1 >= argv.length) throw new InvalidInput(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === "--input") options.input = value();
    else if (arg === "--repo") options.repo = value();
    else if (arg === "--commit") options.commit = value();
    else if (arg === "--json") options.json = true;
    else if (arg === "--fail-on-fix") options.failOnFix = true;
    else throw new InvalidInput(`unknown argument ${arg}`);
  }
  if (options.commit && !options.repo) throw new InvalidInput("--commit needs --repo");
  return options;
}

function main(): void {
  try {
    const options = parseArgs(process.argv.slice(2));
    const raw = readFileSync(options.input ?? 0, "utf8");
    let findings: unknown;
    try {
      findings = JSON.parse(raw);
    } catch (error) {
      throw new InvalidInput(`input is not JSON: ${(error as Error).message}`);
    }
    const tree = options.repo ? gitTree(options.repo, options.commit ?? "HEAD") : null;
    const result = weigh(findings, tree);
    process.stdout.write(`${options.json ? JSON.stringify(result, null, 2) : markdown(result)}\n`);
    process.exitCode = options.failOnFix && result.fixes.length ? 2 : 0;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (!(err instanceof InvalidInput) && err.code !== "ENOENT") throw err;
    process.stderr.write(`weigh: ${err.message}\n`);
    process.exitCode = 1;
  }
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) main();
