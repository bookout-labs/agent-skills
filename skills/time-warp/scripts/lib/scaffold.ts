// `init`: write a Gate 1 drawing folder from templates/drawing. Every slot a person must fill is a
// `{{fill: …}}` marker, and check-gate1 fails until none is left.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultBranchHead, nearestDirectory, realPath, repoRoot, resolveCommit } from './git.ts';
import { Report, UsageError } from './report.ts';

const TEMPLATES = fileURLToPath(new URL('../../templates/drawing/', import.meta.url));

/** A standalone sheet. Creating one never inspects or changes a Git repository's settings. */
export function scaffoldProject(file: string, title = 'Time Warp project'): Report {
  if (!title.trim() || /[\r\n]/.test(title)) throw new UsageError('--title needs one nonblank line.');
  const target = resolve(file);
  const template = readFileSync(new URL('../../templates/project.md', import.meta.url), 'utf8');
  const body = template.replace(/^# Time Warp project/, () => `# ${title}`);
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body, { flag: 'wx' });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new UsageError(`${file} already exists. Choose a new sheet name.`);
    }
    throw new UsageError(`Cannot write ${file}. ${error instanceof Error ? error.message : error}`);
  }
  const report = new Report('project', file, { file: target, title });
  report.ok('file', `wrote one project sheet at ${target}`);
  report.ok('next', 'Describe the finished outcome and who can approve it. Predict what you should see before rehearsing.');
  return report;
}

const walk = (folder: string, prefix = ''): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (
  entry.isDirectory() ? walk(join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
));

export function scaffold(dir: string, { title, prefix, base }: { title?: string; prefix?: string; base?: string } = {}): Report {
  const target = realPath(dir);
  const root = repoRoot(nearestDirectory(target));
  const rel = root ? relative(root, target).split(sep).join('/') : basename(target);
  if (root && rel.startsWith('..')) throw new UsageError(`${dir} is outside the checkout at ${root}.`);
  const feature = basename(target);
  // Initials of a multi-word folder name, or the first two letters of a one-word name.
  const words = feature.split(/[^A-Za-z]+/).filter(Boolean);
  const [only = ''] = words;
  const initials = words.length > 1 ? words.map((word) => word[0]).join('') : only;
  const code = (prefix ?? initials.slice(0, 2)).toUpperCase();
  if (!/^[A-Z]{2,5}$/.test(code)) throw new UsageError(`--prefix takes two to five letters for step IDs, such as TR. Got ${JSON.stringify(prefix ?? code)}.`);

  const pinned = base ?? (root ? defaultBranchHead(root)?.sha ?? 'HEAD' : null);
  const commit = root && pinned ? resolveCommit(root, pinned) : null;
  if (base && !commit) throw new UsageError(`Base commit ${base} is not in this checkout.`);

  const values: Record<string, string> = {
    title: title ?? feature.replace(/[-_]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase()),
    dir: rel,
    prefix: code,
    base: commit ?? '{{fill: 40-hex base commit}}',
  };
  const names = walk(TEMPLATES);
  const taken = names.filter((name) => existsSync(join(target, name)));
  if (taken.length) throw new UsageError(`${dir} already holds ${taken.join(', ')}. Nothing was written.`);

  for (const name of names) {
    const body = readFileSync(join(TEMPLATES, name), 'utf8').replace(/@@(\w+)@@/g, (whole: string, key: string) => values[key] ?? whole);
    mkdirSync(dirname(join(target, name)), { recursive: true });
    writeFileSync(join(target, name), body);
  }

  const report = new Report('init', rel, {});
  report.ok('files', `wrote ${names.length} files, step IDs ${code}-1…, base ${(commit ?? 'unset').slice(0, 12)}`);
  report.ok('next', `fill every {{fill: …}} slot, render views/*.mmd to .svg, run \`tw lock ${rel}\`, then \`tw check-gate1 ${rel}\``);
  return report;
}
