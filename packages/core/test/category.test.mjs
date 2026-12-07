import { expect, it } from 'vitest';
import { effectiveCategory, fallbackCategoryKey, groupCategories, matchesCategory } from '@supervisor/core/category';
import { recordPatch, schemas } from '@supervisor/core/schema';

const invalid = ['', '   ', 'a'.repeat(65), 42, false, {}, []];
for (let code = 0; code <= 0x1f; code++) invalid.push(` ${String.fromCharCode(code)}Category `);
invalid.push('Category\u007f');

it('validates the same trimmed category bounds on writes and list filters', () => {
  for (const value of ['Category', ' a ', 'a'.repeat(64), ` ${'a'.repeat(64)} `, 'Vývoj']) {
    expect(recordPatch.parse({ category: value }).category).toBe(value.trim());
    expect(schemas.list_records.parse({ category: value }).category).toBe(value.trim());
  }
  for (const category of invalid) {
    expect(recordPatch.safeParse({ category }).success).toBe(false);
    expect(schemas.list_records.safeParse({ category }).success).toBe(false);
  }
  expect(recordPatch.parse({ category: null })).toEqual({ category: null });
  expect(schemas.list_records.safeParse({ category: null }).success).toBe(false);
  expect(recordPatch.parse({ agent: 'Agent A', owner: 'Operator', project: 'sample', custom: { keep: true } }))
    .toEqual({ agent: 'Agent A', owner: 'Operator', project: 'sample', custom: { keep: true } });
});

it('projects category then the original agent/project fallback without mutation', () => {
  const record = Object.freeze({ category: ' Category ', agent: 'Agent A', project: 'sample', owner: 'Operator' });
  expect(effectiveCategory(record)).toBe('Category');
  expect(record.category).toBe(' Category ');
  for (const category of [...invalid, null, undefined]) {
    expect(effectiveCategory({ ...record, category })).toBe('Agent A');
    expect(effectiveCategory({ project: 'sample', category })).toBe('sample');
    expect(effectiveCategory({ category })).toBeNull();
  }
  expect(effectiveCategory({ agent: '', project: 'sample' })).toBe('sample');
  expect(effectiveCategory({ owner: 'Operator', group: 'Ignored' })).toBeNull();
});

it('folds fallback keys with NFKC, lowercase and Unicode letters and digits only', () => {
  for (const value of ['Q.R.S.', 'Q.R.S', 'Qrs', ' q r s ', 'ＱＲＳ']) {
    expect(fallbackCategoryKey(value)).toBe('qrs');
  }
  expect(fallbackCategoryKey(' Ž.Л.９! ')).toBe('žл9');
  expect(fallbackCategoryKey('É')).toBe(fallbackCategoryKey('E\u0301'));
  for (const value of ['', '   ', '...', ' -_!🙂 ']) {
    expect(fallbackCategoryKey(value)).toBe('');
    expect(effectiveCategory({ agent: value, project: 'Sample project' })).toBe('Sample project');
    expect(effectiveCategory({ agent: value, project: '...' })).toBeNull();
    expect(effectiveCategory({ agent: value })).toBeNull();
  }
  expect(effectiveCategory({ agent: 42, project: 'Sample project' })).toBe('Sample project');
  expect(effectiveCategory({ agent: {}, project: [] })).toBeNull();
});

it('groups fallback variants by frequency with a lexicographic tie-break, without mutation', () => {
  const records = ['Qrs', 'Q.R.S.', 'Q.R.S', 'Qrs'].map(agent => Object.freeze({ agent }));
  expect([...groupCategories(records).values()]).toEqual(Array(4).fill('Qrs'));
  const tied = records.slice(0, 3);
  for (const input of [tied, tied.toReversed()]) {
    expect([...groupCategories(input).values()]).toEqual(Array(3).fill('Q.R.S'));
  }
  expect(records.map(r => r.agent)).toEqual(['Qrs', 'Q.R.S.', 'Q.R.S', 'Qrs']);
  const projects = [{ agent: '...', project: 'Sample.Project' }, { project: 'sample project' }, { project: '...' }, {}];
  expect([...groupCategories(projects).values()]).toEqual(['Sample.Project', 'Sample.Project', null, null]);
});

it('keeps explicit categories exact and prefers their labels for matching fallback keys', () => {
  const records = [
    { agent: 'Q.R.S.' }, { agent: 'Qrs' },
    { category: ' qrs ', agent: 'Other agent' },
    { category: 'Q.R.S', agent: 'Other agent' },
    { category: '...', agent: 'Qrs' },
  ].map(Object.freeze);
  for (const input of [records, records.toReversed()]) {
    const groups = groupCategories(input);
    expect(records.map(r => groups.get(r))).toEqual(['Q.R.S', 'Q.R.S', 'qrs', 'Q.R.S', '...']);
  }
  expect(effectiveCategory(records[2])).toBe('qrs');
  expect(matchesCategory(records[2], 'QRS')).toBe(false);
  expect(matchesCategory(records[2], 'qrs')).toBe(true);
  expect(matchesCategory(records[0], 'QRS')).toBe(true);
  expect(matchesCategory({ agent: '...' }, '...')).toBe(false);
});
