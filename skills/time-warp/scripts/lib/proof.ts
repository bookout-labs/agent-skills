// The builder's half of the two-key check. A dispatch names the approved drawing commit and carries the
// Gate 1 receipt. This reruns the base projection from that commit, so the builder trusts Git, not the brief.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProbes, treeDigest } from './gate1.ts';
import { isAncestor, openDrawing, realPath, repoRoot, resolveCommit, SHA } from './git.ts';
import type { Drawing } from './git.ts';
import { fields, isBlank, section, unfilled } from './markdown.ts';
import { listed, plural, Report, UsageError } from './report.ts';

export const BLOCKED = 'BLOCKED: Gate 1 unverified';

export interface ProofFacts {
  approved_drawing_sha: string | null;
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
  return new Map([...fields(block.body)].map(([label, value]) => [ALIASES[label] ?? label, value.replace(/^`|`$/g, '').trim()]));
}

const receiptField = (receipt: string, key: string): string | null => receipt.match(new RegExp(`\\b${key}=(\\S+)`))?.[1] ?? null;

function planBase(drawing: Drawing): string | null {
  try {
    const base: unknown = JSON.parse(drawing.text('plan.json') ?? 'null')?.base;
    return typeof base === 'string' && SHA.test(base) ? base : null;
  } catch {
    return null;
  }
}

export function checkProof(file: string, { repo }: { repo?: string } = {}): Report<ProofFacts> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`No brief at ${file}.`);
  }
  const report = new Report<ProofFacts>('check-proof', file, { approved_drawing_sha: null, receipt: BLOCKED });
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

  sha = proof.get('approved_drawing_sha')?.match(/[0-9a-f]{40}/)?.[0] ?? null;
  report.facts.approved_drawing_sha = sha;
  if (!sha) report.fail('proof', 'approved_drawing_sha must be the full 40-hex commit');
  if (isBlank(proof.get('human_approval_ref'))) report.fail('proof', 'human_approval_ref is empty: quote the owner\'s approval and say where and when');
  if (!/^\W*yes\b/i.test(proof.get('keep_or_drop_approved') ?? '')) report.fail('proof', 'keep_or_drop_approved must start with yes and name the approval');
  const receipt = isBlank(proof.get('gate1_receipt')) ? '' : proof.get('gate1_receipt') ?? '';
  const legacy = !receipt && !isBlank(proof.get('projection_passed')) && !isBlank(proof.get('negative_controls_3_of_3'));
  if (!receipt && !legacy) report.fail('proof', 'gate1_receipt is empty: paste the GATE1 PASS line from `check-gate1 --at <approved commit>`');
  if (receipt) {
    if (!/^GATE1 PASS\b/.test(receipt)) report.fail('proof', 'gate1_receipt is not a GATE1 PASS line');
    if (receiptField(receipt, 'controls') !== '3/3') report.fail('proof', 'gate1_receipt does not show controls=3/3');
    if (sha && receiptField(receipt, 'drawing') !== sha.slice(0, 12)) {
      report.fail('proof', 'gate1_receipt was not taken from the approved commit: rerun `check-gate1 --at <approved commit>`');
    }
    if (!isBlank(proof.get('board')) && !receiptField(receipt, 'board')) {
      report.fail('proof', 'gate1_receipt does not show board=<port>: rerun `check-gate1 --at <approved commit> --board <board-dir>` after opening the board in preview');
    }
  }
  if (!sha) return finish();

  const root = repoRoot(realPath(repo ?? process.cwd()));
  if (!root) {
    report.fail('checkout', 'not inside a Git checkout, so the approved commit cannot be verified');
    return finish();
  }
  if (!resolveCommit(root, sha)) report.fail('checkout', `approved commit ${sha.slice(0, 12)} is not in this checkout`);
  else if (!isAncestor(root, sha, 'HEAD')) report.fail('checkout', `approved commit ${sha.slice(0, 12)} is not an ancestor of HEAD`);
  else report.ok('checkout', `approved drawing ${sha.slice(0, 12)} is an ancestor of HEAD`);
  if (!report.passed) return finish();

  const named = proof.get('drawing');
  if (isBlank(named) || !named) {
    if (legacy) report.note('projection', 'the brief names no drawing folder, so the base projection was not rerun');
    else report.fail('proof', 'drawing is empty: name the drawing folder, relative to the checkout');
    return finish();
  }
  let drawing: Drawing;
  try {
    drawing = openDrawing(join(root, named.replace(/\s.*$/, '').replace(/\/$/, '')), sha);
  } catch (error) {
    report.fail('projection', error instanceof Error ? error.message : String(error));
    return finish();
  }
  const result = checkProbes(drawing, report, { base: planBase(drawing), repos: new Map([['*', root]]) });
  if (!result) report.fail('projection', 'the approved drawing has no runnable probe table');
  if (receipt && result) {
    const tree = treeDigest(drawing);
    if (receiptField(receipt, 'tree') !== tree) report.fail('proof', `gate1_receipt names tree ${receiptField(receipt, 'tree')}, the approved commit holds ${tree}`);
    if (receiptField(receipt, 'probes') !== String(result.probes)) report.fail('proof', `gate1_receipt names ${receiptField(receipt, 'probes')} probes, the approved commit holds ${result.probes}`);
  }
  return finish();
}
