// One result shape for every command. A `fail` blocks. A `note` is recorded and never blocks, unless --strict.

export type Level = 'ok' | 'fail' | 'note';

export interface Item {
  level: Level;
  area: string;
  message: string;
}

export class Report {
  readonly command: string;
  readonly subject: string;
  readonly items: Item[] = [];

  constructor(command: string, subject: string) {
    this.command = command;
    this.subject = subject;
  }

  ok(area: string, message: string): void {
    this.items.push({ level: 'ok', area, message });
  }

  fail(area: string, message: string): void {
    this.items.push({ level: 'fail', area, message });
  }

  note(area: string, message: string): void {
    this.items.push({ level: 'note', area, message });
  }

  /** --strict: every note blocks. */
  harden(): void {
    for (const item of this.items) if (item.level === 'note') item.level = 'fail';
  }

  get fails(): Item[] {
    return this.items.filter((item) => item.level === 'fail');
  }

  get notes(): Item[] {
    return this.items.filter((item) => item.level === 'note');
  }

  get passed(): boolean {
    return this.fails.length === 0;
  }

  toJSON(): object {
    return { command: this.command, subject: this.subject, passed: this.passed, fails: this.fails.length, notes: this.notes.length, items: this.items };
  }

  render(): string {
    const label: Record<Level, string> = { ok: 'ok  ', fail: 'FAIL', note: 'note' };
    const width = Math.max(4, ...this.items.map((item) => item.area.length));
    const lines = [`${this.command} ${this.subject}`];
    for (const item of this.items) lines.push(`  ${label[item.level]}  ${item.area.padEnd(width)}  ${item.message}`);
    lines.push(`RESULT: ${this.passed ? 'PASS' : 'FAIL'} (${this.fails.length} fail, ${this.notes.length} note)`);
    return lines.join('\n');
  }
}

export class UsageError extends Error {}

export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

export function listed(values: string[], limit = 6): string {
  const shown = values.slice(0, limit).join(', ');
  return values.length > limit ? `${shown} and ${values.length - limit} more` : shown;
}
