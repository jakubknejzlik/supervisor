import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { parseDeploymentConfig, loadDeploymentConfig, codexCallbackId } from '../config.ts';
const single = () => JSON.parse(readFileSync('examples/deploy.config.example.json', 'utf8'));
const example = () => { const input = single(); delete input.hostname; return { ...input, dashboardHostname: 'dashboard.example.invalid', mcpHostname: 'mcp.example.invalid' }; };
const account = '00000000000000000000000000000000';
const parse = value => parseDeploymentConfig(value, account, 'test');
afterEach(() => vi.unstubAllEnvs());
it('evaluates a bundled infra config as the entry point without running the callback CLI', async () => {
  // Resolve temporary-directory symlinks so Node uses the same URL as argv[1].
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'infra-config-')));
  try {
    const outfile = join(scratch, 'config.mjs');
    await build({
      entryPoints: ['infra/config.ts'], outfile, bundle: true, platform: 'node', format: 'esm',
      footer: { js: `
        (await import('node:assert/strict')).equal(
          import.meta.url, (await import('node:url')).pathToFileURL(process.argv[1]).href);
      ` },
    });
    const result = spawnSync(process.execPath, [outfile, 'diff', '--stage', 'test'], { encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
it.each([undefined, 7])('importing infra config preserves process.exitCode %s', async exitCode => {
  const previous = process.exitCode;
  try {
    process.exitCode = exitCode;
    vi.resetModules();
    const config = await import('../config.ts');
    expect(typeof config.loadDeploymentConfig).toBe('function');
    expect(process.exitCode).toBe(exitCode);
  } finally { process.exitCode = previous; }
});
it('accepts the documented example, normalizes humans and applies secure defaults', () => {
  const input = example();
  input.principals[0].email = 'REVIEWER@example.invalid';
  for (const key of ['allowedIdps', 'policy', 'sessionDuration', 'oauthSessionDuration', 'oauthAccessTokenLifetime', 'allowLocalProbe', 'storeKey', 'displayTimezone']) delete input[key];
  const config = parse(input);
  expect(config.principals[0].email).toBe('reviewer@example.invalid');
  expect(config).toMatchObject({ accountId: account, allowLocalProbe: false, allowedIdps: ['onetimepin'], policy: { requires: [], excludes: [] }, sessionDuration: '24h', oauthSessionDuration: '336h', oauthAccessTokenLifetime: '15m', storeKey: 'supervisor-store-v1', displayTimezone: 'UTC' });
});
it('accepts exact ChatGPT callbacks and an explicitly enabled fixed local listener', () => {
  const input = example();
  input.allowLocalProbe = true;
  input.mcpClients.push({ client: 'chatgpt', callbackUris: ['https://chatgpt.com/connector/oauth/sample-callback', 'https://chatgpt.com/connector_platform_oauth_redirect'] }, { client: 'local-probe', callbackUris: ['http://127.0.0.1:8788/callback'] });
  expect(parse(input).mcpClients).toEqual(input.mcpClients.map(client => client.client === 'chatgpt' ? { ...client, connectorCallbackPattern: false } : client));
});
it.each([undefined, false, true])('accepts the ChatGPT connector callback flag %s with default false', flag => {
  const input = example();
  input.mcpClients.push({ client: 'chatgpt', callbackUris: ['https://chatgpt.com/connector_platform_oauth_redirect'], ...(flag === undefined ? {} : { connectorCallbackPattern: flag }) });
  expect(parse(input).mcpClients.at(-1).connectorCallbackPattern).toBe(flag ?? false);
});
it.each(['claude', 'local-probe', 'codex'])('rejects the connector callback flag on %s even when false', client => {
  for (const connectorCallbackPattern of [false, true]) {
    const input = example();
    input.allowLocalProbe = true;
    const uri = client === 'claude' ? 'https://claude.ai/api/mcp/auth_callback'
      : `http://127.0.0.1:8788/callback${client === 'codex' ? '/' + codexCallbackId(`https://${input.mcpHostname}/mcp`) : ''}`;
    input.mcpClients = [{ client, callbackUris: [uri], connectorCallbackPattern }];
    expect(() => parse(input)).toThrow('Values redacted');
  }
});
it.each(['true', 1, null])('rejects a non-boolean ChatGPT connector callback flag %s', connectorCallbackPattern => {
  const input = example();
  input.mcpClients = [{ client: 'chatgpt', callbackUris: ['https://chatgpt.com/connector_platform_oauth_redirect'], connectorCallbackPattern }];
  expect(() => parse(input)).toThrow('Values redacted');
});
it.each(['omitted', 'empty'])('accepts %s callbackUris with ChatGPT pattern opt-in', form => {
  const input = example();
  input.mcpClients = [{ client: 'chatgpt', connectorCallbackPattern: true, ...(form === 'empty' ? { callbackUris: [] } : {}) }];
  expect(parse(input).mcpClients).toEqual([{ client: 'chatgpt', connectorCallbackPattern: true, callbackUris: [] }]);
});
it.each(['chatgpt', 'claude', 'local-probe', 'codex'])('rejects omitted and empty callbackUris for %s without pattern opt-in', client => {
  for (const callbacks of [{}, { callbackUris: [] }]) for (const flag of [undefined, false]) {
    const input = example();
    input.allowLocalProbe = true;
    input.mcpClients = [{ client, ...callbacks, ...(flag === undefined ? {} : { connectorCallbackPattern: flag }) }];
    expect(() => parse(input)).toThrow('Values redacted');
  }
});
it.each(['claude', 'local-probe', 'codex'])('rejects omitted and empty callbackUris for %s even with the pattern flag', client => {
  for (const callbacks of [{}, { callbackUris: [] }]) {
    const input = example();
    input.allowLocalProbe = true;
    input.mcpClients = [{ client, ...callbacks, connectorCallbackPattern: true }];
    expect(() => parse(input)).toThrow('Values redacted');
  }
});
it.each(['omitted', 'empty'])('rejects legacy host with %s exact callback list and redacts values', form => {
  const input = single();
  input.legacyMcpHostname = 'private-legacy.example.invalid';
  input.mcpClients = [{ client: 'chatgpt', connectorCallbackPattern: true, ...(form === 'empty' ? { callbackUris: [] } : {}) }];
  expect(() => parse(input)).toThrow('Invalid deployment config, account selection or stage; see docs/setup.md. Values redacted.');
});
it('accepts legacy host with an empty ChatGPT list when another client supplies exact callbacks', () => {
  const input = single();
  input.legacyMcpHostname = 'mcp.example.invalid';
  input.mcpClients.push({ client: 'chatgpt', connectorCallbackPattern: true });
  expect(parse(input).mcpClients.at(-1).callbackUris).toEqual([]);
});
it('accepts the documented clean ChatGPT config example', () => {
  const entry = readFileSync('docs/setup.md', 'utf8').match(/```json\n(\{\n  "client": "chatgpt",[\s\S]*?)\n```/)[1];
  const input = single();
  input.mcpClients = [JSON.parse(entry)];
  expect(parse(input).mcpClients).toEqual([{ client: 'chatgpt', connectorCallbackPattern: true, callbackUris: [] }]);
});
it.each([
  'https://chatgpt.com/connector/oauth/*',
  'https://chatgpt.com/connector/oauth/%2A',
  'https://chatgpt.com/*',
  'https://chatgpt.com/connector/*',
  'https://*.chatgpt.com/connector/oauth/x',
])('rejects wildcard callbackUris even with the ChatGPT pattern opt-in: %s', uri => {
  const input = example();
  input.mcpClients = [{ client: 'chatgpt', callbackUris: [uri], connectorCallbackPattern: true }];
  expect(() => parse(input)).toThrow('Values redacted');
});
it('accepts configured restrictive conditions and explicit new-team IdPs', () => {
  const input = example();
  input.allowedIdps = ['00000000-0000-4000-8000-000000000001'];
  input.policy = { requires: [{ ip: { ip: '192.0.2.0/24' } }, { geo: { countryCode: 'CZ' } }, { loginMethod: { id: input.allowedIdps[0] } }], excludes: [{ email: { email: 'excluded@example.invalid' } }] };
  expect(parse(input).policy).toEqual(input.policy);
});
const invalid = [
  ['missing host', c => delete c.dashboardHostname],
  ['duplicate host', c => c.mcpHostname = c.dashboardHostname],
  ['host outside zone', c => c.mcpHostname = 'mcp.other.invalid'],
  ['wildcard host', c => c.mcpHostname = '*.example.invalid'],
  ['URL in host', c => c.mcpHostname = 'https://mcp.example.invalid'],
  ['invalid zone', c => c.zoneId = 'invalid'],
  ['invalid team', c => c.accessTeamDomain = 'https://team-example.cloudflareaccess.com'],
  ['missing principals', c => c.principals = []],
  ['invalid email', c => c.principals[0].email = 'invalid'],
  ['duplicate normalized humans', c => c.principals.push({ ...c.principals[0], email: 'REVIEWER@example.invalid' })],
  ['unknown capability', c => c.principals[0].capabilities = ['admin']],
  ['empty capability', c => c.principals[0].capabilities = []],
  ['empty IdPs', c => c.allowedIdps = []],
  ['invalid IdP', c => c.allowedIdps = ['invalid']],
  ['invalid session', c => c.sessionDuration = 'forever'],
  ['excessive session', c => c.sessionDuration = '999999999999h'],
  ['token longer than grant', c => { c.oauthAccessTokenLifetime = '24h'; c.oauthSessionDuration = '1h'; }],
  ['invalid timezone', c => c.displayTimezone = 'invalid'],
  ['unknown client', c => c.mcpClients[0].client = 'unknown'],
  ['no client', c => c.mcpClients = []],
  ['no callback', c => c.mcpClients[0].callbackUris = []],
  ['duplicate client', c => c.mcpClients.push(c.mcpClients[0])],
  ['duplicate callback', c => c.mcpClients[0].callbackUris.push(c.mcpClients[0].callbackUris[0])],
  ['broad localhost', c => c.allowAnyOnLocalhost = true],
  ['broad loopback', c => c.allowAnyOnLoopback = true],
  ['policy Everyone', c => c.policy.requires = [{ everyone: {} }]],
  ['policy broad include', c => c.policy.includes = [{ everyone: {} }]],
  ['invalid CIDR', c => c.policy.requires = [{ ip: { ip: '192.0.2.0/99' } }]],
  ['resource adoption', c => c.import = 'existing'],
  ['different singleton', c => c.storeKey = 'other'],
  ['invalid app', c => c.appName = '../invalid'],
];
for (const [label, change] of invalid) it(`rejects ${label}`, () => {
  const input = example(); change(input);
  expect(() => parse(input)).toThrow('Values redacted');
});
for (const uri of [
  'https://claude.ai/api/mcp/*', 'https://claude.ai/api/mcp/%2a', 'https://claude.ai/api/mcp/auth_callback?x=1',
  'https://claude.ai/api/mcp/auth_callback#fragment', 'https://user:pass@example.invalid/callback',
  'http://claude.ai/api/mcp/auth_callback', 'https://other.example.invalid/callback',
  'http://127.0.0.1:8788/callback', 'http://localhost:8788/callback', 'http://[::1]:8788/callback',
  'https://claude.com/api/mcp/*', 'https://claude.com/api/mcp/auth_callback/', 'https://claude.com/api/mcp/auth_callback?x=1',
  'http://claude.com/api/mcp/auth_callback', 'https://www.claude.com/api/mcp/auth_callback', 'https://claude.com/api/mcp/other',
]) it(`rejects unapproved redirect ${uri.replace(/user:pass@/, '')}`, () => {
  const input = example(); input.mcpClients[0].callbackUris = [uri]; expect(() => parse(input)).toThrow();
});
const claudeCallbacks = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
it('accepts a Claude entry with each current Claude callback alone and together', () => {
  for (const callbackUris of [[claudeCallbacks[0]], [claudeCallbacks[1]], claudeCallbacks]) {
    const input = example(); input.mcpClients = [{ client: 'claude', callbackUris }];
    expect(parse(input).mcpClients).toEqual([{ client: 'claude', callbackUris }]);
  }
});
it('accepts Claude callbacks only on the claude client and rejects duplicates', () => {
  for (const client of ['chatgpt', 'codex', 'local-probe', 'supervisor-uploader']) {
    const input = example(); input.allowLocalProbe = true; input.mcpClients = [{ client, callbackUris: [claudeCallbacks[1]] }];
    expect(() => parse(input)).toThrow('Values redacted');
  }
  const input = example(); input.mcpClients = [{ client: 'claude', callbackUris: [claudeCallbacks[1], claudeCallbacks[1]] }];
  expect(() => parse(input)).toThrow('Values redacted');
});
it('lists every current Claude callback in the example config and setup guide', () => {
  expect(single().mcpClients.find(client => client.client === 'claude').callbackUris).toEqual(claudeCallbacks);
  const guide = readFileSync('docs/setup.md', 'utf8');
  const row = guide.split('\n').find(line => line.startsWith('| `claude` |'));
  for (const uri of claudeCallbacks) expect(row).toContain(`\`${uri}\``);
  expect(guide).toMatch(/```json\n\{\n  "client": "claude",\n  "callbackUris": \[\n    "https:\/\/claude\.ai\/api\/mcp\/auth_callback",\n    "https:\/\/claude\.com\/api\/mcp\/auth_callback"\n  \]\n\}\n```/);
  expect(guide).toContain("| Claude: `Couldn't register with Supervisor sign-in service.");
});
it('rejects local probe by default and rejects different local host/path even with opt-in', () => {
  for (const [enabled, uri] of [[false, 'http://127.0.0.1:8788/callback'], [true, 'http://localhost:8788/callback'], [true, 'http://127.0.0.1:8788/*'], [true, 'http://127.0.0.1:8788/other']]) {
    const input = example(); input.allowLocalProbe = enabled; input.mcpClients = [{ client: 'local-probe', callbackUris: [uri] }]; expect(() => parse(input)).toThrow();
  }
});
it('requires account and matching explicit stage without exposing values', () => {
  for (const accountId of [undefined, '', 'invalid']) expect(() => parseDeploymentConfig(example(), accountId, 'test')).toThrow('Values redacted');
  expect(() => parseDeploymentConfig(example(), account, 'other')).toThrow('Values redacted');
});
it('requires private config selection and redacts file errors', () => {
  vi.stubEnv('SUPERVISOR_CONFIG', ''); expect(() => loadDeploymentConfig()).toThrow('SUPERVISOR_CONFIG');
  vi.stubEnv('SUPERVISOR_CONFIG', 'missing-private-config'); expect(() => loadDeploymentConfig()).toThrow('Path and values redacted');
  vi.stubEnv('SUPERVISOR_CONFIG', 'examples/deploy.config.example.json'); vi.stubEnv('CLOUDFLARE_DEFAULT_ACCOUNT_ID', account);
  expect(loadDeploymentConfig('test').stage).toBe('test');
});

it('accepts the single-host example and optional distinct legacy host', () => {
  expect(parse(single()).hostname).toBe('supervisor.example.invalid');
  expect(parse({ ...single(), legacyMcpHostname: 'mcp.example.invalid' }).legacyMcpHostname).toBe('mcp.example.invalid');
});
for (const [label, change] of [
  ['missing mode', c => delete c.hostname],
  ['single plus dashboard', c => c.dashboardHostname = 'dashboard.example.invalid'],
  ['single plus MCP', c => c.mcpHostname = 'mcp.example.invalid'],
  ['both modes', c => Object.assign(c, { dashboardHostname: 'dashboard.example.invalid', mcpHostname: 'mcp.example.invalid' })],
  ['same legacy host', c => c.legacyMcpHostname = c.hostname],
  ['legacy outside zone', c => c.legacyMcpHostname = 'mcp.other.invalid'],
  ['single outside zone', c => c.hostname = 'app.other.invalid'],
  ['zone apex', c => c.hostname = c.zoneName],
  ['single URL', c => c.hostname = 'https://supervisor.example.invalid'],
  ['single wildcard', c => c.hostname = '*.example.invalid'],
  ['legacy URL', c => c.legacyMcpHostname = 'https://mcp.example.invalid'],
]) it(`rejects ${label}`, () => {
  const input = single(); change(input); expect(() => parse(input)).toThrow('Values redacted');
});
it('rejects legacy host in split mode', () => {
  expect(() => parse({ ...example(), legacyMcpHostname: 'old.example.invalid' })).toThrow('Values redacted');
});

it('update checks default on and allow an explicit disable or HTTPS fork URL', () => {
  expect(parseDeploymentConfig(example(), account).updateCheck).toEqual({ enabled: true });
  expect(parseDeploymentConfig({ ...example(), updateCheck: { enabled: false } }, account).updateCheck).toEqual({ enabled: false });
  expect(parseDeploymentConfig({ ...example(), updateCheck: { url: 'https://example.invalid/latest.json' } }, account).updateCheck).toEqual({ enabled: true, url: 'https://example.invalid/latest.json' });
});
it.each(['http://example.invalid/latest.json', 'https://user:pass@example.invalid/latest.json', 'https://example.invalid/latest.json?host=private', 'https://example.invalid/latest.json#fragment'])('rejects unsafe updateCheck URL %s', url => {
  expect(() => parseDeploymentConfig({ ...example(), updateCheck: { url } }, account)).toThrow('Invalid deployment config');
});


it('accepts an explicit release repository and rejects anything outside owner/repo', () => {
  for (const repository of ['example-owner/supervisor', 'Another-Owner/custom.repo_1']) {
    expect(parseDeploymentConfig({ ...example(), updateCheck: { repository } }, account).updateCheck).toEqual({ enabled: true, repository });
  }
  for (const repository of ['', 'owner', 'owner/repo/extra', 'owner/repo?query', 'owner/repo#fragment', 'owner/repo\n', 'owner/repo\r', ' owner/repo', 'owner/repo ', 'owner_name/repo', 'https://github.com/owner/repo']) {
    expect(() => parseDeploymentConfig({ ...example(), updateCheck: { repository } }, account)).toThrow('Invalid deployment config');
  }
});

const codexUri = 'http://127.0.0.1:45172/callback/XJvBgQB95V1n';
function codexInput(mode = 'single') {
  const input = single();
  input.zoneName = 'example.com';
  if (mode === 'split') {
    delete input.hostname;
    Object.assign(input, { dashboardHostname: 'dashboard.example.com', mcpHostname: 'supervisor.example.com' });
  } else {
    input.hostname = 'supervisor.example.com';
    if (mode === 'legacy') input.legacyMcpHostname = 'legacy-mcp.example.com';
  }
  input.mcpClients = [{ client: 'codex', callbackUris: [codexUri] }];
  return input;
}
it('matches the Codex fixture vectors and hashes serialized URLs without fragments', () => {
  expect(codexCallbackId('https://supervisor.example.com/mcp')).toBe('XJvBgQB95V1n');
  expect(codexCallbackId('http://127.0.0.1:47811/mcp')).toBe('FOPGxBLLAMRs');
  expect(codexCallbackId('http://127.0.0.1:47811/mcp/')).toBe('L5ylZur1upgs');
  expect(codexCallbackId('HTTPS://SUPERVISOR.EXAMPLE.COM:443/mcp#ignored')).toBe('XJvBgQB95V1n');
});
it.each(['single', 'split', 'legacy'])('accepts exact native Codex callbacks without local-probe opt-in in %s mode', mode => {
  const input = codexInput(mode);
  input.mcpClients[0].callbackUris.push(codexUri.replace(':45172/', ':45173/'));
  expect(parse(input).mcpClients).toEqual(input.mcpClients);
  expect(parse(input).allowLocalProbe).toBe(false);
});
it('accepts the legacy host Codex ID only when its host-wide MCP Access app exists', () => {
  const input = codexInput('legacy');
  const legacyUri = `http://127.0.0.1:45172/callback/${codexCallbackId('https://legacy-mcp.example.com/mcp')}`;
  input.mcpClients[0].callbackUris.push(legacyUri);
  expect(parse(input).mcpClients).toEqual(input.mcpClients);
  delete input.legacyMcpHostname;
  expect(() => parse(input)).toThrow('Values redacted');
});
it.each([
  ['another host ID', codexUri.replace('XJvBgQB95V1n', codexCallbackId('https://other.example.com/mcp'))],
  ['trailing-slash server ID', codexUri.replace('XJvBgQB95V1n', codexCallbackId('https://supervisor.example.com/mcp/'))],
  ['localhost', codexUri.replace('127.0.0.1', 'localhost')],
  ['IPv6', codexUri.replace('127.0.0.1', '[::1]')],
  ['HTTPS', codexUri.replace('http:', 'https:')],
  ['missing port', codexUri.replace(':45172', '')],
  ['extra path', codexUri + '/extra'],
  ['trailing slash', codexUri + '/'],
  ['query', codexUri + '?key=value'],
  ['empty query', codexUri + '?'],
  ['fragment', codexUri + '#fragment'],
  ['empty fragment', codexUri + '#'],
  ['wildcard', codexUri.replace('XJvBgQB95V1n', '*')],
  ['encoded wildcard', codexUri.replace('XJvBgQB95V1n', '%2A')],
  ['backslash', codexUri.replace('/callback/', '\\callback/')],
  ['encoded backslash', codexUri + '%5C'],
  ['uppercase scheme', codexUri.replace('http:', 'HTTP:')],
  ['uppercase path', codexUri.replace('/callback/', '/CALLBACK/')],
  ['uppercase ID', codexUri.replace('XJvBgQB95V1n', 'XJvBgQB95V1n'.toUpperCase())],
  ['encoded ID', codexUri.replace('XJ', '%58J')],
  ['encoded path', codexUri.replace('/callback/', '/%63allback/')],
  ['encoded host', codexUri.replace('127', '%31%32%37')],
  ['noncanonical host', codexUri.replace('127.0.0.1', '127.1')],
  ['userinfo', codexUri.replace('127.0.0.1', 'user:pass@127.0.0.1')],
])('rejects a non-exact native Codex callback: %s', (_label, uri) => {
  for (const mode of ['single', 'split', 'legacy']) {
    const input = codexInput(mode);
    input.mcpClients[0].callbackUris = [uri];
    expect(() => parse(input)).toThrow('Invalid deployment config, account selection or stage; see docs/setup.md. Values redacted.');
  }
});
it('rejects a split dashboard host Codex ID', () => {
  const input = codexInput('split');
  input.mcpClients[0].callbackUris = [`http://127.0.0.1:45172/callback/${codexCallbackId('https://dashboard.example.com/mcp')}`];
  expect(() => parse(input)).toThrow('Values redacted');
});
it('rejects duplicate native Codex clients and callback URIs', () => {
  const input = codexInput();
  input.mcpClients.push({ ...input.mcpClients[0] });
  expect(() => parse(input)).toThrow('Values redacted');
  input.mcpClients.pop();
  input.mcpClients[0].callbackUris.push(codexUri);
  expect(() => parse(input)).toThrow('Values redacted');
});
it('prints the exact native Codex callback with the default or explicit port', () => {
  expect(execFileSync(process.execPath, ['scripts/codex-callback.mjs', 'https://supervisor.example.com/mcp'], { encoding: 'utf8' })).toBe(codexUri + '\n');
  expect(execFileSync(process.execPath, ['scripts/codex-callback.mjs', 'https://supervisor.example.com/mcp', '45173'], { encoding: 'utf8' })).toBe(codexUri.replace(':45172/', ':45173/') + '\n');
});
it('rejects noncanonical helper input and unusable ports without echoing supplied values', () => {
  for (const args of [[], ['https://supervisor.example.com/mcp/'], ['HTTPS://SUPERVISOR.EXAMPLE.COM/mcp'], ['https://supervisor.example.com/mcp#fragment'], ...['0', '80', '65536', '045172', 'invalid'].map(port => ['https://supervisor.example.com/mcp', port])]) {
    const result = spawnSync(process.execPath, ['scripts/codex-callback.mjs', ...args], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Values redacted');
    expect(result.stderr).not.toContain('supervisor.example.com');
  }
});
it('accepts the documented native Codex config entry', () => {
  const entry = readFileSync('docs/setup.md', 'utf8').match(/```json\n(\{\n  "client": "codex",[\s\S]*?)\n```/)[1];
  const input = codexInput();
  input.mcpClients = [JSON.parse(entry)];
  expect(parse(input).mcpClients).toEqual([{ client: 'codex', callbackUris: [codexUri] }]);
});

it('accepts the uploader independently of allowLocalProbe and only its exact singleton callback', () => {
  const input = example();
  input.allowLocalProbe = false;
  input.mcpClients.push({ client: 'supervisor-uploader', callbackUris: ['http://127.0.0.1:8791/callback'] });
  expect(parse(input).mcpClients.at(-1)).toEqual(input.mcpClients.at(-1));
});
it.each([
  undefined, [], ['http://localhost:8791/callback'], ['http://127.0.0.1:8792/callback'],
  ['http://127.0.0.1:8791/callback/'], ['http://127.0.0.1:8791/other'],
  ['http://127.0.0.1:8791/callback?x=1'], ['http://127.0.0.1:8791/*'],
  ['http://127.0.0.1:8791/callback', 'http://127.0.0.1:8791/callback'],
])('rejects invalid supervisor-uploader callback list %j', callbackUris => {
  const input = example(); input.allowLocalProbe = true;
  input.mcpClients = [{ client: 'supervisor-uploader', callbackUris }];
  expect(() => parse(input)).toThrow('Values redacted');
});

it('defaults attachments to unprovisioned and disabled, with strict boolean opt-ins', () => {
  expect(parse(example()).attachments).toEqual({ provisioned: false, enabled: false });
  for (const attachments of [{}, { provisioned: false }, { provisioned: true }, { provisioned: true, enabled: true }, { provisioned: true, enabled: false }]) {
    expect(parse({ ...example(), attachments }).attachments).toEqual({ provisioned: false, enabled: false, ...attachments });
  }
  for (const attachments of [{ enabled: true }, { provisioned: false, enabled: true }, { provisioned: 'true' }, { provisioned: true, enabled: 1 }, { deprovision: true }, null]) {
    expect(() => parse({ ...example(), attachments })).toThrow('Values redacted');
  }
});
