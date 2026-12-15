import { expect, it } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
it('production projection preserves supplied groups, filters unsafe links and leaves legacy data unchanged', () => {
  const rec = (id, data) => ({ id, data, rev: 1, checkedAt: null, updatedAt: '2026-11-24T00:00:00Z' });
  const link = { label: 'Legacy source '.repeat(20), url: 'https://example.com/source' };
  const legacy = { slack: [link], changes: [], preview: [], issues: [], other: [] };
  const records = [
    rec('sample:legacy', { links: legacy }),
    rec('sample:custom', { links: { slack: [link], 'Test reports': [link], Empty: [], Unsafe: [
      null, 1, [], {}, { ...link, url: 'http://example.com' }, { ...link, url: 'javascript:alert(1)' },
      { ...link, url: 'https://example-owner@example.com' }, { ...link, url: '/relative' },
    ], 'Bad\nname': [link], ['x'.repeat(65)]: [link] } }),
    rec('sample:missing', {}), rec('sample:malformed', { links: 'oops' }),
    rec('sample:partial', { links: { issues: 'oops', other: [null, link] } }),
  ];
  const before = JSON.stringify(records);
  const out = dashboardData({ version: 3, records });
  expect(out.records.map(record => record.links)).toEqual([
    legacy, { slack: [link], 'Test reports': [link], Empty: [], Unsafe: [] }, {}, {}, { issues: [], other: [link] },
  ]);
  expect(JSON.stringify(records)).toBe(before);
});

it.each([
  ['en', 'Running', 'Review', 'Verification'],
  ['cs', 'Rozpracováno', 'Ke kontrole', 'K ověření'],
])('derives %s lifecycle labels independently of check text and preserves check data', (locale, running, review, verification) => {
  const lastCheck = { result: 'Sample result', source: 'slack', actor: 'alice@example.com' };
  const rec = (id, state) => ({ id, data: { ...(state === undefined ? {} : { state }), stateLabel: 'Same legacy check text', lastCheck }, rev: 1, checkedAt: null, updatedAt: '2026-11-28T00:00:00Z' });
  const records = [rec('sample:running', 'running'), rec('sample:review', 'review'), rec('sample:duplicate', 'running'), rec('sample:unknown', 'awaiting_external_review'), rec('sample:default')];
  const before = JSON.stringify(records);
  const out = dashboardData({ version: 1, records }, undefined, locale).records;
  expect(out.map(record => record.stateLabel)).toEqual([running, review, running, 'Awaiting external review', verification]);
  expect(out.map(record => record.state)).toEqual(['running', 'review', 'running', 'awaiting_external_review', 'verification']);
  for (const record of out) {
    expect(record.checkLabel).toBe('Same legacy check text');
    expect(record.lastCheck).toEqual(lastCheck);
    expect(record.evidenceType).toBe('client_claim');
  }
  expect(JSON.stringify(records)).toBe(before);
});


it('overwrites legacy relationship payloads with the computed projection without rewriting records or relatedRecords', () => {
  const data = { relationships: [{ spoofed: true }], relatedRecords: ['sample:legacy'] };
  const record = { id: 'sample:projection', data, rev: 2, checkedAt: null, updatedAt: '2026-11-28T00:00:00Z' };
  const before = JSON.stringify(record);
  expect(dashboardData({ version: 1, records: [record] }).records[0]).toMatchObject({ relationships: [], relatedRecords: ['sample:legacy'] });
  const relationships = [{ type: 'blocks', perspective: 'blocks', otherTask: { id: 'sample:b', name: 'B', state: 'running' } }];
  expect(dashboardData({ version: 1, records: [{ ...record, relationships }] }).records[0].relationships).toEqual(relationships);
  expect(JSON.stringify(record)).toBe(before);
});

it('projects follow-up status for open next actions only and never trusts a stored projection', () => {
  const rec = (id, data) => ({ id, data, rev: 1, checkedAt: null, updatedAt: '2026-12-01T00:00:00Z' });
  const handoff = { sentAt: '2026-03-10T09:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] };
  const acceptance = { confirmedAt: '2026-03-10T11:00:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] };
  const spoofed = { action: 'Spoofed', acceptance: { status: 'confirmed', confirmedAt: '2026-03-10T11:00:00Z', evidence: [] } };
  const viewer = { issuer: 'https://issuer.example', sub: 'sample-user', email: 'sample@example.com' };
  const requestedFrom = [{ issuer: viewer.issuer, sub: viewer.sub }];
  const records = [
    rec('sample:pending', { state: 'running', requestedFrom, followUp: spoofed, nextAction: { label: 'Review results', responsible: 'Sample reviewer', handoff, nextCheckAt: '2026-03-11T09:00:00Z' } }),
    rec('sample:accepted', { state: 'review', nextAction: { label: 'Review results', who: 'Legacy reviewer', handoff, acceptance, lastReminderAt: '2026-03-10T10:00:00Z' } }),
    rec('sample:done', { state: 'done', followUp: spoofed, nextAction: { label: 'Review results', handoff, nextCheckAt: '2026-03-11T09:00:00Z' } }),
    rec('sample:legacy', { state: 'running', nextStep: 'Legacy step', followUp: spoofed }),
  ];
  const before = JSON.stringify(records);
  const out = dashboardData({ version: 1, records }, viewer).records;
  expect(out[0].followUp).toEqual({ action: 'Review results', responsible: 'Sample reviewer', handoff: { status: 'sent', ...handoff }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: '2026-03-11T09:00:00Z' });
  // A pending acceptance keeps the existing waiting-on-you projection.
  expect(out[0].waitingOnYou).toBe(true);
  expect(out[1].followUp).toMatchObject({ responsible: 'Legacy reviewer', acceptance: { status: 'confirmed', ...acceptance }, lastReminderAt: '2026-03-10T10:00:00Z' });
  expect(out[1].waitingOnYou).toBe(false);
  // Completed and legacy records carry no follow-up key, so no stale state reaches the dashboard.
  for (const record of out.slice(2)) expect(Object.hasOwn(record, 'followUp')).toBe(false);
  expect(out[3].nextStep).toBe('Legacy step');
  expect(JSON.stringify(records)).toBe(before);
});
