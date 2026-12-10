import { existsSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { fixture } from '../../apps/worker/test/fixture.mjs';
import { runtime } from '../../apps/worker/test/runtime.mjs';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { preflight, cloudflareClient } from '../../setup/preflight.mjs';
import { readManifest } from '../../setup/manifest.mjs';
import { releaseManifest } from '../release-manifest.mjs';
import { setup as realSetup, sourceRoot, parseOptions } from '../../setup/index.mjs';
import { run, checkToolchain } from '../../setup/runner.mjs';
import { generateConfig, createProject, proveDeployment, requireCreateOnlyPlan, saveReceipt } from '../../setup/project.mjs';
import { parseDeploymentConfig } from '../../infra/config.ts';

const toolchain = { nodeVersion: '22.0.0', probe: () => ({ status: 0, stdout: '1.4.3\n' }) };
const setup = (options, dependencies = {}) => realSetup(options, { toolchain, ...dependencies });

const account = '0'.repeat(32), zoneId = '1'.repeat(32), otherAccount = '2'.repeat(32);
const idp = '00000000-0000-4000-8000-000000000001';
const manifest = releaseManifest('0.1.0', { GITHUB_REPOSITORY: 'example-owner/supervisor', RELEASE_TAG: 'v0.1.0', GITHUB_SHA: '0'.repeat(40) });
const token = ['synthetic', 'private', 'setup', 'credential'].join('-');
const hostname = 'tasks.sub.example.com';
const zone = { id: zoneId, name: 'example.com', status: 'active', account: { id: account } };
const ownRecord = { id: 'own-record', name: hostname, type: 'AAAA', content: '100::', proxied: true };
function mockApi(overrides = {}) {
  const calls = [];
  const fetch = async (input, init) => {
    const url = new URL(input); const path = url.pathname.replace('/client/v4', ''); calls.push(url);
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(init.method ?? 'GET').toBe('GET');
    let result;
    if (path === '/user/tokens/verify') result = { status: 'active' };
    else if (path === '/zones') result = (overrides.zones ?? [zone]).filter(zone => zone.name === url.searchParams.get('name'));
    else if (path.endsWith('/workers/domains/domain-id')) result = overrides.domain ?? { id: 'domain-id', hostname, zone_id: zoneId, service: 'generated-worker', environment: 'production' };
    else if (path.endsWith('/workers/subdomain')) {
      if (overrides.workersNetworkError) throw new Error('network failed');
      return Response.json(overrides.workersResponse?.body ?? { success: true, result: { subdomain: 'example' } },
        { status: overrides.workersResponse?.status ?? 200 });
    }
    else if (path.endsWith('/dns_records')) result = overrides.records ?? [];
    else if (path.endsWith('/organizations')) result = overrides.organization ?? { auth_domain: 'team-example.cloudflareaccess.com' };
    else if (/^\/accounts\/[a-f0-9]{32}\/r2\/buckets$/.test(path)) return Response.json(
      overrides.r2Response?.body ?? { success: true, result: { buckets: [] } },
      { status: overrides.r2Response?.status ?? 200 });
    else if (path.endsWith('/identity_providers')) result = overrides.idps ?? [{ id: idp }];
    else throw new Error('Unexpected mock path');
    if (path === '/user/tokens/verify' && overrides.badToken) return Response.json({ success: false }, { status: 403 });
    if (path === '/user/tokens/verify' && overrides.inactiveToken) result = { status: 'disabled' };
    return Response.json({ success: true, result });
  };
  return { fetch, calls };
}
const check = overrides => preflight({ hostname, token, ...mockApi(overrides), ...overrides });
async function temporary(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'sv29a-setup-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
it('preflight: bad or inactive token stops with a clear message', async () => {
  await expect(check({ badToken: true })).rejects.toThrow('token verification failed');
  await expect(check({ inactiveToken: true })).rejects.toThrow('not active');
});
it('preflight: zero active zones stops; one account walks suffixes longest to shortest', async () => {
  await expect(check({ zones: [] })).rejects.toThrow('No active parent');
  const api = mockApi();
  expect(await preflight({ hostname, token, ...api })).toMatchObject({ accountId: account, zoneId, idp });
  expect(api.calls.filter(url => url.pathname.endsWith('/zones')).map(url => url.searchParams.get('name'))).toEqual([hostname, 'sub.example.com', 'example.com']);
});
it('preflight: nested zones select longest match; multiple accounts require explicit selection', async () => {
  const nested = { ...zone, id: '3'.repeat(32), name: 'sub.example.com' };
  expect((await check({ zones: [zone, nested] })).zoneName).toBe('sub.example.com');
  const foreign = { ...nested, account: { id: otherAccount } };
  await expect(check({ zones: [zone, foreign] })).rejects.toThrow('--account');
  await expect(check({ zones: [zone, foreign], account })).rejects.toThrow('most-specific zone identity');
  await expect(check({ account: '4'.repeat(32) })).rejects.toThrow('No active parent');
});
it('preflight: occupied hostname rejected; exact own records accepted; replacements rejected', async () => {
  await expect(check({ records: [ownRecord] })).rejects.toThrow('already in use');
  await expect(check({ records: [ownRecord], ownRecords: [ownRecord] })).resolves.toMatchObject({ zoneId });
  await expect(check({ records: [{ ...ownRecord, id: 'foreign' }], ownRecords: [ownRecord] })).rejects.toThrow('already in use');
  await expect(check({ records: [{ ...ownRecord, content: 'different' }], ownRecords: [ownRecord] })).rejects.toThrow('already in use');
});
it('preflight: missing Zero Trust organization stops without creating it', async () => {
  await expect(check({ organization: {} })).rejects.toThrow('Zero Trust not enabled (prerequisite, setup does not create it)');
});
it('preflight: an empty R2 bucket list in the selected account is OK', async () => {
  const api = mockApi({ zones: [{ ...zone, account: { id: otherAccount } }] });
  await expect(preflight({ hostname, token, account: otherAccount, ...api })).resolves.toMatchObject({ accountId: otherAccount });
  expect(api.calls.filter(url => url.pathname.endsWith('/r2/buckets')).map(url => url.pathname + url.search))
    .toEqual([`/client/v4/accounts/${otherAccount}/r2/buckets`]);
});
for (const recovery of [false, true]) {
  it.each([
    ['missing domain', { zones: [] }, 'No active parent'],
    ['missing Zero Trust', { organization: {} }, 'Zero Trust not enabled'],
    ['R2 HTTP 403', { r2Response: { status: 403, body: { success: false } } }, 'R2 prerequisite check failed'],
    ['R2 not enabled', { r2Response: { status: 409, body: { success: false, errors: [{ message: 'R2 not enabled' }] } } }, 'R2 prerequisite check failed'],
    ['R2 success:false', { r2Response: { body: { success: false, errors: [{ message: 'Permission denied' }] } } }, 'R2 prerequisite check failed'],
    ['R2 invalid result', { r2Response: { body: { success: true, result: {} } } }, 'R2 prerequisite check failed'],
  ])(`setup ${recovery ? 'recovery' : 'first run'}: %s stops before ANY runner call`, async (_, overrides, message) => temporary(async dir => {
    const options = { hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag, dir: join(dir, 'project') };
    if (recovery) {
      const discovery = await check({});
      const config = generateConfig(hostname, options.email, discovery, manifest);
      await createProject(options.dir, sourceRoot, config, account, manifest);
    }
    const runner = vi.fn();
    const api = mockApi({ records: recovery ? [ownRecord] : [], ...overrides });
    const result = setup(options, { cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false,
      output: () => {}, runner, fetch: api.fetch });
    await expect(result).rejects.toThrow(message);
    if (overrides.r2Response) await expect(result).rejects.toThrow(/R2 is activated.*Workers R2 Storage permission/);
    // Toolchain probes are separate; no install or SST command (especially state export).
    expect(runner).not.toHaveBeenCalled();
  }));
}
it('preflight: zero IdPs stop, one selects automatically, multiple require a flag or choice', async () => {
  await expect(check({ idps: [] })).rejects.toThrow('No identity provider');
  expect((await check({})).idp).toBe(idp);
  const idps = [{ id: idp }, { id: 'onetimepin' }];
  await expect(check({ idps })).rejects.toThrow('--idp');
  expect((await check({ idps, idp: 'onetimepin' })).idp).toBe('onetimepin');
  expect((await check({ idps, chooseIdp: async choices => choices[1].id })).idp).toBe('onetimepin');
  await expect(check({ idp: 'unknown' })).rejects.toThrow('not configured');
});
it('preflight: pagination includes later records and uses injected API base only', async () => {
  let calls = 0;
  const get = cloudflareClient(token, { base: 'http://127.0.0.1:1234', fetch: async (url, init) => {
    expect(url).toBe('http://127.0.0.1:1234/user/tokens/verify'); expect(init.redirect).toBe('error'); calls++;
    return Response.json({ success: true, result: { status: 'active' } });
  } });
  await get('/user/tokens/verify'); expect(calls).toBe(1);
  const api = mockApi();
  await expect(preflight({ hostname, token, fetch: async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/dns_records')) return Response.json({ success: true, result: url.searchParams.get('page') === '2' ? [ownRecord] : [], result_info: { total_pages: 2 } });
    return api.fetch(input, init);
  } })).rejects.toThrow('already in use');
});
it('manifest: environment generator validates repo, tag, version and commit', () => {
  expect(manifest.repository).toBe('example-owner/supervisor');
  for (const repository of ['', 'owner', 'owner/..', 'owner/repo?x', 'owner/repo\n']) expect(() => releaseManifest('0.1.0', { GITHUB_REPOSITORY: repository, RELEASE_TAG: 'v0.1.0', GITHUB_SHA: '0'.repeat(40) })).toThrow();
  expect(() => releaseManifest('0.1.0', { GITHUB_REPOSITORY: manifest.repository, RELEASE_TAG: 'v9.0.0', GITHUB_SHA: manifest.commit })).toThrow();
  expect(() => releaseManifest('0.1.0', { GITHUB_REPOSITORY: manifest.repository, RELEASE_TAG: manifest.tag, GITHUB_SHA: 'bad' })).toThrow();
});
it('manifest: missing manifest requires explicit validated dev flags; packed file takes precedence', async () => temporary(async dir => {
  const root = pathToFileURL(dir + '/');
  await expect(readManifest(root)).rejects.toThrow('--repository');
  await expect(readManifest(root, { repository: 'bad/repo/path', tag: manifest.tag })).rejects.toThrow('Invalid release');
  expect(await readManifest(root, { repository: manifest.repository, tag: manifest.tag })).toEqual(manifest);
  await writeFile(join(dir, 'release-manifest.json'), JSON.stringify(manifest));
  expect(await readManifest(root, { repository: 'ignored/value', tag: 'v9.0.0' })).toEqual(manifest);
  await writeFile(join(dir, 'release-manifest.json'), '{}');
  await expect(readManifest(root, { repository: manifest.repository, tag: manifest.tag })).rejects.toThrow('Invalid release');
}));
it('manifest: generator CLI reads environment provenance', async () => temporary(async dir => {
  const destination = join(dir, 'manifest.json');
  const version = JSON.parse(await readFile('package.json')).version;
  const result = spawnSync('node', ['scripts/release-manifest.mjs', destination], { env: { ...process.env, GITHUB_REPOSITORY: manifest.repository, RELEASE_TAG: `v${version}`, GITHUB_SHA: manifest.commit }, encoding: 'utf8' });
  expect(result.status).toBe(0); expect(JSON.parse(await readFile(destination))).toMatchObject({ repository: manifest.repository, tag: `v${version}` });
}));
it('config: generated SUPERVISOR_CONFIG validates infra schema, enables callback pattern and release source', async () => {
  const config = generateConfig(hostname, 'admin@example.invalid', await check({}), manifest);
  const parsed = parseDeploymentConfig(config, account, 'production');
  expect(parsed.mcpClients[0].connectorCallbackPattern).toBe(true);
  expect(parsed.updateCheck.repository).toBe(manifest.repository);
});
it('confirmation: diff before deploy, token only in child environment, project reused without overwrite', async () => temporary(async dir => {
  const calls = [], output = [];
  const options = { hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag };
  const apiState = {};
  const api = mockApi(apiState);
  const runner = async (command, args, context) => {
    expect(api.calls.some(url => url.pathname === `/client/v4/accounts/${account}/r2/buckets`)).toBe(true);
    calls.push({ command, args, context }); context.output('local command output\n');
    if (args.includes('diff')) return createdPlan;
    if (args.includes('export')) return JSON.stringify(ownState());
    if (args.includes('deploy')) apiState.records = [ownRecord];
  };
  const dependencies = { cwd: dir, root: sourceRoot, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false, runner, output: text => output.push(text), ...api };
  const planned = await setup(options, dependencies);
  expect(planned.deployed).toBe(false);
  expect(calls.some(call => call.args.includes('diff'))).toBe(true);
  expect(calls.some(call => call.args.includes('deploy'))).toBe(false);
  const configPath = join(planned.dir, 'deploy.config.json'); const original = await readFile(configPath, 'utf8');
  const rerun = await setup({ ...options, 'yes-plan-reviewed': true }, dependencies);
  expect(rerun.deployed).toBe(true);
  expect(await readFile(configPath, 'utf8')).toBe(original);
  const diffIndex = calls.findLastIndex(call => call.args.includes('diff'));
  expect(calls.findLastIndex(call => call.args.includes('deploy'))).toBeGreaterThan(diffIndex);
  for (const call of calls) {
    expect(JSON.stringify(call.args)).not.toContain(token);
    if (call.args.includes('sst')) expect(call.context.env.CLOUDFLARE_API_TOKEN).toBe(token);
    else expect(call.context.env.CLOUDFLARE_API_TOKEN).toBeUndefined();
  }
  async function scan(path) { for (const entry of await readdir(path, { withFileTypes: true })) { const file = join(path, entry.name); if (entry.isDirectory()) await scan(file); else expect(await readFile(file, 'utf8')).not.toContain(token); } }
  await scan(planned.dir); expect(output.join('')).not.toContain(token);
  expect(output.join('')).toContain(`https://${hostname}/mcp`);
  await expect(setup({ ...options, dir: planned.dir, hostname: 'other.example.com' }, dependencies)).rejects.toThrow('conflict');
}));
it('replans the original stage after an interruption between Access and domain attachment', async () => temporary(async dir => {
  const stage = 'recovery', calls = [], output = [];
  const release = { repository: manifest.repository, tag: manifest.tag };
  const options = { ...release, hostname, email: 'admin@example.invalid', stage, 'yes-plan-reviewed': true };
  const projectDir = join(dir, `supervisor-${hostname}`);
  const configPath = join(projectDir, 'deploy.config.json');
  const step = name => ({ op: 'create', urn: `urn:pulumi:${stage}::supervisor::example::${name}` });
  const access = step('DashboardAccess'), domain = step('DashboardDomain');
  const plans = [];
  let accessCreated = false;
  const runner = async (command, args, context) => {
    calls.push({ command, args, cwd: context.cwd });
    if (args.includes('diff')) {
      const plan = accessCreated ? [domain] : [access, domain];
      plans.push(plan);
      return JSON.stringify(plan);
    }
    if (args.includes('deploy')) {
      accessCreated = true;
      throw new Error('Interrupted after Access setup and before custom domain attachment');
    }
  };
  const dependencies = { cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false,
    runner, output: text => output.push(text), ...mockApi() };

  await expect(setup(options, dependencies)).rejects.toThrow('Interrupted after Access setup');
  const originalConfig = await readFile(configPath, 'utf8');
  expect(JSON.parse(originalConfig)).toMatchObject({ stage, hostname });
  expect(JSON.parse(await readFile(join(projectDir, '.supervisor-project.json'), 'utf8')).records).toEqual([]);
  calls.length = 0;
  output.length = 0;

  const retried = await setup({ ...release, dir: projectDir }, dependencies);
  expect(retried).toEqual({ deployed: false, dir: projectDir });
  expect(await readFile(configPath, 'utf8')).toBe(originalConfig);
  expect(plans).toEqual([[access, domain], [domain]]);
  expect(calls.filter(call => call.args.includes('sst'))).toEqual([
    { command: 'bunx', args: ['--no-install', 'sst', 'diff', '--stage', stage, '--json'], cwd: projectDir },
  ]);
  expect(output.join('')).toContain('DashboardDomain');
  expect(output.join('')).not.toContain('DashboardAccess');
}));
it('confirmation: failed diff never deploys; interactive confirmation must be exact', async () => temporary(async dir => {
  const calls = [];
  const dependencies = { cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false, output: () => {}, ...mockApi(), runner: async (_, args) => { calls.push(args); if (args.includes('diff')) throw new Error('diff failed'); } };
  await expect(setup({ hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag, 'yes-plan-reviewed': true }, dependencies)).rejects.toThrow('diff failed');
  expect(calls.some(args => args.includes('deploy'))).toBe(false);
  dependencies.runner = async (_, args) => { calls.push(args); if (args.includes('diff')) return createdPlan; };
  dependencies.interactive = true; dependencies.ask = async () => 'yes';
  expect((await setup({ dir: join(dir, `supervisor-${hostname}`), repository: manifest.repository, tag: manifest.tag }, dependencies)).deployed).toBe(false);
}));
it('token: runner redacts a credential split across child output chunks and stderr', async () => temporary(async dir => {
  let output = '';
  const code = "process.stdout.write(process.env.CLOUDFLARE_API_TOKEN.slice(0, 8)); setTimeout(() => { process.stdout.write(process.env.CLOUDFLARE_API_TOKEN.slice(8)); console.error(process.env.CLOUDFLARE_API_TOKEN); }, 20);";
  await run(process.execPath, ['-e', code], { cwd: dir, env: { ...process.env, CLOUDFLARE_API_TOKEN: token }, secret: token, output: text => { output += text; } });
  expect(output).not.toContain(token); expect(output).toContain('[redacted]');
}));
it('CLI rejects token argv and help does not create project files', async () => temporary(async dir => {
  expect(() => parseOptions(['setup', '--token', token])).toThrow('Unknown');
  const output = [];
  await setup({ help: true, repository: manifest.repository, tag: manifest.tag }, { cwd: dir, output: text => output.push(text) });
  expect(output.join('')).toContain(`${manifest.repository} ${manifest.tag}`); expect(await readdir(dir)).toEqual([]);
}));
it('release: workflow builds tgz and manifest, uploads both release assets, never deploys', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8');
  for (const value of ['node scripts/release-manifest.mjs', 'npm pack --ignore-scripts', 'GITHUB_REPOSITORY: ${{ github.repository }}', 'RELEASE_TAG: ${{ github.ref_name }}', 'GITHUB_SHA: ${{ github.sha }}', 'name: release-package', 'latest.json supervisor-*.tgz --verify-tag']) expect(workflow).toContain(value);
  expect(workflow).not.toMatch(/sst (deploy|diff)/);
});

const createdPlan = JSON.stringify([{ op: 'create', urn: 'urn:pulumi:production::supervisor::example::Resource' }]);
function ownState() {
  const scriptType = 'cloudflare:index/workersScript:WorkersScript';
  const domainType = 'cloudflare:index/workersCustomDomain:WorkersCustomDomain';
  const domainValues = { accountId: account, zoneId, hostname, service: 'generated-worker', environment: 'production' };
  // Shape of SST 4.17.1 `sst state export` (verified on a live stage), not a Pulumi checkpoint.
  return { stack: 'organization/supervisor/production', latest: { manifest: { time: 't', magic: 'm', version: 'v' }, resources: [
    { type: scriptType, urn: `urn:pulumi:production::supervisor::sst:cloudflare:Worker$${scriptType}::SupervisorScript`, id: 'script-id', custom: true,
      inputs: { accountId: account }, outputs: { accountId: account, scriptName: 'generated-worker' } },
    { type: domainType, urn: `urn:pulumi:production::supervisor::${domainType}::DashboardDomain`, id: 'domain-id', custom: true,
      inputs: { ...domainValues }, outputs: { ...domainValues } },
  ] } };
}
it('first deployment requires a machine-readable plan containing only Created operations', () => {
  expect(() => requireCreateOnlyPlan(createdPlan)).not.toThrow();
  for (const op of ['update', 'delete', 'replace', 'import', 'same', 'read', 'create-replacement', 'unknown']) {
    expect(() => requireCreateOnlyPlan(JSON.stringify([{ op, urn: 'example' }]))).toThrow('only Created');
  }
  for (const raw of ['', '[]', '{}', 'null']) expect(() => requireCreateOnlyPlan(raw)).toThrow();
});
for (const failure of ['receipt-save', 'dns-readback']) {
  it(`partial deploy: deploy succeeds, ${failure} fails, empty receipt retries via SST state + live Custom Domain`, async () => temporary(async dir => {
    const options = { hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag, 'yes-plan-reviewed': true };
    const apiState = {}, api = mockApi(apiState), calls = [], output = [];
    let fail = true;
    const dependencies = { cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false,
      output: text => output.push(text),
      fetch: async (url, init) => {
        if (fail && failure === 'dns-readback' && apiState.records && new URL(url).pathname.endsWith('/dns_records')) throw new Error('read failed');
        return api.fetch(url, init);
      },
      persistReceipt: async (...args) => { if (fail && failure === 'receipt-save') throw new Error('disk failed'); await saveReceipt(...args); },
      runner: async (_, args, context) => {
        expect(api.calls.some(url => url.pathname === `/client/v4/accounts/${account}/r2/buckets`)).toBe(true);
        calls.push(args);
        if (args.includes('diff')) return createdPlan;
        if (args.includes('deploy')) apiState.records = [ownRecord];
        if (args.includes('export')) { expect(context.capture).toBe(true); return JSON.stringify(ownState()); }
      },
    };
    await expect(setup(options, dependencies)).rejects.toThrow('Deployment completed');
    const projectDir = join(dir, `supervisor-${hostname}`);
    expect(JSON.parse(await readFile(join(projectDir, '.supervisor-project.json'))).records).toEqual([]);
    fail = false; calls.length = 0; api.calls.length = 0;
    expect((await setup({ ...options, dir: projectDir }, dependencies)).deployed).toBe(true);
    expect(calls[0]).toContain('export'); // prerequisite reads, then recovery before any other command
    expect(calls.findIndex(args => args.includes('install'))).toBeGreaterThan(0);
    expect(output.join('')).toContain('Recovered deployment receipt');
    expect(JSON.parse(await readFile(join(projectDir, '.supervisor-project.json'))).records).toEqual([{ id: ownRecord.id, name: hostname, type: 'AAAA', content: '100::' }]);
    expect(api.calls.some(url => url.pathname.endsWith('/workers/domains/domain-id'))).toBe(true);
    // Even a saved receipt cannot authorize a changed domain binding.
    apiState.domain = { id: 'domain-id', hostname, zone_id: zoneId, service: 'foreign-worker', environment: 'production' };
    calls.length = 0;
    await expect(setup({ ...options, dir: projectDir }, dependencies)).rejects.toThrow('manual-recovery-after-a-partial-deploy');
    expect(calls.some(args => args.includes('diff') || args.includes('deploy'))).toBe(false);
    // Lost receipt + routing changed: recovery stops before any diff or deploy.
    const receiptPath = join(projectDir, '.supervisor-project.json');
    const receipt = JSON.parse(await readFile(receiptPath)); receipt.records = []; await saveReceipt(projectDir, receipt);
    apiState.domain = { id: 'domain-id', hostname, zone_id: zoneId, service: 'foreign-worker', environment: 'production' };
    calls.length = 0;
    await expect(setup({ ...options, dir: projectDir }, dependencies)).rejects.toThrow('manual-recovery-after-a-partial-deploy');
    expect(calls.some(args => args.includes('diff') || args.includes('deploy'))).toBe(false);
    expect(JSON.parse(await readFile(receiptPath)).records).toEqual([]);
  }));
}
it('recovery fails closed for missing/wrong/duplicate state, pending changes, foreign DNS and denied domain reads', async () => {
  const config = generateConfig(hostname, 'admin@example.invalid', await check({}), manifest);
  const evidence = { config, accountId: account, zoneId, records: [ownRecord], get: cloudflareClient(token, mockApi()), exportState: async () => JSON.stringify(ownState()) };
  await expect(proveDeployment(evidence)).resolves.toBeUndefined();
  const mutations = [
    s => s.latest.resources.splice(0, 1),
    s => s.latest.resources.push(s.latest.resources[1]),
    s => s.latest.resources[0].urn = s.latest.resources[0].urn.replace('production', 'other'),
    s => s.latest.resources[1].outputs.accountId = otherAccount,
    s => s.latest.resources[1].inputs.service = 'other',
    s => s.latest.pending_operations = [{}],
    s => { s.stack = 'organization/supervisor/other'; },
    s => { s.stack = 'organization/other/production'; },
    s => { s.version = 3; s.deployment = s.latest; delete s.latest; delete s.stack; },
    s => s.latest.resources[1].delete = true,
  ];
  for (const mutate of mutations) {
    const state = ownState(); mutate(state);
    await expect(proveDeployment({ ...evidence, exportState: async () => JSON.stringify(state) })).rejects.toThrow('Ownership is not unambiguous');
  }
  for (const records of [[], [ownRecord, { ...ownRecord, type: 'TXT' }], [{ ...ownRecord, content: 'other' }]]) {
    await expect(proveDeployment({ ...evidence, records })).rejects.toThrow('Ownership is not unambiguous');
  }
  await expect(proveDeployment({ ...evidence, get: async () => { throw new Error('denied'); } })).rejects.toThrow('manual-recovery');
});
it('a non-create first plan stops setup before deploy even with consent', async () => temporary(async dir => {
  const calls = [];
  await expect(setup({ hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag, 'yes-plan-reviewed': true }, {
    cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false, output: () => {}, ...mockApi(),
    runner: async (_, args) => { calls.push(args); if (args.includes('diff')) return JSON.stringify([{ op: 'update', urn: 'example' }]); },
  })).rejects.toThrow('only Created');
  expect(calls.some(args => args.includes('deploy'))).toBe(false);
}));
it('state capture returns stdout privately while retaining redacted stderr diagnostics', async () => temporary(async dir => {
  let output = '';
  const state = JSON.stringify({ deployment: { resources: [{ private: token }] } });
  const captured = await run(process.execPath, ['-e', 'process.stdout.write(process.env.TEST_STATE); console.error(process.env.CLOUDFLARE_API_TOKEN);'], {
    cwd: dir, env: { ...process.env, TEST_STATE: state, CLOUDFLARE_API_TOKEN: token }, capture: true, secret: token,
    output: text => { output += text; },
  });
  expect(captured).toBe(state);
  expect(output).toContain('[redacted]');
  expect(output).not.toContain(token);
  expect(output).not.toContain('deployment');
}));

it('workers.dev: present subdomain is read in the selected account before recovery', async () => {
  const api = mockApi({ records: [ownRecord], zones: [{ ...zone, account: { id: otherAccount } }] });
  await preflight({ hostname, token, account: otherAccount, ...api, recover: async () => {
    expect(api.calls.some(url => url.pathname === `/client/v4/accounts/${otherAccount}/workers/subdomain`)).toBe(true);
  } });
});
for (const recovery of [false, true]) {
  it.each([
    ['404', { status: 404, body: { success: false, errors: [{ code: 10007 }] } }],
    ['API not found', { body: { success: false, errors: [{ code: 10007 }] } }],
    ['empty subdomain', { body: { success: true, result: { subdomain: '' } } }],
    ['absent subdomain', { body: { success: true, result: {} } }],
    ['null result', { body: { success: true, result: null } }],
  ])(`workers.dev ${recovery ? 'recovery' : 'first run'}: %s stops before any SST command`, async (_, workersResponse) => temporary(async dir => {
    const project = join(dir, 'project');
    if (recovery) await createProject(project, sourceRoot, generateConfig(hostname, 'admin@example.invalid', await check({}), manifest), account, manifest);
    const runner = vi.fn();
    const error = await setup({ hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag, dir: project }, {
      cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, runner, output: () => {}, interactive: false,
      ...mockApi({ records: recovery ? [ownRecord] : [], workersResponse }),
    }).catch(error => error);
    expect(error.message).toContain('Setup failed [preflight]');
    expect(error.message).toContain(`Command: GET /accounts/${account}/workers/subdomain`);
    expect(error.message).toContain('Open Workers & Pages in the Cloudflare dashboard and register');
    expect(error.message).toContain('https://developers.cloudflare.com/workers/configuration/routing/workers-dev/');
    expect(error.message).toContain(`Log: ${project}/.local/setup/production/`);
    expect((await stat(error.logPath)).mode & 0o777).toBe(0o600);
    expect(runner).not.toHaveBeenCalled();
    if (process.env.SETUP_TEST_EXAMPLES && !recovery && _ === '404') console.log(error.message);
    // A preflight-only log must not prevent a fresh project from being initialized on retry.
    if (!recovery) await createProject(project, sourceRoot, generateConfig(hostname, 'admin@example.invalid', await check({}), manifest), account, manifest);
  }));
}
it.each([401, 403])('workers.dev: HTTP %s reports the exact read permission, never missing registration', async status => {
  const error = await check({ workersResponse: { status, body: { success: false, errors: [{ code: 10007 }] } } }).catch(error => error);
  expect(error.message).toContain('Cloudflare prerequisite read failed');
  expect(error.message).toContain('Workers Scripts Read or Workers Scripts Write (Edit)');
  expect(error.message).not.toContain('not registered');
  if (process.env.SETUP_TEST_EXAMPLES && status === 403) console.log(error.message);
});
it('workers.dev: network/server/malformed errors keep prerequisite failure handling', async () => {
  await expect(check({ workersNetworkError: true })).rejects.toThrow('Cloudflare prerequisite read failed');
  await expect(check({ workersResponse: { status: 500, body: { success: false } } })).rejects.toThrow('Cloudflare prerequisite read failed');
  await expect(check({ workersResponse: { body: { success: true, result: { subdomain: 42 } } } })).rejects.toThrow('Invalid Cloudflare Workers subdomain response');
});
it('toolchain: declared Node and Bun requirements plus bunx pass without setup work', async () => {
  const probe = vi.fn(toolchain.probe);
  expect(await checkToolchain(sourceRoot, { ...toolchain, probe, env: { PATH: '/example/bin', CLOUDFLARE_API_TOKEN: token } })).toEqual({ nodeRequired: '>=22', bunRequired: '1.4.3' });
  expect(probe.mock.calls.map(([command, args]) => [command, args])).toEqual([['bun', ['--version']], ['bunx', ['--version']]]);
  expect(probe.mock.calls.map(([, , context]) => context.env)).toEqual([{ PATH: '/example/bin' }, { PATH: '/example/bin' }]);
});
it.each([
  ['old Node', '20.0.0', '1.4.3', true, 'Node: found 20.0.0; required >=22.'],
  ['old Bun', '22.0.0', '1.3.0', true, 'Bun: found 1.3.0; required 1.4.3.'],
  ['missing Bun', '22.0.0', null, true, 'Bun: found missing; required 1.4.3.'],
  ['missing bunx', '22.0.0', '1.4.3', false, 'bunx: found missing/unusable; required on PATH.'],
])('toolchain: %s stops before prompts, API calls, commands or project creation', async (_, nodeVersion, bunVersion, bunx, message) => temporary(async dir => {
  const ask = vi.fn(), fetch = vi.fn(), runner = vi.fn();
  const probe = (command) => command === 'bun' && bunVersion ? { status: 0, stdout: bunVersion } :
    command === 'bunx' && bunx ? { status: 0, stdout: '1.4.3' } : { status: null, error: { code: 'ENOENT' } };
  const error = await realSetup({}, { cwd: dir, ask, fetch, runner, toolchain: { nodeVersion, probe } }).catch(error => error);
  expect(error.message).toContain(message);
  expect(error.message.split('\n')).toHaveLength(1);
  expect(error.message).toMatch(/https:\/\/(?:nodejs.org|bun.sh)/);
  expect(ask).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled(); expect(runner).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
  if (process.env.SETUP_TEST_EXAMPLES) console.log(error.message);
}));
it('toolchain: reports all problems on separate actionable lines', async () => {
  const error = await checkToolchain(sourceRoot, { nodeVersion: '20.0.0', probe: () => ({ status: null }) }).catch(error => error);
  expect(error.message.split('\n')).toHaveLength(3);
});
for (const failed of ['preflight', 'SST diff/plan', 'deploy', 'post-deploy checks']) {
  it(`failure report: ${failed} includes phase, command, redacted cause and private log`, async () => temporary(async dir => {
    const apiState = {}, api = mockApi(apiState);
    const error = await setup({ hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag, 'yes-plan-reviewed': true }, {
      cwd: dir, env: failed === 'deploy' ? {} : { CLOUDFLARE_API_TOKEN: token },
      interactive: failed === 'deploy', ask: async () => token, output: () => {},
      fetch: async (...args) => {
        if (failed === 'preflight') throw new Error(token);
        return api.fetch(...args);
      },
      runner: async (_, args) => {
        if (failed === 'SST diff/plan' && args.includes('diff') || failed === 'deploy' && args.includes('deploy')) throw new Error(`provider rejected ${token}`);
        if (args.includes('diff')) return createdPlan;
        if (args.includes('deploy')) apiState.records = [ownRecord];
        if (args.includes('export')) return JSON.stringify(ownState());
      },
      persistReceipt: async () => { throw new Error(`disk error ${token}`); },
    }).catch(error => error);
    expect(error.message).toContain(`Setup failed [${failed}]`);
    expect(error.message).toContain('Command: ');
    expect(error.message).toContain('Cause: ');
    expect(error.message).toContain(`Log: ${error.logPath}`);
    if (failed !== 'preflight') expect(error.message).toContain('[redacted]');
    expect(error.message).not.toContain(token);
    const log = await readFile(error.logPath, 'utf8');
    expect(log).toContain(error.message); expect(log).not.toContain(token);
    expect((await stat(error.logPath)).mode & 0o777).toBe(0o600);
    if (process.env.SETUP_TEST_EXAMPLES && failed === 'deploy') console.log(error.message);
  }));
}
it('runner failure: token in argv and chunked stderr plus other env/argument secrets are redacted', async () => temporary(async dir => {
  const password = 'synthetic-password-value', argSecret = 'synthetic-argument-value';
  let output = '';
  const code = `console.log('complete stdout line'); process.stderr.write(process.env.CLOUDFLARE_API_TOKEN.slice(0, 8)); setTimeout(() => {
    console.error(process.env.CLOUDFLARE_API_TOKEN.slice(8)); console.error(process.env.APP_PASSWORD); console.error(process.argv.slice(1).join(' ')); process.exitCode = 7;
  }, 20);`;
  const error = await run(process.execPath, ['-e', code, '--', '--api-token', token, `--secret=${argSecret}`], {
    cwd: dir, stage: 'test', phase: 'deploy', env: { ...process.env, CLOUDFLARE_API_TOKEN: token, APP_PASSWORD: password },
    output: text => { output += text; },
  }).catch(error => error);
  const log = await readFile(error.logPath, 'utf8');
  for (const text of [error.message, log, output]) {
    for (const secret of [token, password, argSecret]) expect(text).not.toContain(secret);
    expect(text).toContain('[redacted]');
  }
  expect(error.message).toContain('Setup failed [deploy]'); expect(error.message).toContain('Command: ' + process.execPath);
  expect(error.message).toContain('--api-token [redacted] --secret=[redacted]');
  expect(error.message).toContain('Cause: Exit 7: [redacted]'); expect(error.message).toContain(`Log: ${error.logPath}`);
  expect(log).toContain('[stdout] complete stdout line\n'); expect(log).toContain('[stderr] [redacted]\n');
  expect((await stat(error.logPath)).mode & 0o777).toBe(0o600);
  if (process.env.SETUP_TEST_EXAMPLES) console.log(error.message);
}));
it('runner failure: an unavailable executable includes command, phase and log', async () => temporary(async dir => {
  const error = await run('supervisor-missing-command', [], { cwd: dir, env: { PATH: dir }, phase: 'SST diff/plan' }).catch(error => error);
  expect(error.message).toContain('Setup failed [SST diff/plan]'); expect(error.message).toContain('Command: supervisor-missing-command');
  expect(error.message).toContain('Could not start command (ENOENT)'); expect(await readFile(error.logPath, 'utf8')).toContain(error.message);
}));
it('CLI: command failure exits non-zero with actionable output', async () => temporary(async dir => {
  // An empty PATH makes the real toolchain probe fail before any Cloudflare request.
  const result = spawnSync(process.execPath, [join(new URL(sourceRoot).pathname, 'bin/supervisor.mjs'), 'setup'], {
    cwd: dir, env: { PATH: dir }, encoding: 'utf8',
  });
  expect(result.status).toBe(1); expect(result.stderr).toContain('Bun: found missing; required 1.4.3.');
  expect(result.stderr).toContain('bunx: found missing/unusable; required on PATH.');
}));
it('runner: partial stdout never interleaves with a complete stderr line', async () => temporary(async dir => {
  const lines = [];
  await run(process.execPath, ['-e', "process.stdout.write('stdout '); console.error('stderr line'); setTimeout(() => console.log('line'), 20);"], {
    cwd: dir, env: {}, output: (text, stream) => lines.push([stream, text]),
  });
  expect(lines).toEqual([['stderr', 'stderr line\n'], ['stdout', 'stdout line\n']]);
}));
it('plan validation failure preserves diagnostics without logging captured stdout', async () => temporary(async dir => {
  const error = await setup({ hostname, email: 'admin@example.invalid', repository: manifest.repository, tag: manifest.tag }, {
    cwd: dir, env: { CLOUDFLARE_API_TOKEN: token }, interactive: false, output: () => {}, ...mockApi(),
    runner: async (_, args, context) => args.includes('diff') ? run(process.execPath, ['-e', "console.log('[]');"], context) : undefined,
  }).catch(error => error);
  expect(error.message).toContain('Setup failed [SST diff/plan]');
  expect(error.message).toContain('Command: bunx --no-install sst diff --stage production --json');
  const log = await readFile(error.logPath, 'utf8');
  expect(log).not.toContain('[stdout]'); expect(log).toContain(error.message);
}));
it.each(['chunked lines', 'unterminated line'])('state capture: %s returns private payload only to caller', async mode => temporary(async dir => {
  const marker = 'SYNTHETIC_SST_STATE_PAYLOAD_SHOULD_STAY_IN_MEMORY';
  const ending = mode === 'chunked lines' ? '\n' : '';
  const script = join(dir, 'child.mjs');
  await writeFile(script, `const marker = ${JSON.stringify(marker)};
    process.stdout.write(marker.slice(0, 17));
    setTimeout(() => {
      process.stdout.write(marker.slice(17) + ${JSON.stringify(ending)});
      console.error('stderr diagnostic ' + process.env.CLOUDFLARE_API_TOKEN);
    }, 20);`);
  const env = { CLOUDFLARE_API_TOKEN: token }, output = [];
  expect(JSON.stringify(env)).not.toContain(marker); expect(token).not.toContain(marker);
  let logPath;
  const captured = await run(process.execPath, [script], {
    cwd: dir, env, secret: token, capture: true, onLog: path => { logPath = path; },
    output: (text, stream) => output.push([stream, text]),
  });
  expect({ returnedToCaller: captured === marker + ending }).toEqual({ returnedToCaller: true });
  const log = await readFile(logPath, 'utf8');
  expect(log).not.toContain(marker); expect(log).not.toContain('[stdout]');
  expect(JSON.stringify(output)).not.toContain(marker);
  expect(output).toEqual([['stderr', 'stderr diagnostic [redacted]\n']]);
  expect(log).toContain('[stderr] stderr diagnostic [redacted]\n');
  expect(log).not.toContain(token);
}));
it.each(['complete line', 'unterminated line'])('stderr redaction: secret straddling the 8192 boundary in %s cannot leave a partial value', async mode => temporary(async dir => {
  const boundarySecret = 'synthetic-boundary-start-' + 'PRIVATE_SUFFIX_MUST_NOT_LEAK'.repeat(3) + '-end';
  const prefix = 'diagnostic: ', split = Math.floor(boundarySecret.length / 2);
  const tail = 'x'.repeat(8192 - split), ending = mode === 'complete line' ? '\n' : '';
  const raw = prefix + boundarySecret + tail + ending;
  // Truncating this raw diagnostic first would retain only the secret's suffix.
  expect(raw.length - 8192).toBeGreaterThan(prefix.length);
  expect(raw.length - 8192).toBeLessThan(prefix.length + boundarySecret.length);
  const script = join(dir, 'child.mjs');
  await writeFile(script, `const secret = process.env.CLOUDFLARE_API_TOKEN;
    process.stderr.write(${JSON.stringify(prefix)} + secret.slice(0, ${split}));
    setTimeout(() => {
      process.stderr.write(secret.slice(${split}) + 'x'.repeat(${tail.length}) + ${JSON.stringify(ending)});
      process.exitCode = 7;
    }, 20);`);
  let output = '';
  const error = await run(process.execPath, [script], {
    cwd: dir, env: { CLOUDFLARE_API_TOKEN: boundarySecret }, capture: true,
    output: text => { output += text; },
  }).catch(error => error);
  expect(error.message).toContain('Cause: Exit 7: diagnostic: [redacted]');
  const log = await readFile(error.logPath, 'utf8');
  for (const text of [error.message, log, output]) {
    expect(text).not.toContain(boundarySecret);
    expect(text).not.toContain('PRIVATE_SUFFIX_MUST_NOT_LEAK');
    expect(text).toContain('[redacted]');
  }
}));

// Keeps the installation section executable against the real config schema,
// setup output and local Worker MCP/attachment behavior.
describe('installation section regression coverage', () => {
  const guidePath = 'docs/setup.md';
  const setupReference = readFileSync(guidePath, 'utf8');
  const guide = setupReference.split('\n## Install Supervisor and connect MCP\n')[1]?.split('\n## One-command self-hosted setup\n')[0];
  expect(guide, 'installation section').toBeTruthy();
  const readme = readFileSync('README.md', 'utf8');
  const block = marker => {
    const match = guide.match(new RegExp(`<!-- install-guide:${marker} -->\\n[ \\t]*\`\`\`\\w*\\n([\\s\\S]*?)\\n[ \\t]*\`\`\``));
    expect(match, `marked block ${marker}`).toBeTruthy();
    return match[1];
  };
  const names = marker => block(marker).split(/[\s,]+/).filter(Boolean).sort();
  const account = '0'.repeat(32);
  const parse = value => parseDeploymentConfig(value, account, value.stage);
  const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
  function anchors(path) {
    const seen = new Map(), result = new Set();
    const text = readFileSync(path, 'utf8').replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, '');
    for (const [, heading] of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
      const base = slug(heading), count = seen.get(base) ?? 0;
      seen.set(base, count + 1); result.add(count ? `${base}-${count}` : base);
    }
    return result;
  }
  function brokenLinks(path) {
    const broken = [];
    for (const [, target] of readFileSync(path, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      const [file, anchor] = target.split('#');
      const resolved = file ? join(dirname(path), file) : path;
      if (resolved.startsWith('..')) continue; // GitHub web routes such as ../../issues.
      if (!existsSync(resolved) || (anchor && resolved.endsWith('.md') && !anchors(resolved).has(anchor))) broken.push(target);
    }
    return broken;
  }

  describe('installation guide', () => {
    it('is the README installation entry point, separate from repository development', () => {
      const install = readme.indexOf('\n## Install\n'), development = readme.indexOf('\n## Repository development\n');
      expect(install).toBeGreaterThan(0);
      expect(development).toBeGreaterThan(install);
      const section = readme.slice(install, development);
      expect(section).toContain('](docs/setup.md#install-supervisor-and-connect-mcp)');
      expect(section).not.toMatch(/bun run|bun install/);
      expect(readme.indexOf('bun run dev')).toBeGreaterThan(development);
      expect(readme).not.toContain('docs/setup.md#one-command-self-hosted-setup');
      expect(readFileSync('docs/setup.md', 'utf8')).toContain('](#install-supervisor-and-connect-mcp)');
    });

    it('has only resolvable local links and anchors', () => {
      for (const path of [guidePath, 'README.md']) expect(brokenLinks(path), path).toEqual([]);
    });

    it('installs and uploads only from the pinned stable release asset', () => {
      expect(guide).toContain('SUPERVISOR_RELEASE="https://github.com/example-owner/supervisor/releases/download/v${SUPERVISOR_VERSION}/supervisor-${SUPERVISOR_VERSION}.tgz"');
      const invocations = [...guide.matchAll(/^.*--package\b.*\bsupervisor (?:setup|login|upload)\b.*$/gm)].map(([line]) => line);
      expect(invocations.length).toBeGreaterThanOrEqual(4);
      for (const line of invocations) expect(line).toContain('--package "$SUPERVISOR_RELEASE"');
      expect(guide).not.toMatch(/releases\/latest\/download\/supervisor-|git\+|github:/);
    });

    it('quotes the existing setup output and diagnostics verbatim', () => {
      const setup = readFileSync('setup/index.mjs', 'utf8');
      expect(setup).toContain('Dashboard: https://${hostname}/\\nMCP: https://${hostname}/mcp\\nSign in with the configured admin email through Cloudflare Access.\\n');
      expect(guide).toContain('Dashboard: https://supervisor.example.com/\nMCP: https://supervisor.example.com/mcp\nSign in with the configured admin email through Cloudflare Access.\n');
      const sources = {
        'setup/runner.mjs': ['Setup failed ['],
        'infra/config.ts': ['Invalid deployment config, account selection or stage; see docs/setup.md. Values redacted.'],
        'infra/attachment-guard.ts': ['Attachment storage is already provisioned. Keep attachments.provisioned=true; ', 'Attachment guard: cannot prove current Worker settings; deployment stopped.'],
        'cli/errors.mjs': ["attachments_disabled: 'attachments not enabled'", "registration_rejected: 'server config lacks supervisor-uploader client'"],
      };
      for (const [file, messages] of Object.entries(sources)) {
        const text = readFileSync(file, 'utf8');
        for (const message of messages) {
          expect(text, file).toContain(message);
          expect(guide).toContain(message.replace(/^(\w+): '(.*)'$/, '$1: $2'));
        }
      }
    });

    it('documents the setup defaults and an attachment config the schema accepts', () => {
      const discovery = { zoneId: account, zoneName: 'example.com', accessTeamDomain: 'team-example.cloudflareaccess.com', idp: 'onetimepin' };
      const generated = generateConfig('supervisor.example.com', 'admin@example.invalid', discovery, { repository: 'example-owner/supervisor' });
      const defaults = parse(structuredClone(generated));
      expect(defaults).toMatchObject({
        hostname: 'supervisor.example.com', stage: 'production', allowedIdps: ['onetimepin'],
        principals: [{ email: 'admin@example.invalid', capabilities: ['supervisor:read', 'supervisor:write'] }],
        mcpClients: [{ client: 'chatgpt', connectorCallbackPattern: true, callbackUris: [] }],
        updateCheck: { enabled: true, repository: 'example-owner/supervisor' },
        sessionDuration: '24h', oauthSessionDuration: '336h', oauthAccessTokenLifetime: '15m',
        attachments: { provisioned: false, enabled: false },
      });
      expect(Object.hasOwn(generated, 'attachments')).toBe(false);

      const fragment = JSON.parse(block('attachments-config'));
      expect(fragment.mcpClients[0]).toEqual(generated.mcpClients[0]);
      const enabled = parse({ ...structuredClone(generated), ...fragment });
      expect(enabled.attachments).toEqual({ provisioned: true, enabled: true });
      expect(enabled.mcpClients.map(client => client.client)).toEqual(['chatgpt', 'supervisor-uploader']);
      expect(() => parse({ ...structuredClone(generated), ...fragment, attachments: { enabled: true } }))
        .toThrow('Invalid deployment config, account selection or stage; see docs/setup.md. Values redacted.');
    });
  });

  describe('installation guide against the Worker', () => {
    const auds = { dashboard: ['guide-d'], mcp: ['guide-m'] };
    let keys, off, on, split;
    beforeAll(async () => {
      keys = await fixture();
      off = await runtime(keys.jwks, { audiences: { '127.0.0.1': auds }, extraBindings: { ATTACHMENTS_ENABLED: 'false' } });
      on = await runtime(keys.jwks, { audiences: { '127.0.0.1': auds }, extraBindings: { ATTACHMENTS_ENABLED: 'true' } });
      // Split mode assigns each host's single AUD to both route classes.
      split = await runtime(keys.jwks, { audiences: { '127.0.0.1': { dashboard: ['guide-s'], mcp: ['guide-s'] } }, extraBindings: { ATTACHMENTS_ENABLED: 'true' } });
      for (const mf of [off, on, split]) mf.base = await mf.ready;
    });
    afterAll(async () => { await Promise.all([off, on, split].map(mf => mf?.dispose())); });
    const rpc = async (mf, aud, body, path = '/mcp') => mf.dispatchFetch(new URL(path, mf.base), {
      method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
      headers: { 'Cf-Access-Jwt-Assertion': await keys.token({ aud }), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    });
    const tools = async (mf, aud) => (await (await rpc(mf, aud, { method: 'tools/list' })).json()).result.tools.map(tool => tool.name).sort();
    const call = async (mf, name, args, token) => {
      const response = await mf.dispatchFetch(new URL('/mcp', mf.base), {
        method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        headers: { 'Cf-Access-Jwt-Assertion': token ?? await keys.token({ aud: auds.mcp }), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      });
      const { result } = await response.json();
      return { isError: result.isError === true, value: JSON.parse(result.content[0].text) };
    };

    it('lists exactly the documented tools, adding attachment tools only on the single-host endpoint', async () => {
      const base = names('tools'), attachment = names('attachment-tools');
      expect(await tools(off, auds.mcp)).toEqual(base);
      expect(await tools(on, auds.mcp)).toEqual([...base, ...attachment].sort());
      expect(await tools(split, ['guide-s'])).toEqual(base);
    });

    it('answers the documented read-only verification call and rejects the wrong route class', async () => {
      const args = JSON.parse(guide.match(/read-only arguments:\n\n```json\n(.*)\n```/)[1]);
      expect(args).toEqual({ limit: 1 });
      expect(await call(off, 'list_records', args)).toEqual({ isError: false, value: [] });
      const wrongClass = await rpc(off, auds.dashboard, { method: 'tools/list' });
      expect(wrongClass.status).toBe(403);
      expect(await wrongClass.json()).toEqual({ error: 'forbidden' });
      const readOnly = await keys.token({ aud: auds.mcp, email: 'reader@example.invalid' });
      expect(await call(off, 'upsert_record', { id: 'install:denied', expectedRev: 0, patch: { name: 'Denied' } }, readOnly))
        .toEqual({ isError: true, value: { error: 'insufficient_scope' } });
    });

    it('runs the documented synthetic attachment smoke check through list and preview', async () => {
      const task = JSON.parse(guide.match(/```json\n\s*(\{"id":"install:attachment-smoke".*\})\n\s*```/)[1]);
      const created = await call(on, 'upsert_record', task);
      expect(created.isError).toBe(false);
      expect(created.value.rev).toBe(1);

      const format = block('smoke-file').match(/printf '([^']*)' > supervisor-smoke\.eml/)[1];
      const printed = spawnSync('printf', [format]);
      expect(printed.status).toBe(0);
      const bytes = printed.stdout;
      expect(bytes.toString('utf8')).not.toMatch(/\\r|\\n/);
      const upload = await call(on, 'upload_file', {
        taskId: task.id, name: 'supervisor-smoke.eml', contentType: 'message/rfc822', size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), idempotencyKey: randomUUID(), dataBase64: bytes.toString('base64'),
      });
      expect(upload.isError).toBe(false);
      expect(upload.value).toMatchObject({ file: { name: 'supervisor-smoke.eml', state: 'ready' }, taskIds: [task.id] });

      const listArgs = JSON.parse(guide.match(/```json\n\s*(\{"taskId":"install:attachment-smoke"\})\n\s*```/)[1]);
      const listed = await call(on, 'list_task_files', listArgs);
      expect(listed.value.files.map(file => [file.id, file.name])).toEqual([[upload.value.file.id, 'supervisor-smoke.eml']]);

      const dashboard = { headers: { 'Cf-Access-Jwt-Assertion': await keys.token({ aud: auds.dashboard }) } };
      const files = await (await on.dispatchFetch(new URL(`/api/tasks/${encodeURIComponent(task.id)}/files`, on.base), dashboard)).json();
      expect(files.files.map(file => [file.name, file.preview])).toEqual([['supervisor-smoke.eml', 'email']]);
      const preview = await on.dispatchFetch(new URL(`/api/tasks/${encodeURIComponent(task.id)}/files/${upload.value.file.id}/preview`, on.base), dashboard);
      expect(preview.status).toBe(200);
      const body = await preview.json();
      expect(body.headers.subject).toBe('Supervisor attachment smoke test');
      expect(body.body.text).toContain('Synthetic smoke test body.');
      expect(guide).toContain('subject *Supervisor attachment smoke test* and the synthetic body');
    });
  });
});
