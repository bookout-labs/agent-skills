// Match Progress Board's local mount, decision and browser-visit formats. A visit is never approval.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Drawing } from './git.ts';
import type { Report } from './report.ts';

function readObject(path: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function matchMount(drawing: Drawing, dir: string, mounts: unknown, report: Report): { slug: string; updated: number } | null {
  const html = drawing.text('index.html') ?? '';
  const assets = drawing.names().filter((name) => name !== 'index.html' && (
    /\.(?:css|js|png|svg|html)$/i.test(name) || (/\.(?:md|mmd|json)$/i.test(name) && html.includes(name))
  ));
  const seen = new Set<string>();
  let stale = '';
  for (const mount of Array.isArray(mounts) ? mounts : []) {
    const { slug, dir: folder } = mount ?? {};
    // server.mjs serves the first valid mount for a slug and refuses symlinked paths.
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(slug) || typeof folder !== 'string' || !folder || seen.has(slug)) continue;
    seen.add(slug);
    let updated = 0;
    const mismatch = ['index.html', ...assets].find((name) => {
      if (name.split('/').some((part) => !/^[a-z0-9][a-z0-9._-]*$/i.test(part))) return true;
      const path = resolve(dir, folder, name);
      try {
        const file = statSync(path);
        updated = Math.max(updated, file.mtimeMs);
        return !file.isFile() || realpathSync(path) !== path || !drawing.bytes(name)?.equals(readFileSync(path));
      } catch {
        return true;
      }
    });
    if (!mismatch) return { slug, updated };
    if (mismatch !== 'index.html') stale = `${slug}/${mismatch}`;
  }
  report.fail('board', stale
    ? `the board matches index.html but ${stale} is stale, missing or unservable. Remount the whole drawing.`
    : `no blueprint in ${dir}/config.json matches this drawing's index.html. Mount the drawing in the Progress Board.`);
  return null;
}

function hasDecision(cards: unknown, at: string | null): boolean {
  return Array.isArray(cards) && cards.some((card) => {
    if (![card?.id, card?.title, card?.summary].every((field) => typeof field === 'string' && field.trim())) return false;
    if (!at) return card.id === 'gate1';
    // set-owner-ask --detail gives a list. The manifest form holds the same list under details.facts.
    const facts = Array.isArray(card.details) ? card.details : card.details?.facts;
    const pins: string[] = [];
    const suffix = card.id.match(/^gate1-([a-f0-9]{12}|[a-f0-9]{40})$/)?.[1];
    if (suffix) pins.push(suffix);
    for (const fact of Array.isArray(facts) ? facts : []) {
      if (typeof fact !== 'string') continue;
      const pin = fact.match(/^Gate 1 drawing:\s*([a-f0-9]{12}|[a-f0-9]{40})\s*$/i)?.[1];
      if (pin) pins.push(pin.toLowerCase());
    }
    return pins.length > 0 && pins.every((pin) => at.startsWith(pin));
  });
}

export function checkBoard(drawing: Drawing, boardDir: string, report: Report): number | null {
  const configPath = resolve(boardDir, 'config.json');
  const config = readObject(configPath);
  if (!config) {
    report.fail('board', `missing or invalid config.json in Progress Board ${boardDir}`);
    return null;
  }
  const { port } = config;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    report.fail('board', `config.json in ${boardDir} has no valid port`);
    return null;
  }
  const dir = realpathSync(boardDir);
  const mount = matchMount(drawing, dir, config.blueprints, report);
  const state = readObject(join(dir, 'state.json'));
  if (!state) report.fail('board', `missing or invalid state.json in Progress Board ${dir}`);
  else if (!hasDecision(state.needs_owner, drawing.at)) {
    const id = drawing.at ? `gate1-${drawing.at.slice(0, 12)}` : 'gate1';
    report.fail('board', `no needs_owner decision card for this drawing. Use set-owner-ask --id ${id} with a title and summary.`);
  }

  const viewed = readObject(join(dir, '.last-viewed.json'));
  const opened = typeof viewed?.opened_at === 'string' ? Date.parse(viewed.opened_at) : NaN;
  // The board refreshes state.json in place. A new mount or picture needs a fresh page load.
  if (!Number.isFinite(opened)) report.fail('board', `Progress Board has not been opened in preview yet. Use preview_open on port ${port}.`);
  else if (viewed?.port !== port) report.fail('board', `Reopen the Progress Board on port ${port}. The recorded visit was on a different port.`);
  else if (opened > Date.now()) report.fail('board', 'The recorded visit is in the future. Check the clock and reopen the Progress Board.');
  else if (mount && opened < Math.floor(Math.max(statSync(configPath).mtimeMs, mount.updated))) {
    report.fail('board', `Reopen the Progress Board on port ${port} after the last change to its configuration or mounted blueprint.`);
  }
  if (mount && !report.fails.some((entry) => entry.area === 'board')) {
    report.ok('board', `Progress Board on port ${port} mounts "${mount.slug}", holds a Gate 1 decision card and recorded a browser visit after mounting`);
  }
  return port;
}
