import { cloudflareClient, listAll, resolveZone } from '../setup/cloudflare.mjs';
import type { DeploymentConfig } from './config';
import { supervisorScriptName } from './worker-name';

// No resources or provider invokes here. Always await this before constructing
// the graph: SST deploy uses Pulumi up without a protective preview.
export async function guardAttachments(config: DeploymentConfig, dependencies: Parameters<typeof cloudflareClient>[1] = {}) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error('Attachment guard requires CLOUDFLARE_API_TOKEN.');
  const get = cloudflareClient(token, dependencies);
  const hostname = 'hostname' in config ? config.hostname : config.dashboardHostname;
  await resolveZone(get, hostname, { account: config.accountId, zoneId: config.zoneId });
  const scriptName = supervisorScriptName();
  const prefix = `/accounts/${config.accountId}/workers`;
  const domains = await listAll(get, `${prefix}/domains?hostname=${encodeURIComponent(hostname)}`);
  if (domains.some(domain => !domain || domain.hostname !== hostname || typeof domain.service !== 'string' || domain.service !== scriptName || domain.environment !== 'production') || domains.length > 1) {
    throw new Error('Attachment guard: custom domain does not identify the configured Worker.');
  }
  let settings;
  try { settings = (await get(`${prefix}/scripts/${encodeURIComponent(scriptName)}/settings`)).result; }
  catch (error) {
    // 10007 is not a publicly proven contract for this endpoint. Require a
    // structured CF 404 AND independent zone/account identity AND no domain.
    const failure = error as { status?: number; errorShape?: boolean };
    if (failure.status === 404 && failure.errorShape === true && domains.length === 0) return { accountId: config.accountId, scriptName, bound: false };
    throw new Error('Attachment guard: cannot prove current Worker settings; deployment stopped.');
  }
  if (!settings || !Array.isArray(settings.bindings) || settings.bindings.some((binding: unknown) => !binding || typeof (binding as { name?: unknown }).name !== 'string' || typeof (binding as { type?: unknown }).type !== 'string')) {
    throw new Error('Attachment guard: invalid Worker bindings response.');
  }
  const bound = settings.bindings.some((binding: { name: string; type: string }) => binding.name === 'ATTACHMENTS' && binding.type === 'r2_bucket');
  if (bound && !config.attachments.provisioned) {
    throw new Error('Attachment storage is already provisioned. Keep attachments.provisioned=true; see the explicit two-step deprovision procedure in docs/setup.md.');
  }
  return { accountId: config.accountId, scriptName, bound };
}
