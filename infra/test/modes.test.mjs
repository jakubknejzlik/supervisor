import { afterAll, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { output } from '@pulumi/pulumi';
const captured = vi.hoisted(() => []);
vi.mock('@pulumi/cloudflare', () => Object.fromEntries([
  'ZeroTrustAccessPolicy', 'ZeroTrustAccessApplication', 'WorkersCustomDomain', 'WorkersScriptSubdomain', 'R2ManagedDomain',
].map(kind => [kind, class {
  constructor(name, args, opts) {
    captured.push({ kind, name, args, opts });
    this.id = output(`${name}-id`);
    this.aud = output(`${name}-aud`);
  }
}])));
import { parseDeploymentConfig, codexCallbackId } from '../config.ts';
import { supervisor } from '../supervisor.ts';
vi.stubGlobal('$app', { name: 'supervisor', stage: 'test' });
vi.stubGlobal('sst', { cloudflare: { Bucket: class {
  constructor(name, args, opts) {
    const bucketOpts = {}; args.transform.bucket({}, bucketOpts);
    captured.push({ kind: 'Bucket', name, args: { accountId: args.accountId }, opts, bucketOpts });
    this.name = output('synthetic-private-bucket');
  }
}, Worker: class {
  constructor(name, args) {
    captured.push({ kind: 'Worker', name, args });
    this.nodes = { worker: { scriptName: output('sample-worker') } };
  }
} } });
afterAll(() => vi.unstubAllGlobals());
const value = input => output(input).promise();
async function graph(mode, connectorCallbackPattern, mcpClients, updateCheck, attachments) {
  captured.length = 0;
  const input = JSON.parse(readFileSync('examples/deploy.config.example.json', 'utf8'));
  delete input.hostname;
  // The baseline hashes cover a fixed graph, so its Claude input must not follow
  // callback additions to the example config. Current callbacks have their own test.
  input.mcpClients.find(client => client.client === 'claude').callbackUris = ['https://claude.ai/api/mcp/auth_callback'];
  if (attachments) input.attachments = attachments;
  if (updateCheck) input.updateCheck = updateCheck;
  if (mode === 'split') Object.assign(input, { dashboardHostname: 'dashboard.example.invalid', mcpHostname: 'mcp.example.invalid' });
  else Object.assign(input, { hostname: 'dashboard.example.invalid', ...(mode === 'legacy' ? { legacyMcpHostname: 'mcp.example.invalid' } : {}) });
  input.allowLocalProbe = true;
  input.mcpClients.push(
    { client: 'chatgpt', callbackUris: ['https://chatgpt.com/connector/oauth/sample-callback', 'https://chatgpt.com/connector_platform_oauth_redirect'], ...(connectorCallbackPattern === undefined ? {} : { connectorCallbackPattern }) },
    { client: 'local-probe', callbackUris: ['http://127.0.0.1:8788/callback'] },
  );
  if (mcpClients) input.mcpClients = mcpClients;
  const result = supervisor(parseDeploymentConfig(input, '00000000000000000000000000000000'));
  const workerArgs = captured.find(e => e.kind === 'Worker').args;
  const script = { bindings: [] }; workerArgs.transform.worker(script);
  const bindings = await value(script.bindings);
  const storage = captured.filter(e => e.kind === 'Bucket').map(({ opts, bucketOpts }) => ({ opts, bucketOpts }));
  const entries = await Promise.all(captured.map(async ({ kind, name, args }) => ({ kind, name, args: await value(args) })));
  return { result, entries, bindings, storage, audiences: JSON.parse(entries.find(e => e.kind === 'Worker').args.environment.ACCESS_AUDS) };
}
it('keeps every split app, policy and domain name/argument unchanged when adding legacy migration paths', async () => {
  const split = await graph('split');
  const legacy = await graph('legacy');
  const resources = entries => entries.filter(e => /Access|Policy|Domain/.test(e.name));
  expect(resources(split.entries).map(e => e.name)).toEqual(['DashboardPolicy', 'DashboardAccess', 'McpPolicy', 'McpAccess', 'DashboardDomain', 'McpDomain']);
  for (const before of resources(split.entries)) expect(legacy.entries.find(e => e.name === before.name)).toEqual(before);
  expect(resources(legacy.entries).map(e => e.name)).toEqual(['DashboardPolicy', 'DashboardAccess', 'McpPolicy', 'McpAccess', 'McpPathPolicy', 'McpPathAccess', 'DashboardDomain', 'McpDomain']);
  expect(legacy.entries.find(e => e.name === 'McpPathAccess').args).toEqual({
    ...split.entries.find(e => e.name === 'McpAccess').args,
    name: 'supervisor-test-mcppath', domain: undefined,
    destinations: [{ type: 'public', uri: 'dashboard.example.invalid/mcp' }, { type: 'public', uri: 'dashboard.example.invalid/.well-known/*' }],
    policies: [{ id: 'McpPathPolicy-id', precedence: 1 }],
  });
  expect(legacy.audiences).toEqual({
    'dashboard.example.invalid': { dashboard: ['DashboardAccess-aud'], mcp: ['McpPathAccess-aud'] },
    'mcp.example.invalid': { mcp: ['McpAccess-aud'] },
  });
  for (const entry of [split, legacy]) {
    expect(entry.result.dashboardUrl).toBe('https://dashboard.example.invalid');
    expect(entry.entries.find(e => e.kind === 'Worker').args.migrations).toEqual([{ tag: 'v1', newSqliteClasses: ['SupervisorStore'] }]);
  }
  expect(legacy.result.mcpUrl).toBe('https://dashboard.example.invalid/mcp');
  expect(split.result.mcpUrl).toBe('https://mcp.example.invalid/mcp');
});
it('uses the natural names and one domain for a fresh single-host graph', async () => {
  const single = await graph('single');
  expect(single.entries.map(e => e.name)).toEqual(['DashboardPolicy', 'DashboardAccess', 'McpPolicy', 'McpAccess', 'Supervisor', 'AlternateUrls', 'DashboardDomain']);
  const app = name => single.entries.find(e => e.name === name).args;
  expect(app('DashboardAccess').domain).toBe('dashboard.example.invalid');
  expect(app('DashboardAccess').destinations).toBeUndefined();
  expect(app('DashboardAccess').oauthConfiguration).toEqual({ enabled: false });
  expect(app('McpAccess').domain).toBeUndefined();
  expect(app('McpAccess').destinations).toEqual([{ type: 'public', uri: 'dashboard.example.invalid/mcp' }, { type: 'public', uri: 'dashboard.example.invalid/.well-known/*' }]);
  expect(single.audiences).toEqual({ 'dashboard.example.invalid': { dashboard: ['DashboardAccess-aud'], mcp: ['McpAccess-aud'] } });
});
it('generates explicit route classes in split mode while preserving host-wide AUD acceptance', async () => {
  expect((await graph('split')).audiences).toEqual({
    'dashboard.example.invalid': { dashboard: ['DashboardAccess-aud'], mcp: ['DashboardAccess-aud'] },
    'mcp.example.invalid': { dashboard: ['McpAccess-aud'], mcp: ['McpAccess-aud'] },
  });
});

const connectorPattern = 'https://chatgpt.com/connector/oauth/*';
// SHA-256 of serialized resource arguments generated by c16b2826 before this change.
const baselineHashes = {
  legacy: 'e035ce4917ee8aa3511492b3c4a11c4764edf479f96a882d83c09b7d943b9b01',
  single: 'd54821123e59bcd4ee776c8ba50d09d2cc6cd56265c822e6a34ca9b7ef916997',
  split: '1e142cbf2534078db20760bdde711cc536c9f7e83cff4a2db31ab8a483c22151',
};
it.each(['legacy', 'single', 'split'])('preserves the %s baseline graph except explicit release build and update-check settings', async mode => {
  for (const flag of [undefined, false]) {
    const { entries } = await graph(mode, flag);
    const worker = entries.find(entry => entry.kind === 'Worker');
    expect(JSON.parse(worker.args.build.esbuild.define.__SUPERVISOR_VERSION__)).toBe(JSON.parse(readFileSync('package.json')).version);
    expect(worker.args.environment.UPDATE_CHECK_ENABLED).toBe('true');
    // Exclude only the new, separately asserted release settings from the old hash.
    delete worker.args.build;
    delete worker.args.environment.UPDATE_CHECK_ENABLED;
    expect(createHash('sha256').update(JSON.stringify(entries)).digest('hex')).toBe(baselineHashes[mode]);
  }
});
it.each(['legacy', 'single', 'split'])('adds the pattern exactly once to the primary MCP app only in %s mode', async mode => {
  const before = await graph(mode);
  const enabled = await graph(mode, true);
  const primaryName = mode === 'legacy' ? 'McpPathAccess' : 'McpAccess';
  const primary = entries => entries.find(entry => entry.name === primaryName);
  const exactUris = primary(before.entries).args.oauthConfiguration.dynamicClientRegistration.allowedUris;
  expect(primary(enabled.entries).args.oauthConfiguration.dynamicClientRegistration).toEqual({
    enabled: true, allowedUris: [...exactUris, connectorPattern], allowAnyOnLocalhost: false, allowAnyOnLoopback: false,
  });
  expect(enabled.entries.find(entry => entry.name === 'DashboardAccess').args.oauthConfiguration).toEqual({ enabled: false });
  if (mode === 'legacy') {
    expect(enabled.entries.find(entry => entry.name === 'McpAccess').args.oauthConfiguration.dynamicClientRegistration.allowedUris).toEqual(exactUris);
  }
  const allUris = enabled.entries.flatMap(entry => entry.args.oauthConfiguration?.dynamicClientRegistration?.allowedUris ?? []);
  expect(allUris.filter(uri => uri === connectorPattern)).toHaveLength(1);
  // Removing the one approved addition must reproduce all resource arguments,
  // including policies, audiences, Worker settings and custom domains, byte for byte.
  primary(enabled.entries).args.oauthConfiguration.dynamicClientRegistration.allowedUris.pop();
  expect(JSON.stringify(enabled.entries)).toBe(JSON.stringify(before.entries));
  expect(enabled.result.mcpUrl).toBe(before.result.mcpUrl);
  expect(enabled.result.dashboardUrl).toBe(before.result.dashboardUrl);
});

it.each(['single', 'split'])('clean ChatGPT config gives primary DCR exactly the pattern in %s mode', async mode => {
  const clean = await graph(mode, undefined, [{ client: 'chatgpt', connectorCallbackPattern: true }]);
  expect(clean.entries.find(entry => entry.name === 'McpAccess').args.oauthConfiguration.dynamicClientRegistration).toEqual({
    enabled: true, allowedUris: [connectorPattern], allowAnyOnLocalhost: false, allowAnyOnLoopback: false,
  });
  expect(clean.entries.find(entry => entry.name === 'DashboardAccess').args.oauthConfiguration).toEqual({ enabled: false });
});
it('legacy with exact callbacks and ChatGPT opt-in keeps legacy exact only and primary exact plus pattern', async () => {
  const exactUris = ['https://claude.ai/api/mcp/auth_callback'];
  const migration = await graph('legacy', undefined, [
    { client: 'claude', callbackUris: exactUris },
    { client: 'chatgpt', connectorCallbackPattern: true },
  ]);
  const allowed = name => migration.entries.find(entry => entry.name === name).args.oauthConfiguration.dynamicClientRegistration.allowedUris;
  expect(allowed('McpAccess')).toEqual(exactUris);
  expect(allowed('McpPathAccess')).toEqual([...exactUris, connectorPattern]);
});

it.each(['single', 'split', 'legacy'])('gives every MCP DCR allowlist exactly the current Claude callbacks in %s mode', async mode => {
  const claudeUris = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
  const { entries } = await graph(mode, undefined, [{ client: 'claude', callbackUris: claudeUris }]);
  expect(entries.find(entry => entry.name === 'DashboardAccess').args.oauthConfiguration).toEqual({ enabled: false });
  const mcpApps = entries.filter(entry => /^Mcp.*Access$/.test(entry.name));
  expect(mcpApps).toHaveLength(mode === 'legacy' ? 2 : 1);
  for (const entry of mcpApps) {
    expect(entry.args.oauthConfiguration.dynamicClientRegistration).toEqual({
      enabled: true, allowedUris: claudeUris, allowAnyOnLocalhost: false, allowAnyOnLoopback: false,
    });
  }
});

it('passes the configured release repository, URL override and disable switch to the Worker', async () => {
  const updateCheck = { repository: 'example-owner/supervisor', url: 'https://example.invalid/latest.json', enabled: false };
  const { entries } = await graph('single', undefined, undefined, updateCheck);
  expect(entries.find(entry => entry.kind === 'Worker').args.environment).toMatchObject({
    UPDATE_CHECK_REPOSITORY: updateCheck.repository, UPDATE_CHECK_URL: updateCheck.url, UPDATE_CHECK_ENABLED: 'false',
  });
});

it.each(['single', 'split', 'legacy'])('adds only exact Codex callbacks to every MCP DCR allowlist in %s mode', async mode => {
  const before = await graph(mode);
  const host = mode === 'split' ? 'mcp.example.invalid' : 'dashboard.example.invalid';
  const codexUris = [`http://127.0.0.1:45172/callback/${codexCallbackId(`https://${host}/mcp`)}`];
  if (mode === 'legacy') codexUris.push(`http://127.0.0.1:45172/callback/${codexCallbackId('https://mcp.example.invalid/mcp')}`);
  const exactClients = [
    { client: 'claude', callbackUris: ['https://claude.ai/api/mcp/auth_callback'] },
    { client: 'chatgpt', callbackUris: ['https://chatgpt.com/connector/oauth/sample-callback', 'https://chatgpt.com/connector_platform_oauth_redirect'] },
    { client: 'local-probe', callbackUris: ['http://127.0.0.1:8788/callback'] },
    { client: 'codex', callbackUris: codexUris },
  ];
  const enabled = await graph(mode, undefined, exactClients);
  for (const entry of enabled.entries.filter(entry => entry.kind === 'ZeroTrustAccessApplication')) {
    if (entry.name === 'DashboardAccess') {
      expect(entry.args.oauthConfiguration).toEqual({ enabled: false });
      continue;
    }
    expect(entry.args.oauthConfiguration.dynamicClientRegistration).toEqual({
      enabled: true, allowedUris: exactClients.flatMap(client => client.callbackUris),
      allowAnyOnLocalhost: false, allowAnyOnLoopback: false,
    });
    // Removing just the new exact callbacks must reproduce the entire old graph.
    entry.args.oauthConfiguration.dynamicClientRegistration.allowedUris.splice(-codexUris.length);
  }
  expect(JSON.stringify(enabled.entries)).toBe(JSON.stringify(before.entries));
});

const existingClients = {
  claude: [{ client: 'claude', callbackUris: ['https://claude.ai/api/mcp/auth_callback'] }],
  chatgptPattern: [{ client: 'chatgpt', connectorCallbackPattern: true }, { client: 'claude', callbackUris: ['https://claude.ai/api/mcp/auth_callback'] }],
  chatgptExact: [{ client: 'chatgpt', callbackUris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }],
  localProbe: [{ client: 'local-probe', callbackUris: ['http://127.0.0.1:8788/callback'] }],
};
it.each(['single', 'split', 'legacy'])('snapshots all existing %s Access arguments against final S5', async mode => {
  for (const [fixture, clients] of Object.entries(existingClients)) {
    const { entries } = await graph(mode, undefined, clients);
    expect(entries.filter(e => /Access$/.test(e.name))).toMatchSnapshot(`${mode}/${fixture}`);
  }
});
it.each(['single', 'split', 'legacy'])('adds uploader only to canonical MCP in %s; preserves every other argument', async mode => {
  for (const clients of Object.values(existingClients)) {
    const before = await graph(mode, undefined, clients);
    const after = await graph(mode, undefined, [...clients, { client: 'supervisor-uploader', callbackUris: ['http://127.0.0.1:8791/callback'] }]);
    const canonical = after.entries.find(e => e.name === (mode === 'legacy' ? 'McpPathAccess' : 'McpAccess'));
    const dcr = canonical.args.oauthConfiguration.dynamicClientRegistration;
    expect(dcr.allowedUris).toEqual([...before.entries.find(e => e.name === canonical.name).args.oauthConfiguration.dynamicClientRegistration.allowedUris, 'http://127.0.0.1:8791/callback']);
    expect(dcr.allowAnyOnLocalhost).toBe(false); expect(dcr.allowAnyOnLoopback).toBe(false);
    expect(dcr.allowedUris.filter(uri => uri === 'http://127.0.0.1:8791/callback')).toHaveLength(1);
    dcr.allowedUris.splice(dcr.allowedUris.indexOf('http://127.0.0.1:8791/callback'), 1);
    expect(after.entries.find(e => e.name === 'DashboardAccess').args.oauthConfiguration).toEqual({ enabled: false });
    expect(JSON.stringify(after.entries)).toBe(JSON.stringify(before.entries));
  }
});

it.each(['single', 'split', 'legacy'])('keeps Codex callbacks on every MCP app and uploader only on the canonical app in %s mode', async mode => {
  const host = mode === 'split' ? 'mcp.example.invalid' : 'dashboard.example.invalid';
  const codexUris = [`http://127.0.0.1:45172/callback/${codexCallbackId(`https://${host}/mcp`)}`];
  if (mode === 'legacy') codexUris.push(`http://127.0.0.1:45172/callback/${codexCallbackId('https://mcp.example.invalid/mcp')}`);
  const uploaderUri = 'http://127.0.0.1:8791/callback';
  const { entries } = await graph(mode, undefined, [
    { client: 'codex', callbackUris: codexUris },
    { client: 'supervisor-uploader', callbackUris: [uploaderUri] },
  ]);
  expect(entries.find(entry => entry.name === 'DashboardAccess').args.oauthConfiguration).toEqual({ enabled: false });
  const canonical = mode === 'legacy' ? 'McpPathAccess' : 'McpAccess';
  const mcpApps = entries.filter(entry => /^Mcp.*Access$/.test(entry.name));
  expect(mcpApps.map(entry => entry.name).sort()).toEqual(mode === 'legacy' ? ['McpAccess', 'McpPathAccess'] : ['McpAccess']);
  for (const entry of mcpApps) {
    expect(entry.args.oauthConfiguration.dynamicClientRegistration).toEqual({
      enabled: true,
      allowedUris: entry.name === canonical ? [...codexUris, uploaderUri] : codexUris,
      allowAnyOnLocalhost: false, allowAnyOnLoopback: false,
    });
  }
});

// These comparisons include all Access arguments, DO migrations and binding
// transforms. Only the runtime environment flag may differ once provisioned.
it.each(['single', 'split', 'legacy'])('keeps default storage absent and toggles only env after provisioning in %s mode', async mode => {
  const baseline = await graph(mode);
  const explicitDefault = await graph(mode, undefined, undefined, undefined, { provisioned: false, enabled: false });
  expect(JSON.stringify(explicitDefault.entries)).toBe(JSON.stringify(baseline.entries));
  expect(baseline.entries.some(e => /Bucket|R2/.test(e.kind))).toBe(false);
  expect(baseline.bindings.some(b => b.name === 'ATTACHMENTS')).toBe(false);
  expect(baseline.entries.find(e => e.kind === 'Worker').args.environment).not.toHaveProperty('ATTACHMENTS_ENABLED');
  const on = await graph(mode, undefined, undefined, undefined, { provisioned: true, enabled: true });
  const off = await graph(mode, undefined, undefined, undefined, { provisioned: true, enabled: false });
  expect(on.storage).toEqual([{ opts: { protect: true, retainOnDelete: true }, bucketOpts: { protect: true, retainOnDelete: true } }]);
  expect(on.bindings).toEqual(off.bindings);
  expect(on.bindings.filter(b => b.name === 'ATTACHMENTS')).toEqual([{ name: 'ATTACHMENTS', type: 'r2_bucket', bucketName: 'synthetic-private-bucket' }]);
  expect(on.entries.find(e => e.kind === 'R2ManagedDomain').args.enabled).toBe(false);
  expect(on.entries.find(e => e.kind === 'Worker').args.environment.ATTACHMENTS_ENABLED).toBe('true');
  expect(off.entries.find(e => e.kind === 'Worker').args.environment.ATTACHMENTS_ENABLED).toBe('false');
  off.entries.find(e => e.kind === 'Worker').args.environment.ATTACHMENTS_ENABLED = 'true';
  expect(JSON.stringify(off.entries)).toBe(JSON.stringify(on.entries));
  const additions = on.entries.filter(e => !baseline.entries.some(b => b.name === e.name));
  expect(additions.map(e => [e.kind, e.name])).toEqual([['Bucket', 'Attachments'], ['R2ManagedDomain', 'AttachmentsPublicAccess']]);
  expect(on.entries.filter(e => e.kind !== 'Worker' && !additions.includes(e))).toEqual(baseline.entries.filter(e => e.kind !== 'Worker'));
});
