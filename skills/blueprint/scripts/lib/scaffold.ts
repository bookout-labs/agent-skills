// `bp init`: a blueprint folder from the templates, every reader-facing slot marked {{fill: …}}.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Report, UsageError } from './report.ts';
import { SPEC } from './spec.ts';

const TEMPLATES = new URL('../../templates/', import.meta.url);
const FILES = [SPEC, 'views/01-overview.mmd'];

export function scaffold(dir: string, { title }: { title?: string } = {}): Report {
  if (existsSync(join(dir, SPEC))) throw new UsageError(`${join(dir, SPEC)} already exists; edit it instead.`);
  const report = new Report('init', dir);
  mkdirSync(join(dir, 'views'), { recursive: true });
  for (const name of FILES) {
    let text = readFileSync(new URL(name, TEMPLATES), 'utf8');
    if (name === SPEC && title) text = text.replace('"{{fill: title}}"', JSON.stringify(title));
    writeFileSync(join(dir, name), text);
  }
  report.ok('init', `wrote ${FILES.join(' and ')}; fill every {{fill: …}} slot, then \`bp render\``);
  return report;
}
