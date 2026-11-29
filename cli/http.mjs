import { fail } from './errors.mjs';
export function httpsUrl(value, code = 'invalid_endpoint') {
  try {
    const url = new URL(value);
    // Root issuers may omit '/'; preserve the input string for issuer equality below.
    if (typeof value !== 'string' || url.protocol !== 'https:' || url.username || url.password || url.hash || url.search || (url.href !== value && !(url.pathname === '/' && url.origin === value))) fail(code);
    return url;
  } catch { fail(code); }
}
export function serverUrl(value) {
  const url = httpsUrl(value, 'invalid_server');
  if (url.pathname !== '/mcp') fail('invalid_server');
  return url.href;
}
export async function request(url, options = {}) {
  try { return await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) }); }
  catch { fail('network_error'); }
}
export async function json(response, max = 1_048_576) {
  // Bound untrusted metadata/error responses, including chunked bodies.
  if (!response.body) fail('invalid_response');
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > max) { await reader.cancel(); fail('invalid_response'); }
      chunks.push(value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) fail('invalid_response');
    return result;
  } catch { fail('invalid_response'); }
}
export async function discover(resource) {
  const server = httpsUrl(resource, 'invalid_server');
  const challenge = await request(resource, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'supervisor', version: '0.1.0' } } }) });
  if (challenge.status !== 401) { await challenge.body?.cancel(); fail('discovery_failed'); }
  const header = challenge.headers.get('www-authenticate') ?? '';
  await challenge.body?.cancel();
  const links = [...header.matchAll(/\bresource_metadata\s*=\s*"([^"\r\n]+)"/gi)];
  if (!/^Bearer\s/i.test(header) || links.length !== 1) fail('discovery_failed');
  const prmUrl = httpsUrl(links[0][1]);
  if (prmUrl.origin !== server.origin) fail('invalid_endpoint');
  const prmResponse = await request(prmUrl);
  if (!prmResponse.ok) { await prmResponse.body?.cancel(); fail('discovery_failed'); }
  const prm = await json(prmResponse);
  if (prm.resource !== resource) fail('resource_mismatch');
  if (!Array.isArray(prm.authorization_servers) || !prm.authorization_servers.length) fail('invalid_metadata');
  // Deterministic issuer selection; never try arbitrary fallback issuers.
  const issuer = prm.authorization_servers[0];
  const base = httpsUrl(issuer);
  const metadataUrl = new URL(`/.well-known/oauth-authorization-server${base.pathname.replace(/\/$/, '')}`, base);
  const response = await request(metadataUrl);
  if (!response.ok) { await response.body?.cancel(); fail('discovery_failed'); }
  const metadata = await json(response);
  if (metadata.issuer !== issuer) fail('issuer_mismatch');
  for (const field of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
    if (httpsUrl(metadata[field]).origin !== base.origin) fail('invalid_endpoint');
  }
  if (!Array.isArray(metadata.code_challenge_methods_supported) || !metadata.code_challenge_methods_supported.includes('S256')) fail('pkce_required');
  return { issuer, resource, authorization_endpoint: metadata.authorization_endpoint, token_endpoint: metadata.token_endpoint, registration_endpoint: metadata.registration_endpoint };
}
