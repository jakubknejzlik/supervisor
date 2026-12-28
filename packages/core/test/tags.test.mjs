import { expect, it } from 'vitest';
import { normalizeTags, parseTag, tagKey, tagLabels, taskTags, TAG_MAX_LENGTH } from '@supervisor/core/tags';

it('trims surrounding whitespace and preserves spelling, inner spaces, punctuation and Unicode', () => {
  for (const [value, tag] of [['  Design ', 'Design'], ['\tReady to test\n', 'Ready to test'], ['\u00a0Čeká na klienta\u3000', 'Čeká na klienta'],
    ['a,  b & c=d?#/%', 'a,  b & c=d?#/%'], ['<b>"bold"</b>', '<b>"bold"</b>'], ['👩‍💻 客户', '👩‍💻 客户'], ['x'.repeat(TAG_MAX_LENGTH), 'x'.repeat(TAG_MAX_LENGTH)]]) expect(parseTag(value)).toBe(tag);
});
it('rejects empty, invisible, control-character, overlong and non-string values', () => {
  for (const value of ['', '   ', '\u200b', ' \u2060 ', 'a\nb', 'a\u0000', '\u007f', 'a\ud800', 'x'.repeat(TAG_MAX_LENGTH + 1), null, undefined, 7, {}, ['Design']]) expect(parseTag(value), JSON.stringify(value)).toBeNull();
});
it('treats case and Unicode-equivalent variants as one tag, and accents as different tags', () => {
  expect(tagKey('Design')).toBe(tagKey('dESIGN'));
  expect(tagKey('ČEKÁ NA KLIENTA')).toBe(tagKey('čeká na klienta'.normalize('NFD')));
  expect(tagKey('Čeká')).not.toBe(tagKey('Ceka'));
});
it('stores each case variant once with its first spelling, clears with null or an empty list and rejects invalid lists whole', () => {
  expect(normalizeTags([' Design ', 'design', 'Čeká na klienta', 'DESIGN'])).toEqual(['Design', 'Čeká na klienta']);
  expect(normalizeTags([])).toEqual([]);
  expect(normalizeTags(null)).toBeNull();
  // Any number of distinct tags is valid.
  const many = Array.from({ length: 1000 }, (_, index) => `Tag ${index}`);
  expect(normalizeTags([...many, 'TAG 0'])).toEqual(many);
  expect(taskTags({ tags: many })).toEqual(many);
  for (const value of [undefined, 'Design', { 0: 'Design' }, 7, ['Design', ' '], ['Design', 7], [null], [...many, ' ']]) expect(normalizeTags(value), JSON.stringify(value)).toBeUndefined();
});
it('reads missing or unusable stored values as no tags without changing the record', () => {
  for (const tags of [undefined, null, 'Design', 7, {}, [], [' ', 7, null]]) expect(taskTags({ tags })).toEqual([]);
  const record = { tags: ['Design', 'design', '', ' Ready '] };
  expect(taskTags(record)).toEqual(['Design', 'Ready']);
  expect(record.tags).toHaveLength(4);
});
it('labels a shared tag with its most frequent spelling, ties lexicographically first', () => {
  const records = [{ tags: ['design', 'QA'] }, { tags: ['Design'] }, {}, { tags: ['Design', 'qa'] }];
  expect([...tagLabels(records)]).toEqual([['design', 'Design'], ['qa', 'QA']]);
  expect([...tagLabels([])]).toEqual([]);
});
