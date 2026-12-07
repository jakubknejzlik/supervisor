import { expect, it } from 'vitest';
import { groupCategories } from '@supervisor/core/category';
import { SupervisorLive as policy, SupervisorTheme as theme, compareRecords, recordStateLabel, recordCheckDetails, matchesRecordFilters } from '../src/app.js';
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
