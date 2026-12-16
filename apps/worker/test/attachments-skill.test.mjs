import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLocalJWKSet } from 'jose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/sdk/server/requestBody.js';
import { schemas } from '@supervisor/core/schema';
import { inspectText } from '../../../scripts/boundary-lib.mjs';
import { actor, fixture, issuer } from './fixture.mjs';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { MAX_FILE_BYTES } = await import('../src/attachments.ts');
const { SupervisorStore } = await import('../src/store.ts');
const { createWorker } = await import('../src/worker.ts');

const SKILL = 'skills/supervisor';
const WORKFLOW = 'attachments.md';
const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8'));
const packaged = JSON.parse(readFileSync('package.json', 'utf8')).files;
const skillFiles = boundary.files.map(file => file.to).filter(path => path.startsWith(`${SKILL}/`));

// Clean install: a fresh profile receives only the shipped skill directory.
const scratch = mkdtempSync(join(tmpdir(), 'supervisor-attachments-skill-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const installed = join(scratch, 'profile/skills/supervisor');
for (const path of skillFiles) {
  mkdirSync(dirname(join(installed, relative(SKILL, path))), { recursive: true });
  cpSync(path, join(installed, relative(SKILL, path)));
}
const read = name => readFileSync(join(installed, name), 'utf8');
const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const headings = text => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map(match => slug(match[1])));
const links = text => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]);
const blocks = text => [...text.matchAll(/```json\n([\s\S]*?)\n\s*```/g)].map(match => JSON.parse(match[1]));
const prose = text => text.replace(/```[\s\S]*?```/g, '');
const spans = text => [...prose(text).matchAll(/`([^`\n]+)`/g)].map(match => match[1]);
const section = (text, title) => text.split(/^## /m).find(part => part.startsWith(`${title}\n`));
const placeholder = value => typeof value === 'string' && /^<[^<>]+>$/.test(value);
const numbers = text => (text.replace(/(\d),(?=\d{3})/g, '$1').match(/\d+/g) ?? []).map(Number);

const workflow = read(WORKFLOW);
const calls = blocks(workflow);
// Limits table body rows (after header and separator): [limit, value, source].
const limitRows = () => section(workflow, 'Limits').split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| ---')).slice(1)
  .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
// Code identifiers and paths cited as sources; the limits test verifies them.
const citations = () => new Set(limitRows().flatMap(([, , source]) => spans(source)));
const example = (tool, index = 0) => calls.filter(call => call.tool === tool)[index].arguments;

// The real Worker handler with attachments enabled is the source of truth for
// exposed tools. It runs in-process over the real store on SQLite and an
// in-memory private bucket; no listener or network is needed.
const HOST = 'supervisor.example.invalid';
const audiences = { dashboard: ['skill-dashboard'], mcp: ['skill-mcp'] };
const databases = [];
afterAll(() => { for (const db of databases.splice(0)) db.close(); });
function durableStore() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const cursor = (rows, rowsWritten) => ({
    rowsWritten, toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator](),
    one: () => { if (rows.length !== 1) throw new Error('Expected exactly one row'); return rows[0]; },
  });
  const exec = (query, ...bindings) => {
    if (!bindings.length && query.trim().replace(/;\s*$/, '').includes(';')) { db.exec(query); return cursor([], 0); }
    const statement = db.prepare(query);
    if (statement.columns().length) return cursor(statement.all(...bindings), 0);
    return cursor([], Number(statement.run(...bindings).changes));
  };
  let depth = 0;
  const transactionSync = fn => {
    const name = `skill_${depth++}`;
    db.exec(`SAVEPOINT ${name}`);
    try { const result = fn(); db.exec(`RELEASE ${name}`); return result; }
    catch (error) { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); throw error; }
    finally { depth--; }
  };
  const values = new Map(); let alarm = null;
  const storage = {
    sql: { exec }, transactionSync, sync: async () => {},
    get: async key => values.get(key), put: async (key, value) => { values.set(key, value); },
    getAlarm: async () => alarm, setAlarm: async at => { alarm = at; }, deleteAlarm: async () => { alarm = null; },
  };
  return new SupervisorStore({ storage, blockConcurrencyWhile: fn => fn(), setWebSocketAutoResponse() {}, getWebSockets: () => [], acceptWebSocket() {} }, {});
}
function privateBucket() {
  const objects = new Map();
  const meta = (key, object) => object && { key, size: object.bytes.length, etag: object.sha256, checksums: { sha256: Uint8Array.from(Buffer.from(object.sha256, 'hex')).buffer } };
  return {
    async head(key) { return meta(key, objects.get(key)) ?? null; },
    async put(key, value, { sha256, onlyIf } = {}) {
      if (onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      const bytes = new Uint8Array(value);
      if (sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Checksum mismatch');
      objects.set(key, { bytes, sha256: createHash('sha256').update(bytes).digest('hex') });
      return meta(key, objects.get(key));
    },
    async get(key) { const object = objects.get(key); return object ? { ...meta(key, object), body: new Blob([object.bytes]).stream() } : null; },
    async delete(key) { objects.delete(key); },
  };
}
let token, tools, handle;
beforeAll(async () => {
  const keys = await fixture();
  token = await keys.token({ aud: audiences.mcp });
  const worker = createWorker(createLocalJWKSet(keys.jwks));
  const instance = durableStore(), bucket = privateBucket();
  const env = {
    STORE: { idFromName: name => name, get: () => instance }, ATTACHMENTS: bucket, ATTACHMENTS_ENABLED: 'true', UPDATE_CHECK_ENABLED: 'false',
    ACCESS_TEAM_DOMAIN: new URL(issuer).host, ACCESS_AUDS: JSON.stringify({ [HOST]: audiences }),
    ALLOWED_EMAILS: JSON.stringify({ [actor]: ['supervisor:read', 'supervisor:write'] }),
  };
  handle = request => worker.fetch(request, env, { waitUntil() {}, passThroughOnException() {} });
  tools = (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools;
});
async function rpc(body) {
  const response = await handle(new Request(`https://${HOST}/mcp`, {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'Cf-Access-Jwt-Assertion': token },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}
const envelope = (name, args, id = 2) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
async function call(name, args) {
  const { status, body } = await rpc(envelope(name, args));
  expect(status).toBe(200);
  return { failed: !!body.result.isError, value: JSON.parse(body.result.content[0].text) };
}
async function ok(name, args) {
  const result = await call(name, args);
  expect(result.failed, `${name}: ${JSON.stringify(result.value)}`).toBe(false);
  return result.value;
}

const attachmentTools = () => tools.filter(tool => !Object.hasOwn(schemas, tool.name));
const toolNames = () => new Set(tools.map(tool => tool.name));
// Every property name and enum value reachable in a JSON schema.
function walk(schema, out = { properties: new Set(), values: new Set() }) {
  if (!schema || typeof schema !== 'object') return out;
  for (const [key, value] of Object.entries(schema.properties ?? {})) { out.properties.add(key); walk(value, out); }
  for (const value of schema.enum ?? []) out.values.add(value);
  if (schema.const !== undefined) out.values.add(schema.const);
  for (const key of ['items', 'additionalProperties']) walk(schema[key], out);
  for (const key of ['anyOf', 'oneOf', 'allOf']) for (const part of schema[key] ?? []) walk(part, out);
  return out;
}
const resolvePath = (schema, path) => path.reduce((node, key) => node?.properties?.[key] ?? node?.items?.properties?.[key], schema);
// Error codes the Worker can return: the store's typed attachment errors, the
// Worker's tool errors and the contract's delete errors.
function errorCodes() {
  const store = readFileSync('apps/worker/src/store.ts', 'utf8');
  const union = store.match(/export type AttachmentError = ([^;]+);/)[1];
  const codes = new Set([...union.matchAll(/'([a-z_]+)'/g)].map(match => match[1]));
  for (const path of ['apps/worker/src/attachments.ts', 'apps/worker/src/worker.ts']) {
    for (const [, code] of readFileSync(path, 'utf8').matchAll(/toolError\('([a-z_]+)'/g)) codes.add(code);
  }
  for (const [, code] of readFileSync('docs/mcp-contract.md', 'utf8').matchAll(/\{"error":"([a-z_]+)"/g)) codes.add(code);
  return codes;
}

it('ships the attachment workflow with the Supervisor skill and links it from the entry point', () => {
  expect(skillFiles).toContain(`${SKILL}/${WORKFLOW}`);
  for (const path of [`${SKILL}/${WORKFLOW}`, 'apps/worker/test/attachments-skill.test.mjs']) {
    expect(packaged).toContain(path);
    expect(boundary.files).toContainEqual({ from: path, to: path });
  }
  const skill = read('SKILL.md');
  expect(links(skill)).toContain(WORKFLOW);
  expect(skill.match(/^description: (.+)$/m)[1]).toMatch(/attach/);
  // The entry point stays a pointer; tool details live only in the workflow.
  for (const name of ['upload_file', 'attach_file', 'unlink_file', 'list_task_files']) expect(skill).not.toContain(name);
  for (const link of links(workflow)) {
    expect(link, link).not.toMatch(/^https?:/);
    const [file, anchor] = link.split('#');
    const target = resolve(installed, file || WORKFLOW);
    expect(target.startsWith(`${installed}/`), link).toBe(true);
    expect(existsSync(target), link).toBe(true);
    if (anchor) expect(headings(readFileSync(target, 'utf8')).has(anchor), link).toBe(true);
  }
});

it('uses only synthetic examples and passes the public-boundary text scan', () => {
  for (const name of ['SKILL.md', WORKFLOW]) {
    const text = read(name);
    expect(inspectText(text, name), name).toEqual([]);
    expect(text, name).not.toMatch(/\/Users\/|\/home\/|~\/|[A-Za-z]:\\|\.codex\/|\.claude\//);
    expect(text, name).not.toMatch(/\b(?:token|secret|password|api[_-]?key)\s*[:=]/i);
  }
  for (const [, host] of workflow.matchAll(/https?:\/\/([^/\s"'`)?#]+)/g)) expect(host).toMatch(/(^|\.)example\.invalid$/);
  for (const [, domain] of workflow.matchAll(/[\w.+-]+@([\w.-]+)/g)) expect(domain).toBe('example.invalid');
  // No UUID, digest or base64 value is shown; examples use named placeholders.
  expect(workflow).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32}/i);
  const taskIds = [...workflow.matchAll(/--task (\S+)/g)].map(match => match[1]);
  for (const { arguments: args } of calls) {
    taskIds.push(...[args.taskId, ...(args.taskIds ?? [])].filter(Boolean));
    for (const key of ['fileId', 'idempotencyKey', 'sha256', 'dataBase64', 'size', 'cursor']) if (key in args) expect(placeholder(args[key]), key).toBe(true);
  }
  expect(taskIds.length).toBeGreaterThan(0);
  for (const id of taskIds) expect(id).toMatch(/^example:[a-z-]+$/);
});

it('detects attachments by exactly the tools the Worker adds when they are enabled', () => {
  const added = attachmentTools().map(tool => tool.name).sort();
  expect(added).toEqual(['attach_file', 'list_task_files', 'unlink_file', 'upload_file']);
  const detection = section(workflow, 'Check that attachments are enabled').split('\n\n')[1];
  expect([...new Set(spans(detection).filter(span => toolNames().has(span)))].sort()).toEqual(added);
});

it('names only tools, arguments, fields and error codes that the Worker exposes', () => {
  const names = toolNames(), byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  const attachment = attachmentTools();
  // Documented calls: exposed tool, known arguments and every required argument.
  expect(new Set(calls.map(entry => entry.tool))).toEqual(new Set(attachment.map(tool => tool.name)));
  for (const { tool, arguments: args } of calls) {
    expect(names.has(tool), tool).toBe(true);
    const input = byName[tool].inputSchema;
    for (const key of Object.keys(args)) expect(Object.keys(input.properties), `${tool}.${key}`).toContain(key);
    for (const key of input.required ?? []) expect(Object.keys(args), `${tool} requires ${key}`).toContain(key);
  }
  const fields = walk({ properties: Object.fromEntries(tools.flatMap(tool => [[`${tool.name}:in`, tool.inputSchema], [`${tool.name}:out`, tool.outputSchema ?? {}]])) });
  const codes = errorCodes();
  // retryAfter is the one documented field outside a schema: a tool error detail.
  const errorFields = ['retryAfter'];
  for (const field of errorFields) expect(readFileSync('apps/worker/src/attachments.ts', 'utf8')).toMatch(new RegExp(`toolError\\([^\\n]*\\b${field}\\b`));
  const literals = new Set(['true', 'false', 'null']);
  const checked = { tools: 0, codes: 0, camel: 0, dotted: 0, words: 0 };
  const cited = citations();
  for (const span of spans(workflow)) {
    if (cited.has(span)) continue;
    if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(span)) {
      // snake_case: an exposed tool or an error code the Worker returns.
      if (names.has(span)) checked.tools++;
      else { expect(codes.has(span), `unknown tool or error code: ${span}`).toBe(true); checked.codes++; }
    } else if (/^[a-z][a-z0-9_]*(?:\.[a-z][A-Za-z0-9]*)+$/.test(span)) {
      // tool.argument or result.field paths.
      const [head, ...rest] = span.split('.');
      const found = names.has(head)
        ? resolvePath(byName[head].inputSchema, rest)
        : attachment.map(tool => resolvePath(tool.outputSchema, [head, ...rest])).find(Boolean);
      expect(found, `unknown argument or field: ${span}`).toBeDefined();
      checked.dotted++;
    } else if (/^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(span)) {
      expect(fields.properties.has(span) || errorFields.includes(span), `unknown argument or field: ${span}`).toBe(true);
      checked.camel++;
    } else if (/^[a-z][a-z0-9]*$/.test(span)) {
      expect(fields.properties.has(span) || fields.values.has(span) || codes.has(span) || literals.has(span), `unknown field, value or error code: ${span}`).toBe(true);
      checked.words++;
    }
  }
  expect(Object.values(checked).every(count => count > 0), JSON.stringify(checked)).toBe(true);
});

it('cites size and request limits that match the enforced code', async () => {
  const rows = limitRows();
  expect(rows.length).toBeGreaterThan(0);
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  const cited = new Set();
  for (const [limit, value, source] of rows) {
    // Each source cell cites `identifier` in `path` pairs; every identifier exists there.
    const pairs = spans(source);
    expect(pairs.length % 2, source).toBe(0);
    for (let i = 0; i < pairs.length; i += 2) {
      const [identifier, path] = pairs.slice(i, i + 2);
      if (path.startsWith('@')) expect((await import(path))[identifier], source).toBeDefined();
      else {
        expect(existsSync(path), source).toBe(true);
        expect(readFileSync(path, 'utf8'), source).toMatch(new RegExp(`\\b${identifier}\\b`));
      }
    }
    const [name] = spans(limit);
    cited.add(name ?? limit);
    if (name?.includes('.')) {
      const [tool, argument] = name.split('.');
      const schema = byName[tool].inputSchema.properties[argument];
      const bounds = ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'default'].filter(key => key in schema).map(key => schema[key]);
      expect(new Set(numbers(value)), name).toEqual(new Set(bounds));
    }
  }
  expect(cited).toContain('upload_file.size');
  expect(cited).toContain('attach_file.taskIds');
  expect(cited).toContain('list_task_files.limit');
  // The file cap is MAX_FILE_BYTES, and the request cap is the SDK default the Worker reads with.
  expect(byName.upload_file.inputSchema.properties.size.maximum).toBe(MAX_FILE_BYTES);
  const body = rows.find(([limit]) => limit === 'MCP request body');
  expect(numbers(body[1])).toEqual([DEFAULT_MAX_REQUEST_BODY_SIZE]);
  expect(readFileSync('apps/worker/src/worker.ts', 'utf8')).toMatch(/readRequestBody\(request\.clone\(\)\)/);
  // One unchunked call fits: base64 of the largest file stays below the request cap.
  expect(Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4096).toBeLessThan(DEFAULT_MAX_REQUEST_BODY_SIZE);
  // Every large number in the workflow is one of these two enforced limits.
  for (const [match] of workflow.matchAll(/\d{1,3}(?:,\d{3})+/g)) expect([MAX_FILE_BYTES, DEFAULT_MAX_REQUEST_BODY_SIZE]).toContain(numbers(match)[0]);
});

// Synthetic walkthrough of the documented calls against the real Worker and store.
const bytes = Buffer.from('From: Synthetic Sender <sender@example.invalid>\r\nTo: recipient@example.invalid\r\nSubject: Synthetic approval request\r\nDate: Sat, 01 Jan 2000 12:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic body.\r\n');
const digest = createHash('sha256').update(bytes).digest('hex');
function fill(args, values) {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, placeholder(value) ? values[key] : value]));
}

it('follows the documented upload, reuse, unlink, readback and failure handling', async () => {
  const upload = fill(example('upload_file'), { size: bytes.length, sha256: digest, idempotencyKey: randomUUID(), dataBase64: bytes.toString('base64') });
  const [first] = [upload.taskId];
  const [second] = example('attach_file').taskIds;
  const unlinkTask = example('unlink_file').taskId;
  expect(unlinkTask).toBe(first);
  expect(example('list_task_files').taskId).toBe(second);

  // An upload to a task that does not exist yet fails before anything is stored.
  expect(await call('upload_file', upload)).toEqual({ failed: true, value: { error: 'record_not_found' } });
  for (const id of [first, second]) await ok('upsert_record', { id, expectedRev: 0, patch: { name: 'Synthetic review task' } });

  const receipt = await ok('upload_file', upload);
  expect(receipt.file).toMatchObject({ name: upload.name, contentType: upload.contentType, size: bytes.length, sha256: digest, state: 'ready' });
  expect(receipt.taskIds).toEqual([first]);
  expect(receipt.operationId).toEqual(expect.any(String));
  const fileId = receipt.file.id;
  // A retry of the identical call never creates a second file.
  expect((await ok('upload_file', upload)).file.id).toBe(fileId);
  expect((await ok('list_task_files', { taskId: first })).files.map(file => file.id)).toEqual([fileId]);
  // Changing an argument under the same key is a conflict, not a new upload.
  expect(await call('upload_file', { ...upload, name: 'renamed.eml' })).toEqual({ failed: true, value: { error: 'idempotency_conflict' } });

  // Reuse the same file on a second task.
  const attach = fill(example('attach_file'), { fileId, idempotencyKey: randomUUID() });
  const linked = await ok('attach_file', attach);
  expect(linked.taskIds.sort()).toEqual([first, second].sort());
  expect((await ok('attach_file', fill(example('attach_file'), { fileId, idempotencyKey: randomUUID() }))).taskIds.sort()).toEqual([first, second].sort());
  expect(await call('attach_file', { ...attach, taskIds: ['example:missing', second], idempotencyKey: randomUUID() })).toEqual({ failed: true, value: { error: 'record_not_found' } });
  expect(await call('attach_file', { ...attach, taskIds: [second, second], idempotencyKey: randomUUID() })).toEqual({ failed: true, value: { error: 'invalid_arguments' } });

  // Unlinking one task keeps the shared file ready on the other.
  const unlinked = await ok('unlink_file', fill(example('unlink_file'), { fileId, idempotencyKey: randomUUID() }));
  expect(unlinked).toMatchObject({ fileId, taskId: first, removed: true });
  const again = await ok('unlink_file', fill(example('unlink_file'), { fileId, idempotencyKey: randomUUID() }));
  expect(again.removed).toBe(false);
  expect((await ok('list_task_files', { taskId: first })).files).toEqual([]);
  const page = await ok('list_task_files', example('list_task_files'));
  expect(page.files.map(file => file.id)).toEqual([fileId]);
  expect(page.files[0].state).toBe('ready');
  expect(page.nextCursor).toBeNull();
  const paged = example('list_task_files', 1);
  expect(Object.keys(paged).sort()).toEqual(['cursor', 'limit', 'taskId']);

  // Removing the last link tombstones the file; linking again before the purge restores it.
  const last = await ok('unlink_file', { fileId, taskId: second, idempotencyKey: randomUUID() });
  expect(last.removed).toBe(true);
  expect((await ok('list_task_files', { taskId: second })).files).toEqual([]);
  expect((await ok('attach_file', fill(example('attach_file'), { fileId, idempotencyKey: randomUUID() }))).file.state).toBe('ready');
  expect((await ok('list_task_files', { taskId: second })).files.map(file => file.id)).toEqual([fileId]);
  // A task with a linked file cannot be deleted until it is unlinked.
  const record = (await ok('get_record', { id: second }));
  expect(await call('delete_record', { id: second, expectedRev: record.rev })).toEqual({ failed: true, value: { error: 'record_has_attachments' } });

  // Documented failures.
  const fresh = () => ({ ...upload, idempotencyKey: randomUUID() });
  expect(await call('upload_file', { ...fresh(), sha256: '0'.repeat(64) })).toEqual({ failed: true, value: { error: 'content_mismatch' } });
  const oversized = await rpc(envelope('upload_file', { ...fresh(), size: MAX_FILE_BYTES + 1 }));
  expect(oversized.status).toBe(413);
  expect(JSON.parse(oversized.body.result.content[0].text)).toEqual({ error: 'invalid_arguments' });
  const batch = await rpc([envelope('upload_file', fresh(), 3), { jsonrpc: '2.0', id: 4, method: 'tools/list' }]);
  expect(JSON.parse(batch.body.find(entry => entry.id === 3).result.content[0].text)).toEqual({ error: 'upload_batch_unsupported' });
});
