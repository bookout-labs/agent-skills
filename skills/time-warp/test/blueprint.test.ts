// The owner-facing page and its diagrams.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { htmlProblems, jargon, mermaidLabels, svgBoxes, svgProblems, visibleText } from '../scripts/lib/blueprint.ts';
import { assertFail, assertNote, assertOnlyFail, assertPass, EDGES, gate1, makeRepo, mermaid, NODES, picture } from './helpers.ts';
import type { Change, Files, Repo } from './helpers.ts';

let repo: Repo;
before(() => { repo = makeRepo(); });
after(() => repo.remove());

const withFiles = (change: Change['files']) => gate1(repo.drawing({ files: change }));
const relabel = (from: string, to: string) => (files: Files) => {
  const nodes = NODES.map((label) => (label === from ? to : label));
  files['views/01-overview.mmd'] = mermaid(nodes);
  files['views/01-overview.svg'] = picture(nodes);
};

describe('engineering words', () => {
  test('are found by kind', () => {
    const kinds = (text: string, options?: Parameters<typeof jargon>[1]) => jargon(text, options).map((hit) => hit.kind);
    assert.deepEqual(kinds('Saved in engine/notes/save.ts'), ['file path', 'file name']);
    assert.deepEqual(kinds('writes saved_at'), ['code identifier']);
    assert.deepEqual(kinds('calls saveNote()'), ['function call']);
    assert.deepEqual(kinds('returns 409 when taken'), ['HTTP status']);
    assert.deepEqual(kinds('HTTP 422'), ['HTTP status']);
    assert.deepEqual(kinds('built at 4b4248de3169'), ['commit SHA']);
    assert.deepEqual(kinds('after DN-2 it shows', { stepPrefixes: ['DN'] }), ['internal step code']);
    assert.deepEqual(kinds('409 Conflict', { label: true }), ['HTTP status']);
  });

  test('leave plain sentences alone', () => {
    for (const text of ['The partner saves a note', 'About 409 offices were contacted', 'Sent on 2026-01-01 to 12 people', 'A well-known, long-standing rule', 'The deal is decided']) {
      assert.deepEqual(jargon(text, { stepPrefixes: ['DN'] }), [], text);
    }
  });
});

describe('the diagram source', () => {
  test('labels are read from nodes and edges, not from styling lines', () => {
    const labels = mermaidLabels('flowchart TD\n\ta["First<br/>step"] -->|Then| b(["Second #quot;step#quot;"])\n\ta -- Or else --> c\n\tclassDef x fill:#fff\n\t%% "comment"\n');
    assert.deepEqual(labels, ['First step', 'Second "step"', 'Then', 'Or else']);
  });

  test('a file path on a diagram fails', () => {
    assertOnlyFail(withFiles(relabel('The note is saved', 'engine/notes/save.ts runs')), 'blueprint', /01-overview\.mmd: .*engineering term.* on the diagram: file path "engine\/notes\/save\.ts"/);
  });

  test('a code identifier on a diagram fails', () => {
    assertFail(withFiles(relabel('The note is saved', 'Writes saved_at')), 'blueprint', /code identifier "saved_at"/);
  });

  test('a step code on a diagram fails', () => {
    assertFail(withFiles(relabel('The note is saved', 'DN-1 saves the note')), 'blueprint', /internal step code "DN-1"/);
  });

  test('a status code on an edge fails', () => {
    const report = withFiles((files) => {
      const edges = ['Saves', 'Checks', 'No', '409'];
      files['views/01-overview.mmd'] = mermaid(NODES, edges);
      files['views/01-overview.svg'] = picture(NODES, edges);
    });
    assertFail(report, 'blueprint', /HTTP status "409"/);
  });

  test('a folder with no diagram source fails', () => {
    const report = withFiles((files) => { delete files['views/01-overview.mmd']; delete files['views/01-overview.svg']; });
    assertFail(report, 'blueprint', /views\/ holds no Mermaid source/);
    assertFail(report, 'blueprint', /index\.html points at missing views\/01-overview\.svg/);
  });
});

describe('the rendered picture', () => {
  test('a source that was never rendered fails', () => {
    assertFail(withFiles((files) => { delete files['views/01-overview.svg']; }), 'blueprint', /views\/01-overview\.svg is missing; render views\/01-overview\.mmd/);
  });

  test('a picture older than its source fails as stale', () => {
    const report = withFiles((files) => { files['views/01-overview.mmd'] = mermaid(NODES.map((label) => (label === 'The note is saved' ? 'The note is stored' : label))); });
    assertOnlyFail(report, 'blueprint', /01-overview\.svg is stale: 1 label in views\/01-overview\.mmd is not in it \("The note is stored"\); render it again/);
  });

  test('a picture with no source beside it fails', () => {
    const report = withFiles((files) => { files['views/02-extra.svg'] = picture(); });
    assertFail(report, 'blueprint', /views\/02-extra\.svg has no Mermaid source beside it/);
    assertFail(report, 'blueprint', /index\.html never shows views\/02-extra\.svg/);
  });

  test('two boxes drawn over each other fail', () => {
    const report = withFiles((files) => { files['views/01-overview.svg'] = picture(NODES, EDGES, { move: { 'The note is saved': [210, 70] } }); });
    assertOnlyFail(report, 'blueprint', /1 overlap: "Partner writes a note" overlaps "The note is saved"/);
  });

  test('an edge label drawn over a box fails', () => {
    const report = withFiles((files) => { files['views/01-overview.svg'] = picture(NODES, EDGES, { move: { Saves: [200, 60] } }); });
    assertFail(report, 'blueprint', /overlap: "Saves" overlaps "Partner writes a note"/);
  });

  test('a box cut off by the canvas edge fails', () => {
    const report = withFiles((files) => { files['views/01-overview.svg'] = picture(NODES, EDGES, { viewBox: '0 0 300 510' }); });
    assertFail(report, 'blueprint', /5 shapes cut off by the canvas edge/);
  });

  test('a remote resource fails', () => {
    const report = withFiles((files) => { files['views/01-overview.svg'] = files['views/01-overview.svg'].replace('<g class="nodes">', '<image href="https://cdn.example.test/logo.png"/><g class="nodes">'); });
    assertFail(report, 'blueprint', /loads a remote resource/);
  });

  test('a missing title is a note', () => {
    const report = withFiles((files) => { files['views/01-overview.svg'] = picture(NODES, EDGES, { title: '' }); });
    assertPass(report);
    assertNote(report, 'blueprint', /no <title>/);
  });

  test('boxes are read in the picture\'s own coordinates', () => {
    const boxes = svgBoxes(picture(['Only step'], ['Go']));
    assert.deepEqual(boxes, [
      { kind: 'label', text: 'Go', left: 180, right: 220, top: 95, bottom: 115 },
      { kind: 'node', text: 'Only step', left: 50, right: 350, top: 40, bottom: 80 },
    ]);
    assert.deepEqual(svgProblems('<div/>').fails, ['not an SVG file']);
  });
});

describe('the page', () => {
  const page = (change: (html: string) => string) => withFiles((files) => { files['index.html'] = change(files['index.html'] ?? ''); });

  test('the template passes as scaffolded once its slots are filled', () => {
    const { fails, notes } = htmlProblems(repo.drawing().files['index.html'] ?? '');
    assert.deepEqual({ fails, notes }, { fails: [], notes: [] });
  });

  test('a page with no theme handshake fails', () => {
    assertOnlyFail(page((html) => html.replace('"foreman-ready"', '"ready"')), 'blueprint', /no theme handshake: post `foreman-ready`/);
    assertFail(page((html) => html.replace('"foreman-live"', '"live"')), 'blueprint', /no theme handshake/);
  });

  test('a handshake that trusts any sender fails', () => {
    const report = page((html) => html.replace('if (event.origin !== window.location.origin) return;', '').replace('window.location.origin);', '"*");'));
    assertFail(report, 'blueprint', /must compare event\.origin with its own origin/);
  });

  test('a missing summary card fails', () => {
    assertOnlyFail(page((html) => html.replace('Why it matters', 'Background')), 'blueprint', /missing summary card "Why it matters"/);
  });

  test('a remote script, font or image fails', () => {
    assertFail(page((html) => html.replace('</head>', '<script src="https://cdn.example.test/mermaid.js"></script></head>')), 'blueprint', /loads a remote script, style, font or image/);
    assertFail(page((html) => html.replace('</head>', '<link rel="stylesheet" href="//fonts.example.test/a.css"></head>')), 'blueprint', /must work offline/);
  });

  test('a missing title fails', () => {
    assertFail(page((html) => html.replace(/<title>[\s\S]*?<\/title>/, '')), 'blueprint', /index\.html: no <title>/);
  });

  test('a file path in the owner\'s text fails', () => {
    const report = page((html) => html.replace('<h3>What happens</h3><p>', '<h3>What happens</h3><p>The engine/notes/save.ts handler runs. '));
    assertOnlyFail(report, 'blueprint', /engineering terms? in owner-facing text: file path "engine\/notes\/save\.ts"/);
  });

  test('a file path in alt text fails, and one inside code or the footer does not', () => {
    assertFail(page((html) => html.replace(/alt="[^"]*"/, 'alt="Flow of src/notes.ts"')), 'blueprint', /file path "src\/notes\.ts"/);
    assertPass(page((html) => html.replace('<h3>What happens</h3><p>', '<h3>What happens</h3><p><code>src/notes.ts</code> ')));
  });

  test('a step code beside a plain sentence is a note', () => {
    const report = page((html) => html.replace('<h3>What happens</h3><p>', '<h3>What happens</h3><p>DN-1: '));
    assertPass(report);
    assertNote(report, 'blueprint', /1 internal step code in owner-facing text \(DN-1\)/);
  });

  test('a picture the page never shows fails', () => {
    assertFail(page((html) => html.replace('views/01-overview.svg', 'views/overview.svg')), 'blueprint', /index\.html never shows views\/01-overview\.svg/);
  });

  test('a page with no dark styles or Fit control is a note', () => {
    const report = page((html) => html.replaceAll('data-theme', 'data-mode').replace('<button type="button" data-zoom="fit">Fit</button>', ''));
    assertPass(report);
    assertNote(report, 'blueprint', /no data-theme styles/);
    assertNote(report, 'blueprint', /no Fit control/);
  });

  test('a missing page fails', () => {
    assertFail(withFiles((files) => { delete files['index.html']; }), 'blueprint', /index\.html is missing; the owner approves the drawing from this page/);
  });

  test('visible text leaves out scripts, styles, comments and code', () => {
    const text = visibleText('<style>.a{}</style><p>Shown &amp; read</p><!-- hidden --><script>x()</script><code>y_z</code><img alt="Pictured">');
    assert.deepEqual(text, ['Shown & read', 'Pictured']);
  });
});
