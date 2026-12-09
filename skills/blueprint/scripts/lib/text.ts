// Plain-English screening. Diagrams and page prose are for the reader, so file paths, identifiers, CLI flags
// and status codes fail there. Text inside <code> is exempt: the file strip and file tab live there.

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole: string, name: string) => {
    if (name.startsWith('#')) return String.fromCodePoint(/^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name] ?? whole;
  });
}

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": '#39' })[char]};`);

/** Escaped prose where `backticked` spans become <code>, the one place a file name may appear. */
export const prose = (text: string): string => text.split(/`([^`]+)`/).map((part, index) => (index % 2 ? `<code>${escapeHtml(part)}</code>` : escapeHtml(part))).join('');

export interface Leak {
  kind: string;
  sample: string;
}

const RULES: [string, RegExp][] = [
  ['file path', /(?:[\w.-]+\/)+[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|sql|py|json|ya?ml|md|css|html|sh|toml|mmd|svg)\b/],
  ['file path', /\b(?:src|scripts|test|views)\/[\w./-]+/],
  ['file name', /\b[\w-]+\.(?:tsx?|mjs|cjs|jsx?|sql|py|ya?ml|json|mmd)\b/],
  ['code identifier', /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/],
  ['function call', /\b\w+\(\)/],
  ['CLI flag', /(?<![\w-])--[a-z][\w-]*/],
  ['HTTP status', /\bHTTP\s*\d{3}\b/i],
  ['HTTP status', /\b(?:status|code|error|returns?|refus\w*)\s+[45]\d\d\b/i],
  ['commit SHA', /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/],
];

/** Engineering words that do not belong in text the reader sees. A `label` is a whole diagram label. */
export function jargon(text: string, { label = false }: { label?: boolean } = {}): Leak[] {
  const rules = label ? [...RULES, ['HTTP status', /^\W*[45]\d\d\b/] as [string, RegExp]] : RULES;
  const found: Leak[] = [];
  for (const [kind, pattern] of rules) {
    const sample = text.match(pattern)?.[0];
    if (sample !== undefined && !found.some((item) => item.sample === sample)) found.push({ kind, sample });
  }
  return found;
}

/** Text a reader sees in a page: text nodes plus alt, aria-label and title, without scripts, styles, code, inline SVG or the footer. */
export function visibleText(html: string): string[] {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|footer|code|pre|svg|title)\b[\s\S]*?<\/\1>/gi, ' ');
  const spoken = [...body.matchAll(/\b(?:alt|aria-label|title)\s*=\s*"([^"]*)"/g)].map((match) => match[1] ?? '');
  const nodes = body.replace(/<[^>]+>/g, '\n').split('\n');
  return [...nodes, ...spoken].map((text) => decode(text).replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Quoted node labels and edge labels from Mermaid source. */
export function mermaidLabels(source: string): string[] {
  const labels: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^(?:%%|classDef\b|class\b|style\b|linkStyle\b|click\b)/.test(trimmed)) continue;
    for (const pattern of [/"([^"]+)"/g, /\|([^|"]+)\|/g, /--\s+([^->|"][^->|"]*?)\s+--?>/g]) {
      for (const [, label = ''] of trimmed.matchAll(pattern)) labels.push(label);
    }
  }
  const code = (whole: string, name: string): string => (/^\d+$/.test(name) ? String.fromCodePoint(Number(name)) : ENTITIES[name] ?? whole);
  return labels.map((label) => label.replace(/<br\s*\/?>/gi, ' ').replace(/#(quot|amp|lt|gt|apos|\d+);/g, code).trim()).filter(Boolean);
}
