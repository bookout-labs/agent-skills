// The builder's half of the two-key check. A dispatch names the approved drawing commit and carries the
// Gate 1 receipt. This reruns the base projection from that commit, so the builder trusts Git, not the brief.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProbes, stepIds, treeDigest } from './gate1.ts';
import { drawingChanges, isAncestor, openDrawing, realPath, repoRoot, resolveCommit, SHA } from './git.ts';
import type { Drawing } from './git.ts';
import { fields, isBlank, section, unfilled, withoutFences } from './markdown.ts';
import { checkPlan, isRelativePath } from './plan.ts';
import type { Slice } from './plan.ts';
import { listed, plural, Report, UsageError } from './report.ts';

export const BLOCKED = 'BLOCKED: Gate 1 unverified';

export interface ProofFacts {
  approved_drawing_sha: string | null;
  /** The exact assignment from the approved plan for a slice brief. */
  slice: Slice | null;
  /** The builder's go or stop line. */
  receipt: string;
}

// Labels the earlier slice template used, mapped to the current keys.
const ALIASES: Record<string, string> = {
  approved_drawing_commit_sha: 'approved_drawing_sha',
  approved_drawing_folder: 'drawing',
  human_approval_reference: 'human_approval_ref',
  keep_or_drop_table_approved: 'keep_or_drop_approved',
  base_projection_passed: 'projection_passed',
  negative_controls_passed_3_3: 'negative_controls_3_of_3',
};

export function readProof(text: string): Map<string, string> | null {
  const block = section(text, /^gate 1 proof\b/i);
  if (!block) return null;
  return new Map([...fields(withoutFences(block.body))].map(([label, value]) => [ALIASES[label] ?? label, value.replace(/^`|`$/g, '').trim()]));
}

function receiptField(receipt: string, key: string): string | null {
  const entries = receipt.split(/\s+/).filter((part) => part.startsWith(`${key}=`));
  return entries.length === 1 ? entries[0].slice(key.length + 1) : null;
}

function legacyPassed(value: string, expected: number): boolean {
  if (/^(?:no|not|failed)\b/i.test(value)) return false;
  const ratio = value.match(/\b(\d+)\s*\/\s*(\d+)\b/);
  if (ratio) return Number(ratio[1]) === expected && Number(ratio[2]) === expected;
  return /^(?:yes|pass(?:ed)?)\b/i.test(value);
}

function replay(drawing: Drawing, text: string, proof: Map<string, string>, receipt: string, repos: Map<string, string>, report: Report<ProofFacts>): void {
  const steps = stepIds(drawing.text('flows.md'));
  if (!steps.ids.size || steps.duplicates.length) {
    report.fail('flows', 'the approved drawing needs unique step IDs in flows.md');
    return;
  }
  const plan = checkPlan(drawing, report, steps.ids);
  if (drawing.root && plan.base && !isAncestor(drawing.root, plan.base, 'HEAD')) {
    report.fail('checkout', `plan base ${plan.base.slice(0, 12)} is not an ancestor of HEAD. Start the lane from the approved base.`);
  }
  // Earlier callers passed a standalone proof block. A slice brief also names the work being dispatched.
  const title = withoutFences(text).match(/^ {0,3}#[ \t]+Slice(?: \d+)?[ \t]*·(.*)$/im)?.[1].trim();
  if (title !== undefined) {
    const slice = plan.slices.find((slice) => slice.title === title);
    if (!slice) report.fail('brief', `slice title ${JSON.stringify(title)} does not match a slice in the approved plan.json`);
    else {
      report.facts.slice = slice;
      report.ok('brief', `${slice.lane} · ${slice.steps.join(', ')} · write only ${slice.files.join(', ')}`);
    }
  } else report.note('brief', 'standalone proof only. Use a “# Slice · <title>” heading to verify the assignment against plan.json.');
  if (!report.passed) return;
  const result = checkProbes(drawing, report, { base: plan.base, repos });
  if (!result) {
    report.fail('projection', 'the approved drawing has no runnable probe table');
    return;
  }
  if (!receipt) {
    if (!legacyPassed(proof.get('projection_passed') ?? '', result.probes)) report.fail('proof', `legacy projection must show ${result.probes}/${result.probes} probes passed`);
    if (!legacyPassed(proof.get('negative_controls_3_of_3') ?? '', 3)) report.fail('proof', 'legacy controls must show 3/3 passed');
    return;
  }
  const expected = { base: plan.base?.slice(0, 12), tree: treeDigest(drawing), probes: result.probes, slices: plan.slices.length, lanes: plan.lanes };
  for (const [key, value] of Object.entries(expected)) {
    const actual = receiptField(receipt, key);
    const claim = typeof value === 'number' ? `${actual} ${key}` : `${key} ${actual}`;
    if (actual !== String(value)) report.fail('proof', `gate1_receipt names ${claim}, the approved commit holds ${value}`);
  }
}

export function checkProof(file: string, { repo, repos }: { repo?: string; repos?: Map<string, string> } = {}): Report<ProofFacts> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`No brief at ${file}.`);
  }
  const report = new Report<ProofFacts>('check-proof', file, { approved_drawing_sha: null, slice: null, receipt: BLOCKED });
  let sha: string | null = null;
  const finish = () => {
    if (report.passed && sha) report.facts.receipt = `GATE1 PROOF OK ${sha.slice(0, 12)}`;
    return report;
  };

  const open = unfilled(text);
  if (open.length) report.fail('brief', `${plural(open.length, 'unfilled template slot')} in the brief (${listed(open.map((slot) => slot.slice(0, 40)), 2)})`);
  const proof = readProof(text);
  if (!proof) {
    report.fail('proof', 'no "## Gate 1 Proof" section');
    return finish();
  }

  sha = proof.get('approved_drawing_sha')?.match(SHA)?.[0] ?? null;
  report.facts.approved_drawing_sha = sha;
  if (!sha) report.fail('proof', 'approved_drawing_sha must be the full 40-hex commit');
  if (isBlank(proof.get('human_approval_ref'))) report.fail('proof', 'human_approval_ref is empty: quote the owner\'s approval and say where and when');
  if (!/^\W*yes\b/i.test(proof.get('keep_or_drop_approved') ?? '')) report.fail('proof', 'keep_or_drop_approved must start with yes and name the approval');
  const receipt = isBlank(proof.get('gate1_receipt')) ? '' : proof.get('gate1_receipt') ?? '';
  const legacy = !proof.has('gate1_receipt') && !proof.has('board') && !isBlank(proof.get('projection_passed')) && !isBlank(proof.get('negative_controls_3_of_3'));
  if (!receipt && !legacy) report.fail('proof', 'gate1_receipt is empty: paste the GATE1 PASS line from `check-gate1 --at <approved commit>`');
  if (receipt) {
    if (!/^GATE1 PASS\b/.test(receipt)) report.fail('proof', 'gate1_receipt is not a GATE1 PASS line');
    if (receiptField(receipt, 'controls') !== '3/3') report.fail('proof', 'gate1_receipt does not show controls=3/3');
    if (sha && receiptField(receipt, 'drawing') !== sha.slice(0, 12)) {
      report.fail('proof', 'gate1_receipt was not taken from the approved commit: rerun `check-gate1 --at <approved commit>`');
    }
    const port = receiptField(receipt, 'board');
    if ((!isBlank(proof.get('board')) || port) && (!port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
      report.fail('proof', 'gate1_receipt does not show board=<port>: rerun `check-gate1 --at <approved commit> --board <board-dir>` after opening the board in preview');
    }
  }
  const named = proof.get('drawing')?.replace(/^\.\//, '').replace(/\/$/, '');
  if (!named || isBlank(named)) report.fail('proof', 'drawing is empty: name the drawing folder, relative to the checkout');
  else if (!isRelativePath(named)) report.fail('proof', 'drawing must be a folder relative to the builder checkout');
  if (!sha || !named || !report.passed) return finish();

  const root = repoRoot(realPath(repo ?? process.cwd()));
  if (!root) {
    report.fail('checkout', 'not inside a Git checkout, so the approved commit cannot be verified');
    return finish();
  }
  if (!resolveCommit(root, sha)) report.fail('checkout', `approved commit ${sha.slice(0, 12)} is not in this checkout`);
  else if (!isAncestor(root, sha, 'HEAD')) report.fail('checkout', `approved commit ${sha.slice(0, 12)} is not an ancestor of HEAD`);
  else report.ok('checkout', `approved drawing ${sha.slice(0, 12)} is an ancestor of HEAD`);
  if (!report.passed) return finish();

  let drawing: Drawing;
  try {
    drawing = openDrawing(join(root, named), sha);
    if (drawing.root !== root) {
      report.fail('checkout', 'the drawing must be in the builder checkout');
      return finish();
    }
    const changed = drawingChanges(drawing);
    if (changed.length) report.fail('checkout', `drawing differs from the approved commit in ${listed(changed)}. Reconcile it with the coordinator before editing.`);
  } catch (error) {
    report.fail('projection', error instanceof Error ? error.message : String(error));
    return finish();
  }
  const checkouts = new Map(repos);
  if (!checkouts.has('*')) checkouts.set('*', root);
  if (report.passed) replay(drawing, text, proof, receipt, checkouts, report);
  return finish();
}
