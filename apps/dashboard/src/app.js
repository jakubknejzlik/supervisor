import { attachmentSection } from './attachments';
import { tagEditor } from './tags';
import { parseTag, tagKey, tagLabels, taskTags } from '@supervisor/core/tags';
import { normalizeLinks, usableLink, validLinkName } from '@supervisor/core/links';
import { githubNotesUrl, parseStable } from '@supervisor/core/release-shared';
import { parseDueDate, deadlineStatus } from '@supervisor/core/due-date';
import { effectiveCategory, groupCategories } from '@supervisor/core/category';
import { resolveLocale, persistLocale, translate, formatTimestamp, lifecycleLabel } from '@supervisor/core/i18n';
'use strict';
const priorityRank = { highest: 5, high: 4, medium: 3, low: 2, lowest: 1 };
const priorityLevelOf = record => String(typeof record.priority === 'string' ? record.priority : record.priority?.level || '').trim().toLowerCase();
// All attention UI consumes the authenticated per-viewer server projection.
const needsYou = record => record.waitingOnYou === true;
export function compareRecords(a, b, sort, locale) {
  const attentionOrder = Number(needsYou(b)) - Number(needsYou(a));
  if (attentionOrder) return attentionOrder;
  if (sort === 'due-asc') {
    const ad = parseDueDate(a.dueDate), bd = parseDueDate(b.dueDate);
    const dueOrder = ad === bd ? 0 : ad === null ? 1 : bd === null ? -1 : ad < bd ? -1 : 1;
    if (dueOrder) return dueOrder;
  }
  const priorityOrder = (priorityRank[priorityLevelOf(b)] || 0) - (priorityRank[priorityLevelOf(a)] || 0);
  if (priorityOrder) return priorityOrder;
  if (sort === 'name' || sort === 'due-asc') return a.name.localeCompare(b.name, locale);
  const at = Date.parse(a.checkedAt) || 0, bt = Date.parse(b.checkedAt) || 0;
  return (sort === 'checked-asc' ? at - bt : bt - at) || a.name.localeCompare(b.name, locale);
}

const fold = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export function matchesRecordFilters(record, { query = '', state = null, done = false, you = false, source = null, tags = [], untagged = false }, categoryLabel = effectiveCategory(record)) {
  query = fold(query.trim());
  return matchesSourceFilter(record, source) && matchesTagFilter(record, tags, untagged) && (state === null || record.state === state) &&
    (done || record.state !== 'done' || state === 'done') &&
    (!you || needsYou(record)) &&
    (!query || fold([record.nextAction ? record.nextAction.label : '', record.implementer, record.jiraAssignee, record.name, record.goal, categoryLabel, record.agent, record.owner, record.status, record.nextStep, record.waitingOn, record.recordId].join(' ')).includes(query));
}

export const recordStateLabel = (record, locale) => lifecycleLabel(locale, record.state);

// Older snapshots may contain a check in stateLabel or generatedLabels.state.
export function recordCheckDetails(record, locale) {
  const details = [];
  const check = record.lastCheck;
  const text = value => typeof value === 'string' && value.trim() ? value : '';
  if (check && typeof check === 'object') {
    if (text(check.actor) || text(check.source)) details.push(translate(locale, 'clientClaim', {
      actor: text(check.actor) || translate(locale, 'missing'),
      source: check.source === 'manual' ? translate(locale, 'checkSourceManual') : text(check.source) || translate(locale, 'missing'),
    }));
    else if ('actor' in check) details.push(translate(locale, 'claimMissing'));
    if (text(check.result)) details.push(translate(locale, 'checkResult', { result: check.result }));
  } else if (record.generatedLabels?.state === 'clientClaim' || record.generatedLabels?.state === 'claimMissing') {
    details.push(translate(locale, record.generatedLabels.state, record.generatedLabels.values));
  }
  const legacy = Object.hasOwn(record, 'checkLabel') ? text(record.checkLabel)
    : record.generatedLabels?.state ? '' : text(record.stateLabel);
  if (legacy && !['en', 'cs'].some(language => legacy === recordStateLabel(record, language)) && !details.includes(legacy)) details.push(legacy);
  return details;
}

// The Worker projects `followUp` with the core rules; the browser bundle stays zod-free.
// Overdue is derived at render time. Waiting-on-you stays the server's separate request flag.
const quietStates = ['done', 'paused', 'deferred', 'backlog'];
const usableText = value => typeof value === 'string' && value.trim() ? value : null;
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const evidenceOf = value => Array.isArray(value?.evidence) ? value.evidence.filter(usableLink) : [];
export function followUpView(record, now = Date.now()) {
  // Completed records never carry follow-up warnings, whatever an older snapshot contains.
  if (!record || record.state === 'done') return null;
  const followUp = record.followUp && typeof record.followUp === 'object' && !Array.isArray(record.followUp) ? record.followUp : null;
  const active = !quietStates.includes(record.state);
  const action = usableText(followUp?.action) ?? usableText(record.nextAction?.label) ?? usableText(record.nextStep);
  const acceptedAt = followUp?.acceptance?.status === 'confirmed' ? instant(followUp.acceptance.confirmedAt) : null;
  const sentAt = followUp?.handoff?.status === 'sent' ? instant(followUp.handoff.sentAt) : null;
  const nextCheckAt = instant(followUp?.nextCheckAt);
  return {
    tracked: followUp !== null,
    responsible: usableText(followUp?.responsible),
    handoff: acceptedAt ? 'accepted' : sentAt ? 'pending' : 'unknown',
    sentAt, acceptedAt,
    sentEvidence: sentAt ? evidenceOf(followUp.handoff) : [],
    acceptedEvidence: acceptedAt ? evidenceOf(followUp.acceptance) : [],
    lastReminderAt: instant(followUp?.lastReminderAt),
    nextCheckAt,
    overdue: active && nextCheckAt !== null && Date.parse(nextCheckAt) < now,
    // A legacy waitingOn note still records what happens next.
    missing: active && !action && !usableText(record.waitingOn),
  };
}

// Default overview hides disabled sources; they stay findable with their history.
export function visibleSources(sources, showDisabled = false) {
  return (Array.isArray(sources) ? sources : []).filter(source => source && typeof source === 'object'
    && typeof source.id === 'string' && (showDisabled || source.enabled !== false));
}
// Task list filter by registry link: `null` shows every task, UNLINKED_SOURCE
// the tasks without a link, any other value the tasks whose stored `sourceId` is
// that ID, whether the source is enabled, disabled or deleted. Only the stored
// link counts, so legacy tasks without `sourceId` are "without source link".
export const UNLINKED_SOURCE = 'none';
export const hasSourceLink = record => typeof record?.sourceId === 'string';
export function matchesSourceFilter(record, source) {
  if (source === null || source === undefined) return true;
  return source === UNLINKED_SOURCE ? !hasSourceLink(record) : hasSourceLink(record) && record.sourceId === source;
}
// Linked tasks of one source, open and completed.
export const sourceTaskCount = (records, id) => (Array.isArray(records) ? records : []).filter(record => matchesSourceFilter(record, id)).length;
// Deleted sources: every tombstone in `/api/data.json` `deletedSources`, also
// one no task links to anymore (count zero), and any deleted link a task shows.
export function deletedSourceLinks(records, deleted = []) {
  const links = new Map();
  for (const source of Array.isArray(deleted) ? deleted : []) {
    if (source && typeof source.id === 'string' && typeof source.type === 'string' && typeof source.name === 'string' && source.name) links.set(source.id, { id: source.id, type: source.type, name: source.name, state: 'deleted' });
  }
  for (const record of Array.isArray(records) ? records : []) {
    const link = record?.sourceLink;
    if (hasSourceLink(record) && link && link.state === 'deleted' && link.id === record.sourceId && typeof link.name === 'string' && link.name && !links.has(link.id)) links.set(link.id, link);
  }
  return [...links.values()].sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
}
// A deleted source keeps its last known name instead of an empty or broken link.
export function sourceLinkLabel(link, locale) {
  if (!link || typeof link !== 'object' || typeof link.name !== 'string' || !link.name) return null;
  if (link.state === 'deleted') return translate(locale, 'deletedSource', { name: link.name });
  if (link.state === 'disabled') return translate(locale, 'disabledSource', { name: link.name });
  return link.name;
}
// A task's origin as the list and detail show it. Only an origin with a verified
// item ID scoped to its account is resolved, and a meeting note (type `meeting`,
// mirrored from the core origin rule) also needs its action reference; a record
// without an origin (legacy records keep working as stored), with context only or
// with a note-only reference shows "Add source". The direct link is used only for
// a resolved origin and a safe HTTPS URL; an unresolved note keeps its URL as the
// supporting `noteUrl` of the source section.
export function originView(record) {
  const stored = record?.origin;
  const origin = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const text = value => typeof value === 'string' && value.trim() ? value : null;
  const type = text(origin.type), account = text(origin.account), item = text(origin.item), action = text(origin.action);
  const resolved = Boolean(type && account && item && (type !== 'meeting' || action));
  const safeUrl = item && usableLink({ label: 'url', url: origin.url }) ? origin.url : null;
  const references = Array.isArray(origin.repeats) ? origin.repeats : [];
  return {
    resolved, url: resolved ? safeUrl : null, noteUrl: resolved ? null : safeUrl, type, account, item, action, thread: text(origin.thread),
    name: text(origin.name) ?? text(record?.sourceLink?.name) ?? type,
    context: text(origin.context),
    links: Array.isArray(origin.links) ? origin.links.filter(usableLink) : [],
    repeats: references.filter(ref => ref && typeof ref === 'object' && text(ref.account) && text(ref.item))
      .map(ref => [text(ref.type) ?? type, ref.account, ref.item, text(ref.action)].filter(Boolean).join(' · ')),
  };
}
// Supported per-source check intervals in minutes, mirrored from the core
// registry (kept out of the bundle with its schema dependency). 0 = every check.
export const SOURCE_CHECK_INTERVALS = Object.freeze([0, 60, 180, 360, 720, 1440, 10080]);
export const SOURCE_CHECK_INTERVAL_DEFAULT = 0;
// A snapshot without an interval predates the setting: those sources run on every check.
export const sourceInterval = source => Number.isSafeInteger(source?.checkIntervalMinutes) && source.checkIntervalMinutes >= 0 ? source.checkIntervalMinutes : 0;
export function sourceIntervalLabel(minutes, locale) {
  return SOURCE_CHECK_INTERVALS.includes(minutes) ? translate(locale, 'sourceInterval_' + minutes) : translate(locale, 'sourceIntervalMinutes', { count: minutes });
}

// A hints edit names the value it started from, so the server rejects a stale
// edit instead of overwriting newer hints. An empty field clears the hints.
export function sourceHintsUpdate(draft, base) {
  const hints = typeof draft === 'string' ? draft.trim() : '';
  return { hints: hints || null, expectedHints: typeof base === 'string' ? base : null };
}

// An enable/disable or interval edit names the configuration revision of the
// source it was made on, so a delayed edit is rejected instead of overwriting a
// newer change (from MCP, another tab or a person). A snapshot without a
// revision sends none.
export function sourceEditBase(source) {
  return Number.isSafeInteger(source?.rev) && source.rev >= 1 ? { expectedRev: source.rev } : {};
}

// What a finished hints save does to the editor. The response belongs to the
// edit session that sent it: an editor cancelled, or cancelled and reopened,
// while the save was in flight is left alone ('ignore'). After a success the
// editor closes, unless text was typed during the save: that text stays open,
// based on the hints just saved ('keep'). A conflict keeps the draft; a failed
// request leaves the editor as it is ('retry').
export function sourceHintsSaveOutcome(open, edit, sent, result) {
  if (!edit || open !== edit) return 'ignore';
  if (result === true) return edit.draft === sent ? 'close' : 'keep';
  return result === 'conflict' ? 'conflict' : 'retry';
}

// Task list filter by tag keys: any selected tag matches, `untagged` adds the
// tasks without tags, and an empty selection keeps every task.
export function matchesTagFilter(record, tags = [], untagged = false) {
  if (!tags.length && !untagged) return true;
  const own = taskTags(record).map(tagKey);
  return own.length ? own.some(key => tags.includes(key)) : untagged;
}
// Existing tags (key -> label) the task does not have yet that contain the typed
// text, ignoring case and accents; labels starting with it come first.
export function suggestTags(labels, record, text, locale) {
  const query = fold(String(text).trim()), own = new Set(taskTags(record).map(tagKey));
  const later = label => Number(!fold(label).startsWith(query));
  return [...labels].filter(([key, label]) => !own.has(key) && fold(label).includes(query)).map(([, label]) => label)
    .sort((a, b) => later(a) - later(b) || a.localeCompare(b, locale));
}
// The tag list to store after one edit, or the message key that stops it. A tag
// already used elsewhere keeps its shared spelling.
export function editedTags(record, change, labels) {
  const own = taskTags(record);
  if (change.add === undefined) return own.filter(tag => tagKey(tag) !== change.remove);
  const tag = parseTag(change.add);
  if (tag === null) return 'tagInvalid';
  if (own.some(value => tagKey(value) === tagKey(tag))) return 'tagDuplicate';
  return [...own, labels.get(tagKey(tag)) ?? tag];
}

// Pure policy functions shared with the Node unit tests.
export const SupervisorLive = Object.freeze({
  needsRefresh(event, current) {
    return event?.type === 'changed' && Number.isSafeInteger(event.version) && event.version >= 0 && event.version > current;
  },
  reconnectDelay(attempt, random = Math.random()) {
    const ceiling = Math.min(30000, 1000 * 2 ** Math.min(16, Math.max(0, attempt)));
    return Math.round(ceiling * (0.5 + Math.min(1, Math.max(0, random)) * 0.5));
  },
  normalizeLinks,
  normalizeRecords(records) {
    return (Array.isArray(records) ? records : []).filter(r => r && typeof r === 'object').map(r => ({ ...r, links: SupervisorLive.normalizeLinks(r.links) }));
  },
});
// Theme policy stays independent of the DOM and resilient to blocked storage.
export const SupervisorTheme = Object.freeze({
  resolve(storage) {
    try {
      const value = storage().getItem('supervisor.theme');
      if (['light', 'dark', 'system'].includes(value)) return value;
    } catch { /* Storage can be unavailable. */ }
    return 'system';
  },
  persist(storage, value) {
    if (!['light', 'dark', 'system'].includes(value)) return;
    try { storage().setItem('supervisor.theme', value); } catch { /* Keep the in-memory choice. */ }
  },
  effective(choice, dark) { return choice === 'system' ? (dark ? 'dark' : 'light') : choice; },
});
if (typeof document !== 'undefined') {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let theme = SupervisorTheme.resolve(() => window.localStorage);
  const applyTheme = () => {
    document.documentElement.dataset.theme = SupervisorTheme.effective(theme, media.matches);
    const control = /** @type {HTMLSelectElement} */ (document.getElementById('theme'));
    if (control) control.value = theme;
    const wrapper = document.querySelector('.theme-control');
    if (wrapper instanceof HTMLElement) wrapper.dataset.themeChoice = theme;
  };
  // The external bundle runs in the head before the stylesheet and first paint.
  applyTheme();
  media.addEventListener('change', () => { if (theme === 'system') applyTheme(); });
  document.addEventListener('DOMContentLoaded', async () => {
  const themeControl = /** @type {HTMLSelectElement} */ (document.getElementById('theme'));
  themeControl.addEventListener('change', () => {
    const value = themeControl.value;
    if (!['light', 'dark', 'system'].includes(value)) return;
    theme = value;
    SupervisorTheme.persist(() => window.localStorage, theme);
    applyTheme();
  });
  applyTheme();
  const serverLocale = document.querySelector('meta[name="supervisor-locale"]')?.getAttribute('content');
  let locale = resolveLocale(() => window.localStorage, serverLocale, navigator.languages);
  const localeControl = /** @type {HTMLSelectElement} */ (document.getElementById('locale'));
  const t = (key, values = {}) => translate(locale, key, values);
  function applyShell() {
    document.documentElement.lang = locale;
    document.querySelectorAll('[data-i18n]').forEach(node => { node.textContent = t(node.getAttribute('data-i18n')); });
    for (const attribute of ['content', 'placeholder', 'aria-label', 'title']) {
      document.querySelectorAll('[data-i18n-' + attribute + ']').forEach(node => node.setAttribute(attribute, t(node.getAttribute('data-i18n-' + attribute))));
    }
    localeControl.value = locale;
  }
  let localeChanged = () => {};
  localeControl.addEventListener('change', () => {
    const value = localeControl.value;
    if (value !== 'en' && value !== 'cs') return;
    locale = value; persistLocale(() => window.localStorage, locale); applyShell(); localeChanged();
  });
  applyShell();
  const publicBase = document.querySelector('meta[name="supervisor-base"]')?.getAttribute('content') || '/';
  const baseUrl = new URL(publicBase, location.href);
  const configuredDataUrl = (/** @type {HTMLMetaElement} */ (document.querySelector('meta[name="supervisor-data-url"]')))?.content;
  const dataUrl = configuredDataUrl ? new URL(configuredDataUrl, baseUrl).href : './data.json';
  let data = window.SUPERVISOR_DATA;
  if (configuredDataUrl) {
    try {
      const response = await fetch(dataUrl, { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw new Error('Data unavailable');
      data = await response.json();
    } catch { data = null; }
  }
  if (!data || !Array.isArray(data.records)) {
    const error = document.getElementById('dashboard-status');
    error.dataset.i18n = 'dataError'; error.textContent = t('dataError');
    return;
  }
  let records, categoriesByRecord, tagNames;
  function setRecords(list) {
    records = list; categoriesByRecord = groupCategories(records); tagNames = tagLabels(records);
  }
  setRecords(SupervisorLive.normalizeRecords(data.records));
  const categoryOf = record => categoriesByRecord.get(record) ?? null;
  /** @type {<T extends string>(id: T) => SupervisorElement<T>} */
  const $ = (id) => /** @type {any} */ (document.getElementById(id));
  const controls = { search: $('search'), state: $('state'), sort: $('sort'), done: $('include-done'), you: $('waiting-you') };
  const params = new URLSearchParams(location.search);
  let category = params.get('category');
  // `source` in the URL: a registry ID or UNLINKED_SOURCE.
  let sourceFilter = params.get('source') || null;
  // One `tag` URL parameter per selected tag, and `untagged=1` for tasks without
  // tags, so no tag name can collide with that option. Kept as key -> label.
  const tagFilter = new Map(params.getAll('tag').map(parseTag).filter(tag => tag !== null).map(tag => [tagKey(tag), tag]));
  let untaggedFilter = params.get('untagged') === '1';
  const tagLabel = key => tagNames.get(key) ?? tagFilter.get(key) ?? key;
  const formatDate = value => formatTimestamp(value, locale, data.timezone || 'UTC');
  const stateLabel = record => recordStateLabel(record, locale);
  const kindLabel = record => record.generatedLabels?.kind ? t(record.generatedLabels.kind) : record.kind;
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  function safeLink(item) {
    if (!usableLink(item)) return null;
    let parsed;
    try { parsed = new URL(item.url); } catch { return null; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    const link = el('a', item.label);
    link.href = parsed.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  function linkList(container, items, missing = t('missing')) {
    if (!items.length) { container.append(el('span', missing, 'missing')); return; }
    const list = el('div', undefined, 'link-list');
    items.forEach(item => { const link = safeLink(item); if (link) list.append(link); });
    container.append(list);
  }
  function timeNode(value) {
    const node = el('time', formatDate(value)); node.dateTime = value; return node;
  }
  const handoffLabel = view => view.handoff === 'accepted' ? t('handoffAccepted') : view.handoff === 'pending' ? t('handoffPending') : t('handoffMissing');
  // Owner work and its timing, separate from the server's waiting-on-you request.
  function followUpSummary(record) {
    const view = followUpView(record);
    if (!view || (!view.tracked && !view.missing)) return null;
    const box = el('div', undefined, 'follow-up');
    if (view.missing) box.append(el('span', t('nextStepMissing'), 'badge followup-missing'));
    if (!view.tracked) return box;
    box.append(el('span', t('nextStepOwner', { who: view.responsible || t('missing') }), 'follow-up-owner' + (view.responsible ? '' : ' missing')),
      el('span', handoffLabel(view), 'badge handoff-' + view.handoff));
    if (view.overdue) box.append(el('span', t('followUpOverdue'), 'badge followup-overdue'));
    if (view.lastReminderAt) { const item = el('span', t('lastReminder') + ': ', 'follow-up-time last-reminder'); item.append(timeNode(view.lastReminderAt)); box.append(item); }
    if (view.nextCheckAt) { const item = el('span', t('nextCheck') + ': ', 'follow-up-time next-check'); item.append(timeNode(view.nextCheckAt)); box.append(item); }
    return box;
  }
  function followUpDetails(record) {
    const view = followUpView(record);
    if (!view || (!view.tracked && !view.missing)) return null;
    // Own class: `.record-metadata` stays the single context metadata list in the modal.
    const list = el('dl', undefined, 'follow-up-details');
    const item = (label, ...values) => {
      const row = el('div'), value = el('dd'); value.append(...values);
      row.append(el('dt', label), value); list.append(row); return value;
    };
    if (view.missing) item(t('nextStep'), el('span', t('nextStepMissing'), 'badge followup-missing'));
    if (!view.tracked) return list;
    item(t('responsible'), view.responsible || el('span', t('missing'), 'missing'));
    const sent = item(t('handoffSent'), view.sentAt ? timeNode(view.sentAt) : el('span', t('missing'), 'missing'));
    if (view.sentEvidence.length) linkList(sent, view.sentEvidence);
    const accepted = item(t('acceptance'), el('span', handoffLabel(view), 'badge handoff-' + view.handoff));
    if (view.acceptedAt) { accepted.append(' '); accepted.append(timeNode(view.acceptedAt)); linkList(accepted, view.acceptedEvidence); }
    item(t('lastReminder'), view.lastReminderAt ? timeNode(view.lastReminderAt) : el('span', t('missing'), 'missing'));
    const check = item(t('nextCheck'), view.nextCheckAt ? timeNode(view.nextCheckAt) : el('span', t('missing'), 'missing'));
    if (view.overdue) check.append(' ', el('span', t('followUpOverdue'), 'badge followup-overdue'));
    return list;
  }
  function updateStates() {
    const selected = controls.state.selectedIndex > 0 ? controls.state.value : null;
    const labels = new Map(records.map(r => [r.state, stateLabel(r)]));
    const all = el('option', t('allStates')); all.value = '';
    controls.state.replaceChildren(all);
    [...labels].sort((a, b) => a[1].localeCompare(b[1], locale)).forEach(([value, label]) => {
      const option = el('option', label); option.value = value; controls.state.append(option);
    });
    controls.state.selectedIndex = Math.max(0, [...controls.state.options].findIndex((option, index) => index > 0 && option.value === selected));
  }
  updateStates();
  controls.search.value = params.get('q') || '';
  controls.state.selectedIndex = Math.max(0, [...controls.state.options].findIndex((option, index) => index > 0 && option.value === params.get('state')));
  const selectedState = () => controls.state.selectedIndex > 0 ? controls.state.value : null;
  controls.sort.value = ['checked-desc', 'checked-asc', 'name', 'due-asc'].includes(params.get('sort')) ? params.get('sort') : 'checked-desc';
  controls.done.checked = params.get('done') === '1' || selectedState() === 'done';
  controls.you.checked = params.get('you') === '1';
  function updateCategories(matching) {
    const categories = [...new Set(matching.map(categoryOf).filter(Boolean))].sort();
    if (!categories.includes(category)) category = null;
    const tabs = document.querySelector('.agent-tabs');
    const previous = [...tabs.querySelectorAll('button')];
    const buttons = [null, ...categories].map(value => {
      let button = previous.find(node => node.getAttribute('data-category') === (value ?? ''));
      if (!button || !button.querySelector('span')) {
        button = el('button');
        button.type = 'button'; button.dataset.category = value ?? '';
        button.addEventListener('click', () => { category = value; render(); });
      }
      button.replaceChildren((value === null ? t('allCategories') : value) + ' ', el('span', String(matching.filter(r => value === null || categoryOf(r) === value).length)));
      button.setAttribute('aria-pressed', String(value === category));
      return button;
    });
    if (buttons.length !== previous.length || buttons.some((button, index) => button !== previous[index])) tabs.replaceChildren(...buttons);
  }
  function cell(label, cls) {
    const td = el('td', undefined, cls); td.dataset.label = label; return td;
  }
  const evidenceLabels = { issue: 'issueSlot', change: 'changeSlot', preview: 'previewSlot' };
  const groupLabels = { slack: 'slackThreads', changes: 'changes', preview: 'previews', issues: 'tickets', other: 'otherSources' };
  const relationshipLabels = { relates_to: 'relatedTo', blocks: 'blocks', is_blocked_by: 'isBlockedBy' };
  const ORIGIN_SECTION_ID = 'record-origin';
  const groupTitle = name => Object.hasOwn(groupLabels, name) ? t(groupLabels[name]) : name;
  const priorityLabels = { highest: 'priorityHighest', high: 'priorityHigh', medium: 'priorityMedium', low: 'priorityLow', lowest: 'priorityLowest' };

  function nextActionBlock(action) {
    const box = el('div', undefined, 'owner-action');
    // Action badge is shown with task metadata; links share one column.
    const list = el('ul', undefined, 'review-links');
    list.setAttribute('aria-label', t('linksFor', { label: action.label }));
    const entries = action.links && typeof action.links === 'object' && !Array.isArray(action.links) ? Object.entries(action.links) : [];
    entries.forEach(([slot, item]) => {
      if (!validLinkName(slot) || !item || typeof item !== 'object') return;
      const label = Object.hasOwn(evidenceLabels, slot) ? t(evidenceLabels[slot]) : slot;
      const li = el('li'); li.append(el('span', label + ': ', 'slot-label'));
      const links = item.state === 'linked' && Array.isArray(item.items) ? item.items.filter(entry => entry && typeof entry === 'object').map(entry => [entry, safeLink(entry)]).filter(([, link]) => link) : [];
      if (links.length) links.forEach(([entry, link], index) => {
        if (index) li.append(document.createTextNode(', '));
        li.append(link);
        if (slot === 'preview' && !entry.revisionVerified) li.append(el('span', t('unverifiedRevision'), 'missing'));
      });
      else li.append(el('span', item.state === 'not_relevant' ? t('notRelevant')
        : item.state === 'missing' || item.state === 'linked' || !item.state ? t('missing') : String(item.state), 'missing'));
      list.append(li);
    });
    box.append(list);
    return box;
  }
  function appendRecordAction(container, record) {
    if (record.nextAction) container.append(nextActionBlock(record.nextAction));
  }
  function recordLinkGroups(record) {
    const box = el('div', undefined, 'record-link-groups');
    const groups = Object.entries(record.links).filter(([, items]) => items.length);
    groups.slice(0, 3).forEach(([name, items]) => {
      const link = safeLink({ ...items[0], label: groupTitle(name) });
      link.title = items[0].label;
      box.append(link);
    });
    if (groups.length > 3) {
      const more = el('button', '+' + (groups.length - 3), 'text-button'); more.type = 'button';
      more.setAttribute('aria-label', t('detail'));
      more.addEventListener('click', () => openRecord(record.id, more));
      box.append(more);
    }
    return box;
  }
  // The list shows where a task came from: the exact item when it is verified,
  // otherwise "Add source", which opens the task's source section.
  function originControl(record) {
    const view = originView(record);
    const box = el('div', undefined, 'record-origin');
    if (view.resolved) {
      box.append(el('span', t('originLabel') + ': ', 'origin-label'));
      const link = view.url ? safeLink({ label: view.name, url: view.url }) : null;
      if (link) { link.className = 'origin-link'; link.title = t('originOpen'); box.append(link); }
      else box.append(el('span', view.name, 'origin-name'));
      return box;
    }
    const add = el('a', t('originMissing'), 'origin-missing');
    add.href = directRecordUrl(record.id) + '#' + ORIGIN_SECTION_ID;
    add.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); openRecord(record.id, add, false, true);
    });
    box.append(add);
    return box;
  }
  // The task's source section: the verified item, or the available context while
  // the source is still to be added. A verified source is attached later through MCP.
  function originSection(record) {
    const view = originView(record);
    const box = el('section', undefined, 'record-origin-section');
    box.id = ORIGIN_SECTION_ID; box.tabIndex = -1;
    box.append(el('h3', t('originHeading')));
    if (!view.resolved) box.append(el('p', t('originMissing'), 'badge origin-missing-badge'), el('p', t('originMissingHelp'), 'missing'));
    const details = el('dl', undefined, 'origin-details');
    const item = (label, value) => { if (!value) return; const row = el('div'); row.append(el('dt', label), el('dd', value)); details.append(row); };
    item(t('originSource'), view.name);
    item(t('originAccount'), view.account);
    item(t('originThread'), view.thread);
    item(t('originItem'), view.item);
    item(t('originAction'), view.action);
    if (details.childElementCount) box.append(details);
    if (view.url) {
      const open = safeLink({ label: t('originOpen'), url: view.url });
      if (open) { open.className = 'origin-open'; const line = el('p'); line.append(open); box.append(line); }
    }
    // A note-only reference keeps its link to the whole note as supporting context.
    if (view.noteUrl) {
      const note = safeLink({ label: t('originNote'), url: view.noteUrl });
      if (note) { note.className = 'origin-note'; const line = el('p'); line.append(note); box.append(line); }
    }
    if (view.context) box.append(el('h4', t('originContext')), el('p', view.context, 'origin-context'));
    if (view.links.length) { box.append(el('h4', t('originLinks'))); linkList(box, view.links); }
    if (view.repeats.length) {
      box.append(el('h4', t('originRepeats')));
      const list = el('ul', undefined, 'origin-repeats');
      view.repeats.forEach(text => list.append(el('li', text)));
      box.append(list);
    }
    return box;
  }
  // A tag is a button that filters the list by it; the label is always plain text.
  function tagButton(key, activate) {
    const button = el('button', tagLabel(key), 'task-tag' + (tagFilter.has(key) ? ' active' : '')); button.type = 'button';
    button.setAttribute('aria-label', t('filterByTag', { name: tagLabel(key) })); button.dataset.tagKey = key;
    button.addEventListener('click', () => { tagFilter.set(key, tagLabel(key)); render(); activate(); });
    return button;
  }
  function rowTags(record) {
    const keys = taskTags(record).map(tagKey);
    if (!keys.length) return null;
    const box = el('div', undefined, 'task-tags');
    // Filtering replaces the rows; keep keyboard focus on the same tag.
    box.append(...keys.map(key => tagButton(key, () => /** @type {HTMLElement | null} */ (document.querySelector(
      `[data-record-id="${CSS.escape(record.id)}"] [data-tag-key="${CSS.escape(key)}"]`))?.focus({ preventScroll: true }))));
    return box;
  }
  const canEditTags = () => Boolean(configuredDataUrl) && location.protocol !== 'file:' && data.readOnly !== true;
  function tagSection(record) {
    const box = el('section', undefined, 'record-tags'); box.id = 'record-tags'; box.tabIndex = -1;
    box.append(el('h3', t('tags')));
    const keys = taskTags(record).map(tagKey), editable = canEditTags();
    // The role survives `display: contents` and `list-style: none` in Safari.
    const list = el('ul', undefined, 'tag-list'); list.setAttribute('role', 'list');
    keys.forEach(key => {
      const item = el('li'), filter = tagButton(key, closeRecord), id = encodeURIComponent(key);
      filter.id = 'record-tag-' + id; item.append(filter);
      if (editable) {
        // One outline around both buttons, so each × clearly belongs to its tag.
        item.className = 'tag-chip' + (tagFilter.has(key) ? ' active' : '');
        const remove = el('button', undefined, 'tag-remove'); remove.type = 'button'; remove.id = 'record-tag-remove-' + id;
        remove.setAttribute('aria-label', t('removeTag', { name: tagLabel(key) })); remove.title = t('removeTag', { name: tagLabel(key) });
        const cross = el('span', '×'); cross.setAttribute('aria-hidden', 'true'); remove.append(cross);
        remove.addEventListener('click', async () => {
          if (await tagForm.remove(key) === 'tagsSaved') /** @type {HTMLElement | null} */ (modalContent.querySelector('#record-tags'))?.focus({ preventScroll: true });
        });
        item.append(remove);
      }
      list.append(item);
    });
    if (keys.length) box.append(list); else if (!editable) box.append(el('span', t('noTags'), 'missing'));
    if (editable) tagForm.mount(box, record.id);
    return box;
  }
  // Tags saved here, shown until a snapshot requested after the save arrives; an
  // older response already on its way must not bring the previous tags back.
  const savedTags = new Map();
  const withSavedTags = list => list.map(record => savedTags.has(record.id) ? { ...record, ...savedTags.get(record.id) } : record);
  // Only the tags are sent, with the displayed revision: a stale edit is rejected.
  async function saveTags(id, change) {
    const record = records.find(item => item.id === id);
    if (!record) return 'tagError';
    const tags = editedTags(record, change, tagNames);
    if (typeof tags === 'string') return tags;
    try {
      const response = await fetch(new URL('api/tasks/' + encodeURIComponent(id) + '/tags', baseUrl), {
        method: 'PATCH', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRev: record.rev, tags }),
      });
      if (response.status === 409) { await checkForUpdate(); return 'tagConflict'; }
      if (!response.ok) throw new Error('Tag write failed');
      const saved = await response.json();
      savedTags.set(id, { tags: saved.tags, rev: saved.rev, updatedAt: saved.updatedAt });
      setRecords(withSavedTags(records)); render(); renderRecordModal();
      void checkForUpdate();
      return 'tagsSaved';
    } catch { return 'tagError'; }
  }
  const tagForm = tagEditor({ t, el, save: saveTags, suggest: (id, text) => suggestTags(tagNames, records.find(item => item.id === id) ?? {}, text, locale) });
  // The modal is the only detail view; keep its evidence layout in one builder.
  function detailContent(record) {
    const grid = el('div', undefined, 'detail-grid');
    function section(titleText, text) {
      const section = el('section'); section.append(el('h3', titleText), el('p', text || t('missing'))); grid.append(section); return section;
    }
    const next = section(t('nextStep'), record.nextStep);
    next.className = 'modal-next-action';
    if (record.nextAction?.label || record.waitingOn) next.append(el('p', record.nextAction?.label || t('waitingOn', { who: record.waitingOn }), 'waiting'));
    appendRecordAction(next, record);
    const followUp = followUpDetails(record);
    if (followUp) next.append(followUp);
    grid.append(tagSection(record));
    section(t('lastResult'), record.status);
    const context = section(t('context'), record.goal);
    const metadata = el('dl', undefined, 'record-metadata');
    const sourceLabel = sourceLinkLabel(record.sourceLink, locale);
    [[t('owner'), record.owner || t('missing')], [t('checked'), [formatDate(record.checkedAt), ...recordCheckDetails(record, locale)].join(' · ')],
      [t('dueDate'), formatDate(parseDueDate(record.dueDate))], [t('evidenceDate'), formatDate(record.sourceAt)], [t('updated'), formatDate(record.updatedAt)],
      ...(sourceLabel ? [[t('taskSource'), sourceLabel]] : [])].forEach(([label, value]) => {
      const item = el('div'); item.append(el('dt', label), el('dd', value)); metadata.append(item);
    });
    context.append(metadata);
    grid.append(originSection(record));
    const relationships = el('section', undefined, 'record-relationships');
    relationships.append(el('h3', t('relationships')));
    const edges = Array.isArray(record.relationships) ? record.relationships : [];
    for (const [perspective, label] of Object.entries(relationshipLabels)) {
      const group = edges.filter(edge => edge.perspective === perspective);
      if (!group.length) continue;
      relationships.append(el('h4', t(label)));
      const list = el('ul', undefined, 'relationship-list');
      for (const { otherTask } of group) {
        const item = el('li');
        const link = el('a', otherTask.name);
        link.href = directRecordUrl(otherTask.id);
        link.addEventListener('click', event => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); openRecord(otherTask.id, link, true);
        });
        item.append(link, document.createTextNode(' '), el('span', stateLabel(otherTask), 'badge state-' + otherTask.state));
        list.append(item);
      }
      relationships.append(list);
    }
    if (!edges.length) relationships.append(el('p', t('noRelationships'), 'missing'));
    grid.append(relationships);
    const sources = el('section'); sources.append(el('h3', t('evidenceLinks')));
    Object.entries(record.links).forEach(([name, items]) => {
      sources.append(el('h4', groupTitle(name))); linkList(sources, items);
    });
    if (record.links.preview?.length) sources.append(el('p', t('previewNote'), 'preview-note'));
    if (record.relatedRecords && record.relatedRecords.length > 1) {
      const related = section(t('related'), ''); related.lastChild.remove();
      record.relatedRecords.forEach(item => related.append(el('p', item.name + ': ' + item.status)));
    }
    grid.append(sources);
    return grid;
  }
  function recordCategoryTag(record) {
    const value = categoryOf(record);
    return value && value !== record.agent ? el('span', value, 'category-tag agent-tag') : null;
  }
  function recordRow(record) {
    const tr = el('tr', undefined, 'summary-row'); tr.dataset.recordId = record.id;
    const name = cell(t('taskAgent'), 'task-cell');
    if (needsYou(record)) tr.classList.add('needs-you');
    const title = el('h2', undefined, 'task-title');
    const titleButton = el('button', record.name, 'record-title-button'); titleButton.type = 'button';
    titleButton.setAttribute('aria-haspopup', 'dialog');
    titleButton.addEventListener('click', () => openRecord(record.id, titleButton));
    title.append(titleButton);
    title.title = record.name;
    const tags = el('div', undefined, 'tags');
    tags.append(el('span', record.agent, 'agent-tag ' + record.project));
    const categoryTag = recordCategoryTag(record);
    if (categoryTag) tags.append(categoryTag);
    if (kindLabel(record)) tags.append(el('span', kindLabel(record), 'kind'));
    if (needsYou(record)) {
      const attention = el('span', t('attention'), 'attention-tag');
      attention.title = record.nextAction?.label || record.waitingOn;
      tags.prepend(attention);
    }
    name.append(title, tags);
    const taskTagRow = rowTags(record);
    if (taskTagRow) name.append(taskTagRow);
    name.append(originControl(record));
    const dueDate = parseDueDate(record.dueDate);
    if (dueDate) {
      const due = el('div', undefined, 'due-date');
      due.append(el('span', t('dueDate') + ': '));
      const date = el('time', formatDate(dueDate)); date.dateTime = dueDate;
      due.append(date);
      const deadline = deadlineStatus(dueDate, record.state, new Date(), data.timezone);
      if (deadline) due.append(el('span', t(deadline === 'overdue' ? 'overdue' : 'dueSoon'), 'badge deadline-' + deadline));
      name.append(due);
    }
    const priorityLevel = priorityLevelOf(record);
    const priority = priorityLabels[priorityLevel] ? t(priorityLabels[priorityLevel]) : null;
    const priorityBadge = el('span', t('priority', { value: priority || t('unspecified') }), 'badge' + (priority ? '' : ' missing'));
    priorityBadge.title = record.priority?.source || (priority ? t('prioritySource') : t('priorityMissing'));
    tags.append(priorityBadge);
    if (record.implementer || record.nextAction) tags.append(el('span', t('implementer', { who: record.implementer || t('missing') }), record.implementer ? 'person' : 'person missing'));
    if (record.jiraAssignee) tags.append(el('span', t('jiraAssignee', { who: record.jiraAssignee }), 'person'));
    const actionLabel = usableText(record.nextAction?.label);
    if (actionLabel) name.append(el('span', actionLabel, 'badge ' + (needsYou(record) ? 'waiting-you' : 'waiting-other')));
    const followUp = followUpSummary(record);
    if (followUp) name.append(followUp);
    const status = cell(t('state'), 'status-cell');
    status.append(el('span', stateLabel(record), 'badge state-' + record.state));
    const checked = cell(t('checked'), 'checked-cell');
    const time = el('time', formatDate(record.checkedAt));
    if (record.checkedAt) time.dateTime = record.checkedAt;
    checked.append(time);
    const links = cell(t('links'), 'summary-links');
    links.append(recordLinkGroups(record));
    appendRecordAction(links, record);
    const action = cell(t('link'), 'action-cell');
    action.append(copyLinkControl(record.id, record.name));
    tr.addEventListener('click', event => { if (!event.target.closest('a,button,input,select,label')) openRecord(record.id, titleButton); });
    tr.append(name, status, checked, links, action);
    return tr;
  }
  // Label of the selected source: its registry name, or the last known name of
  // a deleted source.
  function sourceFilterLabel(id) {
    const source = visibleSources(data.sourceCoverage, true).find(item => item.id === id);
    if (source) return sourceLinkLabel({ name: source.name, state: source.enabled === false ? 'disabled' : 'enabled' }, locale) ?? id;
    const link = deletedSourceLinks(records, data.deletedSources).find(item => item.id === id);
    return sourceLinkLabel(link, locale) ?? id;
  }
  // Count of tasks without a source link under the other filters, a toggle to
  // filter to them, and the selected source with a control to clear it.
  function renderSourceFilter(unlinked) {
    $('without-source').checked = sourceFilter === UNLINKED_SOURCE;
    $('without-source-count').textContent = String(unlinked);
    const linked = sourceFilter !== null && sourceFilter !== UNLINKED_SOURCE;
    $('source-filter').hidden = !linked;
    $('source-filter-active').textContent = linked ? t('sourceFilterActive', { name: sourceFilterLabel(sourceFilter) }) : '';
  }
  $('without-source').addEventListener('change', () => { sourceFilter = $('without-source').checked ? UNLINKED_SOURCE : null; render(); });
  $('source-filter-clear').addEventListener('click', () => { sourceFilter = null; render(); $('without-source').focus(); });
  // Replaces filter controls without losing the keyboard position on a tag; a
  // removed control hands focus to the filter button.
  function refillTags(container, nodes) {
    if (nodes.length === container.children.length && nodes.every((node, index) => node === container.children[index])) return;
    const focused = container.contains(document.activeElement) ? document.activeElement.getAttribute('data-tag-key') : null;
    const scroll = container.scrollTop;
    container.replaceChildren(...nodes); container.scrollTop = scroll;
    if (focused === null) return;
    const same = /** @type {HTMLElement | undefined} */ ([...container.querySelectorAll('[data-tag-key]')].find(node => node.getAttribute('data-tag-key') === focused));
    (same ?? $('tag-filter-toggle')).focus({ preventScroll: true });
  }
  // One checkbox per key, kept across renders like the category tabs.
  const tagOptions = new Map();
  function tagOption(key, choose) {
    let option = tagOptions.get(key);
    if (!option) {
      const node = el('label', undefined, 'checkbox-label tag-option' + (key === '' ? ' untagged' : '')), box = el('input');
      box.type = 'checkbox'; box.dataset.tagKey = key;
      box.addEventListener('change', () => choose(key, box.checked));
      option = { node, box, name: el('span', undefined, 'tag-name'), count: el('span', undefined, 'source-filter-count') };
      node.append(box, option.name, option.count); tagOptions.set(key, option);
    }
    return option;
  }
  // Every known tag and "Untagged" with the number of tasks under the other
  // filters (`others`), and the current selection. The empty key is "Untagged".
  function renderTagFilter(others) {
    const counts = new Map();
    for (const record of others) for (const key of taskTags(record).map(tagKey)) counts.set(key, (counts.get(key) ?? 0) + 1);
    counts.set('', others.filter(record => !taskTags(record).length).length);
    const name = key => key === '' ? t('untagged') : tagLabel(key);
    const selected = key => key === '' ? untaggedFilter : tagFilter.has(key);
    const choose = (key, on) => {
      if (key === '') untaggedFilter = on; else if (on) tagFilter.set(key, tagLabel(key)); else tagFilter.delete(key);
      render();
    };
    const keys = ['', ...[...new Set([...tagNames.keys(), ...tagFilter.keys()])].sort((a, b) => name(a).localeCompare(name(b), locale))];
    refillTags($('tag-filter-panel'), keys.map(key => {
      const option = tagOption(key, choose);
      option.box.checked = selected(key); option.name.textContent = name(key); option.count.textContent = String(counts.get(key) ?? 0);
      return option.node;
    }));
    const active = keys.filter(selected);
    $('tag-filter-active').hidden = active.length === 0;
    refillTags($('tag-filter-active'), active.map(key => {
      const chip = el('button', name(key), 'task-tag active' + (key === '' ? ' untagged' : '')), cross = el('span', ' ×');
      chip.type = 'button'; chip.dataset.tagKey = key; chip.setAttribute('aria-label', t('removeTagFilter', { name: name(key) }));
      cross.setAttribute('aria-hidden', 'true'); chip.append(cross);
      chip.addEventListener('click', () => choose(key, false));
      return chip;
    }));
    $('tag-filter-count').hidden = active.length === 0;
    $('tag-filter-count').textContent = String(active.length);
  }
  function showTagFilter(open) {
    $('tag-filter-panel').hidden = !open; $('tag-filter-toggle').setAttribute('aria-expanded', String(open));
  }
  $('tag-filter-toggle').addEventListener('click', () => showTagFilter($('tag-filter-panel').hidden));
  $('tag-filter-panel').addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    showTagFilter(false); $('tag-filter-toggle').focus();
  });
  function clearTagFilter() { tagFilter.clear(); untaggedFilter = false; }
  function render() {
    const state = selectedState();
    const filters = { query: controls.search.value, state, done: controls.done.checked, you: controls.you.checked, source: sourceFilter, tags: [...tagFilter.keys()], untagged: untaggedFilter };
    const matching = records.filter(record => matchesRecordFilters(record, filters, categoryOf(record)));
    updateCategories(matching);
    const inCategory = record => category === null || categoryOf(record) === category;
    const filtered = matching.filter(inCategory);
    renderSourceFilter(records.filter(record => inCategory(record) && matchesRecordFilters(record, { ...filters, source: UNLINKED_SOURCE }, categoryOf(record))).length);
    renderTagFilter(records.filter(record => inCategory(record) && matchesRecordFilters(record, { ...filters, tags: [], untagged: false }, categoryOf(record))));
    const hiddenCompleted = filtered.length || filters.done ? 0 : records.filter(record =>
      record.state === 'done' && inCategory(record) && matchesRecordFilters(record, { ...filters, done: true }, categoryOf(record))
    ).length;
    filtered.sort((a, b) => compareRecords(a, b, controls.sort.value, locale));
    $('rows').replaceChildren(...filtered.map(recordRow));
    $('empty').hidden = filtered.length > 0;
    $('empty-help').textContent = hiddenCompleted ? t('hiddenCompleted', { count: hiddenCompleted }) : t('emptyHelp');
    $('show-completed').hidden = hiddenCompleted === 0;
    $('reset').parentElement.hidden = !filters.query && state === null && controls.sort.value === 'checked-desc' && !filters.done && !filters.you && sourceFilter === null && !tagFilter.size && !untaggedFilter;
    const nextParams = new URLSearchParams();
    if (category !== null) nextParams.set('category', category);
    if (sourceFilter !== null) nextParams.set('source', sourceFilter);
    for (const key of tagFilter.keys()) nextParams.append('tag', tagLabel(key));
    if (untaggedFilter) nextParams.set('untagged', '1');
    if (controls.search.value.trim()) nextParams.set('q', controls.search.value.trim());
    if (state !== null) nextParams.set('state', state);
    if (controls.done.checked) nextParams.set('done', '1');
    if (controls.you.checked) nextParams.set('you', '1');
    if (controls.sort.value !== 'checked-desc') nextParams.set('sort', controls.sort.value);
    if (selectedRecordId !== null) nextParams.set('record', selectedRecordId);
    try { history.replaceState(history.state, '', location.pathname + (nextParams.size ? '?' + nextParams.toString() : '') + location.hash); } catch { /* file demo may disallow history */ }
  }
  // Row details use replaceState; relationship navigation adds a Back entry.
  // Filters and the selected DO id share the query; copied links deliberately do not.
  let selectedRecordId = params.has('record') ? params.get('record') : null;
  const dialog = $('record-dialog'), modalContent = $('record-modal-content');
  const attachments = attachmentSection({ t, el, publicBase, status: text => { $('modal-link-status').textContent = text; } });
  let returnTrigger = null, returnRecordId = null, renderedRecordId = null;
  function syncRecordUrl(push = false) {
    const url = new URL(location.href);
    if (selectedRecordId === null) url.searchParams.delete('record');
    else url.searchParams.set('record', selectedRecordId);
    try {
      if (push) history.pushState(history.state, '', url);
      else history.replaceState(history.state, '', url);
    } catch { /* file demo may disallow history */ }
  }
  function directRecordUrl(id) {
    // A file demo still supports details and manual copying without throwing.
    const root = location.protocol === 'file:' ? location.href.split(/[?#]/)[0] : baseUrl.href;
    return root + '?record=' + encodeURIComponent(id);
  }
  function linkIcon() {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor'); icon.setAttribute('stroke-width', '1.7');
    icon.setAttribute('stroke-linecap', 'round'); icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(icon.namespaceURI, 'path');
    path.setAttribute('d', 'M10 13a5 5 0 0 0 7 .1l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7M14 11a5 5 0 0 0-7-.1l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7');
    icon.append(path); return icon;
  }
  let messageTimer;
  function linkStatus(status, message) {
    clearTimeout(messageTimer);
    $('link-status').textContent = ''; $('modal-link-status').textContent = '';
    status.textContent = message;
    messageTimer = setTimeout(() => { status.textContent = ''; }, 2000);
  }
  function copyLinkControl(id, name) {
    const group = el('div', undefined, 'copy-link-control');
    const button = el('button', undefined, 'copy-link-button icon-button'); button.type = 'button';
    button.setAttribute('aria-label', name ? t('copyFor', { name }) : t('copy'));
    button.title = t('copy'); button.append(linkIcon());
    const fallback = el('label', t('copyField'), 'copy-link-fallback'); fallback.hidden = true;
    const input = el('input'); input.type = 'text'; input.readOnly = true; input.value = directRecordUrl(id);
    input.addEventListener('click', () => input.select());
    fallback.append(input); group.append(button, fallback);
    button.addEventListener('click', async () => {
      const status = dialog.open ? $('modal-link-status') : $('link-status');
      try {
        await navigator.clipboard.writeText(directRecordUrl(id));
        fallback.hidden = true; linkStatus(status, t('copied'));
      } catch {
        fallback.hidden = false; input.focus(); input.select();
        linkStatus(status, t('copyFallback'));
      }
    });
    return group;
  }
  function openRecord(id, trigger, push = false, toOrigin = false) {
    // In-modal navigation keeps the row that opened this dialog as its return target.
    if (!dialog.open) { returnTrigger = trigger; returnRecordId = id; }
    if (data.attachmentsEnabled === true) attachments.open(id);
    selectedRecordId = id;
    syncRecordUrl(push); renderRecordModal();
    // "Add source" lands on the task's source section.
    if (toOrigin) /** @type {HTMLElement | null} */ (modalContent.querySelector('#' + ORIGIN_SECTION_ID))?.focus();
  }
  function closeRecord() {
    attachments.close(); tagForm.close();
    selectedRecordId = null; syncRecordUrl();
    if (dialog.open) dialog.close();
    document.body.classList.remove('record-modal-open');
    clearTimeout(messageTimer); $('modal-link-status').textContent = '';
    // Snapshot rendering replaces row nodes. Find the same trigger again if needed.
    const row = [...(/** @type {NodeListOf<HTMLTableRowElement>} */ ($('rows').querySelectorAll('.summary-row')))].find(node => node.dataset.recordId === returnRecordId);
    const trigger = returnTrigger?.isConnected ? returnTrigger : row?.querySelector('.record-title-button');
    (trigger || $('records')).focus({ preventScroll: true });
    returnTrigger = null; returnRecordId = null; renderedRecordId = null;
  }
  function renderRecordModal(localize = false) {
    if (selectedRecordId === null) return;
    const changedRecord = renderedRecordId !== selectedRecordId;
    const record = records.find(item => item.id === selectedRecordId);
    $('record-modal-title').textContent = record ? record.name : t('notFoundTitle');
    const meta = [];
    if (record) {
      const rev = el('span', t('revision'), 'record-revision'), value = el('span', record.rev ?? t('missing'));
      value.dataset.field = 'rev'; rev.append(value);
      meta.push(el('span', stateLabel(record), 'badge state-' + record.state), el('span', record.agent, 'agent-tag ' + record.project), rev);
    }
    if (record) {
      const categoryTag = recordCategoryTag(record);
      if (categoryTag) meta.push(categoryTag);
    }
    const id = el('code', selectedRecordId, 'record-id'); id.id = 'record-modal-id'; id.setAttribute('aria-label', t('recordId'));
    $('record-modal-meta').replaceChildren(...meta, id);
    if (changedRecord || localize) {
      $('record-modal-actions').replaceChildren(copyLinkControl(selectedRecordId));
      if (typeof navigator.share === 'function') {
        const share = el('button', t('share'), 'text-button'); share.type = 'button';
        share.addEventListener('click', async () => {
          try { await navigator.share({ title: $('record-modal-title').textContent, url: directRecordUrl(selectedRecordId) }); }
          catch (error) { if (error.name !== 'AbortError') linkStatus($('modal-link-status'), t('shareError')); }
        });
        $('record-modal-share').replaceChildren(share);
      }
      $('modal-link-status').textContent = '';
      renderedRecordId = selectedRecordId;
    }
    const scroll = changedRecord ? 0 : modalContent.scrollTop;
    const focused = modalContent.contains(document.activeElement) ? document.activeElement : null;
    const focusedHref = focused?.getAttribute('href'), focusedId = focused?.id;
    const selection = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd] : null;
    if (record) {
      modalContent.replaceChildren(detailContent(record));
      if (data.attachmentsEnabled === true) attachments.mount(modalContent.firstChild, selectedRecordId);
    } else { attachments.close(); modalContent.replaceChildren(el('p', t('notFound'), 'record-not-found')); }
    // Preserve reading position on same-task WS updates; start each different task at the top.
    if (focused) {
      // Links keep focus by address; a focused section (such as the source section) by its ID.
      const replacement = (focusedHref && [...modalContent.querySelectorAll('a')].find(link => link.getAttribute('href') === focusedHref))
        || (focusedId ? /** @type {HTMLElement | null} */ (modalContent.querySelector('#' + CSS.escape(focusedId))) : null);
      (focused instanceof HTMLElement && focused.isConnected ? focused : replacement || $('record-modal-close')).focus({ preventScroll: true });
      if (selection && focused instanceof HTMLInputElement && focused.isConnected) focused.setSelectionRange(selection[0], selection[1]);
    }
    modalContent.scrollTop = scroll;
    if (!dialog.open) {
      dialog.showModal(); document.body.classList.add('record-modal-open');
      $('record-modal-close').focus({ preventScroll: true });
    }
  }
  $('record-modal-close').addEventListener('click', closeRecord);
  dialog.addEventListener('cancel', event => { event.preventDefault(); closeRecord(); });
  let backdropPointer = false;
  function outsideDialog(event) {
    const rect = dialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  }
  dialog.addEventListener('pointerdown', event => { backdropPointer = event.target === dialog && outsideDialog(event); });
  dialog.addEventListener('click', event => { if (backdropPointer && event.target === dialog && outsideDialog(event)) closeRecord(); backdropPointer = false; });
  window.addEventListener('popstate', () => {
    const urlParams = new URLSearchParams(location.search);
    selectedRecordId = urlParams.has('record') ? urlParams.get('record') : null;
    if (selectedRecordId === null) closeRecord(); else renderRecordModal();
  });
  $('filters').addEventListener('submit', event => event.preventDefault());
  controls.search.addEventListener('input', render);
  [controls.state, controls.sort, controls.done, controls.you].forEach(control => control.addEventListener('change', render));
  $('reset').addEventListener('click', () => {
    controls.search.value = ''; controls.state.selectedIndex = 0; controls.sort.value = 'checked-desc'; controls.done.checked = false; controls.you.checked = false; sourceFilter = null; clearTagFilter(); render();
  });
  $('show-completed').addEventListener('click', () => { controls.done.checked = true; render(); });
  function updateTab() {
    const attentionCount = records.filter(needsYou).length;
    document.title = attentionCount ? '(' + attentionCount + ') ' + t('appTitle') : t('appTitle');
    const icon = $('supervisor-favicon');
    const href = (publicBase === '/' ? './' : publicBase) + (attentionCount ? 'favicon-review.svg' : 'favicon.svg');
    if (icon.getAttribute('href') !== href) icon.setAttribute('href', href);
  }
  let release = null;
  let dismissedRelease = null;
  const releaseDismissalKey = version => 'supervisor.release-dismissed.' + version;
  const releaseToast = $('release-toast');
  const releaseAnnouncement = $('release-announcement');
  $('release-toast-close').addEventListener('click', event => {
    if (releaseToast.hidden) return;
    dismissedRelease = release.latest;
    try { window.localStorage.setItem(releaseDismissalKey(dismissedRelease), '1'); } catch { /* Keep this page dismissed. */ }
    const focused = document.activeElement === event.currentTarget;
    releaseToast.hidden = true;
    releaseAnnouncement.textContent = '';
    if (focused) $('dashboard-heading').focus({ preventScroll: true });
  });
  // The header indicator exists only while an update is available; it stays after toast dismissal.
  const releasePanel = $('release-panel');
  /** @type {HTMLButtonElement | null} */
  let releaseIndicator = null;
  function setReleasePanel(open) {
    releasePanel.hidden = !open;
    releaseIndicator?.setAttribute('aria-expanded', String(open));
  }
  releasePanel.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    setReleasePanel(false);
    releaseIndicator?.focus();
  });
  function renderRelease() {
    const node = $('release-notice');
    node.replaceChildren();
    node.hidden = !release?.available || !parseStable(release?.latest) || !parseStable(release?.installed);
    releaseToast.hidden = node.hidden || dismissedRelease === release.latest;
    const message = node.hidden ? '' : t('releaseAvailable', release);
    releaseAnnouncement.textContent = releaseToast.hidden ? '' : message;
    const panelLinks = $('release-panel-links');
    panelLinks.replaceChildren();
    if (node.hidden) {
      setReleasePanel(false);
      releaseIndicator?.remove(); releaseIndicator = null;
      return;
    }
    if (!releaseIndicator) {
      const indicator = releaseIndicator = /** @type {HTMLButtonElement} */ (el('button', undefined, 'release-indicator'));
      indicator.type = 'button'; indicator.id = 'release-indicator';
      indicator.setAttribute('aria-controls', 'release-panel');
      indicator.setAttribute('aria-expanded', 'false');
      indicator.addEventListener('click', () => setReleasePanel(releasePanel.hidden));
      indicator.addEventListener('keydown', event => { if (event.key === 'Escape' && !releasePanel.hidden) setReleasePanel(false); });
      document.querySelector('.preferences')?.prepend(indicator);
    }
    releaseIndicator.textContent = t('releaseIndicator', release);
    releaseIndicator.title = message;
    $('release-panel-message').textContent = message;
    node.append(message);
    const notes = githubNotesUrl(release.notesUrl);
    const upgrade = githubNotesUrl(release.howToUpdateUrl);
    const links = [...(notes ? [[t('releaseNotes'), notes]] : []), ...(upgrade ? [[t('howToUpdate'), upgrade]] : [])];
    const toastLinks = $('release-toast-links');
    if (!releaseToast.hidden) {
      $('release-toast-message').textContent = message;
      toastLinks.replaceChildren();
    }
    for (const [label, href] of links) {
      const link = el('a', label); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer';
      node.append(' · ', link);
      if (panelLinks.firstChild) panelLinks.append(' · ');
      panelLinks.append(link.cloneNode(true));
      if (!releaseToast.hidden) {
        if (toastLinks.firstChild) toastLinks.append(' · ');
        toastLinks.append(link.cloneNode(true));
      }
    }
  }
  function updateSummary() {
    updateTab();
    $('build-version').textContent = data.build ? ` · v${data.build.version} · ${data.build.commit}` : '';
    $('published').textContent = formatDate(data.generatedAt) + ' · ' + (data.timezone || 'UTC');
    $('published').dateTime = data.generatedAt;
    $('stat-all').textContent = String(records.length);
    $('stat-open').textContent = String(records.filter(r => r.state !== 'done').length);
    $('stat-review').textContent = String(records.filter(r => ['review', 'verification'].includes(r.state)).length);
    $('stat-done').textContent = String(records.filter(r => r.state === 'done').length);
    updateStates();
  }
  function setStatus(node, key) { node.dataset.i18n = key; node.textContent = t(key); }
  // Settings drawer: a modal dialog keeps focus inside, closes on Escape, its close
  // control or the backdrop, and always returns focus to the Settings button.
  // The entry stays hidden until the loaded snapshot can fill the drawer.
  const settingsDialog = $('settings-dialog'), settingsOpen = $('settings-open');
  settingsOpen.hidden = false;
  settingsOpen.addEventListener('click', () => {
    if (settingsDialog.open) return;
    settingsDialog.showModal(); document.body.classList.add('settings-open');
    $('settings-close').focus({ preventScroll: true });
  });
  const closeSettings = () => { if (settingsDialog.open) settingsDialog.close(); };
  // Focus target after the drawer closes; the header entry unless a source's
  // task list was opened from it.
  let settingsReturn = null;
  settingsDialog.addEventListener('close', () => {
    document.body.classList.remove('settings-open');
    if (settingsReturn) { settingsReturn.focus({ preventScroll: true }); settingsReturn.scrollIntoView({ block: 'start' }); }
    else settingsOpen.focus({ preventScroll: true });
    settingsReturn = null;
  });
  $('settings-close').addEventListener('click', closeSettings);
  let settingsBackdrop = false;
  const outsideSettings = event => {
    const rect = settingsDialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  settingsDialog.addEventListener('pointerdown', event => { settingsBackdrop = event.target === settingsDialog && outsideSettings(event); });
  settingsDialog.addEventListener('click', event => { if (settingsBackdrop && event.target === settingsDialog && outsideSettings(event)) closeSettings(); settingsBackdrop = false; });
  // Source settings: manual add, enable/disable, check interval and confirmed delete. Writes go
  // through the authenticated JSON API; the live snapshot then re-renders.
  const sourceList = $('source-list'), showDisabledSources = $('show-disabled-sources');
  const sourceForm = $('source-form'), sourceStatus = $('source-status');
  const sourceWrites = Boolean(configuredDataUrl) && location.protocol !== 'file:';
  sourceForm.hidden = !sourceWrites;
  const expandedSources = new Set();
  // Open hints editors survive live refreshes: id -> { draft, base, saving }.
  // Cancel and reopen start a new session object.
  const editingHints = new Map();
  const resultLabels = { success: 'sourceResult_success', incomplete: 'sourceResult_incomplete', failed: 'sourceResult_failed' };
  const reasonLabels = { auth: 'sourceReason_auth', permission: 'sourceReason_permission', rate_limit: 'sourceReason_rate_limit', network: 'sourceReason_network', no_access: 'sourceReason_no_access', timeout: 'sourceReason_timeout', other: 'sourceReason_other' };
  const SOURCE_ATTEMPTS_SHOWN = 15;
  async function sourceRequest(method, id, body, done, conflict) {
    try {
      const response = await fetch(new URL('api/sources' + (id ? '/' + encodeURIComponent(id) : ''), baseUrl), {
        method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (conflict && response.status === 409) { setStatus(sourceStatus, conflict); await checkForUpdate(); return 'conflict'; }
      if (!response.ok) throw new Error('Source write failed');
      setStatus(sourceStatus, done);
      await checkForUpdate();
      return true;
    } catch { setStatus(sourceStatus, 'sourceError'); return false; }
  }
  // A stale edit applies nothing: the refreshed source is shown again, so a
  // control never keeps displaying a value that was not saved.
  async function patchSource(source, update, done) {
    if (await sourceRequest('PATCH', source.id, { ...update, ...sourceEditBase(source) }, done, 'sourceConflict') === 'conflict') renderSources();
  }
  function attemptNodes(attempt) {
    if (!attempt || typeof attempt !== 'object') return [el('span', t('sourceNever'), 'missing')];
    const nodes = [timeNode(attempt.at), ' ', el('span', Object.hasOwn(resultLabels, attempt.result) ? t(resultLabels[attempt.result]) : String(attempt.result), 'badge source-result result-' + attempt.result)];
    if (attempt.reason) nodes.push(' ', el('span', Object.hasOwn(reasonLabels, attempt.reason) ? t(reasonLabels[attempt.reason]) : String(attempt.reason), 'source-reason'));
    if (attempt.note) nodes.push(' ', el('span', attempt.note, 'source-note'));
    return nodes;
  }
  const focusSource = key => /** @type {HTMLElement[]} */ ([...$('sources').querySelectorAll('[data-source-focus]')]).find(node => node.dataset.sourceFocus === key)?.focus({ preventScroll: true });
  async function saveSourceHints(id) {
    const edit = editingHints.get(id);
    // One save per edit session at a time.
    if (!edit || edit.saving) return;
    const sent = edit.draft, update = sourceHintsUpdate(sent, edit.base);
    edit.saving = true;
    sourceList.querySelector(`[data-source-focus="${CSS.escape(id + ':hints-save')}"]`)?.setAttribute('aria-disabled', 'true');
    const result = await sourceRequest('PATCH', id, update, 'sourceHintsSaved', 'sourceHintsConflict');
    edit.saving = false;
    const outcome = sourceHintsSaveOutcome(editingHints.get(id), edit, sent, result);
    if (outcome === 'ignore') return;
    if (outcome === 'keep') { edit.base = update.hints; renderSources(); return; }
    if (outcome === 'close') { editingHints.delete(id); renderSources(); focusSource(id + ':hints-edit'); return; }
    if (outcome === 'retry') { renderSources(); return; }
    // Keep the draft; the next save knowingly replaces the hints now shown as saved.
    const current = visibleSources(data.sourceCoverage, true).find(source => source.id === id);
    if (current) edit.base = typeof current.hints === 'string' ? current.hints : null;
    renderSources();
  }
  function sourceHintsSection(source) {
    const wrap = el('div', undefined, 'source-hints');
    wrap.append(el('h4', t('sourceHintsHeading')));
    const hints = typeof source.hints === 'string' && source.hints ? source.hints : null;
    // Plain text only: textContent never parses HTML-like hints.
    wrap.append(hints ? el('p', hints, 'source-hints-text') : el('p', t('sourceNoHints'), 'source-hint'));
    if (!sourceWrites) return wrap;
    const edit = editingHints.get(source.id);
    if (!edit) {
      const open = el('button', t('editSourceHints'), 'source-button'); open.type = 'button';
      open.setAttribute('aria-label', t('editSourceHints') + ': ' + source.name); open.dataset.sourceFocus = source.id + ':hints-edit';
      open.addEventListener('click', () => { editingHints.set(source.id, { draft: hints ?? '', base: hints }); renderSources(); focusSource(source.id + ':hints'); });
      wrap.append(open);
      return wrap;
    }
    const form = el('form', undefined, 'source-hints-form');
    const fieldId = 'source-hints-' + source.id;
    const label = el('label'); label.htmlFor = fieldId; label.append(el('span', t('sourceHintsHeading')));
    const area = el('textarea'); area.id = fieldId; area.rows = 4; area.maxLength = 2000; area.value = edit.draft;
    area.setAttribute('aria-describedby', fieldId + '-help'); area.dataset.sourceFocus = source.id + ':hints';
    area.addEventListener('input', () => { edit.draft = area.value; });
    label.append(area);
    const help = el('p', t('sourceHintsHelp') + ' ' + t('sourceHintsClearHelp'), 'source-hint'); help.id = fieldId + '-help';
    const actions = el('div', undefined, 'source-actions');
    const save = el('button', t('saveSourceHints'), 'source-button'); save.type = 'submit'; save.dataset.sourceFocus = source.id + ':hints-save';
    if (edit.saving) save.setAttribute('aria-disabled', 'true');
    const cancel = el('button', t('cancel'), 'source-button'); cancel.type = 'button'; cancel.dataset.sourceFocus = source.id + ':hints-cancel';
    cancel.addEventListener('click', () => { editingHints.delete(source.id); renderSources(); focusSource(source.id + ':hints-edit'); });
    form.addEventListener('submit', event => { event.preventDefault(); saveSourceHints(source.id); });
    actions.append(save, cancel);
    form.append(label, help, actions);
    wrap.append(form);
    return wrap;
  }
  // Opens the task list filtered to one source with every linked task shown:
  // open and completed, in any category, without other filters.
  function showSourceTasks(id) {
    controls.search.value = ''; controls.state.selectedIndex = 0; controls.you.checked = false; controls.done.checked = true;
    category = null; sourceFilter = id; clearTagFilter();
    render();
    settingsReturn = $('records');
    closeSettings();
  }
  // The count of tasks linked to a source and the way to their filtered list;
  // kept for disabled and deleted sources.
  function sourceTasks(source) {
    const wrap = el('div', undefined, 'source-tasks');
    const count = el('p', t('sourceLinkedTasks') + ': ', 'source-task-summary');
    count.append(el('span', String(sourceTaskCount(records, source.id)), 'source-task-count'));
    const open = el('button', t('showSourceTasks'), 'source-button'); open.type = 'button';
    open.setAttribute('aria-label', t('showSourceTasksFor', { name: source.name })); open.dataset.sourceFocus = source.id + ':tasks';
    open.addEventListener('click', () => showSourceTasks(source.id));
    wrap.append(count, open);
    return wrap;
  }
  function deletedSourceItem(link) {
    const item = el('li', undefined, 'deleted-source-item'); item.dataset.sourceId = link.id;
    item.setAttribute('role', 'group'); item.setAttribute('aria-label', t('deletedSource', { name: link.name }));
    const main = el('div', undefined, 'source-main');
    main.append(el('span', link.name, 'source-name-text'), el('span', link.type, 'badge source-type'), el('span', t('sourceDeletedBadge'), 'badge source-disabled'));
    item.append(main, sourceTasks(link));
    return item;
  }
  function sourceDetail(source, id) {
    const box = el('div', undefined, 'source-detail'); box.id = id;
    box.setAttribute('role', 'region'); box.setAttribute('aria-label', t('sourceDetailFor', { name: source.name }));
    box.append(sourceTasks(source));
    box.append(sourceHintsSection(source));
    box.append(el('h4', t('sourceAttempts')));
    const attempts = Array.isArray(source.attempts) ? source.attempts.slice(0, SOURCE_ATTEMPTS_SHOWN) : [];
    if (attempts.length) {
      const list = el('ol', undefined, 'source-attempts');
      for (const attempt of attempts) { const item = el('li'); item.append(...attemptNodes(attempt)); list.append(item); }
      box.append(list, el('p', t('sourceAttemptsLimit', { count: SOURCE_ATTEMPTS_SHOWN }), 'source-hint'));
    } else box.append(el('p', t('sourceNoAttempts'), 'source-hint'));
    // Stored on the row, so it stays visible when older than the listed attempts.
    const last = el('p', t('sourceLastSuccess') + ': ', 'source-last-success');
    last.append(source.lastCompleteSuccessAt ? timeNode(source.lastCompleteSuccessAt) : el('span', t('sourceNever'), 'missing'));
    box.append(last);
    return box;
  }
  // Options are relabelled on locale changes; the chosen value is kept.
  function intervalOptions(select, selected) {
    const known = SOURCE_CHECK_INTERVALS.includes(selected) ? SOURCE_CHECK_INTERVALS : [...SOURCE_CHECK_INTERVALS, selected];
    select.replaceChildren(...known.map(minutes => {
      const option = el('option', sourceIntervalLabel(minutes, locale)); option.value = String(minutes); option.selected = minutes === selected; return option;
    }));
  }
  function nextCheckNodes(source) {
    if (source.enabled === false) return [el('span', t('sourceDisabled'), 'missing')];
    if (source.due !== false || typeof source.nextCheckAt !== 'string') return [el('span', t('sourceDueNow'))];
    return [timeNode(source.nextCheckAt)];
  }
  function sourceItem(source) {
    const disabled = source.enabled === false, expanded = expandedSources.has(source.id);
    const item = el('li', undefined, 'source-item' + (disabled ? ' disabled' : '')); item.dataset.sourceId = source.id;
    const main = el('div', undefined, 'source-main');
    const detailId = 'source-detail-' + source.id;
    const toggle = el('button', source.name, 'source-name'); toggle.type = 'button'; toggle.dataset.sourceFocus = source.id + ':detail';
    toggle.setAttribute('aria-expanded', String(expanded)); toggle.setAttribute('aria-controls', detailId);
    toggle.addEventListener('click', () => { if (!expandedSources.delete(source.id)) expandedSources.add(source.id); renderSources(); });
    main.append(toggle, el('span', source.type, 'badge source-type'));
    if (disabled) main.append(el('span', t('sourceDisabled'), 'badge source-disabled'));
    const coverage = el('dl', undefined, 'source-coverage');
    const entry = (label, cls, ...values) => { const row = el('div', undefined, cls), value = el('dd'); value.append(...values); row.append(el('dt', label), value); coverage.append(row); };
    entry(t('sourceLastAttempt'), 'source-last-attempt', ...attemptNodes(source.lastAttempt));
    entry(t('sourceLastSuccess'), 'source-last-success', source.lastCompleteSuccessAt ? timeNode(source.lastCompleteSuccessAt) : el('span', t('sourceNever'), 'missing'));
    entry(t('sourceInterval'), 'source-interval', sourceIntervalLabel(sourceInterval(source), locale));
    entry(t('sourceNextCheck'), 'source-next-check', ...nextCheckNodes(source));
    item.append(main, coverage);
    if (sourceWrites) {
      const actions = el('div', undefined, 'source-actions');
      const interval = el('select', undefined, 'source-interval-select'); interval.dataset.sourceFocus = source.id + ':interval';
      interval.setAttribute('aria-label', t('sourceIntervalFor', { name: source.name }));
      intervalOptions(interval, sourceInterval(source));
      interval.addEventListener('change', () => patchSource(source, { checkIntervalMinutes: Number(interval.value) }, 'sourceIntervalSaved'));
      actions.append(interval);
      const enable = el('button', t(disabled ? 'enableSource' : 'disableSource'), 'source-button'); enable.type = 'button';
      enable.setAttribute('aria-label', t(disabled ? 'enableSource' : 'disableSource') + ': ' + source.name); enable.dataset.sourceFocus = source.id + ':enabled';
      enable.addEventListener('click', () => patchSource(source, { enabled: disabled }, disabled ? 'sourceEnabled' : 'sourceDisabledStatus'));
      const remove = el('button', t('deleteSource'), 'source-button danger'); remove.type = 'button';
      remove.setAttribute('aria-label', t('deleteSource') + ': ' + source.name); remove.dataset.sourceFocus = source.id + ':delete';
      remove.addEventListener('click', () => confirmSourceDelete(source, remove));
      actions.append(enable, remove); item.append(actions);
    }
    if (expanded) item.append(sourceDetail(source, detailId));
    return item;
  }
  function renderSources() {
    const all = visibleSources(data.sourceCoverage, true), shown = visibleSources(all, showDisabledSources.checked);
    const formInterval = $('source-interval');
    intervalOptions(formInterval, formInterval.value === '' ? SOURCE_CHECK_INTERVAL_DEFAULT : Number(formInterval.value));
    // Snapshot refreshes replace the nodes; keep keyboard focus on the same control.
    const active = sourceList.contains(document.activeElement) || $('deleted-source-list').contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
    const focus = active?.getAttribute('data-source-focus') ?? null;
    const selection = active instanceof HTMLTextAreaElement ? [active.selectionStart, active.selectionEnd] : null;
    // Editors of sources that no longer exist are dropped.
    for (const id of editingHints.keys()) if (!all.some(source => source.id === id)) editingHints.delete(id);
    sourceList.replaceChildren(...shown.map(sourceItem));
    // Deleted sources stay reachable with their linked-task count, also zero.
    const deleted = deletedSourceLinks(records, data.deletedSources);
    $('deleted-sources').hidden = deleted.length === 0;
    $('deleted-source-list').replaceChildren(...deleted.map(deletedSourceItem));
    const empty = $('sources-empty');
    empty.hidden = shown.length > 0;
    empty.textContent = all.length ? t('sourcesAllDisabled') : t('sourcesEmpty');
    if (focus) focusSource(focus);
    if (selection && document.activeElement instanceof HTMLTextAreaElement) document.activeElement.setSelectionRange(selection[0], selection[1]);
  }
  const deleteDialog = $('source-delete-dialog');
  let pendingDelete = null, deleteTrigger = null;
  function confirmSourceDelete(source, trigger) {
    pendingDelete = source; deleteTrigger = trigger;
    $('source-delete-message').textContent = t('deleteSourceMessage', { name: source.name });
    deleteDialog.showModal(); $('source-delete-cancel').focus();
  }
  function closeSourceDelete() {
    if (deleteDialog.open) deleteDialog.close();
    const trigger = deleteTrigger?.isConnected ? deleteTrigger : $('sources-heading');
    pendingDelete = null; deleteTrigger = null;
    trigger.focus({ preventScroll: true });
  }
  $('sources-heading').tabIndex = -1;
  $('source-delete-cancel').addEventListener('click', closeSourceDelete);
  deleteDialog.addEventListener('cancel', event => { event.preventDefault(); closeSourceDelete(); });
  $('source-delete-confirm').addEventListener('click', async () => {
    const source = pendingDelete;
    if (!source) return;
    const confirm = $('source-delete-confirm'); confirm.disabled = true;
    try {
      if (await sourceRequest('DELETE', source.id, { confirm: true }, 'sourceDeleted')) expandedSources.delete(source.id);
    } finally { confirm.disabled = false; closeSourceDelete(); }
  });
  showDisabledSources.addEventListener('change', renderSources);
  sourceForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!sourceForm.reportValidity()) return;
    const type = $('source-type'), name = $('source-name'), interval = $('source-interval'), hints = $('source-hints');
    // Hints are omitted when empty: a source without hints keeps the default check behaviour.
    const body = { type: type.value.trim(), name: name.value.trim(), checkIntervalMinutes: Number(interval.value), ...(hints.value.trim() ? { hints: hints.value.trim() } : {}) };
    if (await sourceRequest('POST', null, body, 'sourceAdded')) { name.value = ''; hints.value = ''; }
  });
  let refreshing = false, refreshAgain = false;
  let currentVersion = Number.isSafeInteger(data.version) ? data.version : 0;
  async function checkForUpdate() {
    if (location.protocol === 'file:') return;
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    // Saves finished before this request are part of its response.
    const included = [...savedTags];
    try {
      const response = await fetch(dataUrl, { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw new Error('Update unavailable');
      const next = await response.json();
      if (!Array.isArray(next.records) || next.schemaVersion !== 1) throw new Error('Invalid update');
      if (Number.isSafeInteger(next.version) && next.version < currentVersion) return;
      if (next.generatedAt !== data.generatedAt || next.version !== data.version) {
        const { scrollX, scrollY } = window;
        data = next;
        for (const [id, saved] of included) if (savedTags.get(id) === saved) savedTags.delete(id);
        setRecords(withSavedTags(SupervisorLive.normalizeRecords(next.records)));
        if (Number.isSafeInteger(next.version)) currentVersion = next.version;
        updateSummary(); render(); renderSources(); renderRecordModal();
        window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
        setStatus($('refresh-status'), 'refreshNew');
      } else setStatus($('refresh-status'), 'refreshIdle');
    } catch { setStatus($('refresh-status'), 'refreshError'); }
    finally {
      refreshing = false;
      if (refreshAgain) { refreshAgain = false; queueMicrotask(checkForUpdate); }
    }
  }
  setInterval(checkForUpdate, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
  localeChanged = () => {
    updateSummary(); renderRelease(); render(); renderSources(); renderRecordModal(true);
    $('link-status').textContent = ''; $('modal-link-status').textContent = '';
  };
  updateSummary();
  render();
  renderSources();
  renderRecordModal();
  // A copied or new-tab "Add source" address opens the same source section.
  if (selectedRecordId !== null && location.hash === '#' + ORIGIN_SECTION_ID) /** @type {HTMLElement | null} */ (modalContent.querySelector('#' + ORIGIN_SECTION_ID))?.focus();
  if (configuredDataUrl && location.protocol !== 'file:') {
    // Independent of snapshot rendering and refresh; errors leave the notice hidden.
    void fetch(new URL('api/release.json', baseUrl), { credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
      .then(response => response.ok ? response.json() : null)
      .then(value => {
        release = value;
        if (release?.available && parseStable(release.latest)) {
          try {
            if (window.localStorage.getItem(releaseDismissalKey(release.latest)) === '1') dismissedRelease = release.latest;
          } catch { /* Storage can be unavailable. */ }
        }
        renderRelease();
      }).catch(() => {});
  }
  // Static builds contain no opt-in meta: no connection attempts or UI changes.
  const wsPath = (/** @type {HTMLMetaElement} */ (document.querySelector('meta[name="supervisor-ws-url"]')))?.content;
  if (wsPath && typeof WebSocket !== 'undefined' && location.protocol !== 'file:') {
    const wsUrl = new URL(wsPath, baseUrl);
    if (wsUrl.origin !== location.origin) return;
    wsUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const indicator = el('span', t('reconnecting'), 'connection-status');
    indicator.id = 'connection-status'; indicator.setAttribute('role', 'status');
    $('refresh-status').after(indicator);
    let socket, timer, heartbeat, attempt = 0, stopped = false, lastPong = 0;
    function status(value) { setStatus(indicator, value); }
    status('reconnecting');
    function reconnect() {
      clearInterval(heartbeat);
      if (stopped) return;
      status(navigator.onLine ? 'reconnecting' : 'offline');
      clearTimeout(timer);
      if (navigator.onLine) timer = setTimeout(connect, SupervisorLive.reconnectDelay(attempt++));
    }
    function connect() {
      if (stopped || !navigator.onLine) { reconnect(); return; }
      try { socket = new WebSocket(wsUrl); } catch { reconnect(); return; }
      socket.onopen = () => {
        attempt = 0; lastPong = Date.now(); status('live');
        checkForUpdate(); // Also catches writes made while disconnected.
        heartbeat = setInterval(() => {
          if (Date.now() - lastPong > 60000) { socket.close(); return; }
          if (socket.readyState === WebSocket.OPEN) socket.send('ping');
        }, 25000);
      };
      socket.onmessage = event => {
        if (event.data === 'pong') { lastPong = Date.now(); return; }
        try {
          const change = JSON.parse(event.data);
          if (data.attachmentsEnabled === true) attachments.changed(change);
          if (SupervisorLive.needsRefresh(change, currentVersion)) checkForUpdate();
        } catch { /* ignore malformed frames */ }
      };
      socket.onclose = reconnect;
      socket.onerror = () => { status(navigator.onLine ? 'reconnecting' : 'offline'); };
    }
    window.addEventListener('offline', () => { status('offline'); clearTimeout(timer); socket?.close(); });
    window.addEventListener('online', () => { clearTimeout(timer); if (!socket || socket.readyState > WebSocket.OPEN) connect(); });
    window.addEventListener('pagehide', () => { stopped = true; clearTimeout(timer); clearInterval(heartbeat); socket?.close(); });
    window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; connect(); } });
    connect();
  }
  }, { once: true });
}
