// The builder's first command: trust Git, not the brief.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { BLOCKED, checkProof, readProof } from '../scripts/lib/proof.ts';
import type { ProofFacts } from '../scripts/lib/proof.ts';
import type { Report } from '../scripts/lib/report.ts';
import { assertFail, assertPass, currentState, gate1, makeRepo, tempDir } from './helpers.ts';
import type { DrawingFixture, Repo } from './helpers.ts';

let repo: Repo;
let drawing: DrawingFixture;
let approved: string;
let receipt: string;
let count = 0;

before(() => {
  repo = makeRepo();
  drawing = repo.drawing();
  approved = repo.commit('approved drawing');
  receipt = gate1(drawing, { at: approved }).facts.receipt;
  repo.write({ 'src/save.ts': 'export function saveNote() {}\n' });
  repo.commit('first slice');
});
after(() => repo.remove());

/** The proof fields of a brief. A test deletes or changes one. */
type Proof = Record<string, string | undefined>;

const good = (): Proof => ({
  drawing: drawing.dir,
  approved_drawing_sha: approved,
  human_approval_ref: '"Approved, build it" in the plan thread, 2026-01-02',
  keep_or_drop_approved: 'yes, same message',
  gate1_receipt: receipt,
});

interface BriefOptions {
  title?: string;
  heading?: string;
  /** Writes the proof lines in another shape, such as the earlier template's bold labels. */
  render?(proof: Proof): string[];
}

function brief(change: (proof: Proof) => void = () => {}, { title = 'Slice 1 · Save a note', heading = '## Gate 1 Proof', render }: BriefOptions = {}): string {
  const proof = good();
  change(proof);
  const lines = render ? render(proof) : Object.entries(proof).filter(([, value]) => value !== undefined).map(([key, value]) => `- ${key}: ${value}`);
  count += 1;
  const file = join(repo.root, `brief-${count}.md`);
  writeFileSync(file, `# ${title}\n\n${heading}\n\n${lines.join('\n')}\n\n## Build\n\n- Slice: Save a note\n`);
  return file;
}

const check = (file: string) => checkProof(file, { repo: repo.root });

function approvedBrief(lane: Repo, plan: DrawingFixture, repos?: Map<string, string>): string {
  const at = lane.commit('approved');
  const gate = gate1(plan, { at, repos });
  assertPass(gate);
  return brief((proof) => {
    proof.drawing = plan.dir;
    proof.approved_drawing_sha = at;
    proof.gate1_receipt = gate.facts.receipt;
  });
}

describe('a brief with a true proof', () => {
  test('passes, and the last line names the approved commit', () => {
    const report = check(brief());
    assertPass(report);
    assert.equal(report.facts.receipt, `GATE1 PROOF OK ${approved.slice(0, 12)}`);
    assert.deepEqual(report.facts.slice, drawing.spec.plan.slices[0]);
    assert.match(report.render(), /lane-a · DN-1 · write only src\/save.ts, src\/save.test.ts/);
    assert.match(report.render(), /approved drawing [0-9a-f]{12} is an ancestor of HEAD/);
    assert.match(report.render(), /4\/4 probes match/);
  });

  test('reruns the projection at the pinned base, so later slices on the branch do not break it', () => {
    // HEAD already holds src/save.ts, which the drawing probes as absent at the base.
    assert.equal(repo.git('cat-file', '-t', 'HEAD:src/save.ts'), 'blob');
    assertPass(check(brief()));
  });

  test('replays other repositories at their own pins, with the same mappings used at Gate 1', () => {
    const consumer = makeRepo();
    const producer = makeRepo();
    try {
      producer.write({ 'src/display.ts': 'export function displayNote() {}' });
      const pin = producer.commit('display contract');
      const repos = new Map([['display', producer.root]]);
      const plan = consumer.drawing({
        spec: ({ probes }) => probes.push('K-display|display|present|src/display.ts|export function displayNote'),
        files: (files, { probes }) => { files['current-state.md'] = currentState(probes, { pins: [`display ${pin}`] }); },
      });
      const file = approvedBrief(consumer, plan, repos);
      assertFail(checkProof(file, { repo: consumer.root }), 'probes', /not in the checkout/);
      assertPass(checkProof(file, { repo: consumer.root, repos }));
    } finally {
      consumer.remove();
      producer.remove();
    }
  });

  test('reads the bold labels the earlier template used', () => {
    const report = check(brief(() => {}, {
      render: (proof) => [
        `- **Approved drawing folder:** \`${proof.drawing}/\``,
        `- **Approved drawing commit SHA:** \`${proof.approved_drawing_sha}\``,
        `- **Human approval reference:** ${proof.human_approval_ref}`,
        `- **Keep-or-drop table approved:** Yes`,
        `- **Base projection passed:** 4/4 at the pin`,
        `- **Negative controls passed (3/3):** yes`,
      ],
    }));
    assertPass(report);
  });
});

describe('a brief that must block the builder', () => {
  const blocked = (report: Report<ProofFacts>, area: string, pattern: RegExp) => {
    assertFail(report, area, pattern);
    assert.equal(report.facts.receipt, BLOCKED);
  };

  test('no proof section', () => {
    blocked(check(brief(() => {}, { heading: '## Context' })), 'proof', /no "## Gate 1 Proof" section/);
  });

  test('a short SHA', () => {
    blocked(check(brief((proof) => { proof.approved_drawing_sha = approved.slice(0, 12); })), 'proof', /approved_drawing_sha must be the full 40-hex commit/);
  });

  test('an extra digit or a second competing commit', () => {
    for (const value of [`${approved}0`, `${approved} or ${repo.base}`]) {
      blocked(check(brief((proof) => { proof.approved_drawing_sha = value; })), 'proof', /full 40-hex commit/);
    }
  });

  test('an empty or unknown Slice title cannot claim a real approval', () => {
    for (const title of ['Slice ·', 'Slice 1 · Save all notes']) {
      blocked(check(brief(undefined, { title })), 'brief', /slice title.*plan\.json/i);
    }
  });

  test('a base present in Git but absent from the lane history', () => {
    const lane = makeRepo();
    try {
      const base = lane.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'unmerged prerequisite');
      const plan = lane.drawing({ spec: ({ plan }) => { plan.base = base; } });
      const file = approvedBrief(lane, plan);
      blocked(checkProof(file, { repo: lane.root }), 'checkout', /plan base .* is not an ancestor/);
      lane.git('merge', '--no-edit', base);
      assertPass(checkProof(file, { repo: lane.root }));
    } finally {
      lane.remove();
    }
  });

  test('a different base, lane count or slice count than the approved plan', () => {
    for (const key of ['base', 'lanes', 'slices']) {
      const file = brief((proof) => { proof.gate1_receipt = receipt.replace(new RegExp(`${key}=\\S+`), `${key}=9`); });
      blocked(check(file), 'proof', key === 'base' ? /names base 9/ : new RegExp(`names 9 ${key}`));
    }
  });

  test('a changed drawing blocks dispatch, while the question log can grow between slices', () => {
    const lane = makeRepo();
    try {
      const plan = lane.drawing();
      const file = approvedBrief(lane, plan);
      const verify = () => checkProof(file, { repo: lane.root });
      lane.write({ [`${plan.dir}/questions.md`]: 'What if a note is blank?' });
      lane.commit('open question');
      assertPass(verify());
      lane.write({ [`${plan.dir}/flows.md`]: 'DN-1 now overwrites old notes.' });
      blocked(verify(), 'checkout', /flows\.md/);
      lane.commit('unapproved change');
      lane.write({ [`${plan.dir}/flows.md`]: plan.files['flows.md'] });
      blocked(verify(), 'checkout', /flows\.md/);
    } finally {
      lane.remove();
    }
  });

  test('an unfilled template', () => {
    const report = check(brief((proof) => {
      proof.approved_drawing_sha = '{{fill: 40-hex commit the owner approved}}';
      proof.human_approval_ref = '{{fill: the owner\'s words, with where and when}}';
      proof.gate1_receipt = '{{fill: the GATE1 PASS line}}';
    }));
    blocked(report, 'proof', /approved_drawing_sha must be the full 40-hex commit/);
    assertFail(report, 'proof', /human_approval_ref is empty/);
  });

  test('a slot left open anywhere in the brief', () => {
    const file = brief();
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n## Acceptance\n\n- {{fill: step ID, then one observable result}}\n`);
    blocked(check(file), 'brief', /1 unfilled template slot in the brief/);
  });

  test('no human approval', () => {
    blocked(check(brief((proof) => { proof.human_approval_ref = 'TBD'; })), 'proof', /human_approval_ref is empty: quote the owner's approval/);
  });

  test('a keep-or-drop table nobody approved', () => {
    blocked(check(brief((proof) => { proof.keep_or_drop_approved = 'no, still open'; })), 'proof', /keep_or_drop_approved must start with yes/);
  });

  test('no receipt', () => {
    blocked(check(brief((proof) => { proof.gate1_receipt = undefined; })), 'proof', /gate1_receipt is empty: paste the GATE1 PASS line/);
  });

  test('a failing receipt', () => {
    blocked(check(brief((proof) => { proof.gate1_receipt = receipt.replace('GATE1 PASS', 'GATE1 FAIL'); })), 'proof', /gate1_receipt is not a GATE1 PASS line/);
  });

  test('a receipt without all three controls', () => {
    blocked(check(brief((proof) => { proof.gate1_receipt = receipt.replace('controls=3/3', 'controls=2/3'); })), 'proof', /does not show controls=3\/3/);
  });

  test('a receipt with competing bases or an invalid board port', () => {
    blocked(check(brief((proof) => { proof.gate1_receipt = `${receipt} base=999999999999`; })), 'proof', /names base/);
    blocked(check(brief((proof) => {
      proof.board = 'tmp/board';
      proof.gate1_receipt = `${receipt} board=unknown`;
    })), 'proof', /does not show board=<port>/);
  });

  test('a receipt taken from the working tree, not the approved commit', () => {
    const loose = gate1(drawing).facts.receipt;
    assert.match(loose, /drawing=working tree/);
    blocked(check(brief((proof) => { proof.gate1_receipt = loose; })), 'proof', /was not taken from the approved commit/);
  });

  test('a receipt for a different drawing', () => {
    blocked(check(brief((proof) => { proof.gate1_receipt = receipt.replace(/tree=[0-9a-f]{12}/, 'tree=000000000000'); })), 'proof', /names tree 000000000000, the approved commit holds [0-9a-f]{12}/);
    blocked(check(brief((proof) => { proof.gate1_receipt = receipt.replace('probes=4', 'probes=9'); })), 'proof', /names 9 probes, the approved commit holds 4/);
  });

  test('an approved commit that is not in the checkout', () => {
    const report = check(brief((proof) => {
      proof.approved_drawing_sha = 'e'.repeat(40);
      proof.gate1_receipt = receipt.replace(/drawing=[0-9a-f]{12}/, 'drawing=eeeeeeeeeeee');
    }));
    blocked(report, 'checkout', /approved commit eeeeeeeeeeee is not in this checkout/);
  });

  test('an approved commit the branch does not contain', () => {
    const stray = repo.git('commit-tree', `${approved}^{tree}`, '-m', 'drawing on another line of history');
    const report = check(brief((proof) => {
      proof.approved_drawing_sha = stray;
      proof.gate1_receipt = receipt.replace(/drawing=[0-9a-f]{12}/, `drawing=${stray.slice(0, 12)}`);
    }));
    blocked(report, 'checkout', /approved commit [0-9a-f]{12} is not an ancestor of HEAD/);
  });

  test('a drawing folder the approved commit does not hold', () => {
    blocked(check(brief((proof) => { proof.drawing = 'docs/somewhere-else'; })), 'projection', /docs\/somewhere-else is not tracked at/);
  });

  test('no drawing folder named', () => {
    blocked(check(brief((proof) => { proof.drawing = undefined; })), 'proof', /drawing is empty: name the drawing folder/);
  });

  test('a brief outside any checkout', () => {
    const outside = tempDir();
    const report = checkProof(brief(), { repo: outside });
    blocked(report, 'checkout', /not inside a Git checkout/);
  });

  test('a missing brief is a usage error, not a result', () => {
    assert.throws(() => check(join(repo.root, 'no-such-brief.md')), /No brief at/);
  });
});

describe('reading the proof block', () => {
  test('stops at the next heading and ignores nested bullets', () => {
    const proof = readProof('## Gate 1 Proof\n\n- drawing: docs/x\n  - approved_drawing_sha: nested, not a field\n- gate1_receipt: GATE1 PASS a=b\n\n## Build\n\n- drawing: docs/other\n');
    assert.equal(proof?.get('gate1_receipt'), 'GATE1 PASS a=b');
    assert.match(proof?.get('drawing') ?? '', /^docs\/x/);
    assert.equal(proof?.has('approved_drawing_sha'), false);
    assert.equal(readProof('## Build\n\n- drawing: docs/x\n'), null);
  });

  test('legacy fields must describe passing checks', () => {
    for (const [projection, controls] of [['no', 'yes'], ['4/4', '2/3'], ['3/4', 'yes'], ['failed', 'no']]) {
      const report = check(brief((proof) => {
        proof.gate1_receipt = undefined;
        proof.projection_passed = projection;
        proof.negative_controls_3_of_3 = controls;
      }));
      assertFail(report, 'proof', /projection|controls/);
      assert.equal(report.facts.receipt, BLOCKED);
    }
  });

  test('a legacy brief cannot pass without a drawing to replay', () => {
    const report = check(brief(() => {}, {
      render: (proof) => [
        `- **Approved drawing commit SHA:** \`${proof.approved_drawing_sha}\``,
        `- **Human approval reference:** ${proof.human_approval_ref}`,
        '- **Keep-or-drop table approved:** Yes',
        '- **Base projection passed:** yes',
        '- **Negative controls passed (3/3):** yes',
      ],
    }));
    assertFail(report, 'proof', /drawing is empty/);
    assert.equal(report.facts.receipt, BLOCKED);
  });
});
