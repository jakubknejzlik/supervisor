import { basePath, stripBasePath, dashboardHtml } from './base-path';
import { negotiateLocale, translate, displayTimezone } from '@supervisor/core/i18n';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { readRequestBody } from '@modelcontextprotocol/sdk/server/requestBody.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import type { JWTVerifyGetKey } from 'jose';
import { authenticate, mcpDisabled, AuthError, type AuthEnv } from './auth';
import { z } from 'zod';
import { schemas, isWrite, type Identity, type RecordValue, type Tool } from '@supervisor/core/schema';
import { SupervisorStore, type StoreEnv } from './store';
import { previewAttachment, previewKind } from './previews';
import { dashboardData } from './dashboard';
import assets from './generated/assets';
import { build } from './build';
import { releaseNotice, type UpdateEnv } from './releases';
import { attachmentLinkCall, attachmentLinkSchemas, registerAttachmentLinks, attachmentsAvailable, downloadAttachment, isUpload, validateUpload, transferUpload, toolError, uploadSchema, uploadOutputSchema, type AttachmentEnv, type AttachmentIO, type ValidatedUpload } from './attachments';
export { SupervisorStore };
export type Env = AuthEnv & StoreEnv & UpdateEnv & AttachmentEnv & { STORE: DurableObjectNamespace<SupervisorStore>; DISPLAY_TIMEZONE?: string; BASE_PATHS?: string };
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };

export function createWorker(testKey?: JWTVerifyGetKey, attachmentIO?: (io: AttachmentIO) => AttachmentIO): ExportedHandler<Env> {
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      let base;
      try { base = basePath(url.hostname, env.BASE_PATHS); }
      catch { return new Response(null, { status: 500, headers }); }
      const path = stripBasePath(url.pathname, base);
      if (path === null || (base && path.startsWith('/mcp'))) return new Response(null, { status: 404, headers });
      if (path !== url.pathname) {
        url.pathname = path;
        request = new Request(url, request) as typeof request;
      }
      const store = env.STORE.get(env.STORE.idFromName('supervisor-store-v1'));
      let identity;
      try {
        if (url.pathname === '/mcp' && mcpDisabled(url.hostname, env)) return new Response(null, { status: 404, headers });
        identity = await authenticate(request, env, testKey);
      }
      catch (e) { return Response.json({ error: 'forbidden' }, { status: e instanceof AuthError ? e.status : 403, headers }); }
      const locale = negotiateLocale(request.headers.get('Accept-Language'));
      // Access owns discovery. Never serve metadata or an asset at these paths.
      if (url.pathname.startsWith('/.well-known/')) return new Response(null, { status: 404, headers });
      // No OAuth routes or WWW-Authenticate here: Cloudflare Access owns both.
      if (url.pathname === '/api/ws') {
        if (!identity.capabilities.includes('supervisor:read')) return Response.json({ error: 'insufficient_scope' }, { status: 403, headers });
        return store.fetch(request);
      }
      if (url.pathname === '/api/release.json') {
        if (!identity.capabilities.includes('supervisor:read')) return Response.json({ error: 'insufficient_scope' }, { status: 403, headers });
        if (request.method !== 'GET') return new Response(null, { status: 405, headers });
        return Response.json(await releaseNotice(build.version, env, ctx), { headers });
      }
      const attachments = attachmentsAvailable(request, env, Boolean(base));
      if (url.pathname === '/api/data.json') {
        if (!identity.capabilities.includes('supervisor:read')) return Response.json({ error: 'insufficient_scope' }, { status: 403, headers });
        if (request.method !== 'GET') return new Response(null, { status: 405, headers });
        return Response.json(dashboardData(await store.dashboard(), identity, locale, displayTimezone(env.DISPLAY_TIMEZONE), attachments), { headers });
      }
      const tagRoute = /^\/api\/tasks\/([^/]+)\/tags$/.exec(url.pathname);
      if (tagRoute) return editTags(request, url, tagRoute[1], identity, store);
      const sourceRoute = /^\/api\/sources(?:\/([^/]+))?$/.exec(url.pathname);
      if (sourceRoute) return manageSource(request, url, sourceRoute[1], identity, store);
      const io = () => {
        const bindings = { store, bucket: env.ATTACHMENTS! };
        return attachmentIO ? attachmentIO(bindings) : bindings;
      };
      const files = /^\/api\/tasks\/([^/]+)\/files$/.exec(url.pathname);
      const preview = /^\/api\/tasks\/([^/]+)\/files\/([^/]+)\/preview$/.exec(url.pathname);
      if ((files || preview) && attachments) {
        if (!identity.capabilities.includes('supervisor:read')) return Response.json({ error: 'insufficient_scope' }, { status: 403, headers });
        if (request.method !== 'GET') return new Response(null, { status: 405, headers });
        try {
          if (preview) return await previewAttachment(decodeURIComponent(preview[1]), decodeURIComponent(preview[2]), identity, io());
          const result = await store.listTaskFiles({ taskId: decodeURIComponent(files![1]), ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}) }, identity);
          if (result.outcome !== 'listed') return Response.json({ error: result.error }, { status: result.error === 'invalid_arguments' ? 400 : result.error === 'insufficient_scope' ? 403 : 404, headers });
          return Response.json({ files: result.files.map(f => ({ fileId: f.id, name: f.name, mediaType: f.contentType, size: f.size, sha256: f.sha256, createdAt: f.createdAt, preview: previewKind(f) })), nextCursor: result.nextCursor, version: result.version }, { headers });
        } catch { return Response.json({ error: 'invalid_arguments' }, { status: 400, headers }); }
      }
      const download = /^\/api\/tasks\/([^/]+)\/files\/([^/]+)\/download$/.exec(url.pathname);
      if (download && attachments) {
        if (!identity.capabilities.includes('supervisor:read')) return Response.json({ error: 'insufficient_scope' }, { status: 403, headers });
        if (request.method !== 'GET') return new Response(null, { status: 405, headers });
        try { return await downloadAttachment(decodeURIComponent(download[1]), decodeURIComponent(download[2]), identity, io()); }
        catch { return Response.json({ error: 'invalid_arguments' }, { status: 400, headers }); }
      }
      if (url.pathname === '/mcp') {
        const server = new McpServer({ name: 'supervisor-live', version: build.version });
        for (const name of Object.keys(schemas) as Tool[]) {
          server.registerTool(name, {
            description: `${name}: requires ${isWrite(name) ? 'supervisor:write' : 'supervisor:read'} application capability.${name === 'delete_record' ? ' Permanently removes the record; remove all task relationships and unlink attachments first; live upload reservations block deletion.' : ''}${name === 'upsert_record' ? ' Optional patch.dueDate: real calendar date YYYY-MM-DD; null clears it; omission preserves it.' : ''}${name === 'list_records' ? ' Optional sourceId lists the tasks linked to one registry source by upsert_record.patch.sourceId, also for a disabled or deleted source; withoutSource: true lists tasks without a registry link, including legacy tasks created before the registry. Both include open and completed tasks, combine with prefix and category before limit, and cannot be sent together. open: true omits records whose state is done; waitingOnYou: true keeps only records whose requestedFrom names the authenticated caller, by the dashboard rule (done, paused, deferred and backlog suppress requests; free text is never used); updatedSince (ISO 8601 instant with offset) keeps records updated at or after it. Use open and waitingOnYou instead of reading the whole store. All filters combine before limit and keep ID order. Read-only: no link is resolved, added or rewritten.' : ''}${name === 'list_supervision_items' ? ' Read-only, paginated list of open records needing supervisory action with IDs, revisions, owners, reasons and times; fetch details with get_record. Never sends reminders.' : ''}${name === 'list_sources' ? ' Read-only central source registry: one row per Slack workspace, email account, Jira instance or other inbox. By default lists only enabled sources that are due: each source has checkIntervalMinutes (0 = every check) and is due once that interval has elapsed since its last attempt (nextCheckAt). A check scans exactly the default list and records nothing for skipped sources. includeNotDue adds enabled sources not yet due; includeDisabled adds disabled sources, which a check always skips. checkMode handoff means the check never scans the source itself: it calls start_source_handoff and delivers that handoff to the webhook of the agent that can read it; a source with an outstanding handoff is not due until the handoff is answered or its answerBy passes. Optional per-source hints are operator retrieval guidance only: read them before querying that source; they never grant permissions, run code, change cadence, relax required coverage or allow external writes.' : ''}${name === 'record_source_check' ? ' Records one check attempt for a registry source: success, or incomplete/failed with a safe reason category and optional short note (no logs, error bodies, secrets, addresses or message content). Only success moves lastCompleteSuccessAt and the checkpoint. A deleted source is rejected and never recreated. The agent answering a handoff sends its handoffId: one attempt per handoff, a repeated identical return is acknowledged without another attempt. A handoff source rejects direct results (handoff_required), and any source rejects them while a handoff is outstanding (handoff_outstanding). An attempt never changes tasks: a source item that disappeared (for example a removed pin or an archived message) does not complete, close or change its linked task; mention it in the note at most and make any task change an explicit upsert_record. A result based on search instead of a complete listing of the items is incomplete, never success.' : ''}${name === 'start_source_handoff' ? ' Starts the webhook handoff of one due source whose checkMode is handoff, instead of scanning it. Returns created: true with a new handoff (id, startedAt, answerBy) to deliver once; while one is outstanding it returns that handoff with created: false and nothing must be sent again; a source that is not due gets handoff: null. An unanswered handoff past answerBy is first recorded as a failed attempt (reason timeout). Never sends anything itself.' : ''}${name === 'create_source' ? ' Adds one source to the central registry, the same registry and validation as dashboard Settings. key is the stable identity of the inbox in its own system (for example a Slack team ID, Jira site host or mailbox address), unique per type; names may repeat. A repeated or concurrent create with the same type and key adds no second row: it returns the existing source unchanged with created: false. Read the result back with list_sources (includeDisabled and includeNotDue). Never put tokens, credentials or secrets in a source.' : ''}${name === 'update_source' ? ' Edits one registry source: enabled (disable or re-enable), hints (null clears), checkIntervalMinutes, checkMode, or key (only on a source without one). expectedRev is the source rev you read; when the source changed since, nothing is applied and source_conflict is returned, so read it again and redo the edit. ID, check history, last attempt, last complete success, checkpoint and task links are kept. Never deletes a source.' : ''}${name === 'match_request' ? ' Read-only lookup to run before creating a task from a scanned request such as an email, a Slack message or a meeting-note action. Send the source type, the account or workspace, and the verified item ID (with action for one action of a thread or meeting), the thread, or both. It compares them with the origin of every open and completed task (upsert_record.patch.origin: type, name, account, thread, item, action, url, context, links, repeats; revision-checked and audited like other task fields). matches have the same type, account, item and action in a verified origin or recorded repeat (a meeting reference is verified only with its action): that request is already handled, so never create another task and leave its state, even when completed. candidates only suggest the same request (same_item with another action, same_thread, or context_only for an unresolved origin such as a meeting note without an action): review them, record a reminder of the same request in that task\'s origin.repeats, and create a new task only for a genuinely new request. A new message that explicitly reopens work: confirm which candidate task it refers to, then in one upsert_record with that task\'s rev add its reference to origin.repeats and reopen the task; a later scan of it matches and changes nothing. upsert_record returns request_already_tracked with taskId when another task already holds the same verified request. Never writes.' : ''}`,
            inputSchema: attachments && name === 'upsert_record'
              ? schemas.upsert_record.extend({ patch: schemas.upsert_record.shape.patch.extend({ attachmentCount: z.never().optional() }) })
              : schemas[name],
            annotations: { readOnlyHint: !isWrite(name), destructiveHint: name === 'delete_record', idempotentHint: !isWrite(name) || name === 'add_task_relationship' || name === 'remove_task_relationship' || name === 'start_source_handoff' || name === 'create_source', openWorldHint: false },
          }, async (args: Record<string, unknown>) => {
            try {
              // RPC errors do not preserve custom properties: serialize inside DO boundary below.
              const result = JSON.parse(await store.call(name, args, identity)) as { value?: unknown; error?: { error: string; currentRev?: number } };
              return { content: [{ type: 'text' as const, text: JSON.stringify(result.value ?? result.error) }], ...(result.error ? { isError: true } : {}) };
            } catch { return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: 'internal_error' }) }] }; }
          });
        }
        let batch = false;
        let upload: ValidatedUpload | undefined;
        let uploadError: ReturnType<typeof toolError> | undefined;
        if (attachments) server.registerTool('upload_file', {
          description: 'Upload private task content; requires supervisor:write. Use the dedicated programmatic client.',
          inputSchema: uploadSchema, outputSchema: uploadOutputSchema,
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        }, async () => {
          if (!identity.capabilities.includes('supervisor:write')) return toolError('insufficient_scope');
          if (batch) return toolError('upload_batch_unsupported');
          return upload ? transferUpload(upload, identity, io()) : toolError('invalid_arguments');
        });
        if (attachments) registerAttachmentLinks(server, store, identity);
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await server.connect(transport);
        if (attachments) {
          const sdkMessage = transport.onmessage;
          // The SDK still validates/routes the original JSON-RPC envelope and
          // assembles batch responses. Reject upload entries before per-tool
          // schema validation, including malformed/oversized batch arguments.
          transport.onmessage = (message, extra) => {
            const link = attachmentLinkCall(message);
            if (link && (typeof link.id === 'string' || typeof link.id === 'number')) {
              const capability = link.name === 'list_task_files' ? 'supervisor:read' : 'supervisor:write';
              const error = !identity.capabilities.includes(capability) ? 'insufficient_scope'
                : !attachmentLinkSchemas[link.name].safeParse(link.args).success ? 'invalid_arguments' : undefined;
              if (error) {
                void transport.send({ jsonrpc: '2.0', id: link.id, result: toolError(error) }).catch(error => transport.onerror?.(error));
                return;
              }
            }
            if (isUpload(message) && 'id' in message && (typeof message.id === 'string' || typeof message.id === 'number')) {
              const rejected = !identity.capabilities.includes('supervisor:write') ? toolError('insufficient_scope')
                : batch ? toolError('upload_batch_unsupported') : uploadError;
              if (rejected) {
                void transport.send({ jsonrpc: '2.0', id: message.id, result: rejected }).catch(error => transport.onerror?.(error));
                return;
              }
            }
            sdkMessage?.(message, extra);
          };
        }
        try {
          let parsedBody: unknown;
          const accept = request.headers.get('accept');
          if (request.method === 'POST' && accept?.includes('application/json') && accept.includes('text/event-stream') && isJsonContentType(request.headers.get('content-type'))) {
            try {
              // Reuse the SDK's byte cap before parsedBody bypasses its reader.
              // Keep the original bytes for SDK-owned size/read/parse errors.
              const body = await readRequestBody(request.clone());
              if (!body.tooLarge) parsedBody = JSON.parse(body.text);
            } catch { /* Let the SDK produce its existing error from the original request. */ }
          }
          // Slice 3a owns parsing and the SDK cap above. Classify only its
          // successfully parsed value; never consume or rewrite the envelope.
          batch = Array.isArray(parsedBody);
          if (attachments && isUpload(parsedBody)) {
            if (identity.capabilities.includes('supervisor:write')) {
              const checked = await validateUpload(parsedBody.params.arguments);
              if ('error' in checked) {
                if (checked.status === 413) return Response.json({ jsonrpc: '2.0', id: parsedBody.id ?? null, result: toolError(checked.error) }, { status: 413, headers });
                uploadError = toolError(checked.error);
              } else upload = checked.value;
            }
          }
          const response = parsedBody === undefined
            ? await transport.handleRequest(request)
            : await transport.handleRequest(request, { parsedBody });
          const wrapped = new Response(response.body, response);
          for (const [key, value] of Object.entries(headers)) wrapped.headers.set(key, value);
          return wrapped;
        } finally { await server.close(); }
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers });
      const asset = assets[url.pathname === '/' ? '/index.html' : url.pathname];
      if (!asset) return new Response(translate(locale, 'notFoundPage'), { status: 404, headers });
      const body = asset.type.startsWith('text/html') ? dashboardHtml(asset.body, base).replace('<head>', `<head><meta name="supervisor-locale" content="${locale}">`) : asset.body;
      return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'Content-Type': asset.type, ...(attachments && asset.type.startsWith('text/html') ? { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } : {}) } });
    },
  };
}
// Dashboard writes. JSON bodies and same-origin checks keep cross-site form
// posts out; writes require supervisor:write.
function rejectWrite(request: Request, url: URL, identity: Identity) {
  if (!identity.capabilities.includes('supervisor:write')) return Response.json({ error: 'insufficient_scope' }, { status: 403, headers });
  const site = request.headers.get('Sec-Fetch-Site'), origin = request.headers.get('Origin');
  if ((site !== null && site !== 'same-origin') || (origin !== null && origin !== url.origin)) return Response.json({ error: 'forbidden' }, { status: 403, headers });
  if (!isJsonContentType(request.headers.get('content-type'))) return Response.json({ error: 'invalid_arguments' }, { status: 415, headers });
  return null;
}
// Task tags from the dashboard: a revision-checked upsert_record of `tags` only,
// so validation, audit and live updates are the MCP ones. Never creates a record.
const tagEdit = z.object({ expectedRev: z.number().int().positive(), tags: z.array(z.string()) }).strict();
async function editTags(request: Request, url: URL, rawId: string, identity: Identity, store: DurableObjectStub<SupervisorStore>) {
  if (request.method !== 'PATCH') return new Response(null, { status: 405, headers });
  const rejected = rejectWrite(request, url, identity);
  if (rejected) return rejected;
  let id: string, body: z.infer<typeof tagEdit>;
  try { id = decodeURIComponent(rawId); body = tagEdit.parse(await request.json()); }
  catch { return Response.json({ error: 'invalid_arguments' }, { status: 400, headers }); }
  const result = JSON.parse(await store.call('upsert_record', { id, expectedRev: body.expectedRev, patch: { tags: body.tags } }, identity)) as { value?: RecordValue; error?: { error: string; currentRev?: number } };
  if (result.value) return Response.json({ id, rev: result.value.rev, updatedAt: result.value.updatedAt, tags: result.value.data.tags }, { headers });
  // A record that does not exist (anymore) is at revision 0.
  if (result.error?.error === 'rev_conflict' && result.error.currentRev === 0) return Response.json({ error: 'record_not_found' }, { status: 404, headers });
  const status = { invalid_arguments: 400, insufficient_scope: 403, rev_conflict: 409 }[result.error?.error ?? ''] ?? 500;
  return Response.json(result.error, { status, headers });
}
// Dashboard source settings.
async function manageSource(request: Request, url: URL, rawId: string | undefined, identity: Identity, store: DurableObjectStub<SupervisorStore>) {
  const action = rawId === undefined ? (request.method === 'POST' ? 'create' : null)
    : request.method === 'PATCH' ? 'update' : request.method === 'DELETE' ? 'delete' : null;
  if (!action) return new Response(null, { status: 405, headers });
  const rejected = rejectWrite(request, url, identity);
  if (rejected) return rejected;
  let body: unknown, id: string | null = null;
  try { body = await request.json(); if (rawId !== undefined) id = decodeURIComponent(rawId); }
  catch { return Response.json({ error: 'invalid_arguments' }, { status: 400, headers }); }
  const result = JSON.parse(await store.manageSource(action, id, body, identity)) as { value?: { created?: boolean }; error?: { error: string } };
  // A create that found the same type and key returns the existing source with 200.
  if (!result.error) return Response.json(result.value, { status: result.value?.created === true ? 201 : 200, headers });
  const status = { invalid_arguments: 400, insufficient_scope: 403, source_not_found: 404, source_deleted: 410, source_conflict: 409, source_key_conflict: 409 }[result.error.error] ?? 500;
  return Response.json(result.error, { status, headers });
}
export default createWorker();
