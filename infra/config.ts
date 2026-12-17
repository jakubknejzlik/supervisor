import { readFileSync } from 'node:fs';
import { codexCallbackId } from '../scripts/lib/codex-callback.mjs';
import { isIP } from 'node:net';
import { z } from 'zod';
import { validReleaseRepository, validUpdateUrl } from '@supervisor/core/release';
import { emailAddress } from '@supervisor/core/schema';
export { codexCallbackId } from '../scripts/lib/codex-callback.mjs';

const name = z.string().regex(/^[a-z][a-z0-9-]{0,19}$/);
const id = z.string().regex(/^[a-f0-9]{32}$/);
const hostname = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/);
const idp = z.union([z.literal('onetimepin'), z.string().uuid()]);
const unique = (values: string[]) => new Set(values).size === values.length;
// Claude's documented OAuth callbacks: claude.ai and its claude.com successor.
const CLAUDE_CALLBACK_URIS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const duration = (fallback: string, maxSeconds: number) => z.string().regex(/^[1-9][0-9]*(m|h)$/)
  .refine(value => seconds(value) <= maxSeconds, 'Duration exceeds limit').default(fallback);
const seconds = (value: string) => Number(value.slice(0, -1)) * (value.endsWith('h') ? 3600 : 60);
const cidr = z.string().refine(value => {
  const [address, prefix, ...extra] = value.split('/');
  const version = isIP(address);
  return !!version && !extra.length && (prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)));
}, 'Expected IP or CIDR');
// Deliberately bounded condition vocabulary: no Everyone, bypass or service tokens.
const condition = z.union([
  z.object({ email: z.object({ email: emailAddress }).strict() }).strict(),
  z.object({ ip: z.object({ ip: cidr }).strict() }).strict(),
  z.object({ geo: z.object({ countryCode: z.string().regex(/^[A-Z]{2}$/) }).strict() }).strict(),
  z.object({ loginMethod: z.object({ id: idp }).strict() }).strict(),
]);
const common = z.object({
  attachments: z.object({ provisioned: z.boolean().default(false), enabled: z.boolean().default(false) }).strict().default({}),
  updateCheck: z.object({ enabled: z.boolean().default(true), repository: z.string().refine(validReleaseRepository, 'Expected owner/repo').optional(), url: z.string().refine(validUpdateUrl, 'Expected HTTPS URL without credentials, query or fragment').optional() }).strict().default({}),
  appName: name,
  stage: name,
  zoneId: id,
  zoneName: hostname,
  accessTeamDomain: z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/),
  principals: z.array(z.object({
    email: emailAddress,
    capabilities: z.array(z.enum(['supervisor:read', 'supervisor:write'])).min(1).refine(unique),
  }).strict()).min(1).refine(values => unique(values.map(value => value.email)), 'Duplicate principal'),
  policy: z.object({ requires: z.array(condition).default([]), excludes: z.array(condition).default([]) }).strict().default({}),
  allowedIdps: z.array(idp).min(1).refine(unique).default(['onetimepin']),
  sessionDuration: duration('24h', 31 * 86400),
  oauthSessionDuration: duration('336h', 31 * 86400),
  oauthAccessTokenLifetime: duration('15m', 86400),
  allowLocalProbe: z.boolean().default(false),
  mcpClients: z.array(z.union([
    z.object({
      client: z.literal('chatgpt'),
      callbackUris: z.array(z.string().min(1)).default([]),
      connectorCallbackPattern: z.boolean().default(false),
    }).strict().refine(client => client.connectorCallbackPattern || client.callbackUris.length > 0, 'Exact callbacks required without pattern opt-in'),
    z.object({
      client: z.literal('supervisor-uploader'),
      callbackUris: z.tuple([z.literal('http://127.0.0.1:8791/callback')]),
    }).strict(),
    z.object({
      client: z.enum(['claude', 'local-probe', 'codex']),
      callbackUris: z.array(z.string().min(1)).min(1),
    }).strict(),
  ])).min(1).refine(values => unique(values.map(value => value.client)), 'Duplicate client'),
  // The runtime deliberately has one stable singleton per new namespace.
  storeKey: z.literal('supervisor-store-v1').default('supervisor-store-v1'),
  displayTimezone: z.string().refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
  }).default('UTC'),
}).strict();
// Strict alternatives reject partial modes and any mixture of their fields.
const schema = z.union([
  common.extend({ hostname, legacyMcpHostname: hostname.optional() }).strict(),
  common.extend({ dashboardHostname: hostname, mcpHostname: hostname }).strict(),
]).superRefine((config, ctx) => {
  const reject = (path: string) => ctx.addIssue({ code: 'custom', path: [path], message: 'Invalid deployment setting' });
  if (config.attachments.enabled && !config.attachments.provisioned) reject('attachments');
  const hosts = 'hostname' in config
    ? { hostname: config.hostname, legacyMcpHostname: config.legacyMcpHostname }
    : { dashboardHostname: config.dashboardHostname, mcpHostname: config.mcpHostname };
  if ('hostname' in config) {
    if (config.legacyMcpHostname === config.hostname) reject('legacyMcpHostname');
    if (config.legacyMcpHostname && !config.mcpClients.some(client => client.callbackUris.length > 0)) reject('mcpClients');
  } else if (config.dashboardHostname === config.mcpHostname) reject('mcpHostname');
  for (const [key, host] of Object.entries(hosts)) {
    if (host !== undefined && !host.endsWith('.' + config.zoneName)) reject(key);
  }
  if (seconds(config.oauthAccessTokenLifetime) > seconds(config.oauthSessionDuration)) reject('oauthAccessTokenLifetime');
  const codexHosts = 'hostname' in config
    ? [config.hostname, config.legacyMcpHostname].filter((host): host is string => !!host)
    : [config.mcpHostname];
  const seen = new Set<string>();
  for (const client of config.mcpClients) for (const uri of client.callbackUris) {
    let valid = false;
    try {
      const url = new URL(uri);
      const exact = url.href === uri && !url.username && !url.password && !url.search && !url.hash && !/[\\*]/.test(decodeURIComponent(uri));
      if (exact && client.client === 'chatgpt') valid = /^https:\/\/chatgpt\.com\/(connector\/oauth\/[A-Za-z0-9_-]+|connector_platform_oauth_redirect)$/.test(uri);
      if (exact && client.client === 'supervisor-uploader') valid = uri === 'http://127.0.0.1:8791/callback';
      if (exact && client.client === 'claude') valid = CLAUDE_CALLBACK_URIS.includes(uri);
      if (exact && client.client === 'codex') {
        valid = !/[?#]/.test(uri) && url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port &&
          codexHosts.some(host => url.pathname === `/callback/${codexCallbackId(`https://${host}/mcp`)}`);
      }
      if (exact && client.client === 'local-probe' && config.allowLocalProbe) {
        valid = url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port && url.pathname === '/callback';
      }
    } catch { /* Validation errors never include the supplied value. */ }
    if (!valid || seen.has(uri)) reject('mcpClients');
    seen.add(uri);
  }
});
export type DeploymentConfig = z.infer<typeof schema> & { accountId: string };
export function parseDeploymentConfig(input: unknown, accountId: unknown, stage?: string): DeploymentConfig {
  const parsed = schema.safeParse(input);
  if (!parsed.success || !id.safeParse(accountId).success || (stage !== undefined && parsed.success && stage !== parsed.data.stage)) {
    throw new Error('Invalid deployment config, account selection or stage; see docs/setup.md. Values redacted.');
  }
  return { ...parsed.data, accountId: accountId as string };
}
export function loadDeploymentConfig(stage?: string): DeploymentConfig {
  const path = process.env.SUPERVISOR_CONFIG;
  if (!path) throw new Error('SUPERVISOR_CONFIG must select a private deployment config; see docs/setup.md.');
  let input: unknown;
  try { input = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('Cannot read deployment config JSON. Path and values redacted.'); }
  return parseDeploymentConfig(input, process.env.CLOUDFLARE_DEFAULT_ACCOUNT_ID, stage);
}
