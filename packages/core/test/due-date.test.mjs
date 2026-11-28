import { expect, it } from 'vitest';
import { parseDueDate, deadlineStatus } from '@supervisor/core/due-date';
import { recordPatch, schemas } from '@supervisor/core/schema';

const invalid = [undefined, null, '', '2026-02-30', '2026-02-29', '1900-02-29', '2026-04-31', '2026-13-01', '2026-00-01', '2026-01-00', '2026-1-5', '2026-01-5', '2026-01-01T00:00:00Z', ' 2026-01-01', '2026-01-01\n', '0000-01-01', 20260310, {}, []];
it('parses strict real calendar dates and rejects invalid legacy values', () => {
  for (const date of ['2026-03-10', '2024-02-29', '2000-02-29', '0001-01-01', '9999-12-31']) expect(parseDueDate(date)).toBe(date);
  for (const value of invalid) expect(parseDueDate(value)).toBeNull();
});
it('validates due dates on upsert and permits null clearing or omission', () => {
  for (const dueDate of ['2026-03-10', '2024-02-29', null]) {
    expect(schemas.upsert_record.parse({ id: 'sample:due', expectedRev: 0, patch: { dueDate } }).patch).toEqual({ dueDate });
  }
  expect(recordPatch.parse({ name: 'Legacy' })).toEqual({ name: 'Legacy' });
  for (const dueDate of invalid.filter(value => value !== undefined && value !== null)) expect(recordPatch.safeParse({ dueDate }).success).toBe(false);
});
it.each([
  ['2026-03-13', null], // Day before the window.
  ['2026-03-12', 'due-soon'], // First day of the window.
  ['2026-03-11', 'due-soon'],
  ['2026-03-10', 'due-soon'], // Due date.
  ['2026-03-09', 'overdue'], // Day after the deadline.
])('classifies %s at the calendar boundary', (due, status) => {
  expect(deadlineStatus(due, 'running', new Date('2026-03-10T23:30:00Z'), 'UTC')).toBe(status);
});
it('uses the deployment calendar date, defaulting to UTC', () => {
  const now = new Date('2026-03-10T23:30:00Z');
  expect(deadlineStatus('2026-03-13', 'running', now)).toBeNull();
  expect(deadlineStatus('2026-03-13', 'running', now, 'Pacific/Auckland')).toBe('due-soon');
  expect(deadlineStatus('2026-03-10', 'running', now, 'UTC')).toBe('due-soon');
  expect(deadlineStatus('2026-03-10', 'running', now, 'Pacific/Auckland')).toBe('overdue');
  expect(deadlineStatus('2026-03-10', 'running', now, 'invalid')).toBe('due-soon');
});
it.each([
  ['2026-03-01T12:00:00Z', '2026-02-28', 'overdue'],
  ['2024-02-28T12:00:00Z', '2024-03-01', 'due-soon'],
  ['2026-12-30T12:00:00Z', '2027-01-01', 'due-soon'],
  ['2026-03-07T17:00:00Z', '2026-03-09', 'due-soon'],
])('compares calendar days across month, year and daylight-saving boundaries: %s', (now, due, status) => {
  expect(deadlineStatus(due, 'running', new Date(now), 'America/New_York')).toBe(status);
});
it('suppresses indicators for completed tasks and missing or invalid stored dates', () => {
  const now = new Date('2026-03-10T23:30:00Z');
  for (const due of ['2026-03-09', '2026-03-10', '2026-03-12']) expect(deadlineStatus(due, 'done', now)).toBeNull();
  for (const due of invalid) expect(deadlineStatus(due, 'running', now)).toBeNull();
  expect(deadlineStatus('2026-03-10', 'running', new Date(NaN))).toBeNull();
});
