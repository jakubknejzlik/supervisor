import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { guardAttachments } from '../attachment-guard.ts';
import { parseDeploymentConfig } from '../config.ts';
import { supervisorScriptName } from '../worker-name.ts';
import { cloudflareClient, resolveZone } from '../../setup/cloudflare.mjs';

const account = '0'.repeat(32), zoneId = '1'.repeat(32);
const input = () => ({ ...JSON.parse(readFileSync('examples/deploy.config.example.json')), zoneId });
const config = attachments => parseDeploymentConfig({ ...input(), ...(attachments ? { attachments } : {}) }, account);
function api(options = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const parsed = new URL(url); const path = parsed.pathname;
    calls.push(path + parsed.search);
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    if (options.timeout) throw new DOMException('Synthetic timeout', 'TimeoutError');
    if (options.network) throw new Error('sensitive response must never escape');
    if (options.status) return Response.json({ success: false, errors: [{ code: 9999 }] }, { status: options.status });
    if (options.malformed) return new Response('not JSON');
    if (path.endsWith('/zones')) {
      const name = parsed.searchParams.get('name');
      return Response.json({ success: true, result: (options.zones ?? [{ id: zoneId, name: 'example.invalid', status: 'active', account: { id: account } }]).filter(z => z.name === name) });
    }
    if (path.endsWith('/workers/domains')) return Response.json({ success: true, result: options.domains ?? [] });
    if (path.endsWith('/settings')) {
      if (options.settingsStatus) return Response.json(options.errorBody ?? { success: false, errors: [{ code: options.code ?? 10007 }] }, { status: options.settingsStatus });
      return Response.json({ success: true, result: options.settings ?? { bindings: options.bindings ?? [] } });
    }
    throw new Error('Unexpected mock GET');
  };
  return { fetch, calls };
}
function prepare() {
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-fixture-token');
  vi.stubGlobal('$app', { name: 'supervisor', stage: 'test' });
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const binding = { name: 'ATTACHMENTS', type: 'r2_bucket', bucket_name: 'private-fixture' };
it.each([false, true])('requires provisioning for existing attachment binding (enabled=%s)', async enabled => {
  prepare();
  await expect(guardAttachments(config(), api({ bindings: [binding] }))).rejects.toThrow('two-step deprovision');
  await expect(guardAttachments(config({ provisioned: true, enabled }), api({ bindings: [binding] }))).resolves.toMatchObject({ bound: true, accountId: account, scriptName: supervisorScriptName() });
});
it.each([
  [], [{ ...binding, name: 'OTHER' }], [{ ...binding, type: 'plain_text' }], [{ name: 'SECRET', type: 'secret_text', text: 'never-log-this' }],
].map(bindings => ({ bindings })))('checks only the exact name and r2_bucket type %j', async ({ bindings }) => {
  prepare(); await expect(guardAttachments(config(), api({ bindings }))).resolves.toMatchObject({ bound: false });
});
it.each([10007, 10090, 9999])('classifies a structured 404 only after zone identity and absent domain (code %s)', async code => {
  prepare(); const mock = api({ settingsStatus: 404, code });
  await expect(guardAttachments(config(), mock)).resolves.toMatchObject({ bound: false });
  expect(mock.calls.at(-1)).toBe(`/client/v4/accounts/${account}/workers/scripts/supervisor-test-supervisorscript/settings`);
  expect(mock.calls.some(path => path.includes('/workers/domains?hostname=supervisor.example.invalid'))).toBe(true);
  expect(mock.calls.some(path => path.includes('/r2/'))).toBe(false);
});
it.each([401, 403, 429, 500, 503])('fails closed on settings HTTP %s', async settingsStatus => {
  prepare(); await expect(guardAttachments(config(), api({ settingsStatus }))).rejects.toThrow('cannot prove');
});
it.each([401, 403, 500])('fails closed before Worker reads on zone HTTP %s', async status => {
  prepare(); const mock = api({ status });
  await expect(guardAttachments(config(), mock)).rejects.toThrow('prerequisite read failed');
  expect(mock.calls).toHaveLength(1);
});
it.each([
  { network: true }, { timeout: true }, { malformed: true }, { settings: {} }, { settings: { bindings: null } }, { settings: { bindings: [null] } },
  { settings: { bindings: [{ name: 'ATTACHMENTS' }] } }, { settingsStatus: 404, errorBody: {} },
  { settingsStatus: 404, errorBody: { success: false, errors: [] } },
  { settingsStatus: 404, errorBody: { success: false, errors: [{ message: 'secret' }] } },
  { settingsStatus: 404, errorBody: { success: true, errors: [{ code: 10007 }] } },
  { domains: {} }, { domains: [null] }, { domains: [{ hostname: 'supervisor.example.invalid', service: 'other', environment: 'production' }] },
])('fails closed on unreadable or unknown response shape %#', async options => {
  prepare(); await expect(guardAttachments(config(), api(options))).rejects.toThrow();
});
it('rejects contradictory domain/settings absence and accepts the exact existing service', async () => {
  prepare(); const domains = [{ hostname: 'supervisor.example.invalid', service: supervisorScriptName(), environment: 'production' }];
  await expect(guardAttachments(config(), api({ domains, settingsStatus: 404 }))).rejects.toThrow('cannot prove');
  await expect(guardAttachments(config(), api({ domains, bindings: [binding] }))).rejects.toThrow('two-step');
  await expect(guardAttachments(config({ provisioned: true }), api({ domains, bindings: [binding] }))).resolves.toMatchObject({ bound: true });
  await expect(guardAttachments(config(), api({ domains: [...domains, ...domains] }))).rejects.toThrow('custom domain');
});
it.each([
  [], [{ id: zoneId, name: 'example.invalid', status: 'active', account: { id: '2'.repeat(32) } }],
  [{ id: 'invalid', name: 'example.invalid', status: 'active', account: { id: account } }],
  [{ id: '3'.repeat(32), name: 'example.invalid', status: 'active', account: { id: account } }],
].map(zones => ({ zones })))('rejects absent, wrong-account or wrong-zone identity before first-deploy classification %#', async ({ zones }) => {
  prepare(); const mock = api({ zones, settingsStatus: 404 });
  await expect(guardAttachments(config(), mock)).rejects.toThrow();
  expect(mock.calls.every(path => path.includes('/zones?'))).toBe(true);
});
it('selects the most specific zone BEFORE comparing account, shared by setup and guard', async () => {
  prepare(); const zones = [
    { id: zoneId, name: 'example.invalid', status: 'active', account: { id: account } },
    { id: '3'.repeat(32), name: 'child.example.invalid', status: 'active', account: { id: '2'.repeat(32) } },
  ];
  const mock = api({ zones, settingsStatus: 404 });
  const selected = parseDeploymentConfig({ ...input(), hostname: 'work.child.example.invalid' }, account);
  await expect(guardAttachments(selected, mock)).rejects.toThrow('most-specific zone identity');
  expect(mock.calls.every(path => path.includes('/zones?'))).toBe(true);
  await expect(resolveZone(cloudflareClient('fixture', api({ zones })), selected.hostname)).rejects.toThrow('--account');
  for (const file of ['setup/preflight.mjs', 'infra/attachment-guard.ts']) {
    expect(readFileSync(file, 'utf8')).toMatch(/import \{[^}]*resolveZone[^}]*\} from ['"].*cloudflare.mjs['"]/);
  }
});
it('fails without a token before making a request', async () => {
  prepare(); vi.stubEnv('CLOUDFLARE_API_TOKEN', ''); const mock = api();
  await expect(guardAttachments(config(), mock)).rejects.toThrow('requires CLOUDFLARE_API_TOKEN');
  expect(mock.calls).toEqual([]);
});
it('root awaits guard failure before importing or constructing the resource graph', async () => {
  prepare(); vi.stubGlobal('$config', value => value);
  vi.stubEnv('SUPERVISOR_CONFIG', 'examples/deploy.config.example.json');
  vi.stubEnv('CLOUDFLARE_DEFAULT_ACCOUNT_ID', account);
  const mock = api({ bindings: [binding], zones: [{ id: JSON.parse(readFileSync('examples/deploy.config.example.json')).zoneId, name: 'example.invalid', status: 'active', account: { id: account } }] }); vi.stubGlobal('fetch', mock.fetch);
  const Worker = vi.fn(); vi.stubGlobal('sst', { cloudflare: { Worker } });
  const root = (await import('../../sst.config.ts')).default;
  await expect(root.run()).rejects.toThrow('two-step');
  expect(Worker).not.toHaveBeenCalled();
});
