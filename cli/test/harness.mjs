// Test harness only: local TLS CA and bearer -> synthetic Access assertion proxy.
import { createServer } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { fixture } from '../../apps/worker/test/fixture.mjs';
import { runtime } from '../../apps/worker/test/runtime.mjs';
export const canaries = { access: 'synthetic-access-CANARY-70219', refresh: 'synthetic-refresh-CANARY-73148', code: 'synthetic-code-CANARY-93462', bytes: Buffer.from('synthetic-file-content-CANARY-13921') };
export async function harness({ worker = false, enabled = true } = {}) {
  // A writable /tmp ancestor is intentionally untrusted; storage fixtures live below HOME.
  const dir = await mkdtemp(join(homedir(), '.supervisor-oauth-test-'));
  const ca = join(dir, 'ca.pem'), key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', ca, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const pem = await readFile(ca), privateKey = await readFile(key);
  let mf, mcpAssertion, dashboardAssertion, stub, db;
  if (worker) {
    const keys = await fixture();
    mcpAssertion = await keys.token({ aud: ['uploader-m'] }); dashboardAssertion = await keys.token({ aud: ['uploader-d'] });
    mf = await runtime(keys.jwks, { entry: './attachment-entry.ts', audiences: { '127.0.0.1': { dashboard: ['uploader-d'], mcp: ['uploader-m'] } }, extraBindings: { ATTACHMENTS_ENABLED: String(enabled) }, outboundService: () => { throw new Error('Unexpected outbound request'); } });
    await mf.ready;
    const ns = await mf.getDurableObjectNamespace('STORE'); stub = ns.get(ns.idFromName('supervisor-store-v1'));
    await stub.execute('upsert_record', { id: 'synthetic:upload', expectedRev: 0, patch: { name: 'Synthetic task' } }, { issuer: 'https://test-team.cloudflareaccess.com', sub: 'test-subject', email: 'owner@example.invalid', capabilities: ['supervisor:read', 'supervisor:write'] });
    db = await mf.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
  }
  const h = { dir, ca, calls: [], refreshes: 0, registrations: 0, revocations: 0, suffix: true, mode: '', tokens: new Set([canaries.access]), refresh: canaries.refresh, expires: 3600, mf, stub, db, uploadKeys: [], drop: false, pending: 0, disabled: false, rejectBearer: false, always401: false };
  let origin;
  const respond = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = createServer({ key: privateKey, cert: pem }, async (req, res) => {
    try {
      const url = new URL(req.url, origin); let raw = ''; for await (const chunk of req) raw += chunk;
      let body; try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
      h.calls.push({ path: url.pathname, method: req.method, body, authorization: req.headers.authorization });
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        respond(res, { resource: h.mode === 'resource' ? origin + '/different' : url.pathname.endsWith('/mcp') ? h.resource : origin, authorization_servers: [h.mode === 'http-issuer' ? origin.replace('https:', 'http:') : (h.mode === 'slash-issuer' ? origin + '/' : origin)] }); return;
      }
      if (['/.well-known/oauth-authorization-server/issuer', '/.well-known/oauth-authorization-server'].includes(url.pathname)) {
        const metadata = { issuer: h.mode === 'slash-issuer' || h.mode === 'issuer-spelling' ? origin + '/' : origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', registration_endpoint: origin + '/register', revocation_endpoint: origin + '/revoke', code_challenge_methods_supported: ['S256'] };
        if (h.mode === 'issuer') metadata.issuer += '-wrong';
        if (h.mode === 'cross-origin') metadata.token_endpoint = 'https://example.invalid/token';
        if (h.mode === 'http-endpoint') metadata.token_endpoint = origin.replace('https:', 'http:') + '/token';
        if (h.mode === 'no-s256') metadata.code_challenge_methods_supported = ['plain'];
        respond(res, metadata); return;
      }
      if (url.pathname === '/register') { h.registrations++; respond(res, { client_id: 'synthetic-public-uploader', token_endpoint_auth_method: 'none', redirect_uris: ['http://127.0.0.1:8791/callback'] }, h.mode === 'dcr-rejected' ? 403 : 201); return; }
      if (url.pathname === '/authorize') {
        h.authorize = Object.fromEntries(url.searchParams);
        res.writeHead(302, { location: `http://127.0.0.1:8791/callback?code=${canaries.code}&state=${url.searchParams.get('state')}` }); res.end(); return;
      }
      if (url.pathname === '/token') {
        if (body.grant_type === 'refresh_token') {
          h.refreshes++;
          if (h.mode === 'invalid-grant') { respond(res, { error: 'invalid_grant', error_description: canaries.refresh }, 400); return; }
          if (body.refresh_token !== h.refresh) { respond(res, { error: 'invalid_grant' }, 400); return; }
          await new Promise(resolve => setTimeout(resolve, 50));
          if (h.mode !== 'no-rotation') h.refresh = `synthetic-rotated-refresh-${h.refreshes}`;
          const token = `synthetic-rotated-access-${h.refreshes}`; h.tokens.add(token);
          respond(res, { access_token: token, ...(h.mode === 'no-rotation' ? {} : { refresh_token: h.refresh }), token_type: 'Bearer', expires_in: 3600 }); return;
        }
        respond(res, { access_token: canaries.access, refresh_token: canaries.refresh, token_type: 'Bearer', expires_in: h.expires }); return;
      }
      if (url.pathname === '/revoke') { h.revocations++; respond(res, {}); return; }
      if (url.pathname === '/mcp') {
        const bearer = req.headers.authorization?.replace(/^Bearer /, '');
        if (!bearer || h.always401 || !h.tokens.has(bearer) || (h.rejectBearer && bearer === canaries.access)) {
          const link = h.mode === 'http-prm' ? origin.replace('https:', 'http:') : origin;
          res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${link}/.well-known/oauth-protected-resource${h.suffix ? '/mcp' : ''}"` }); res.end(); return;
        }
        const upload = body.method === 'tools/call' && body.params.name === 'upload_file';
        if (upload) {
          h.uploadKeys.push(body.params.arguments.idempotencyKey);
          if (h.disabled) { respond(res, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: canaries.access } }); return; }
          if (h.pending-- > 0) { respond(res, { jsonrpc: '2.0', id: body.id, result: { isError: true, structuredContent: { error: 'upload_pending' } } }); return; }
        }
        if (mf) {
          const response = await mf.dispatchFetch(new URL(req.url, await mf.ready), { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'Cf-Access-Jwt-Assertion': h.mode === 'wrong-app' ? dashboardAssertion : mcpAssertion }, body: raw });
          const bytes = Buffer.from(await response.arrayBuffer());
          if (upload && h.drop) { h.drop = false; req.socket.destroy(); return; }
          res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(bytes); return;
        }
        if (body.method === 'initialize') { respond(res, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'synthetic', version: '1' } } }); return; }
        if (body.id === undefined) { res.writeHead(202).end(); return; }
        const args = body.params.arguments;
        respond(res, { jsonrpc: '2.0', id: body.id, result: { structuredContent: { file: { id: '00000000-0000-4000-8000-000000000001', name: args.name, contentType: args.contentType, size: args.size, sha256: args.sha256, classification: 'download', state: 'ready', unsafe: canaries.access }, taskIds: [args.taskId], version: 2 } } }); return;
      }
      res.writeHead(404).end();
    } catch { if (!res.destroyed) res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = `https://127.0.0.1:${server.address().port}`;
  h.resource = origin + '/mcp'; h.issuer = origin;
  h.env = { ...process.env, XDG_CONFIG_HOME: join(dir, 'config'), NODE_EXTRA_CA_CERTS: ca, SUPERVISOR_SERVER: h.resource };
  await mkdir(h.env.XDG_CONFIG_HOME);
  h.client = (args, env = {}) => child(['bin/supervisor.mjs', ...args], { ...h.env, ...env });
  h.script = (source, args = [], env = {}) => child(['--input-type=module', '-e', source, ...args], { ...h.env, ...env });
  h.opener = async url => {
    const location = await new Promise((resolve, reject) => {
      const req = httpsRequest(url, { ca: pem, agent: false }, response => { response.resume(); resolve(response.headers.location); }); req.on('error', reject); req.end();
    });
    await loopback(location);
  };
  h.close = async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await mf?.dispose(); await rm(dir, { recursive: true, force: true }); };
  return h;
}
export function child(args, env) {
  const secrets = [canaries.access, canaries.refresh, canaries.code, canaries.bytes.toString('base64')];
  if (args.some(arg => secrets.some(value => arg.includes(value)))) throw new Error('Child argv leaked a synthetic credential or content canary');
  return new Promise((resolve, reject) => {
    const process = spawn('node', args, { cwd: resolveRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    process.stdout.on('data', chunk => stdout += chunk); process.stderr.on('data', chunk => stderr += chunk);
    process.on('error', reject); process.on('close', code => resolve({ code, stdout, stderr }));
  });
}
const resolveRoot = resolve('.');
export const loginScript = `
import { Storage } from './cli/storage.mjs';
import { login } from './cli/oauth.mjs';
import { request } from 'node:https';
import { loopback, withOpenerCompletion } from './cli/test/harness.mjs';
import { diagnostic } from './cli/errors.mjs';
const storage = await new Storage().init();
try { await withOpenerCompletion(opener => login(storage, process.env.SUPERVISOR_SERVER, { opener }), url => new Promise((resolve, reject) => {
  const req = request(url, { agent: false }, res => { res.resume(); loopback(res.headers.location).then(resolve,reject); }); req.on('error', reject); req.end();
})); } catch(error) { console.error(diagnostic(error)); process.exitCode=1; }
`;

// Tests must finish browser-side work before restarting any callback listener.
export async function withOpenerCompletion(run, opener) {
  let opening;
  try { return await run((...args) => (opening = Promise.resolve().then(() => opener(...args)))); }
  finally { await opening; }
}
export function loopback(url) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
}
