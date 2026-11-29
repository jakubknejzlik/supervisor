import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// A real SST deploy, but only local dynamic resources and a file backend. Never
// inherit cloud credentials. The production guard's HTTP is injected, not sent.
export function attachmentOfflineProof(root = process.cwd()) {
  root = resolve(root);
  mkdirSync(join(root, '.local'), { recursive: true });
  const dir = mkdtempSync(join(root, '.local/s6-proof-'));
  const home = join(dir, 'home'); mkdirSync(home);
  mkdirSync(join(dir, '.sst'));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  symlinkSync(join(root, '.sst/platform'), join(dir, '.sst/platform'), 'dir');
  // Reuse installed tool binaries only; all state/config remains isolated.
  const toolSuffix = process.platform === 'darwin' ? 'Library/Application Support/sst' : '.config/sst';
  const installedBin = join(homedir(), toolSuffix, 'bin');
  if (existsSync(join(installedBin, 'pulumi'))) {
    mkdirSync(join(home, toolSuffix), { recursive: true });
    symlinkSync(installedBin, join(home, toolSuffix, 'bin'), 'dir');
  }
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  const guard = JSON.stringify(join(root, 'infra/attachment-guard.ts'));
  writeFileSync(join(dir, 'sst.config.ts'), `export default $config({
  app() { return { name: 'attachment-proof', home: 'local', providers: {} }; },
  async run() {
    const provisioned = process.env.FIXTURE_PROVISIONED === 'true';
    const { guardAttachments } = await import(${guard});
    globalThis.fetch = async () => { throw new Error('External HTTP forbidden'); };
    if (process.env.FIXTURE_CONTROL !== 'true') await guardAttachments({
      accountId: '0'.repeat(32), zoneId: '1'.repeat(32), hostname: 'work.example.invalid', attachments: { provisioned },
    } as any, { fetch: async (url, init) => {
      if ((init?.method ?? 'GET') !== 'GET') throw new Error('Only GET permitted');
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/zones')) return Response.json({ success: true, result: parsed.searchParams.get('name') === 'example.invalid' ? [{ id: '1'.repeat(32), name: 'example.invalid', status: 'active', account: { id: '0'.repeat(32) } }] : [] });
      if (parsed.pathname.endsWith('/workers/domains')) return Response.json({ success: true, result: [] });
      if (parsed.pathname.endsWith('/workers/scripts/attachment-proof-fixture-supervisorscript/settings')) return Response.json({ success: true, result: { bindings: process.env.FIXTURE_BOUND === 'true' ? [{ name: 'ATTACHMENTS', type: 'r2_bucket' }] : [] } });
      throw new Error('Unexpected mocked endpoint');
    } });
    const pulumi = await import('./.sst/platform/node_modules/@pulumi/pulumi/index.js');
    class Provider {
      async create(inputs) { return { id: 'synthetic-' + inputs.kind, outs: inputs }; }
      async diff(_id, olds, news) { return { changes: olds.reference !== news.reference }; }
      async update(_id, _olds, news) { return { outs: news }; }
    }
    class Resource extends pulumi.dynamic.Resource {
      constructor(name, props, opts) { super(new Provider(), name, props, opts); }
    }
    const bucket = provisioned ? new Resource('bucket', { kind: 'bucket' }, { protect: true, retainOnDelete: true }) : undefined;
    const worker = new Resource('worker', { kind: 'worker', reference: bucket ? bucket.id : 'unbound' });
    return { reference: worker.reference };
  }
});\n`);
  const env = { PATH: process.env.PATH, HOME: home, USER: 'fixture', XDG_CONFIG_HOME: join(home, '.config'),
    SST_TELEMETRY_DISABLED: '1', CI: 'true', PULUMI_SKIP_UPDATE_CHECK: 'true',
    PULUMI_DISABLE_AUTOMATIC_PLUGIN_ACQUISITION: 'true', PULUMI_CONFIG_PASSPHRASE: 'synthetic-offline-fixture',
    CLOUDFLARE_API_TOKEN: 'synthetic-offline-fixture', PULUMI_BACKEND_URL: `file://${dir}/backend` };
  const sst = join(root, 'node_modules/.bin/sst');
  function command(label, args, settings = {}) {
    const result = spawnSync(sst, [...args, '--stage', 'fixture'], { cwd: dir, env: { ...env, ...settings }, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    writeFileSync(join(dir, `${label}.log`), (result.stdout ?? '') + (result.stderr ?? ''));
    for (const name of ['sst', 'pulumi', 'pulumi.err']) {
      const log = join(dir, '.sst/log', `${name}.log`);
      if (existsSync(log)) writeFileSync(join(dir, `${label}-${name}.log`), readFileSync(log));
    }
    if (result.error) throw result.error;
    return { code: result.status, output: (result.stdout ?? '') + (result.stderr ?? '') };
  }
  function state(label) {
    const result = command(label, ['state', 'export']);
    assert.equal(result.code, 0, result.output);
    const parsed = JSON.parse(result.output);
    writeFileSync(join(dir, `${label}.json`), JSON.stringify(parsed, null, 2) + '\n');
    return parsed;
  }
  const resources = state => state.latest.resources;
  const workerReference = state => resources(state).find(r => r.id === 'synthetic-worker').outputs.reference;
  const create = command('create', ['deploy'], { FIXTURE_PROVISIONED: 'true' });
  assert.equal(create.code, 0, create.output);
  const before = state('before');
  const bucket = resources(before).find(r => r.id === 'synthetic-bucket');
  assert.equal(bucket.protect, true); assert.equal(bucket.retainOnDelete, true);
  const unsafeDiff = command('control-diff', ['diff'], { FIXTURE_CONTROL: 'true', FIXTURE_PROVISIONED: 'false' });
  assert.notEqual(unsafeDiff.code, 0); assert.match(unsafeDiff.output, /protect/i);
  assert.deepEqual(resources(state('after-diff')), resources(before));
  const unsafeDeploy = command('control-deploy', ['deploy'], { FIXTURE_CONTROL: 'true', FIXTURE_PROVISIONED: 'false' });
  assert.notEqual(unsafeDeploy.code, 0); assert.match(unsafeDeploy.output, /protect/i);
  const partial = state('partial');
  assert.equal(workerReference(partial), 'unbound');
  assert.equal(resources(partial).find(r => r.id === 'synthetic-bucket').protect, true);
  const restore = command('restore', ['deploy'], { FIXTURE_PROVISIONED: 'true', FIXTURE_BOUND: 'false' });
  assert.equal(restore.code, 0, restore.output);
  const beforeGuard = state('before-guard');
  const guarded = command('guarded-deploy', ['deploy'], { FIXTURE_PROVISIONED: 'false', FIXTURE_BOUND: 'true' });
  assert.notEqual(guarded.code, 0); assert.match(guarded.output, /two-step deprovision/);
  const afterGuard = state('after-guard');
  assert.deepEqual(resources(afterGuard), resources(beforeGuard));
  assert.equal(workerReference(afterGuard), 'synthetic-bucket');
  assert.deepEqual(afterGuard.latest.pending_operations, beforeGuard.latest.pending_operations);
  const backendLog = readFileSync(join(dir, 'after-guard-sst.log'), 'utf8');
  assert.ok(backendLog.includes(`${dir}/.sst/pulumi/`) && backendLog.includes('/.pulumi/stacks/attachment-proof/fixture.json'));
  // SST removes its temporary file backend after saving the local-home state.
  // Failed Up changes export manifest/encryption metadata, but no resource.

  const pulumiBin = join(home, toolSuffix, 'bin/pulumi');
  const pulumiVersion = spawnSync(pulumiBin, ['version'], { env, encoding: 'utf8' }).stdout.trim();
  const sstVersion = spawnSync(sst, ['version'], { env, encoding: 'utf8' }).stdout.trim();
  assert.equal(sstVersion, 'sst 4.17.1'); assert.equal(pulumiVersion, 'v3.215.0');
  const report = { directory: dir, sstVersion, pulumiVersion,
    platformSdk: JSON.parse(readFileSync(join(root, '.sst/platform/package.json'))).dependencies['@pulumi/pulumi'],
    repositorySdk: JSON.parse(readFileSync(join(root, 'package.json'))).devDependencies['@pulumi/pulumi'],
    codes: { create: create.code, controlDiff: unsafeDiff.code, controlDeploy: unsafeDeploy.code, restore: restore.code, guardedDeploy: guarded.code },
    controlWorkerReference: workerReference(partial), guardedWorkerReference: workerReference(afterGuard),
    resourceStateIdenticalAfterGuard: true, changedExportMetadata: Object.keys(beforeGuard.latest).filter(key => JSON.stringify(beforeGuard.latest[key]) !== JSON.stringify(afterGuard.latest[key])), fullExportIdenticalAfterGuard: JSON.stringify(beforeGuard) === JSON.stringify(afterGuard) };
  writeFileSync(join(dir, 'proof.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(attachmentOfflineProof(), null, 2));
