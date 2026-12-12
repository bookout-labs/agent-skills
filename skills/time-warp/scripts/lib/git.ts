import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError } from './report.ts';

export const SHA = /^[0-9a-f]{40}$/;

// Git reads no user or system configuration here, so a check gives the same answer on every machine.
const QUIET = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

function run(root: string, args: string[], input?: string): { status: number | null; stdout: Buffer; stderr: Buffer } {
  const result = spawnSync('git', ['-C', root, ...args], { env: { ...process.env, ...QUIET }, input, maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw new UsageError(`git is not runnable: ${result.error.message}`);
  return result;
}

export function git(root: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = run(root, args);
  return { status, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') };
}

export function repoRoot(dir: string): string | null {
  const { status, stdout } = git(dir, ['rev-parse', '--show-toplevel']);
  return status === 0 ? stdout.trim() : null;
}

export function resolveCommit(root: string, revision: string): string | null {
  const { status, stdout } = git(root, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);
  return status === 0 ? stdout.trim() : null;
}

export function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return git(root, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

/** Every file under a folder at a commit, keyed by its path inside the folder, read in one Git process. */
function blobsUnder(root: string, commit: string, folder: string): Map<string, Buffer> {
  const listing = run(root, ['ls-tree', '-r', '-z', commit, '--', `${folder}/`]).stdout.toString('utf8');
  const files = listing.split('\0').filter(Boolean).map((record) => {
    const [meta = '', path = ''] = record.split('\t');
    const [, type = '', id = ''] = meta.split(' ');
    return { type, id, name: path.slice(folder.length + 1) };
  }).filter((file) => file.type === 'blob');
  const blobs = new Map<string, Buffer>();
  if (!files.length) return blobs;
  // One record per object: a `<id> <type> <size>` line, the bytes, then a newline.
  const { stdout } = run(root, ['cat-file', '--batch'], files.map((file) => `${file.id}\n`).join(''));
  let offset = 0;
  for (const file of files) {
    const lineEnd = stdout.indexOf(10, offset);
    if (lineEnd < 0) break;
    const size = Number(stdout.subarray(offset, lineEnd).toString('latin1').split(' ')[2]);
    offset = lineEnd + 1;
    if (!Number.isInteger(size)) continue;
    blobs.set(file.name, stdout.subarray(offset, offset + size));
    offset += size + 1;
  }
  return blobs;
}

export type EntryKind = 'file' | 'symlink' | 'submodule' | 'directory';
export type Tree = Map<string, EntryKind>;

const MODES: Record<string, EntryKind> = { 100644: 'file', 100755: 'file', 120000: 'symlink', 160000: 'submodule' };

/** Every tracked path at a commit with its kind, plus the directories those paths imply. */
export function tree(root: string, revision: string): Tree | null {
  const { status, stdout } = git(root, ['ls-tree', '-r', '-z', revision]);
  if (status !== 0) return null;
  const entries: Tree = new Map();
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const [meta = '', path = ''] = record.split('\t');
    entries.set(path, MODES[meta.split(' ')[0] ?? ''] ?? 'file');
    const parts = path.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join('/');
      if (!entries.has(directory)) entries.set(directory, 'directory');
    }
  }
  return entries;
}

export type GrepResult = 'present' | 'absent' | 'error';

export interface GrepJob {
  root: string;
  revision: string;
  pattern: string;
  path: string;
}

export const grepArgs = (job: GrepJob): string[] => ['-C', job.root, 'grep', '-q', '-E', '-e', job.pattern, job.revision, '--', job.path];

export const grepAnswer = (status: unknown): GrepResult => (status === 0 ? 'present' : status === 1 ? 'absent' : 'error');

const GREP_WORKER = fileURLToPath(new URL('./grep-worker.ts', import.meta.url));

/**
 * present, absent or error for each extended-regex probe of one path at one commit, in the order given.
 * Each `git grep` costs a process start, so they run side by side in one helper process.
 */
export function grepMany(jobs: GrepJob[]): GrepResult[] {
  if (jobs.length === 0) return [];
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [GREP_WORKER], { input: JSON.stringify(jobs), env: { ...process.env, ...QUIET } });
  if (error || status !== 0) throw new Error(`the probe helper stopped: ${error?.message ?? stderr.toString('utf8').trim()}`);
  return JSON.parse(stdout.toString('utf8')) as GrepResult[];
}

export function changedFiles(root: string, from: string, to: string): string[] | null {
  const { status, stdout } = git(root, ['diff', '--name-only', '-z', from, to]);
  return status === 0 ? stdout.split('\0').filter(Boolean) : null;
}

export function defaultBranchHead(root: string): { ref: string; sha: string } | null {
  const symbolic = git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const candidates = symbolic.status === 0 ? [symbolic.stdout.trim()] : [];
  candidates.push('refs/remotes/origin/main', 'refs/remotes/origin/master');
  for (const ref of candidates) {
    const sha = resolveCommit(root, ref);
    if (sha) return { ref: ref.replace('refs/remotes/', ''), sha };
  }
  return null;
}

export function nearestDirectory(path: string): string {
  let current = path;
  while (!existsSync(current) || !lstatSync(current).isDirectory()) current = dirname(current);
  return current;
}

/** The path with symlinked ancestors resolved, as Git reports its own root. The path itself may not exist yet. */
export function realPath(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  while (!existsSync(current)) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...missing);
}

/** A drawing folder, read either from the working tree or from one commit. */
export interface Drawing {
  /** The checkout that holds the folder, or null when it is not in one. */
  root: string | null;
  rel: string;
  /** The commit the folder is read from, or null for the working tree. */
  at: string | null;
  label: string;
  names(): string[];
  has(name: string): boolean;
  bytes(name: string): Buffer | null;
  text(name: string): string | null;
}

const walk = (folder: string, prefix = ''): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (
  entry.isDirectory() ? walk(join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
));

/** Builders read the committed drawing, so `at` checks exactly what they will read. */
export function openDrawing(dir: string, at?: string): Drawing {
  if (!at && !existsSync(resolve(dir))) throw new UsageError(`No drawing folder at ${dir}.`);
  const absolute = realPath(dir);
  const root = repoRoot(nearestDirectory(absolute));
  const rel = root ? relative(root, absolute).split(sep).join('/') : '';
  if (rel.startsWith('..')) throw new UsageError(`${dir} is outside the checkout at ${root}.`);

  if (at) {
    if (!root) throw new UsageError(`${dir} is not inside a Git checkout, so --at cannot be read.`);
    const commit = resolveCommit(root, at);
    if (!commit) throw new UsageError(`Commit ${at} is not in the checkout at ${root}.`);
    const blobs = blobsUnder(root, commit, rel);
    if (!blobs.size) throw new UsageError(`${rel} is not tracked at ${commit}.`);
    const bytes = (name: string) => blobs.get(name) ?? null;
    return {
      root, rel, at: commit, label: `${rel} @ ${commit.slice(0, 12)}`,
      names: () => [...blobs.keys()].sort(),
      has: (name) => blobs.has(name),
      bytes,
      text: (name) => bytes(name)?.toString('utf8') ?? null,
    };
  }

  const isFile = (name: string) => {
    try {
      return lstatSync(join(absolute, name)).isFile();
    } catch {
      return false;
    }
  };
  return {
    root, rel, at: null, label: `${rel || absolute} @ working tree`,
    names: () => walk(absolute).sort(),
    has: isFile,
    bytes: (name) => (isFile(name) ? readFileSync(join(absolute, name)) : null),
    text: (name) => (isFile(name) ? readFileSync(join(absolute, name), 'utf8') : null),
  };
}

/** Files in the folder that differ from HEAD or are untracked. No builder sees these. */
export function uncommitted(drawing: Drawing): string[] {
  if (!drawing.root || drawing.at) return [];
  const { status, stdout } = git(drawing.root, ['status', '--porcelain', '-z', '--', drawing.rel || '.']);
  return status === 0 ? stdout.split('\0').filter(Boolean).map((line) => line.slice(3)) : [];
}

/** Tracked changes since approval. The question log stays open while lanes build.
 * A builder checks both HEAD and local edits. A reviewer checks the named candidate only. */
export function drawingChanges(drawing: Drawing, head?: string): string[] {
  const { root, at, rel } = drawing;
  if (!root || !at) throw new UsageError('A committed drawing is required to check for changes.');
  const changed = new Set<string>();
  for (const target of head === undefined ? [['HEAD'], []] : [[head]]) {
    const { status, stdout } = git(root, ['diff', '--name-only', '--no-renames', '-z', at, ...target, '--', `:(literal)${rel}/`]);
    if (status !== 0) throw new UsageError(`Cannot compare ${drawing.label} with ${target[0] ?? 'the working tree'}.`);
    for (const path of stdout.split('\0')) {
      if (path && path !== `${rel}/questions.md`) changed.add(path.slice(rel.length + 1));
    }
  }
  return [...changed];
}
