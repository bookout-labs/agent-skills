export const batchKeyOf = batch => String(batch.id ?? batch.issue ?? batch.name);
export const batchKey = batchKeyOf;
const phaseKey = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const reviewKeys = ['review', 'gate3'];
// A legacy guide may store merge notes under id "live". Keep that note key without treating release as a merge.
function legacyDeliveryId(phase) {
  const id = phaseKey(phase.id), gate = phaseKey(phase.gate);
  return (id === 'live' && gate === 'merged') || (id === 'merged' && gate === 'live');
}

export function storyForBatch(batch, guide) {
  const stories = guide?.batchStories;
  if (!stories) return;
  const key = batchKey(batch);
  if (Object.hasOwn(stories, key)) return stories[key];
  if (batch.issue != null && Object.hasOwn(stories, batch.issue)) return stories[batch.issue];
}

export function phaseForGate(gate, guide) {
  const key = phaseKey(gate);
  const phases = guide?.phaseDefinitions ?? [];
  const exact = phases.find(phase => phaseKey(phase.gate) === key);
  if (exact) return exact;
  const alias = phases.find(phase => phaseKey(phase.id) === key);
  if (alias) return legacyDeliveryId(alias) ? { id: `${key}-gate`, gate } : alias;
  if (reviewKeys.includes(key)) return phases.find(isReview) ?? { id: 'review', gate };
  return { id: gate.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-'), gate };
}

const isReview = phase => [phase.id, phase.gate].some(value => reviewKeys.includes(phaseKey(value)));
const isMerge = phase => phaseKey(phase.gate ?? phase.id) === 'merged';

export function gateName(batch, gate) {
  const key = phaseKey(gate);
  const names = Object.keys(batch.gates ?? {});
  return names.find(name => phaseKey(name) === key) ??
    (reviewKeys.includes(key) ? names.find(name => reviewKeys.includes(phaseKey(name))) : undefined);
}

export function gateStatus(batch, gate) {
  const name = gateName(batch, gate);
  if (name !== undefined) return batch.gates[name];
}

// A phase can be named by its gate ("Gate 1") or its id ("plan"); a batch tracks whichever of those it uses.
export function phaseGateName(batch, phase) {
  return gateName(batch, phase.gate ?? phase.id) ?? (legacyDeliveryId(phase) ? undefined : gateName(batch, phase.id));
}

export function phaseGateStatus(batch, phase) {
  const name = phaseGateName(batch, phase);
  if (name !== undefined) return batch.gates[name];
}

export function phaseTasks(batch, phase) {
  const keys = (legacyDeliveryId(phase) ? [phase.gate] : [phase.id, phase.gate]).map(phaseKey).filter(Boolean);
  return (batch.sections ?? []).flatMap(section => (section.tasks ?? []).filter(task => {
    const key = phaseKey(task.phase ?? section.phase);
    return keys.includes(key) || (isReview(phase) && (reviewKeys.includes(key) || (!key && task.status === 'review')));
  }));
}

export function reviewCounts(batch, story, quality = []) {
  const metric = story?.reviewMetric && quality.find(item => item.label === story.reviewMetric);
  return metric || (batch.review_counts ?? story?.reviewCounts);
}

export function phaseActivity(batch, phase, status, story, quality) {
  if (status !== 'done' || liveGateNote(batch, phase)) return { status };
  const open = phaseTasks(batch, phase).filter(task => task.status !== 'done');
  const counts = isReview(phase) ? reviewCounts(batch, story, quality) : null;
  const fixes = counts?.total > 0 && counts.done < counts.total ? counts.total - counts.done : 0;
  const pr = isMerge(phase) ? gateStatus(batch, 'PR') : null;
  if (!open.length && !fixes && pr !== 'pending' && pr !== 'blocked') return { status };

  const inReview = open.filter(task => task.status === 'review').length;
  const otherTasks = open.length - inReview;
  const reasons = [];
  if (inReview) reasons.push(`${inReview} task${inReview === 1 ? '' : 's'} still in review`);
  if (otherTasks) reasons.push(`${otherTasks} phase task${otherTasks === 1 ? '' : 's'} still open`);
  if (fixes) reasons.push(`${fixes} ${fixes === 1 ? 'fix' : 'fixes'} pending recheck`);
  if (pr === 'blocked') reasons.push('pull request blocked');
  if (pr === 'pending') reasons.push('pull request still pending');

  if (pr === 'blocked' || open.some(task => task.status === 'blocked')) status = 'blocked';
  else if (open.some(task => task.status === 'building')) status = 'building';
  else if (open.length || fixes) status = 'review';
  else status = 'pending';
  return { status, reason: reasons.join(', ') };
}


export function gateState(batch, gate, guide, quality) {
  const phase = phaseForGate(gate, guide);
  const story = storyForBatch(batch, guide);
  const status = gateStatus(batch, gate) ?? story?.phaseStatuses?.[phase.id];
  return phaseActivity(batch, phase, status, story, quality).status;
}

const documented = value => typeof value === 'string' && value.trim().length > 0;

export function sliceState(slice) {
  const tasks = slice.tasks ?? [], skills = slice.skills ?? [];
  if (tasks.some(row => row.status === 'blocked') || skills.some(row => row.status === 'blocked')) return 'blocked';
  if (slice.status !== 'done') return slice.status;
  // An explicitly deferred task or historical gap remains pending in the detail. It never counts as verified.
  const open = tasks.filter(row => row.status !== 'done' && !(row.status === 'pending' && documented(row.deferredReason)));
  for (const skill of skills) {
    if (skill.status === 'done' && documented(skill.evidence)) continue;
    if (skill.status === 'pending' && documented(skill.unverifiedReason)) continue;
    open.push(skill);
  }
  if (!open.length) return 'done';
  return open.some(row => row.status === 'building') ? 'building' : 'review';
}

export function batchState(batch, guide, quality) {
  const stages = Object.keys(batch.gates ?? {}).map(gate => gateState(batch, gate, guide, quality));
  for (const section of batch.sections ?? []) for (const task of section.tasks ?? []) stages.push(task.status);
  for (const slice of batch.slices ?? []) stages.push(sliceState(slice));
  if (batch.status != null) stages.push(batch.status);
  if (stages.includes('blocked')) return 'blocked';
  if (batch.progress === 100 && stages.every(status => status === 'done')) return 'done';
  if (stages.includes('review')) return 'review';
  return batch.progress > 0 || stages.includes('building') ? 'building' : 'pending';
}

// Discovered workers are transient observations. Only explicitly tracked, active jobs count toward completion.
const activeJob = worker => worker && !worker.discovered && ['building', 'review', 'blocked'].includes(worker.status);

export function batchProgress(batch, status) {
  const reported = Number.isFinite(batch.progress) ? Math.max(0, batch.progress) : 0;
  return Math.min(status === 'done' ? 100 : 99, reported);
}

export function overallProgress(state, guide) {
  const batches = state.batches ?? [];
  let sum = 0;
  let done = 0;
  for (const batch of batches) {
    const status = batchState(batch, guide, state.quality);
    sum += batchProgress(batch, status);
    if (status === 'done') done++;
  }
  const ceiling = (state.rollout ?? []).some(row => row.status !== 'done') || (state.fleet ?? []).some(activeJob) ? 99 : 100;
  return { percent: batches.length ? Math.min(ceiling, Math.floor(sum / batches.length)) : 0, done, total: batches.length };
}

export function sameCommit(a, b) {
  const sha = /^[a-f0-9]{7,40}$/i;
  if (typeof a !== 'string' || typeof b !== 'string' || !sha.test(a) || !sha.test(b)) return false;
  a = a.toLowerCase();
  b = b.toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

const githubNumber = value => /^[1-9]\d*$/.test(String(value ?? '').replace(/^#/, ''))
  ? Number(String(value).replace(/^#/, '')) : undefined;
const pullUrlKey = value => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?:[/?#].*)?$/i.test(value ?? '')
  ? value.toLowerCase().replace(/[?#].*$/, '').replace(/\/$/, '') : undefined;

function sameIssueRepo(pull, issueUrl) {
  if (!issueUrl) return true;
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\//i.exec(issueUrl)?.[1];
  return Boolean(repo && pull.url?.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/pull/`));
}

function matchPull(pulls, number, url, issueUrl) {
  const key = pullUrlKey(url);
  if (key) return pulls.find(pull => pullUrlKey(pull.url) === key);
  const id = githubNumber(number);
  return id === undefined ? undefined : pulls.find(pull => pull.number === id && sameIssueRepo(pull, issueUrl));
}

export function pullStatus(pull) {
  if (pull.state === 'MERGED') return 'done';
  if (pull.state === 'CLOSED') return 'blocked';
  if (pull.state === 'OPEN') return pull.isDraft || pull.checks?.failed || pull.reviewDecision === 'CHANGES_REQUESTED' ? 'building' : 'review';
}

export function pullCheckText(pull) {
  const { total = 0, pending = 0, failed = 0, passed = 0 } = pull.checks ?? {};
  if (!total) return 'No checks reported';
  return [`${passed}/${total} checks passed`, failed && `${failed} failed`, pending && `${pending} pending`].filter(Boolean).join(' · ');
}

function pullNote(pull) {
  const detail = pull.state === 'MERGED' ? 'Merged' : pull.state === 'CLOSED' ? 'Closed without merging'
    : pull.isDraft ? 'Draft' : pull.reviewDecision === 'CHANGES_REQUESTED' ? 'Changes requested'
      : pull.reviewDecision === 'APPROVED' ? 'Approved' : 'Open for review';
  return `PR #${pull.number} · ${detail} · ${pullCheckText(pull)}`;
}

export function liveGateNote(batch, phase) {
  return batch.liveGateNotes?.[phaseGateName(batch, phase)];
}

// Older guides call the merge phase "live". A gate actually named Live requires separate release evidence.
export const mergeGateName = batch => Object.keys(batch.gates ?? {}).find(name => phaseKey(name) === 'merged');

function overlayBatch(batch, pulls, release, guide, quality) {
  const issue = githubNumber(batch.issue);
  // An explicit pin can fall outside the recent pull list. Never replace it with a different closing PR.
  const closing = issue === undefined || batch.pr != null || batch.pr_url ? [] : pulls.filter(pull =>
    sameIssueRepo(pull, batch.issue_url) && pull.closingIssuesReferences?.some(reference => reference.number === issue));
  const pull = matchPull(pulls, batch.pr, batch.pr_url, batch.issue_url) ??
    closing.find(row => row.state === 'MERGED') ?? closing.find(row => row.state === 'OPEN');
  const merged = pull?.state === 'MERGED';
  const deployed = release?.ok && (sameCommit(release.commit, batch.head) ||
    (merged && [pull.mergeCommit, pull.headRefOid].some(commit => sameCommit(release.commit, commit))));
  if (!pull && !deployed) return batch;

  const next = { ...batch, gates: { ...batch.gates }, liveGateNotes: {} };
  if (deployed) next.liveDeployment = { at: release.deployedAt, stale: release.stale };
  if (!pull) return next;

  next.pr = pull.number;
  next.pr_url = pull.url;
  next.livePull = { note: pullNote(pull), status: pullStatus(pull) };
  const pr = gateName(batch, 'PR');
  const merge = mergeGateName(batch);
  let advanced = 0;
  function setGate(name, status, note) {
    if (name === undefined) return;
    if (status === 'done' && gateState(batch, name, guide, quality) !== 'done') advanced++;
    next.gates[name] = status;
    next.liveGateNotes[name] = note;
  }

  if (merged && (pr !== undefined || merge !== undefined)) {
    setGate(pr, 'done', next.livePull.note);
    setGate(merge, 'done', 'Merged on GitHub.');
    const complete = Object.keys(next.gates).every(gate => gateState(next, gate, guide, quality) === 'done') &&
      (next.sections ?? []).every(section => (section.tasks ?? []).every(task => task.status === 'done')) &&
      (next.slices ?? []).every(slice => sliceState(slice) === 'done');
    if (complete && next.status !== 'blocked') {
      next.progress = 100;
      if (next.status) next.status = 'done';
    } else if (advanced && next.progress < 100) {
      next.progress = Math.min(99, next.progress + Math.round(100 * advanced / Object.keys(next.gates).length));
    }
  } else if (['OPEN', 'CLOSED'].includes(pull.state) && ['pending', 'building', 'review'].includes(next.gates[pr])) {
    setGate(pr, next.livePull.status, next.livePull.note);
  }
  return next;
}

export function overlayLiveSync(state, live, guide) {
  if (!live?.enabled) return state;
  const pulls = live.pulls?.ok ? live.pulls.items : [];
  const threads = live.threads?.ok ? live.threads.items : [];
  const workers = state.fleet ?? [];
  const byId = new Map(threads.map(thread => [thread.threadId, thread]));
  const tracked = new Set(workers.map(worker => worker.threadId));
  const fleet = workers.map(worker => {
    const thread = byId.get(worker.threadId);
    const issueUrl = worker.issue_url ?? (/\/issues\//.test(worker.url) ? worker.url : undefined);
    const pull = matchPull(pulls, worker.pr, worker.pr_url ?? worker.url, issueUrl);
    if (!thread && !pull) return worker;
    const status = (pull && pullStatus(pull)) ?? thread?.status ?? worker.status;
    const updatedAt = (pull?.mergedAt || pull?.updatedAt) ?? thread?.updatedAt ?? worker.updatedAt;
    const threadNote = { building: 'Worker is in progress.', done: 'Worker finished.', blocked: 'Worker stopped.', pending: 'Worker is idle.' };
    const lastUpdate = pull ? pullNote(pull) : thread.lastUpdate || threadNote[thread.status];
    return { ...worker, status, updatedAt, lastUpdate, liveModel: thread?.model, explain: { ...worker.explain, now: lastUpdate } };
  });
  for (const thread of threads) {
    if (thread.discovered && !tracked.has(thread.threadId)) {
      const pull = thread.pulls?.at(-1);
      fleet.push({
        ...thread, lane: thread.title, liveModel: thread.model, discovered: true,
        ...(pull ? { pr: pull.number, url: pull.url } : {}),
        lastUpdate: thread.lastUpdate || 'Worker is in progress.',
      });
    }
  }
  return { ...state, batches: (state.batches ?? []).map(batch => overlayBatch(batch, pulls, live.release, guide, state.quality)), fleet };
}

const timed = seconds => Number.isFinite(seconds) && seconds > 0;

export function resolveBatchTiming(batch, ciList = []) {
  if (timed(batch.seconds)) return { seconds: batch.seconds, label: batch.tests ?? '', note: '' };

  const key = batchKeyOf(batch);
  const issue = String(batch.issue ?? '');
  const mentionsIssue = /^\d+$/.test(issue) ? new RegExp(`#${issue}(?!\\w)`) : null;
  const runs = ciList.filter(run => timed(run.seconds));
  // An explicit batch link takes precedence. Within each group the first listed run wins.
  const run = runs.find(row => row.batch != null && String(row.batch) === key) ??
    runs.find(row => row.batch == null && mentionsIssue?.test(`${row.label ?? ''} ${row.note ?? ''}`));
  return { seconds: run?.seconds ?? null, label: run?.label ?? '', note: run?.note ?? '' };
}

export function formatCacheRate(raw, unit) {
  if (raw == null || raw === '') return '—';
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return '—';
  const ratio = unit === 'ratio' || (unit == null && value > 0 && value < 1);
  const percent = Math.min(100, ratio ? value * 100 : value);
  return `${Math.round(percent * 100) / 100}%`;
}

export const blueprintSlug = /^[a-z0-9][a-z0-9_-]*$/i;

export function hasBlueprintThemeBridge(html) {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].some(([, script]) =>
    script.includes('foreman-ready') && script.includes('foreman-live') && script.includes('postMessage') &&
    script.includes('addEventListener') && /\.origin\b/.test(script));
}

// An ETA is an ISO-8601 date and time with an explicit timezone; Date.parse alone accepts prose and rolls over invalid dates like Feb 30.
const isoTime = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/;
export function isIsoTime(value) {
  if (typeof value !== 'string') return false;
  const match = isoTime.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] == null ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}
export const isEtaValue = value => value == null || value === '' || isIsoTime(value);

// The same few shapes render every row of the board. Building an Intl formatter for every timestamp dominates large boards.
const dateFormats = new Map();
function dateFormat(timeZone, fields) {
  const key = JSON.stringify([timeZone, fields]);
  if (!dateFormats.has(key)) {
    if (dateFormats.size >= 32) dateFormats.clear();
    dateFormats.set(key, new Intl.DateTimeFormat('en-US', { timeZone, ...fields }));
  }
  return dateFormats.get(key);
}

const clockFields = { hour: 'numeric', minute: '2-digit' };
const shortDate = sameYear => ({ month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
function calendarDay(time, timeZone) {
  const fields = dateFormat(timeZone, { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(time);
  const part = type => fields.find(field => field.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

// Owner-facing ETA in the viewer's zone: time only today, month and day this year, the year otherwise.
export function formatEta(value, { finished = false, now = new Date(), timeZone } = {}) {
  if (finished || !isIsoTime(value)) return;
  const at = new Date(value);
  const day = calendarDay(at, timeZone), today = calendarDay(timeOf(now), timeZone);
  const fields = day === today ? {} : shortDate(day.slice(0, 4) === today.slice(0, 4));
  const text = dateFormat(timeZone, { ...fields, ...clockFields }).format(at);
  const full = dateFormat(timeZone, { dateStyle: 'full', timeStyle: 'short' }).format(at);
  return { iso: value, text: `Est. ${plainSpaces(text)}`, title: `Estimated completion: ${plainSpaces(full)}` };
}

// A clock time alone reads as "today", so anything older carries its day: "2:25 AM", "Yesterday 2:25 AM", "Dec 7, 2:25 AM".
const plainSpaces = words => words.replace(/[  ]/g, ' ');
const timeOf = value => value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
export function formatStamp(value, { now = Date.now(), timeZone } = {}) {
  const at = timeOf(value);
  const current = timeOf(now);
  if (!Number.isFinite(at) || !Number.isFinite(current)) return '';
  const day = calendarDay(at, timeZone), today = calendarDay(current, timeZone);
  const clock = plainSpaces(dateFormat(timeZone, clockFields).format(at));
  if (day === today) return clock;
  // Noon-anchored so a daylight-saving change cannot skip or repeat a calendar day.
  const noon = Date.parse(today + 'T12:00:00Z');
  if (day === new Date(noon - 86_400_000).toISOString().slice(0, 10)) return `Yesterday ${clock}`;
  const date = dateFormat(timeZone, shortDate(day.slice(0, 4) === today.slice(0, 4))).format(at);
  return `${plainSpaces(date)}, ${clock}`;
}

// "just now", "12m ago", "3h ago", "2d ago"; a future time reads "in 3h".
export function formatAge(value, now = Date.now()) {
  const ms = timeOf(now) - timeOf(value);
  if (!Number.isFinite(ms)) return '';
  const span = Math.abs(ms);
  const size = span < 60_000 ? '' : span < 3_600_000 ? `${Math.floor(span / 60_000)}m`
    : span < 172_800_000 ? `${Math.floor(span / 3_600_000)}h` : `${Math.floor(span / 86_400_000)}d`;
  if (!size) return 'just now';
  return ms < 0 ? `in ${size}` : `${size} ago`;
}

const statusWords = { blocked: 'blocked', building: 'building', review: 'in review', pending: 'not started' };
const countWords = (count, one, many = one + 's') => `${count} ${count === 1 ? one : many}`;
const batchTitle = batch => String(batch.label ?? batch.name ?? batchKey(batch));

// Why the wheel is not at 100%: every unfinished workstream and rollout step, with one line that says so.
export function progressGaps(state, guide) {
  const batches = (state.batches ?? []).map(batch => ({ key: batchKey(batch), title: batchTitle(batch), status: batchState(batch, guide, state.quality) }))
    .filter(entry => entry.status !== 'done');
  const rollout = (state.rollout ?? []).filter(row => row?.status !== 'done')
    .map(row => ({ title: String(row.label ?? 'Rollout step'), status: Object.hasOwn(statusWords, row.status) ? row.status : 'pending' }));
  // Jobs normally belong to workstreams. Surface them separately if they alone keep the wheel below 100.
  const workers = batches.length || rollout.length ? [] : (state.fleet ?? []).filter(activeJob)
    .map(worker => ({ title: String(worker.lane ?? worker.title ?? 'Worker'), status: worker.status }));
  const parts = Object.keys(statusWords).map(status => {
    const count = batches.filter(entry => entry.status === status).length;
    return count ? `${count} ${statusWords[status]}` : '';
  }).filter(Boolean);
  if (rollout.length) parts.push(`${countWords(rollout.length, 'rollout step')} left`);
  if (workers.length) parts.push(`${countWords(workers.length, 'tracked job')} left`);
  const only = batches.length + rollout.length + workers.length === 1 ? (batches[0] ?? rollout[0] ?? workers[0]) : null;
  const summary = only ? `${only.title} · ${rollout.length ? 'rollout step left' : statusWords[only.status]}` : parts.join(' · ');
  return { batches, rollout, workers, summary };
}

function workstreams(state, guide) {
  return (state.batches ?? []).map(batch => ({ batch, key: batchKey(batch), status: batchState(batch, guide, state.quality) }));
}

function derivedHeadline(derived, waiting) {
  const done = derived.filter(row => row.status === 'done').length;
  const pending = derived.filter(row => row.status === 'pending').length;
  const active = derived.length - done - pending;
  const progress = pending === derived.length
    ? `${countWords(pending, 'workstream')} planned. Work has not started.`
    : `${done} of ${countWords(derived.length, 'workstream')} finished.${active ? ` ${active} in flight.` : ''}`;
  return waiting ? `${progress} ${countWords(waiting, 'decision')} waiting on you.` : progress;
}

// The owner readout: the written brief when there is one, otherwise derived from batch status. Active or blocked work the
// written brief leaves out is added and marked, so the top of the board can never say "nothing in flight" over live work.
export function boardReadout(state, guide, derived = workstreams(state, guide)) {
  const authored = state.brief && !state.brief.generated && typeof state.brief === 'object' && !Array.isArray(state.brief) ? state.brief : {};
  const rows = value => Array.isArray(value) ? value.filter(item => item && typeof item.title === 'string' && item.title.trim()) : null;
  const byId = new Map(derived.map(entry => [entry.key, entry]));
  for (const entry of derived) {
    const issue = entry.batch.issue;
    if (issue != null && !byId.has(String(issue))) byId.set(String(issue), entry);
  }
  const find = id => id == null ? undefined : byId.get(String(id)) ?? byId.get(String(id).replace(/^#(?=\d+$)/, ''));
  const linkedRow = item => {
    const linked = find(item.batch);
    return linked ? { ...item, batch: linked.key } : item;
  };
  const active = derived.filter(entry => ['blocked', 'building', 'review'].includes(entry.status));
  const writtenLive = rows(authored.live)?.map(linkedRow);
  const writtenFlight = rows(authored.in_flight);
  const writtenOnYou = rows(authored.on_you)?.map(linkedRow);
  const live = writtenLive ?? derived.filter(entry => entry.status === 'done')
    .map(({ batch, key }) => ({ title: batch.name, note: batch.explain?.now ?? storyForBatch(batch, guide)?.after, batch: key }));
  const flightRow = ({ batch, key, status }) => ({ title: batch.name, note: batch.livePull?.note ?? batch.explain?.now, batch: key, status });
  const flight = (writtenFlight ?? active.map(flightRow)).map(item => {
    const linked = find(item.batch);
    return { ...item, batch: linked?.key ?? item.batch, status: linked?.status ?? item.status, eta: isIsoTime(item.eta) ? item.eta : linked?.batch.eta,
      etaFinished: linked?.status === 'done' };
  });
  const named = new Set(flight.map(item => item.batch));
  const unlisted = writtenFlight ? active.filter(entry => !named.has(entry.key)) : [];
  for (const entry of unlisted) flight.push({ ...flightRow(entry), eta: entry.batch.eta, etaFinished: false, unlisted: true });
  const waiting = (state.needs_owner ?? []).length;
  const headline = typeof authored.headline === 'string' && authored.headline.trim() ? authored.headline.trim()
    : derivedHeadline(derived, waiting);
  return { written: Boolean(writtenLive || writtenFlight || writtenOnYou || authored.headline), liveWritten: Boolean(writtenLive),
    headline, live, flight, onYou: writtenOnYou ?? [], writtenAt: Date.parse(authored.updated_at) > 0 ? authored.updated_at : null };
}

const dayMs = 86_400_000;
// What a reader should distrust, and why. `blocked` and `late` are for the owner; `readout` and `estimate` tell the coordinator
// which command brings the board back in line with the work.
export function boardAttention(state, guide, { now = state.config?.snapshotAt ?? Date.now() } = {}) {
  const current = timeOf(now);
  const items = [];
  const derived = workstreams(state, guide);
  const readout = boardReadout(state, guide, derived);
  const passed = eta => isIsoTime(eta) && Date.parse(eta) < current;
  for (const { batch, key, status } of derived) {
    if (status === 'blocked') items.push({ level: 'blocked', kind: 'batch', batch: key, title: batchTitle(batch), detail: batch.explain?.now ?? '' });
    else if (status !== 'done' && passed(batch.eta)) items.push({ level: 'late', kind: 'batch', batch: key, title: batchTitle(batch),
      detail: `Its estimate passed ${formatAge(batch.eta, current)}.`, fix: `set-gate --batch ${key} … --eta <new time>` });
    if (['building', 'review'].includes(status) && !isIsoTime(batch.eta)) items.push({ level: 'estimate', kind: 'batch', batch: key,
      title: batchTitle(batch), detail: 'Active work has no estimate.', fix: `set-gate --batch ${key} … --eta <time>` });
  }
  for (const row of state.rollout ?? []) {
    if (row?.status === 'blocked') items.push({ level: 'blocked', kind: 'rollout', title: row.label ?? 'Rollout step', detail: row.explain?.now ?? row.note ?? '' });
  }
  for (const worker of state.fleet ?? []) {
    if (!worker || worker.status === 'done' || worker.discovered) continue;
    const title = String(worker.lane ?? worker.title ?? 'Worker');
    if (worker.status === 'blocked') items.push({ level: 'blocked', kind: 'worker', worker: title, title, detail: worker.lastUpdate ?? worker.explain?.now ?? '' });
    else if (passed(worker.eta)) items.push({ level: 'late', kind: 'worker', worker: title, title,
      detail: `Its estimate passed ${formatAge(worker.eta, current)}.`, fix: `set-fleet --match "${title}" --eta <new time>` });
    else if (activeJob(worker) && !isIsoTime(worker.eta)) items.push({ level: 'estimate', kind: 'worker', worker: title, title,
      detail: 'An active job has no estimate.', fix: `set-fleet --match "${title}" --eta <time>` });
  }
  for (const row of readout.flight) {
    if (row.unlisted) items.push({ level: 'readout', kind: 'unlisted', batch: row.batch, title: row.title,
      detail: `It is ${statusWords[row.status]} but the In flight list omits it.`, fix: `set-brief --merge --flight "${row.title} :: where it stands :: ${row.batch}"` });
    else if (row.etaFinished) items.push({ level: 'readout', kind: 'finished', batch: row.batch, title: row.title,
      detail: 'The workstream is finished. Remove it from In flight and confirm the release before calling it live.', fix: `set-brief --merge --drop "${row.title}"` });
  }
  if (readout.writtenAt) {
    const written = Date.parse(readout.writtenAt);
    const since = (state.milestones ?? []).filter(entry => Date.parse(entry?.at) > written).length;
    const unfinished = derived.some(entry => entry.status !== 'done') || (state.rollout ?? []).some(row => row?.status !== 'done') ||
      (state.fleet ?? []).some(activeJob) || readout.flight.length || readout.onYou.length || state.needs_owner?.length;
    if (since) items.push({ level: 'readout', kind: 'behind', title: 'The written readout is behind',
      detail: `${countWords(since, 'update')} logged since it was written.`, fix: 'set-brief --merge --headline …' });
    else if (unfinished && current - written > dayMs) items.push({ level: 'readout', kind: 'old', title: 'The written readout is over a day old',
      detail: `Written ${formatAge(written, current)} while work is still open.`, fix: 'set-brief --merge (re-stamps it if it is still true)' });
  }
  return items;
}

// File leases as the owner reads them: one row per seat and piece of work, not one per file.
export function leaseGroups(leases = []) {
  const groups = new Map();
  for (const lease of leases) {
    if (typeof lease?.glob !== 'string') continue;
    const key = JSON.stringify([lease.seat ?? '', lease.repo ?? '', lease.issue ?? '', lease.note ?? '']);
    const group = groups.get(key) ?? { seat: lease.seat, repo: lease.repo, issue: lease.issue, note: lease.note, globs: [], claimedAt: lease.claimedAt };
    group.globs.push(lease.glob);
    if (Date.parse(lease.claimedAt) < Date.parse(group.claimedAt)) group.claimedAt = lease.claimedAt;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.globs.length - a.globs.length);
}
