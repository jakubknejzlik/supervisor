// Only Worker configuration selects a mount; request/forwarding headers never do.
export function basePath(hostname: string, config?: string): string {
  if (!config) return '';
  const paths = JSON.parse(config);
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) throw new Error('Invalid BASE_PATHS');
  if (!Object.hasOwn(paths, hostname)) return '';
  const value = paths[hostname];
  if (value === '') return '';
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(value)) throw new Error('Invalid BASE_PATHS');
  return value.replace(/\/$/, '');
}
export function stripBasePath(path: string, base: string): string | null {
  if (!base) return path;
  if (!path.startsWith(base + '/')) return null;
  const stripped = path.slice(base.length);
  // Strip once, and reject a repeated mount instead of interpreting it as a route.
  if (stripped === base || stripped.startsWith(base + '/')) return null;
  return stripped;
}
export function dashboardHtml(html: string, base: string): string {
  if (!base) return html;
  return html.replace('<head>', `<head><meta name="supervisor-base" content="${base}/">`)
    .replace(/(content=")\/(api\/(?:data\.json|ws))"/g, '$1$2"');
}
