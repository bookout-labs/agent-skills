// Runs inside `npx --package=@mermaid-js/mermaid-cli`, which supplies Mermaid, its ELK layout and Puppeteer.
// argv[2] is the mmdc binary, so its own modules resolve next to it. Reads the job on stdin and prints one
// RESULT line: each picture's SVG plus the boxes and sampled connector points `render.ts` measures.

import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Job, Rendered, Scene } from './render.ts';
import { RESULT } from './render.ts';

interface Page {
  setContent(html: string): Promise<void>;
  evaluate<T>(collect: () => Promise<T>): Promise<T>;
}

interface Browser {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

type RenderMermaid = (browser: Browser, definition: string, format: 'svg', options: { mermaidConfig: object; svgId: string }) => Promise<{ data: Uint8Array }>;

/** Serialized into the page, so it may use only the DOM. */
async function collect(): Promise<Scene> {
  await document.fonts.ready;
  const rect = (element: Element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom };
  };
  const boxes = (selector: string, idOf: (element: Element) => string) => [...document.querySelectorAll(selector)]
    .map((element) => ({ id: idOf(element), text: (element.textContent ?? '').replace(/\s+/g, ' ').trim(), ...rect(element) }))
    .filter((box) => box.right > box.left && box.bottom > box.top);
  const nodes = boxes('g.node', (element) => element.id);
  const labels = boxes('g.edgeLabel > g[data-id]', (element) => (element as SVGElement).dataset.id ?? '');
  const edges = [...document.querySelectorAll<SVGPathElement>('path[data-edge="true"]')].map((path) => {
    const matrix = path.getScreenCTM();
    const length = path.getTotalLength();
    const steps = Math.max(1, Math.ceil(length));
    const points = Array.from({ length: steps + 1 }, (_, index): [number, number] => {
      const point = path.getPointAtLength((length * index) / steps).matrixTransform(matrix ?? undefined);
      return [Math.round(point.x * 10) / 10, Math.round(point.y * 10) / 10];
    });
    return { id: path.dataset.id ?? path.id, ...rect(path), points };
  });
  return { nodes, labels, edges };
}

const job = JSON.parse(readFileSync(0, 'utf8')) as Job;
const mmdc = process.argv[2];
if (!mmdc) throw new Error('Pass the mmdc binary as the first argument.');
const require = createRequire(realpathSync(mmdc));
const { renderMermaid } = (await import(pathToFileURL(require.resolve('./index.js')).href)) as { renderMermaid: RenderMermaid };
const puppeteer = require('puppeteer') as { launch(options: object): Promise<Browser> };
const browser = await puppeteer.launch({ headless: true, executablePath: job.executablePath });
try {
  const page = await browser.newPage();
  const results: Rendered[] = [];
  for (const drawing of job.drawings) {
    const { data } = await renderMermaid(browser, drawing.source, 'svg', { mermaidConfig: job.config, svgId: drawing.svgId });
    const svg = Buffer.from(data).toString('utf8');
    await page.setContent(svg);
    results.push({ name: drawing.name, svg, scene: await page.evaluate(collect) });
  }
  process.stdout.write(`${RESULT}${JSON.stringify(results)}\n`);
} finally {
  await browser.close();
}
