export const CATEGORY_MAX_LENGTH = 64;
export const CATEGORY_CHARACTERS = /^[^\u0000-\u001f\u007f]*$/;

type CategoryRecord = { category?: unknown; agent?: unknown; project?: unknown };

export function fallbackCategoryKey(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function explicitCategory(record: CategoryRecord) {
  const value = record.category;
  if (typeof value === 'string' && CATEGORY_CHARACTERS.test(value)) {
    const category = value.trim();
    if (category.length > 0 && category.length <= CATEGORY_MAX_LENGTH) return category;
  }
  return null;
}

// Read-time projections only. Never write these fallbacks into stored data.
export function effectiveCategory(record: CategoryRecord) {
  const explicit = explicitCategory(record);
  if (explicit !== null) return explicit;
  for (const value of [record.agent, record.project]) {
    if (typeof value === 'string' && fallbackCategoryKey(value)) return value;
  }
  return null;
}

export function matchesCategory(record: CategoryRecord, filter: string) {
  const explicit = explicitCategory(record);
  if (explicit !== null) return explicit === filter;
  const fallback = effectiveCategory(record);
  return fallback !== null && fallbackCategoryKey(fallback) === fallbackCategoryKey(filter);
}

export function groupCategories<T extends CategoryRecord>(records: readonly T[]): Map<T, string | null> {
  const explicitLabels = new Map<string, string>();
  const variants = new Map<string, Map<string, number>>();
  for (const record of records) {
    const value = effectiveCategory(record);
    if (value === null) continue;
    const key = fallbackCategoryKey(value);
    if (explicitCategory(record) !== null) {
      // Colliding explicit labels stay separate; choose deterministically for fallbacks.
      const previous = explicitLabels.get(key);
      if (previous === undefined || value < previous) explicitLabels.set(key, value);
    } else {
      const counts = variants.get(key) ?? new Map<string, number>();
      counts.set(value, (counts.get(value) ?? 0) + 1);
      variants.set(key, counts);
    }
  }
  const labels = new Map(explicitLabels);
  for (const [key, counts] of variants) {
    if (labels.has(key)) continue;
    const [label] = [...counts].sort(([a, ac], [b, bc]) => bc - ac || (a < b ? -1 : a > b ? 1 : 0))[0]!;
    labels.set(key, label);
  }
  return new Map(records.map(record => {
    const value = effectiveCategory(record);
    return [record, explicitCategory(record) ?? (value === null ? null : labels.get(fallbackCategoryKey(value))!)];
  }));
}
