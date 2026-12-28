// Shared free-text task tags. Zod-free: the dashboard bundle uses the same rules
// as the store. Tags are user text and never affect state or supervision.
export const TAG_MAX_LENGTH = 64;
export const TAGS_MAX_COUNT = 50;
// Control characters and lone surrogates cannot be displayed or kept in a URL.
const FORBIDDEN = /[\p{Cc}\p{Cs}]/u;
const VISIBLE = /[^\s\p{Cf}]/u;

/** The trimmed tag with its spelling preserved, or null when it is not a usable tag. */
export function parseTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.trim();
  return tag.length <= TAG_MAX_LENGTH && VISIBLE.test(tag) && !FORBIDDEN.test(tag) ? tag : null;
}

/** Case variants (and Unicode-equivalent forms) of one tag share this key; accents stay distinct. */
export const tagKey = (tag: string) => tag.normalize('NFC').toLowerCase().normalize('NFC');

function uniqueTags(tags: string[]) {
  const byKey = new Map<string, string>();
  for (const tag of tags) if (!byKey.has(tagKey(tag))) byKey.set(tagKey(tag), tag);
  return [...byKey.values()];
}

/** Value to store for a written tag list (null clears), or undefined when it is invalid. */
export function normalizeTags(value: unknown): string[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const tags = value.map(parseTag);
  if (!tags.every(tag => tag !== null)) return undefined;
  const unique = uniqueTags(tags);
  return unique.length <= TAGS_MAX_COUNT ? unique : undefined;
}

/** Read-time tags of a record; missing or unusable stored values are no tags. */
export function taskTags(record: { tags?: unknown }): string[] {
  return Array.isArray(record.tags) ? uniqueTags(record.tags.map(parseTag).filter(tag => tag !== null)) : [];
}

/**
 * Every tag in use as key -> label. Records keep their own stored spelling; the
 * shared label is the most frequent one, ties the lexicographically first.
 */
export function tagLabels(records: readonly { tags?: unknown }[]): Map<string, string> {
  const variants = new Map<string, Map<string, number>>();
  for (const record of records) for (const tag of taskTags(record)) {
    const counts = variants.get(tagKey(tag)) ?? new Map<string, number>();
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
    variants.set(tagKey(tag), counts);
  }
  return new Map([...variants].map(([key, counts]) =>
    [key, [...counts].sort(([a, ac], [b, bc]) => bc - ac || (a < b ? -1 : a > b ? 1 : 0))[0]![0]]));
}
