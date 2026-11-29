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
  return new Miniflare(convertV4MiniflareOptions({
    ...(outboundService ? { outboundService } : {}), modules: true, script: outputFiles[0].text, compatibilityDate: '2026-11-23', compatibilityFlags: ['nodejs_compat'], port,
    r2Buckets: ['ATTACHMENTS'],
    durableObjects: { STORE: { className: 'SupervisorStore', useSQLite: true } }, unsafeInspectDurableObjects: true,
    ...(persist ? { resourcePersistencePath: persist, isolatedResourcePersistencePath: persist } : {}),
    bindings: { UPDATE_CHECK_ENABLED: 'false', ACCESS_TEAM_DOMAIN: new URL(issuer).host, ACCESS_AUDS: JSON.stringify(audiences ?? { '127.0.0.1': { dashboard: [audience], mcp: [audience] }, localhost: { dashboard: [audience], mcp: [audience] } }), ...extraBindings, ALLOWED_EMAILS: JSON.stringify({ [actor]: permissions, 'reader@example.invalid': ['supervisor:read'] }), TEST_JWKS: JSON.stringify(jwks) },
  }));
}
