import { afterEach, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Storage, entryId, digest } from '../storage.mjs';
import { harness, loginScript, canaries } from './harness.mjs';
let dirs = [], h;
afterEach(async () => { await h?.close(); h = undefined; await Promise.all(dirs.map(path => fs.rm(path, { force: true, recursive: true }))); dirs = []; });
async function tree() {
  const dir = await fs.mkdtemp(join(homedir(), '.supervisor-storage-test-')); dirs.push(dir);
  const configHome = join(dir, '.config'); await fs.mkdir(configHome, { mode: 0o755 }); await fs.chmod(configHome, 0o755);
  return { dir, configHome, storage: await new Storage({ configHome }).init() };
}
const id = digest('synthetic-entry');
it('accepts normal ancestors incl. 0755 .config and root-owned /home style parents; creates exact private modes independent of umask', async () => {
  const { configHome, storage } = await tree();
  const stat = async path => {
    const info = await fs.lstat(path);
    if (path === await fs.realpath(configHome)) return Object.assign(Object.create(info), { uid: 0, mode: 0o40755 });
    return info;
  };
  const s = await new Storage({ configHome, stat }).init();
  await s.locked(id, () => s.writeEntry(id, { synthetic: true }));
  for (const path of [s.root, join(s.root, 'oauth'), join(s.root, 'receipts')]) expect((await fs.lstat(path)).mode & 0o7777).toBe(0o700);
  expect((await fs.lstat(s.path('oauth', id))).mode & 0o7777).toBe(0o600);
  expect((await fs.lstat(configHome)).mode & 0o7777).toBe(0o755);
  const restrictive = await hForUmask(configHome);
  expect(restrictive.code).toBe(0);
  expect((await fs.lstat(storage.path('receipts', id))).mode & 0o7777).toBe(0o600);
});
async function hForUmask(configHome) {
  const { child } = await import('./harness.mjs');
  return child(['--input-type=module', '-e', `import {Storage} from './cli/storage.mjs';process.umask(0o777);const s=await new Storage().init();await s.receipt('${id}');`], { ...process.env, XDG_CONFIG_HOME: configHome });
}
it('resolves symlinked ancestors like macOS /var -> /private/var', async () => {
  const { dir, configHome } = await tree(); const alias = join(dir, 'alias'); await fs.symlink(configHome, alias);
  await expect(new Storage({ configHome: alias }).init()).resolves.toBeInstanceOf(Storage);
});
it.each(['root-mode', 'file-mode', 'root-symlink', 'file-symlink', 'receipt-symlink', 'dir-symlink', 'ancestor-write', 'foreign-root', 'foreign-file', 'lock-mode'])('rejects %s without fixing existing modes', async scenario => {
  const { dir, configHome, storage: s } = await tree();
  await s.locked(id, () => s.writeEntry(id, { synthetic: true }));
  let action = () => s.locked(id, () => s.read('oauth', id));
  if (scenario === 'root-mode') await fs.chmod(s.root, 0o755);
  if (scenario === 'file-mode') await fs.chmod(s.path('oauth', id), 0o644);
  if (scenario === 'ancestor-write') await fs.chmod(configHome, 0o775);
  if (scenario === 'root-symlink') { await fs.rename(s.root, join(dir, 'other')); await fs.symlink(join(dir, 'other'), s.root); }
  if (scenario === 'dir-symlink') { await fs.rename(join(s.root, 'oauth'), join(s.root, 'other')); await fs.symlink(join(s.root, 'other'), join(s.root, 'oauth')); }
  if (scenario === 'file-symlink') { await fs.rename(s.path('oauth', id), join(dir, 'other.json')); await fs.symlink(join(dir, 'other.json'), s.path('oauth', id)); }
  if (scenario === 'receipt-symlink') { await fs.symlink(s.path('oauth', id), s.path('receipts', id)); action = () => s.receipt(id); }
  if (scenario === 'lock-mode') {
    const lock = s.path('oauth', id) + '.lock';
    await fs.writeFile(lock, '{}', { mode: 0o600 });
    await fs.chmod(lock, 0o644); // Set the invalid fixture mode independently of umask.
  }
  if (scenario.startsWith('foreign')) {
    const target = scenario === 'foreign-root' ? s.root : s.path('oauth', id);
    const injected = new Storage({ configHome, stat: async path => { const info = await fs.lstat(path); return path === target ? Object.assign(Object.create(info), { uid: s.uid + 1 }) : info; } });
    action = () => injected.init().then(() => injected.locked(id, () => injected.read('oauth', id)));
  }
  await expect(action()).rejects.toThrow('insecure_storage');
  if (scenario === 'root-mode') expect((await fs.lstat(s.root)).mode & 0o777).toBe(0o755);
  if (scenario === 'file-mode') expect((await fs.lstat(s.path('oauth', id))).mode & 0o777).toBe(0o644);
  if (scenario === 'lock-mode') expect((await fs.lstat(s.path('oauth', id) + '.lock')).mode & 0o777).toBe(0o644);
});
it('crash before rename preserves the old cache, generation increments and tmp is never observed as an entry', async () => {
  const { storage: s, configHome } = await tree();
  await s.locked(id, () => s.writeEntry(id, { marker: 'old' }));
  const crashing = new Storage({ configHome, beforeRename: () => { throw new Error(canaries.access); } });
  await expect(crashing.locked(id, () => crashing.writeEntry(id, { marker: 'new' }))).rejects.toThrow('storage_error');
  expect(await s.locked(id, () => s.read('oauth', id))).toEqual({ marker: 'old', generation: 1 });
  const next = await s.locked(id, () => s.writeEntry(id, { marker: 'next' })); expect(next.generation).toBe(2);
});
it('reclaims only dead, old locks; live and young locks time out', async () => {
  const { storage: s } = await tree(); const lock = s.path('oauth', id) + '.lock';
  for (const [pid, old, succeeds] of [[process.pid, true, false], [2147483647, false, false], [2147483647, true, true]]) {
    await fs.writeFile(lock, JSON.stringify({ pid }), { mode: 0o600 });
    if (old) await fs.utimes(lock, new Date(0), new Date(0));
    const operation = s.locked(id, async () => 'ok', { timeout: 60, staleMs: 1000 });
    if (succeeds) await expect(operation).resolves.toBe('ok'); else { await expect(operation).rejects.toThrow('lock_timeout'); await fs.unlink(lock); }
  }
});
const credentialScript = `import {Storage} from './cli/storage.mjs'; import {findEntry,credential} from './cli/oauth.mjs'; import {diagnostic} from './cli/errors.mjs';try{const s=await new Storage().init(),r=process.env.SUPERVISOR_SERVER;const v=await credential(s,await findEntry(s,r),r);console.log(JSON.stringify({generation:v.generation,ok:!!v.token}));}catch(e){console.error(diagnostic(e));process.exitCode=1;}`;
it('two processes refresh once, re-read under lock and retain rotation, then preserve old refresh token if omitted', async () => {
  h = await harness(); h.expires = 30; expect((await h.script(loginScript)).code).toBe(0);
  const results = await Promise.all([h.script(credentialScript), h.script(credentialScript)]);
  expect(h.refreshes).toBe(1); for (const r of results) { expect(r.stderr).toBe(''); expect(JSON.parse(r.stdout)).toEqual({ generation: 2, ok: true }); }
  const s = await new Storage({ configHome: h.env.XDG_CONFIG_HOME }).init(), id = entryId(h.issuer, h.resource);
  await s.locked(id, async () => { const e = await s.read('oauth', id); expect(e.tokens.refresh_token).toBe(h.refresh); await s.writeEntry(id, { ...e, tokens: { ...e.tokens, expires_at: 0 } }); });
  h.mode = 'no-rotation'; expect((await h.script(credentialScript)).code).toBe(0);
  expect(await s.locked(id, async () => (await s.read('oauth', id)).tokens.refresh_token)).toBe('synthetic-rotated-refresh-1');
});
it('invalid_grant drops tokens and requires login; logout is local and deletes registration as well', async () => {
  h = await harness(); h.expires = 30; expect((await h.script(loginScript)).code).toBe(0); h.mode = 'invalid-grant';
  const result = await h.script(credentialScript); expect(result.stderr.trim()).toBe('login_required: run supervisor login');
  const s = await new Storage({ configHome: h.env.XDG_CONFIG_HOME }).init(), id = entryId(h.issuer, h.resource);
  const entry = await s.locked(id, () => s.read('oauth', id)); expect(entry.tokens).toBeUndefined(); expect(entry.registration).toBeDefined();
  const count = h.calls.length; expect((await h.client(['logout'])).code).toBe(0); expect(h.calls).toHaveLength(count); expect(h.revocations).toBe(0);
  expect(await s.locked(id, () => s.read('oauth', id))).toBeNull();
  expect((await h.script(credentialScript)).stderr.trim()).toBe('login_required: run supervisor login');
});

it('logout waits for an in-flight refresh, deletes it, and later upload cannot recreate the cache', async () => {
  h = await harness(); h.expires = 30; expect((await h.script(loginScript)).code).toBe(0);
  const refresh = h.script(credentialScript);
  await expect.poll(() => h.refreshes).toBe(1);
  const loggedOut = h.client(['logout']);
  expect((await refresh).code).toBe(0); expect((await loggedOut).code).toBe(0);
  expect((await h.script(credentialScript)).stderr.trim()).toBe('login_required: run supervisor login');
  const s = await new Storage({ configHome: h.env.XDG_CONFIG_HOME }).init(); expect(await s.ids()).toEqual([]);
});
it('N processes select the same receipt UUID; existing wrong receipt mode is rejected', async () => {
  h = await harness();
  const source = `import{Storage}from'./cli/storage.mjs';const s=await new Storage().init();console.log(await s.receipt('${id}'));`;
  const results = await Promise.all(Array.from({ length: 6 }, () => h.script(source)));
  expect(results.every(r => r.code === 0)).toBe(true); expect(new Set(results.map(r => r.stdout)).size).toBe(1);
  const s = await new Storage({ configHome: h.env.XDG_CONFIG_HOME }).init();
  await fs.chmod(s.path('receipts', id), 0o644); await expect(s.receipt(id)).rejects.toThrow('insecure_storage');
});

it('a process crash after fsync but before rename leaves the previous entry valid', async () => {
  h = await harness();
  const s = await new Storage({ configHome: h.env.XDG_CONFIG_HOME }).init();
  await s.locked(id, () => s.writeEntry(id, { marker: 'old' }));
  const result = await h.script(`import{Storage}from'./cli/storage.mjs';const s=await new Storage({beforeRename:()=>process.exit(42)}).init();await s.locked('${id}',()=>s.writeEntry('${id}',{marker:'new'}));`);
  expect(result.code).toBe(42);
  const lock = s.path('oauth', id) + '.lock';
  // The dead lock must meet the age rule before automatic reclamation.
  await fs.utimes(lock, new Date(0), new Date(0));
  expect(await s.locked(id, () => s.read('oauth', id))).toEqual({ marker: 'old', generation: 1 });
  expect(await s.ids()).toEqual([id]);
  expect((await fs.readdir(join(s.root, 'oauth'))).some(name => name.startsWith('.tmp-'))).toBe(true);
});
it('stale reclamation cannot delete a replacement owner even when an inode is reused', async () => {
  const { storage: s, configHome } = await tree(); const lock = s.path('oauth', id) + '.lock';
  await fs.writeFile(lock, JSON.stringify({ pid: 2147483647, nonce: 'old' }), { mode: 0o600 });
  await fs.utimes(lock, new Date(0), new Date(0));
  const raced = new Storage({ configHome });
  const readRecord = raced.lockRecord.bind(raced); let checks = 0;
  raced.lockRecord = async path => {
    if (path === lock && ++checks === 2) await fs.writeFile(lock, JSON.stringify({ pid: process.pid, nonce: 'replacement' }));
    return readRecord(path);
  };
  await expect(raced.locked(id, () => 'must not acquire', { timeout: 60, staleMs: 1000 })).rejects.toThrow('lock_timeout');
  expect(JSON.parse(await fs.readFile(lock, 'utf8')).nonce).toBe('replacement');
});

it.each(['reclaim', 'lock'].flatMap(kind => ['new-inode', 'reused-inode'].map(inode => [kind, inode])))('preserves a live replacement %s after the last stale read (%s)', async (kind, inode) => {
  const { storage: s, configHome } = await tree(), lock = s.path('oauth', id) + '.lock';
  const target = kind === 'reclaim' ? lock + '.reclaim' : lock;
  await fs.writeFile(target, JSON.stringify({ pid: 2147483647, nonce: 'stale' }), { mode: 0o600 });
  await fs.utimes(target, new Date(0), new Date(0));
  const raced = new Storage({ configHome }), readRecord = raced.lockRecord.bind(raced);
  let reads = 0, entered = false, swapped = false;
  raced.lockRecord = async path => {
    const record = await readRecord(path);
    // Swap AFTER the final snapshot has been read, before the removal. Writing
    // in place deterministically models inode reuse, including identical mtime.
    if (path === target && ++reads === 2) {
      const raw = JSON.stringify({ pid: process.pid, nonce: 'replacement-reclaimer' });
      if (inode === 'new-inode') {
        const replacement = target + '.replacement';
        await fs.writeFile(replacement, raw, { mode: 0o600 });
        await fs.rename(replacement, target);
      } else await fs.writeFile(target, raw);
      await fs.utimes(target, new Date(0), new Date(0));
      if (inode === 'reused-inode') expect((await fs.lstat(target)).ino).toBe(record.info.ino);
      swapped = true;
    }
    return record;
  };
  const result = await raced.locked(id, () => { entered = true; }, { timeout: 80, staleMs: 1000 }).then(() => 'entered', error => error.code);
  expect(swapped).toBe(true);
  expect(result).toBe('lock_timeout'); // In particular, never storage_error.
  expect(entered).toBe(false);
  expect(JSON.parse(await fs.readFile(target, 'utf8')).nonce).toBe('replacement-reclaimer');
});

it.each(['reclaim', 'lock'])('restores a displaced %s without clobbering a later publication', async kind => {
  const { storage: s } = await tree(), lock = s.path('oauth', id) + '.lock';
  const target = kind === 'reclaim' ? lock + '.reclaim' : lock;
  const write = nonce => fs.writeFile(target, JSON.stringify({ pid: process.pid, nonce }), { mode: 0o600 });
  await fs.writeFile(target, '{}', { mode: 0o600 }); await fs.utimes(target, new Date(0), new Date(0));
  const snapshot = await s.lockRecord(target);
  await write('displaced');
  const readRecord = s.lockRecord.bind(s); let restored = false;
  s.lockRecord = async path => {
    const record = await readRecord(path);
    if (path.startsWith(target + '.retired-')) { await write('successor'); restored = true; }
    return record;
  };
  expect(await s.retireLock(target, snapshot, record => s.staleLock(record, 100))).toBe(false);
  expect(restored).toBe(true);
  expect(JSON.parse(await fs.readFile(target, 'utf8')).nonce).toBe('successor');
  expect((await fs.readdir(join(s.root, 'oauth'))).some(name => name.includes('.retired-'))).toBe(false);
  let entered = false;
  await expect(s.locked(id, () => { entered = true; }, { timeout: 60, staleMs: 100 })).rejects.toMatchObject({ code: 'lock_timeout' });
  expect(entered).toBe(false);
});

it.each(['', '{"pid":'])('recovers an old incomplete orphan lock %j', async raw => {
  const { storage: s } = await tree(), lock = s.path('oauth', id) + '.lock';
  await fs.writeFile(lock, raw, { mode: 0o600 }); await fs.utimes(lock, new Date(0), new Date(0));
  expect(await s.locked(id, () => 'recovered', { timeout: 1000, staleMs: 100 })).toBe('recovered');
  await expect(fs.lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each(['', '{"pid":', JSON.stringify({ pid: 2147483647, nonce: 'dead-reclaimer' })])('recovers orphan reclaimer %j alongside an old empty lock', async raw => {
  const { storage: s } = await tree(), lock = s.path('oauth', id) + '.lock', guard = lock + '.reclaim';
  for (const [path, value] of [[lock, ''], [guard, raw]]) {
    await fs.writeFile(path, value, { mode: 0o600 }); await fs.utimes(path, new Date(0), new Date(0));
  }
  expect(await s.locked(id, () => 'recovered', { timeout: 1000, staleMs: 100 })).toBe('recovered');
  await expect(fs.lstat(guard)).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each(['', '{"pid":'])('waits through the create/write window %j without storage errors or stealing the live lock', async raw => {
  const { storage: s } = await tree(), lock = s.path('oauth', id) + '.lock';
  const writer = await fs.open(lock, 'wx', 0o600); let entered = false;
  await writer.writeFile(raw);
  const waiting = s.locked(id, () => { entered = true; }, { timeout: 1000, staleMs: 5000 });
  try {
    await new Promise(resolve => setTimeout(resolve, 60)); expect(entered).toBe(false);
    await writer.truncate(0); await writer.write(JSON.stringify({ pid: process.pid, nonce: 'live' }), 0, 'utf8'); await writer.sync();
    // Even an old complete lock remains busy while its PID is live.
    await fs.utimes(lock, new Date(0), new Date(0));
    await new Promise(resolve => setTimeout(resolve, 60)); expect(entered).toBe(false);
  } finally { await writer.close(); await fs.unlink(lock); }
  await waiting; expect(entered).toBe(true);
});
it('publishes a complete lock only after temporary owner JSON is written and synced', async () => {
  const { storage: s, configHome } = await tree(), lock = s.path('oauth', id) + '.lock';
  const originalTemp = s.temp.bind(s); let release, ready;
  const blocked = new Promise(resolve => { release = resolve; });
  const created = new Promise(resolve => { ready = resolve; });
  s.temp = async (...args) => { const temp = await originalTemp(...args); ready(); await blocked; return temp; };
  const a = s.locked(id, () => 'A'); await created;
  try {
    await expect(fs.lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    const other = new Storage({ configHome });
    expect(await other.locked(id, async () => {
      expect(JSON.parse(await fs.readFile(lock, 'utf8')).pid).toBe(process.pid); return 'B';
    })).toBe('B');
  } finally { release(); }
  expect(await a).toBe('A');
});
it('keeps an old live reclaimer and a young empty reclaimer busy', async () => {
  const { storage: s } = await tree(), guard = s.path('oauth', id) + '.lock.reclaim';
  for (const [raw, old] of [[JSON.stringify({ pid: process.pid }), true], ['', false]]) {
    await fs.writeFile(guard, raw, { mode: 0o600 }); if (old) await fs.utimes(guard, new Date(0), new Date(0));
    await expect(s.locked(id, () => 'must not enter', { timeout: 60, staleMs: 5000 })).rejects.toThrow('lock_timeout');
    await fs.unlink(guard);
  }
});
it('serializes concurrent processes recovering stale lock and reclaimer orphans', async () => {
  h = await harness(); const s = await new Storage({ configHome: h.env.XDG_CONFIG_HOME }).init();
  const lock = s.path('oauth', id) + '.lock';
  for (const path of [lock, lock + '.reclaim']) {
    await fs.writeFile(path, '', { mode: 0o600 }); await fs.utimes(path, new Date(0), new Date(0));
  }
  const marker = join(s.root, 'inside');
  const source = `import{Storage}from'./cli/storage.mjs';import*as fs from'node:fs/promises';const s=await new Storage().init();await s.locked('${id}',async()=>{const p=s.root+'/inside';const fd=await fs.open(p,'wx',0o600);await new Promise(r=>setTimeout(r,20));await fd.close();await fs.unlink(p);console.log('ok');});`;
  const results = await Promise.all(Array.from({ length: 8 }, () => h.script(source)));
  expect(results).toEqual(Array.from({ length: 8 }, () => ({ code: 0, stdout: 'ok\n', stderr: '' })));
  await expect(fs.lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});
