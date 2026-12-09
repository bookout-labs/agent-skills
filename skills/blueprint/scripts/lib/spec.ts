// blueprint.json: the one machine-readable source for the page. `readSpec` returns the parsed spec or the
// list of what is wrong with it, so `build` and `check` report the same problems in the same words.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Cards {
  what: string;
  why: string;
  edgeCases: string;
}

export interface FileRef {
  path: string;
  summary: string;
}

export interface View {
  id: string;
  navLabel: string;
  title: string;
  lead: string;
  diagram: string;
  alt: string;
  cards: Cards;
  files: FileRef[];
}

export interface Safeguard {
  title: string;
  detail: string;
}

export interface Module {
  path: string;
  role: string;
  consists: string;
  lines?: number;
}

export interface ModuleGroup {
  group: string;
  items: Module[];
}

export interface Link {
  label: string;
  href: string;
}

export interface Blueprint {
  title: string;
  subtitle: string;
  footer: string;
  views: View[];
  safeguards: Safeguard[];
  modules: ModuleGroup[];
  links: Link[];
}

export const SPEC = 'blueprint.json';
/** Section ids the page already uses for its own tabs. */
const RESERVED = new Set(['safeguards', 'modules']);

type Fields = Record<string, unknown>;

/** Reads typed fields from one JSON object and records each wrong one under `where`. */
class Reader {
  readonly errors: string[];

  constructor(errors: string[]) {
    this.errors = errors;
  }

  object(value: unknown, where: string): Fields | null {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Fields;
    this.errors.push(`${where} must be an object`);
    return null;
  }

  text(fields: Fields, key: string, where: string): string {
    const value = fields[key];
    if (typeof value === 'string' && value.trim()) return value;
    this.errors.push(`${where}.${key} must be non-empty text`);
    return '';
  }

  list(fields: Fields, key: string, where: string, required: boolean): unknown[] {
    const value = fields[key];
    if (Array.isArray(value)) return value;
    if (value !== undefined || required) this.errors.push(`${where}.${key} must be a list`);
    return [];
  }
}

export function parseSpec(json: string): { spec: Blueprint | null; errors: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { spec: null, errors: [`not valid JSON (${error instanceof Error ? error.message : error})`] };
  }
  const errors: string[] = [];
  const read = new Reader(errors);
  const root = read.object(raw, 'blueprint');
  if (!root) return { spec: null, errors };

  const views = read.list(root, 'views', 'blueprint', true).flatMap((entry, index): View[] => {
    const where = `views[${index}]`;
    const view = read.object(entry, where);
    if (!view) return [];
    const id = read.text(view, 'id', where);
    if (id && (!/^[a-z][a-z0-9-]*$/.test(id) || RESERVED.has(id))) errors.push(`${where}.id ${JSON.stringify(id)} must be lower-case words joined by hyphens, and not "safeguards" or "modules"`);
    const diagram = read.text(view, 'diagram', where);
    if (diagram && !/^views\/[\w.-]+\.mmd$/.test(diagram)) errors.push(`${where}.diagram must name a views/*.mmd file`);
    const cards = read.object(view.cards, `${where}.cards`) ?? {};
    const files = read.list(view, 'files', where, false).flatMap((file, at): FileRef[] => {
      const fileWhere = `${where}.files[${at}]`;
      const fields = read.object(file, fileWhere);
      return fields ? [{ path: read.text(fields, 'path', fileWhere), summary: read.text(fields, 'summary', fileWhere) }] : [];
    });
    return [{
      id,
      navLabel: read.text(view, 'navLabel', where),
      title: read.text(view, 'title', where),
      lead: read.text(view, 'lead', where),
      diagram,
      alt: read.text(view, 'alt', where),
      cards: { what: read.text(cards, 'what', `${where}.cards`), why: read.text(cards, 'why', `${where}.cards`), edgeCases: read.text(cards, 'edgeCases', `${where}.cards`) },
      files,
    }];
  });
  if (!views.length && !errors.length) errors.push('blueprint.views needs at least one view');
  const ids = views.map((view) => view.id).filter(Boolean);
  const doubled = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (doubled.length) errors.push(`view ids repeat: ${[...new Set(doubled)].join(', ')}`);

  const safeguards = read.list(root, 'safeguards', 'blueprint', false).flatMap((entry, index): Safeguard[] => {
    const where = `safeguards[${index}]`;
    const fields = read.object(entry, where);
    return fields ? [{ title: read.text(fields, 'title', where), detail: read.text(fields, 'detail', where) }] : [];
  });

  const modules = read.list(root, 'modules', 'blueprint', false).flatMap((entry, index): ModuleGroup[] => {
    const where = `modules[${index}]`;
    const fields = read.object(entry, where);
    if (!fields) return [];
    const items = read.list(fields, 'items', where, true).flatMap((item, at): Module[] => {
      const itemWhere = `${where}.items[${at}]`;
      const module = read.object(item, itemWhere);
      if (!module) return [];
      const lines = module.lines;
      if (lines !== undefined && !(Number.isInteger(lines) && Number(lines) > 0)) errors.push(`${itemWhere}.lines must be a positive whole number`);
      return [{ path: read.text(module, 'path', itemWhere), role: read.text(module, 'role', itemWhere), consists: read.text(module, 'consists', itemWhere), ...(typeof lines === 'number' ? { lines } : {}) }];
    });
    return [{ group: read.text(fields, 'group', where), items }];
  });

  const links = read.list(root, 'links', 'blueprint', false).flatMap((entry, index): Link[] => {
    const where = `links[${index}]`;
    const fields = read.object(entry, where);
    if (!fields) return [];
    const href = read.text(fields, 'href', where);
    if (/^(?:[a-z]+:|\/\/)/i.test(href)) errors.push(`${where}.href must be a relative path, so the page works offline`);
    return [{ label: read.text(fields, 'label', where), href }];
  });

  const spec: Blueprint = {
    title: read.text(root, 'title', 'blueprint'),
    subtitle: read.text(root, 'subtitle', 'blueprint'),
    footer: read.text(root, 'footer', 'blueprint'),
    views,
    safeguards,
    modules,
    links,
  };
  return { spec: errors.length ? null : spec, errors };
}

export function readSpec(dir: string): { spec: Blueprint | null; errors: string[] } {
  const path = join(dir, SPEC);
  if (!existsSync(path)) return { spec: null, errors: [`no ${SPEC}; run \`bp init\` first`] };
  return parseSpec(readFileSync(path, 'utf8'));
}

/** Every file a page lists, from the module tab and the per-view strips. */
export function listedFiles(spec: Blueprint): string[] {
  return [...new Set([...spec.modules.flatMap((group) => group.items.map((item) => item.path)), ...spec.views.flatMap((view) => view.files.map((file) => file.path))])];
}
