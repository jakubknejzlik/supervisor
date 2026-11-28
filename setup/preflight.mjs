const apiBase = 'https://api.cloudflare.com/client/v4';
export const validHostname = value => typeof value === 'string' && value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(value);
export const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export const validIdp = value => value === 'onetimepin' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

// Overrides are dependency injection for tests, never CLI flags or environment inputs.
export function cloudflareClient(token, { fetch: fetcher = globalThis.fetch, base = apiBase, onRequest = () => {} } = {}) {
  return async function get(path) {
    onRequest(['GET', path]);
    let status, codes = [];
    try {
      const response = await fetcher(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000), redirect: 'error' });
      status = response.status;
      const body = await response.json();
      codes = (body.errors ?? []).map(error => error.code);
      if (!response.ok || body.success !== true) throw new Error();
      return body;
    } catch {
      const error = new Error(path === '/user/tokens/verify' ? 'Cloudflare token verification failed; supply an active API token.' : 'Cloudflare prerequisite read failed; check token permissions and account scope.');
      Object.assign(error, { status, codes, command: ['GET', path] });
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
export async function preflight({ hostname, token, account, idp, ownRecords = [], chooseIdp, recover, ...dependencies }) {
  if (!validHostname(hostname)) throw new Error('Expected a lowercase DNS hostname.');
  if (account && !validId(account)) throw new Error('Invalid --account ID.');
  const get = cloudflareClient(token, dependencies);
  if ((await get('/user/tokens/verify')).result?.status !== 'active') throw new Error('Cloudflare token verification failed; token is not active.');
  const matches = [];
  const parts = hostname.split('.');
  for (let index = 0; index < parts.length - 1; index++) {
    const name = parts.slice(index).join('.');
    const zones = await listAll(get, `/zones?name=${encodeURIComponent(name)}&status=active`);
    matches.push(...zones.filter(zone => zone.name === name && zone.status === 'active'));
  }
  const accounts = new Set(matches.map(zone => zone.account?.id));
  if (!account && accounts.size > 1) throw new Error('Zones match more than one account; specify --account <id>.');
  const zone = matches.find(zone => (!account || zone.account?.id === account) && hostname !== zone.name);
  if (!zone || !validId(zone.id) || !validId(zone.account?.id)) throw new Error('No active parent DNS zone found in the selected account.');
  const workersPath = `/accounts/${zone.account.id}/workers/subdomain`;
  const registerWorkers = 'Workers subdomain is not registered. Open Workers & Pages in the Cloudflare dashboard and register a workers.dev subdomain: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/';
  let workers;
  try { workers = (await get(workersPath)).result; }
  catch (error) {
    // Cloudflare documents 10007 as Worker or workers.dev subdomain not found.
    if (error.status !== 401 && error.status !== 403 && (error.status === 404 || error.codes.includes(10007))) throw new Error(registerWorkers);
    if (error.status === 401 || error.status === 403) throw new Error('Cloudflare prerequisite read failed; check token permissions and account scope. Workers subdomain read requires Account: Workers Scripts Read or Workers Scripts Write (Edit), scoped to the selected account; the documented deployment token already includes Write.');
    throw error;
  }
  if (workers?.subdomain == null || workers.subdomain === '') throw new Error(registerWorkers);
  if (typeof workers.subdomain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(workers.subdomain)) throw new Error('Invalid Cloudflare Workers subdomain response.');
  const records = await listAll(get, `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`);
  if (records.some(record => !ownRecords.some(own => own.id === record.id && own.name === hostname && own.type === record.type && own.content === record.content))) {
    if (!recover || ownRecords.length) throw new Error('Hostname is already in use; only records recorded after this local project deployed can be reused.');
  }
  let organization;
  try { organization = (await get(`/accounts/${zone.account.id}/access/organizations`)).result; }
  catch { throw new Error('Zero Trust not enabled (prerequisite, setup does not create it), or organization read denied; check Access: Organizations Read.'); }
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(organization?.auth_domain)) throw new Error('Zero Trust not enabled (prerequisite, setup does not create it).');
  try {
    const buckets = (await get(`/accounts/${zone.account.id}/r2/buckets`)).result?.buckets;
    if (!Array.isArray(buckets)) throw new Error();
  } catch {
    throw new Error('R2 prerequisite check failed; check that R2 is activated in the selected account and that the token has Workers R2 Storage permission (Workers R2 Storage Write for deployment). Setup does not activate R2 or create buckets during preflight.');
  }
  const providers = (await listAll(get, `/accounts/${zone.account.id}/access/identity_providers`)).filter(provider => validIdp(provider.id));
  if (!providers.length) throw new Error('No identity provider configured; create and test an IdP in Zero Trust first.');
  let selected = idp;
  if (!selected && providers.length === 1) selected = providers[0].id;
  if (!selected && chooseIdp) selected = await chooseIdp(providers);
  if (!selected) throw new Error('Multiple identity providers; specify --idp <id>.');
  if (!providers.some(provider => provider.id === selected)) throw new Error('Selected IdP is not configured in this account.');
  // Recovery may call SST; all read-only prerequisite checks must pass first.
  if (records.length && recover) await recover({ records, accountId: zone.account.id, zoneId: zone.id, get });
  return { accountId: zone.account.id, zoneId: zone.id, zoneName: zone.name, accessTeamDomain: organization.auth_domain, idp: selected };
}
