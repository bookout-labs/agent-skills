// Small readers for the Markdown shapes the templates use.

export interface Fence {
  lang: string;
  start: number;
  end: number;
  body: string[];
  closed: boolean;
}

/** Fenced code blocks. A fence closes only on a line of at least as many of the same marks. */
export function fences(text: string): Fence[] {
  const lines = text.split(/\r?\n/);
  const blocks: Fence[] = [];
  let open: { mark: string; lang: string; start: number; body: string[] } | null = null;
  lines.forEach((line, index) => {
    const [, mark, info] = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/) ?? [];
    if (!open) {
      if (mark !== undefined) open = { mark, lang: (info ?? '').trim().split(/\s+/)[0] ?? '', start: index, body: [] };
    } else if (mark !== undefined && mark[0] === open.mark[0] && mark.length >= open.mark.length && !(info ?? '').trim()) {
      blocks.push({ lang: open.lang, start: open.start, end: index, body: open.body, closed: true });
      open = null;
    } else open.body.push(line);
  });
  // The callback above assigns `open`, which the compiler cannot see from here.
  const last = open as { lang: string; start: number; body: string[] } | null;
  if (last) blocks.push({ lang: last.lang, start: last.start, end: lines.length - 1, body: last.body, closed: false });
  return blocks;
}

/** Line numbers that sit inside a fenced block, fence lines included. */
export function fencedLines(text: string): Set<number> {
  return new Set(fences(text).flatMap((block) => Array.from({ length: block.end - block.start + 1 }, (_, offset) => block.start + offset)));
}

/** The text with every fenced block blanked, so prose rules never match inside code. */
export function withoutFences(text: string): string {
  const inside = fencedLines(text);
  return text.split(/\r?\n/).map((line, index) => (inside.has(index) ? '' : line)).join('\n');
}

export interface Heading {
  level: number;
  title: string;
  line: number;
}

/** Headings outside fences, in order. */
export function headings(text: string): Heading[] {
  return withoutFences(text).split('\n').flatMap((line, index) => {
    const [, marks, title] = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/) ?? [];
    return marks && title ? [{ level: marks.length, title: title.trim(), line: index }] : [];
  });
}

/** The body under the first heading that matches, up to the next heading of the same or a higher level. */
export function section(text: string, pattern: RegExp): { heading: Heading; body: string } | null {
  const all = headings(text);
  const position = all.findIndex((heading) => pattern.test(heading.title));
  const heading = all[position];
  if (!heading) return null;
  const next = all.slice(position + 1).find((other) => other.level <= heading.level);
  const lines = text.split(/\r?\n/);
  return { heading, body: lines.slice(heading.line + 1, next ? next.line : lines.length).join('\n') };
}

export interface TableRow {
  header: string[];
  cells: string[];
}

/** Table rows as trimmed cells, header and divider rows removed. */
export function tableRows(text: string): TableRow[] {
  const rows: TableRow[] = [];
  let header: string[] | null = null;
  for (const line of withoutFences(text).split('\n')) {
    if (!/^\s*\|/.test(line)) {
      header = null;
      continue;
    }
    const cells = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (!header) header = cells;
    else rows.push({ header, cells });
  }
  return rows;
}

/** Top-level `- key: value` and `- **Label** value` list entries, keyed by a normalized label. Indented lines continue an entry. */
export function fields(text: string): Map<string, string> {
  const found = new Map<string, string>();
  let current: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const indent = line.length - line.trimStart().length;
    const [, label, value] = (indent < 2
      ? line.match(/^\s*[-*]\s+\*\*(.+?)\*\*:?\s*(.*)$/) ?? line.match(/^\s*[-*]\s+([A-Za-z][\w ./-]{0,60}?):\s*(.*)$/)
      : null) ?? [];
    if (label !== undefined) {
      current = normalize(label);
      found.set(current, (value ?? '').trim());
    } else if (current && indent >= 2 && line.trim()) {
      found.set(current, `${found.get(current) ?? ''}\n${line.trim()}`.trim());
    } else if (line.trim()) current = null;
  }
  return found;
}

export const normalize = (label: string): string => label.toLowerCase().replace(/[:.]+$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

// A scaffold slot nobody filled.
const SLOT = /\{\{\s*fill\b[^}]*\}\}/g;

export function unfilled(text: string): string[] {
  return [...text.matchAll(SLOT)].map((match) => match[0]);
}

export function isBlank(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return true;
  const text = value.replace(/[`*_]/g, '').trim();
  return !text || unfilled(text).length > 0 || /^(?:tbd|todo|pending|n\/a|\?+|-+|\[.*\])$/i.test(text);
}

const DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** A file that holds something other than headings, comments, table headers and unfilled slots. */
export function hasContent(text: string): boolean {
  const lines = text.replace(SLOT, '').replace(/<!--[\s\S]*?-->/g, '').split('\n');
  return lines.some((line, index) => {
    if (!line.trim() || /^\s*(?:#|<!--)/.test(line) || DIVIDER.test(line)) return false;
    const tableHeader = /^\s*\|/.test(line) && DIVIDER.test(lines[index + 1] ?? '');
    return !tableHeader && !/^[\s|]*$/.test(line);
  });
}
