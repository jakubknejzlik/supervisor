import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError, fail, serverError } from './errors.mjs';
import { digest } from './storage.mjs';
import { credential, findEntry } from './oauth.mjs';
import { request, json } from './http.mjs';
export const MAX_BYTES = 2_097_152;
export async function readUpload(path, { afterStat, afterRead } = {}) {
  let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { fail('invalid_path'); }
  try {
    const info = await fd.stat();
    if (!info.isFile()) fail('invalid_path');
    if (info.size > MAX_BYTES) fail('file_too_large');
    if (info.size < 1) fail('empty_file');
    await afterStat?.(info);
    const buffer = Buffer.alloc(MAX_BYTES + 1); let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await fd.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break; size += bytesRead; afterRead?.(bytesRead);
    }
    if (size > MAX_BYTES) fail('file_too_large');
    if (size !== info.size) fail('file_changed');
    return buffer.subarray(0, size);
  } catch (error) { if (error instanceof CliError) throw error; fail('invalid_path'); }
  finally { await fd.close().catch(() => {}); }
}
export function uploadMetadata(path, options, bytes) {
  const name = options.name ?? basename(path), contentType = (options.contentType ?? 'application/octet-stream').trim().toLowerCase();
  if (!options.taskId || options.taskId.length > 200 || !name || name.length > 255 || /[/\\\x00-\x1f\x7f]/.test(name) || ['.', '..'].includes(name) || contentType.length > 127 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(contentType)) fail('invalid_arguments');
  return { taskId: options.taskId, name, contentType, size: bytes.length, sha256: digest(bytes) };
}
export function fingerprint(resource, metadata) {
  // Explicit, stable canonical JSON of effective server inputs. Paths never enter it.
  return digest(JSON.stringify({ effectiveContentType: metadata.contentType, effectiveName: metadata.name, resource, sha256: metadata.sha256, size: metadata.size, taskId: metadata.taskId }));
}
export class Mcp {
  constructor(storage, id, resource) { this.storage = storage; this.id = id; this.resource = resource; this.sequence = 0; this.refreshed = false; }
  async post(body) {
    let auth = await credential(this.storage, this.id, this.resource);
    const send = auth => request(this.resource, { method: 'POST', headers: { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(this.protocol ? { 'mcp-protocol-version': this.protocol } : {}) }, body: JSON.stringify(body) });
    let response = await send(auth);
    if (response.status === 401) {
      await response.body?.cancel();
      if (this.refreshed) fail('unauthorized');
      this.refreshed = true;
      auth = await credential(this.storage, this.id, this.resource, auth.generation);
      response = await send(auth);
    }
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); fail(response.status === 401 ? 'unauthorized' : 'forbidden'); }
    if (!response.ok) { await response.body?.cancel(); fail('invalid_response'); }
    const session = response.headers.get('mcp-session-id');
    if (session && !this.session) { if (!/^[\x21-\x7e]{1,256}$/.test(session)) fail('invalid_response'); this.session = session; }
    if (body.id === undefined) { await response.body?.cancel(); return; }
    const envelope = await json(response);
    if (envelope.id !== body.id || envelope.jsonrpc !== '2.0') fail('invalid_response');
    if (envelope.error) {
      if (body.method === 'tools/call' && envelope.error.code === -32602) fail('attachments_disabled');
      fail('invalid_response');
    }
    return envelope.result;
  }
  call(method, params) { return this.post({ jsonrpc: '2.0', id: ++this.sequence, method, params }); }
  async initialize() {
    const result = await this.call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'supervisor', version: '0.1.0' } });
    if (!['2025-03-26', '2025-06-18', '2025-11-25'].includes(result?.protocolVersion)) fail('invalid_response');
    this.protocol = result.protocolVersion;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  async tool(name, args) {
    const result = await this.call('tools/call', { name, arguments: args });
    if (!result || typeof result !== 'object') fail('invalid_response');
    if (name === 'upload_file' && result.isError && result.content?.some(item => item.type === 'text' && item.text === 'MCP error -32602: Tool upload_file not found')) fail('attachments_disabled');
    let value = result.structuredContent;
    if (!value) { try { value = JSON.parse(result.content?.find(item => item.type === 'text')?.text); } catch { fail('invalid_response'); } }
    if (result.isError) serverError(value?.error);
    return value;
  }
}
export function receipt(value, metadata) {
  const f = value?.file;
  if (!f || !/^[a-f0-9-]{36}$/.test(f.id) || f.name !== metadata.name || f.size !== metadata.size || f.sha256 !== metadata.sha256 || f.contentType !== metadata.contentType || f.state !== 'ready' || !['download', 'png', 'jpeg', 'webp', 'eml'].includes(f.classification) || !Number.isSafeInteger(value.version) || value.version < 0 || JSON.stringify(value.taskIds) !== JSON.stringify([metadata.taskId])) fail('invalid_response');
  // Whitelist metadata and verify it against local inputs; arbitrary server fields never print.
  return { file: { id: f.id, name: metadata.name, size: metadata.size, sha256: metadata.sha256, contentType: metadata.contentType, classification: f.classification, state: 'ready' }, taskIds: [metadata.taskId], version: value.version };
}
export async function upload(storage, resource, path, options, { print = value => new Promise((resolve, reject) => process.stdout.write(value + '\n', error => error ? reject(error) : resolve())), backoff = [200, 400, 800, 1600, 3200], keyOverride } = {}) {
  const bytes = await readUpload(path), metadata = uploadMetadata(path, options, bytes);
  const fp = fingerprint(resource, metadata), key = await storage.receipt(fp);
  const id = await findEntry(storage, resource), client = new Mcp(storage, id, resource);
  await client.initialize();
  const args = { ...metadata, idempotencyKey: keyOverride ?? key, dataBase64: bytes.toString('base64') };
  let value;
  for (let attempt = 0; ; attempt++) {
    try { value = await client.tool('upload_file', args); break; }
    catch (error) {
      if (!['upload_pending', 'lease_held'].includes(error.code) || attempt >= backoff.length) throw error;
      await delay(backoff[attempt]);
    }
  }
  const committed = receipt(value, metadata);
  try { await print(JSON.stringify(committed)); } catch { fail('output_error'); }
  // A failed/broken stdout must retain the retry key. Never delete a newer receipt.
  await storage.locked(digest(`receipt\n${fp}`), async () => {
    if ((await storage.read('receipts', fp))?.idempotencyKey === key) await storage.remove('receipts', fp);
  });
  return committed;
}
