import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { CliError, fail } from './errors.mjs';
import { discover, httpsUrl, json, request } from './http.mjs';
import { entryId } from './storage.mjs';
export const CALLBACK = 'http://127.0.0.1:8791/callback';
const present = value => typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/[\x00-\x20\x7f]/.test(value);
export async function openBrowser(url, print = value => process.stderr.write(value + '\n')) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const opened = await new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 5000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', code => { clearTimeout(timer); resolve(code === 0); });
  });
  if (!opened) print(url);
}
export async function authorization(metadata, registration, { opener = openBrowser, deadline = 300_000 } = {}) {
  const verifier = randomBytes(32).toString('base64url'), state = randomBytes(32).toString('base64url');
  const url = new URL(metadata.authorization_endpoint);
  for (const [key, value] of Object.entries({ response_type: 'code', client_id: registration.client_id, redirect_uri: CALLBACK, resource: metadata.resource, state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') })) url.searchParams.set(key, value);
  let settle, timer, used = false;
  const result = new Promise(resolve => { settle = resolve; });
  const finish = value => { if (used) return; used = true; settle(value); };
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'text/plain');
    // Raw target check prevents URL normalization from accepting a different path.
    if (used || req.method !== 'GET' || req.headers.host !== '127.0.0.1:8791' || req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host').length !== 1 || !/^\/callback(?:\?|$)/.test(req.url ?? '')) { res.writeHead(400).end('Invalid callback.'); return; }
    let callback;
    try { callback = new URL(req.url, CALLBACK); } catch { res.writeHead(400).end('Invalid callback.'); return; }
    const received = callback.searchParams.getAll('state');
    const match = received.length === 1 && Buffer.byteLength(received[0]) === Buffer.byteLength(state) && timingSafeEqual(Buffer.from(received[0]), Buffer.from(state));
    if (!match) { res.writeHead(400).end('Invalid state.'); finish({ error: 'state_mismatch' }); return; }
    if (callback.searchParams.has('error')) { res.writeHead(400).end('Authorization failed.'); finish({ error: 'authorization_failed' }); return; }
    const codes = callback.searchParams.getAll('code');
    if (codes.length !== 1 || !present(codes[0])) { res.writeHead(400).end('Invalid callback.'); finish({ error: 'invalid_callback' }); return; }
    res.end('Login completed. You may close this window.'); finish({ code: codes[0] });
  });
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', error => reject(new CliError(error.code === 'EADDRINUSE' ? 'callback_port_in_use' : 'invalid_callback')));
      server.listen(8791, '127.0.0.1', resolve);
    });
    let expire; const expired = new Promise(resolve => { expire = resolve; });
    timer = setTimeout(() => { finish({ error: 'login_timeout' }); expire(); }, deadline);
    // Listening is established before any browser process is created.
    const opening = Promise.resolve().then(() => opener(url.href)).catch(() => finish({ error: 'authorization_failed' }));
    await Promise.race([opening, expired]);
    const outcome = await result;
    if (outcome.error) fail(outcome.error);
    return { code: outcome.code, verifier };
  } finally {
    clearTimeout(timer);
    if (server.listening) await new Promise(resolve => {
      const closing = setTimeout(() => server.closeAllConnections(), 1000);
      server.close(() => { clearTimeout(closing); resolve(); });
      server.closeIdleConnections();
    });
  }
}
export async function register(metadata) {
  const response = await request(metadata.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Supervisor uploader', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], redirect_uris: [CALLBACK] }),
  });
  if (!response.ok) { await response.body?.cancel(); fail('registration_rejected'); }
  const value = await json(response);
  if (!present(value.client_id) || value.client_secret || (value.token_endpoint_auth_method !== undefined && value.token_endpoint_auth_method !== 'none') || (value.redirect_uris !== undefined && JSON.stringify(value.redirect_uris) !== JSON.stringify([CALLBACK]))) fail('invalid_response');
  // Never retain arbitrary registration responses (e.g. management credentials).
  return { client_id: value.client_id, token_endpoint_auth_method: 'none', redirect_uris: [CALLBACK] };
}
function validateEntry(entry, resource) {
  if (!entry || entry.resource !== resource || !Number.isSafeInteger(entry.generation) || entry.generation < 1 || !present(entry.registration?.client_id)) fail('login_required');
  const issuer = httpsUrl(entry.issuer);
  if (httpsUrl(entry.token_endpoint).origin !== issuer.origin) fail('invalid_endpoint');
}
export async function tokens(metadata, registration, fields, previous) {
  const response = await request(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...fields, client_id: registration.client_id, resource: metadata.resource }) });
  const value = await json(response);
  if (!response.ok) {
    if (value.error === 'invalid_grant' || value.error === 'revoked') fail('login_required');
    fail('authorization_failed');
  }
  if (!present(value.access_token) || String(value.token_type).toLowerCase() !== 'bearer' || !Number.isFinite(value.expires_in) || value.expires_in <= 0 || value.expires_in > 31 * 86400 || (value.refresh_token !== undefined && !present(value.refresh_token))) fail('invalid_response');
  return { access_token: value.access_token, refresh_token: value.refresh_token ?? previous?.refresh_token, expires_at: Date.now() + value.expires_in * 1000 };
}
export async function login(storage, resource, options) {
  const metadata = await discover(resource), id = entryId(metadata.issuer, resource);
  let registration = await storage.locked(id, async () => (await storage.read('oauth', id))?.registration);
  if (!registration) registration = await register(metadata);
  const { code, verifier } = await authorization(metadata, registration, options);
  const grant = await tokens(metadata, registration, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK });
  await storage.locked(id, () => storage.writeEntry(id, { ...metadata, registration, tokens: grant }));
}
export async function findEntry(storage, resource) {
  for (const id of await storage.ids()) {
    const matches = await storage.locked(id, async () => {
      const entry = await storage.read('oauth', id);
      if (entry && entryId(entry.issuer, entry.resource) !== id) fail('insecure_storage');
      return entry?.resource === resource;
    });
    if (matches) return id;
  }
  fail('login_required');
}
export async function credential(storage, id, resource, failedGeneration) {
  return storage.locked(id, async () => {
    let entry = await storage.read('oauth', id); validateEntry(entry, resource);
    if (!entry.tokens || !Number.isFinite(entry.tokens.expires_at)) fail('login_required');
    // A newer generation may already have resolved a concurrent 401.
    if ((failedGeneration !== undefined && entry.generation <= failedGeneration) || (failedGeneration === undefined && entry.tokens.expires_at <= Date.now() + 60_000)) {
      if (!present(entry.tokens.refresh_token)) fail('login_required');
      try {
        const grant = await tokens(entry, entry.registration, { grant_type: 'refresh_token', refresh_token: entry.tokens.refresh_token }, entry.tokens);
        entry = await storage.writeEntry(id, { ...entry, tokens: grant });
      } catch (error) {
        if (error instanceof CliError && error.code === 'login_required') {
          const { tokens: discarded, ...rest } = entry; await storage.writeEntry(id, rest);
        }
        throw error;
      }
    }
    if (!present(entry.tokens.access_token)) fail('login_required');
    return { token: entry.tokens.access_token, generation: entry.generation };
  });
}
export async function logout(storage, resource) {
  // Local only: even discovery is unnecessary. Remove every matching issuer grant.
  for (const id of await storage.ids()) await storage.locked(id, async () => {
    const entry = await storage.read('oauth', id);
    if (entry && entryId(entry.issuer, entry.resource) !== id) fail('insecure_storage');
    if (entry?.resource === resource) await storage.remove('oauth', id);
  });
}
