const apiBase = 'https://api.cloudflare.com/client/v4';
export const validHostname = value => typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(value);
export const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export const validIdp = value => value === 'onetimepin' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

// Overrides are dependency injection for tests, never CLI flags or environment inputs.
export function cloudflareClient(token, { fetch: fetcher = globalThis.fetch, base = apiBase, onRequest = () => {} } = {}) {
  return async function get(path) {
    onRequest(['GET', path]);
    let status, codes = [], errorShape = false;
    try {
      const response = await fetcher(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000), redirect: 'error' });
      status = response.status;
      const body = await response.json();
      errorShape = body.success === false && Array.isArray(body.errors) && body.errors.length > 0 && body.errors.every(error => error && Number.isInteger(error.code));
      codes = errorShape ? body.errors.map(error => error.code) : [];
      if (status !== 200 || body.success !== true) throw new Error();
      return body;
    } catch {
      const error = new Error(path === '/user/tokens/verify' ? 'Cloudflare token verification failed; supply an active API token.' : 'Cloudflare prerequisite read failed; check token permissions and account scope.');
      Object.assign(error, { status, codes, errorShape, command: ['GET', path] });
      throw error;
    }
  };
}
export async function listAll(get, path) {
  const values = [];
  for (let page = 1; ; page++) {
    const body = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=50&page=${page}`);
    if (!Array.isArray(body.result)) throw new Error('Invalid Cloudflare list response.');
    values.push(...body.result);
    if (page >= (body.result_info?.total_pages ?? 1)) return values;
    if (page >= 1000) throw new Error('Cloudflare pagination limit exceeded.');
  }
}
// Resolve token-visible zones before applying account selection. A foreign child
// must never fall back to an accessible parent in the configured account.
export async function resolveZone(get, hostname, { account, zoneId } = {}) {
  if (!validHostname(hostname)) throw new Error('Expected a lowercase DNS hostname.');
  const matches = [];
  const parts = hostname.split('.');
  for (let index = 0; index < parts.length - 1; index++) {
    const name = parts.slice(index).join('.');
    const zones = await listAll(get, `/zones?name=${encodeURIComponent(name)}&status=active`);
    matches.push(...zones.filter(zone => zone && zone.name === name && zone.status === 'active' && hostname !== name));
  }
  if (new Set(matches.map(zone => zone.account?.id)).size > 1 && !account) {
    throw new Error('Zones match more than one account; specify --account <id>.');
  }
  const zone = matches[0];
  if (!zone || !validId(zone.id) || !validId(zone.account?.id)) throw new Error('No active parent DNS zone found in the selected account.');
  if (matches.filter(match => match.name === zone.name).length !== 1) throw new Error('Ambiguous most-specific DNS zone.');
  if ((account && zone.account.id !== account) || (zoneId && zone.id !== zoneId)) {
    throw new Error('No active parent DNS zone in the selected account matches the most-specific zone identity.');
  }
  return zone;
}
