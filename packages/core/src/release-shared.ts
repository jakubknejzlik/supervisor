// Browser-safe release helpers: no runtime dependencies (keep zod out of the dashboard bundle).
// Decimal strings preserve ordering even above JavaScript's safe integer range.
export function parseStable(value: unknown): string[] | null {
  return typeof value === 'string' && value === value.trim() && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) ? value.split('.') : null;
}
export function compareStable(left: string, right: string): number | null {
  const a = parseStable(left), b = parseStable(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i].length !== b[i].length) return Math.sign(a[i].length - b[i].length);
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}
export function githubNotesUrl(value: unknown): string | null {
  try {
    if (typeof value !== 'string') return null;
    const url = new URL(value);
    return url.origin === 'https://github.com' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
export function validReleaseRepository(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value) && !['.', '..'].includes(value.split('/')[1]);
}
export function validUpdateUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && !/[?#]/.test(value);
  } catch { return false; }
}
