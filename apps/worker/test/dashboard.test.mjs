import { expect, it } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
it('production projection always emits all five link slots for partial MCP links', () => {
  const rec = (id, data) => ({ id, data, rev: 1, checkedAt: null, updatedAt: '2026-11-24T00:00:00Z' });
  const out = dashboardData({ version: 3, records: [
    rec('sample-c:partial-two-slots', { agent: 'Agent C', links: { slack: [{ label: 'S', url: 'https://s' }], changes: [] } }),
    rec('sample-c:partial-one-slot', { agent: 'Agent C', links: { slack: [] } }),
    rec('sample-c:partial-four-slots', { agent: 'Agent C', links: { slack: [], changes: [], preview: [], issues: [] } }),
    rec('sample:no-links', { agent: 'Agent A' }),
    rec('sample:bad-links', { agent: 'Agent A', links: 'oops' }),
  ] });
  expect(out.repository).toBeNull();
  for (const r of out.records) expect(Object.keys(r.links).sort()).toEqual(['changes', 'issues', 'other', 'preview', 'slack']);
  for (const r of out.records) for (const v of Object.values(r.links)) expect(Array.isArray(v)).toBe(true);
  expect(out.records[0].links.slack).toEqual([{ label: 'S', url: 'https://s' }]);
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
