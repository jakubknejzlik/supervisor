import { cp, mkdir, readFile, readdir, writeFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const configName = 'deploy.config.json';
export const receiptName = '.supervisor-project.json';
export const configDigest = config => createHash('sha256').update(JSON.stringify(config)).digest('hex');
export async function readProject(dir) {
  try {
    const config = JSON.parse(await readFile(join(dir, configName), 'utf8'));
    const receipt = JSON.parse(await readFile(join(dir, receiptName), 'utf8'));
    if (receipt.schema !== 1 || receipt.configDigest !== configDigest(config)) throw new Error();
    return { config, receipt };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Local project config or receipt changed; restore the matching private files before rerunning setup.');
  }
}
export function generateConfig(hostname, email, discovery, manifest, stage = 'production') {
  return {
    appName: 'supervisor', stage, hostname,
    zoneId: discovery.zoneId, zoneName: discovery.zoneName, accessTeamDomain: discovery.accessTeamDomain,
    principals: [{ email, capabilities: ['supervisor:read', 'supervisor:write'] }],
    allowedIdps: [discovery.idp], mcpClients: [{ client: 'chatgpt', connectorCallbackPattern: true }],
    updateCheck: { repository: manifest.repository },
  };
}
export async function createProject(dir, root, config, accountId, manifest) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await readdir(dir)).some(entry => entry !== '.local')) throw new Error('Project directory must be empty or contain an existing setup project.');
  // Copy only audited source, never an npm cache's node_modules or operator files.
  const boundary = JSON.parse(await readFile(new URL('scripts/export-boundary.json', root), 'utf8'));
  for (const path of new Set(boundary.files.filter(file => file.pending !== true).map(file => file.to))) {
    if (path === '.gitignore') continue; // npm excludes this file even in an allowlist.
    await mkdir(resolve(dir, path, '..'), { recursive: true });
    await cp(join(fileURLToPath(root), path), join(dir, path), { recursive: false, errorOnExist: true, force: false });
  }
  await writeFile(join(dir, '.gitignore'), 'node_modules/\n.sst/\n.local/\ndist/\napps/worker/src/generated/\ndeploy.config.json\n.supervisor-project.json\n.supervisor-project.*.pending\n.env*\n');
  await writeFile(join(dir, 'release-manifest.json'), JSON.stringify(manifest) + '\n');
  await writeFile(join(dir, configName), JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const receipt = { schema: 1, accountId, configDigest: configDigest(config), records: [] };
  await saveReceipt(dir, receipt);
  return receipt;
}
export async function saveReceipt(dir, receipt) {
  const pending = join(dir, receiptName + '.' + randomUUID() + '.pending');
  try {
    await writeFile(pending, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(pending, join(dir, receiptName));
  } finally { await unlink(pending).catch(() => {}); }
}

export const manualRecovery = 'Ownership is not unambiguous; setup stopped without changing DNS. Follow docs/setup.md#manual-recovery-after-a-partial-deploy for a verified own deployment.';
// State and live routing must agree. Names alone or a DNS placeholder are never proof.
export async function proveDeployment({ config, accountId, zoneId, records, get, exportState }) {
  try {
    if (config.zoneId !== zoneId || !Array.isArray(records) || records.length !== 1 ||
        records[0].name !== config.hostname || !records[0].id || records[0].type !== 'AAAA' ||
        records[0].content !== '100::' || records[0].proxied !== true) throw new Error();
    const state = JSON.parse(await exportState());
    // SST 4.17.1 `sst state export` emits { stack: '<org>/<app>/<stage>', latest: { manifest, resources, ... } }.
    const stack = typeof state.stack === 'string' ? state.stack.split('/') : [];
    if (stack.length !== 3 || stack[1] !== config.appName || stack[2] !== config.stage || 'deployment' in state ||
        !Array.isArray(state.latest?.resources) || state.latest.pending_operations?.length) throw new Error();
    const prefix = `urn:pulumi:${config.stage}::${config.appName}::`;
    const resources = state.latest.resources;
    const scriptType = 'cloudflare:index/workersScript:WorkersScript';
    const domainType = 'cloudflare:index/workersCustomDomain:WorkersCustomDomain';
    const scripts = resources.filter(resource => resource.type === scriptType);
    const domains = resources.filter(resource => resource.type === domainType);
    if (scripts.length !== 1 || domains.length !== 1) throw new Error();
    const script = scripts[0], domain = domains[0];
    if (script.urn !== `${prefix}sst:cloudflare:Worker$${scriptType}::SupervisorScript` ||
        domain.urn !== `${prefix}${domainType}::DashboardDomain` ||
        [script, domain].some(resource => !resource.id || resource.delete || resource.pendingReplacement || resource.external || resource.custom !== true) ||
        !script.outputs?.scriptName || script.inputs?.accountId !== accountId || script.outputs?.accountId !== accountId) throw new Error();
    for (const values of [domain.inputs, domain.outputs]) {
      if (values?.accountId !== accountId || values.zoneId !== zoneId || values.hostname !== config.hostname ||
          values.service !== script.outputs.scriptName || values.environment !== 'production') throw new Error();
    }
    const live = (await get(`/accounts/${accountId}/workers/domains/${encodeURIComponent(domain.id)}`)).result;
    if (live?.id !== domain.id || live.hostname !== config.hostname || live.zone_id !== zoneId ||
        live.service !== script.outputs.scriptName || live.environment !== 'production') throw new Error();
  } catch (error) { if (error.setupFailure) throw error; throw new Error(manualRecovery); }
}

export function requireCreateOnlyPlan(raw) {
  let plan;
  try { plan = JSON.parse(raw); } catch { throw new Error('Cannot verify create-only SST plan; setup stopped.'); }
  // SST 4.17.1 diff --json emits StepEventMetadata[], omitting same operations.
  if (!Array.isArray(plan) || !plan.length || plan.some(step => step.op !== 'create' || typeof step.urn !== 'string')) {
    throw new Error('First deployment requires only Created resources on a clean stage; setup stopped. Review docs/setup.md#manual-recovery-after-a-partial-deploy.');
  }
}
