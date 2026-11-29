import { cloudflareClient, listAll, validHostname, validId, validIdp, resolveZone } from './cloudflare.mjs';
export { cloudflareClient, listAll, validHostname, validId, validIdp } from './cloudflare.mjs';

export async function preflight({ hostname, token, account, idp, ownRecords = [], chooseIdp, recover, ...dependencies }) {
  if (!validHostname(hostname)) throw new Error('Expected a lowercase DNS hostname.');
  if (account && !validId(account)) throw new Error('Invalid --account ID.');
  const get = cloudflareClient(token, dependencies);
  if ((await get('/user/tokens/verify')).result?.status !== 'active') throw new Error('Cloudflare token verification failed; token is not active.');
  const zone = await resolveZone(get, hostname, { account });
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
