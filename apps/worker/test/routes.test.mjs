import { basePath, stripBasePath, dashboardHtml } from '../src/base-path.ts';
import assets from '../src/generated/assets.ts';
import relayFixture from './relay.mjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { fixture, issuer, actor } from './fixture.mjs';
import { runtime } from './runtime.mjs';
let keys, mf;
beforeAll(async () => {
  keys = await fixture();
  mf = await runtime(keys.jwks, { audiences: {
    'supervisor.example.com': { dashboard: ['dashboard-aud'], mcp: ['mcp-aud'] },
    'legacy.example.com': { mcp: ['legacy-aud'] },
    'dashboard.example.com': { dashboard: ['split-dashboard-aud'], mcp: ['split-dashboard-aud'] },
    'mcp.example.com': { dashboard: ['split-mcp-aud'], mcp: ['split-mcp-aud'] },
  } });
});
afterAll(async () => { await mf?.dispose(); });
async function request(path, aud, host = 'supervisor.example.com', overrides = {}, raw) {
  const token = raw ?? (aud ? await keys.token({ aud, ...overrides }) : undefined);
  return mf.dispatchFetch(`https://${host}${path}`, {
    method: path === '/mcp' ? 'POST' : 'GET',
    headers: { ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}),
      ...(path === '/api/ws' ? { Upgrade: 'websocket' } : {}),
      'X-Forwarded-Host': 'supervisor.example.com',
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    ...(path === '/mcp' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'route-test', version: '1' } } }) } : {}),
  });
}
it('rejects a dashboard assertion on MCP', async () => {
  expect((await request('/mcp', 'dashboard-aud')).status).toBe(403);
});
for (const path of ['/', '/api/data.json', '/api/ws', '/app.js', '/style.css', '/mcp/', '/mcp/other']) {
  it(`rejects an MCP assertion on dashboard route ${path}`, async () => {
    const response = await request(path, 'mcp-aud');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
  });
}
for (const [path, aud, expected] of [['/mcp', 'mcp-aud', 200], ['/', 'dashboard-aud', 200], ['/api/data.json', 'dashboard-aud', 200], ['/api/ws', 'dashboard-aud', 101], ['/app.js', 'dashboard-aud', 200]]) {
  it(`accepts the correct route AUD on ${path}`, async () => {
    const response = await request(path, aud);
    expect(response.status).toBe(expected);
    if (response.webSocket) { response.webSocket.accept(); response.webSocket.close(); }
  });
}
it('accepts legacy MCP only at the exact MCP path', async () => {
  expect((await request('/mcp', 'legacy-aud', 'legacy.example.com')).status).toBe(200);
  for (const path of ['/', '/api/data.json', '/api/ws', '/app.js', '/mcp/', '/.well-known/oauth-authorization-server']) {
    expect((await request(path, 'legacy-aud', 'legacy.example.com')).status).toBe(403);
  }
  expect((await request('/mcp', 'mcp-aud', 'legacy.example.com')).status).toBe(403);
  expect((await request('/mcp', 'legacy-aud')).status).toBe(403);
});
for (const path of ['/', '/mcp', '/api/data.json', '/api/ws']) {
  it(`preserves split host-wide audience behavior on ${path}`, async () => {
    for (const [host, aud] of [['dashboard.example.com', 'split-dashboard-aud'], ['mcp.example.com', 'split-mcp-aud']]) {
      const response = await request(path, aud, host);
      expect(response.status).toBe(path === '/api/ws' ? 101 : 200);
      if (response.webSocket) { response.webSocket.accept(); response.webSocket.close(); }
      expect((await request(path, aud === 'split-dashboard-aud' ? 'split-mcp-aud' : 'split-dashboard-aud', host)).status).toBe(403);
    }
  });
}
for (const [path, aud] of [['/mcp', 'mcp-aud'], ['/', 'dashboard-aud'], ['/api/data.json', 'dashboard-aud'], ['/api/ws', 'dashboard-aud']]) {
  it(`fails closed for missing/foreign/invalid assertions on ${path}`, async () => {
    expect((await request(path)).status).toBe(401);
    expect((await request(path, aud, 'unknown.example.com')).status).toBe(403);
    for (const overrides of [{ aud: 'foreign-aud' }, { iss: 'https://other.cloudflareaccess.com' }, { exp: 1 }, { exp: undefined }, { iat: undefined }, { email: 'stranger@example.invalid' }]) {
      expect((await request(path, aud, undefined, overrides)).status).toBe(403);
    }
    const wrongAlgorithm = await new SignJWT({ aud, iss: issuer, sub: 'test-subject', email: actor, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 }).setProtectedHeader({ alg: 'HS256' }).sign(new Uint8Array(32));
    expect((await request(path, aud, undefined, {}, wrongAlgorithm)).status).toBe(403);
  });
}
for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/cloudflare-access-protected-resource', '/.well-known/cloudflare-access-protected-resource/mcp', '/.well-known/other']) {
  it(`never emits OAuth metadata at ${path}`, async () => {
    for (const [aud, status] of [['dashboard-aud', 404], ['mcp-aud', 403]]) {
      const response = await request(path, aud);
      expect(response.status).toBe(status);
      expect(response.headers.has('WWW-Authenticate')).toBe(false);
      const body = await response.text();
      for (const key of ['issuer', 'resource', 'authorization_endpoint', 'token_endpoint', 'registration_endpoint']) expect(body).not.toContain(`"${key}"`);
    }
  });
}

it('selects a prefix only by exact configured hostname and strips it once', () => {
  const config = JSON.stringify({ 'relay.example.com': '/supervisor/' });
  expect(basePath('relay.example.com', config)).toBe('/supervisor');
  expect(basePath('supervisor.example.com', config)).toBe('');
  expect(basePath('relay.example.com')).toBe('');
  expect(basePath('relay.example.com', '{"relay.example.com":""}')).toBe('');
  for (const [path, expected] of [
    ['/supervisor/', '/'], ['/supervisor/api/ws', '/api/ws'],
    ['/supervisor', null], ['/supervisorX/api/ws', null], ['/api/ws', null],
    ['/supervisor/supervisor/api/ws', null], ['/supervisor/supervisor/', null],
  ]) {
    expect(stripBasePath(path, '/supervisor')).toBe(expected);
    expect(stripBasePath(path, '')).toBe(path);
  }
  expect(dashboardHtml(assets['/index.html'].body, '')).toBe(assets['/index.html'].body);
  for (const invalid of ['supervisor', '/', '//relay.invalid', '/a/../b', '/a?b', '/a"b', 42, null]) {
    expect(() => basePath('relay.example.com', JSON.stringify({ 'relay.example.com': invalid }))).toThrow('Invalid BASE_PATHS');
  }
  for (const invalid of ['not-json', '[]', 'null', '42']) expect(() => basePath('relay.example.com', invalid)).toThrow();
});
it('models WR forwarding the unchanged request to its binding, including path, query, body and all headers', async () => {
  const request = new Request('https://relay.example.com/supervisor/api/tasks/a/files?cursor=synthetic', {
    method: 'POST', body: 'synthetic body', headers: { 'Cf-Access-Jwt-Assertion': 'synthetic-assertion', 'X-Custom': 'kept', 'Content-Type': 'text/plain' },
  });
  let received;
  const response = await relayFixture.fetch(request, { SUPERVISOR: { fetch(value) { received = value; return new Response('bound'); } } });
  expect(await response.text()).toBe('bound');
  expect(received).toBe(request);
  expect(new URL(received.url).pathname).toBe('/supervisor/api/tasks/a/files');
  expect(new URL(received.url).search).toBe('?cursor=synthetic');
  expect(received.method).toBe('POST');
  expect([...received.headers]).toEqual([...request.headers]);
  expect(await received.text()).toBe('synthetic body');
  const redirect = relayFixture.fetch(new Request('https://relay.example.com/supervisor?record=a'), { SUPERVISOR: { fetch() { throw new Error('bare mount must redirect'); } } });
  expect(redirect.status).toBe(308);
  expect(redirect.headers.get('location')).toBe('https://relay.example.com/supervisor/?record=a');
});
describe('BASE_PATHS relay routing', () => {
  let relay;
  beforeAll(async () => {
    relay = await runtime(keys.jwks, { audiences: {
      'relay.example.com': { dashboard: ['relay-dashboard'] },
      'supervisor.example.com': { dashboard: ['dashboard-aud'], mcp: ['mcp-aud'] },
      'dashboard-only.example.com': { dashboard: ['dashboard-aud'] },
      'prefixed-mcp.example.com': { dashboard: ['dashboard-aud'], mcp: ['mcp-aud'] },
    }, extraBindings: { BASE_PATHS: JSON.stringify({ 'relay.example.com': '/supervisor', 'prefixed-mcp.example.com': '/supervisor' }), ATTACHMENTS_ENABLED: 'true' } });
  });
  afterAll(async () => { await relay?.dispose(); });
  async function get(path, aud = 'relay-dashboard', host = 'relay.example.com', claims = {}, headers = {}) {
    return relay.dispatchFetch(`https://${host}${path}`, { headers: {
      'Cf-Access-Jwt-Assertion': await keys.token({ aud, ...claims }),
      ...(path.endsWith('/api/ws') ? { Upgrade: 'websocket' } : {}), Accept: 'application/json, text/event-stream', ...headers,
    } });
  }
  it('routes prefixed dashboard/API/assets and same-origin WS after one strip', async () => {
    for (const path of ['/', '/index.html', '/app.js', '/style.css', '/favicon.svg', '/api/data.json', '/api/release.json', '/api/ws']) {
      const response = await get('/supervisor' + path);
      expect(response.status).toBe(path === '/api/ws' ? 101 : 200);
      if (response.webSocket) { response.webSocket.accept(); response.webSocket.close(); }
      else if (path === '/') {
        const html = await response.text();
        expect(html.match(/name="supervisor-base"/g)).toHaveLength(1);
        expect(html).toContain('name="supervisor-base" content="/supervisor/"');
        for (const url of ['api/data.json', 'api/ws', './app.js', './style.css', './favicon.svg']) expect(html).toContain(`"${url}"`);
      }
    }
  });
  it('keeps the own hostname root HTML byte-identical and its MCP audience separate', async () => {
    const root = await get('/', 'dashboard-aud', 'supervisor.example.com');
    expect(await root.text()).toBe(assets['/index.html'].body.replace('<head>', '<head><meta name="supervisor-locale" content="en">'));
    expect((await get('/mcp', 'dashboard-aud', 'supervisor.example.com')).status).toBe(403);
    const mcp = await get('/mcp', 'mcp-aud', 'supervisor.example.com');
    expect(mcp.status).toBe(200);
    await mcp.body?.cancel();
  });
  it('hides MCP on dashboard-only hosts and every mcp* path under a prefix', async () => {
    for (const aud of ['relay-dashboard', 'mcp-aud']) {
      for (const path of ['/supervisor/mcp', '/supervisor/mcp/', '/supervisor/mcpX']) expect((await get(path, aud)).status).toBe(404);
    }
    expect((await get('/mcp', 'dashboard-aud', 'dashboard-only.example.com')).status).toBe(404);
    expect((await get('/supervisor/mcp', 'mcp-aud', 'prefixed-mcp.example.com')).status).toBe(404);
  });
  it('rejects service tokens on prefixed and root authenticated routes', async () => {
    expect((await get('/supervisor/api/data.json', undefined, undefined, { common_name: 'synthetic-service' })).status).toBe(403);
    expect((await get('/mcp', 'mcp-aud', 'supervisor.example.com', { common_name: 'synthetic-service' })).status).toBe(403);
  });
  it('routes attachment APIs after normalization, preserving query parameters', async () => {
    for (const suffix of ['', '/file/preview', '/file/download']) {
      const response = await get('/supervisor/api/tasks/missing/files' + suffix);
      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toContain('application/json');
    }
    const invalidCursor = await get('/supervisor/api/tasks/missing/files?cursor=invalid');
    expect(invalidCursor.status).toBe(400);
    expect(await invalidCursor.json()).toEqual({ error: 'invalid_arguments' });
  });
  it('rejects bare, stripped, lookalike, repeated and non-exact paths regardless of forwarding headers', async () => {
    const headers = { 'X-Forwarded-Prefix': '/supervisor', 'X-Forwarded-Host': 'supervisor.example.com', 'X-Original-URL': '/supervisor/api/data.json', 'X-Supervisor-Base': '' };
    for (const path of ['/supervisor', '/', '/api/data.json', '/api/ws', '/mcp', '/supervisorX', '/supervisorX/api/data.json', '/supervisorX/api/ws', '/supervisor/supervisor/', '/supervisor/supervisor/api/data.json', '/supervisor/supervisor/api/ws', '/supervisor/api/data.json/extra', '/supervisor/api/ws/extra']) expect((await get(path, undefined, undefined, {}, headers)).status).toBe(404);
    expect((await get('/supervisor/api/data.json', undefined, undefined, {}, headers)).status).toBe(200);
    expect((await get('/api/data.json', 'dashboard-aud', 'supervisor.example.com', {}, headers)).status).toBe(200);
  });
});
