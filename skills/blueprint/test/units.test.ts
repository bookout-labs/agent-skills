// The pure pieces: spec validation, plain-English screening and the SVG finishing pass.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseSpec } from '../scripts/lib/spec.ts';
import { finishSvg, svgBoxes, svgProblems, svgSize } from '../scripts/lib/svg.ts';
import { jargon, mermaidLabels, prose, visibleText } from '../scripts/lib/text.ts';
import { rawPicture, spec } from './helpers.ts';

describe('the spec', () => {
  const errors = (edit: (value: Record<string, unknown>) => void): string[] => {
    const value = spec();
    edit(value);
    return parseSpec(JSON.stringify(value)).errors;
  };

  test('the fixture spec is valid', () => {
    assert.deepEqual(errors(() => {}), []);
  });

  test('names every wrong field', () => {
    assert.match(parseSpec('{').errors[0] ?? '', /not valid JSON/);
    assert.deepEqual(errors((value) => { value.views = []; }), ['blueprint.views needs at least one view']);
    const view = (edit: (item: Record<string, unknown>) => void) => errors((value) => edit((value.views as Record<string, unknown>[])[0] ?? {}));
    assert.match(view((item) => { item.id = 'modules'; }).join(), /must be lower-case words.*not "safeguards" or "modules"/);
    assert.match(view((item) => { item.diagram = 'overview.svg'; }).join(), /views\[0\]\.diagram must name a views\/\*\.mmd file/);
    assert.match(view((item) => { delete item.cards; }).join(), /views\[0\]\.cards must be an object/);
    assert.match(view((item) => { item.files = 'x'; }).join(), /views\[0\]\.files must be a list/);
    assert.match(errors((value) => { value.views = [...(value.views as unknown[]), (value.views as unknown[])[0]]; }).join(), /view ids repeat: overview/);
    assert.match(errors((value) => { value.links = [{ label: 'Docs', href: 'https://example.test' }]; }).join(), /links\[0\]\.href must be a relative path/);
    assert.match(errors((value) => { value.modules = [{ group: 'Answers', items: [{ path: 'scripts/answer.ts', role: 'Drafts', consists: 'One function.', lines: 0 }] }]; }).join(), /lines must be a positive whole number/);
  });
});

describe('plain-English screening', () => {
  const kinds = (text: string, label = false) => jargon(text, { label }).map((hit) => hit.kind);

  test('finds each kind of engineering word', () => {
    assert.deepEqual(kinds('Saved in engine/notes/save.ts'), ['file path', 'file name']);
    assert.deepEqual(kinds('writes saved_at'), ['code identifier']);
    assert.deepEqual(kinds('calls saveNote()'), ['function call']);
    assert.deepEqual(kinds('run it with --strict'), ['CLI flag']);
    assert.deepEqual(kinds('returns 409 when taken'), ['HTTP status']);
    assert.deepEqual(kinds('built at 4b4248de3169'), ['commit SHA']);
    assert.deepEqual(kinds('409 Conflict', true), ['HTTP status']);
  });

  test('leaves plain sentences alone', () => {
    for (const text of ['The partner saves a note', 'About 409 offices were contacted', 'Sent on 2026-01-01 to 12 people', 'A well-known, long-standing rule', 'Check -- then ship']) {
      assert.deepEqual(jargon(text), [], text);
    }
  });

  test('backticks become code, and visible text skips code, scripts, styles, inline SVG and the footer', () => {
    assert.equal(prose('Run `a<b>.ts` now & then'), 'Run <code>a&lt;b&gt;.ts</code> now &amp; then');
    const text = visibleText('<style>.a{}</style><p>Shown &amp; read</p><!-- x --><script>y()</script><code>z_q</code><svg><text>in_svg</text></svg><footer>f.ts</footer><img alt="Pictured">');
    assert.deepEqual(text, ['Shown & read', 'Pictured']);
  });

  test('diagram labels are read from nodes and edges, not from styling lines', () => {
    const labels = mermaidLabels('flowchart TD\n\ta["First<br/>step"] -->|Then| b(["Second #quot;step#quot;"])\n\ta -- Or else --> c\n\tclassDef x fill:#fff\n\t%% "comment"\n');
    assert.deepEqual(labels, ['First step', 'Second "step"', 'Then', 'Or else']);
  });
});

describe('the SVG finishing pass', () => {
  const raw = rawPicture();

  test('adds size from the viewBox, role="img" and a title, and strips !important', () => {
    const done = finishSvg(raw, 'Answers & <more>');
    assert.match(done, /^<svg role="img" width="400" height="510" id="bp-01-overview"/);
    assert.doesNotMatch(done, /graphics-document|!important|width="100%"/);
    assert.match(done, /<title>Answers &amp; &lt;more&gt;<\/title>/);
    assert.deepEqual(svgSize(done), { width: 400, height: 510 });
    assert.deepEqual(svgProblems(done), { fails: [], notes: [] });
  });

  test('is idempotent and keeps an existing title', () => {
    const once = finishSvg(raw, 'First');
    assert.equal(finishSvg(once, 'Second'), once);
  });

  test('the raw picture fails the static checks it fixes', () => {
    const { fails } = svgProblems(raw);
    assert.equal(fails.length, 4, fails.join('\n'));
    assert.deepEqual(svgProblems('<div/>').fails, ['not an SVG file']);
    assert.throws(() => finishSvg('<div/>', 'x'), /not an SVG file/);
  });

  test('boxes are read in the picture\'s own coordinates', () => {
    assert.deepEqual(svgBoxes(rawPicture(['Only step'], ['Go'])), [
      { kind: 'label', text: 'Go', left: 180, right: 220, top: 95, bottom: 115 },
      { kind: 'node', text: 'Only step', left: 50, right: 350, top: 40, bottom: 80 },
    ]);
  });

  test('a remote resource fails', () => {
    const remote = finishSvg(raw, 'x').replace('<g class="nodes">', '<image href="https://cdn.example.test/logo.png"/><g class="nodes">');
    assert.match(svgProblems(remote).fails.join(), /external http\(s\) URL/);
  });
});
