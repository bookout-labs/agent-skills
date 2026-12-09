import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { DigestError, buildDigest } from './build-digest.mjs';
import { fillFromPrs, oneLine, parsePrExplanation } from './pr-explanation.ts';

const tmp = mkdtempSync(join(tmpdir(), 'pr-explanation-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const k3 = `Closes #512

## What changed and why

<!-- explain it for Joe -->
The deals list now remembers your **stage** filter after you open a deal and come back,
so you no longer have to [pick it again](https://example.com/x).

Second paragraph is not the changelog.

## How you can check it

\`\`\`sh
Success: this line is inside a fence and must not count
\`\`\`
- **Success:** open \`/deals\`, filter to Under contract, open a deal, press Back: the filter is still on.
- Failure: \`npm test -- deals\` with the fix reverted fails with "expected stage filter".

## How to stop or reverse it

Revert this pull request; nothing else depends on it.

Risk: medium - touches the shared list state used by three pages.
`;

test('K3 body: changelog, success, failure, rollback and risk', () => {
  assert.deepEqual(parsePrExplanation(k3), {
    hasExplanation: true,
    changelog: 'The deals list now remembers your stage filter after you open a deal and come back, so you no longer have to pick it again.',
    success: 'open /deals, filter to Under contract, open a deal, press Back: the filter is still on.',
    failure: 'npm test -- deals with the fix reverted fails with "expected stage filter".',
    rollback: 'Revert this pull request; nothing else depends on it.',
    risk: { level: 'medium', reason: 'touches the shared list state used by three pages.' },
  });
});

test('headings: any level, trailing hashes, case, CRLF; headings inside fences are ignored', () => {
  const body = '```md\n## What changed and why\nfenced decoy\n```\r\n### what changed and why ###\r\nReal line.\r\n**Risk:** HIGH (deletes rows)\r\n';
  const parsed = parsePrExplanation(body);
  assert.equal(parsed.changelog, 'Real line.');
  assert.deepEqual(parsed.risk, { level: 'high', reason: 'deletes rows' });
  assert.equal(parsed.success, null);
  assert.equal(parsed.rollback, null);
});

test('Risk line under the first heading is not mistaken for the changelog', () => {
  const parsed = parsePrExplanation('## What changed and why\n\nRisk: low\n\nAdds a label.\n');
  assert.equal(parsed.changelog, 'Adds a label.');
  assert.deepEqual(parsed.risk, { level: 'low', reason: null });
});

test('older PRs without K3 headings report no explanation', () => {
  for (const body of ['## What changed\nStuff.\n\n## How I checked it\nRan tests.', '', null, '## What changed and why\n\n']) {
    const parsed = parsePrExplanation(body);
    assert.equal(parsed.hasExplanation, false);
    assert.equal(parsed.changelog, null);
    assert.equal(parsed.risk, null);
  }
});

test('oneLine shortens on a word boundary', () => {
  assert.equal(oneLine('short', 160), 'short');
  const long = oneLine('word '.repeat(60).trim(), 40);
  assert.ok(long.length <= 40 && long.endsWith('word…'), long);
});

test('fillFromPrs: fills only missing fields, leaves old PRs and PR-less items untouched', () => {
  const bodies = { 'https://github.com/o/r/pull/1': k3, 'https://github.com/o/r/pull/2': '## What changed\nOld style.' };
  const manifest = { items: [
    { id: 'a', prUrl: 'https://github.com/o/r/pull/1' },
    { id: 'b', prUrl: 'https://github.com/o/r/pull/1', changelog: 'Hand-written line wins.' },
    { id: 'c', prUrl: 'https://github.com/o/r/pull/2', changelog: 'Kept.' },
    { id: 'd', changelog: 'No PR.' },
  ] };
  const filled = fillFromPrs(manifest, (url: string) => bodies[url as keyof typeof bodies]);
  assert.match(filled.items[0].changelog, /^The deals list now remembers/);
  assert.equal(filled.items[0].risk, 'medium: touches the shared list state used by three pages.');
  assert.match(filled.items[0].howToCheck, /^Success: open \/deals.*Failure: npm test/);
  assert.equal(filled.items[0].rollback, 'Revert this pull request; nothing else depends on it.');
  assert.equal(filled.items[1].changelog, 'Hand-written line wins.');
  assert.deepEqual(filled.items[2], manifest.items[2]);
  assert.deepEqual(filled.items[3], manifest.items[3]);
});

function manifestFile(items: unknown[]) {
  const dir = mkdtempSync(join(tmp, 'case-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'digest.json');
  writeFileSync(path, JSON.stringify({ title: 'Wave', deployedAt: '2026-12-09T10:00:00Z', baseUrl: 'https://app.example.com', items }));
  return { path, out: join(dir, 'digest.html') };
}

test('buildDigest --from-prs renders the K3 changelog, risk, check and undo lines', () => {
  const f = manifestFile([{ id: 'deals', title: 'Deals filter', route: '/deals', prUrl: 'https://github.com/o/r/pull/1' }]);
  buildDigest({ manifestPath: f.path, outPath: f.out, fromPrs: true, fetchBody: () => k3 });
  const html = readFileSync(f.out, 'utf8');
  assert.match(html, /<p class="log">The deals list now remembers your stage filter/);
  assert.match(html, /<strong>Risk:<\/strong> medium: touches/);
  assert.match(html, /<strong>Check it:<\/strong> Success: open \/deals/);
  assert.match(html, /<strong>Undo:<\/strong> Revert this pull request/);
});

test('buildDigest --from-prs on an old PR keeps the existing missing-changelog refusal', () => {
  const f = manifestFile([{ id: 'old', title: 'Old', route: '/x', prUrl: 'https://github.com/o/r/pull/2' }]);
  assert.throws(() => buildDigest({ manifestPath: f.path, outPath: f.out, fromPrs: true, fetchBody: () => '## What changed\nOld.' }),
    (error: Error) => error instanceof DigestError && /items\[0\]\.changelog must be a non-empty string/.test(error.message));
  assert.throws(() => buildDigest({ manifestPath: f.path, outPath: f.out, fromPrs: true, fetchBody: () => { throw new Error('gh: not found'); } }),
    (error: Error) => error instanceof DigestError && /cannot read a PR body: gh: not found/.test(error.message));
});

test('without --from-prs no PR body is read', () => {
  const f = manifestFile([{ id: 'x', title: 'X', changelog: 'Line.', route: '/x', prUrl: 'https://github.com/o/r/pull/1' }]);
  buildDigest({ manifestPath: f.path, outPath: f.out, fetchBody: () => { throw new Error('must not be called'); } });
  assert.doesNotMatch(readFileSync(f.out, 'utf8'), /<strong>Risk/);
});
