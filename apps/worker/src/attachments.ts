import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Identity } from '@supervisor/core/schema';
import { attachArguments, unlinkArguments, listFilesArguments, uploadArguments, type SupervisorStore, type UploadArguments, type UploadReservation } from './store';

export type AttachmentEnv = { ATTACHMENTS_ENABLED?: string; ATTACHMENTS?: R2Bucket };
export type AttachmentStore = Pick<SupervisorStore, 'reserveUpload' | 'replaceUpload' | 'publishUpload' | 'statusByObjectKey' | 'downloadFile'>;
export type AttachmentIO = { store: AttachmentStore; bucket: R2Bucket };
export const MAX_FILE_BYTES = 2_097_152;
export const uploadSchema = uploadArguments.extend({ dataBase64: z.string() }).strict();
export const uploadOutputSchema = z.object({
  file: z.object({
    id: z.string(), name: z.string(), contentType: z.string(), classification: z.enum(['download', 'png', 'jpeg', 'webp', 'eml']),
    size: z.number(), sha256: z.string(), state: z.enum(['ready', 'tombstoned', 'deleting', 'deleted']),
    creator: z.object({ issuer: z.string(), sub: z.string() }), createdAt: z.string(),
  }), taskIds: z.array(z.string()), version: z.number(), operationId: z.string(),
});
export const toolError = (error: string, extra: Record<string, unknown> = {}) => ({
  isError: true as const, content: [{ type: 'text' as const, text: JSON.stringify({ error, ...extra }) }],
});
const success = (receipt: Record<string, unknown>) => ({
  structuredContent: receipt, content: [{ type: 'text' as const, text: JSON.stringify(receipt) }],
});
export const attachmentLinkSchemas = { attach_file: attachArguments, unlink_file: unlinkArguments, list_task_files: listFilesArguments };
export function attachmentLinkCall(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const call = value as { method?: unknown; params?: { name?: unknown; arguments?: unknown }; id?: unknown };
  const name = call.params?.name;
  if (call.method === 'tools/call' && typeof name === 'string' && Object.hasOwn(attachmentLinkSchemas, name)) {
    return { name: name as keyof typeof attachmentLinkSchemas, args: call.params?.arguments, id: call.id };
  }
}
export function registerAttachmentLinks(server: McpServer, store: Pick<SupervisorStore, 'linkFile' | 'unlinkFile' | 'listTaskFiles'>, identity: Identity) {
  const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool('attach_file', {
    description: 'Link an existing private file to tasks; requires supervisor:write.',
    inputSchema: attachArguments, outputSchema: uploadOutputSchema.omit({ operationId: true }), annotations,
  }, async args => {
    const result = await store.linkFile(args, identity);
    if (result.outcome !== 'committed') return toolError(result.error);
    const { file, taskIds, version } = result.receipt;
    return success({ file, taskIds, version });
  });
  server.registerTool('unlink_file', {
    description: 'Remove one task/file association; requires supervisor:write.',
    inputSchema: unlinkArguments,
    outputSchema: z.object({ fileId: z.string(), taskId: z.string(), removed: z.boolean(), version: z.number() }), annotations,
  }, async args => {
    const result = await store.unlinkFile(args, identity);
    if (result.outcome !== 'committed') return toolError(result.error);
    return success({ fileId: args.fileId, taskId: args.taskId, removed: result.receipt.removed!, version: result.receipt.version });
  });
  server.registerTool('list_task_files', {
    description: 'List ready files currently linked to a task; requires supervisor:read.',
    inputSchema: listFilesArguments,
    outputSchema: z.object({ files: z.array(uploadOutputSchema.shape.file), nextCursor: z.string().nullable(), version: z.number() }),
    annotations: { ...annotations, readOnlyHint: true },
  }, async args => {
    const result = await store.listTaskFiles(args, identity);
    if (result.outcome !== 'listed') return toolError(result.error);
    const { files, nextCursor, version } = result;
    return success({ files, nextCursor, version });
  });
}
export function isUpload(value: unknown): value is { params: { arguments?: unknown }; id?: unknown } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const call = value as { method?: unknown; params?: { name?: unknown } };
  return call.method === 'tools/call' && call.params?.name === 'upload_file';
}
// Root mounts require disjoint dashboard/MCP audiences. A configured dashboard
// prefix can omit MCP; its attachment reads still use the dashboard assertion.
// Ordinary routes continue using the existing authenticate() contract.
export function attachmentsAvailable(request: Request, env: AttachmentEnv & { ACCESS_AUDS: string }, dashboardOnly = false): boolean {
  if (env.ATTACHMENTS_ENABLED !== 'true' || !env.ATTACHMENTS) return false;
  try {
    const host = JSON.parse(env.ACCESS_AUDS)[new URL(request.url).hostname];
    const m = host?.mcp, d = host?.dashboard;
    if (dashboardOnly && m === undefined) return Array.isArray(d) && d.length > 0 && d.every(a => typeof a === 'string' && a.length > 0);
    return Array.isArray(m) && m.length > 0 && Array.isArray(d) && d.length > 0
      && [...m, ...d].every(a => typeof a === 'string' && a.length > 0) && !m.some(a => d.includes(a));
  } catch { return false; }
}
export type ValidatedUpload = { metadata: UploadArguments; bytes: Uint8Array };
type Validation = { value: ValidatedUpload } | { error: 'invalid_arguments' | 'content_mismatch'; status: 200 } | { error: 'invalid_arguments'; status: 413 };
export async function validateUpload(raw: unknown): Promise<Validation> {
  const declared = raw && typeof raw === 'object' ? (raw as { size?: unknown }).size : undefined;
  if (typeof declared === 'number' && declared > MAX_FILE_BYTES) return { error: 'invalid_arguments', status: 413 };
  const parsed = uploadSchema.safeParse(raw);
  if (!parsed.success) return { error: 'invalid_arguments', status: 200 };
  const { dataBase64, ...metadata } = parsed.data;
  // Canonical alphabet, padding and pad bits; no whitespace or alternate alphabet.
  if (!dataBase64.length || dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) return { error: 'invalid_arguments', status: 200 };
  const decodedSize = dataBase64.length / 4 * 3 - (dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0);
  if (decodedSize > MAX_FILE_BYTES) return { error: 'invalid_arguments', status: 413 };
  let decoded: string;
  try { decoded = atob(dataBase64); } catch { return { error: 'invalid_arguments', status: 200 }; }
  if (btoa(decoded) !== dataBase64) return { error: 'invalid_arguments', status: 200 };
  const bytes = Uint8Array.from(decoded, c => c.charCodeAt(0));
  if (bytes.length !== metadata.size) return { error: 'content_mismatch', status: 200 };
  const hash = hex(await crypto.subtle.digest('SHA-256', bytes));
  if (hash !== metadata.sha256) return { error: 'content_mismatch', status: 200 };
  return { value: { metadata, bytes } };
}
function hex(value: ArrayBuffer): string { return Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, '0')).join(''); }
function matches(object: R2Object | null, input: Pick<UploadArguments, 'size' | 'sha256'>): boolean {
  return object !== null && object.size === input.size && object.checksums.sha256 !== undefined && hex(object.checksums.sha256) === input.sha256;
}
const pending = (r?: UploadReservation) => toolError('upload_pending', { retryable: true, ...(r ? { operationId: r.operationId, fileId: r.fileId } : {}) });
export async function transferUpload(input: ValidatedUpload, identity: Identity, { store, bucket }: AttachmentIO) {
  let reserved;
  try { reserved = await store.reserveUpload(input.metadata, identity); }
  catch { return pending(); }
  if (reserved.outcome === 'committed') return success(reserved.receipt);
  if (reserved.outcome !== 'reserved') return toolError(reserved.error, 'retryAfter' in reserved ? { retryAfter: reserved.retryAfter } : {});
  let r = reserved.reservation;
  // An active replay is never permission for another content write.
  if (reserved.leaseState === 'in_progress') return pending(r);
  try {
    const existing = reserved.verifyExistingObject ? await bucket.head(r.objectKey) : null;
    let replace = false;
    if (existing && !matches(existing, input.metadata)) {
      const replacement = await store.replaceUpload(r, identity);
      if (replacement.outcome !== 'reserved') return replacement.outcome === 'committed' ? success(replacement.receipt) : toolError(replacement.error);
      r = replacement.reservation;
      replace = true;
    }
    if (!existing || replace) {
      const created = await bucket.put(r.objectKey, input.bytes, {
        sha256: input.metadata.sha256, onlyIf: { etagDoesNotMatch: '*' },
      });
      // A delayed old holder may have won after our HEAD. Never overwrite it.
      if (!matches(created ?? await bucket.head(r.objectKey), input.metadata)) return pending(r);
    }
  } catch { return pending(r); } // PUT failure/ack loss cannot authorize deletion or publish.
  const reconcile = async () => {
    // Reconcile only through authoritative actor/operation/generation-bound SQL.
    try {
      const status = await store.statusByObjectKey({ objectKey: r.objectKey, operationId: r.operationId, generation: r.generation }, identity);
      if (status.outcome === 'known' && status.operationStatus === 'committed' && status.receipt) return success(status.receipt);
    } catch { /* Unknown is not absent, and neither grants deletion authority. */ }
    return pending(r);
  };
  let published;
  try {
    published = await store.publishUpload({ reservation: r, verified: {
      size: input.metadata.size, sha256: input.metadata.sha256, contentType: input.metadata.contentType, classification: 'download',
    } }, identity);
  } catch { return reconcile(); }
  if (published.outcome === 'committed') return success(published.receipt);
  if (published.outcome === 'unknown') return reconcile();
  if (published.outcome === 'rejected' && published.objectDisposition === 'delete_reserved'
    && published.objectKey === r.objectKey && published.generation === r.generation && published.fence === r.fence) {
    try { await bucket.delete(r.objectKey); } catch { /* Durable rejected inventory remains for slice 4. */ }
  }
  return toolError(published.error);
}
export async function downloadAttachment(taskId: string, fileId: string, identity: Identity, { store, bucket }: AttachmentIO): Promise<Response> {
  const safeHeaders = {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; sandbox; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  };
  try {
    const result = await store.downloadFile({ taskId, fileId }, identity);
    if (result.outcome !== 'ready') return Response.json({ error: result.error }, { status: result.error === 'insufficient_scope' ? 403 : 404, headers: safeHeaders });
    const object = await bucket.get(result.objectKey);
    if (!matches(object, result.file)) return Response.json({ error: 'content_unavailable' }, { status: 503, headers: safeHeaders });
    // All content remains download-only until preview qualification in slice 5.
    const filename = encodeURIComponent(result.file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return new Response(object!.body, { headers: {
      ...safeHeaders, 'Content-Type': 'application/octet-stream', 'Content-Length': String(result.file.size),
      'Content-Disposition': `attachment; filename="attachment"; filename*=UTF-8''${filename}`,
      'X-Content-SHA256': result.file.sha256,
    } });
  } catch { return Response.json({ error: 'attachments_unavailable' }, { status: 503, headers: safeHeaders }); }
}
