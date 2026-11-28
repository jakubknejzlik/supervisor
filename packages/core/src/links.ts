import { CATEGORY_CHARACTERS, CATEGORY_MAX_LENGTH } from './category';

// Names use the same text limits as task categories, without rewriting stored keys.
export function validLinkName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && value.length <= CATEGORY_MAX_LENGTH && CATEGORY_CHARACTERS.test(value);
}

export function usableLink(item: unknown): item is { label: string; url: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const { label, url } = item as Record<string, unknown>;
  if (typeof label !== 'string' || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch { return false; }
}

// Keep explicitly empty groups, but never manufacture absent ones.
export function normalizeLinks(links: unknown) {
  const source = links && typeof links === 'object' && !Array.isArray(links) ? links : {};
  return Object.fromEntries(Object.entries(source).filter(([name]) => validLinkName(name))
    .map(([name, items]) => [name, Array.isArray(items) ? items.filter(usableLink) : []])) as Record<string, { label: string; url: string }[]>;
}
