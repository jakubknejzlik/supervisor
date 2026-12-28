import { expect, it } from 'vitest';
import { groupCategories } from '@supervisor/core/category';
import { tagLabels } from '@supervisor/core/tags';
import { SupervisorLive as policy, SupervisorTheme as theme, compareRecords, recordStateLabel, recordCheckDetails, matchesRecordFilters, followUpView, sourceHintsSaveOutcome, sourceHintsUpdate, sourceEditBase, suggestTags, editedTags } from '../src/app.js';
it('client version gating ignores duplicates, stale and malformed changes', () => {
  for (const event of [{ type: 'changed', version: 4 }, { type: 'changed', version: 5 }, { type: 'other', version: 6 }, { type: 'changed', version: '6' }, { type: 'changed', version: NaN }, null]) expect(policy.needsRefresh(event, 5)).toBe(false);
  expect(policy.needsRefresh({ type: 'changed', version: 6, ids: [] }, 5)).toBe(true);
});
it('client reconnect backoff grows exponentially with jitter and caps at 30 seconds', () => {
  expect([0, 1, 2, 3, 4, 5, 1000].map(n => policy.reconnectDelay(n, 1))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  expect(policy.reconnectDelay(0, 0)).toBe(500);
  expect(policy.reconnectDelay(1000, 0)).toBe(15000);
  expect(policy.reconnectDelay(2, .5)).toBe(3000);
});
it('client preserves named and explicitly empty groups, filters unusable links and preserves the full legacy shape', () => {
  const link = { label: 'Legacy source '.repeat(20), url: 'https://example.com/source' };
  const legacy = { slack: [link], changes: [], preview: [], issues: [], other: [] };
  const records = policy.normalizeRecords([
    { links: legacy }, { links: { 'Test reports': [link], Empty: [], Unsafe: [
      null, 1, [], {}, { ...link, url: 'http://example.com' }, { ...link, url: 'javascript:alert(1)' },
      { ...link, url: 'https://example-owner@example.com' }, { ...link, url: '/relative' },
    ], 'Bad\nname': [link], ['x'.repeat(65)]: [link] } },
    {}, { links: [] }, { links: { issues: 'oops', other: [null, link] } }, null,
  ]);
  expect(records.map(record => record.links)).toEqual([
    legacy, { 'Test reports': [link], Empty: [], Unsafe: [] }, {}, {}, { issues: [], other: [link] },
  ]);
});

it('resolves only supported saved themes and defaults to System', () => {
  for (const value of ['light', 'dark', 'system']) expect(theme.resolve(() => ({ getItem: key => key === 'supervisor.theme' ? value : null }))).toBe(value);
  for (const value of [null, '', 'broken', '"dark"', 'DARK']) expect(theme.resolve(() => ({ getItem: () => value }))).toBe('system');
  expect(theme.resolve(() => { throw new Error('Blocked'); })).toBe('system');
  expect(theme.resolve(() => ({ getItem() { throw new Error('Blocked'); } }))).toBe('system');
});
it('persists valid choices and tolerates unavailable storage and quota errors', () => {
  const values = new Map();
  const storage = () => ({ setItem: (key, value) => values.set(key, value) });
  for (const value of ['light', 'dark', 'system']) {
    theme.persist(storage, value);
    expect(values.get('supervisor.theme')).toBe(value);
  }
  theme.persist(storage, 'broken');
  expect(values.get('supervisor.theme')).toBe('system');
  expect(() => theme.persist(() => { throw new Error('Blocked'); }, 'dark')).not.toThrow();
  expect(() => theme.persist(() => ({ setItem() { throw new Error('Quota'); } }), 'light')).not.toThrow();
});
it('follows system appearance only for System', () => {
  for (const dark of [false, true]) {
    expect(theme.effective('system', dark)).toBe(dark ? 'dark' : 'light');
    expect(theme.effective('light', dark)).toBe('light');
    expect(theme.effective('dark', dark)).toBe('dark');
  }
});

it('sorts due dates within viewer pins, undated last, then priority and name', () => {
  const records = [
    { name: 'Unpinned early', dueDate: '2026-01-01', priority: 'highest' },
    { name: 'Pinned missing', waitingOnYou: true },
    { name: 'Pinned late', dueDate: '2026-12-31', waitingOnYou: true },
    { name: 'Beta', dueDate: '2026-03-10', priority: { level: ' HIGH ' } },
    { name: 'Alpha', dueDate: '2026-03-10', priority: 'high' },
    { name: 'Low', dueDate: '2026-03-10', priority: 'low' },
    { name: 'Invalid', dueDate: '2026-02-30', priority: 'highest' },
    { name: 'Cleared', dueDate: null },
    { name: 'Missing' },
  ];
  expect(records.toSorted((a, b) => compareRecords(a, b, 'due-asc', 'en')).map(r => r.name)).toEqual([
    'Pinned late', 'Pinned missing', 'Unpinned early', 'Alpha', 'Beta', 'Low', 'Invalid', 'Cleared', 'Missing',
  ]);
});
it.each([
  ['checked-desc', ['Pinned', 'High', 'Beta', 'Alpha', 'Missing']],
  ['checked-asc', ['Pinned', 'High', 'Missing', 'Alpha', 'Beta']],
  ['name', ['Pinned', 'High', 'Alpha', 'Beta', 'Missing']],
])('preserves existing %s ordering: pin, priority, chosen sort, name', (sort, names) => {
  const records = [
    { name: 'Beta', checkedAt: '2026-03-11T00:00:00Z', dueDate: '2026-01-01' },
    { name: 'Missing', checkedAt: null, dueDate: '2026-01-02' },
    { name: 'Alpha', checkedAt: '2026-03-10T00:00:00Z', dueDate: '2026-12-31' },
    { name: 'High', priority: 'high', checkedAt: '2026-01-01T00:00:00Z' },
    { name: 'Pinned', waitingOnYou: true, priority: 'low' },
  ];
  expect(records.toSorted((a, b) => compareRecords(a, b, sort, 'en')).map(r => r.name)).toEqual(names);
  const tied = [{ name: 'Beta' }, { name: 'Alpha' }].map(r => ({ ...r, checkedAt: '2026-03-10T00:00:00Z' }));
  expect(tied.toSorted((a, b) => compareRecords(a, b, sort, 'en')).map(r => r.name)).toEqual(['Alpha', 'Beta']);
});

it.each([
  ['en', 'Running', 'Review', 'Checked — claimed by alice@example.com via slack', 'Result: Sample result'],
  ['cs', 'Rozpracováno', 'Ke kontrole', 'Zkontrolováno — tvrzení od alice@example.com přes slack', 'Výsledek: Sample result'],
])('derives %s lifecycle badges and separate check details for current and legacy records', (locale, running, review, claim, result) => {
  const metadata = { stateLabel: 'Same legacy check text', lastCheck: { actor: 'alice@example.com', source: 'slack', result: 'Sample result' }, generatedLabels: { state: 'clientClaim', values: { actor: 'alice@example.com', source: 'slack' } } };
  expect(recordStateLabel({ ...metadata, state: 'running' }, locale)).toBe(running);
  expect(recordStateLabel({ ...metadata, state: 'review' }, locale)).toBe(review);
  expect(recordStateLabel({ ...metadata, state: 'awaiting_external_review' }, locale)).toBe('Awaiting external review');
  expect(recordStateLabel({ ...metadata, state: 'awaitingExternalReview' }, locale)).toBe('Awaiting External Review');
  expect(recordCheckDetails({ ...metadata, checkLabel: 'Legacy wording' }, locale)).toEqual([claim, result, 'Legacy wording']);
  expect(recordCheckDetails({ state: 'running', stateLabel: 'Legacy wording' }, locale)).toEqual(['Legacy wording']);
  expect(recordCheckDetails({ state: 'running', stateLabel: running }, locale)).toEqual([]);
  expect(recordCheckDetails({ stateLabel: running, checkLabel: null, lastCheck: metadata.lastCheck }, locale)).toEqual([claim, result]);
  expect(recordCheckDetails({ generatedLabels: metadata.generatedLabels }, locale)).toEqual([claim]);
  expect(recordCheckDetails({ lastCheck: { actor: null } }, locale)).toEqual([locale === 'en' ? 'Client claim not recorded' : 'Tvrzení klienta není zaznamenáno']);
  expect(recordCheckDetails({ lastCheck: { source: 'manual', result: '<script>sample</script>' } }, locale)).toEqual([
    locale === 'en' ? 'Checked — claimed by Not recorded via manual check' : 'Zkontrolováno — tvrzení od Nedoloženo přes ruční kontrolu',
    locale === 'en' ? 'Result: <script>sample</script>' : 'Výsledek: <script>sample</script>',
  ]);
});

it('shares search, state, completed and viewer predicates across categories', () => {
  const records = [
    { name: 'Café task', category: 'Sample', state: 'done', waitingOnYou: true },
    { name: 'Cafe task', category: 'Other', state: 'review', waitingOnYou: true },
    { name: 'Different task', category: 'Sample', state: 'review', waitingOnYou: false },
  ];
  const matching = filters => records.filter(record => matchesRecordFilters(record, filters));
  expect(matching({})).toEqual(records.slice(1));
  expect(matching({ query: ' CAFE ', you: true })).toEqual([records[1]]);
  expect(matching({ query: 'cafe', you: true, done: true })).toEqual(records.slice(0, 2));
  expect(matching({ state: 'done' })).toEqual([records[0]]);
  expect(matching({ state: 'review', done: true, you: true })).toEqual([records[1]]);
  expect(matching({ query: 'no match', done: true })).toEqual([]);
  for (const field of ['implementer', 'jiraAssignee', 'goal', 'agent', 'owner', 'status', 'nextStep', 'waitingOn', 'recordId']) {
    expect(matchesRecordFilters({ [field]: 'Café' }, { query: 'cafe' })).toBe(true);
  }
  expect(matchesRecordFilters({ nextAction: { label: 'Café' } }, { query: 'cafe' })).toBe(true);
  expect(matchesRecordFilters({ category: 'Café' }, { query: 'cafe' })).toBe(true);
});

it('searches the group label while retaining the raw agent spelling', () => {
  const records = [{ agent: 'Q.R.S.' }, { agent: 'Qrs' }, { agent: 'Qrs' }];
  const groups = groupCategories(records);
  const search = query => records.filter(r => matchesRecordFilters(r, { query }, groups.get(r)));
  expect(search('Qrs')).toEqual(records);
  expect(search('Q.R.S.')).toEqual([records[0]]);
});

const now = Date.parse('2026-03-12T12:00:00Z');
const sent = { status: 'sent', sentAt: '2026-03-10T09:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] };
const confirmed = { status: 'confirmed', confirmedAt: '2026-03-10T11:00:00+01:00', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }, { label: 'Unsafe', url: 'http://example.com/unsafe' }] };
const projected = (overrides = {}) => ({ action: 'Review results', responsible: 'Sample reviewer', handoff: { status: 'unknown' }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: null, ...overrides });
it('derives sent versus accepted, owner, reminder and next check from the follow-up projection', () => {
  const pending = followUpView({ state: 'running', nextAction: { label: 'Review results' }, followUp: projected({ handoff: sent, lastReminderAt: '2026-03-11T09:00:00Z', nextCheckAt: '2026-03-13T09:00:00Z' }) }, now);
  expect(pending).toEqual({
    tracked: true, responsible: 'Sample reviewer', handoff: 'pending', sentAt: sent.sentAt, acceptedAt: null,
    sentEvidence: sent.evidence, acceptedEvidence: [], lastReminderAt: '2026-03-11T09:00:00Z', nextCheckAt: '2026-03-13T09:00:00Z', overdue: false, missing: false,
  });
  const accepted = followUpView({ state: 'review', followUp: projected({ handoff: sent, acceptance: confirmed }) }, now);
  expect(accepted).toMatchObject({ handoff: 'accepted', acceptedAt: confirmed.confirmedAt, acceptedEvidence: [confirmed.evidence[0]], overdue: false, missing: false });
  expect(followUpView({ state: 'running', followUp: projected() }, now)).toMatchObject({ handoff: 'unknown', sentAt: null, overdue: false });
});
it('marks overdue owner work and missing next steps only while the record is active', () => {
  const overdue = projected({ handoff: sent, acceptance: confirmed, nextCheckAt: '2026-03-12T11:59:59Z' });
  expect(followUpView({ state: 'running', followUp: overdue }, now).overdue).toBe(true);
  // Offsets are compared as instants: 13:30+02:00 is 11:30Z, already past.
  expect(followUpView({ state: 'running', followUp: projected({ nextCheckAt: '2026-03-12T13:30:00+02:00' }) }, now).overdue).toBe(true);
  expect(followUpView({ state: 'running', followUp: projected({ nextCheckAt: '2026-03-12T12:00:00Z' }) }, now).overdue).toBe(false);
  expect(followUpView({ state: 'running', followUp: projected({ action: null }) }, now).missing).toBe(true);
  expect(followUpView({ state: 'running', nextStep: '', waitingOn: '' }, now)).toMatchObject({ tracked: false, missing: true, overdue: false });
  for (const state of ['paused', 'deferred', 'backlog']) {
    expect(followUpView({ state, followUp: { ...overdue, action: null } }, now)).toMatchObject({ tracked: true, overdue: false, missing: false });
  }
  // Completed records never carry warnings, even from a stale snapshot that still has a projection.
  expect(followUpView({ state: 'done', followUp: overdue }, now)).toBeNull();
  expect(followUpView({ state: 'done', nextStep: '' }, now)).toBeNull();
});
it('keeps requests for your decision separate from overdue owner work', () => {
  const overdue = { name: 'Overdue owner work', state: 'running', waitingOnYou: false, followUp: projected({ handoff: sent, nextCheckAt: '2026-03-01T00:00:00Z' }) };
  const decision = { name: 'Decision for you', state: 'decision', waitingOnYou: true, followUp: projected({ handoff: sent, nextCheckAt: '2026-03-20T00:00:00Z' }) };
  expect(followUpView(overdue, now).overdue).toBe(true);
  expect(followUpView(decision, now)).toMatchObject({ overdue: false, handoff: 'pending' });
  // A pending acceptance or an overdue check never changes the existing waiting-on-you pin or filter.
  expect([overdue, decision].toSorted((a, b) => compareRecords(a, b, 'name', 'en')).map(r => r.name)).toEqual(['Decision for you', 'Overdue owner work']);
  expect([overdue, decision].filter(r => matchesRecordFilters(r, { you: true }))).toEqual([decision]);
});
it('reads legacy and malformed records without inventing follow-up state', () => {
  const unknown = { tracked: false, responsible: null, handoff: 'unknown', sentAt: null, acceptedAt: null, sentEvidence: [], acceptedEvidence: [], lastReminderAt: null, nextCheckAt: null, overdue: false, missing: false };
  // Older snapshots have no projection; legacy next-step text and waitingOn still count as a next step.
  expect(followUpView({ state: 'running', nextStep: 'Legacy next step' }, now)).toEqual(unknown);
  expect(followUpView({ state: 'running', waitingOn: 'Sample reviewer' }, now)).toEqual(unknown);
  expect(followUpView({ state: 'running', nextAction: { label: 'Legacy action', isViewer: true } }, now)).toEqual(unknown);
  for (const followUp of [null, 'accepted', [], 42]) expect(followUpView({ state: 'running', nextStep: 'Next', followUp }, now)).toEqual(unknown);
  expect(followUpView({ state: 'running', followUp: { action: 'Next', handoff: { status: 'sent', sentAt: 'yesterday' }, acceptance: { status: 'confirmed', confirmedAt: 7 }, nextCheckAt: 'soon', lastReminderAt: 1, responsible: ' ' } }, now))
    .toEqual({ ...unknown, tracked: true });
});

it('ties a finished hints save to the edit session that sent it', () => {
  const session = (draft, base = 'Saved') => ({ draft, base, saving: false });
  const sent = 'Read pinned items';
  // Nothing changed meanwhile: a success closes the editor.
  let edit = session(sent);
  expect(sourceHintsSaveOutcome(edit, edit, sent, true)).toBe('close');
  // Text typed while the save was in flight stays open.
  edit = session(sent + ' and their threads');
  expect(sourceHintsSaveOutcome(edit, edit, sent, true)).toBe('keep');
  // Cancelled, or cancelled and reopened: the stale response never touches the new session.
  edit = session(sent);
  expect(sourceHintsSaveOutcome(undefined, edit, sent, true)).toBe('ignore');
  expect(sourceHintsSaveOutcome(session('Saved'), edit, sent, true)).toBe('ignore');
  expect(sourceHintsSaveOutcome(session(sent), edit, sent, true)).toBe('ignore');
  expect(sourceHintsSaveOutcome(session('Saved'), edit, sent, 'conflict')).toBe('ignore');
  // Conflicts keep the draft; failed requests leave the editor for another try.
  expect(sourceHintsSaveOutcome(edit, edit, sent, 'conflict')).toBe('conflict');
  expect(sourceHintsSaveOutcome(edit, edit, sent, false)).toBe('retry');
  // The kept text is then based on the value the server stored.
  expect(sourceHintsUpdate(`  ${sent}\n`, 'Saved')).toEqual({ hints: sent, expectedHints: 'Saved' });
});

it('bases each Settings enable, disable and interval edit on the displayed source revision', () => {
  expect(sourceEditBase({ id: 'a', rev: 3 })).toEqual({ expectedRev: 3 });
  expect({ checkIntervalMinutes: 60, ...sourceEditBase({ rev: 1 }) }).toEqual({ checkIntervalMinutes: 60, expectedRev: 1 });
  // Snapshots from servers without revisions, or malformed ones, send none.
  for (const source of [{}, { rev: 0 }, { rev: '2' }, { rev: 1.5 }, null, undefined]) expect(sourceEditBase(source)).toEqual({});
});

it('matches any selected tag in any case, adds untagged tasks when selected and combines with the other filters', () => {
  const records = [
    { name: 'Both', state: 'running', tags: ['Design', 'Čeká na klienta'] }, { name: 'Variant', state: 'done', tags: ['design'] },
    { name: 'Other', state: 'running', tags: ['a, b & c'] }, { name: 'Legacy', state: 'running' }, { name: 'Cleared', state: 'review', tags: [] },
  ];
  const shown = filters => records.filter(record => matchesRecordFilters(record, { done: true, ...filters })).map(record => record.name);
  expect(shown({})).toEqual(records.map(record => record.name));
  expect(shown({ tags: ['design'] })).toEqual(['Both', 'Variant']);
  expect(shown({ tags: ['design', 'a, b & c'] })).toEqual(['Both', 'Variant', 'Other']);
  expect(shown({ untagged: true })).toEqual(['Legacy', 'Cleared']);
  expect(shown({ tags: ['čeká na klienta'], untagged: true })).toEqual(['Both', 'Legacy', 'Cleared']);
  expect(shown({ tags: ['design'], done: false })).toEqual(['Both']);
  expect(shown({ untagged: true, state: 'review' })).toEqual(['Cleared']);
  expect(shown({ tags: ['design'], query: 'variant' })).toEqual(['Variant']);
  expect(shown({ tags: ['missing'] })).toEqual([]);
});
it('suggests existing tags the task does not have, ignoring case and accents, prefix matches first', () => {
  const labels = tagLabels([{ tags: ['Design', 'Redesign'] }, { tags: ['Čeká na klienta'] }, { tags: ['design'] }]);
  expect(suggestTags(labels, {}, 'DES', 'en')).toEqual(['Design', 'Redesign']);
  expect(suggestTags(labels, { tags: ['design'] }, 'des', 'en')).toEqual(['Redesign']);
  expect(suggestTags(labels, {}, ' ceka', 'cs')).toEqual(['Čeká na klienta']);
  expect(suggestTags(labels, {}, '', 'en')).toHaveLength(3);
  expect(suggestTags(labels, {}, 'nothing', 'en')).toEqual([]);
});
it('edits one tag of a task: reuses the shared spelling, keeps the others and stops invalid or repeated tags, at any number of tags', () => {
  const labels = tagLabels([{ tags: ['Design'] }]);
  expect(editedTags({}, { add: ' design ' }, labels)).toEqual(['Design']);
  expect(editedTags({ tags: ['Ready'] }, { add: 'a, b & c' }, labels)).toEqual(['Ready', 'a, b & c']);
  expect(editedTags({ tags: ['Ready', 'Design'] }, { remove: 'design' }, labels)).toEqual(['Ready']);
  expect(editedTags({ tags: ['Design'] }, { add: 'DESIGN' }, labels)).toBe('tagDuplicate');
  expect(editedTags({}, { add: '  ' }, labels)).toBe('tagInvalid');
  const many = Array.from({ length: 60 }, (_, index) => `Tag ${index}`);
  expect(editedTags({ tags: many }, { add: 'More' }, labels)).toEqual([...many, 'More']);
  expect(editedTags({ tags: many }, { remove: 'tag 55' }, labels)).toEqual(many.filter(tag => tag !== 'Tag 55'));
  expect(matchesRecordFilters({ state: 'running', tags: many }, { tags: ['tag 59'] })).toBe(true);
});
