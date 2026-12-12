const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const statuses = {
  done: {key:'done', label:'Done', color:'var(--green)', shape:'<path d="M4 8.5 7 11.5 12.5 5.5"/>'},
  building: {key:'building', label:'Building', color:'var(--blue)', shape:'<circle cx="8" cy="8" r="6"/><path d="M8 4.5v3.8l2.5 1.5"/>'},
  review: {key:'review', label:'In review', color:'var(--violet)', shape:'<circle cx="7" cy="7" r="4.5"/><path d="m10.3 10.3 3.2 3.2"/>'},
  blocked: {key:'blocked', label:'Blocked', color:'var(--red)', shape:'<circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11v.2"/>'},
  pending: {key:'pending', label:'Not started', color:'var(--grey)', shape:'<circle cx="8" cy="8" r="6"/>'},
};
const statusInfo = key => Object.hasOwn(statuses,key) ? statuses[key] : statuses.pending;
const uiVersion = 8;
const htmlVersion = Number($('meta[name="dashboard-html-mtime"]').content);
let storagePrefix = $('meta[name="dashboard-storage-prefix"]').content || 'progress_board';
const slugify = value => value.toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'');
function preference(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(storagePrefix + '_' + key);
    localStorage.setItem(storagePrefix + '_' + key,value);
  } catch {}
}
const restored = history.state?.dashboardView;
// The address bar carries the exact view (#tab=runs&sub=batches&batch=2030), so a copied link opens the same place in a fresh browser.
const guideTopicSlugs = {assembly:'workflow', tests:'tests', tracer:'tracer'};
const guideTopicFromSlug = slug => Object.keys(guideTopicSlugs).find(topic => guideTopicSlugs[topic] === slug);
const readLink = () => Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
function linkedLeaf(link) {
  if (link.tab === 'live') return 'overview';
  if (link.tab === 'blueprint') return 'blueprints';
  if (link.tab === 'runs') return ['batches','fleet','timeline'].includes(link.sub) ? link.sub : 'batches';
  if (link.tab === 'guide') return link.sub === 'glossary' ? link.sub : 'how-it-works';
  return null;
}
const link = readLink();
let pendingTab = linkedLeaf(link) ?? restored?.tab ?? preference('tab');
let linkSettled = false;
const savedSections = (() => { try { return JSON.parse(preference('blueprintSections') ?? '{}') ?? {}; } catch { return {}; } })();
const view = {
  tab:'overview',
  timelineBatch:restored?.timelineBatch ?? 'all',
  milestone:restored?.milestone,
  guide:(link.tab === 'guide' && guideTopicFromSlug(link.sub)) || restored?.guide || 'assembly',
  batch:(link.tab === 'runs' && link.batch) || restored?.batch || null,
  batchPhaseSelections:{...restored?.batchPhaseSelections},
  filter:restored?.filter ?? 'all',
  glossaryCategory:restored?.glossaryCategory ?? 'All',
  drawers:new Set(restored?.drawers),
  groupLeaf:{...restored?.groupLeaf},
  liveTab:(link.tab === 'live' && link.sub) || restored?.liveTab || preference('liveTab') || null,
  liveTabChosen:Boolean((link.tab === 'live' && link.sub) || restored?.liveTabChosen || preference('liveTab')),
  traceRow:(link.tab === 'guide' && link.row ? `${link.batch ?? ''}:${link.row}` : restored?.traceRow) || null,
  blueprintSlug:(link.tab === 'blueprint' && link.bp) || null,
  blueprintSections:{...savedSections, ...(link.tab === 'blueprint' && link.bp && link.section ? {[link.bp]:link.section} : {})},
  dagNode:restored?.dagNode ?? null,
  bugBatch:restored?.bugBatch ?? 'All',
  historyBatch:'all',
  openSlices:new Set(restored?.openSlices),
  sliceSkill:{...restored?.sliceSkill},
  glossaryHighlight:null,
  openLeases:new Set(),
  allLeases:false,
};
const explanations = new Map();
const scrollPositions = new Map();
const popover = $('#explain-popover');
const groupTabs = [...document.querySelectorAll('.dashboard-tabs [role=tab]')];
const leafButtons = [...document.querySelectorAll('[data-leaf]')];
// Four views. Each view holds one or more leaf panes; a leaf keeps its original <leaf>-panel id so every renderer still finds it.
const leafGroups = {overview:'live', blueprints:'blueprint', batches:'runs', fleet:'runs', timeline:'runs', 'how-it-works':'guide', glossary:'guide'};
const groupTab = group => groupTabs.find(button => button.dataset.group === group);
function leafAvailable(leaf) {
  const group = leafGroups[leaf];
  if (!group || groupTab(group).hidden) return false;
  const buttons = leafButtons.filter(entry => entry.dataset.leaf === leaf);
  return !buttons.length || buttons.some(button => !button.hidden);
}
function defaultLeaf(group) {
  const remembered = view.groupLeaf[group];
  if (remembered && leafAvailable(remembered)) return remembered;
  return Object.keys(leafGroups).find(leaf => leafGroups[leaf] === group && leafAvailable(leaf)) ?? 'overview';
}
const guideTabs = leafButtons.filter(button => button.dataset.topic);
let blueprintTabs = [], activeBlueprint, guideReady = false;
const glossarySearch = $('#glossary-search');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const narrow = matchMedia('(max-width: 740px)');
let state, snapshot, popoverTrigger, popoverX, boardModel, guideVersion;

function currentTheme() {
  return document.documentElement.dataset.theme ?? (systemTheme.matches ? 'dark' : 'light');
}
function updateThemeButton() {
  const dark = currentTheme() === 'dark';
  const next = dark ? 'Light' : 'Dark';
  const shape = dark
    ? '<circle cx="8" cy="8" r="3"/><path d="M8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.4 1.4m7.2 7.2L13 13M3 13l1.4-1.4m7.2-7.2L13 3"/>'
    : '<path d="M14 9.3A6.1 6.1 0 0 1 6.7 2a6.1 6.1 0 1 0 7.3 7.3Z"/>';
  $('#theme').innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">${shape}</svg><span class="control-label">${next}</span>`;
  $('#theme').setAttribute('aria-label', `Switch to ${next.toLowerCase()} mode`);
}

// Invalidate hidden panes on a data change. Build only the pane the reader opens.
const pendingPanes = new Map();
function showPane(key) {
  if (!state || !pendingPanes.has(key)) return;
  const paint = pendingPanes.get(key);
  pendingPanes.delete(key);
  paint();
}
function showCurrentPane() {
  if (!hydrated()) return;
  if (view.tab === 'overview') showPane(view.liveTab);
  else showPane(view.tab === 'how-it-works' ? view.guide : view.tab);
}
function selectTab(next, persist = true) {
  if (!leafAvailable(next)) next = 'overview';
  hidePopover();
  const previous = $('#'+view.tab+'-panel');
  if (previous && !previous.hidden && next !== view.tab) {
    scrollPositions.set(view.tab,previous.scrollTop);
    if (view.tab === 'batches' && $('.batch-body')) {
      scrollPositions.set('tasks-'+view.batch,$('.batch-body').scrollTop);
    }
  }
  const switched = next !== view.tab;
  view.tab = next;
  if (persist) {
    pendingTab = null;
    preference('tab',next);
  }
  const group = leafGroups[next];
  view.groupLeaf[group] = next;
  for (const button of groupTabs) {
    const selected = !button.hidden && button.dataset.group === group;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
  }
  for (const leaf of Object.keys(leafGroups)) document.getElementById(leaf+'-panel').hidden = leaf !== next;
  markLeafButtons();
  groupTabs.find(button => button.getAttribute('aria-selected') === 'true')?.scrollIntoView({block:'nearest',inline:'nearest'});
  if (next === 'timeline' && state && !pendingPanes.has('timeline')) renderWaterfall();
  showCurrentPane();
  if (next === 'blueprints') {
    selectBlueprint(activeBlueprint);
    postToBlueprint();
  }
  if (switched && scrollPositions.has(next)) $('#'+next+'-panel').scrollTop = scrollPositions.get(next);
  if (switched && next === 'batches' && $('.batch-body') && scrollPositions.has('tasks-'+view.batch)) {
    $('.batch-body').scrollTop = scrollPositions.get('tasks-'+view.batch);
  }
  syncHash();
}
function markLeafButtons() {
  for (const button of leafButtons) {
    const selected = button.dataset.leaf === view.tab && (!button.dataset.topic || button.dataset.topic === view.guide);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
}

const hydrated = () => Boolean(state && guideReady);
function syncTabs() {
  if (pendingTab && leafAvailable(pendingTab)) {
    selectTab(pendingTab);
  } else if (pendingTab && hydrated()) {
    const group = leafGroups[pendingTab];
    selectTab(group && !groupTab(group).hidden ? defaultLeaf(group) : 'overview');
  } else if (!leafAvailable(view.tab)) {
    selectTab('overview', !pendingTab);
  }
  if (!linkSettled && hydrated()) {
    linkSettled = true;
    syncHash();
  }
}

function linkParams() {
  const group = leafGroups[view.tab] ?? 'live';
  const params = new URLSearchParams({tab:group});
  if (group === 'live' && view.liveTab) params.set('sub', view.liveTab);
  if (group === 'runs') {
    params.set('sub', view.tab);
    if (view.tab === 'batches' && view.batch && view.batch !== 'all') params.set('batch', view.batch);
  }
  if (group === 'guide') {
    params.set('sub', view.tab === 'how-it-works' ? guideTopicSlugs[view.guide] ?? view.guide : view.tab);
    if (view.tab === 'how-it-works' && view.guide === 'tracer') {
      const trace = inventory?.batches.find(batch => batch.label === guideView.traceBatch);
      const [rowBatch, rowId] = view.traceRow ? [view.traceRow.slice(0, view.traceRow.lastIndexOf(':')), view.traceRow.slice(view.traceRow.lastIndexOf(':') + 1)] : [];
      const batchParam = trace ? traceKey(trace) : rowBatch;
      if (batchParam) params.set('batch', batchParam);
      if (rowId) params.set('row', rowId);
    }
  }
  if (group === 'blueprint' && activeBlueprint) {
    const slug = activeBlueprint.dataset.blueprint;
    params.set('bp', slug);
    if (view.blueprintSections[slug]) params.set('section', view.blueprintSections[slug]);
  }
  return params;
}
let writtenHash = location.hash;
function syncHash() {
  // Until the first full load settles, keep the incoming link intact instead of overwriting it with defaults.
  if (!linkSettled) return;
  const next = '#' + linkParams().toString();
  if (next === location.hash) return;
  writtenHash = next;
  history.replaceState(history.state, '', next);
}
window.addEventListener('hashchange', () => {
  if (location.hash === writtenHash) return;
  // A pasted link in an open board: reload so every pane restores from the address exactly as a fresh visit would.
  history.replaceState({...history.state, dashboardView:null}, '', location.hash);
  location.reload();
});

function selectBlueprint(button) {
  if (!button) return;
  activeBlueprint = button;
  const slug = button.dataset.blueprint;
  preference('blueprint',slug);
  for (const tab of blueprintTabs) {
    tab.setAttribute('aria-selected',String(tab === button));
    tab.tabIndex = tab === button ? 0 : -1;
  }
  $('#blueprint-embedding').setAttribute('aria-labelledby',button.id);
  const frame = $('#blueprint-frame');
  frame.title = button.textContent.trim() + ' blueprint';
  const path = `/blueprints/${encodeURIComponent(slug)}/index.html`;
  // Each drawing reopens on the section the owner last read in it.
  if ((frame.getAttribute('src') ?? '').split('#')[0] !== path) {
    const section = view.blueprintSections[slug];
    frameReady = false;
    frame.src = path + (section ? '#' + encodeURIComponent(section) : '');
  }
  if (state) syncSliceButton();
  syncHash();
}
function rememberSection(section) {
  const slug = activeBlueprint?.dataset.blueprint;
  if (!slug) return;
  const value = String(section ?? '').replace(/^#/, '');
  if (value) view.blueprintSections[slug] = value;
  else delete view.blueprintSections[slug];
  preference('blueprintSections', JSON.stringify(view.blueprintSections));
  syncHash();
}

function renderConfig(previous) {
  const {projectName, title, storagePrefix: configuredPrefix, blueprints = []} = state.config;
  const heading = title || 'Progress Board';
  document.title = projectName ? `${projectName} · ${heading}` : heading;
  $('#dashboard-title').textContent = heading;
  $('#project-name').textContent = projectName ?? '';
  $('#project-name').hidden = !projectName;

  const prefix = configuredPrefix || slugify(projectName || 'progress_board') || 'progress_board';
  const prefixChanged = prefix !== storagePrefix;
  if (prefixChanged) {
    storagePrefix = prefix;
    pendingTab = preference('tab') ?? 'overview';
    const theme = preference('theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    updateThemeButton();
  }
  if (prefixChanged || JSON.stringify(blueprints) !== JSON.stringify(previous?.config.blueprints)) {
    const slug = (!prefixChanged && activeBlueprint?.dataset.blueprint) || view.blueprintSlug || preference('blueprint');
    $('#blueprint-tabs').innerHTML = blueprints.map(({slug,label}) =>
      `<button type="button" id="blueprint-tab-${esc(slug)}" role="tab" aria-controls="blueprint-embedding" data-blueprint="${esc(slug)}">${esc(label)}</button>`
    ).join('');
    blueprintTabs = [...$('#blueprint-tabs').children];
    bindTabKeys(blueprintTabs,selectBlueprint);
    activeBlueprint = blueprintTabs.find(button => button.dataset.blueprint === slug) ?? blueprintTabs[0];
    $('#tab-blueprints').hidden = !blueprintTabs.length;
    $('#blueprint-tabs').hidden = blueprintTabs.length < 2;
    if (view.tab === 'blueprints' && activeBlueprint) selectBlueprint(activeBlueprint);
    else if (!activeBlueprint) {
      $('#blueprint-frame').removeAttribute('src');
      $('#blueprint-embedding').removeAttribute('aria-labelledby');
    }
  }
  syncTabs();
}

function selectGuide(next) {
  if (!guideTabs.some(button => !button.hidden && button.dataset.topic === next)) {
    next = guideTabs.find(button => !button.hidden)?.dataset.topic ?? next;
  }
  view.guide = next;
  if (view.tab === 'how-it-works') showPane(next);
  for (const button of guideTabs) {
    document.getElementById(button.getAttribute('aria-controls')).hidden = button.hidden || button.dataset.topic !== next;
  }
  markLeafButtons();
  syncHash();
}

function icon(status, decorative = false, size = 15) {
  const {label,color,shape} = statusInfo(status);
  const attrs = decorative ? 'aria-hidden="true"' : `role="img" aria-label="${label}"`;
  return `<svg class="status-icon" width="${size}" height="${size}" viewBox="0 0 16 16" ${attrs} fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${decorative ? '' : `<title>${label}</title>`}${shape}</svg>`;
}
const cloudGlyph = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12.5h7.2a2.8 2.8 0 0 0 .3-5.6 4 4 0 0 0-7.6-.9 3.2 3.2 0 0 0 .1 6.5Z"/></svg>';
// One quiet line of text, "Sol 6.2 · High", instead of stacked superscript badges on every row.
function badge(name, version, effort, cloud) {
  const model = Object.hasOwn(state?.models ?? {}, name) ? state.models[name] : undefined;
  version ??= model?.version;
  effort ??= model?.effort;
  const isCloud = cloud === true;
  const label = `${name}${version ? ` ${version}` : ''}${effort ? `, ${effort} effort` : ''}${isCloud ? ', cloud agent' : ''}`;
  return `<span class="chip model" title="${esc(label)}">${isCloud ? cloudGlyph : ''}<b>${esc(name)}${version ? ` ${esc(version)}` : ''}</b>${effort ? ` · ${esc(effort)}` : ''}</span>`;
}
const glossaryWords = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
function renderGlossary() {
  if (!inventory?.glossary) return;
  for (const button of $('#glossary-categories').children) {
    button.setAttribute('aria-pressed', String(button.dataset.category === view.glossaryCategory));
  }
  const words = glossaryWords(glossarySearch.value);
  const groups = inventory.glossary.flatMap(({category, entries}) => {
    if (view.glossaryCategory !== 'All' && category !== view.glossaryCategory) return [];
    const cards = entries.filter(({term, definition, aliases}) => {
      const searchable = glossaryWords([term, definition, category].concat(aliases ?? []).join(' ')).join(' ');
      return words.every(word => searchable.includes(word));
    }).map(({term, definition}) =>
      `<div class="glossary-card${term === view.glossaryHighlight ? ' hit' : ''}"><dt>${esc(term)}</dt><dd>${esc(definition)}</dd></div>`
    ).join('');
    return cards ? [`<section class="glossary-group"><h2>${esc(category)}</h2><dl class="glossary-grid">${cards}</dl></section>`] : [];
  });
  $('#glossary-entries').innerHTML = groups.join('');
  $('#glossary-message').textContent = 'No matching terms.';
  $('#glossary-message').hidden = groups.length > 0;
}
const labels = {what:'What it does',why:'Why it matters',now:'Right now'};
const hint = '<span class="explain-hint" aria-hidden="true">?</span>';
const explainKey = (parent, name) => parent + '-' + encodeURIComponent(name);
const triggerId = key => 'explain-trigger-' + key;
const drawerId = key => 'explanation-' + key;

function explainAttrs(key, copy) {
  if (!copy) return '';
  explanations.set(key, copy);
  return `id="${esc(triggerId(key))}" data-explain="${esc(key)}"`;
}
function toggleAttrs(key, copy) {
  if (!copy) return 'disabled';
  return `${explainAttrs(key, copy)} aria-controls="${esc(drawerId(key))}" aria-expanded="${view.drawers.has(key)}"`;
}
function explainCopy(copy) {
  return `<dl class="explain-copy">${Object.entries(labels).map(([key,label]) =>
    `<div><dt>${label}</dt><dd>${esc(copy[key])}</dd></div>`
  ).join('')}</dl>`;
}
function glossaryButton(term, copy) {
  const context = copy ? [copy.what, copy.why, copy.now].filter(Boolean).join(' ') : '';
  return `<button type="button" class="glossary-link" data-glossary-term="${esc(term ?? '')}" data-glossary-text="${esc(context)}"${$('#tab-glossary').hidden ? ' hidden' : ''}>What does this mean? Open glossary</button>`;
}
function drawer(key, copy, term = '') {
  if (!copy) return '';
  const hidden = !view.drawers.has(key);
  return `<div class="explain-drawer" id="${esc(drawerId(key))}" ${hidden ? 'hidden' : ''}>${explainCopy(copy)}${glossaryButton(term, copy)}</div>`;
}
function toggleDrawer(trigger) {
  const key = trigger.dataset.explain;
  const panel = document.getElementById(drawerId(key));
  if (!panel) return;
  const open = panel.hidden;
  panel.hidden = !open;
  trigger.setAttribute('aria-expanded', String(open));
  if (open) {
    view.drawers.add(key);
    if (trigger.closest('.batch-header')) panel.parentElement.scrollTop = 0;
  } else view.drawers.delete(key);
}
function hidePopover() {
  popoverTrigger?.removeAttribute('aria-describedby');
  popoverTrigger = undefined;
  popover.hidden = true;
}
function showPopover(trigger, pointerX) {
  const copy = explanations.get(trigger.dataset.explain);
  if (!copy || popoverTrigger === trigger) return;
  hidePopover();
  popoverTrigger = trigger;
  popoverX = pointerX;
  trigger.setAttribute('aria-describedby', popover.id);
  popover.innerHTML = explainCopy(copy);
  positionPopover();
}
function positionPopover() {
  if (!popoverTrigger) return;
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? document.documentElement.clientWidth;
  const height = viewport?.height ?? document.documentElement.clientHeight;
  const margin = 8;
  popover.style.width = Math.min(310, width - 2 * margin) + 'px';
  popover.style.maxHeight = height - 2 * margin + 'px';
  popover.hidden = false;

  const anchor = popoverTrigger.getBoundingClientRect();
  const rect = popover.getBoundingClientRect();
  const x = popoverX ?? anchor.left + anchor.width / 2;
  const below = anchor.bottom + margin;
  const y = below + rect.height <= top + height - margin ? below : anchor.top - rect.height - margin;
  popover.style.left = Math.max(left + margin, Math.min(x - rect.width / 2, left + width - rect.width - margin)) + 'px';
  popover.style.top = Math.max(top + margin, Math.min(y, top + height - rect.height - margin)) + 'px';
}
function timer(start){if(!start)return '';const ms=Date.now()-Date.parse(start);if(!Number.isFinite(ms)||ms<0)return '';let secs=Math.floor(ms/1000);return `${String(Math.floor(secs/60)).padStart(2,'0')}:${String(secs%60).padStart(2,'0')}`}
function taskRow(task, parent) {
  const key = explainKey(parent, task.label);
  const owner = task.owner ?? task.model;
  const status = statusInfo(task.status).key;
  return `<button type="button" class="task explain-trigger ${status}" ${toggleAttrs(key, task.explain)}>
    ${icon(status)}
    <span><span class="task-label">${esc(task.label)} ${owner ? badge(owner,task.model_version,task.model_effort,task.cloud) : ''}${task.explain ? hint : ''}</span>
    ${task.note ? `<span class="task-note">${esc(task.note)}</span>` : ''}</span>
    <span class="task-progress">${status === 'done' || !Number.isFinite(task.progress) ? '' : `${task.progress}%${bar(task.progress, status)}`}</span>
  </button>${drawer(key, task.explain, task.label)}`;
}
function sliceRows(section, parent) {
  const tasks = section.tasks.filter(matches);
  if (!tasks.length) return '';
  const key = explainKey(parent, section.name);
  const progress = Math.round(section.tasks.reduce((sum, task) => sum + task.progress, 0) / section.tasks.length);
  return `<div class="slice"><button type="button" class="slice-head explain-trigger" ${toggleAttrs(key, section.explain)}>
    <span class="slice-name">${esc(section.name)} ${section.explain ? hint : ''}</span><span>${progress}%</span>
  </button>${bar(progress, progress === 100 ? 'done' : '')}${drawer(key, section.explain, section.name)}
  ${tasks.map(task => taskRow(task, key)).join('')}</div>`;
}

// Same key as board-model's batchKeyOf: copied links and saved choices name a batch by it.
const batchId = batch => String(batch.id ?? batch.issue ?? batch.name);
const batchLabel = batch => batch.label ?? (batch.issue ? '#' + batch.issue : batch.name);
const allTasks = batch => (batch.sections ?? []).flatMap(section => section.tasks);
const matches = task => {
  const status = statusInfo(task.status).key;
  return view.filter === 'all' || (view.filter === 'active'
    ? ['building','review'].includes(status) : status === view.filter);
};
const bar = (percent, status = '', label = 'Progress') => `<span class="bar" role="progressbar" aria-label="${esc(label)}" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span class="${status}" style="width:${percent}%"></span></span>`;

function batchState(batch) {
  return boardModel.batchState(batch,inventory,state.quality);
}
const stateTag = status => `<span class="state ${status}">${icon(status,true,13)}${statusInfo(status).label}</span>`;
const plural = (count, word, many = word + 's') => `${count} ${count === 1 ? word : many}`;

function overview() {
  const tasks = state.batches.flatMap(allTasks);
  const counts = Object.fromEntries(Object.keys(statuses).map(key => [key,0]));
  for (const task of tasks) counts[statusInfo(task.status).key]++;

  const shown = Object.entries(statuses).filter(([key]) => counts[key]);
  const streams = state.batches.length;
  $('#overview-caption').textContent = streams && tasks.length ? `${counts.done} of ${tasks.length} tasks complete` : '';
  $('#overview').innerHTML = shown.length ? `<div class="tally" role="img" aria-label="${esc(shown.map(([key,{label}]) => `${counts[key]} ${label.toLowerCase()}`).join(', '))}">
      ${shown.map(([key,{color}]) => `<span style="flex:${counts[key]};background:${color}"></span>`).join('')}</div>
    <div class="tally-key">${shown.map(([key,{label}]) => `<button type="button" class="${key}" data-status="${key}" aria-haspopup="dialog" title="List everything that is ${label.toLowerCase()}">${icon(key,true,13)}${label} <strong>${counts[key]}</strong></button>`).join('')}
    </div>` : '';
}

function progressWheel(waiting) {
  if (!state.batches.length) return '';
  const {percent,done,total} = boardModel.overallProgress(state,inventory);
  const length = 2 * Math.PI * 46;
  // Butt caps and a minimum gap keep "almost done" visibly open at the top of the ring.
  const arc = percent === 100 ? length : Math.min(length - 2.4,length * percent / 100);
  const text = `${percent}% built. ${done} of ${plural(total,'workstream')} finished. The average is capped below 100% while stages, rollout or tracked jobs remain open.`;
  const attention = `${plural(waiting,'item')} waiting on you. Press W to answer.`;
  return `<div class="wheel${percent === 100 ? ' done' : ''}" title="${esc(text)}">
    <svg viewBox="0 0 100 100" role="img" aria-label="${esc(text)}"><circle class="wheel-ticks" cx="50" cy="50" r="38" pathLength="60" stroke-dasharray=".25 .75"/><circle class="wheel-track" cx="50" cy="50" r="46"/><circle class="wheel-arc" cx="50" cy="50" r="46" stroke-dasharray="${arc.toFixed(2)} ${length.toFixed(2)}"/></svg>
    <button type="button" id="progress-toggle" class="wheel-value" title="Show how progress is calculated" aria-label="${percent}% built. How is progress calculated?" aria-controls="progress-breakdown" aria-expanded="${showBreakdown}"><strong>${percent}<small>%</small></strong><span>Built</span></button>
    ${waiting ? `<button type="button" class="wheel-attention" id="wheel-attention" title="${attention}" aria-label="${attention}">!</button>` : ''}
  </div>`;
}

// Shared with board-model.formatEta: nothing renders for an unset or invalid ETA, or for finished work.
function etaTime(value, finished, className = '') {
  const eta = boardModel?.formatEta?.(value,{finished});
  return eta ? `<time class="eta${className ? ' ' + className : ''}" datetime="${esc(eta.iso)}" title="${esc(eta.title)}">${esc(eta.text)}</time>` : '';
}
// A time the reader can trust: the day is named unless it is today, and the age keeps counting while the board is open.
const stampText = value => boardModel.formatStamp(value);
const ageTag = value => {
  const at = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(at) ? `<span data-age="${at}">${esc(boardModel.formatAge(at))}</span>` : '';
};
function tickAges() {
  if (!boardModel) return;
  for (const node of document.querySelectorAll('[data-age]')) {
    const text = boardModel.formatAge(Number(node.dataset.age));
    if (node.textContent !== text) node.textContent = text;
  }
}
const briefRowsShown = 2;
function briefItems(items, empty, {showEta = false} = {}) {
  if (!items.length) return `<p class="brief-empty">${esc(empty)}</p>`;
  const rows = items.map(({title,note,batch,decision,eta,etaFinished,status,unlisted}) => {
    const mark = showEta && status ? icon(etaFinished ? 'done' : status,true,13) : '';
    const tag = unlisted ? '<em class="brief-tag" title="The board added this active workstream because it was missing from the In flight list.">added from live status</em>'
      : showEta && etaFinished ? '<em class="brief-tag" title="The workstream is finished; the written readout still lists it in flight.">finished</em>' : '';
    const body = `<strong>${mark}${esc(title)}</strong>${tag}${showEta ? etaTime(eta, Boolean(etaFinished)) : ''}${note ? `<span>${esc(note)}</span>` : ''}`;
    const jump = batch != null && state.batches.some(entry => batchId(entry) === String(batch));
    if (decision != null) return `<li><button type="button" class="brief-item" data-owner-index="${esc(decision)}" aria-haspopup="dialog">${body}</button></li>`;
    return `<li>${jump ? `<button type="button" class="brief-item" data-batch-jump="${esc(batch)}" title="${esc(note ?? title)}">${body}</button>` : `<div class="brief-item" title="${esc(note ?? title)}">${body}</div>`}</li>`;
  });
  const more = items.length - briefRowsShown;
  return `<ul>${rows.join('')}${more > 0 ? `<li class="brief-more"><button type="button" class="link-btn" data-brief-more>+${more} more</button></li>` : ''}</ul>`;
}
// Blocked work and missed estimates, in the owner's words. Each chip opens the thing it names.
function briefAlerts(attention) {
  const alerts = attention.filter(item => item.level === 'blocked' || item.level === 'late')
    .sort((a,b) => Number(b.level === 'blocked') - Number(a.level === 'blocked'));
  const chips = alerts.map(item => {
    const label = item.level === 'blocked' ? 'Blocked' : 'Running late';
    const jump = item.kind === 'rollout' ? 'data-live-jump="rollout"' : item.batch != null ? `data-batch-jump="${esc(item.batch)}"` : `data-worker-jump="${esc(item.worker ?? '')}"`;
    return `<button type="button" class="brief-alert ${item.level}" ${jump} title="${esc(item.detail || item.title)}">${icon(item.level === 'blocked' ? 'blocked' : 'building',true,13)}<small>${label}</small><span>${esc(item.title)}</span></button>`;
  });
  return chips.length ? `<div class="brief-alerts" id="brief-alerts" role="group" aria-label="Needs attention">${chips.join('')}</div>` : '';
}
let showBreakdown = false;
function progressBreakdown() {
  const {percent,done,total} = boardModel.overallProgress(state,inventory);
  const steps = state.rollout.filter(row => row.status !== 'done');
  const jobs = state.fleet.filter(row => !row.discovered && ['building','review','blocked'].includes(row.status));
  const line = (target,status,title,value) => `<li><button type="button" ${target}>${icon(status)}${esc(title)}<b>${esc(value)}</b></button></li>`;
  const rows = state.batches.map(batch => {
    const status = batchState(batch);
    const target = `data-batch-jump="${esc(batchId(batch))}"`;
    const incomplete = (batch.slices ?? []).filter(slice => slice.status === 'done' &&
      [...(slice.tasks ?? []), ...(slice.skills ?? [])].some(row => row.status !== 'done'));
    return line(target,status,batch.name,boardModel.batchProgress(batch,status) + '%') +
      incomplete.map(slice => `<li><button class="caveat" type="button" data-open-slice="${esc(slice.id)}" data-in-batch="${esc(batchId(batch))}">Open or deferred checks in ${esc(slice.name || slice.id)}</button></li>`).join('');
  });
  return `<h3>How the board reached ${percent}%</h3>
    <p>${done} of ${plural(total,'workstream')} finished. Each has equal weight. The board rounds the average down and limits unfinished workstreams to 99%. Open rollout steps and active tracked jobs also keep the total below 100%.</p>
    <ul>${rows.join('')}
    ${steps.map(row => line('data-live-jump="rollout"',row.status,row.label,'Rollout')).join('')}
    ${jobs.map(row => line('data-goto="fleet"',row.status,row.lane,'Job')).join('')}</ul>`;
}
let briefSig = '';
function brief() {
  if (!state || !boardModel) return;
  const panel = $('#brief');
  panel.hidden = !state.batches.length && !state.brief;
  if (panel.hidden) return;
  const readout = boardModel.boardReadout(state,inventory);
  const attention = boardModel.boardAttention(state,inventory);
  const {live, flight} = readout;
  const decisions = (state.needs_owner ?? []).map((item, index) =>
    ({title:item.title ?? item.label ?? String(item), note:'Open to answer.', decision:index}));
  const onYou = [...decisions, ...readout.onYou];
  const {headline} = readout;

  const derived = state.batches.map(batch => ({batch, story:boardModel.storyForBatch(batch,inventory)}));
  const sum = rows => rows.reduce((total,row) => ({done:total.done + row.done, total:total.total + row.total}),{done:0,total:0});
  const metrics = (pick) => sum([...new Map(derived.flatMap(({batch,story}) => {
    const row = pick(batch,story);
    return row && Number.isFinite(row.done) && Number.isFinite(row.total) ? [[row.label ?? batchId(batch),row]] : [];
  })).values()]);
  const catches = metrics((batch,story) => boardModel.reviewCounts(batch,story,state.quality));
  const proof = metrics((batch,story) => state.quality.find(item => item.label === story?.traceMetric));
  const facts = [
    catches.total ? `<button type="button" data-live-jump="bugs"><strong>${catches.done}/${catches.total}</strong> review fixes verified</button>` : '',
    proof.total ? `<button type="button" data-goto="fleet"><strong>${proof.done}/${proof.total}</strong> checks passed</button>` : '',
  ].filter(Boolean).join('');

  // The written readout is trusted only as far as the work agrees with it; when it has fallen behind, say so beside its time.
  const doubts = attention.filter(item => item.level === 'readout');
  const stamp = readout.writtenAt ? `<span class="brief-stamp${doubts.length ? ' stale' : ''}" id="brief-stamp" title="${esc(doubts.length ? doubts.map(item => `${item.title}: ${item.detail}`).join(' ') : 'When the coordinator last wrote this readout.')}">${doubts.length ? 'May be out of date · written' : 'Written'} <time datetime="${esc(readout.writtenAt)}">${esc(stampText(readout.writtenAt))}</time> · ${ageTag(readout.writtenAt)}</span>` : '';
  const asOf = state.config.snapshotAt;
  const source = asOf ? `<span class="snapshot-date">Snapshot · ${esc(new Date(asOf).toLocaleDateString([], {month:'short',day:'numeric',year:'numeric'}))}</span>` : '';
  const basis = readout.writtenAt ? stamp : '<span class="brief-stamp">Calculated from workstreams</span>';
  const gaps = boardModel.progressGaps(state,inventory);
  const onlyRollout = !gaps.batches.length && gaps.rollout.length > 0;
  const gapJump = gaps.workers?.length ? 'data-goto="fleet"' : gaps.batches.length === 1 && !gaps.rollout.length ? `data-batch-jump="${esc(gaps.batches[0].key)}"` : `data-live-jump="${onlyRollout ? 'rollout' : 'workstreams'}"`;
  const gap = gaps.summary ? `<p class="brief-gap" id="brief-gap"><span>Still open</span><button type="button" class="link-btn" ${gapJump} title="${esc([...gaps.batches, ...gaps.rollout].map(item => item.title).join(' · '))}">${esc(gaps.summary)}</button></p>` : '';

  const notesOpen = preference('briefNotes') === 'open';
  const hasNotes = live.length + flight.length + onYou.length > 0 || doubts.length > 0;
  panel.classList.toggle('notes-open', notesOpen);
  const main = `<div class="brief-main"><header class="brief-head"><h2 id="brief-title">Where things stand</h2>${source}
      ${hasNotes ? `<button type="button" class="link-btn brief-notes-toggle" id="brief-notes-toggle" aria-pressed="${notesOpen}">${notesOpen ? 'Hide details' : 'Show details'}</button>` : ''}</header>
    <p class="brief-headline" id="brief-headline">${esc(headline)}</p>${gap}</div>`;
  const reasons = notesOpen && doubts.length ? `<ul class="brief-doubts">${doubts.map(item => `<li><strong>${esc(item.title)}</strong> ${esc(item.detail)}</li>`).join('')}</ul>` : '';
  const columns = `<div class="brief-cols">
      <section class="brief-col brief-live"><h3>${icon('done',true,14)}${readout.liveWritten ? 'Live for partners' : 'Finished'} <span class="count">${live.length}</span></h3>${briefItems(live,readout.liveWritten ? 'No releases reported.' : 'No finished workstreams.')}</section>
      <section class="brief-col brief-flight"><h3>${icon('building',true,14)}In flight <span class="count">${flight.length}</span></h3>${briefItems(flight,'Nothing is in flight.',{showEta:true})}</section>
      <section class="brief-col brief-you" id="waiting-on-you" tabindex="-1" aria-labelledby="waiting-on-you-title"><h3 id="waiting-on-you-title">Waiting on you <span class="count">${onYou.length}</span></h3>${briefItems(onYou,'Nothing is waiting on you.')}</section>
    </div>`;
  const sync = liveSyncLabel();
  const foot = `<footer class="brief-foot">${basis}<span class="chip${sync.tone ? ' ' + sync.tone : ''}" id="brief-live-sync"${sync.text ? '' : ' hidden'}${sync.title ? ` title="${esc(sync.title)}"` : ''}>${sync.html}</span>${facts ? `<span class="brief-proof">${facts}</span>` : ''}</footer>`;
  panel.innerHTML = `<div class="brief-top">${progressWheel(onYou.length)}${main}${briefAlerts(attention)}<section class="progress-breakdown" id="progress-breakdown"${showBreakdown ? '' : ' hidden'}>${showBreakdown ? progressBreakdown() : ''}</section>${columns}${reasons}${foot}</div>`;
  briefSig = attentionSig();
}
// The hero is redrawn when what it warns about changes with the clock: an estimate passes, the readout turns a day old.
const attentionSig = () => state && boardModel ? JSON.stringify(boardModel.boardAttention(state,inventory).map(item => [item.level,item.kind,item.title])) : '';
function tickBrief() {
  tickAges();
  if (state && boardModel && attentionSig() !== briefSig) withPreservedFocus(brief);
}

const ciTargetSeconds = () => state.config.ciTargetSeconds ?? 180;

function formatDuration(seconds) {
  if (seconds < 120) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  return whole % 60 ? `${Math.floor(whole / 60)}m ${whole % 60}s` : `${whole / 60}m`;
}

function meter(label, percent, color, value, marks = '', detail = '') {
  return `<li class="meter"><span class="meter-label" title="${esc(label)}">${esc(label)}</span>
    <span class="meter-track"><span class="meter-fill" style="width:${Math.max(0,Math.min(100,percent))}%;background:${color}"></span>${marks}</span>
    <span class="meter-value">${esc(value)}</span>${detail ? `<span class="meter-detail">${esc(detail)}</span>` : ''}</li>`;
}
// A proof row is complete when every item is resolved: passed, or written up as a weighed note or a filed follow-up.
function proofCount(item) {
  if (!item?.total) return null;
  const resolved = Number.isFinite(item.resolved) ? Math.min(item.total, item.resolved) : item.done;
  const complete = resolved >= item.total;
  return {done:item.done, total:item.total, resolved, complete, open:item.total - resolved, detail:item.detail ?? '',
    value:item.done === item.total ? `${item.done}/${item.total}` : complete ? `${item.total}/${item.total} resolved` : `${item.done}/${item.total}`};
}

function charts() {
  const target = ciTargetSeconds(), cap = state.config.ciCapSeconds ?? 300;
  const runs = state.ci.filter(run => Number.isFinite(run.seconds));
  const maxSeconds = runs.reduce((max, run) => Math.max(max,run.seconds),0);
  const scale = maxSeconds > cap ? Math.max(cap,Math.ceil(maxSeconds * 1.15)) : cap;
  const markers = [['target',target,'target'],['cap',cap,'hard limit']].filter(([,seconds]) => seconds <= scale);
  const marks = markers.map(([name,seconds]) => `<i class="meter-mark ${name}" style="left:${seconds / scale * 100}%"></i>`).join('');
  $('#ci-title').innerHTML = `CI Duration <span class="sub">(vs ${esc(formatDuration(target))} target · ${esc(formatDuration(cap))} hard limit)</span>`;
  $('#ci').innerHTML = runs.length ? `<ul class="meters" aria-label="Test run durations">
    ${runs.map(({label,seconds}) => meter(label,seconds / scale * 100,seconds > target ? 'var(--orange)' : 'var(--green)',formatDuration(seconds),marks)).join('')}</ul>
    <div class="sub chart-key">${markers.map(([name,seconds,word]) => `<span><i class="${name}"></i>${formatDuration(seconds)} ${word}</span>`).join('')}
      ${scale > cap ? `<span>${formatDuration(scale)} scale maximum</span>` : ''}</div>
    <p class="sub chart-note">Each bar is one full test run. Green finished inside the ${esc(formatDuration(target))} target; amber went over it.</p>`
    : '<p class="sub">No timed test runs yet</p>';
  const reviewLabels = new Set(Object.values(inventory?.batchStories ?? {}).map(story => story?.reviewMetric).filter(Boolean));
  // A row with nothing counted yet is neutral, never a green "0/0 passed".
  const qualityRow = item => {
    const proof = proofCount(item);
    if (!proof) return meter(item.label,0,'var(--grey)',reviewLabels.has(item.label) ? 'No fixes recorded' : 'No runs yet');
    const value = proof.done === proof.total || !proof.complete ? `${proof.value} ${reviewLabels.has(item.label) ? 'fixed' : 'passed'}` : proof.value;
    return meter(item.label,proof.resolved / proof.total * 100,proof.complete ? 'var(--green)' : 'var(--orange)',value,'',proof.detail);
  };
  $('#quality').innerHTML = state.quality.length ? `<ul class="meters" aria-label="Proof checks and review fixes">
    ${state.quality.map(qualityRow).join('')}</ul>
    <p class="sub chart-note">Each row counts the checks that passed, or the review catches fixed, out of every one recorded for that piece of work. Green means every one is resolved: passed, or written up as a weighed note or a filed follow-up. Amber means some are still open; grey means nothing has been counted yet.</p>`
    : '<p class="sub">No proof counts recorded yet</p>';
}

let dagNodes = new Map(), dagEdges = [];
function graph() {
  const {nodes: graphNodes = [], edges: graphEdges = []} = state.config.dag ?? {};
  $('#graph-panel').hidden = !graphNodes.length;
  if (!graphNodes.length) {
    dagNodes = new Map();
    $('#graph').replaceChildren();
    $('#graph-details').replaceChildren();
    return;
  }
  const compact = narrow.matches;
  // Lay the authored coordinates out at real pixel size across the panel, so labels stay 12px and the map fills the width.
  const [baseWidth,baseHeight] = compact ? [90,30] : [169,43];
  const placed = graphNodes.map(node => (compact ? node.narrow : node.wide) ?? []);
  const naturalRight = Math.max(...placed.map(([left]) => (Number.isFinite(left) ? left : 0) + baseWidth)) + 3;
  const available = $('#graph').clientWidth || (compact ? 360 : 740);
  const sx = Math.max(.8, Math.min(2.2, available / naturalRight));
  const height = 46, sy = height / baseHeight, width = Math.round(baseWidth * sx);
  const nodes = new Map(graphNodes.map((node, index) => {
    const id = String(node.id);
    const batchKey = node.batch != null ? String(node.batch) : id;
    const batch = state.batches.find(item => batchId(item) === batchKey);
    const [left,top] = placed[index];
    const x = Math.round((Number.isFinite(left) ? left : 0) * sx);
    const y = Math.round((Number.isFinite(top) ? top : 0) * sy);
    const reportedProgress = batch ? boardModel.batchProgress(batch,batchState(batch)) : node.progress;
    const progress = Number.isFinite(reportedProgress) ? Math.max(0,Math.min(100,reportedProgress)) : 0;
    const status = batch ? batchState(batch) : statusInfo(node.status ??
      (progress === 100 ? 'done' : progress ? 'building' : 'pending')).key;
    return [id,{...node,id,batch,batchKey,x,y,progress,status,copy:batch?.explain ?? state.dag_explain?.[id]}];
  }));
  dagNodes = nodes;
  dagEdges = graphEdges.map(([from,to]) => [String(from),String(to)]);
  if (!nodes.has(view.dagNode)) view.dagNode = ([...nodes.values()].find(node => node.status !== 'done' && node.status !== 'pending') ?? [...nodes.values()][0]).id;
  const right = Math.max(available, ...[...nodes.values()].map(node => node.x + width + 3));
  const bottom = Math.max(...[...nodes.values()].map(node => node.y + height + 3));
  const viewBox = `0 0 ${right} ${bottom}`;
  const edges = graphEdges.map(([parent,child]) => {
    const from = nodes.get(String(parent)), to = nodes.get(String(child));
    if (!from || !to) return '';
    const x = from.x + width, X = to.x;
    const y = from.y + height/2, Y = to.y + height/2;
    const bend = (X-x)/2;
    const route = `M${x} ${y} C${x+bend} ${y},${X-bend} ${Y},${X} ${Y}`;
    return `<path class="edge ${['building','review'].includes(to.status)?'active':''}" d="${route}"/>`;
  }).join('');
  $('#graph').innerHTML = `<svg class="dag" viewBox="${viewBox}" width="${right}" height="${bottom}" role="group" aria-label="What unlocks what">${edges}${[...nodes.values()].map(node => {
    const {id,x,y,label,short,copy,status,progress} = node;
    const {color,label:statusLabel} = statusInfo(status);
    const inset = 10, track = width - 2*inset - 36;
    const name = width < 150 ? short ?? label : label;
    return `<a href="#graph-details" role="button" data-dag-node="${esc(id)}" aria-controls="graph-details" aria-pressed="${view.dagNode === id}" ${explainAttrs('node-' + id,copy)} aria-label="${esc(label)}, ${progress}% estimated, ${statusLabel}">
      <title>${esc(label)}</title><rect class="node" x="${x}" y="${y}" width="${width}" height="${height}" rx="6"/>
      <circle cx="${x+inset+3}" cy="${y+15}" r="3.5" fill="${color}"/>
      <text class="label" x="${x+inset+12}" y="${y+19}">${esc(name)}</text>
      <rect x="${x+inset}" y="${y+32}" width="${track}" height="3" rx="1.5" fill="var(--line)"/>
      <rect x="${x+inset}" y="${y+32}" width="${track*progress/100}" height="3" rx="1.5" fill="${color}"/>
      <text x="${x+width-inset}" y="${y+37}" text-anchor="end">${progress}%</text>
    </a>`;
  }).join('')}</svg>`;
  // A name wider than its box is tightened to fit instead of spilling over the edge.
  const room = width - 32;
  for (const label of $('#graph').querySelectorAll('.label')) {
    if (label.getComputedTextLength() <= room) continue;
    label.setAttribute('textLength',room);
    label.setAttribute('lengthAdjust','spacingAndGlyphs');
  }
  renderDagDetail();
}
function renderDagDetail() {
  const node = dagNodes.get(view.dagNode);
  const box = $('#graph-details');
  if (!node) { box.replaceChildren(); return; }
  for (const link of $('#graph').querySelectorAll('[data-dag-node]')) link.setAttribute('aria-pressed',String(link.dataset.dagNode === node.id));
  const rel = ids => ids.map(id => dagNodes.get(id)).filter(Boolean).map(other =>
    `<button type="button" data-dag-node="${esc(other.id)}">${esc(other.short ?? other.label)}</button>`).join('');
  const needs = rel(dagEdges.filter(([,to]) => to === node.id).map(([from]) => from));
  const unlocks = rel(dagEdges.filter(([from]) => from === node.id).map(([,to]) => to));
  box.innerHTML = `<div class="dag-detail-head">${stateTag(node.status)}<span class="sub tnum">${node.progress}% estimated</span></div>
    <h3>${esc(node.label)}</h3>${bar(node.progress,node.status)}
    ${node.copy ? explainCopy(node.copy) : '<p class="sub">No plain-English story has been written for this box yet.</p>'}
    ${needs ? `<div class="dag-rel"><span>Needs</span>${needs}</div>` : ''}
    ${unlocks ? `<div class="dag-rel"><span>Unlocks</span>${unlocks}</div>` : ''}
    <div class="dag-actions">${node.batch ? `<button type="button" class="control" data-batch-jump="${esc(node.batchKey)}">Open workstream →</button>` : ''}
      ${glossaryButton(node.label,node.copy)}</div>`;
}

function workerRow(worker) {
  const key = explainKey('worker', worker.lane);
  const {key:status} = statusInfo(worker.status);
  const owner = worker.model ?? worker.owner ?? worker.liveModel;
  const link = dashboardLink(worker.url, 'Open ↗', 'worker-open', '');
  const eta = etaTime(worker.eta, status === 'done');
  return `<div class="fleet-item"${worker.discovered ? ' data-live-worker' : ''}><div class="worker-row"><button type="button" class="worker explain-trigger ${status}" ${toggleAttrs(key,worker.explain)}>
    ${icon(status)}<span class="worker-identity"><strong>${esc(worker.lane)}${worker.explain ? hint : ''}</strong>
      ${worker.repo || eta ? `<span class="worker-meta">${worker.repo ? `<span class="worker-repo">${esc(worker.repo)}</span>` : ''}${eta}</span>` : ''}
      ${worker.lastUpdate ? `<span class="worker-update">${esc(worker.lastUpdate)}${worker.updatedAt ? ` · ${esc(clockTime(worker.updatedAt))}` : ''}</span>` : ''}</span>
    <span class="worker-tail">${owner && !(status === 'done' && /^done$/i.test(owner)) ? badge(owner,worker.model_version,worker.model_effort,worker.cloud) : ''}
      ${status === 'done' ? '' : timer(worker.started_at) ? `<time data-start="${esc(worker.started_at)}" title="Time on this job">${timer(worker.started_at)}</time>` : `<span class="worker-status">${esc(batchPhaseStatus({status}))}</span>`}</span>
  </button>${link}</div>${drawer(key,worker.explain,worker.lane)}</div>`;
}
function fleet() {
  const finished = state.fleet.filter(worker => statusInfo(worker.status).key === 'done');
  const discovered = state.fleet.filter(worker => worker.discovered);
  const active = state.fleet.filter(worker => !worker.discovered && !finished.includes(worker));
  const group = (title, workers, name = '') => `<section class="fleet-group ${name}"><h3>${title} <span class="count">${workers.length}</span></h3>
    ${workers.map(workerRow).join('') || '<p class="empty">No one is working right now.</p>'}</section>`;
  $('#fleet').innerHTML = state.fleet.length
    ? group('Working now',active) + (discovered.length ? group('Live worker threads',discovered) : '') + (finished.length ? group('Finished',finished,'finished') : '')
    : '<span class="sub">No active lanes</span>';
}

function batchGates(batch) {
  const story = boardModel.storyForBatch(batch,inventory);
  return Object.entries(batch.gates ?? {}).map(([label,status]) => ({
    label, ...boardModel.phaseActivity(batch,boardModel.phaseForGate(label,inventory),status,story,state.quality),
  }));
}

const stageName = label => label === 'PR' ? 'Pull request' : label;
function steps(batch) {
  const gates = batchGates(batch);
  if (!gates.length) return '';
  const done = gates.filter(gate => statusInfo(gate.status).key === 'done').length;
  return `<span class="steps" role="img" aria-label="${done} of ${gates.length} stages done">${gates.map(({label,status,reason}) => {
    const key = statusInfo(status).key;
    const title = `${stageName(label)} · ${batchPhaseStatus({status:key})}${reason ? ` · Still open: ${reason}` : ''}`;
    return `<span class="step ${key}" title="${esc(title)}"></span>`;
  }).join('')}</span>`;
}
const stateOrder = {blocked:0, review:1, building:1, pending:2, done:3};
function batchSummaries(prefix) {
  const ordered = state.batches.map(batch => ({batch,status:batchState(batch)})).sort((a,b) =>
    stateOrder[a.status] - stateOrder[b.status] || (a.batch.issue ?? Infinity) - (b.batch.issue ?? Infinity));
  return ordered.map(({batch,status}) => {
    const id = batchId(batch);
    const gates = batchGates(batch);
    const done = gates.filter(gate => statusInfo(gate.status).key === 'done').length;
    const label = batchLabel(batch);
    return `<button type="button" class="batch-jump" data-batch-jump="${esc(id)}" ${explainAttrs(prefix+id,batch.explain)}>
      <span class="bj-head"><span class="bj-title">${esc(batch.name)}</span>${stateTag(status)}</span>
      ${status !== 'done' && batch.explain?.now ? `<span class="bj-now">${esc(batch.livePull?.note ?? batch.explain.now)}</span>` : ''}
      <span class="bj-meta">${label !== batch.name ? `<span class="bj-label">${esc(label)}</span>` : ''}${steps(batch)}<span>${gates.length ? `${done}/${gates.length} stages · ` : ''}<b>${boardModel.batchProgress(batch,status)}%</b></span></span>
      ${etaTime(batch.eta,status === 'done','bj-eta')}
    </button>`;
  }).join('');
}

function renderBatchFilters() {
  const ordered = [...state.batches].sort((a,b) => (a.issue ?? Infinity) - (b.issue ?? Infinity));
  $('#batch-filters').innerHTML = `<button type="button" id="select-batch-all" data-batch="all">All</button>` + ordered.map(batch => {
    const id = batchId(batch);
    return `<button type="button" id="select-batch-${esc(id)}" data-batch="${esc(id)}" title="${esc(batch.name)}"><i class="lane-dot" style="--lane:${esc(batchColor(batch))}" aria-hidden="true"></i>${esc(batchLabel(batch))}</button>`;
  }).join('');
}

function projectGithubUrl(kind, number) {
  const {githubOwner, githubRepo} = state?.config ?? {};
  if (/^[a-z0-9-]+$/i.test(githubOwner ?? '') && /^(?!\.{1,2}$)[\w.-]+$/.test(githubRepo ?? '') && /^[1-9]\d*$/.test(number)) {
    return `https://github.com/${githubOwner}/${githubRepo}/${kind}/${number}`;
  }
}

function webUrl(url) {
  if (typeof url !== 'string') return;
  try {
    const parsed = new URL(url);
    if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed;
  } catch {}
}

function dashboardLink(url, label, className = '', fallback = esc(label)) {
  const target = webUrl(url);
  if (!target) return fallback;
  let title;
  if (/^(?:www\.)?github\.com\.?$/.test(target.hostname)) {
    const record = /^https:\/\/github\.com\/([a-z0-9-]+)\/(?!\.{1,2}\/)[\w.-]+\/(?:(issues|pulls)(?:\/([1-9]\d*))?|(pull|actions\/runs)\/([1-9]\d*)|commit\/([a-f0-9]{7,40}))(?:#[\w-]+)?$/i.exec(url);
    if (!record || url !== url.trim() || !state?.allowedGithubOwners?.some(owner => owner.toLowerCase() === record[1].toLowerCase())) return fallback;
    const [, , list, listNumber, detail, detailNumber, commit] = record;
    const kind = {issues:'GitHub issue', pulls:'pull request', pull:'pull request', 'actions/runs':'workflow run'};
    const number = listNumber ?? detailNumber;
    const noun = kind[(list ?? detail)?.toLowerCase()];
    title = `Open ${commit ? `commit ${commit}` : number ? `${noun} #${number}` : `${noun}s`} in browser`;
  }
  return `<a class="${className}" href="${esc(target.href)}" target="_blank" rel="noopener noreferrer"${title ? ` data-open-github title="${esc(title)}"` : ''}>${esc(label)}</a>`;
}

function traceBatchFor(batch, story) {
  return inventory?.batches.find(entry => batchId(entry) === String(story.traceIssue ?? batchId(batch)));
}

// A batch shows only the phases its own gates name: a five-gate batch never shows Time-Warp-only phases as "untracked".
function batchPhases(batch, story) {
  const gates = Object.keys(batch.gates ?? {});
  const phases = gates.length
    ? gates.map(gate => {
        const phase = boardModel.phaseForGate(gate,inventory);
        const own = String(phase.gate ?? '').toLowerCase() === gate.toLowerCase();
        return {...phase, label:own && phase.label ? phase.label : stageName(gate), purpose:phase.purpose ?? ''};
      }).filter((phase, index, list) => list.findIndex(other => other.id === phase.id) === index)
    : inventory.phaseDefinitions ?? [];
  return phases.map(phase => {
    const status = boardModel.phaseGateStatus(batch,phase) ?? story.phaseStatuses?.[phase.id];
    const note = boardModel.liveGateNote(batch,phase) ?? batch.phase_notes?.[phase.id] ?? story.phases?.[phase.id];
    const activity = boardModel.phaseActivity(batch,phase,status,story,state.quality);
    return {...phase, ...activity, note, status:activity.status == null ? undefined : statusInfo(activity.status).key};
  });
}

function batchPhaseStatus(phase) {
  if (phase.status == null) return 'Shared or untracked';
  if (phase.status === 'review') return 'In Review';
  return phase.status === 'building' ? 'In progress' : statusInfo(phase.status).label;
}

function batchPhaseResult(phase) {
  return `<h4>${esc(phase.label)} <span>${esc(batchPhaseStatus(phase))}</span></h4>
    <p>${esc(phase.note ?? 'Nothing recorded yet.')}</p>
    ${phase.reason ? `<p><strong>Still open:</strong> ${esc(phase.reason)}</p>` : ''}
    ${phase.purpose ? `<p class="phase-purpose">${esc(phase.purpose)}</p>` : ''}`;
}

function batchGauge(label, value, note, percent, color) {
  return `<article class="batch-metric">
    <h4>${esc(label)}</h4><strong>${esc(value)}</strong>
    ${percent == null ? '' : bar(Math.min(100,Math.max(0,percent)),color,label)}
    <p>${esc(note)}</p>
  </article>`;
}

// Timed runs for a batch come from batch.seconds or from the shared CI list (matched by the batch's lane, issue or label).
function batchTiming(batch) {
  if (typeof boardModel?.resolveBatchTiming === 'function') {
    const {seconds} = boardModel.resolveBatchTiming(batch,state.ci) ?? {};
    return Number.isFinite(seconds) && seconds > 0 ? {seconds, runs:1} : null;
  }
  if (Number.isFinite(batch.seconds) && batch.seconds > 0) return {seconds:batch.seconds, runs:1};
  const lane = workstreamLanes().find(entry => entry.id === batchId(batch));
  const escape = value => String(value).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const names = [batch.issue && `#${batch.issue}`, batch.label, batch.name].filter(Boolean);
  const own = names.length ? new RegExp(names.map(name => `${escape(name)}(?![\\w])`).join('|'),'i') : null;
  const runs = state.ci.filter(run => Number.isFinite(run.seconds) && [run.label, run.note].some(text => text && (own?.test(text) || lane?.pattern?.test(text))));
  return runs.length ? {seconds:Math.max(...runs.map(run => run.seconds)), runs:runs.length} : null;
}
// Written catch stories for a batch, matched by its label, name or issue.
function batchFindings(batch) {
  const names = new Set([batchLabel(batch), batch.name, batchId(batch), batch.issue && `#${batch.issue}`].filter(Boolean).map(String));
  return (inventory?.findings ?? []).filter(finding => names.has(String(finding.batch ?? '')));
}
function batchMetrics(batch, story) {
  const trace = proofCount(state.quality.find(item => item.label === story.traceMetric));
  const review = boardModel.reviewCounts(batch,story,state.quality);
  const budget = ciTargetSeconds();
  const timing = batchTiming(batch);
  const written = batchFindings(batch).length;
  const gauges = [
    batchGauge('Proof checks', trace ? `${trace.resolved}/${trace.total}` : 'None yet',
      trace ? trace.detail || story.traceNote : 'No proof runs recorded yet', trace ? Math.round(trace.resolved / trace.total * 100) : null,
      trace?.complete ? 'done' : 'building'),
  ];
  // No timed run means no tile, rather than a dead "Unrecorded" card.
  if (timing) gauges.push(batchGauge('Test run time', formatDuration(timing.seconds),
    `${timing.runs > 1 ? `Slowest of ${timing.runs} runs · ` : ''}${timing.seconds <= budget ? 'within' : 'over'} the ${formatDuration(budget)} budget`,
    Math.round(timing.seconds / budget * 100), timing.seconds <= budget ? 'done' : 'building'));
  const reviewNote = !review?.total
    ? written ? `${plural(written,'written catch','written catches')}, none counted yet` : 'No fixes recorded'
    : review.done === review.total ? 'All fixed and rechecked' : `${review.done} fixed and rechecked`;
  gauges.push(batchGauge('Review catches',
    review?.total ? review.done === 0 ? `${review.total} fixing` : `${review.done}/${review.total}` : 'None yet',
    reviewNote, review?.total ? Math.round(review.done / review.total * 100) : null, review?.done === review?.total ? 'done' : 'building'));
  return {html:gauges.join(''), count:gauges.length};
}

function batchStory(batch) {
  const id = batchId(batch);
  const story = boardModel.storyForBatch(batch,inventory);
  if (!story) return '';
  const phases = batchPhases(batch,story);
  const active = phases.find(phase => phase.id === view.batchPhaseSelections[id]) ??
    phases.findLast(phase => phase.status === 'blocked') ??
    phases.findLast(phase => phase.status === 'building' || phase.status === 'review') ??
    phases.findLast(phase => phase.status === 'done') ?? phases[0];
  const color = statusInfo(active?.status).color;
  const hasBlueprint = blueprintTabs.some(button => button.dataset.blueprint === story.blueprint);
  const hasTrace = traceBatchFor(batch,story);
  const metrics = batchMetrics(batch,story);
  return `<section class="batch-story" aria-labelledby="batch-story-title">
    <div class="batch-story-main">
      <div class="batch-story-intro">
        <h3 id="batch-story-title">In Plain English</h3>
        <p>${esc(story.generated ? batch.explain?.what ?? story.summary : story.summary)}</p>
        <div class="batch-compare">
          <div><strong>${esc(story.beforeLabel ?? 'Before')}</strong>${esc(story.generated ? batch.explain?.why ?? story.before : story.before)}</div>
          <div><strong>${story.afterLabel ? esc(story.afterLabel) : 'After'}</strong>${esc(story.generated ? batch.explain?.now ?? story.after : story.after)}</div>
        </div>
      </div>
      <div class="batch-story-snapshot">
        <div class="batch-metrics" aria-label="Batch snapshot" role="group" style="grid-template-columns:repeat(${metrics.count},minmax(0,1fr))">${metrics.html}</div>
        <div class="batch-story-actions">
          ${hasBlueprint ? `<button type="button" id="batch-open-blueprint" class="control" data-story-jump="blueprint">${guideIcon('blueprint')} Open Blueprint</button>` : ''}
          ${hasTrace ? `<button type="button" id="batch-view-trace" class="control" data-story-jump="trace">${guideIcon('checklist')} View Trace Rows</button>` : ''}
          ${story.linkNote ? `<span class="sub">${esc(story.linkNote)}</span>` : ''}
        </div>
      </div>
    </div>
    ${active ? `<div class="batch-phase-explorer">
      <h3>Phase breakdown</h3>
      <div class="batch-phase-tabs" role="group" aria-label="Batch phases">
        ${phases.map(phase => `<button type="button" id="batch-phase-${esc(phase.id)}" class="step ${esc(phase.status ?? 'pending')}"
          data-batch-phase="${esc(phase.id)}" aria-pressed="${phase === active}" aria-controls="batch-phase-result"
          aria-label="${esc(phase.label + ' · ' + batchPhaseStatus(phase))}">
          ${icon(phase.status ?? 'pending',true)}${esc(phase.label)}
        </button>`).join('')}
      </div>
      <div class="batch-phase-result" id="batch-phase-result" style="--phase-color:${color}" aria-live="polite">${batchPhaseResult(active)}</div>
    </div>` : ''}
  </section>`;
}

$('#batches').addEventListener('click', event => {
  const control = event.target.closest('[data-batch-phase],[data-story-jump]');
  if (!control) return;
  const id = view.batch;
  const batch = state.batches.find(entry => batchId(entry) === id);
  if (!batch) return;
  const story = boardModel.storyForBatch(batch,inventory);
  if (!story) return;
  if (control.dataset.storyJump === 'blueprint') {
    const tab = blueprintTabs.find(button => button.dataset.blueprint === story.blueprint);
    if (!tab) return;
    selectBlueprint(tab);
    selectTab('blueprints');
    tab.focus({preventScroll:true});
    return;
  }
  if (control.dataset.storyJump === 'trace') {
    const trace = traceBatchFor(batch,story);
    if (!trace) return;
    guideView.traceBatch = trace.label;
    guideView.traceQuery = story.traceQuery ?? '';
    selectGuide('tracer');
    selectTab('how-it-works');
    $('#guide-trace-search').value = guideView.traceQuery;
    markGuideSelection('traceBatch',trace.label);
    renderTraceRows();
    $('#guide-inventory-title').scrollIntoView({block:'start'});
    $('#guide-trace-search').focus({preventScroll:true});
    return;
  }
  const phase = batchPhases(batch,story).find(entry => String(entry.id) === control.dataset.batchPhase);
  if (!phase) return;
  view.batchPhaseSelections[id] = phase.id;
  for (const button of $('.batch-phase-tabs').children) {
    button.setAttribute('aria-pressed',String(button === control));
  }
  const result = $('#batch-phase-result');
  result.style.setProperty('--phase-color',statusInfo(phase.status).color);
  result.innerHTML = batchPhaseResult(phase);
  result.scrollIntoView({block:'nearest'});
});

// Runs › Batches › All: comparable numbers per workstream, distinct from the Live list of what is happening now.
function batchCompareCards() {
  const ordered = state.batches.map(batch => ({batch,status:batchState(batch)})).sort((a,b) =>
    stateOrder[a.status] - stateOrder[b.status] || (a.batch.issue ?? Infinity) - (b.batch.issue ?? Infinity));
  return ordered.map(({batch,status}) => {
    const id = batchId(batch);
    const story = boardModel.storyForBatch(batch,inventory);
    const gates = batchGates(batch);
    const doneGates = gates.filter(gate => statusInfo(gate.status).key === 'done').length;
    const trace = story?.traceMetric ? proofCount(state.quality.find(item => item.label === story.traceMetric)) : null;
    const review = boardModel.reviewCounts(batch,story,state.quality);
    const timing = batchTiming(batch);
    const stat = (label, value) => `<div><dt>${label}</dt><dd${value ? '' : ' class="none"'}>${esc(value || 'None yet')}</dd></div>`;
    return `<button type="button" class="batch-card" data-batch-select="${esc(id)}">
      <span class="batch-card-head"><i class="lane-dot" style="--lane:${esc(batchColor(batch))}" aria-hidden="true"></i><strong>${esc(batch.name)}</strong>${stateTag(status)}</span>
      ${bar(boardModel.batchProgress(batch,status),status,`${batch.name} progress`)}
      ${batch.liveDeployment ? deploymentBadge(batch.liveDeployment) : ''}
      ${etaTime(batch.eta,status === 'done')}
      ${batch.livePull?.note || batch.explain?.now ? `<span class="batch-card-now">${esc(batch.livePull?.note ?? batch.explain.now)}</span>` : ''}
      <dl class="batch-card-stats">
        ${stat('Stages', gates.length ? `${doneGates}/${gates.length} · ${boardModel.batchProgress(batch,status)}%` : `${boardModel.batchProgress(batch,status)}%`)}
        ${stat('Proof', trace ? trace.value : '')}
        ${stat('Review', review?.total ? `${review.done}/${review.total} fixed` : '')}
        ${stat('Test run', timing ? formatDuration(timing.seconds) : '')}
      </dl>
    </button>`;
  }).join('');
}

/* Full Plan & Slices: every slice of a batch, opened down to its tasks, verified skills, files and proof. */
const sliceKey = (batch, slice) => `${batch}:${slice}`;
const sliceDomId = (batch, slice) => 'slice-' + String(sliceKey(batch,slice)).replace(/[^a-zA-Z0-9_-]/g, char => '_' + char.charCodeAt(0).toString(16));
const sliceProgress = slice => boardModel.sliceState(slice) === 'done' ? 100 : Math.min(99, slice.progress ?? 0);
function sliceDetail(id, slice, dom) {
  const key = sliceKey(id,slice.id);
  const tasks = slice.tasks ?? [], skills = slice.skills ?? [], files = slice.files ?? [];
  const picked = skills[view.sliceSkill[key]];
  const output = slice.output;
  return `<div class="slice-detail" id="${dom}-detail">
    ${tasks.length ? `<div><h4>Tasks</h4><ul class="slice-tasks">${tasks.map(task =>
      `<li>${icon(statusInfo(task.status).key,false,14)}<span>${esc(task.label)}${task.status === 'pending' && task.deferredReason ? ` · Deferred. ${esc(task.deferredReason)}` : ''}</span></li>`).join('')}</ul></div>` : ''}
    ${skills.length ? `<div><h4>Skills planned and verified</h4><div class="skill-pills" role="group" aria-label="Skills for ${esc(slice.id)}">${skills.map((skill, index) => {
      const status = statusInfo(skill.status).key;
      const label = status === 'pending' && skill.unverifiedReason ? 'Unverified' : statusInfo(status).label;
      return `<button type="button" class="skill-pill ${status}" id="${dom}-skill-${index}" data-slice-skill="${esc(key)}" data-skill-index="${index}" aria-pressed="${picked === skill}" title="${esc(label)}${skill.evidence ? ' · select for the evidence' : ''}">${status === 'done' ? '✓ ' : ''}${esc(skill.name)}${label === 'Unverified' ? ' · unverified' : ''}</button>`;
    }).join('')}</div>${picked ? `<p class="skill-evidence" aria-live="polite"><strong>${esc(picked.name)} · ${esc(picked.status === 'pending' && picked.unverifiedReason ? 'Unverified' : statusInfo(picked.status).label)}.</strong> ${esc(picked.evidence || picked.unverifiedReason || 'No evidence recorded yet.')}</p>` : ''}</div>` : ''}
    ${files.length ? `<div><h4>Files created or changed</h4><ul class="slice-files">${files.map(file => `<li><code>${esc(file)}</code></li>`).join('')}</ul></div>` : ''}
    ${output?.summary ? `<div class="slice-output"><strong>Proof</strong><p>${esc(output.summary)}</p>${output.command ? `<code>${esc(output.command)}</code>` : ''}${output.url ? dashboardLink(output.url,'Open the record ↗','chip','') : ''}</div>` : ''}
  </div>`;
}
function sliceCard(id, slice) {
  const key = sliceKey(id,slice.id), open = view.openSlices.has(key), status = boardModel.sliceState(slice);
  const dom = sliceDomId(id,slice.id), progress = sliceProgress(slice);
  const skills = slice.skills ?? [];
  const verified = skills.filter(skill => statusInfo(skill.status).key === 'done' && skill.evidence?.trim()).length;
  return `<li class="slice-card ${status}"><button type="button" class="slice-toggle" id="${dom}" data-slice-toggle="${esc(key)}" aria-expanded="${open}" aria-controls="${dom}-detail">
      ${icon(status)}<span class="slice-id">${esc(slice.id)}</span>
      <span class="slice-title"><strong>${esc(slice.name)}</strong>${slice.summary ? `<small>${esc(slice.summary)}</small>` : ''}</span>
      <span class="slice-meta">${skills.length ? `<span title="Skills verified">${verified}/${skills.length} ✓</span>` : ''}<span>${progress}%</span></span>
    </button>${bar(progress,status,`${slice.name} progress`)}${open ? sliceDetail(id,slice,dom) : ''}</li>`;
}
function slicePlan(batch) {
  const slices = batch.slices ?? [];
  if (!slices.length) return '';
  const id = batchId(batch);
  const done = slices.filter(slice => boardModel.sliceState(slice) === 'done').length;
  const skills = slices.flatMap(slice => slice.skills ?? []);
  const verified = skills.filter(skill => statusInfo(skill.status).key === 'done' && skill.evidence?.trim()).length;
  const allOpen = slices.every(slice => view.openSlices.has(sliceKey(id,slice.id)));
  return `<section class="slice-plan" id="slice-plan" aria-labelledby="slice-plan-title">
    <div class="slice-plan-head"><h3 id="slice-plan-title">Full Plan &amp; Slices</h3>
      <span class="sub">${done}/${slices.length} slices done${skills.length ? ` · ${verified}/${skills.length} skill checks verified` : ''}</span>
      <button type="button" class="link-btn" id="slice-toggle-all" data-slice-all="${esc(id)}" aria-pressed="${allOpen}">${allOpen ? 'Collapse all' : 'Expand all'}</button></div>
    <ol class="slice-list">${slices.map(slice => sliceCard(id,slice)).join('')}</ol>
  </section>`;
}
$('#batches').addEventListener('click', event => {
  const toggle = event.target.closest('[data-slice-toggle],[data-slice-all],[data-slice-skill]');
  if (!toggle) return;
  const batch = state?.batches.find(entry => batchId(entry) === view.batch);
  if (!batch) return;
  if (toggle.dataset.sliceAll) {
    const keys = (batch.slices ?? []).map(slice => sliceKey(view.batch,slice.id));
    const open = !keys.every(key => view.openSlices.has(key));
    for (const key of keys) open ? view.openSlices.add(key) : view.openSlices.delete(key);
  } else if (toggle.dataset.sliceSkill) {
    const key = toggle.dataset.sliceSkill, index = Number(toggle.dataset.skillIndex);
    view.sliceSkill[key] = view.sliceSkill[key] === index ? undefined : index;
  } else {
    const key = toggle.dataset.sliceToggle;
    view.openSlices.has(key) ? view.openSlices.delete(key) : view.openSlices.add(key);
  }
  withPreservedFocus(batchCards);
});
function openSlicePlan(id) {
  selectBatch(id,true);
  const plan = $('#slice-plan');
  plan?.scrollIntoView({block:'start'});
  plan?.querySelector('button')?.focus({preventScroll:true});
}
function blueprintBatch(slug) {
  return state?.batches.find(batch => (batch.slices ?? []).length && boardModel?.storyForBatch(batch,inventory)?.blueprint === slug);
}
function syncSliceButton() {
  const button = $('#bp-open-slices');
  const batch = activeBlueprint && blueprintBatch(activeBlueprint.dataset.blueprint);
  button.hidden = !batch;
  if (batch) button.dataset.batch = batchId(batch);
}
$('#bp-open-slices').addEventListener('click', event => openSlicePlan(event.currentTarget.dataset.batch));

/* Status Explorer: everything in one status, one select away from where it lives. */
const explorer = $('#status-explorer');
let explorerStatus = null;
function statusEntries(key) {
  if (!state) return [];
  const rows = [];
  const is = status => statusInfo(status).key === key;
  for (const batch of state.batches) {
    const id = batchId(batch);
    if (batchState(batch) === key) rows.push({group:'Workstreams', title:batch.name, sub:batchLabel(batch), jump:{batch:id}});
    for (const slice of batch.slices ?? []) {
      if (is(boardModel.sliceState(slice))) rows.push({group:'Slices', title:`${slice.id} · ${slice.name}`, sub:batchLabel(batch), jump:{batch:id, slice:slice.id}});
      for (const task of slice.tasks ?? []) if (is(task.status)) rows.push({group:'Tasks', title:task.label, sub:`${batchLabel(batch)} · ${slice.id}`, jump:{batch:id, slice:slice.id}});
    }
    for (const section of batch.sections ?? []) for (const task of section.tasks ?? []) {
      if (is(task.status)) rows.push({group:'Tasks', title:task.label, sub:`${batchLabel(batch)} · ${section.name}`, jump:{batch:id, task:explainKey(explainKey('batch-' + id,section.name),task.label)}});
    }
  }
  for (const worker of state.fleet) if (is(worker.status)) rows.push({group:'Fleet', title:worker.lane, sub:worker.repo ?? '', jump:{worker:explainKey('worker',worker.lane)}});
  return rows;
}
function renderStatusExplorer() {
  for (const button of $('#legend-statuses').children) {
    button.setAttribute('aria-pressed',String(explorer.open && button.dataset.status === explorerStatus));
  }
  if (!explorer.open || !explorerStatus) return;
  const rows = statusEntries(explorerStatus);
  $('#se-title').innerHTML = `${icon(explorerStatus,true)} ${esc(statusInfo(explorerStatus).label)} <span class="count">${rows.length}</span>`;
  $('#se-switch').innerHTML = Object.values(statuses).map(({key,label}) =>
    `<button type="button" data-se-status="${key}" aria-pressed="${key === explorerStatus}">${icon(key,true,13)}${label} <span class="count">${statusEntries(key).length}</span></button>`).join('');
  const groups = ['Workstreams','Slices','Tasks','Fleet'].map(group => [group,rows.filter(row => row.group === group)]).filter(([,list]) => list.length);
  $('#se-list').innerHTML = groups.length ? groups.map(([group,list]) => `<section><h3>${group} <span class="count">${list.length}</span></h3><ul>${list.map(row =>
    `<li><button type="button" class="se-item" data-se-jump="${esc(JSON.stringify(row.jump))}">${icon(explorerStatus,true,14)}<span><strong>${esc(row.title)}</strong>${row.sub ? `<small>${esc(row.sub)}</small>` : ''}</span><span aria-hidden="true">→</span></button></li>`
  ).join('')}</ul></section>`).join('') : `<p class="empty">Nothing is ${esc(statusInfo(explorerStatus).label.toLowerCase())} right now.</p>`;
}
function openStatusExplorer(key) {
  if (explorer.open && explorerStatus === key) return explorer.close();
  explorerStatus = key;
  if (!explorer.open) explorer.showModal();
  renderStatusExplorer();
  $('#se-switch [aria-pressed=true]')?.focus();
}
function jumpTo({batch, slice, task, worker}) {
  let target;
  if (worker) {
    selectTab('fleet');
    target = document.getElementById(triggerId(worker));
  } else if (batch) {
    selectBatch(batch,true);
    if (slice) {
      view.openSlices.add(sliceKey(batch,slice));
      batchCards();
      target = document.getElementById(sliceDomId(batch,slice));
    } else if (task) target = document.getElementById(triggerId(task));
  }
  target?.scrollIntoView({block:'center'});
  target?.focus({preventScroll:true});
}
explorer.addEventListener('close', renderStatusExplorer);
explorer.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); explorer.close(); } });
explorer.addEventListener('click', event => {
  if (event.target === explorer) return explorer.close();
  const pick = event.target.closest('[data-se-status]');
  if (pick) {
    explorerStatus = pick.dataset.seStatus;
    withPreservedFocus(renderStatusExplorer);
    return;
  }
  const item = event.target.closest('[data-se-jump]');
  if (!item) return;
  explorer.close();
  jumpTo(JSON.parse(item.dataset.seJump));
});

/* Live sync: production release, recent pull requests and coordinator file leases, pushed by the server. */
let liveSync = null;
const shortSha = sha => typeof sha === 'string' ? sha.slice(0,8) : '';
// Deploy, merge and update times name their day unless it is today.
const clockTime = value => Number.isFinite(Date.parse(value)) && boardModel ? boardModel.formatStamp(value) : '';
const liveSourceNames = {release:'the production release', pulls:'GitHub', leases:'file leases', threads:'T3 workers'};
// One honest line about the live sources: how long ago they were read and which, if any, could not be.
function liveSyncLabel() {
  const none = {text:'', html:'', title:'', tone:''};
  if (!liveSync?.enabled || !boardModel) return none;
  const sources = Object.keys(liveSourceNames).filter(key => liveSync[key]);
  const checking = sources.filter(key => liveSync[key].pending);
  const trouble = sources.filter(key => !checking.includes(key) &&
    (!liveSync[key].ok || liveSync[key].stale || liveSync[key].partial || liveSync[key].discoveryOk === false));
  const at = Date.parse(liveSync.checkedAt);
  const names = keys => keys.map(key => liveSourceNames[key]).join(', ');
  if (!Number.isFinite(at)) {
    const text = checking.length ? 'Checking live sources…' : trouble.length ? 'Live sources unavailable' : '';
    return text ? {text, html:esc(text), title:trouble.length ? `Could not read ${names(trouble)}.` : '', tone:trouble.length ? 'warn' : ''} : none;
  }
  const lead = trouble.length ? `Live sync missing ${trouble.length === 1 ? liveSourceNames[trouble[0]] : plural(trouble.length,'source')}` : 'Live synced';
  return {text:`${lead} · ${boardModel.formatAge(at)}`, html:`${esc(lead)} · ${ageTag(at)}`, tone:trouble.length ? 'warn' : 'ok',
    title:trouble.length ? `Could not read ${names(trouble)} on the last check. Everything else is current.` : `Read ${names(sources)}.`};
}
function deploymentBadge(deployment) {
  const time = clockTime(deployment.at);
  return `<span class="chip" data-live-deployment>${deployment.stale ? 'Last seen in production' : 'Deployed to production'}${time ? ` · <time datetime="${esc(deployment.at)}">${esc(time)}</time>` : ''}</span>`;
}
function pullRow(pull) {
  const status = boardModel.pullStatus(pull) ?? 'pending';
  const {total = 0, failed = 0, pending = 0, passed = 0} = pull.checks ?? {};
  const checks = total ? [`${passed}/${total} checks passed`, failed ? `<strong class="checks-failed">${failed} failed</strong>` : '', pending ? `${pending} pending` : ''].filter(Boolean).join(' · ') : 'No checks reported';
  const state = pull.state === 'MERGED' ? `merged ${esc(clockTime(pull.mergedAt))}` : pull.state === 'CLOSED' ? 'closed without merging'
    : `${pull.isDraft ? 'draft' : pull.reviewDecision === 'APPROVED' ? 'approved' : pull.reviewDecision === 'CHANGES_REQUESTED' ? 'changes requested' : 'open'} · ${checks}`;
  return `<li>${icon(status,false,14)}<span>${dashboardLink(pull.url,`#${pull.number}`)} ${esc(pull.title)} <span class="sub">${state}</span></span></li>`;
}
const leaseListShown = 5;
function leaseRow(group, index) {
  const count = group.globs.length;
  const where = group.issue ? ` for ${dashboardLink(projectGithubUrl('issues',String(group.issue)),`#${group.issue}`)}` : '';
  const head = `${icon('building',false,14)}<span><strong>${esc(group.seat ?? 'A coordinator')}</strong> holds ${count === 1 ? `<code>${esc(group.globs[0])}</code>` : `<strong>${count}</strong> files`}${where}${group.note ? ` <span class="sub wrap">· ${esc(group.note)}</span>` : ''}${Number.isFinite(Date.parse(group.claimedAt)) ? ` <span class="sub">· since ${esc(clockTime(group.claimedAt))}</span>` : ''}</span>`;
  if (count === 1) return `<li>${head}</li>`;
  return `<li class="lease-group"><details${view.openLeases.has(index) ? ' open' : ''} data-lease-group="${index}"><summary>${head}</summary>
    <ul class="lease-files">${group.globs.slice(0,60).map(glob => `<li><code>${esc(glob)}</code></li>`).join('')}${count > 60 ? `<li class="sub">+${count - 60} more</li>` : ''}</ul></details></li>`;
}
function renderLiveSync() {
  const stamp = $('#brief-live-sync');
  const label = liveSyncLabel();
  if (stamp) {
    stamp.innerHTML = label.html;
    stamp.className = label.tone ? `chip ${label.tone}` : 'chip';
    stamp.title = label.title;
    stamp.hidden = !label.text;
  }
  const panel = $('#live-sync');
  const data = liveSync;
  panel.hidden = !data?.enabled;
  if (panel.hidden || !boardModel) return;
  const waiting = source => source?.pending ? 'Still checking…' : null;
  const release = data.release;
  const behind = release?.mergedSince ?? [];
  const releaseHtml = release?.ok
    ? `<ul><li>${icon('done',true,14)}<span>Production runs <code>${esc(shortSha(release.commit))}</code>${release.commitUrl ? ` · ${dashboardLink(release.commitUrl,'commit ↗')}` : ''}</span></li>
       ${release.deployedAt ? `<li><span class="sub">Deployed ${esc(clockTime(release.deployedAt))} · ${ageTag(release.deployedAt)}</span></li>` : ''}
       ${release.matchesPull ? `<li><span class="sub">Includes ${dashboardLink(release.matchesPull.url,`PR #${release.matchesPull.number} ↗`)}</span></li>` : ''}
       ${behind.length ? `<li id="release-behind">${icon('building',true,14)}<span><strong>${plural(behind.length,'pull request')}</strong> merged since this release: ${behind.slice(0,6).map(pull => dashboardLink(pull.url,`#${pull.number}`)).join(', ')}${behind.length > 6 ? ` and ${behind.length - 6} more` : ''}</span></li>` : ''}</ul>`
    : `<p>${waiting(release) ?? (release ? 'The release check could not be reached just now.' : 'No release check configured.')}</p>`;
  const pulls = data.pulls;
  const pullsHtml = pulls?.ok
    ? pulls.items.length ? `<ul>${pulls.items.slice(0,8).map(pullRow).join('')}</ul>` : '<p>No recent pull requests.</p>'
    : `<p>${waiting(pulls) ?? (pulls ? 'GitHub could not be read just now.' : 'GitHub sync is off.')}</p>`;
  const leases = data.leases;
  const groups = leases?.ok ? boardModel.leaseGroups(leases.items) : [];
  const leasesHtml = leases?.ok
    ? groups.length ? `<ul>${groups.slice(0,view.allLeases ? groups.length : leaseListShown).map(leaseRow).join('')}</ul>${groups.length > leaseListShown ? `<button type="button" class="link-btn" id="lease-more" data-lease-more aria-pressed="${Boolean(view.allLeases)}">${view.allLeases ? 'Show fewer' : `Show all ${groups.length} lease groups`}</button>` : ''}`
      : '<p>No coordinator holds a file lease right now.</p>'
    : `<p>${leases ? 'The file lease list could not be read just now.' : 'File leases are not configured.'}</p>`;
  const threads = data.threads;
  const lead = threads?.coordinator;
  const workers = threads?.ok ? threads.items.filter(item => item.status === 'building').length : 0;
  const leadWords = {building:'is working', pending:'is idle', done:'has finished', blocked:'has stopped'};
  const teamHtml = !threads ? '' : `<section id="live-team"><h3>Coordinator and workers${threads.stale ? ' · last known' : ''}</h3>${threads.ok
    ? `<ul>${lead ? `<li>${icon(lead.status,false,14)}<span>The coordinator ${leadWords[lead.status] ?? 'is idle'}${lead.updatedAt ? ` <span class="sub">· last active ${ageTag(lead.updatedAt)}</span>` : ''}</span></li>` : ''}
        <li>${icon(workers ? 'building' : 'pending',true,14)}<span>${workers ? `<strong>${plural(workers,'worker')}</strong> running` : 'No workers running'}${threads.discoveryOk === false ? ' <span class="sub">· could not list the coordinator’s workers</span>' : ''}</span></li></ul>`
    : `<p>${waiting(threads) ?? 'T3 could not be read just now.'}</p>`}</section>`;
  const checked = $('#live-sync-checked');
  checked.innerHTML = label.html;
  checked.title = label.title;
  $('#live-sync-body').innerHTML = `${teamHtml}<section><h3>Production release${release?.stale ? ' · last known' : ''}</h3>${releaseHtml}</section>
    <section><h3>Recent pull requests${pulls?.stale ? ' · last known' : ''}</h3>${pullsHtml}</section>
    <section><h3>File leases${groups.length ? ` · ${plural(leases.items.length,'file')} in ${plural(groups.length,'group')}` : ''}</h3>${leasesHtml}</section>`;
}
$('#live-sync-body').addEventListener('toggle', event => {
  const group = event.target.closest?.('[data-lease-group]');
  if (!group) return;
  const index = Number(group.dataset.leaseGroup);
  if (group.open) view.openLeases.add(index);
  else view.openLeases.delete(index);
}, true);
function applyLiveSync(data) {
  if (!data?.enabled && !liveSync?.enabled) return;
  const next = JSON.stringify(data ?? null);
  if (next === JSON.stringify(liveSync)) return;
  liveSync = data;
  renderLineage();
  if (snapshot) {
    render(JSON.parse(snapshot));
    withPreservedFocus(renderLiveSync);
  }
}
async function refreshLiveSync() {
  const revision = ++liveRevision;
  try {
    const response = await fetch('/api/live-sync', {cache:'no-store'});
    if (response.ok) {
      const data = await response.json();
      if (revision === liveRevision) applyLiveSync(data);
    }
  } catch {}
}

function batchCards() {
  for (const button of $('#batch-filters').children) {
    button.setAttribute('aria-pressed', String(button.dataset.batch === view.batch));
  }
  const batch = state.batches.find(item => batchId(item) === view.batch);
  const previous = $('#batches .batch')?.id;
  if (previous && view.tab === 'batches') scrollPositions.set(previous.replace('batch-','tasks-'),$('.batch-body').scrollTop);
  $('#task-filters').hidden = !batch;
  if (!batch) {
    $('#batches').innerHTML = `<div class="batch-grid">${batchCompareCards()}</div>`;
    return;
  }
  const key = 'batch-' + batchId(batch);
  const sections = (batch.sections ?? []).map(section => sliceRows(section,key)).join('');
  const story = batchStory(batch);
  const status = batchState(batch);
  const issueUrl = batch.issue_url ?? projectGithubUrl('issues',batch.issue);
  const prUrl = batch.pr_url ?? projectGithubUrl('pull',batch.pr);
  $('#batches').innerHTML = `<article class="batch" id="${esc(key)}">
    <header class="batch-header">
      <div class="card-head">
        <h2 class="batch-title">${batch.explain ? `<button type="button" class="explain-trigger" ${toggleAttrs(key,batch.explain)}>${esc(batch.name)} ${hint}</button>` : esc(batch.name)}</h2>
        <div class="batch-links">${issueUrl ? dashboardLink(issueUrl, batch.issue ? `#${batch.issue} ↗` : 'Issue ↗', 'chip') : ''}
        ${prUrl ? dashboardLink(prUrl, 'PR ↗', 'chip') : ''}</div>
      </div>
      <div class="batch-meta">${stateTag(status)}<span>${boardModel.batchProgress(batch,status)}% complete</span>${etaTime(batch.eta, status === 'done')}
        ${batch.liveDeployment ? deploymentBadge(batch.liveDeployment) : ''}
        ${batch.livePull ? `<span>${esc(batch.livePull.note)}</span>` : ''}
        ${batch.tests ? `<span>${icon('done',true,12)}${esc(batch.tests)}${/^[\d,]+\s*\/\s*[\d,]+$/.test(batch.tests) ? ' checks passing' : ''}</span>` : ''}
        ${Number.isFinite(batch.seconds) && !story ? `<span>${formatDuration(batch.seconds)} test run</span>` : ''}
        ${batch.head ? `<span class="mono" title="Latest checked version">${/^[0-9a-f]{7,40}$/i.test(batch.head) ? 'commit ' : ''}${esc(batch.head)}</span>` : ''}
      </div>
      ${bar(boardModel.batchProgress(batch,status),status)}${story ? '' : steps(batch)}
    </header>
    <div class="batch-body" tabindex="0" aria-label="Batch story and tasks" role="region">
      ${drawer(key,batch.explain,batch.name)}${story}${slicePlan(batch)}
      <section aria-labelledby="batch-tasks-title"><div class="batch-tasks-head"><h3 class="batch-tasks-title" id="batch-tasks-title">Tasks</h3></div>
        ${sections || '<p class="empty">No tasks match this filter.</p>'}
      </section>
    </div>
  </article>`;
  $('.batch-body').scrollTop = scrollPositions.get('tasks-'+view.batch) ?? 0;
}

// Batch identity palette stays off all status hues (blue, green, purple, orange, yellow, red stay reserved for progress/status).
const laneColors = [
  ['#a81c5a','#f472b6'], // rose pink
  ['#b54479','#fbcfe8'], // soft blush pink
  ['#6c584c','#d8c5b4'], // warm taupe / champagne
  ['#525d6d','#cbd5e1'], // cool pewter / silver
  ['#b81d78','#f9a8d4'], // magenta pink
  ['#5c4338','#bfa38f'], // warm cocoa
];
const milestoneHours = new Intl.DateTimeFormat('en-US',{hour:'numeric',minute:'2-digit'});
const milestoneExact = new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'});

const minute = 60_000, dayMs = 86_400_000;
const milestoneDay = new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',hour:'numeric'});
const milestoneDate = new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric'});
let timelineBatches = [];
let timelineEvents = [];
let wfTips = new Map();

function milestoneEvent(raw) {
  const label = String(raw.label ?? raw.title ?? '');
  const batchField = String(raw.batch ?? raw.issue ?? '');
  const batchIds = /^(?:all(?: batches)?|cross-batch)$/i.test(batchField) || /\ball (?:\w+ )?batches\b/i.test(label)
    ? timelineBatches.map(batch => batch.id)
    : timelineBatches.filter(batch => batch.id === batchField.replace(/^#/,'') ||
        !!batchField && batch.label.toLowerCase() === batchField.toLowerCase() ||
        batch.pattern?.test(batchField || label)).map(batch => batch.id);
  const [logged, next] = label.split(/\s+→\s+/,2);
  const explicit = raw.status == null ? undefined : statusInfo(raw.status).key;
  // Explicit status always wins. When inferring, active-work words beat a stray "pass" inside "(19/30 pass) → fixing".
  // A short tail after the arrow ("→ fixing") is this item's own state; a longer one describes what it unlocked.
  const tail = next && next.trim().split(/\s+/).length <= 3 ? next : '';
  const own = `${logged} ${tail}`;
  const status = explicit ?? (
    /\bblocked\b/i.test(own) ? 'blocked' :
    /awaiting|waiting (?:on|for)|review requested|needs approval/i.test(own) ? 'review' :
    /\b(?:fixing|fix round|fix underway|running|launch(?:ed)?|start(?:ed)?|building|in progress|underway)\b/i.test(own) ? 'building' :
    /\b(?:merged|deployed|green|complet(?:e|ed)|done|settled|verified|approved|pass(?:ed)?|committed)\b/i.test(logged) ? 'done' : 'review'
  );
  return {
    id:JSON.stringify([raw.at,raw.title ?? label]),
    at:raw.at,
    time:raw.at ? Date.parse(raw.at) : NaN,
    batchIds,
    status,
    inferred:explicit === undefined,
    title:raw.title ?? logged,
    summary:raw.summary ?? raw.note ?? (logged || raw.title),
    next:raw.next ?? raw.unlocks ?? next ?? '',
  };
}

function laneStyle(lane) {
  return lane ? ` style="--lane:${esc(lane.color)}"` : '';
}

function batchPills(ids) {
  const batches = timelineBatches.filter(batch => ids.includes(batch.id));
  if (!batches.length) return '';
  if (batches.length > 1 && batches.length === timelineBatches.length) return '<span class="timeline-batch">All batches</span>';
  return batches.map(batch => `<span class="timeline-batch"${laneStyle(batch)}>${esc(batch.label)}</span>`).join('');
}

// One color per workstream, shared by the Runs selector, Timeline lanes and History badges:
// the configured lane color when there is one, otherwise a fixed palette slot by the batch's position.
function workstreamLanes() {
  const escapePattern = value => String(value).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const positions = new Map(state.batches.map((batch, i) => [batchId(batch), i]));
  const lanes = state.config.timelineLanes ?? state.batches.map(batch => ({
    id:batchId(batch),
    label:batchLabel(batch),
    pattern:[batch.issue && `#${escapePattern(batch.issue)}\\b`,batch.name && escapePattern(batch.name)].filter(Boolean).join('|'),
  }));
  return lanes.map(({id,label,pattern,colorLight,colorDark}, index) => {
    const slot = positions.get(String(id)) ?? -1;
    const [light,dark] = laneColors[(slot >= 0 ? slot : index) % laneColors.length];
    let matcher;
    try { if (pattern) matcher = new RegExp(pattern,'i'); } catch {}
    return {
      id:String(id), label:label ?? String(id), pattern:matcher,
      color:`light-dark(${CSS.supports('color',colorLight) ? colorLight : light},${CSS.supports('color',colorDark) ? colorDark : dark})`,
    };
  });
}
function batchColor(batch) {
  const lane = timelineBatches.find(entry => entry.id === batchId(batch));
  if (lane) return lane.color;
  const [light,dark] = laneColors[Math.max(0,state.batches.indexOf(batch)) % laneColors.length];
  return `light-dark(${light},${dark})`;
}

function timeline() {
  timelineBatches = workstreamLanes();
  if (view.timelineBatch !== 'all' && !timelineBatches.some(batch => batch.id === view.timelineBatch)) view.timelineBatch = 'all';
  // A guessed status never shows a finished workstream's history as still in review or building.
  const finished = new Set(state.batches.filter(batch => batchState(batch) === 'done').map(batchId));
  timelineEvents = state.milestones.map(milestoneEvent).map(event =>
    event.inferred && event.status !== 'blocked' && event.batchIds.length && event.batchIds.every(id => finished.has(id)) ? {...event, status:'done'} : event
  ).sort((a,b) =>
    (Number.isFinite(b.time) ? b.time : -Infinity) - (Number.isFinite(a.time) ? a.time : -Infinity));
  pendingPanes.set('timeline', renderTimelineSelection);
  renderLiveHistory();
  if (historyDialog.open) renderHistoryDialog();
}

function renderTimelineSelection() {
  const filter = view.timelineBatch;
  const shown = timelineEvents.filter(event => filter === 'all' || event.batchIds.includes(filter));
  const indices = new Map(timelineEvents.map((event,index) => [event,index]));
  const spine = $('#timeline');
  const focus = document.activeElement?.id;
  const scroll = spine.scrollTop;
  $('#timeline-filters').innerHTML = [{id:'all',label:'All'}, ...timelineBatches]
    .map(lane => `<button id="timeline-filter-${esc(lane.id)}" type="button"${lane.id === 'all' ? '' : laneStyle(lane)} data-timeline-batch="${esc(lane.id)}" aria-pressed="${filter === lane.id}">${esc(lane.label)}</button>`).join('');
  spine.innerHTML = shown.length ? `<ol class="timeline-spine-list">${shown.map(event => `<li>
    <button type="button" data-milestone="${indices.get(event)}" aria-controls="timeline-callout">
      <span class="timeline-spine-icon"${laneStyle(event.batchIds.length === 1 ? timelineBatches.find(batch => batch.id === event.batchIds[0]) : undefined)}>${icon(event.status)}</span>
      <span><strong>${esc(event.title)}</strong><span class="timeline-batches">${batchPills(event.batchIds)}</span></span>
      ${milestoneTimeTag(event)}
    </button></li>`).join('')}</ol>` : '<p class="empty">No milestones for this batch yet.</p>';
  spine.scrollTop = scroll;
  const active = shown.find(event => event.id === view.milestone) ?? shown[0];
  view.milestone = active?.id;
  renderWaterfall();
  showMilestone(active);
  if (focus) document.getElementById(focus)?.focus({preventScroll:true});
}

/* Waterfall: workstreams cascade milestone to milestone. */
const spanText = ms => fmtElapsed(Math.max(0, ms) / 1000);
function workWaterfallRows() {
  const now = Date.now();
  const indices = new Map(timelineEvents.map((event,index) => [event,index]));
  const lanes = timelineBatches.filter(lane => view.timelineBatch === 'all' || lane.id === view.timelineBatch);
  return lanes.map(lane => {
    const events = timelineEvents.filter(event => Number.isFinite(event.time) && event.batchIds.includes(lane.id)).sort((a,b) => a.time - b.time);
    if (!events.length) return null;
    const batch = state.batches.find(entry => batchId(entry) === lane.id);
    const finished = batch ? batchState(batch) === 'done' : false;
    // A finished workstream's steps all completed, whatever word each milestone used at the time.
    const segs = events.map((event, i) => {
      const next = events[i + 1];
      const end = next ? next.time : finished ? event.time + 5 * minute : Math.max(now, event.time + minute);
      const open = !next && !finished;
      const shown = finished ? 'done' : event.status;
      return {start:event.time, end, label:finished ? `✓ ${event.title}` : event.title, color:statusInfo(shown).color, cls:finished ? 'done' : open ? 'active' : '',
        attrs:`data-milestone="${indices.get(event)}" aria-controls="timeline-callout"`,
        aria:`${lane.label}: ${event.title}. ${spanText(end - event.time)}${open ? ' so far' : ''}.`,
        tip:`<strong>${esc(event.title)}</strong><dl><dt>Status</dt><dd>${esc(finished ? 'Done · finished workstream' : statusInfo(event.status).label)}</dd><dt>When</dt><dd>${esc(milestoneExact.format(event.time))}</dd><dt>${next ? 'Until next step' : open ? 'Running' : 'Last step'}</dt><dd>${esc(spanText(end - event.time))}${open ? ' so far' : ''}</dd></dl>`};
    });
    return {first:events[0].time, name:`<div${laneStyle(lane)}><strong>${esc(lane.label)}</strong><small>${esc(batch ? statusInfo(batchState(batch)).label : plural(events.length,'milestone'))}</small></div>`, segs};
  }).filter(Boolean).sort((a,b) => a.first - b.first);
}
let wfHtml = '', wfDeferred = false;
let wfTrack;
function renderWaterfall(measuredTrack) {
  const box = $('#waterfall');
  if (!box || !state) return;
  // Never rebuild bars under the pointer: the redraw waits until it leaves, so hover and tooltips stay put.
  if (box.matches(':hover') && box.querySelector('.wf-bar')) { wfDeferred = true; return; }
  wfDeferred = false;
  const rows = workWaterfallRows();
  $('#timeline-filters').hidden = false;
  $('#timeline-callout').hidden = !timelineEvents.length;
  wfTips = new Map();
  if (!rows.length) {
    wfHtml = '';
    box.innerHTML = '<p class="empty-note">No timed work yet. Bars appear here as soon as work starts.</p>';
    $('#timeline-axis-range').textContent = 'Local time';
    return;
  }
  const start = Math.min(...rows.flatMap(row => row.segs.map(seg => seg.start)));
  const end = Math.max(start + 5 * minute, ...rows.flatMap(row => row.segs.map(seg => seg.end)));
  const span = end - start;
  const pct = time => (time - start) / span * 100;
  // Tick spacing comes from the real track width, so axis labels never run into each other; a day label needs more room than a time.
  // Hours within a day, day and hour within about a week, the date alone beyond that.
  const format = span < 20 * 60 * minute ? milestoneHours : span < 10 * 24 * 60 * minute ? milestoneDay : milestoneDate;
  const labelWidth = format === milestoneHours ? 64 : format === milestoneDay ? 92 : 56;
  const stacked = matchMedia('(max-width:560px)').matches;
  const known = wfTrack?.box === box.clientWidth ? wfTrack.track : undefined;
  const trackWidth = measuredTrack ?? known ?? Math.max(120, (box.clientWidth || 640) - (stacked ? 0 : 210));
  const maxTicks = Math.max(1, Math.floor(trackWidth / labelWidth));
  const steps = [1,2,5,10,15,30,60,120,240,360,720,1440,2880,10080];
  const stepMs = (steps.find(size => span / (size * minute) <= maxTicks) ?? 20160) * minute;
  const ticks = [];
  for (let time = Math.ceil(start / stepMs) * stepMs; time <= end; time += stepMs) ticks.push(time);
  $('#timeline-axis-range').textContent = `${span >= 2 * dayMs ? plural(Math.round(span / dayMs),'day') : spanText(span)} shown · local time`;
  // A track too narrow for two tick labels names its two ends instead of leaving the axis blank.
  const ends = ticks.length < 2;
  const endFormat = format === milestoneHours ? milestoneHours : milestoneDate;
  const lines = ends ? '' : ticks.map(time => `<i class="wf-line" style="left:${pct(time).toFixed(3)}%"></i>`).join('');
  // Labels sit centred on their tick. One that would leave the track hangs inward from its tick instead, and a label that would
  // cover its neighbour is left out; the closing label wins that contest so the axis always names where it ends.
  const placed = [];
  (ends ? [] : ticks).forEach((time, index) => {
    const x = pct(time) / 100 * trackWidth;
    const shift = x < labelWidth / 2 ? 0 : x + labelWidth / 2 > trackWidth ? -100 : -50;
    const from = x + labelWidth * shift / 100;
    const covers = () => placed.length > 0 && from < placed.at(-1).to;
    if (covers() && index === ticks.length - 1 && placed.length > 1) placed.pop();
    if (from >= 0 && !covers()) placed.push({time, shift, to:from + labelWidth});
  });
  const tick = (left, shift, text) => `<span style="left:${left};transform:${shift ? `translateX(${shift}%)` : 'none'}">${esc(text)}</span>`;
  const labels = ends
    ? `${tick('0',0,endFormat.format(start))}${trackWidth >= 2 * labelWidth ? tick('100%',-100,endFormat.format(end)) : ''}`
    : placed.map(({time, shift}) => tick(`${pct(time).toFixed(3)}%`,shift,format.format(time))).join('');
  const html = `<div class="wf-grid">
    <div class="wf-axis" aria-hidden="true"><span></span><div class="wf-ticks">${labels}</div></div>
    ${rows.map((row, r) => `<div class="wf-row"><div class="wf-name">${row.name}</div><div class="wf-track">${lines}${row.segs.map((seg, i) => {
      const id = `wf-${r}-${i}`;
      wfTips.set(id, seg.tip);
      const left = Math.min(99.5, pct(seg.start)), width = Math.max(0, Math.min(100 - left, pct(seg.end) - left));
      return `<button type="button" class="wf-bar ${seg.cls}" id="${id}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%;--c:${seg.color}" ${seg.attrs} aria-label="${esc(seg.aria)}"><span>${esc(seg.label)}</span></button>`;
    }).join('')}</div></div>`).join('')}
  </div>`;
  if (html === wfHtml && box.querySelector('.wf-grid')) return;
  wfHtml = html;
  box.innerHTML = html;
  // The first pass estimates the track; if the real one differs, lay the axis out again against what was measured, and remember it.
  const actual = box.querySelector('.wf-ticks')?.clientWidth;
  if (actual) {
    wfTrack = {box:box.clientWidth, track:actual};
    if (measuredTrack === undefined && Math.abs(actual - trackWidth) > 2) return renderWaterfall(actual);
  }
  // A bar too narrow for a readable label shows none; its tooltip and accessible name still carry it.
  for (const bar of box.querySelectorAll('.wf-bar')) bar.classList.toggle('tight', bar.offsetWidth < 48);
  for (const bar of box.querySelectorAll('[data-milestone]')) {
    bar.setAttribute('aria-pressed',String(timelineEvents[bar.dataset.milestone]?.id === view.milestone));
  }
}
const wfTip = $('#wf-tip');
function showWfTip(bar, x, y) {
  const tip = wfTips.get(bar.id);
  if (!tip) return;
  wfTip.innerHTML = tip;
  wfTip.hidden = false;
  const rect = wfTip.getBoundingClientRect();
  const margin = 8;
  const left = Math.max(margin, Math.min(x + 12, innerWidth - rect.width - margin));
  const top = y + 16 + rect.height > innerHeight - margin ? y - rect.height - 12 : y + 16;
  wfTip.style.left = left + 'px';
  wfTip.style.top = Math.max(margin, top) + 'px';
}
const hideWfTip = () => { wfTip.hidden = true; };
$('#waterfall').addEventListener('pointermove', event => {
  const bar = event.target.closest('.wf-bar');
  if (bar && event.pointerType !== 'touch') showWfTip(bar, event.clientX, event.clientY);
  else hideWfTip();
});
$('#waterfall').addEventListener('pointerleave', () => {
  hideWfTip();
  if (wfDeferred) requestAnimationFrame(renderWaterfall);
});
$('#waterfall').addEventListener('focusin', event => {
  const bar = event.target.closest('.wf-bar');
  if (!bar) return;
  const rect = bar.getBoundingClientRect();
  showWfTip(bar, rect.left + Math.min(rect.width / 2, 40), rect.bottom - 8);
});
$('#waterfall').addEventListener('focusout', hideWfTip);
$('#waterfall').addEventListener('scroll', hideWfTip, true);

function milestoneTimeTag(event, withSeconds = false) {
  if (!Number.isFinite(event.time)) return '<span class="sub">Time unavailable</span>';
  return `<time datetime="${esc(event.at)}" title="${esc(milestoneExact.format(event.time))}">${withSeconds ? milestoneExact.format(event.time) : esc(stampText(event.time))}</time>`;
}

function showMilestone(event) {
  const callout = $('#timeline-callout');
  if (!event) {
    callout.innerHTML = '<p>No milestone selected.</p>';
    return;
  }
  callout.innerHTML = `
    <div><div class="timeline-context">${icon(event.status)}${batchPills(event.batchIds)}${milestoneTimeTag(event,true)}</div><h3>${esc(event.title)}</h3></div>
    ${event.summary && event.summary !== event.title ? `<div><strong>What happened</strong><p>${esc(event.summary)}</p></div>` : ''}
    ${event.next ? `<div><strong>What it unlocked</strong><p>${esc(event.next)}</p></div>` : ''}`;
  for (const target of $('#timeline-panel').querySelectorAll('[data-milestone]')) {
    target.setAttribute('aria-pressed',String(timelineEvents[target.dataset.milestone]?.id === view.milestone));
  }
}

const timelinePanel = $('#timeline-panel');
function timelineTarget(element) {
  return element instanceof Element ? element.closest('[data-milestone]') : null;
}
function pinMilestone(target) {
  const event = timelineEvents[target.dataset.milestone];
  view.milestone = event.id;
  showMilestone(event);
}
timelinePanel.addEventListener('click',event => {
  const filter = event.target.closest('[data-timeline-batch]');
  if (filter) {
    view.timelineBatch = filter.dataset.timelineBatch;
    $('#timeline').scrollTop = 0;
    renderTimelineSelection();
    return;
  }
  const target = timelineTarget(event.target);
  if (target) pinMilestone(target);
});
timelinePanel.addEventListener('keydown',event => {
  const target = timelineTarget(event.target);
  if (target instanceof SVGElement && (event.key === ' ' || event.key === 'Enter')) {
    event.preventDefault();
    pinMilestone(target);
  }
});
timelinePanel.addEventListener('focusin',event => {
  const target = timelineTarget(event.target);
  if (target) showMilestone(timelineEvents[target.dataset.milestone]);
});

function rollout() {
  $('#rollout').closest('.panel').hidden = !state.rollout.length;
  $('#rollout').innerHTML = state.rollout.map(step => {
    const {key:status,color} = statusInfo(step.status);
    const progress = status === 'done' ? 100 : Number.isFinite(step.progress) ? Math.min(99,Math.max(0,step.progress)) : null;
    const key = explainKey('rollout',step.label);
    const content = `${icon(status)}<strong>${esc(step.label)} ${step.explain ? hint : ''}</strong><span>${progress === null ? statusInfo(status).label : progress + '%'}</span>`;
    const header = step.explain ? `<button type="button" class="rollout-head explain-trigger" ${toggleAttrs(key,step.explain)}>${content}</button>` :
      `<div class="rollout-head">${content}</div>`;
    return `<article class="rollout-item" style="--progress-color:${color}">
      ${header}
      ${progress === null ? '' : bar(progress,status,step.label)}
      ${step.note ? `<p class="rollout-note">${esc(step.note)}</p>` : ''}
      ${drawer(key,step.explain,step.label)}
    </article>`;
  }).join('');
  const caption = $('.rollout-caption');
  caption.textContent = state.rollout_caption ?? '';
  caption.hidden = !state.rollout_caption;
}

const guideView = {
  stage:0, step:0, layer:0, traceBatch:'All', traceResult:'all', traceQuery:'',
  ...restored?.guideView,
};
view.guideView = guideView;
const guidePanel = $('#how-it-works-panel');
const guideIcons = new Set([...guidePanel.querySelectorAll('symbol')].map(symbol => symbol.id.slice('guide-'.length)));
let inventory;

function guideIcon(name) {
  return `<svg class="guide-icon" aria-hidden="true" viewBox="0 0 24 24"><use href="#guide-${guideIcons.has(name) ? name : 'checklist'}"/></svg>`;
}

function guideHeading(title, description) {
  return `<header class="guide-heading"><div><h2>${esc(title)}</h2><p>${esc(description)}</p></div></header>`;
}

function guideExample(title, description) {
  return `<div class="guide-example"><strong>${esc(title)}</strong><p>${esc(description)}</p></div>`;
}

function guideOutcome(title, description, warning = false) {
  return `<div class="guide-outcome${warning ? ' warn' : ''}">
    <strong>${guideIcon(warning ? 'warning' : 'check')}${esc(title)}</strong><p>${esc(description)}</p>
  </div>`;
}

function markGuideSelection(key, selected) {
  for (const button of guidePanel.querySelectorAll('button[data-guide-key]')) {
    if (button.dataset.guideKey === key) {
      button.setAttribute('aria-pressed', String(button.dataset.guideValue === String(selected)));
    }
  }
}

function guideButtonAttributes(key, value) {
  return `type="button" data-guide-key="${key}" data-guide-value="${esc(value)}" aria-pressed="${String(guideView[key] === value)}"`;
}

function guideFilter(key, label, options) {
  return `<div class="filters guide-filters" role="group" aria-label="${esc(label)}">${options.map(([value, name]) =>
    `<button ${guideButtonAttributes(key,value)}>${esc(name)}</button>`
  ).join('')}</div>`;
}

function renderAssembly() {
  $('#guide-panel-assembly').innerHTML = `<div class="guide-wrap">
    ${guideHeading('Workflow','Follow the build from the approved drawing to release. Select a stage to see what each workstream recorded.')}
    <div class="guide-card guide-graph">
      <div class="guide-pipeline" role="group" aria-label="Workflow stages">
        ${inventory.stages.map((stage, index) => `<button class="guide-stage" ${guideButtonAttributes('stage',index)} aria-controls="guide-stage-detail">
          ${guideIcon(stage.icon)}<small>${index + 1} · ${esc(stage.tag)}</small><strong>${esc(stage.title)}</strong>
        </button>`).join('')}
      </div>
    </div>
    <article class="guide-card guide-inspector" id="guide-stage-detail" aria-live="polite"></article>
  </div>`;
  renderStageDetail();
}

// An example is a string, a legacy {text, batch, pull}, or {title, detail, url?, jump?:{tab, sub?, batch?, bp?}}.
const jumpLabels = {blueprint:'Open Blueprint', tracer:'View trace rows', slices:'Open slice plan', batches:'Open batch', fleet:'Open Fleet & CI', timeline:'Open timeline'};
function guideJumpButton(jump, index) {
  if (!jump?.tab) return '';
  const kind = jump.tab === 'blueprint' ? 'blueprint' : jump.sub && Object.hasOwn(jumpLabels,jump.sub) ? jump.sub : 'batches';
  if (kind === 'blueprint' && !blueprintTabs.some(button => button.dataset.blueprint === jump.bp)) return '';
  return `<button type="button" class="control" data-guide-jump="${index}">${guideIcon(kind === 'blueprint' ? 'blueprint' : kind === 'tracer' ? 'checklist' : 'branches')} ${esc(jump.label ?? jumpLabels[kind])}</button>`;
}
function guideJump(jump) {
  if (!jump) return;
  if (jump.tab === 'blueprint') {
    const tab = blueprintTabs.find(button => button.dataset.blueprint === jump.bp);
    if (!tab) return;
    selectBlueprint(tab);
    selectTab('blueprints');
    tab.focus({preventScroll:true});
  } else if (jump.tab === 'guide' && jump.sub === 'tracer') {
    const trace = inventory.batches.find(batch => [traceKey(batch), batch.label].includes(String(jump.batch)));
    if (trace) guideView.traceBatch = trace.label;
    selectTab('how-it-works');
    selectGuide('tracer');
    renderTraceRows();
  } else if (jump.sub === 'slices' && jump.batch) openSlicePlan(String(jump.batch));
  else if (jump.batch) selectBatch(String(jump.batch),true);
  else selectTab(jump.sub && leafGroups[jump.sub] ? jump.sub : 'overview');
}
function renderStageDetail() {
  const stage = inventory.stages[guideView.stage];
  // An example names its own workstream (example.batch or example.traceIssue); it never borrows one by list position.
  const examples = (stage.examples ?? []).map((example,index) => {
    const entry = typeof example === 'string' ? {text:example} : example ?? {};
    if (entry.title) {
      const title = entry.url ? dashboardLink(entry.url,`${entry.title} ↗`) : esc(entry.title);
      return `<div class="guide-example"><strong>${title}</strong>${entry.detail ? `<p>${esc(entry.detail)}</p>` : ''}${guideJumpButton(entry.jump,index)}</div>`;
    }
    const key = entry.traceIssue ?? entry.batch;
    const batch = key == null ? null : inventory.batches.find(item => [traceKey(item), item.label, String(item.issue ?? '')].includes(String(key)));
    const issue = batch ? dashboardLink(batch.issue_url ?? projectGithubUrl('issues',batch.issue),batch.label) : '';
    const pull = entry.pull ?? stage.pulls?.[index];
    const link = pull ? dashboardLink(projectGithubUrl('pull',pull),`PR #${pull} ↗`) : '';
    const heading = [issue,link].filter(Boolean).join(' · ');
    return `<div class="guide-example">${heading ? `<strong>${heading}</strong>` : ''}<p>${esc(entry.text ?? entry.summary ?? '')}</p></div>`;
  });
  const facts = [['Who does it',stage.owner],['Tools and skills',stage.tools],['What blocks the next stage',stage.blocker]].filter(([,value]) => value);
  $('#guide-stage-detail').innerHTML = `
    <div class="guide-inspector-copy">
      <h3>${esc(stage.tag)} · ${esc(stage.title)}</h3><p>${esc(stage.purpose)}</p>
      <dl class="guide-facts">${facts.map(([label,value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
    </div>
    ${examples.length ? `<div class="guide-proof"><h4>Recorded examples</h4>
      <div class="guide-examples">${examples.join('')}</div>
    </div>` : ''}`;
}
$('#how-it-works-panel').addEventListener('click', event => {
  const button = event.target.closest('[data-guide-jump]');
  if (!button) return;
  const example = inventory.stages[guideView.stage]?.examples?.[Number(button.dataset.guideJump)];
  guideJump(example?.jump);
});

function renderTracer() {
  const {demo,batches} = inventory;
  const total = batches.reduce((count,batch) => count + batch.rows.length,0);
  const demoRow = demo && batches.find(batch => [traceKey(batch),batch.label].includes(String(demo.batch)))?.rows.find(row => row.id === demo.row);
  $('#guide-tab-tracer').innerHTML = `Actual Tracer <span class="count">${total}</span>`;
  $('#guide-panel-tracer').innerHTML = `<div class="guide-wrap">
    ${guideHeading('Actual tracer','A tracer turns the approved experience into concrete checks. Select a row to explore what it verifies.')}
    ${demo ? `<article class="guide-card guide-demo-card">
      <div class="guide-demo-head">
        <div><span class="guide-row-id">${esc(demo.batch)} · ${esc(demo.row)}</span>
          <h3>${esc(demo.title ?? demoRow?.title ?? 'Trace walkthrough')}</h3></div>
        <button type="button" class="control" id="guide-browse-rows">Browse rows ↓</button>
      </div>
      <h4>Design the check backward</h4>
      <div class="guide-backwards">${(demo.backwards ?? []).map(([label, text]) => guideExample(label,text)).join('')}</div>
      <h4>Run the row forward</h4>
      <div class="guide-demo-steps" role="group" aria-label="Tracer walkthrough">
        ${(demo.steps ?? []).map((step, index) => `<button class="guide-demo-step" ${guideButtonAttributes('step',index)} aria-controls="guide-demo-result">
          <span>${guideIcon(step.icon)}<small>Step ${index + 1}</small></span><strong>${esc(step.title)}</strong>
        </button>`).join('')}
      </div>
      <div class="guide-demo-result" id="guide-demo-result" aria-live="polite"></div>
      <div class="guide-outcomes">
        ${guideOutcome('0 stand-ins · real DB and routes',demo.real)}
        ${guideOutcome('Mocked / stand-in test',demo.mock,true)}
      </div>
    </article>` : ''}
    <section class="guide-card guide-inventory" aria-labelledby="guide-inventory-title">
      <div class="guide-inventory-head">
        <h3 id="guide-inventory-title">All ${total} trace rows</h3>
        <label class="sr" for="guide-trace-search">Search trace rows</label>
        <input class="glossary-search" id="guide-trace-search" type="search" value="${esc(guideView.traceQuery)}" placeholder="Search by row ID, title or behavior">
      </div>
      <div class="guide-filter-group"><strong>Batch</strong>${guideFilter('traceBatch','Trace batch', [['All',`All (${total})`], ...batches.map(b => [b.label,`${b.label} (${b.rows.length})`])])}</div>
      <div class="guide-filter-group"><strong>Result</strong><div id="guide-trace-result-filter"></div></div>
      <p class="guide-proof-note" id="guide-trace-note" hidden></p>
      <p class="guide-results" id="guide-trace-results" role="status"></p>
      <div class="guide-table" id="guide-trace-list" role="list" aria-label="Trace rows"></div>
    </section>
  </div>`;
  $('#guide-browse-rows')?.addEventListener('click', () => {
    $('#guide-trace-search').focus({preventScroll:true});
    $('#guide-inventory-title').scrollIntoView({block:'start'});
  });
  $('#guide-trace-search').addEventListener('input', event => {
    guideView.traceQuery = event.target.value;
    renderTraceRows();
  });
  if (demo?.steps?.length) renderDemoStep();
  renderTraceRows();
}

function renderDemoStep() {
  const step = inventory.demo.steps[guideView.step];
  $('#guide-demo-result').innerHTML = `<div><p>${esc(step.detail)}</p><strong>${esc(step.output)}</strong></div>`;
}

const traceKey = batch => String(batch.id ?? batch.issue ?? batch.label);
const traceLabels = {pass:'Pass', note:'Pass with note', fail:'Fail', blocked:'Blocked', pending:'Pending', settled:'Settled'};
const traceIcons = {pass:'done', note:'building', fail:'blocked', blocked:'blocked', pending:'building', settled:'pending'};
// Each row's own result from state.trace_results (or row.result). "Settled" only means the expected result is approved and no run has reported.
function traceResult(batch, row) {
  const results = state?.trace_results ?? {};
  const byBatch = results[traceKey(batch)] ?? results[batch.label] ?? results[String(batch.issue ?? '')];
  const raw = byBatch?.[row.id] ?? row.result ?? row.proof;
  const value = String((raw && typeof raw === 'object' ? raw.status : raw) ?? '');
  const key = Object.hasOwn(traceLabels, value) ? value :
    /^(pass|proven|ok)/i.test(value) ? 'pass' : /^fail/i.test(value) ? 'fail' : /^block/i.test(value) ? 'blocked' : /^(pend|running)/i.test(value) ? 'pending' : 'settled';
  return {key, note:raw && typeof raw === 'object' ? raw.note ?? '' : ''};
}
function renderTraceRows() {
  const words = guideView.traceQuery.toLowerCase().trim().split(/\s+/);
  const inBatch = inventory.batches.flatMap((batch, index) => guideView.traceBatch !== 'All' && batch.label !== guideView.traceBatch ? []
    : batch.rows.map(row => ({batch, index, row, result:traceResult(batch,row)})));
  const counts = Object.fromEntries(['pass','note','fail','blocked'].map(key => [key, inBatch.filter(entry => entry.result.key === key).length]));
  const filters = [['all',`All (${inBatch.length})`],['pass',`Pass (${counts.pass})`],['fail',`Fail (${counts.fail})`],['blocked',`Blocked (${counts.blocked})`]];
  if (counts.note) filters.push(['note', `With note (${counts.note})`]);
  if (!filters.some(([key]) => key === guideView.traceResult)) guideView.traceResult = 'all';
  $('#guide-trace-result-filter').innerHTML = guideFilter('traceResult','Trace result', filters);
  const rows = inBatch.filter(({batch,row,result}) => {
    if (guideView.traceResult !== 'all' && result.key !== guideView.traceResult) return false;
    const content = [batch.label,batch.title,row.id,row.title,row.summary,traceLabels[result.key]].join(' ').toLowerCase();
    return words.every(word => content.includes(word));
  }).map(({batch,index,row,result}) => {
    const key = `${traceKey(batch)}:${row.id}`;
    const open = view.traceRow === key;
    const detailId = 'trace-detail-' + domId(key);
    return `<div class="guide-row-wrap" role="listitem"><button type="button" class="guide-row" data-row-batch="${index}" data-row-id="${esc(row.id)}" aria-expanded="${open}" aria-controls="${detailId}">
        <span class="guide-row-id">${esc(batch.label)} · ${esc(row.id)}</span>
        <span class="guide-row-title">${esc(row.title)}</span>
        <span class="guide-status ${result.key}">${icon(traceIcons[result.key],true,13)}${traceLabels[result.key]}</span>
      </button>${open ? `<div class="guide-row-detail" id="${detailId}">
        <p>${esc(row.summary)}</p>${result.note ? `<p><strong>Latest run:</strong> ${esc(result.note)}</p>` : ''}
        <span class="guide-source">${esc(batch.title ?? batch.label)}${batch.source ? ` · ${esc(batch.source)}` : ''}${row.line ? ` · Line ${esc(row.line)}` : ''}</span>
      </div>` : ''}</div>`;
  });
  const note = inventory.batches.find(batch => batch.label === guideView.traceBatch)?.proofNote;
  $('#guide-trace-note').textContent = note ?? '';
  $('#guide-trace-note').hidden = !note;
  $('#guide-trace-results').textContent = rows.length === 0 ? 'No matching rows.' :
    `${rows.length} ${rows.length === 1 ? 'row' : 'rows'} · Select a row to see what it checks.`;
  const list = $('#guide-trace-list');
  const scroll = list.scrollTop;
  list.innerHTML = rows.join('');
  list.scrollTop = scroll;
  syncHash();
}

// Row detail opens inline under the row instead of in a near-empty dialog.
function showTraceRow(button) {
  const batch = inventory.batches[Number(button.dataset.rowBatch)];
  const key = `${traceKey(batch)}:${button.dataset.rowId}`;
  view.traceRow = view.traceRow === key ? null : key;
  withPreservedFocus(renderTraceRows);
}

function renderTestLayers() {
  const tierWidths = [26,22,18,14,10];
  $('#guide-panel-tests').innerHTML = `<div class="guide-wrap">
    ${guideHeading('Test layers','Each layer answers a different question about the project. Select a layer for its commands, checks and recorded runs.')}
    <div class="guide-layer-grid">
      <div class="guide-card guide-graph guide-funnel" role="group" aria-label="Test layers">
        <svg class="guide-funnel-art" viewBox="0 0 64 ${inventory.layers.length * 60 - 5}" preserveAspectRatio="none" aria-hidden="true">
          ${inventory.layers.map((_, index) => {
            const top = tierWidths[index] ?? 10, bottom = tierWidths[index + 1] ?? 10, y = index * 60;
            return `<g><path d="M${32-top} ${y+1}H${32+top}L${32+bottom} ${y+54}H${32-bottom}Z"/>
              <text x="32" y="${y+33}" text-anchor="middle">${index + 1}</text></g>`;
          }).join('')}
        </svg>
        ${inventory.layers.map((layer, index) => `<button class="guide-layer" ${guideButtonAttributes('layer',index)} aria-controls="guide-layer-detail">
          <strong>${esc(layer.title)}</strong><small>${esc(layer.stats)}</small>
        </button>`).join('')}
      </div>
      <article class="guide-card guide-test-card" id="guide-layer-detail" aria-live="polite"></article>
    </div>
  </div>`;
  renderLayerDetail();
}

function renderLayerDetail() {
  const layer = inventory.layers[guideView.layer];
  for (const [index, tier] of [...document.querySelectorAll('.guide-funnel-art g')].entries()) {
    tier.classList.toggle('selected',index === guideView.layer);
  }
  const parity = guideView.layer === 0;
  const icons = parity ? ['database','database','join'] : ['blueprint','branches','checklist'];
  $('#guide-layer-detail').innerHTML = `
    <h3>${esc(layer.title)}</h3><p>${esc(layer.intro)}</p>
    <p><strong>${esc(layer.stats)}</strong> · ${esc(layer.timing)}</p>
    <code class="guide-command">${esc(layer.command)}</code>
    <p class="guide-implementation">${esc(layer.implementation)}</p>
    <div class="guide-card guide-graph guide-test-diagram">
      <div class="guide-compare-flow${parity ? ' parity' : ''}">
        <svg class="guide-connections" viewBox="0 0 300 100" preserveAspectRatio="none" aria-hidden="true">
          ${parity ? '<path d="M75 25V48H225V25 M150 48v27m-4-6 4 6 4-6"/>' :
            '<path d="M50 49H250 M96 43l5 6-5 6 M196 43l5 6-5 6"/>'}
        </svg>
        ${(layer.flow ?? []).map(([label,text], index) => `<div class="guide-example">
          ${guideIcon(icons[index])}<strong>${esc(label)}</strong><span>${esc(text)}</span>
        </div>`).join('')}
      </div>
      <div class="guide-outcomes">${guideOutcome('Pass',layer.passes)}${guideOutcome('Fail',layer.fails,true)}</div>
    </div>
    <h4>What runs</h4>
    <ul class="guide-suite-list">${(layer.suites ?? []).map(([name, description]) => `<li><code>${esc(name)}</code><p>${esc(description)}</p></li>`).join('')}</ul>
    <h4>Recorded runs</h4>
    <table class="guide-runs"><thead><tr><th scope="col">Run</th><th scope="col">Result</th><th scope="col">Time or proof</th></tr></thead>
      <tbody>${(layer.runs ?? []).map(([name,result,note,url]) => `<tr><th scope="row">${url ? dashboardLink(url,`${name} ↗`) : esc(name)}</th><td>${esc(result)}</td><td>${esc(note)}</td></tr>`).join('')}</tbody>
    </table>`;
}

/* Live › Bugs Caught: review catches told as short stories. */
// Per workstream: catches counted in its review metric versus catch stories written for it.
function catchLedger() {
  if (!state || !boardModel) return [];
  return state.batches.map(batch => {
    const row = boardModel.reviewCounts(batch,boardModel.storyForBatch(batch,inventory),state.quality);
    return {batch, counted:Number.isFinite(row?.total) ? row.total : 0, written:batchFindings(batch).length};
  });
}
function renderLiveBugs() {
  const box = $('#live-bugs');
  const findings = inventory?.findings ?? [];
  const ledger = catchLedger();
  const counted = ledger.reduce((sum,entry) => sum + entry.counted,0);
  if (!findings.length && !counted) { box.replaceChildren(); return; }
  const batches = [...new Set(findings.map(finding => finding.batch).filter(Boolean))];
  if (view.bugBatch !== 'All' && !batches.includes(view.bugBatch)) view.bugBatch = 'All';
  const shown = findings.filter(finding => view.bugBatch === 'All' || finding.batch === view.bugBatch);
  // Say plainly where the count and the stories disagree, in either direction, so neither number reads as the whole truth.
  const gaps = ledger.filter(entry => entry.counted !== entry.written).map(({batch,counted,written}) => counted > written
    ? `${batchLabel(batch)}: ${plural(counted,'catch','catches')} counted in review, ${written ? `only ${written}` : 'none'} written up yet.`
    : `${batchLabel(batch)}: ${plural(written,'written story','written stories')}, ${counted ? `only ${counted}` : 'none'} counted in its review metric yet.`);
  const extraChecks = inventory?.extraChecks || inventory?.brokerageChecks || [];
  const step = (cls, label, text) => text ? `<div class="${cls}"><dt>${label}</dt><dd>${esc(text)}</dd></div>` : '';
  box.innerHTML = `<header class="pane-head"><h2>Bugs caught before ship</h2><span class="sub">${plural(findings.length,'written-up catch','written-up catches')} · ${counted} counted in review</span></header>
    <p class="pane-note">Each card is a real problem an independent check caught before it reached partners: what could have gone wrong, who caught it, what changed, and how the fix was proven.</p>
    ${gaps.length ? `<ul class="plain-list catch-gaps" role="status">${gaps.map(text => `<li>${esc(text)}</li>`).join('')}</ul>` : ''}
    ${batches.length > 1 ? `<div class="filters" role="group" aria-label="Filter catches by workstream">${['All',...batches].map(batch =>
      `<button type="button" data-bug-batch="${esc(batch)}" aria-pressed="${view.bugBatch === batch}">${esc(batch)}${batch === 'All' ? '' : ` <span class="count">${findings.filter(f => f.batch === batch).length}</span>`}</button>`).join('')}</div>` : ''}
    ${findings.length ? '' : '<p class="empty">No catch stories have been written yet.</p>'}
    <div class="bug-cards">${shown.map(finding => {
      const risk = String(finding.risk ?? '');
      return `<article class="bug-card">
        <div class="bug-meta">${finding.batch ? `<span class="chip">${esc(finding.batch)}</span>` : ''}${risk ? `<span class="chip risk-${esc(risk.toLowerCase())}">${esc(risk)} risk</span>` : ''}</div>
        <h3>${esc(finding.title ?? finding.summary ?? 'Review catch')}</h3>
        <dl class="bug-flow">${step('bad','What could have gone wrong',finding.before)}${step('','Who caught it',finding.caught)}${step('good','What changed',finding.after)}${step('','How we know it is fixed',finding.proof)}</dl>
      </article>`;
    }).join('')}</div>
    ${extraChecks.length ? `<details class="guide-card guide-controls-note"><summary>Related checks</summary>
      <ul>${extraChecks.map(check => `<li><strong>${esc(check.title)}</strong> · ${esc(check.detail)}</li>`).join('')}</ul></details>` : ''}`;
}
$('#live-bugs').addEventListener('click', event => {
  const button = event.target.closest('[data-bug-batch]');
  if (!button) return;
  view.bugBatch = button.dataset.bugBatch;
  renderLiveBugs();
});

/* Live › Rollout & History: compact preview, full-screen readable history on demand. */
const historyDialog = $('#history-dialog');
function renderLiveHistory() {
  const box = $('#live-history');
  const latest = timelineEvents.slice(0, 5);
  box.innerHTML = `<h2>History <span class="sub">· ${plural(timelineEvents.length,'update')}</span></h2>
    ${latest.length ? `<ol class="hist-mini">${latest.map(event => `<li>${icon(event.status,false,14)}<span><strong>${esc(event.title)}</strong><span class="timeline-batches">${batchPills(event.batchIds)}</span></span>${milestoneTimeTag(event)}</li>`).join('')}</ol>` : '<p class="empty">No milestones yet.</p>'}
    ${timelineEvents.length ? '<button type="button" class="control" id="open-history">Open Full History</button>' : ''}`;
}
// Show the next recorded rollout step and the three newest changes without
// inferring a release date or treating a merged pull request as deployed.
function renderRecent() {
  const box = $('#recent');
  const upcoming = state.rollout.find(step => step.status !== 'done');
  const latest = timelineEvents.slice(0, 3);
  box.hidden = !latest.length && !upcoming;
  box.innerHTML = `${upcoming ? `<button type="button" class="next-step" data-live-jump="rollout">
      <span class="eyebrow">Next rollout step</span>
      <strong>${icon(upcoming.status)} ${esc(upcoming.label)}</strong>
      ${upcoming.explain?.now ? `<span class="next-note">${esc(upcoming.explain.now)}</span>` : ''}
    </button>` : ''}
    ${latest.length ? `<header><h2 id="recent-title">Recent changes</h2><button type="button" class="link-btn" id="recent-history" aria-haspopup="dialog">View history</button></header>
    <ol>${latest.map(event => `<li>${icon(event.status)}<div>${milestoneTimeTag(event)}<p>${esc(event.title)}</p></div></li>`).join('')}</ol>` : ''}`;
  if (latest.length) box.setAttribute('aria-labelledby','recent-title');
  else box.removeAttribute('aria-labelledby');
}
function renderHistoryDialog() {
  const lanes = [{id:'all',label:'All'}, ...timelineBatches];
  if (!lanes.some(lane => lane.id === view.historyBatch)) view.historyBatch = 'all';
  $('#history-filters').innerHTML = lanes.length > 2 ? lanes.map(lane =>
    `<button type="button" data-history-batch="${esc(lane.id)}"${lane.id === 'all' ? '' : laneStyle(lane)} aria-pressed="${view.historyBatch === lane.id}">${esc(lane.label)}</button>`).join('') : '';
  const shown = timelineEvents.filter(event => view.historyBatch === 'all' || event.batchIds.includes(view.historyBatch));
  $('#history-list').innerHTML = shown.map(event => `<li class="hd-item">${milestoneTimeTag(event)}${icon(event.status)}<div>
      <h3>${esc(event.title)}</h3>
      <div class="hd-meta"><span class="timeline-batches">${batchPills(event.batchIds)}</span><span>${esc(statusInfo(event.status).label)}</span></div>
      ${event.summary && event.summary !== event.title ? `<p>${esc(event.summary)}</p>` : ''}
      ${event.next ? `<p><strong>Unlocked:</strong> ${esc(event.next)}</p>` : ''}
    </div></li>`).join('') || '<li class="empty">Nothing recorded for this workstream yet.</li>';
}
document.addEventListener('click', event => {
  if (event.target.closest('#open-history, #recent-history')) {
    if (event.target.closest('#recent-history')) view.historyBatch = 'all';
    renderHistoryDialog();
    hidePopover();
    historyDialog.showModal();
    return;
  }
  const filter = event.target.closest('[data-history-batch]');
  if (filter) {
    view.historyBatch = filter.dataset.historyBatch;
    renderHistoryDialog();
  }
});
historyDialog.addEventListener('click', event => { if (event.target === historyDialog) historyDialog.close(); });

/* Live subtabs: one screen of primary information, the rest one click away. */
const liveTabsDef = [['workstreams','Workstreams'],['deps','Dependencies'],['bugs','Bugs Caught','Bugs'],['rollout','Rollout & History','Rollout']];
// A narrow window shows only the first word of a long label; the rest stays in the markup.
const tabLabel = (label, short) => short ? `<span>${esc(short)}<span class="tab-extra">${esc(label.slice(short.length))}</span></span>` : esc(label);
function liveTabAvailable(key) {
  if (key === 'workstreams') return Boolean(state?.batches?.length);
  if (key === 'deps') return Boolean(state?.config?.dag?.nodes?.length);
  if (key === 'bugs') return Boolean(inventory?.findings?.length || catchLedger().some(entry => entry.counted > 0));
  if (key === 'rollout') return Boolean(state?.rollout?.length || state?.milestones?.length);
  return false;
}
function liveTabCount(key) {
  if (key === 'workstreams') return state?.batches?.length ?? 0;
  if (key === 'bugs') return inventory?.findings?.length ?? 0;
  return 0;
}
function renderLiveTabs() {
  // Until state and guide have both loaded, the list of sections is incomplete; keep the saved choice instead of falling back early.
  if (!hydrated()) return;
  const available = liveTabsDef.filter(([key]) => liveTabAvailable(key));
  const has = key => available.some(([entry]) => entry === key);
  let tab = view.liveTab;
  if (!view.liveTabChosen || !has(tab)) tab = has('workstreams') ? 'workstreams' : available[0]?.[0] ?? null;
  view.liveTab = tab;
  $('.workspace').classList.toggle('streams', tab === 'workstreams');
  const nav = $('#live-tabs');
  withPreservedFocus(() => {
    nav.hidden = !available.length;
    nav.innerHTML = available.map(([key,label,short]) => {
      const count = liveTabCount(key);
      return `<button type="button" role="tab" id="live-tab-${key}" data-live-tab="${key}" aria-controls="live-pane-${key}" aria-selected="${key === tab}" tabindex="${key === tab ? 0 : -1}">${tabLabel(label,short)}${count ? `<span class="count">${count}</span>` : ''}</button>`;
    }).join('');
  });
  for (const [key] of liveTabsDef) $('#live-pane-' + key).hidden = key !== tab;
  showCurrentPane();
  syncHash();
}
function selectLiveTab(key, focus = false) {
  if (!liveTabAvailable(key)) return;
  view.liveTab = key;
  view.liveTabChosen = true;
  preference('liveTab', key);
  renderLiveTabs();
  if (focus) $('#live-tab-' + key)?.focus({preventScroll:true});
}
$('#live-tabs').addEventListener('click', event => {
  const button = event.target.closest('[data-live-tab]');
  if (button) selectLiveTab(button.dataset.liveTab);
});
$('#live-tabs').addEventListener('keydown', event => {
  const buttons = [...$('#live-tabs').querySelectorAll('[data-live-tab]')];
  const i = buttons.indexOf(event.target);
  const next = {ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:buttons.length-1}[event.key];
  if (i < 0 || next === undefined) return;
  event.preventDefault();
  selectLiveTab(buttons[(next + buttons.length) % buttons.length].dataset.liveTab, true);
});

function refreshGuideTopics() {
  if (!inventory) return;
  const topics = [
    ['assembly',inventory.stages.length > 0,renderAssembly],
    ['tests',inventory.layers.length > 0,renderTestLayers],
    ['tracer',inventory.batches.length > 0 || Boolean(inventory.demo),renderTracer],
  ];
  for (const [topic, available, renderTopic] of topics) {
    $('#guide-tab-' + topic).hidden = !available;
    if (available) pendingPanes.set(topic, renderTopic);
    else pendingPanes.delete(topic);
  }
  $('#tab-glossary').hidden = !inventory.glossary.length;
  $('#tab-guide-group').hidden = leafButtons.filter(button => button.closest('#guide-group')).every(button => button.hidden);
  selectGuide(view.guide);
}

const guideActions = {
  stage:renderStageDetail, step:renderDemoStep, layer:renderLayerDetail,
  traceBatch:renderTraceRows, traceResult:renderTraceRows,
};
guidePanel.addEventListener('click', event => {
  const button = event.target.closest('button[data-guide-key],button[data-row-id]');
  if (!button) return;
  const {guideKey,guideValue} = button.dataset;
  if (!guideKey) {
    showTraceRow(button);
    return;
  }
  guideView[guideKey] = typeof guideView[guideKey] === 'number' ? Number(guideValue) : guideValue;
  markGuideSelection(guideKey,guideValue);
  guideActions[guideKey]();
  if (guideKey === 'traceBatch') $('#guide-trace-list').scrollTop = 0;
});

async function loadGuide(data) {
  try {
    if (!data) {
      const response = await fetch('/how-it-works.json', {cache:'no-store', signal:AbortSignal.timeout(8000)});
      if (!response.ok) throw Error('HTTP ' + response.status);
      data = (await response.json()) ?? {};
    }
    inventory = {...data};
    for (const key of ['stages','batches','layers','findings','glossary']) {
      inventory[key] = Array.isArray(data[key]) ? data[key] : [];
    }
    inventory.batches = inventory.batches.map(batch => ({...batch, rows:batch.rows ?? []}));
    if (link.tab === 'guide' && link.batch && !linkSettled) {
      const linked = inventory.batches.find(batch => traceKey(batch) === link.batch || batch.label === link.batch);
      if (linked) guideView.traceBatch = linked.label;
    }
    inventory.glossary = inventory.glossary.filter(group => group?.entries?.length);
    for (const [key,count] of [['stage',inventory.stages.length],['step',inventory.demo?.steps?.length],['layer',inventory.layers.length]]) {
      if (!(guideView[key] >= 0 && guideView[key] < count)) guideView[key] = 0;
    }
    const categories = ['All', ...inventory.glossary.map(({category}) => category)];
    if (!categories.includes(view.glossaryCategory)) view.glossaryCategory = 'All';
    $('#glossary-categories').innerHTML = categories.map(category =>
      `<button type="button" data-category="${esc(category)}">${esc(category)}</button>`
    ).join('');
    pendingPanes.set('glossary', renderGlossary);
    if (state) syncSliceButton();
    $('#guide-load').hidden = true;
    refreshGuideTopics();
    for (const link of document.querySelectorAll('.glossary-link')) link.hidden = !inventory.glossary.length;
    return true;
  } catch {
    $('#guide-load').textContent = 'Could not load the batch inventory. Retrying on the next update.';
    $('#glossary-message').textContent = 'Could not load the glossary. Retrying on the next update.';
    return false;
  } finally {
    guideReady = true;
    renderLiveTabs();
    syncTabs();
  }
}
// A deep-linked trace row opens on first load and scrolls into view once.
let linkedRowShown = false;
function revealLinkedRow() {
  if (linkedRowShown || !view.traceRow || view.tab !== 'how-it-works' || view.guide !== 'tracer') return;
  const row = $('#guide-trace-list [aria-expanded=true]');
  if (!row) return;
  linkedRowShown = true;
  row.scrollIntoView({block:'center'});
}

const ownerDialog = $('#owner-dialog');
const ownerForm = $('#owner-reply-form');
const ownerAnswer = $('#owner-answer');
const ownerCopy = $('#owner-copy');
const ownerSend = $('#owner-send');
const ownerResend = $('#owner-resend');
let ownerDecisions = [];
let openDecision;

function ownerButtonId(id) {
  return 'owner-card-' + encodeURIComponent(id);
}

function setOwnerFeedback(message, ok = false) {
  const feedback = $('#owner-feedback');
  feedback.className = ok ? 'feedback-ok' : 'error';
  feedback.textContent = message;
}

function normalizeOwnerOption(option, index) {
  if (typeof option === 'string') return {id:option, label:option, recommended:false};
  const {id, label, recommended} = option ?? {};
  return {id:String(id ?? label ?? index), label:String(label ?? id ?? ''), recommended:Boolean(recommended)};
}

function renderOwner() {
  ownerDecisions = (state?.needs_owner ?? []).map(item => {
    const title = item.title ?? item.label ?? String(item);
    return { ...item, title, id:String(item.id ?? `legacy:${item.url ?? ''}:${title}`) };
  });
  renderResponders();
}

function showOwnerDecision(item, draft) {
  const { id, title, summary, details, url } = item;
  const options = (item.options ?? []).map(normalizeOwnerOption).filter(option => option.label.trim());
  const { problem, why_asking, facts } = Array.isArray(details)
    ? {problem:summary, why_asking:'', facts:details}
    : {problem:details?.problem ?? summary, why_asking:details?.why_asking ?? '', facts:details?.facts ?? []};
  openDecision = { id, title, options, receipt:state.owner_replies?.[id] };
  $('#owner-decision-title').textContent = title;
  $('#owner-problem-section').hidden = !problem;
  $('#owner-problem').textContent = problem ?? '';
  $('#owner-why-section').hidden = !why_asking;
  $('#owner-why').textContent = why_asking;
  $('#owner-facts-section').hidden = !facts.length;
  $('#owner-facts').innerHTML = facts.map(fact => `<li>${esc(fact)}</li>`).join('');
  $('#owner-source').hidden = !webUrl(url);
  $('#owner-source').innerHTML = $('#owner-source').hidden ? '' : dashboardLink(url,'Open on GitHub ↗','control owner-github');
  $('#owner-options').hidden = !options.length;
  $('#owner-choices').innerHTML = options.map((option, index) => `
    <label class="owner-option"><input type="radio" name="owner-option" value="${esc(option.id)}"${option.id === draft?.optionId ? ' checked' : ''}${index < 9 ? ` aria-keyshortcuts="${index + 1}"` : ''}>
      <span>${index < 9 ? `<span class="kbd" aria-hidden="true">${index + 1}</span> ` : ''}${esc(option.label)} ${option.recommended ? '<span class="chip owner-recommended">Recommended</span>' : ''}</span>
    </label>`).join('');
  ownerAnswer.value = draft?.answer ?? '';
  showOwnerReceipt();
  updateOwnerSend();
  hidePopover();
  ownerDialog.showModal();
  $('.owner-dialog-body').scrollTop = draft?.scroll ?? 0;
}

// What became of the last reply to the open decision: delivered, or saved here and waiting for another try.
function showOwnerReceipt() {
  const receipt = openDecision.receipt;
  if (receipt?.delivered) setOwnerFeedback('Sent to coordinator chat.', true);
  else if (receipt?.saved_at) setOwnerFeedback(`${undeliveredCopy}${receipt.delivery_error ? ` (${receipt.delivery_error})` : ''}`);
  else setOwnerFeedback('');
  ownerCopy.textContent = 'Copy to clipboard';
  ownerCopy.hidden = !receipt;
  ownerResend.hidden = !receipt?.saved_at || Boolean(receipt.delivered);
  ownerResend.disabled = false;
}

function ownerDraft() {
  return {
    id:openDecision.id,
    optionId:ownerForm.querySelector('input:checked')?.value,
    answer:ownerAnswer.value,
    scroll:$('.owner-dialog-body').scrollTop,
  };
}

function updateOwnerSend() {
  ownerSend.disabled = openDecision.saving || !(ownerAnswer.value.trim() || ownerForm.querySelector('input:checked'));
  ownerSend.textContent = openDecision.saving ? 'Sending…' : 'Send Answer';
}

$('#overview-panel').addEventListener('click', event => {
  if (event.target.closest('#progress-toggle')) {
    showBreakdown = !showBreakdown;
    $('#progress-toggle').setAttribute('aria-expanded', String(showBreakdown));
    const panel = $('#progress-breakdown');
    panel.hidden = !showBreakdown;
    if (showBreakdown) panel.innerHTML = progressBreakdown();
    return;
  }
  const openSlice = event.target.closest('[data-open-slice]');
  if (openSlice) {
    jumpTo({batch:openSlice.dataset.inBatch,slice:openSlice.dataset.openSlice});
    return;
  }
  if (event.target.closest('#wheel-attention')) {
    const target = $('#owner-items .responder-input') ?? $('#waiting-on-you');
    target.focus({preventScroll:true});
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    target.scrollIntoView({behavior,block:'center'});
    return;
  }
  const button = event.target.closest('[data-owner-index]');
  if (button) showOwnerDecision(ownerDecisions[button.dataset.ownerIndex]);
});

ownerDialog.addEventListener('close', () => {
  if (!ownerDialog.open) document.getElementById(ownerButtonId(openDecision.id))?.focus({preventScroll:true});
});

ownerForm.addEventListener('input', updateOwnerSend);
ownerForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (ownerSend.disabled) return;
  const decision = openDecision;
  const {id, optionId, answer} = ownerDraft();
  const option = decision.options.find(choice => choice.id === optionId)?.label ?? '';
  decision.saving = true;
  updateOwnerSend();
  setOwnerFeedback('');
  try {
    const response = await fetch('/api/owner-reply', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ id, title:decision.title, option, answer:answer.trim() }),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    const receipt = await response.json();
    if (!receipt.ok) throw Error('Reply not saved');
    const focused = document.activeElement?.id;
    state.owner_replies = {...state.owner_replies, [id]:receipt};
    renderOwner();
    if (focused && !ownerDialog.open) document.getElementById(focused)?.focus({preventScroll:true});
    if (decision === openDecision) {
      decision.receipt = receipt;
      showOwnerReceipt();
      const current = ownerDraft();
      if (current.answer === answer && current.optionId === optionId) {
        ownerAnswer.value = '';
        const choice = ownerForm.querySelector('input:checked');
        if (choice) choice.checked = false;
      }
    }
  } catch {
    if (decision === openDecision) setOwnerFeedback('Could not send your reply. Try again.');
  } finally {
    decision.saving = false;
    if (decision === openDecision) updateOwnerSend();
  }
});

async function copyTextToClipboard(text) {
  try {
    const response = await fetch('/api/copy', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ text }),
    });
    if (response.ok) return true;
    if (response.status !== 404) return false;
  } catch {
    return false;
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

ownerResend.addEventListener('click', async () => {
  const decision = openDecision;
  ownerResend.disabled = true;
  setOwnerFeedback('Sending again…', true);
  try {
    const receipt = await resendReply(decision.id);
    renderOwner();
    if (decision !== openDecision) return;
    decision.receipt = receipt;
    showOwnerReceipt();
  } catch {
    if (decision !== openDecision) return;
    setOwnerFeedback('Could not send your reply. Try again.');
    ownerResend.disabled = false;
  }
});
ownerCopy.addEventListener('click', async () => {
  const decision = openDecision;
  const text = decision?.receipt?.clipboard_text;
  if (!text) return;
  const copied = await copyTextToClipboard(text);
  if (decision !== openDecision) return;
  if (copied) {
    ownerCopy.textContent = 'Copied to clipboard';
    setOwnerFeedback('Copied to clipboard.', true);
  } else {
    ownerCopy.textContent = 'Copy to clipboard';
    setOwnerFeedback('Could not copy to clipboard. Please copy manually.');
  }
});

const domId = value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => '_' + char.charCodeAt(0).toString(16));
function fmtElapsed(seconds) {
  const n = Number(seconds);
  if (seconds == null || !Number.isFinite(n) || n < 0) return '—';
  const total = Math.floor(n), h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  if (h) return `${h}h ${String(m).padStart(2,'0')}m`;
  if (m) return `${m}m ${String(s).padStart(2,'0')}s`;
  return `${s}s`;
}
const MODEL_FAMILIES = [
  ['gpt',/\b(sol|terra|astra|luna|gpt|codex|o\d)\b/i],
  ['claude',/\b(opus|sonnet|haiku|fable|claude)\b/i],
  ['gemini',/\b(neon|gemini|flash)\b/i],
  ['grok',/\b(grok)\b/i],
];
function prettyModel(raw) {
  if (!raw) return '';
  const text = String(raw);
  // Prefer the model's codename (Sol, Neon, Opus) over its vendor family name.
  const name = /(sol|terra|astra|luna|opus|sonnet|haiku|fable|neon|grok)/i.exec(text)?.[1] ?? /(gemini|codex|claude|gpt)/i.exec(text)?.[1];
  const version = /(\d+)(?:[.-](\d+))?/.exec(name ? text.replace(new RegExp(name,'i'),'') : text);
  if (!name) return text.length > 18 ? text.slice(0,17) + '…' : text;
  return `${name[0].toUpperCase()}${name.slice(1).toLowerCase()}${version ? ' ' + version[1] + (version[2] ? '.' + version[2] : '') : ''}`;
}
function modelPill(raw) {
  if (!raw) return '';
  const family = MODEL_FAMILIES.find(([,pattern]) => pattern.test(String(raw).replace(/[-_.]/g,' ')))?.[0] ?? '';
  return `<span class="mpill ${family}" title="${esc(raw)}">${esc(prettyModel(raw))}</span>`;
}
/* ───────── Lineage: every T3 worker the coordinator ran, and its live session ───────── */
const glyph = path => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const lineageGlyphs = {
  codex:glyph('<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.5"/><path d="m4.75 6.25 2 1.75-2 1.75M8.75 10h2.5"/>'),
  claude:glyph('<path d="M8 2v12M2 8h12M3.75 3.75l8.5 8.5M12.25 3.75l-8.5 8.5"/>'),
  antigravity:glyph('<path d="M3 13 8 3l5 10"/><path d="M5.4 9.6h5.2"/>'),
  unknown:glyph('<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 2.5V5M6.2 9h.01M9.8 9h.01"/>'),
};
const lineageHistoryGlyph = glyph('<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v3h3"/><path d="M8 5.25V8l1.9 1.25"/>');
const lineageChevron = '<svg class="lin-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>';
const LINEAGE_STATUS = {running:'Running', done:'Done', failed:'Failed', quota:'Out of quota', interrupted:'Interrupted', idle:'Idle'};
const t3LineageStatus = {building:'running', done:'done', blocked:'failed', pending:'idle'};
const lineageView = {expanded:false};
let lineageByKey = new Map(), lineageSig;
function lineageProvider(model) {
  const name = String(model ?? '').replace(/[-_.]/g,' ');
  if (/\b(gpt|codex|sol|terra|astra|luna|o\d)\b/i.test(name)) return 'codex';
  if (/\b(claude|opus|sonnet|haiku|fable)\b/i.test(name)) return 'claude';
  if (/\b(gemini|neon|antigravity)\b/i.test(name)) return 'antigravity';
  return 'unknown';
}
function lineageItems() {
  const items = [];
  for (const thread of liveSync?.threads?.items ?? []) {
    if (typeof thread?.threadId !== 'string' || !thread.threadId) continue;
    items.push({key:'t3:' + thread.threadId, source:'t3', id:thread.threadId, title:thread.title || 'Worker thread',
      provider:lineageProvider(thread.model), model:thread.model ?? '', status:t3LineageStatus[thread.status] ?? 'idle',
      updatedAt:thread.updatedAt, startedAt:thread.startedAt, summary:thread.lastUpdate ?? '', at:Date.parse(thread.updatedAt) || 0});
  }
  return items.sort((a, b) => (b.status === 'running') - (a.status === 'running') || b.at - a.at);
}
// A running thread counts from its start; otherwise a T3 thread reports only its last update, so its clock counts from that.
function lineageSeconds(item) {
  const at = Date.parse(t3Running(item) ? item.startedAt : item.updatedAt);
  return Number.isFinite(at) ? Math.max(0, (Date.now() - at) / 1000) : null;
}
const t3Running = item => item.status === 'running' && Number.isFinite(Date.parse(item.startedAt));
function lineageClock(item) {
  const running = item.status === 'running';
  const since = !t3Running(item);
  const seconds = lineageSeconds(item);
  return `<time${running ? ` data-lin-tick="${esc(item.key)}"` : ''}${since ? ' data-lin-ago' : ''} title="${since ? 'Time since its last update' : running ? 'Time on this worker call' : 'How long the worker ran'}">${fmtElapsed(seconds)}${since && !running && seconds != null ? ' ago' : ''}</time>`;
}
function lineageRow(item) {
  return `<li><button type="button" class="lin-row" id="lin-row-${domId(item.key)}" data-lineage="${esc(item.key)}" aria-haspopup="dialog" title="${esc(item.summary || item.title)}">
    <span class="lin-glyph" aria-hidden="true">${lineageGlyphs[item.provider] ?? lineageGlyphs.unknown}<i class="lin-dot ${item.status}"></i></span>
    <span class="lin-title">${esc(item.title)}</span>
    <span class="lin-meta"><span class="lin-src">T3</span>${item.model ? `<span>${esc(prettyModel(item.model))}</span>` : ''}<span>${esc(LINEAGE_STATUS[item.status])}</span></span>
    <span class="lin-time">${lineageClock(item)}</span>
  </button></li>`;
}
function renderLineage() {
  const box = $('#lineage');
  const all = lineageItems();
  lineageByKey = new Map(all.map(item => [item.key, item]));
  if (session) renderSessionHead();
  if (!liveSync?.threads && !all.length) {
    box.hidden = true;
    lineageSig = null;
    return;
  }
  const shown = all;
  const running = shown.filter(item => item.status === 'running');
  const previous = shown.filter(item => item.status !== 'running');
  const sig = JSON.stringify([shown.map(item => [item.key, item.title, item.status, item.model, item.summary, item.updatedAt]), lineageView]);
  box.hidden = false;
  if (sig === lineageSig) return;
  lineageSig = sig;
  const open = lineageView.expanded;
  withPreservedFocus(() => {
    box.innerHTML = `<header class="lin-head">
      <h2 id="lineage-title"><span class="lin-pulse${running.length ? ' live' : ''}" aria-hidden="true"></span>Lineage <span class="lin-state">· ${running.length ? `${running.length} running` : 'Idle'}</span></h2>
    </header>
    ${running.length ? `<ul class="lin-list" aria-label="Running agents">${running.map(lineageRow).join('')}</ul>` : ''}
    ${previous.length ? `<button type="button" class="lin-prev-toggle" id="lin-prev-toggle" aria-expanded="${open}" aria-controls="lin-prev">${lineageHistoryGlyph}<span>Previous agents</span><span class="lin-count">${previous.length}</span>${lineageChevron}</button>
    <div class="lin-prev${open ? ' open' : ''}" id="lin-prev"${open ? '' : ' inert'}><div><ul class="lin-list" aria-label="Previous agents">${previous.map(lineageRow).join('')}</ul></div></div>` : ''}
    ${shown.length ? '' : '<p class="lin-empty">No agents have run yet. Each worker appears here the moment it starts.</p>'}`;
  });
}
function tickLineage() {
  for (const time of document.querySelectorAll('[data-lin-tick]')) {
    const item = lineageByKey.get(time.dataset.linTick) ?? (session?.key === time.dataset.linTick ? session.item : null);
    if (item) time.textContent = fmtElapsed(lineageSeconds(item));
  }
}
$('#lineage').addEventListener('click', event => {
  const toggle = event.target.closest('#lin-prev-toggle');
  if (toggle) {
    lineageView.expanded = !lineageView.expanded;
    toggle.setAttribute('aria-expanded', String(lineageView.expanded));
    const list = $('#lin-prev');
    list.classList.toggle('open', lineageView.expanded);
    list.inert = !lineageView.expanded;
    lineageSig = null;
    return;
  }
  const row = event.target.closest('[data-lineage]');
  if (row) openSession(row.dataset.lineage, row);
});

/* Session viewer: polls the structured transcript while the agent runs and appends only new events. */
const sessionViewer = $('#session-viewer');
const sessionFeed = $('#sv-feed');
const sessionClock = new Intl.DateTimeFormat(undefined, {hour:'numeric', minute:'2-digit', second:'2-digit'});
const sessionKinds = {command:'Command', tool:'Tool', thinking:'Thinking', message:'Message', result:'Result', status:'Status'};
let session = null;
function sessionInfo(current) {
  const item = lineageByKey.get(current.key) ?? current.item;
  const meta = current.meta ?? {};
  const status = current.phase === 'live' ? 'running' : current.phase === 'done'
    ? (LINEAGE_STATUS[meta.status] && meta.status !== 'running' ? meta.status : item.status === 'running' ? 'done' : item.status) : item.status;
  return {...item, status, model:item.model || meta.model || ''};
}
function renderSessionHead() {
  if (!session) return;
  const info = sessionInfo(session);
  session.item = {...session.item, status:info.status};
  $('#sv-title').textContent = info.title;
  $('#sv-chips').innerHTML = `<span class="pill ${info.status === 'idle' ? 'pending' : info.status}"><i></i>${esc(LINEAGE_STATUS[info.status] ?? info.status)}</span>
    <span class="chip">T3 subagent</span>${modelPill(info.model)}
    <span class="sv-stat">${lineageClock(info)}</span>`;
  const live = {loading:['','Loading session'], live:['live','Streaming live'], done:['done','Completed transcript'],
    error:['error', session.running ? 'Reconnecting' : 'Session unavailable']}[session.phase];
  $('#sv-live-dot').className = 'lin-pulse' + (live[0] ? ' ' + live[0] : '');
  $('#sv-live-text').textContent = live[1];
  $('#sv-autoscroll').setAttribute('aria-pressed', String(session.autoScroll));
}
function sessionEventHtml(event) {
  const kind = sessionKinds[event.kind] ? event.kind : 'message';
  const title = String(event.title ?? '').trim() || sessionKinds[kind];
  const detail = String(event.detail ?? '').trim();
  const at = Date.parse(event.ts);
  const time = Number.isFinite(at) ? `<time datetime="${esc(event.ts)}">${esc(sessionClock.format(at))}</time>` : '';
  const head = `<div class="sv-ev-head"><span>${esc(title)}</span>${time}</div>`;
  if (kind === 'status') return `<li class="sv-ev status"><span>${esc([title, detail].filter(Boolean).join(' · '))}</span></li>`;
  if (kind === 'command') return `<li class="sv-ev command">${head}${detail ? `<pre>${esc(detail)}</pre>` : ''}</li>`;
  if (kind === 'tool' && (detail.includes('\n') || detail.length > 160)) {
    return `<li class="sv-ev tool"><details><summary>${lineageChevron}<span class="sv-ev-head"><span>${esc(title)}</span></span><span class="sv-peek">${esc(detail.split('\n')[0])}</span>${time ? `<span class="sv-ev-head">${time}</span>` : ''}</summary><pre>${esc(detail)}</pre></details></li>`;
  }
  return `<li class="sv-ev ${kind}">${head}${detail ? `<p class="sv-ev-body">${esc(detail)}</p>` : ''}</li>`;
}
function sessionNote(text, error) {
  sessionFeed.innerHTML = `<li class="sv-note${error ? ' error' : ''}">${esc(text)}</li>`;
}
function stopSession() {
  if (!session) return;
  clearTimeout(session.timer);
  session.controller?.abort();
}
function openSession(key, opener) {
  const item = lineageByKey.get(key);
  if (!item) return;
  stopSession();
  session = {key, item, source:item.source, id:item.id, after:0, seen:new Set(), phase:'loading', running:item.status === 'running',
    autoScroll:item.status === 'running', opener, meta:null};
  sessionNote('Loading session…');
  renderSessionHead();
  if (!sessionViewer.open) sessionViewer.showModal();
  sessionFeed.scrollTop = 0;
  loadSession();
}
async function loadSession() {
  const current = session;
  if (!current) return;
  clearTimeout(current.timer);
  current.controller?.abort();
  const controller = current.controller = new AbortController();
  let retry = false;
  try {
    const query = new URLSearchParams({source:current.source, id:current.id, after:String(current.after)});
    const response = await fetch('/api/lineage-session?' + query, {cache:'no-store', signal:controller.signal});
    const data = await response.json().catch(() => ({}));
    if (session !== current || controller.signal.aborted) return;
    if (!response.ok || data.ok !== true) throw Object.assign(Error(data.error || 'HTTP ' + response.status), {status:response.status});
    applySession(current, data);
  } catch (error) {
    if (error.name === 'AbortError' || session !== current) return;
    retry = current.running && error.status !== 400 && error.status !== 404;
    if (!current.seen.size) sessionNote(error.status === 404 ? 'This session is no longer available. Its log may have been cleaned up.'
      : error.status === 400 ? 'This session could not be opened: the board did not accept its id.'
      : 'Could not reach the board server.' + (retry ? ' Retrying…' : ' Select Refresh to try again.'), true);
    current.phase = 'error';
    renderSessionHead();
  }
  if (session === current && sessionViewer.open && (retry || current.phase === 'live')) {
    current.timer = setTimeout(loadSession, 3000);
  }
}
function applySession(current, data) {
  const fresh = current.phase === 'loading' || !current.seen.size;
  const next = Number(data.nextOffset);
  // A cursor that moves backwards means the thread history was trimmed: start the feed again.
  if (Number.isSafeInteger(next) && next < current.after) {
    current.seen.clear();
    sessionFeed.textContent = '';
  }
  if (fresh) sessionFeed.textContent = '';
  current.meta = data.meta ?? current.meta;
  current.running = data.running === true;
  current.phase = current.running ? 'live' : 'done';
  if (Number.isSafeInteger(next) && next >= 0) current.after = next;
  if (!current.running) current.autoScroll = false;
  const template = document.createElement('template');
  template.innerHTML = (Array.isArray(data.events) ? data.events : [])
    .filter(event => event && Number.isFinite(Number(event.seq)) && !current.seen.has(Number(event.seq)))
    .map(event => { current.seen.add(Number(event.seq)); return sessionEventHtml(event); }).join('');
  if (template.content.childElementCount) {
    sessionFeed.querySelector('.sv-note')?.remove();
    sessionFeed.append(template.content);
    if (current.autoScroll || fresh && current.running) sessionFeed.scrollTop = sessionFeed.scrollHeight;
  } else if (!current.seen.size) {
    sessionNote(current.running ? 'Waiting for first worker event…' : 'This session recorded no events.');
  }
  renderSessionHead();
}
sessionViewer.addEventListener('click', event => {
  if (event.target === sessionViewer || event.target.closest('#sv-close')) return sessionViewer.close();
  if (!session) return;
  if (event.target.closest('#sv-autoscroll')) {
    session.autoScroll = !session.autoScroll;
    if (session.autoScroll) sessionFeed.scrollTop = sessionFeed.scrollHeight;
    renderSessionHead();
  } else if (event.target.closest('#sv-refresh')) {
    Object.assign(session, {after:0, seen:new Set(), phase:'loading'});
    sessionNote('Loading session…');
    renderSessionHead();
    loadSession();
  }
});
sessionViewer.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  sessionViewer.close();
});
// Scrolling up to read stops auto-scroll; it resumes when the owner turns it back on.
for (const type of ['wheel', 'touchmove']) sessionFeed.addEventListener(type, () => requestAnimationFrame(() => {
  if (!session?.autoScroll || sessionFeed.scrollHeight - sessionFeed.scrollTop - sessionFeed.clientHeight < 24) return;
  session.autoScroll = false;
  renderSessionHead();
}), {passive:true});
sessionViewer.addEventListener('close', () => {
  if (!session) return;
  stopSession();
  const {opener, key} = session;
  session = null;
  sessionFeed.textContent = '';
  (opener?.isConnected ? opener : document.getElementById('lin-row-' + domId(key)))?.focus({preventScroll:true});
});

/* ───────── Responder cards: owner decisions ───────── */
const responderDrafts = new Map();
const responderStatus = new Map();
let responderSig;
function responderCards() {
  return ownerDecisions.map((item, index) => ({
    key:'owner:' + item.id, index, item, title:item.title, body:item.summary ?? '',
    options:(item.options ?? []).map(normalizeOwnerOption).filter(option => option.label.trim()),
    receipt:state?.owner_replies?.[item.id],
  }));
}
function responderHtml(card) {
  const draft = responderDrafts.get(card.key) ?? {};
  const status = responderStatus.get(card.key);
  const k = `live-${domId(card.key)}`;
  const saved = card.receipt ? (card.receipt.delivered ? 'Sent to coordinator' : 'Saved locally') : '';
  const undelivered = card.receipt && !card.receipt.delivered && status?.kind !== 'busy';
  const savedTitle = !card.receipt ? '' : card.receipt.delivered ? `Delivered ${stampText(card.receipt.delivered_at ?? card.receipt.saved_at)}`
    : `Saved ${stampText(card.receipt.saved_at)}, but the coordinator did not get it. ${card.receipt.delivery_error ?? ''}`.trim();
  const kind = `Decision${card.item.url && webUrl(card.item.url) ? ` <span class="sub">${dashboardLink(card.item.url,'GitHub ↗','link-btn')}</span>` : ''}`;
  const keys = card.options.length ? `<span class="kbd">1</span>${card.options.length > 1 ? `–<span class="kbd">${Math.min(card.options.length,9)}</span>` : ''} pick · ` : '';
  return `<li class="responder${status?.kind === 'ok' ? ' sent' : ''}" data-responder="${esc(card.key)}"><div class="responder-body">
    <div class="responder-ask"><div class="responder-kind">${kind}${saved ? `<span class="chip owner-saved${undelivered ? ' undelivered' : ''}" title="${esc(savedTitle)}">${saved}</span>` : ''}</div>
    <h3>${esc(card.title)}</h3>${card.body ? `<p>${esc(card.body)}</p>` : ''}</div>
    <div class="responder-answer">${card.options.length ? `<div class="responder-options" role="group" aria-label="Quick answers">${card.options.map((option, index) =>
      `<button type="button" class="choice" data-pick="${esc(option.label)}" aria-pressed="${draft.pick === option.label}"${index < 9 ? ` aria-keyshortcuts="${index + 1}"` : ''}><span class="kbd" aria-hidden="true">${index < 9 ? index + 1 : '·'}</span><span class="choice-label">${esc(option.label)}</span>${option.recommended ? '<span class="rec">Recommended</span>' : ''}</button>`).join('')}</div>` : ''}
    <form class="responder-form" data-responder-form="${esc(card.key)}">
      <label class="sr" for="resp-in-${k}">Your reply</label>
      <input class="responder-input" id="resp-in-${k}" maxlength="4000" autocomplete="off" placeholder="${card.options.length ? 'Add a note (optional)…' : 'Type your answer…'}" value="${esc(draft.text ?? '')}">
      <button type="submit" class="btn-primary" id="resp-send-${k}"${status?.kind === 'busy' ? ' disabled' : ''}>${status?.kind === 'busy' ? 'Sending…' : 'Send answer'}</button>
    </form>
    <div class="responder-foot"><button type="button" class="link-btn owner-card" id="${esc(ownerButtonId(card.item.id))}" data-owner-index="${card.index}" aria-haspopup="dialog">Details &amp; facts</button>
      <span class="responder-status ${status?.kind ?? ''}" role="status">${esc(status?.text ?? '')}</span>${undelivered ? `<button type="button" class="link-btn" data-resend-reply="${esc(card.key)}" title="${esc(savedTitle)}">Send again</button>` : ''}${status?.copy || undelivered ? `<button type="button" class="link-btn" data-copy-reply="${esc(card.key)}">Copy reply</button>` : ''}
      <span class="responder-keys" aria-hidden="true">${keys}<span class="kbd">${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}</span><span class="kbd">↵</span> send</span></div></div>
  </div></li>`;
}
function withPreservedFocus(update) {
  const active = document.activeElement;
  const id = active?.id;
  const selection = active?.matches?.('input,textarea') ? [active.selectionStart, active.selectionEnd] : null;
  update();
  if (id && document.activeElement?.id !== id) {
    const replacement = document.getElementById(id);
    replacement?.focus({preventScroll:true});
    if (selection && replacement?.setSelectionRange) try { replacement.setSelectionRange(...selection); } catch {}
  }
}
function renderResponders() {
  const cards = responderCards();
  const sig = JSON.stringify([cards.map(card => [card.key, card.title, card.body, card.options, card.receipt?.delivered, card.receipt?.saved_at, card.item.url]), [...responderStatus]]);
  if (sig === responderSig) return;
  responderSig = sig;
  withPreservedFocus(() => {
    $('#owner').hidden = !cards.length;
    $('#owner-sub').textContent = cards.length ? plural(cards.length,'decision') : '';
    $('#owner-items').innerHTML = cards.map(card => responderHtml(card)).join('');
  });
  updateAttentionCount();
}
function updateAttentionCount() {
  const count = ownerDecisions.length;
  $('#owner-count').textContent = count;
  $('#owner-count').hidden = !count;
}
function setResponderStatus(key, kind, text, copy) {
  if (kind) responderStatus.set(key, {kind, text, copy});
  else responderStatus.delete(key);
  renderResponders();
}
async function sendResponse(key) {
  const card = responderCards().find(entry => entry.key === key);
  if (!card || responderStatus.get(key)?.kind === 'busy') return;
  const draft = responderDrafts.get(key) ?? {};
  const text = (draft.text ?? '').trim(), pick = draft.pick ?? '';
  if (!text && !pick) return setResponderStatus(key,'err',card.options.length ? 'Pick an answer or type a reply.' : 'Type an answer first.');
  setResponderStatus(key,'busy','Sending…');
  try {
    const response = await fetch('/api/owner-reply', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:card.item.id, title:card.title, option:pick, answer:text})});
    if (!response.ok) throw Error('HTTP ' + response.status);
    const receipt = await response.json();
    if (!receipt.ok) throw Error('Reply not saved');
    state.owner_replies = {...state.owner_replies, [card.item.id]:receipt};
    responderDrafts.delete(key);
    // delivered:false means the reply was only saved on this machine; say so and offer the text to send by hand.
    const delivered = receipt.delivered !== false;
    const copy = delivered ? undefined : receipt.clipboard_text ?? `${card.title}\n${[pick,text].filter(Boolean).join(' — ')}`;
    setResponderStatus(key, delivered ? 'ok' : 'warn', delivered
      ? 'Sent to the coordinator.'
      : undeliveredCopy, copy);
  } catch (error) {
    setResponderStatus(key,'err',`Could not send. ${error.message || 'Try again.'}`);
  }
}
document.addEventListener('input', event => {
  const input = event.target.closest?.('.responder-input');
  if (!input) return;
  const key = input.closest('[data-responder]').dataset.responder;
  responderDrafts.set(key, {...responderDrafts.get(key), text:input.value});
  for (const other of document.querySelectorAll(`[data-responder="${CSS.escape(key)}"] .responder-input`)) if (other !== input) other.value = input.value;
  if (responderStatus.get(key)?.kind === 'err') responderStatus.delete(key);
});
const undeliveredCopy = 'Saved locally — not delivered. Send it again, or copy the reply and send it yourself.';
// Asks the server to deliver a saved reply again; the reply itself stays as the owner wrote it.
async function resendReply(id) {
  const response = await fetch('/api/owner-reply', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id, resend:true})});
  if (!response.ok) throw Error('HTTP ' + response.status);
  const receipt = await response.json();
  state.owner_replies = {...state.owner_replies, [id]:receipt};
  return receipt;
}
async function resendResponse(key) {
  const card = responderCards().find(entry => entry.key === key);
  if (!card || responderStatus.get(key)?.kind === 'busy') return;
  setResponderStatus(key,'busy','Sending again…');
  try {
    const receipt = await resendReply(card.item.id);
    setResponderStatus(key, receipt.delivered ? 'ok' : 'warn', receipt.delivered ? 'Sent to the coordinator.' : undeliveredCopy, receipt.delivered ? undefined : receipt.clipboard_text);
  } catch (error) {
    setResponderStatus(key,'err',`Could not send. ${error.message || 'Try again.'}`);
  }
}
document.addEventListener('click', async event => {
  const again = event.target.closest?.('[data-resend-reply]');
  if (again) return resendResponse(again.dataset.resendReply);
  const button = event.target.closest?.('[data-copy-reply]');
  if (!button) return;
  const key = button.dataset.copyReply;
  const text = responderStatus.get(key)?.copy ?? responderCards().find(card => card.key === key)?.receipt?.clipboard_text;
  if (!text) return;
  const copied = await copyTextToClipboard(text);
  button.textContent = copied ? 'Copied' : 'Copy failed — select the text manually';
});
// Inside a decision, a digit picks that answer and ⌘/Ctrl+Enter sends it. Captured so the digits do not also switch tabs.
document.addEventListener('keydown', event => {
  const card = event.target.closest?.('[data-responder]');
  const dialog = ownerDialog.open && ownerDialog.contains(event.target);
  if (!card && !dialog) return;
  const handled = () => { event.preventDefault(); event.stopPropagation(); };
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    handled();
    if (card) sendResponse(card.dataset.responder);
    else ownerForm.requestSubmit();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key) || event.target.closest('input:not([type=radio]),textarea,select')) return;
  const choice = (card ? card.querySelectorAll('[data-pick]') : ownerForm.querySelectorAll('input[name="owner-option"]'))[Number(event.key) - 1];
  if (!choice) return;
  handled();
  if (card) return choice.click();
  choice.checked = true;
  choice.dispatchEvent(new Event('input', {bubbles:true}));
}, true);
document.addEventListener('submit', event => {
  const form = event.target.closest?.('[data-responder-form]');
  if (!form) return;
  event.preventDefault();
  sendResponse(form.dataset.responderForm);
});

/* Clicks shared by decision choices and links into another view. */
document.addEventListener('click', event => {
  const pick = event.target.closest('[data-pick]');
  if (pick) {
    const key = pick.closest('[data-responder]').dataset.responder;
    const draft = responderDrafts.get(key) ?? {};
    const value = draft.pick === pick.dataset.pick ? undefined : pick.dataset.pick;
    responderDrafts.set(key, {...draft, pick:value});
    for (const button of document.querySelectorAll(`[data-responder="${CSS.escape(key)}"] [data-pick]`)) button.setAttribute('aria-pressed', String(button.dataset.pick === value));
    if (responderStatus.get(key)?.kind === 'err') setResponderStatus(key);
    return;
  }
  const goto = event.target.closest('[data-goto]');
  if (goto) return selectTab(goto.dataset.goto);
});

/* ───────── Blueprint bridge ───────── */
const frameEl = $('#blueprint-frame');
let frameReady = false;
frameEl.addEventListener('load', () => {
  frameReady = true;
  postToBlueprint();
  // Same-origin drawings: follow their section hash so each drawing remembers where the owner was.
  try {
    const frameWindow = frameEl.contentWindow;
    rememberSection(frameWindow.location.hash);
    frameWindow.addEventListener('hashchange', () => rememberSection(frameWindow.location.hash));
  } catch {}
});
function postToBlueprint() {
  const target = frameEl.contentWindow;
  if (!target || !frameReady || !frameEl.getAttribute('src')) return;
  try { target.postMessage({type:'foreman-live', theme:currentTheme()}, location.origin); } catch {}
}
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== frameEl.contentWindow) return;
  const data = event.data;
  if (data?.type === 'blueprint-section') rememberSection(data.section);
  else if (data?.type === 'foreman-ready') {
    frameReady = true;
    postToBlueprint();
  }
});
/* ───────── Command palette ───────── */
const palette = $('#palette'), paletteQuery = $('#palette-query');
let paletteItems = [], paletteIndex = 0;
if (!/Mac|iPhone|iPad/.test(navigator.platform)) $('#palette-kbd').textContent = 'Ctrl K';
const paletteGlyph = path => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const paletteGlyphs = {
  view:paletteGlyph('<rect x="2" y="2.5" width="12" height="11" rx="2.5"/><path d="M2 6h12"/>'),
  term:paletteGlyph('<path d="M3 3.2h4.2A1.8 1.8 0 0 1 9 5v8a1.6 1.6 0 0 0-1.6-1.4H3zM13 3.2H9.8A.8.8 0 0 0 9 4"/><path d="M9 13a1.6 1.6 0 0 1 1.6-1.4H13V3.2"/>'),
};
function paletteSource(query) {
  const views = [['Live','overview'],['Blueprint','blueprints'],['Batches','batches'],['Fleet & CI','fleet'],['Timeline','timeline'],['How it works','how-it-works'],['Glossary','glossary']]
    .filter(([,leaf]) => leafAvailable(leaf)).map(([title,leaf]) => ({group:'Views', title, sub:'Switch view', glyph:paletteGlyphs.view, act:() => selectTab(leaf)}));
  const liveViews = liveTabsDef.filter(([key]) => liveTabAvailable(key)).map(([key,label]) => ({group:'Views', title:`Live › ${label}`, sub:'Switch Live section', glyph:paletteGlyphs.view, act:() => { selectTab('overview'); selectLiveTab(key); }}));
  const batches = (state?.batches ?? []).map(batch => ({group:'Workstreams', title:batch.name, sub:`${batchLabel(batch)} · ${statusInfo(batchState(batch)).label}`, glyph:icon(batchState(batch),true,15), act:() => selectBatch(batchId(batch),true)}));
  const decisions = ownerDecisions.map(item => ({group:'Decisions', title:item.title, sub:'Needs your answer', glyph:'<i></i>', act:() => showOwnerDecision(item)}));
  const terms = query ? (inventory?.glossary ?? []).flatMap(({category,entries}) => entries.map(entry => ({group:'Glossary', title:entry.term, sub:entry.definition, glyph:paletteGlyphs.term,
    act:() => { glossarySearch.value = entry.term; view.glossaryCategory = 'All'; selectTab('glossary'); renderGlossary(); }}))) : [];
  return [...decisions, ...views, ...liveViews, ...batches, ...terms];
}
function renderPalette() {
  const words = paletteQuery.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const perGroup = new Map();
  paletteItems = paletteSource(words.length).filter(item => {
    const text = `${item.title} ${item.sub} ${item.group}`.toLowerCase();
    if (!words.every(word => text.includes(word))) return false;
    const count = perGroup.get(item.group) ?? 0;
    perGroup.set(item.group, count + 1);
    return count < (words.length ? 8 : 6);
  });
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  let lastGroup;
  $('#palette-list').innerHTML = paletteItems.map((item, index) => {
    const header = item.group !== lastGroup ? `<li class="palette-group" role="presentation">${esc(item.group)}</li>` : '';
    lastGroup = item.group;
    return `${header}<li class="palette-item" role="option" id="pal-${index}" data-pal="${index}" aria-selected="${index === paletteIndex}"><span class="palette-glyph" aria-hidden="true">${item.glyph}</span><span><strong>${esc(item.title)}</strong><small>${esc(item.sub)}</small></span><span class="kbd" aria-hidden="true">↵</span></li>`;
  }).join('') || '<li class="palette-group" role="presentation">No matches</li>';
  paletteQuery.setAttribute('aria-activedescendant', paletteItems.length ? 'pal-' + paletteIndex : '');
}
function movePalette(delta) {
  if (!paletteItems.length) return;
  paletteIndex = (paletteIndex + delta + paletteItems.length) % paletteItems.length;
  for (const item of $('#palette-list').querySelectorAll('[data-pal]')) item.setAttribute('aria-selected', String(Number(item.dataset.pal) === paletteIndex));
  paletteQuery.setAttribute('aria-activedescendant','pal-' + paletteIndex);
  document.getElementById('pal-' + paletteIndex)?.scrollIntoView({block:'nearest'});
}
function runPalette(index) {
  const item = paletteItems[index];
  if (!item) return;
  palette.close();
  item.act();
}
function openPalette() {
  if (palette.open) return;
  hidePopover();
  paletteQuery.value = '';
  paletteIndex = 0;
  renderPalette();
  palette.showModal();
  paletteQuery.focus();
}
paletteQuery.addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
paletteQuery.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') { event.preventDefault(); movePalette(1); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); movePalette(-1); }
  else if (event.key === 'Enter') { event.preventDefault(); runPalette(paletteIndex); }
});
$('#palette-list').addEventListener('click', event => {
  const item = event.target.closest('[data-pal]');
  if (item) runPalette(Number(item.dataset.pal));
});
palette.addEventListener('click', event => { if (event.target === palette) palette.close(); });
$('#palette-open').addEventListener('click', openPalette);
document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (palette.open) palette.close();
    else openPalette();
    return;
  }
  if (palette.open || ownerDialog.open || historyDialog.open || explorer.open || sessionViewer.open) return;
  if (event.metaKey || event.ctrlKey || event.altKey || event.target.closest?.('input,textarea,select,[contenteditable]')) return;
  if (event.key.toLowerCase() === 'w' && ownerDecisions.length) {
    event.preventDefault();
    selectTab('overview');
    const target = $('#owner-items [data-pick]') ?? $('#owner-items .responder-input') ?? $('#waiting-on-you');
    target.focus({preventScroll:true});
    target.scrollIntoView({block:'center'});
    return;
  }
  const group = {'1':'live','2':'blueprint','3':'runs','4':'guide'}[event.key];
  if (group && !groupTab(group).hidden) {
    event.preventDefault();
    selectTab(defaultLeaf(group));
    groupTab(group).focus({preventScroll:true});
  }
});

/* ───────── Live connection: event stream first, polling as fallback ───────── */
let sse = null, sseLive = false, sseWasOpen = false, conn = 'connecting';
const connCopy = {
  live:['Connected','Receiving changes from the local board server'],
  polling:['Polling','Polling every 4 seconds while the live stream is unavailable'],
  offline:['Offline','Cannot reach the board server. Retrying.'],
  connecting:['Connecting','Connecting to the board server'],
};
function markUpdated() {
  const [label] = connCopy[conn];
  const archived = state?.config.snapshotAt && conn === 'live';
  $('#updated').textContent = archived ? 'Snapshot' : label;
  $('#conn-status').classList.toggle('snapshot', Boolean(archived));
  $('#conn-status').setAttribute('aria-label', archived ? 'Saved project snapshot' : label);
}
function setConn(mode) {
  conn = mode;
  $('#conn-dot').className = 'dot conn ' + mode;
  $('#conn-status').title = connCopy[mode][1];
  markUpdated();
}
const parseEvent = event => { try { return JSON.parse(event.data); } catch { return null; } };
function connectEvents() {
  if (!('EventSource' in window) || sse) return;
  try { sse = new EventSource('/api/events'); } catch { sse = null; return; }
  sse.addEventListener('open', () => {
    sseLive = sseWasOpen = true;
    setConn('live');
  });
  sse.addEventListener('error', () => {
    sseLive = false;
    setConn(state ? 'polling' : 'offline');
    if (sse?.readyState === EventSource.CLOSED) {
      sse = null;
      // Only keep retrying a server that has spoken SSE before; older servers stay on polling quietly.
      if (sseWasOpen) setTimeout(connectEvents, 10000);
    }
  });
  sse.addEventListener('state', event => {
    ++stateRevision;
    queueUpdate(() => ingestState(event.data));
  });
  sse.addEventListener('guide', event => queueUpdate(async () => {
    const data = parseEvent(event);
    if (!state || !data || data.guide_mtime === guideVersion && guideVersion !== undefined) return;
    if (!await loadGuide(data)) return;
    guideVersion = data.guide_mtime;
    render(JSON.parse(snapshot), true);
  }));
  sse.addEventListener('live', event => {
    const data = parseEvent(event);
    if (data) { ++liveRevision; applyLiveSync(data); }
  });
  sse.addEventListener('reload', event => reloadPreservingView(parseEvent(event) ?? {}));
}

function render(next, guideChanged) {
  next = {
    config:{}, batches:[], ci:[], quality:[], fleet:[], milestones:[], rollout:[],
    ...next,
  };
  next = boardModel.overlayLiveSync(next,liveSync,inventory);
  const previous = state;
  const dirty = new Map();
  const changed = (...keys) => !previous || keys.some(key => {
    if (!dirty.has(key)) dirty.set(key, previous[key] !== next[key] && JSON.stringify(previous[key]) !== JSON.stringify(next[key]));
    return dirty.get(key);
  });
  const focusId = document.activeElement?.id;
  const hoverId = popoverTrigger?.id;
  const pointer = popoverX;
  state = next;
  if (changed('config')) renderConfig(previous);
  if (changed('config','allowedGithubOwners') && inventory?.stages.length && $('#guide-stage-detail')) renderStageDetail();
  if (changed('needs_owner','owner_replies')) renderOwner();
  if (changed('batches', 'config')) {
    if (view.batch !== 'all' && !state.batches.some(batch => batchId(batch) === view.batch)) {
      // Older links named a batch by its issue number; keep them working.
      const named = state.batches.find(batch => batch.issue != null && String(batch.issue) === view.batch);
      const first = named ?? state.batches.find(batch => batchState(batch) !== 'done') ?? state.batches[0];
      view.batch = first ? batchId(first) : 'all';
    }
  }
  if (guideChanged || changed('batches','quality','brief','needs_owner','milestones','rollout','fleet','state_mtime')) brief();
  if (guideChanged || changed('batches','quality')) {
    overview();
    $('#batch-summary').innerHTML = batchSummaries('overview-summary-');
  }
  if (guideChanged || changed('batches','models','quality','config','ci','allowedGithubOwners')) {
    pendingPanes.set('batches', () => { renderBatchFilters(); batchCards(); });
  }
  if (guideChanged || changed('batches','quality','dag_explain','config')) pendingPanes.set('deps', graph);
  if (guideChanged || changed('ci','quality','config','fleet','models','allowedGithubOwners')) {
    pendingPanes.set('fleet', () => { charts(); fleet(); });
  }
  if (guideChanged || changed('batches','quality')) pendingPanes.set('bugs', renderLiveBugs);
  if (guideChanged || changed('milestones','batches','config','quality')) timeline();
  if (!guideChanged && changed('trace_results') && inventory && !$('#guide-tab-tracer').hidden) {
    pendingPanes.set('tracer', renderTracer);
  }
  if (changed('rollout','rollout_caption')) rollout();
  if (changed('rollout','milestones','batches','config')) renderRecent();
  if (changed('batches','config')) syncSliceButton();
  if (!previous) renderLiveSync();
  if (explorer.open && changed('batches','fleet')) renderStatusExplorer();
  if (guideChanged || changed('batches','quality','config','rollout','milestones')) renderLiveTabs();
  else showCurrentPane();
  revealLinkedRow();
  if (focusId && document.activeElement.id !== focusId) document.getElementById(focusId)?.focus({preventScroll:true});
  if (hoverId && !popoverTrigger?.isConnected) {
    hidePopover();
    const replacement = document.getElementById(hoverId);
    if (replacement?.matches(':hover, :focus-visible')) showPopover(replacement,pointer);
  } else if (popoverTrigger) positionPopover();
  for (const key of explanations.keys()) {
    if (!document.getElementById(triggerId(key))) explanations.delete(key);
  }
}

// Serialize updates across an asynchronous first guide load. A slow fallback read
// cannot replace newer work already delivered by the event stream.
let loading = false, stateRevision = 0, liveRevision = 0, updates = Promise.resolve();
function queueUpdate(update) {
  updates = updates.then(update).catch(error => {
    $('#error').textContent = 'Could not apply an update. ' + error.message;
  });
  return updates;
}
function reloadPreservingView(next = {}) {
  if (ownerDialog.open && openDecision?.saving) return false;
  const dashboardView = {
    ...view,
    drawers:[...view.drawers],
    glossaryQuery:glossarySearch.value,
    scroll:$('#'+view.tab+'-panel').scrollTop,
    tasksY:$('.batch-body')?.scrollTop,
    decision:ownerDialog.open ? ownerDraft() : undefined,
  };
  history.replaceState({
    ...history.state,
    dashboardReloaded:Math.max(next.ui_version ?? 0,history.state?.dashboardReloaded ?? 0),
    dashboardHtmlReloaded:next.html_mtime ?? history.state?.dashboardHtmlReloaded,
    dashboardView,
  },'');
  location.reload();
  return true;
}
// One path for every state payload, whether it came from the event stream or a poll.
async function ingestState(raw) {
  boardModel ??= await boardModelReady;
  const stateChanged = raw !== snapshot;
  const decoded = JSON.parse(raw);
  const next = decoded.batches || decoded.config ? decoded : decoded.state ?? decoded;
  if (stateChanged) {
    const htmlChanged = htmlVersion > 0 && Number.isFinite(next.html_mtime) &&
      next.html_mtime !== htmlVersion && next.html_mtime !== history.state?.dashboardHtmlReloaded;
    const schemaChanged = Number.isInteger(next.ui_version) &&
      next.ui_version > Math.max(uiVersion, history.state?.dashboardReloaded ?? 0);
    if (htmlChanged || schemaChanged) {
      reloadPreservingView(next);
      return;
    }
  }
  const nextGuideVersion = next.guide_mtime ?? 0;
  const guideChanged = guideVersion !== nextGuideVersion && await loadGuide();
  if (guideChanged) guideVersion = nextGuideVersion;
  if (stateChanged || guideChanged) {
    render(next,guideChanged);
    if (!snapshot) performance.mark('board-ready');
    snapshot = next === decoded ? raw : JSON.stringify(next);
    if (restored && history.state?.dashboardView) {
      if (restored.tab === view.tab) $('#'+view.tab+'-panel').scrollTop = restored.scroll ?? 0;
      if ($('.batch-body')) $('.batch-body').scrollTop = restored.tasksY ?? 0;
      const decision = ownerDecisions.find(item => item.id === restored.decision?.id);
      if (decision) showOwnerDecision(decision, restored.decision);
      history.replaceState({...history.state,dashboardView:null},'');
    }
  }
  if (!sseLive) setConn('polling');
  else markUpdated();
  $('#error').textContent = '';
}
async function refresh() {
  if (loading) return;
  loading = true;
  const revision = stateRevision;
  try {
    const response = await fetch('/api/state', {cache:'no-store', signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw Error('HTTP ' + response.status);
    const raw = await response.text();
    if (revision === stateRevision) await queueUpdate(() => ingestState(raw));
  } catch (error) {
    if (revision !== stateRevision) return;
    $('#error').textContent = 'Could not refresh state. ' + error.message;
    setConn('offline');
  } finally {
    loading = false;
  }
}
function selectBatch(id, jump = false) {
  if (!state) return;
  hidePopover();
  if (jump) selectTab('batches');
  if (id !== view.batch) {
    view.batch = id;
    batchCards();
    syncHash();
  }
  if (jump) {
    (document.getElementById(triggerId('batch-'+id)) ?? document.getElementById('select-batch-'+id))?.focus({preventScroll:true});
  }
}
// Deep link: find the glossary term the clicked thing is about, filter to it and highlight its card.
function glossaryMatch(text) {
  const hay = ' ' + glossaryWords(String(text ?? '')).join(' ') + ' ';
  let best;
  for (const {entries} of inventory?.glossary ?? []) for (const entry of entries) {
    for (const name of [entry.term, ...(entry.aliases ?? [])]) {
      const words = glossaryWords(String(name ?? '')).join(' ');
      if (words && hay.includes(' ' + words + ' ') && (!best || words.length > best.length)) best = {entry, length:words.length};
    }
  }
  return best?.entry;
}
function openGlossary(term = '', context = '') {
  if ($('#tab-glossary').hidden) return;
  const entry = glossaryMatch(term) ?? glossaryMatch(context);
  view.glossaryCategory = 'All';
  view.glossaryHighlight = entry?.term ?? null;
  glossarySearch.value = entry?.term ?? '';
  selectTab('glossary');
  renderGlossary();
  if (!entry && term) {
    $('#glossary-message').textContent = `No glossary entry for “${term}” yet — showing every term.`;
    $('#glossary-message').hidden = false;
  }
  const card = $('#glossary-entries .glossary-card.hit');
  card?.scrollIntoView({block:'center'});
  glossarySearch.focus({preventScroll:true});
}
const helpTrigger = el => el instanceof Element ? el.closest('[data-explain]') : null;
document.addEventListener('pointerover', event => {
  if (event.pointerType === 'touch') return;
  const trigger = helpTrigger(event.target);
  if (trigger && trigger !== helpTrigger(event.relatedTarget)) showPopover(trigger, event.clientX);
});
document.addEventListener('pointerout', event => {
  if (helpTrigger(event.target) === popoverTrigger && helpTrigger(event.relatedTarget) !== popoverTrigger) hidePopover();
});
document.addEventListener('focusin', event => {
  const trigger = helpTrigger(event.target);
  if (trigger === event.target && trigger.matches(':focus-visible')) showPopover(trigger);
});
document.addEventListener('focusout', event => {
  if (event.target === popoverTrigger) hidePopover();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') hidePopover();
});
window.addEventListener('scroll', () => {
  if (popoverTrigger?.matches(':hover, :focus-visible')) positionPopover();
  else hidePopover();
}, {capture:true, passive:true});
window.addEventListener('resize', positionPopover);
window.visualViewport?.addEventListener('resize', positionPopover);

document.addEventListener('click', event => {
  const glossaryLink = event.target.closest('.glossary-link');
  if (glossaryLink) {
    openGlossary(glossaryLink.dataset.glossaryTerm, glossaryLink.dataset.glossaryText);
    return;
  }
  const dagNode = event.target.closest('[data-dag-node]');
  if (dagNode) {
    event.preventDefault();
    view.dagNode = dagNode.dataset.dagNode;
    hidePopover();
    renderDagDetail();
    return;
  }
  const jump = event.target.closest('[data-batch-jump]');
  if (jump) {
    event.preventDefault();
    selectBatch(jump.dataset.batchJump,true);
    return;
  }
  const liveJump = event.target.closest('[data-live-jump]');
  if (liveJump) {
    selectTab('overview');
    selectLiveTab(liveJump.dataset.liveJump,true);
    $('#live-tabs').scrollIntoView({block:'start'});
    return;
  }
  const workerJump = event.target.closest('[data-worker-jump]');
  if (workerJump) { jumpTo({worker:explainKey('worker',workerJump.dataset.workerJump)}); return; }
  if (event.target.closest('[data-brief-more]')) {
    preference('briefNotes','open');
    brief();
    $('#brief-notes-toggle')?.focus({preventScroll:true});
    return;
  }
  if (event.target.closest('[data-lease-more]')) {
    view.allLeases = !view.allLeases;
    withPreservedFocus(renderLiveSync);
    return;
  }
  const trigger = helpTrigger(event.target);
  if (trigger?.hasAttribute('aria-expanded')) {
    if (trigger.closest('#graph')) event.preventDefault();
    hidePopover();
    toggleDrawer(trigger);
  }
});

$('#batches-panel').addEventListener('click', event => {
  const button = event.target.closest('[data-batch],[data-batch-select]');
  if (button) selectBatch(button.dataset.batch ?? button.dataset.batchSelect);
});
function bindTabKeys(buttons, select) {
  for (const button of buttons) {
    button.addEventListener('click', () => select(button));
    button.addEventListener('keydown', event => {
      const visible = buttons.filter(tab => !tab.hidden);
      const i = visible.indexOf(button);
      const next = {ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:visible.length-1}[event.key];
      if (next === undefined) return;
      event.preventDefault();
      const selected = visible[(next + visible.length) % visible.length];
      select(selected);
      selected.focus();
    });
  }
}
bindTabKeys(groupTabs, button => selectTab(defaultLeaf(button.dataset.group)));
bindTabKeys(leafButtons.filter(button => button.closest('#runs-group')), button => selectTab(button.dataset.leaf));
bindTabKeys(leafButtons.filter(button => button.closest('#guide-group')), button => {
  if (button.dataset.topic) view.guide = button.dataset.topic;
  selectTab(button.dataset.leaf);
  if (button.dataset.topic) {
    selectGuide(button.dataset.topic);
    revealLinkedRow();
  }
});

$('#glossary-categories').addEventListener('click', event => {
  const button = event.target.closest('[data-category]');
  if (!button) return;
  view.glossaryCategory = button.dataset.category;
  $('#glossary-panel').scrollTop = 0;
  renderGlossary();
});
glossarySearch.value = restored?.glossaryQuery ?? '';
glossarySearch.addEventListener('input', () => {
  view.glossaryHighlight = null;
  $('#glossary-panel').scrollTop = 0;
  renderGlossary();
});
selectTab(view.tab,false);
syncTabs();
selectGuide(view.guide);

const taskFilter = $('#task-filter');
taskFilter.value = view.filter;
taskFilter.addEventListener('change', () => {
  view.filter = taskFilter.value;
  if (!state || view.batch === 'all') return;
  hidePopover();
  batchCards();
  $('#batch-tasks-title').scrollIntoView({block:'start'});
});
$('#legend-statuses').innerHTML = Object.values(statuses).map(({key,label}) =>
  `<button type="button" class="status-item ${key}" id="legend-status-${key}" data-status="${key}" aria-pressed="false" aria-haspopup="dialog" title="List everything that is ${label.toLowerCase()}">${icon(key,true)}${label}</button>`
).join('');
$('#overview').addEventListener('click', event => {
  const button = event.target.closest('[data-status]');
  if (button) openStatusExplorer(button.dataset.status);
});
$('#legend-statuses').addEventListener('click', event => {
  const button = event.target.closest('[data-status]');
  if (button) openStatusExplorer(button.dataset.status);
});
$('#legend-badges').innerHTML = `<span class="chip model"><b>Model version</b> · effort</span><span class="chip model">${cloudGlyph}<b>Cloud agent</b></span>`;
function setLegend(open) {
  $('#status-legend').hidden = !open;
  $('#legend-toggle').setAttribute('aria-expanded',String(open));
}
$('#legend-toggle').addEventListener('click', () => {
  const open = $('#status-legend').hidden;
  setLegend(open);
  preference('legend',open ? 'open' : 'closed');
});
setLegend(preference('legend') === 'open');
$('#theme').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  preference('theme',next);
  updateThemeButton();
  postToBlueprint();
});
systemTheme.addEventListener('change', () => {
  updateThemeButton();
  postToBlueprint();
});
updateThemeButton();
narrow.addEventListener('change', () => {
  hidePopover();
  if (state && view.liveTab === 'deps') graph();
});
// Graph and waterfall lay out in real pixels, so redraw them when their panel changes width (including first being shown).
const widths = new Map();
const redrawOnResize = new ResizeObserver(entries => {
  for (const entry of entries) {
    const width = Math.round(entry.contentRect.width);
    if (!width || Math.abs(width - (widths.get(entry.target) ?? 0)) < 8 || !state) continue;
    widths.set(entry.target, width);
    if (entry.target.id === 'graph') graph(); else renderWaterfall();
  }
});
redrawOnResize.observe($('#graph'));
redrawOnResize.observe($('#waterfall'));
$('#brief').addEventListener('click', event => {
  if (!event.target.closest('#brief-notes-toggle')) return;
  preference('briefNotes', preference('briefNotes') === 'open' ? 'closed' : 'open');
  brief();
  $('#brief-notes-toggle')?.focus({preventScroll:true});
});
$('#refresh').addEventListener('click', refresh);
setInterval(() => {
  if (document.hidden) return;
  if (view.tab === 'fleet') document.querySelectorAll('[data-start]').forEach(time => time.textContent = timer(time.dataset.start));
  tickLineage();
}, 1000);
setInterval(tickBrief, 30_000);
const boardModelReady = import('/board-model.mjs');
connectEvents();
// The stream sends the initial state and live facts. A proxy can accept the
// connection but buffer that first event, so test for usable data as well.
function fallback() {
  if (!snapshot || !sseLive) refresh();
  if (!sseLive && !liveSync) refreshLiveSync();
}
if (sse) setTimeout(fallback, 1200);
else fallback();
setInterval(() => {
  if (!sseLive || !snapshot || guideVersion === undefined) refresh();
}, 4000);
setInterval(() => { if (!sseLive) refreshLiveSync(); }, 60_000);
