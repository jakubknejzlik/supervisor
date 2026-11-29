import { buildDefines } from '../../../scripts/build-info.mjs';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { issuer, audience, actor } from './fixture.mjs';
/** @param {object} jwks
 * @param {{ port?: number, permissions?: string[], persist?: string, audiences?: Record<string, { dashboard?: string[], mcp?: string[] }>, extraBindings?: Record<string, string>, entry?: string, outboundService?: (request: Request) => Response | Promise<Response> }} options
 */
export async function runtime(jwks, { port = 0, permissions = ['supervisor:read', 'supervisor:write'], persist, audiences, extraBindings = {}, outboundService, entry = './entry.ts' } = {}) {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], bundle: true, define: buildDefines(), write: false, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], conditions: ['workerd', 'worker', 'browser'], external: ['cloudflare:workers', 'node:*'], target: 'es2022' });
  const defaults = process.env.SUPERVISOR_TEST_ATTACHMENTS === 'true' ? { dashboard: [audience + '-d'], mcp: [audience + '-m'] } : { dashboard: [audience], mcp: [audience] };
  return new Miniflare(convertV4MiniflareOptions({
    ...(outboundService ? { outboundService } : {}), modules: true, script: outputFiles[0].text, compatibilityDate: '2026-11-23', compatibilityFlags: ['nodejs_compat'], port,
    r2Buckets: ['ATTACHMENTS'],
    durableObjects: { STORE: { className: 'SupervisorStore', useSQLite: true } }, unsafeInspectDurableObjects: true,
    ...(persist ? { resourcePersistencePath: persist, isolatedResourcePersistencePath: persist } : {}),
    bindings: { ...(process.env.SUPERVISOR_TEST_ATTACHMENTS === 'true' ? { ATTACHMENTS_ENABLED: 'true' } : {}), UPDATE_CHECK_ENABLED: 'false', ACCESS_TEAM_DOMAIN: new URL(issuer).host, ACCESS_AUDS: JSON.stringify(audiences ?? { '127.0.0.1': defaults, localhost: defaults }), ...extraBindings, ALLOWED_EMAILS: JSON.stringify({ [actor]: permissions, 'reader@example.invalid': ['supervisor:read'] }), TEST_JWKS: JSON.stringify(jwks) },
  }));
}

// A fixed RFC6455 nonce makes the full upgrade header set comparable to S4.
export async function upgradeHeaders(base, assertion) {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request(new URL('/api/ws',base), { headers: { 'Cf-Access-Jwt-Assertion':assertion, Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Version':'13', 'Sec-WebSocket-Key':Buffer.from('the sample nonce').toString('base64') } });
    req.on('upgrade',(response,socket)=>{ const result={status:response.statusCode,headers:Object.entries(response.headers).sort()};socket.destroy();resolve(result); });
    req.on('error',reject); req.on('response',response=>{response.resume();reject(new Error('Expected upgrade'));});req.end();
  });
}
