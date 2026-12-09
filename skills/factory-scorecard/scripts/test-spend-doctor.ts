#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { doctor, fixtureApi, line } from './factory-doctor.ts';
import { receiptStatus } from './generate-scorecard.mjs';
import { baseModel, priceRow, spendLedger, workOf } from './spend-ledger.ts';

const here = dirname(fileURLToPath(import.meta.url));
// Synthetic agent-tools settings: doctor() reads appSlug from here, never from the user's private config.
const settingsDir = mkdtempSync(join(tmpdir(), 'doctor-settings-'));
process.env.AGENT_TOOLS_CONFIG = join(settingsDir, 'agent-tools.json');
writeFileSync(process.env.AGENT_TOOLS_CONFIG, JSON.stringify({ appSlug: 'example-bot' }));
const node = process.execPath;
const root = mkdtempSync(join(tmpdir(), 'spend-doctor-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

const now = Date.parse('2030-01-13T22:00:00Z');
const inWindow = '2030-01-10T12:00:00.000Z';
const old = '2029-12-01T12:00:00.000Z';
const rates = join(root, 'rates.json');
writeFileSync(rates, JSON.stringify({ models: {
  'claude-opus-5-5': { input: 4, cache_read: 0.2, cache_creation: 5, cache_creation_1h: 8, output: 20 },
  'gpt-6.2-sol': { input: 2, cache_read: 0.1, cache_creation: 2.5, output: 10 },
  'claude-haiku-5-5': { input: 0.1, cache_read: 0.01, cache_creation: 0.125, output: 0.5, above_prompt_tokens: 100000,
    long: { input: 0.5, cache_read: 0.05, cache_creation: 0.625, output: 2.5 } },
  'gpt-6.2-astra': null,
} }));

const jsonl = (path, rows) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n');
  utimesSync(path, new Date(inWindow), new Date(inWindow));
};
const claudeReply = (id, usage, extra = {}) => ({
  type: 'assistant', timestamp: inWindow, requestId: `req_${id}`, uuid: `${id}-${Math.random()}`,
  gitBranch: '2031-spend-ledger', cwd: '/w/tools/2031-spend-ledger',
  message: { id, model: 'claude-opus-5-5', usage }, ...extra,
});
const claudeUsage = (output, oneHour = 0) => ({
  input_tokens: 1000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2000 + oneHour,
  cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: oneHour }, output_tokens: output,
});
const codexRecord = (responseId, usage, model = 'gpt-6.2-sol', timestamp = inWindow) => ({
  timestamp, type: 'token_usage_record', payload: { response_id: responseId, model, usage },
});
const openaiUsage = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output });
const tokenCount = (total, timestamp = inWindow) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: total } } });

function sessions(name) {
  const dir = join(root, name);
  const claude = join(dir, 'claude');
  const codex = join(dir, 'codex');
  // One reply streamed as three content-block lines (output grows), then copied into a resumed session.
  jsonl(join(claude, 'proj-a', 's1.jsonl'), [
    { type: 'user', timestamp: inWindow, message: { content: 'private text never read' } },
    claudeReply('msg_1', claudeUsage(10, 3000)),
    claudeReply('msg_1', claudeUsage(250, 3000)),
    claudeReply('msg_1', claudeUsage(250, 3000)),
    claudeReply('msg_old', claudeUsage(999), { timestamp: old }),
    claudeReply('msg_syn', claudeUsage(5), { message: { id: 'msg_syn', model: '<synthetic>', usage: claudeUsage(5) } }),
    '{"type":"assistant","usage": truncated',
  ]);
  jsonl(join(claude, 'proj-b', 's2', 'subagents', 'agent-1.jsonl'), [
    claudeReply('msg_1', claudeUsage(250, 3000)),
    claudeReply('msg_2', claudeUsage(100), { gitBranch: 'main', cwd: '/w/app' }),
  ]);
  const meta = { type: 'session_meta', payload: { cwd: '/w/engine/2483-fix-ci', git: { branch: '2483-fix-ci' } } };
  // Per-response records, with a forked session that replays the first response.
  jsonl(join(codex, '2030', '01', '10', 'rollout-a.jsonl'), [
    meta, { type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    codexRecord('resp_1', openaiUsage(100_000, 80_000, 2_000)), tokenCount(openaiUsage(100_000, 80_000, 2_000)),
    codexRecord('resp_2', openaiUsage(50_000, 40_000, 1_000)), tokenCount(openaiUsage(150_000, 120_000, 3_000)),
    codexRecord('resp_3', openaiUsage(30_000, 0, 500), 'gpt-6.2-astra'),
  ]);
  jsonl(join(codex, '2030', '01', '11', 'rollout-fork.jsonl'), [meta, codexRecord('resp_1', openaiUsage(100_000, 80_000, 2_000))]);
  // Older file with cumulative totals only; repeated totals must not count twice.
  jsonl(join(codex, '2030', '01', '12', 'rollout-old.jsonl'), [
    { type: 'session_meta', payload: { cwd: '/w/other', git: { branch: 'main' } } },
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol-high' } },
    tokenCount(openaiUsage(10_000, 0, 100)), tokenCount(openaiUsage(10_000, 0, 100)), tokenCount(openaiUsage(30_000, 5_000, 300)),
  ]);
  // A file untouched for months is skipped by mtime even though its row is in the window.
  const stale = join(codex, '2029', 'rollout-stale.jsonl');
  jsonl(stale, [codexRecord('resp_stale', openaiUsage(1e9, 0, 1e9))]);
  utimesSync(stale, new Date(old), new Date(old));
  return { claude, codex };
}

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

test('Claude replies dedupe on message id across lines and files; window, synthetic and junk lines skipped', async () => {
  const { claude } = sessions('claude-only');
  const ledger = await spendLedger({ claudeDir: claude, now, ratesPath: rates });
  const opus = ledger.byModel.find(m => m.model === 'claude-opus-5-5');
  assert.equal(opus.replies, 2);
  assert.deepEqual(opus.tokens, { input: 2000, cache_read: 20_000, cache_creation: 4000, cache_creation_1h: 3000, output: 350 });
  // msg_1: 1000*4 + 10000*.2 + 2000*5 + 3000*8 + 250*20 ; msg_2: 1000*4 + 10000*.2 + 2000*5 + 100*20
  close(ledger.totalUsd, (4000 + 2000 + 10_000 + 24_000 + 5000 + 4000 + 2000 + 10_000 + 2000) / 1e6);
  assert.deepEqual(ledger.byWork.map(w => w.work), ['#2031', 'main']);
  assert.equal(ledger.complete, true);
});

test('Codex records dedupe on response id, totals-only files use deltas, cached input is not double priced', async () => {
  const { codex } = sessions('codex-only');
  const ledger = await spendLedger({ codexDir: codex, now, ratesPath: rates, mergedPrs: 4 });
  const sol = ledger.byModel.find(m => m.model === 'gpt-6.2-sol');
  assert.equal(sol.replies, 4);
  assert.deepEqual(sol.tokens, { input: 30_000 + 25_000, cache_read: 120_000 + 5_000, cache_creation: 0, cache_creation_1h: 0, output: 3_300 });
  close(sol.usd, (55_000 * 2 + 125_000 * 0.1 + 3_300 * 10) / 1e6);
  assert.equal(ledger.bySource.codex.replies, 5);
  assert.deepEqual(ledger.byWork.map(w => w.work), ['#2483', 'main']);
  close(ledger.perMergedPr.usdPerPr, Math.round(ledger.totalUsd / 4 * 1e4) / 1e4);
});

test('a null or missing price stays "unpriced" with raw tokens and is excluded from dollars, never $0', async () => {
  const { codex, claude } = sessions('unpriced');
  jsonl(join(claude, 'proj-c', 's3.jsonl'), [claudeReply('msg_x', claudeUsage(1), { message: { id: 'msg_x', model: 'claude-mystery-9', usage: claudeUsage(1) } })]);
  const ledger = await spendLedger({ codexDir: codex, claudeDir: claude, now, ratesPath: rates });
  assert.equal(ledger.complete, false);
  assert.deepEqual(ledger.unpricedModels.map(m => [m.model, m.source, m.usd]).sort(),
    [['claude-mystery-9', 'claude', 'unpriced'], ['gpt-6.2-astra', 'codex', 'unpriced']]);
  const astra = ledger.byModel.find(m => m.model === 'gpt-6.2-astra');
  assert.equal(astra.usd, 'unpriced');
  assert.equal(astra.tokens.input, 30_000);
  assert.equal(ledger.bySource.codex.unpricedTokens, 30_500);
  assert.ok(ledger.byModel.every(m => m.usd !== 0));
});

test('model names normalize, long-prompt tiers apply and work ties to issue branches', () => {
  assert.equal(baseModel('openai/GPT-6.2-Sol-xhigh'), 'gpt-6.2-sol');
  assert.equal(baseModel('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  const table = JSON.parse(readFileSync(rates, 'utf8')).models;
  const short = { input: 50_000, cache_read: 0, cache_creation: 0, cache_creation_1h: 0, output: 1_000_000 };
  close(priceRow(table, 'claude-haiku-5-5', short), (50_000 * 0.1 + 1e6 * 0.5) / 1e6);
  close(priceRow(table, 'claude-haiku-5-5', { ...short, cache_read: 60_000 }), (50_000 * 0.5 + 60_000 * 0.05 + 1e6 * 2.5) / 1e6);
  assert.equal(priceRow(table, 'gpt-6.2-astra', short), null);
  assert.equal(priceRow(table, 'nobody', short), null);
  assert.equal(workOf('t3/512-make-it', '/x'), '#512');
  assert.equal(workOf(undefined, '/tmp/fake-home/.local/state/foreman/runs/o/r/147-e7e95d'), '#147');
  assert.equal(workOf('HEAD', '/w/app'), 'app');
});

test('spend-ledger CLI prints JSON and a concise summary from overridden directories', () => {
  const { claude, codex } = sessions('cli');
  const args = [join(here, 'spend-ledger.ts'), '--claude-dir', claude, '--codex-dir', codex, '--rates', rates,
    '--now', '2030-01-13T22:00:00Z', '--days', '7', '--merged-prs', '2'];
  const json = spawnSync(node, [...args, '--json'], { encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  const data = JSON.parse(json.stdout);
  assert.equal(data.perMergedPr.mergedPrs, 2);
  assert.ok(data.totalUsd > 0);
  const text = spawnSync(node, args, { encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Spend 2030-01-06 to 2030-01-13: \$\d+\.\d\d priced \+ unpriced tokens \(gpt-6\.2-astra\)/);
  assert.match(text.stdout, /gpt-6\.2-astra \(codex\): unpriced/);
  assert.match(text.stdout, /per merged PR: \$/);
  const bad = spawnSync(node, [...args, '--rates', join(root, 'missing.json')], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
});

const R = 'sample-org/sample-app';
function doctorFixture(overrides = {}) {
  return {
    [`repos/${R}/rulesets`]: [{ id: 7, name: 'protect-main' }],
    [`repos/${R}/rulesets/7`]: {
      enforcement: 'active', bypass_actors: [],
      rules: [
        { type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: true } },
        { type: 'merge_queue', parameters: {} },
        { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'check' }] } },
      ],
    },
    [`repos/${R}`]: { security_and_analysis: {
      secret_scanning: { status: 'enabled' }, secret_scanning_push_protection: { status: 'enabled' }, dependabot_security_updates: { status: 'enabled' },
    } },
    [`repos/${R}/code-scanning/default-setup`]: { state: 'configured' },
    [`repos/${R}/automated-security-fixes`]: { enabled: true },
    'orgs/sample-org/installations': { installations: [{ id: 9, app_slug: 'example-bot', repository_selection: 'all' }] },
    [`repos/${R}/actions/variables?per_page=100`]: { variables: [{ name: 'OTHER' }] },
    ...overrides,
  };
}

test('factory-doctor passes a fully configured repository', () => {
  const report = doctor(R, { api: fixtureApi(doctorFixture()), appAccess: () => null });
  assert.equal(report.ok, true);
  assert.equal(report.checks.length, 14);
  assert.ok(report.checks.every(c => c.status === 'PASS'), JSON.stringify(report.checks));
});

test('factory-doctor names each drifted setting with its exact fix', () => {
  const fixture = doctorFixture({
    [`repos/${R}/rulesets/7`]: {
      enforcement: 'evaluate', bypass_actors: [{ actor_type: 'OrganizationAdmin', actor_id: null, bypass_mode: 'always' }],
      rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: false } }],
    },
    [`repos/${R}`]: { security_and_analysis: { secret_scanning: { status: 'disabled' } } },
    [`repos/${R}/code-scanning/default-setup`]: { __error: 'HTTP 404' },
    [`repos/${R}/automated-security-fixes`]: { enabled: false },
    'orgs/sample-org/installations': { installations: [{ id: 9, app_slug: 'example-bot', repository_selection: 'selected' }] },
    [`repos/${R}/actions/variables?per_page=100`]: { variables: [{ name: 'FOREMAN_CHECK' }, { name: 'FOREMAN_PREFLIGHT' }] },
  });
  const report = doctor(R, { api: fixtureApi(fixture), appAccess: () => false });
  const lines = report.checks.map(line);
  assert.equal(report.ok, false);
  assert.equal(report.failures, 12);
  assert.ok(lines.includes(`FAIL ruleset protect-main enforcement active -> gh api -X PUT repos/${R}/rulesets/7 -f enforcement=active`));
  assert.ok(lines.some(l => l.startsWith('FAIL required approving reviews >= 1 (now 0) -> set pull_request.parameters.required_approving_review_count to 1')));
  assert.ok(lines.some(l => l.startsWith('WARN admin bypass active (always) -> remove the OrganizationAdmin')));
  assert.ok(lines.includes(`FAIL secret scanning enabled -> gh api -X PATCH repos/${R} --input - <<<'{"security_and_analysis":{"secret_scanning":{"status":"enabled"}}}'`));
  assert.ok(lines.includes(`FAIL CodeQL default setup configured (now HTTP 404) -> gh api -X PATCH repos/${R}/code-scanning/default-setup -f state=configured`));
  assert.ok(lines.includes(`FAIL Dependabot security updates enabled -> gh api -X PUT repos/${R}/automated-security-fixes`));
  assert.ok(lines.some(l => l.startsWith(`FAIL GitHub App example-bot can reach ${R} -> add ${R} to the selected repositories`)));
  assert.ok(lines.includes(`FAIL leftover FOREMAN_* variables: FOREMAN_CHECK, FOREMAN_PREFLIGHT -> gh variable delete FOREMAN_CHECK --repo ${R} && gh variable delete FOREMAN_PREFLIGHT --repo ${R}`));
});

test('factory-doctor reports a missing ruleset and unreadable endpoints without crashing', () => {
  const fixture = doctorFixture({ [`repos/${R}/rulesets`]: [], 'orgs/sample-org/installations': { __error: 'HTTP 403' } });
  const report = doctor(R, { api: fixtureApi(fixture), appAccess: () => null });
  assert.match(line(report.checks[0]), /^FAIL ruleset protect-main exists -> create a branch ruleset/);
  assert.ok(report.checks.some(c => c.status === 'FAIL' && /could not list installations for sample-org \(HTTP 403\)/.test(c.fix)));
});

test('factory-doctor fails extra approval for unattributed changes, which deadlocks merges at one required review', () => {
  const fixture = doctorFixture();
  fixture[`repos/${R}/rulesets/7`].rules[0].parameters.require_extra_approval_for_unattributed_changes = true;
  const report = doctor(R, { api: fixtureApi(fixture), appAccess: () => null });
  assert.equal(report.failures, 1);
  assert.ok(report.checks.map(line).some(l => l.startsWith('FAIL no extra approval for unattributed changes -> '
    + 'set pull_request.parameters.require_extra_approval_for_unattributed_changes to false in ruleset protect-main')));
  fixture[`repos/${R}/rulesets/7`].rules[0].parameters.require_extra_approval_for_unattributed_changes = false;
  assert.equal(doctor(R, { api: fixtureApi(fixture), appAccess: () => null }).ok, true);
});

test('factory-doctor fails any .mjs script in the orchestration bin directory and skips the check without a listing', () => {
  const api = fixtureApi(doctorFixture());
  const report = doctor(R, { api, appAccess: () => null, binDir: '/bin-x', binFiles: ['weigh.ts', 'old.mjs', 'drain.py', 'a.mjs'] });
  assert.equal(report.failures, 1);
  assert.ok(report.checks.map(line).includes('FAIL .mjs scripts in /bin-x: a.mjs, old.mjs -> convert to .ts per typescript-everywhere.md'));
  const clean = doctor(R, { api, appAccess: () => null, binDir: '/bin-x', binFiles: ['weigh.ts', 'model-rates.json'] });
  assert.ok(clean.checks.map(line).includes('PASS no .mjs scripts in /bin-x'));
  assert.equal(clean.checks.length, 15);
  assert.equal(doctor(R, { api, appAccess: () => null }).checks.length, 14);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'legacy.mjs'), '');
  const fixture = join(root, 'doctor-bin.json');
  writeFileSync(fixture, JSON.stringify(doctorFixture()));
  const cli = spawnSync(node, [join(here, 'factory-doctor.ts'), '--repo', R, '--fixture', fixture, '--bin-dir', bin], { encoding: 'utf8' });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stdout, /FAIL \.mjs scripts in .*: legacy\.mjs -> convert to \.ts per typescript-everywhere\.md/);
});

test('factory-doctor CLI prints one line per check, JSON on request, and exits 2 on failure', () => {
  const pass = join(root, 'doctor-pass.json');
  const fail = join(root, 'doctor-fail.json');
  writeFileSync(pass, JSON.stringify(doctorFixture()));
  writeFileSync(fail, JSON.stringify(doctorFixture({ [`repos/${R}/actions/variables?per_page=100`]: { variables: [{ name: 'FOREMAN_X' }] } })));
  const cli = (fixture, ...extra) => spawnSync(node, [join(here, 'factory-doctor.ts'), '--repo', R, '--fixture', fixture, ...extra], { encoding: 'utf8' });
  const ok = cli(pass);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim().split('\n').length, 14);
  assert.ok(ok.stdout.trim().split('\n').every(l => l.startsWith('PASS ')));
  const bad = cli(fail, '--json');
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).failures, 1);
  assert.equal(spawnSync(node, [join(here, 'factory-doctor.ts'), '--repo', 'not a repo'], { encoding: 'utf8' }).status, 1);
});

const receipt = (builder, reviewer, cross, reason = 'none') =>
  `Approved at abc1234.\n\nReview-Receipt: head=abc1234def builder=${builder} reviewer=${reviewer} cross_family=${cross} reason=${reason}\n`;

test('review receipts are valid only when families and reasons agree', () => {
  const status = (body: string) => receiptStatus({ reviews: [{ state: 'APPROVED', body }] });
  assert.equal(status(receipt('gpt-6.2-sol(codex)', 'claude-opus-5-5(claude)', 'yes')), 'valid');
  assert.equal(status(receipt('claude-opus-5-5(claude)', 'claude-fable-5-2(claude)', 'no', '"no codex free"')), 'valid');
  assert.equal(status(receipt('claude-opus-5-5(claude)', 'claude-fable-5-2(claude)', 'no')), 'malformed');
  assert.equal(status(receipt('gpt-6.2-sol(codex)', 'claude-opus-5-5(claude)', 'no', '"x"')), 'malformed');
  assert.equal(status('Review-Receipt: builder=someone'), 'malformed');
  assert.equal(status('LGTM'), 'missing');
  assert.equal(receiptStatus({ reviews: [] }), 'missing');
  const yes = receipt('gpt-6.2-sol(codex)', 'claude-opus-5-5(claude)', 'yes');
  assert.equal(receiptStatus({ reviews: [{ state: 'DISMISSED', body: yes }] }), 'missing');
  assert.equal(receiptStatus({ reviews: [{ state: 'COMMENTED', body: yes }] }), 'missing');
});

test('scorecard adds spend, receipts, test-strength and settings sections and survives absent sources', () => {
  const { claude, codex } = sessions('scorecard');
  const at = '2030-01-10T16:30:00.000Z';
  const pr = (number, extra) => ({
    number, title: 'Synthetic', url: `https://github.com/${R}/pull/${number}`, createdAt: '2030-01-10T15:00:00.000Z', mergedAt: at,
    reviews: [], statusCheckRollup: [], ...extra,
  });
  const prs = join(root, 'scorecard-prs.json');
  writeFileSync(prs, JSON.stringify([
    pr(1, { reviews: [{ state: 'APPROVED', submittedAt: at, body: receipt('gpt-6.2-sol(codex)', 'claude-opus-5-5(claude)', 'yes') }],
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'test-strength', conclusion: 'NEUTRAL' }] }),
    pr(2, { reviews: [{ state: 'APPROVED', submittedAt: at, body: 'Review-Receipt: broken' }],
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'test-strength', conclusion: 'SUCCESS' }] }),
    pr(3),
  ]));
  const doctorFile = join(root, 'scorecard-doctor.json');
  writeFileSync(doctorFile, JSON.stringify(doctorFixture({ [`repos/${R}/actions/variables?per_page=100`]: { variables: [{ name: 'FOREMAN_X' }] } })));
  const out = join(root, 'scorecard-out');
  const run = extra => spawnSync(node, [join(here, 'generate-scorecard.mjs'), '--out-dir', out, '--now', '2030-01-13T22:00:00Z',
    '--prs-fixture', prs, '--json', ...extra], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });

  const full = run(['--claude-dir', claude, '--codex-dir', codex, '--rates', rates, '--doctor-repos', R, '--doctor-fixture', doctorFile]);
  assert.equal(full.status, 0, full.stderr);
  const data = JSON.parse(full.stdout);
  assert.equal(data.spend.perMergedPr.mergedPrs, 3);
  assert.deepEqual(data.spend.unpricedModels.map(m => m.model), ['gpt-6.2-astra']);
  assert.deepEqual({ ...data.reviewReceipts, lacking: undefined }, { mergedPrs: 3, valid: 1, missing: 1, malformed: 1, lacking: undefined });
  assert.deepEqual(data.testStrength, { mergedPrs: 3, ran: 2, flagged: 1, active: true });
  assert.equal(data.settingsHealth[0].failures, 1);
  const md = readFileSync(join(out, 'scorecard-2030-01-13.md'), 'utf8');
  assert.match(md, /## All-model spend\n\n- \*\*Weekly spend\*\* \$\d+\.\d\d priced \(claude \$[\d.]+, codex \$[\d.]+\)/);
  assert.match(md, /- \*\*Per merged PR\*\* \$\d+\.\d\d across 3 merged PRs/);
  assert.match(md, /- \*\*Unpriced\*\* gpt-6\.2-astra \(codex\) 30,500 tokens; the totals above exclude them/);
  assert.match(md, /- \*\*Valid\*\* 1 of 3 merged PRs · \*\*Missing\*\* 1 · \*\*Malformed\*\* 1/);
  assert.match(md, /- \*\*Ran\*\* on 2 of 3 merged PRs · \*\*Flagged\*\* 1/);
  assert.match(md, /- \*\*sample-org\/sample-app\*\* 13 of 14 pass\n  - FAIL leftover FOREMAN\\_\\\* variables: FOREMAN\\_X -> `gh variable delete FOREMAN_X --repo sample-org\/sample-app`\n/);

  const bare = run(['--rates', join(root, 'missing.json'), '--codex-dir', codex, '--doctor-repos', R, '--doctor-fixture', join(root, 'missing.json')]);
  assert.equal(bare.status, 0, bare.stderr);
  const degraded = JSON.parse(bare.stdout);
  assert.ok(degraded.spend.error);
  assert.ok(degraded.settingsHealth[0].error);
  const offline = JSON.parse(run([]).stdout);
  assert.match(offline.spend.skipped, /offline/);
  assert.deepEqual(offline.settingsHealth, []);
  const plain = readFileSync(join(out, 'scorecard-2030-01-13.md'), 'utf8');
  assert.match(plain, /Not measured: offline run/);
  assert.match(plain, /Not checked: pass --doctor-repos/);
  writeFileSync(prs, JSON.stringify([pr(4)]));
  assert.match(readFileSync(join(out, 'scorecard-2030-01-13.md'), 'utf8'), /Ran/);
  run([]);
  assert.match(readFileSync(join(out, 'scorecard-2030-01-13.md'), 'utf8'), /0 \/ not yet active \(no test-strength check on 1 merged PRs\)/);
});
