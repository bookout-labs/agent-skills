// The browser half of `bp render` needs Chrome, so these tests cover its pure parts: the collision geometry
// ported from the measured scene, the id parsing, browser discovery, and the refusals before any launch.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { collisions, edgeEnds, findChrome, nodeKey, renderBlueprint } from '../scripts/lib/render.ts';
import type { Probe, Scene } from '../scripts/lib/render.ts';
import { cli, mermaid, write } from './helpers.ts';

const box = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height });
const node = (key: string, text: string, left: number, top: number) => ({ id: `bp-x-flowchart-${key}-0`, text, ...box(left, top, 100, 40) });
const line = (id: string, points: [number, number][]) => {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return { id, points, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
};
const vertical = (x: number, from: number, to: number): [number, number][] => Array.from({ length: to - from + 1 }, (_, index) => [x, from + index]);

const scene = (): Scene => ({
  nodes: [node('a', 'Start', 0, 0), node('b', 'Middle', 0, 100), node('c', 'End', 200, 200)],
  labels: [{ id: 'L_a_b_0_0', text: 'Next', ...box(30, 60, 40, 20) }],
  edges: [line('L_a_b_0_0', vertical(50, 40, 100))],
});

describe('collision geometry', () => {
  test('a clean scene has none: an edge may touch its own ends and its own label', () => {
    assert.deepEqual(collisions(scene()), []);
  });

  test('a label over a node, or two labels over each other, is named', () => {
    const crowded = scene();
    crowded.labels.push({ id: 'L_b_c_0', text: 'Later', ...box(10, 110, 40, 20) });
    assert.deepEqual(collisions(crowded), ['"Later" overlaps "Middle"']);
    crowded.labels.push({ id: 'L_a_c_0', text: 'Skip', ...box(35, 65, 40, 20) });
    assert.ok(collisions(crowded).includes('"Next" overlaps "Skip"'));
  });

  test('a connector through a box it does not join is named, by its label or its ends', () => {
    const crossing = scene();
    crossing.edges.push(line('L_a_c_0', vertical(50, 40, 220)));
    assert.deepEqual(collisions(crossing), ['connector "Start → End" crosses "Next"', 'connector "Start → End" crosses "Middle"']);
    crossing.labels.push({ id: 'L_a_c_0', text: 'Jump', ...box(150, 150, 40, 20) });
    assert.ok(collisions(crossing).includes('connector "Jump" crosses "Middle"'));
  });

  test('a connector whose bounds touch a box but whose line misses it is clean', () => {
    const near = scene();
    near.edges.push(line('L_a_c_0', [[110, 20], [110, 120], [250, 120], [250, 200]]));
    assert.deepEqual(collisions(near), []);
  });
});

describe('Mermaid ids', () => {
  test('node keys come from the element id, with or without a picture id prefix', () => {
    assert.equal(nodeKey('bp-01-overview-flowchart-start-0'), 'start');
    assert.equal(nodeKey('flowchart-g1Stage-12'), 'g1Stage');
  });

  test('edge ends resolve against real node names, underscores and repeat suffixes included', () => {
    assert.deepEqual(edgeEnds('L_start_g1Stage_0_0', ['start', 'g1Stage']), ['start', 'g1Stage']);
    assert.deepEqual(edgeEnds('L_a_b_c_0', ['a_b', 'c', 'a']), ['a_b', 'c']);
    assert.equal(edgeEnds('L_x_y_0', ['a']), null);
  });
});

describe('finding a browser', () => {
  const probe = (present: string[], env: Record<string, string> = {}, dirs: Record<string, string[]> = {}): Probe => ({
    env, home: '/home/runner', exists: (path) => present.includes(path), list: (dir) => dirs[dir] ?? [],
  });
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const cache = '/home/runner/Library/Caches/ms-playwright';

  test('prefers --chrome, then CHROME_PATH, then installed Chrome', () => {
    assert.equal(findChrome('/opt/c', probe(['/opt/c', chrome], { CHROME_PATH: '/opt/e' })), '/opt/c');
    assert.equal(findChrome(undefined, probe(['/opt/e', chrome], { CHROME_PATH: '/opt/e' })), '/opt/e');
    assert.equal(findChrome(undefined, probe([chrome])), chrome);
  });

  test('an asked-for path that does not exist is not silently replaced', () => {
    assert.equal(findChrome('/opt/missing', probe([chrome])), null);
  });

  test('falls back to the newest Playwright Chromium, and to null', () => {
    const newest = `${cache}/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
    const older = `${cache}/chromium-990/chrome-mac/Chromium.app/Contents/MacOS/Chromium`;
    assert.equal(findChrome(undefined, probe([older, newest], {}, { [cache]: ['chromium-990', 'chromium-1255', 'ffmpeg-1'] })), newest);
    assert.equal(findChrome(undefined, probe([])), null);
  });
});

describe('bp render refusals', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'bp-render-'));
  after(() => rmSync(scratch, { recursive: true, force: true }));

  test('a folder with no diagrams fails before looking for a browser', () => {
    const result = cli('render', join(scratch, 'empty'));
    assert.equal(result.code, 1);
    assert.match(result.out, /no diagrams/);
  });

  test('a missing browser fails with how to fix it, before any launch', () => {
    const dir = join(scratch, 'one');
    write(dir, { 'views/01-overview.mmd': mermaid() });
    const report = renderBlueprint(dir, { chrome: join(scratch, 'no-such-chrome') });
    assert.equal(report.passed, false);
    assert.match(report.render(), /FAIL {2}browser {2}no browser at /);
  });
});
