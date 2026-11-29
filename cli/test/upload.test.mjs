import { afterEach, expect, it } from 'vitest';
import { writeFile, readFile, readdir, symlink, appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { harness, loginScript, canaries } from './harness.mjs';
import { readUpload, MAX_BYTES, fingerprint, uploadMetadata } from '../upload.mjs';
import { Storage, entryId } from '../storage.mjs';
let h;
afterEach(async () => { await h?.close(); h = undefined; });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function start(worker = true, enabled = true) {
  h = await harness({ worker, enabled });
  const login = await h.script(loginScript); expect(login).toEqual({ code: 0, stdout: '', stderr: '' });
  const file = join(h.dir, 'synthetic.bin'); await writeFile(file, canaries.bytes); return file;
}
function clean(result) {
  for (const value of [...Object.values(canaries).map(v => String(v)), canaries.bytes.toString('base64')]) {
    expect(result.stdout).not.toContain(value); expect(result.stderr).not.toContain(value);
  }
}
async function counts(files = 1) {
  expect(await h.db.exec('SELECT * FROM files')).toHaveLength(files);
  expect(await h.db.exec('SELECT * FROM task_files')).toHaveLength(files);
  expect((await (await h.mf.getR2Bucket('ATTACHMENTS')).list()).objects).toHaveLength(files);
}
it('uploads exactly 2 MiB through HTTPS Access proxy to real Worker, then reads back SHA via list_task_files', async () => {
  const path = await start(); const bytes = Buffer.alloc(MAX_BYTES, 0x61); await writeFile(path, bytes);
  const result = await h.client(['upload', path, '--task', 'synthetic:upload', '--name', 'boundary.bin']);
  expect(result.stderr).toBe(''); expect(result.code).toBe(0); clean(result);
  const receipt = JSON.parse(result.stdout); expect(receipt.file).toMatchObject({ size: MAX_BYTES, sha256: sha(bytes), name: 'boundary.bin' });
  expect(Object.keys(receipt)).toEqual(['file', 'taskIds', 'version']);
  const readback = await h.script(`import {Storage} from './cli/storage.mjs';import{Mcp}from './cli/upload.mjs';import{findEntry}from './cli/oauth.mjs';const s=await new Storage().init(),r=process.env.SUPERVISOR_SERVER,c=new Mcp(s,await findEntry(s,r),r);await c.initialize();const v=await c.tool('list_task_files',{taskId:'synthetic:upload'});console.log(JSON.stringify(v.files.map(f=>({id:f.id,sha256:f.sha256}))));`);
  expect(readback.stderr).toBe(''); expect(JSON.parse(readback.stdout)).toEqual([{ id: receipt.file.id, sha256: sha(bytes) }]);
  await counts(); expect(await readdir(join(h.env.XDG_CONFIG_HOME, 'supervisor', 'receipts'))).toEqual([]);
  expect(h.calls.filter(c => c.body?.method === 'tools/call' && c.body.params.name === 'upload_file')).toHaveLength(1);
});
it('rejects oversized, symlink and empty uploads locally, before any request', async () => {
  const path = await start(false); const count = h.calls.length;
  await writeFile(path, Buffer.alloc(MAX_BYTES + 1));
  expect((await h.client(['upload', path, '--task', 'synthetic:upload'])).stderr.trim()).toBe('file_too_large');
  const alias = join(h.dir, 'alias'); await symlink(path, alias);
  expect((await h.client(['upload', alias, '--task', 'synthetic:upload'])).stderr.trim()).toBe('invalid_path');
  await writeFile(path, ''); expect((await h.client(['upload', path, '--task', 'synthetic:upload'])).stderr.trim()).toBe('empty_file');
  expect(h.calls).toHaveLength(count);
});
it('rejects a file grown after fstat and reads at most max+1 bytes; rejects a short read as file_changed', async () => {
  h = await harness(); const path = join(h.dir, 'grow.bin'); await writeFile(path, Buffer.alloc(MAX_BYTES));
  let read = 0;
  await expect(readUpload(path, { afterStat: () => appendFile(path, Buffer.alloc(MAX_BYTES)), afterRead: bytes => { read += bytes; } })).rejects.toThrow('file_too_large');
  expect(read).toBe(MAX_BYTES + 1);
  await writeFile(path, 'initial');
  await expect(readUpload(path, { afterStat: () => writeFile(path, 'x') })).rejects.toThrow('file_changed');
  await mkdir(join(h.dir, 'directory')); await expect(readUpload(join(h.dir, 'directory'))).rejects.toThrow('invalid_path');
});
it('network drop after commit retains key; retry returns one file/link and no content or credentials in receipt', async () => {
  const path = await start(); h.drop = true;
  const failed = await h.client(['upload', path, '--task', 'synthetic:upload']); expect(failed.stderr.trim()).toBe('network_error'); expect(failed.stdout).toBe(''); clean(failed);
  const before = await readdir(join(h.env.XDG_CONFIG_HOME, 'supervisor', 'receipts')); expect(before).toHaveLength(1);
  const persisted = JSON.parse(await readFile(join(h.env.XDG_CONFIG_HOME, 'supervisor', 'receipts', before[0]), 'utf8'));
  expect(Object.keys(persisted)).toEqual(['idempotencyKey']);
  const retry = await h.client(['upload', path, '--task', 'synthetic:upload']); expect(retry.code).toBe(0); expect(retry.stderr).toBe(''); clean(retry);
  expect(h.uploadKeys).toEqual([persisted.idempotencyKey, persisted.idempotencyKey]); await counts();
});
it('name and MIME changes derive new keys; forced old key returns idempotency_conflict once', async () => {
  const path = await start();
  const command = extra => h.client(['upload', path, '--task', 'synthetic:upload', ...extra]);
  expect((await command([])).code).toBe(0); const originalKey = h.uploadKeys[0];
  expect((await command(['--name', 'other.bin'])).code).toBe(0);
  expect((await command(['--content-type', ' text/plain '])).code).toBe(0);
  expect(new Set(h.uploadKeys).size).toBe(3); await counts(3);
  const forced = await h.script(`import{Storage}from'./cli/storage.mjs';import{upload}from'./cli/upload.mjs';import{diagnostic}from'./cli/errors.mjs';try{await upload(await new Storage().init(),process.env.SUPERVISOR_SERVER,process.argv[1],{taskId:'synthetic:upload',name:'conflict.bin'},{keyOverride:process.argv[2]});}catch(e){console.error(diagnostic(e));process.exitCode=1;}`, [path, originalKey]);
  expect(forced.stderr.trim()).toBe('idempotency_conflict'); expect(forced.stdout).toBe(''); expect(h.uploadKeys).toHaveLength(4); await counts(3);
});
it('same bytes and effective metadata from different paths have same fingerprint; all other effective inputs isolate keys', () => {
  const bytes = Buffer.from('synthetic');
  const a = uploadMetadata('/one/same.bin', { taskId: 'synthetic:a', contentType: ' TEXT/PLAIN ' }, bytes);
  const b = uploadMetadata('/two/same.bin', { taskId: 'synthetic:a', contentType: 'text/plain' }, bytes);
  expect(fingerprint('https://example.invalid/mcp', a)).toBe(fingerprint('https://example.invalid/mcp', b));
  for (const patch of [{ name: 'other.bin' }, { contentType: 'image/png' }, { taskId: 'synthetic:b' }]) expect(fingerprint('https://example.invalid/mcp', { ...a, ...patch })).not.toBe(fingerprint('https://example.invalid/mcp', a));
  expect(fingerprint('https://other.invalid/mcp', a)).not.toBe(fingerprint('https://example.invalid/mcp', a));
});
it('bounded upload_pending retries preserve key and stdout prints only after commit', async () => {
  const path = await start(false); h.pending = 2;
  const result = await h.client(['upload', path, '--task', 'synthetic:upload']); expect(result.code).toBe(0); expect(h.uploadKeys).toHaveLength(3); expect(new Set(h.uploadKeys).size).toBe(1); clean(result);
});
it('flag off surfaces attachments not enabled with no raw body', async () => {
  const path = await start(true, false);
  const result = await h.client(['upload', path, '--task', 'synthetic:upload']); expect(result.stderr.trim()).toBe('attachments_disabled: attachments not enabled'); expect(result.stdout).toBe(''); clean(result);
});
it('wrong-app token is rejected by real Worker with no mutation', async () => {
  const path = await start(); h.mode = 'wrong-app';
  const result = await h.client(['upload', path, '--task', 'synthetic:upload']); expect(result.stderr.trim()).toBe('forbidden'); expect(result.stdout).toBe(''); await counts(0); clean(result);
});
it('401 refreshes once with a new generation and exact resource; second 401 is unauthorized', async () => {
  const path = await start(false); h.rejectBearer = true;
  const result = await h.client(['upload', path, '--task', 'synthetic:upload']); expect(result.code).toBe(0); expect(h.refreshes).toBe(1); clean(result);
  expect(h.calls.filter(c => c.path === '/token').every(c => c.body.resource === h.resource)).toBe(true);
  h.always401 = true;
  const rejected = await h.client(['upload', path, '--task', 'synthetic:upload', '--name', 'different.bin']);
  expect(rejected.stderr.trim()).toBe('unauthorized'); expect(h.refreshes).toBe(2); clean(rejected);
});
it('parallel processes atomically select one receipt key and real Worker commits one file/link', async () => {
  const path = await start();
  // Barrier sits at the real upload receipt selection, before anyone can print/remove that key.
  const barrier = join(h.dir, 'barrier'); await mkdir(barrier);
  const source = `import{Storage}from'./cli/storage.mjs';import{upload}from'./cli/upload.mjs';import{writeFile,readdir}from'node:fs/promises';import{setTimeout}from'node:timers/promises';const s=await new Storage().init(),receipt=s.receipt.bind(s);s.receipt=async fp=>{const key=await receipt(fp);await writeFile(process.argv[2]+'/'+process.pid,'');while((await readdir(process.argv[2])).length<4)await setTimeout(10);return key;};await upload(s,process.env.SUPERVISOR_SERVER,process.argv[1],{taskId:'synthetic:upload'});`;
  const result = await Promise.all(Array.from({ length: 4 }, () => h.script(source, [path, barrier])));
  for (const value of result) { expect(value.stderr).toBe(''); expect(value.code).toBe(0); clean(value); }
  expect(new Set(h.uploadKeys).size).toBe(1); await counts();
  expect(new Set(result.map(r => JSON.parse(r.stdout).file.id)).size).toBe(1);
});
it('two simultaneous 401s re-read generation and make exactly one refresh request', async () => {
  const path = await start(false); h.rejectBearer = true;
  const results = await Promise.all([h.client(['upload', path, '--task', 'synthetic:upload']), h.client(['upload', path, '--task', 'synthetic:other'])]);
  for (const result of results) { expect(result.code).toBe(0); clean(result); }
  expect(h.refreshes).toBe(1);
});
it('failed stdout retains the key and throws only output_error, never the thrown canary', async () => {
  const path = await start(false);
  const failed = await h.script(`import{Storage}from'./cli/storage.mjs';import{upload}from'./cli/upload.mjs';try{await upload(await new Storage().init(),process.env.SUPERVISOR_SERVER,process.argv[1],{taskId:'synthetic:upload'},{print:()=>{throw new Error(process.env.TEST_THROW_CANARY)}});}catch(e){console.error(e.message);process.exitCode=1;}`, [path], { TEST_THROW_CANARY: canaries.access });
  expect(failed.stderr.trim()).toBe('output_error'); expect(failed.stdout).toBe(''); clean(failed);
  expect(await readdir(join(h.env.XDG_CONFIG_HOME, 'supervisor', 'receipts'))).toHaveLength(1);
});
