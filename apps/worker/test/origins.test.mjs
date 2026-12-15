import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { originView } from '../../dashboard/src/app.js';
import { schemas } from '@supervisor/core/schema';
import { taskOrigin } from '@supervisor/core/origins';
import { originScenarios } from './origin-scenarios.mjs';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');

// The real store over in-memory SQLite with real transactions, so rejected
// writes provably leave nothing behind. The MCP runtime test shares the scenarios.
const writer = { issuer: 'https://access.example.invalid', sub: 'sample-agent', email: 'agent@example.invalid', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
const reader = { ...writer, sub: 'sample-reader', email: 'reader@example.invalid', capabilities: ['supervisor:read'] };
const db = new DatabaseSync(':memory:');
afterAll(() => db.close());
const exec = (query, ...bindings) => {
  if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
  const rows = db.prepare(query).all(...bindings);
  return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
};
const storage = { sql: { exec }, sync: async () => {} };
const store = new SupervisorStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [] }, {});
db.exec('CREATE TABLE files (id TEXT PRIMARY KEY, state TEXT); CREATE TABLE task_files (task_id TEXT, file_id TEXT);');
storage.transactionSync = fn => {
  db.exec('BEGIN');
  try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
};
async function tool(name, args, who) {
  const result = JSON.parse(await store.call(name, args, who === 'reader' ? reader : writer));
  return result.error ? { failed: true, value: result.error } : { failed: false, value: result.value };
}
originScenarios(tool, async () => dashboardData(await store.dashboard(), writer));

describe('origin lookup is read-only', () => {
  it('writes no audit row and does not bump the store version', async () => {
    const before = (await store.dashboard()).version, audits = db.prepare('SELECT count(*) AS n FROM audit').get().n;
    expect((await tool('find_handled_request', { type: 'slack', account: 'example:same', item: 'example:message-1' })).value.matches).toHaveLength(1);
    expect((await store.dashboard()).version).toBe(before);
    expect(db.prepare('SELECT count(*) AS n FROM audit').get().n).toBe(audits);
  });

  it('tolerates records stored with malformed origin data before validation existed', async () => {
    db.prepare("INSERT INTO records (id, data, rev, checkedAt, updatedAt) VALUES ('legacy:malformed', ?, 1, NULL, '2026-12-01T08:00:00.000Z')")
      .run(JSON.stringify({ name: 'Malformed', origin: 'slack', handledRequests: { item: 'x' } }));
    expect((await tool('find_handled_request', { type: 'slack', account: 'example:same', thread: 'example:thread-1' })).failed).toBe(false);
    const record = (await dashboardData(await store.dashboard(), writer)).records.find(r => r.id === 'legacy:malformed');
    expect(record).not.toHaveProperty('origin');
    expect(record).not.toHaveProperty('handledRequests');
    expect((await tool('upsert_record', { id: 'legacy:malformed', expectedRev: 1, patch: { state: 'done' } })).value.rev).toBe(2);
  });
});

describe('client origin view', () => {
  it('never links an unverified or unsafe origin', () => {
    const origin = { status: 'verified', type: 'slack', name: 'Example', account: 'example:a', item: 'example:m', url: 'https://chat.example.invalid/m' };
    expect(originView({ origin })).toMatchObject({ verified: true, url: origin.url });
    expect(originView({ origin: { ...origin, status: 'unresolved' } })).toMatchObject({ verified: false, url: null });
    expect(originView({ origin: { ...origin, url: 'javascript:alert(1)' } })).toMatchObject({ verified: true, url: null });
    expect(originView({ origin: { ...origin, item: undefined } })).toMatchObject({ verified: false, url: null });
    for (const record of [null, {}, { origin: 'x' }, { origin: [] }]) expect(originView(record)).toMatchObject({ verified: false, url: null, links: [], handled: [] });
    expect(originView({ origin: { status: 'unresolved', links: [null, { label: 'Note', url: 'https://notes.example.invalid/1' }, { label: 'Bad', url: 'http://x' }] } }).links).toEqual([{ label: 'Note', url: 'https://notes.example.invalid/1' }]);
  });
});

describe('origin contract, skill and distribution', () => {
  it('documents the lookup in the contract and the skill before creating a task', () => {
    const contract = readFileSync('docs/mcp-contract.md', 'utf8');
    for (const text of ['## Task origins and handled requests', 'find_handled_request', 'request_already_handled', 'Zdroj k doplnění', 'candidates']) expect(contract).toContain(text);
    expect(readFileSync('docs/setup.md', 'utf8')).toContain('find_handled_request');
    const skill = readFileSync('skills/supervisor/SKILL.md', 'utf8'), workflow = readFileSync('skills/supervisor/sources.md', 'utf8');
    expect(skill).toContain('find_handled_request');
    const lookup = workflow.indexOf('"tool": "find_handled_request"'), create = workflow.indexOf('"tool": "upsert_record"');
    expect(lookup).toBeGreaterThan(0);
    expect(create).toBeGreaterThan(lookup);
    const examples = [...workflow.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    for (const { tool: name, arguments: args } of examples) {
      expect(schemas[name].safeParse(args).success, JSON.stringify(args)).toBe(true);
      if (args.patch?.origin) expect(taskOrigin.safeParse(args.patch.origin).success).toBe(true);
    }
  });

  it('ships the origin sources and tests in every distribution list', () => {
    const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8')).files;
    const packaged = JSON.parse(readFileSync('package.json', 'utf8')).files;
    for (const path of ['packages/core/src/origins.ts', 'packages/core/test/origins.test.mjs', 'apps/worker/test/origins.test.mjs', 'apps/worker/test/origins-mcp.test.mjs', 'apps/worker/test/origin-scenarios.mjs', 'apps/dashboard/test/e2e/origins.spec.mjs']) {
      expect(packaged).toContain(path);
      expect(boundary).toContainEqual({ from: path, to: path });
    }
  });
});
