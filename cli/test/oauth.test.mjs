import { afterEach, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { httpsUrl } from '../http.mjs';
import { authorization as productionAuthorization, CALLBACK } from '../oauth.mjs';
import { harness, loginScript, canaries, loopback, withOpenerCompletion } from './harness.mjs';
let h;
const authorization = (metadata, registration, { opener, ...options }) => withOpenerCompletion(tracked => productionAuthorization(metadata, registration, { ...options, opener: tracked }), opener);
afterEach(async () => { await h?.close(); h = undefined; });
it('uses only challenge-linked suffixed PRM, RFC8414 issuer and public DCR; tokens bind the exact resource', async () => {
  h = await harness(); const result = await h.script(loginScript);
  expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(h.calls.map(c => c.path)).toEqual(['/mcp', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/register', '/authorize', '/token']);
  expect(h.calls.find(c => c.path === '/register').body).toEqual({ client_name: 'Supervisor uploader', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], redirect_uris: [CALLBACK] });
  expect(h.authorize).toMatchObject({ resource: h.resource, code_challenge_method: 'S256', redirect_uri: CALLBACK });
  expect(Buffer.from(h.authorize.state, 'base64url')).toHaveLength(32);
  const token = h.calls.find(c => c.path === '/token').body;
  expect(token).toMatchObject({ code: canaries.code, resource: h.resource, redirect_uri: CALLBACK, grant_type: 'authorization_code' });
  expect(Buffer.from(token.code_verifier, 'base64url')).toHaveLength(32);
  const { createHash } = await import('node:crypto');
  expect(createHash('sha256').update(token.code_verifier).digest('base64url')).toBe(h.authorize.code_challenge);
});
it.each([
  ['root', 'resource_mismatch'], ['resource', 'resource_mismatch'], ['issuer', 'issuer_mismatch'],
  ['issuer-spelling', 'issuer_mismatch'], ['cross-origin', 'invalid_endpoint'], ['no-s256', 'pkce_required'], ['http-prm', 'invalid_endpoint'],
  ['http-issuer', 'invalid_endpoint'], ['http-endpoint', 'invalid_endpoint'], ['dcr-rejected', 'registration_rejected: server config lacks supervisor-uploader client'],
])('rejects %s before authorize/token or credential transmission', async (mode, error) => {
  h = await harness(); h.mode = mode; if (mode === 'root') h.suffix = false;
  const result = await h.script(loginScript);
  expect(result.code).toBe(1); expect(result.stdout).toBe(''); expect(result.stderr.trim()).toBe(error);
  expect(h.calls.some(c => ['/token', '/authorize'].includes(c.path))).toBe(false);
  expect(h.registrations).toBe(mode === 'dcr-rejected' ? 1 : 0);
});
it('rejects HTTP server input with no network request and exposes no insecure switch', async () => {
  h = await harness(); const result = await h.client(['login', '--server', h.resource.replace('https:', 'http:')]);
  expect(result.stderr.trim()).toBe('invalid_server'); expect(h.calls).toEqual([]);
  for (const path of ['http', 'oauth', 'index', 'upload', 'storage']) {
    const source = await readFile(`cli/${path}.mjs`, 'utf8');
    expect(source).not.toMatch(/allowHttp|insecure\s*[:=]|NODE_TLS_REJECT_UNAUTHORIZED/);
  }
});
const metadata = { authorization_endpoint: 'https://example.invalid/authorize', resource: 'https://example.invalid/mcp' };
const registration = { client_id: 'synthetic-client' };
function callback(url, { host = '127.0.0.1:8791', path = '/callback', state = url.searchParams.get('state'), code = canaries.code, error, method = 'GET' } = {}) {
  const query = new URLSearchParams({ ...(state === null ? {} : { state }), ...(code === null ? {} : { code }), ...(error ? { error } : {}) });
  return new Promise((resolve, reject) => {
    const req = request(`http://127.0.0.1:8791${path}?${query}`, { method, headers: { host }, agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); req.on('error', reject); req.end();
  });
}
it.each([{ host: 'localhost:8791' }, { host: '127.0.0.1:8792' }, { path: '/callback/' }, { path: '/wrong' }, { method: 'POST' }])('rejects callback target %j and then accepts one exact callback', async options => {
  let opened = false;
  const result = await authorization(metadata, registration, { opener: async value => {
    opened = true; const url = new URL(value);
    expect(await callback(url, options)).toBe(400);
    expect(await callback(url)).toBe(200);
    // Listener remains bound but a second callback is refused.
    // Depending on close timing the second request is refused or the port is closed.
    await callback(url).then(status => expect(status).toBe(400), error => expect(['ECONNREFUSED', 'ECONNRESET']).toContain(error.code));
  }, deadline: 500 });
  expect(opened).toBe(true); expect(result.code).toBe(canaries.code);
});
it.each([[null, 'state_mismatch'], ['wrong', 'state_mismatch']])('handles missing/wrong state without reflecting it', async (state, code) => {
  await expect(authorization(metadata, registration, { opener: value => callback(new URL(value), { state }), deadline: 500 })).rejects.toThrow(code);
});
it('handles OAuth error, deadline and occupied port with fixed diagnostics', async () => {
  await expect(authorization(metadata, registration, { opener: value => callback(new URL(value), { error: canaries.access }), deadline: 500 })).rejects.toThrow('authorization_failed');
  await expect(authorization(metadata, registration, { opener: async () => {}, deadline: 10 })).rejects.toThrow('login_timeout');
  const occupied = createServer(); await new Promise(resolve => occupied.listen(8791, '127.0.0.1', resolve));
  try { await expect(authorization(metadata, registration, { opener: () => { throw new Error('Must not open'); } })).rejects.toThrow('callback_port_in_use'); }
  finally { await new Promise(resolve => occupied.close(resolve)); }
});

it('deadline also bounds a browser opener that never resolves', async () => {
  await expect(productionAuthorization(metadata, registration, { opener: () => new Promise(() => {}), deadline: 10 })).rejects.toThrow('login_timeout');
});
it('accepts an RFC8414 issuer without a path or trailing slash, preserving exact issuer equality', async () => {
  h = await harness(); h.mode = '';
  expect(await h.script(loginScript)).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(h.calls.some(c => c.path === '/.well-known/oauth-authorization-server')).toBe(true);
});

it.each(['https://example.invalid', 'https://example.invalid/'])('accepts root issuer spelling %s', issuer => {
  expect(httpsUrl(issuer).origin).toBe('https://example.invalid');
});
it('accepts a slashed root issuer when both original metadata strings match', async () => {
  h = await harness(); h.mode = 'slash-issuer';
  expect(await h.script(loginScript)).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(h.registrations).toBe(1);
});
it('reaches DCR through the public PRM and slashless AS metadata with the real Worker proxy', async () => {
  h = await harness({ worker: true });
  expect(await h.script(loginScript)).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(h.calls.slice(0, 4).map(c => c.path)).toEqual(['/mcp', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/register']);
  expect(h.registrations).toBe(1);
});
it('drains A opener duplicate callbacks before B reuses a separate port', async () => {
  const events = []; let port;
  const listen = async state => {
    const server = createServer((req, res) => {
      const received = new URL(req.url, 'http://127.0.0.1').searchParams.get('state');
      events.push(`${state}:${received}`); res.end(received === state ? 'ok' : 'state_mismatch');
    });
    await new Promise(resolve => server.listen(port ?? 0, '127.0.0.1', resolve));
    port = server.address().port; return server;
  };
  let a = await listen('A'), releaseDuplicate;
  const duplicateGate = new Promise(resolve => { releaseDuplicate = resolve; });
  let releaseResult;
  const result = new Promise(resolve => { releaseResult = resolve; });
  let completed = false;
  const run = withOpenerCompletion(async opener => {
    const opening = opener();
    return Promise.race([opening, result]);
  }, async () => {
    const url = `http://127.0.0.1:${port}/callback?state=A`;
    await loopback(url); await loopback(url); releaseResult('A');
    await duplicateGate; await loopback(url);
  }).then(() => { completed = true; });
  try {
    await result; await new Promise(resolve => setImmediate(resolve));
    expect(completed).toBe(false); // A result alone cannot release the test fixture.
    releaseDuplicate(); await run;
    await new Promise(resolve => a.close(resolve)); a = undefined;
    const b = await listen('B');
    try { await loopback(`http://127.0.0.1:${port}/callback?state=B`); }
    finally { await new Promise(resolve => b.close(resolve)); }
    expect(events).toEqual(['A:A', 'A:A', 'A:A', 'B:B']);
  } finally { releaseDuplicate(); await run; if (a) await new Promise(resolve => a.close(resolve)); }
});
