import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError, fail } from './errors.mjs';
export const digest = value => createHash('sha256').update(value).digest('hex');
export const entryId = (issuer, resource) => digest(`${issuer}\n${resource}`);
const missing = error => error?.code === 'ENOENT';
const nofollow = constants.O_NOFOLLOW;
const safe = async fn => { try { return await fn(); } catch (error) { if (error instanceof CliError) throw error; fail('storage_error'); } };

export class Storage {
  constructor({ configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), uid = process.getuid(), stat = fs.lstat, beforeRename } = {}) {
    this.root = resolve(configHome, 'supervisor'); this.uid = uid; this.stat = stat; this.beforeRename = beforeRename;
  }
  async check(path, directory) {
    const info = await this.stat(path);
    if (info.isSymbolicLink() || info.uid !== this.uid || (info.mode & 0o7777) !== (directory ? 0o700 : 0o600) || !(directory ? info.isDirectory() : info.isFile())) fail('insecure_storage');
    return info;
  }
  async ancestors() {
    // Resolve ancestors (e.g. macOS /var -> /private/var), but never the private root.
    let parent = dirname(this.root), absent = [];
    while (true) {
      try { parent = await fs.realpath(parent); break; }
      catch (error) { if (!missing(error)) throw error; absent.push(parent); parent = dirname(parent); }
    }
    for (let path = parent; ; path = dirname(path)) {
      const info = await this.stat(path);
      if (!info.isDirectory() || ![this.uid, 0].includes(info.uid) || (info.mode & 0o022)) fail('insecure_storage');
      if (path === parse(path).root) break;
    }
    for (const path of absent.reverse()) {
      try { await fs.mkdir(path, { mode: 0o700 }); await fs.chmod(path, 0o700); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    // Recheck the now-existing parent chain, including raced creations.
    const real = await fs.realpath(dirname(this.root));
    for (let path = real; ; path = dirname(path)) {
      const info = await this.stat(path);
      if (!info.isDirectory() || ![this.uid, 0].includes(info.uid) || (info.mode & 0o022)) fail('insecure_storage');
      if (path === parse(path).root) break;
    }
  }
  async directory(path) {
    try { await fs.mkdir(path, { mode: 0o700 }); await fs.chmod(path, 0o700); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await this.check(path, true);
  }
  async init() { return safe(async () => {
    await this.ancestors();
    await this.directory(this.root);
    for (const name of ['oauth', 'receipts']) await this.directory(join(this.root, name));
    return this;
  }); }
  path(area, id) {
    if (!['oauth', 'receipts'].includes(area) || !/^[a-f0-9]{64}$/.test(id)) fail('storage_error');
    return join(this.root, area, `${id}.json`);
  }
  async validate(area) { await this.ancestors(); await this.check(this.root, true); await this.check(join(this.root, area), true); }
  async readPath(path) {
    try { await this.check(path, false); } catch (error) { if (missing(error)) return null; throw error; }
    const handle = await fs.open(path, constants.O_RDONLY | nofollow);
    try {
      const info = await handle.stat();
      if (info.uid !== this.uid || (info.mode & 0o7777) !== 0o600 || !info.isFile() || info.size > 65_536) fail('insecure_storage');
      return JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
  }
  async read(area, id) { return safe(async () => { await this.validate(area); return this.readPath(this.path(area, id)); }); }
  async temp(area, value) {
    const path = join(this.root, area, `.tmp-${randomUUID()}`);
    const handle = await fs.open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | nofollow, 0o600);
    try {
      // Only a newly created descriptor is adjusted; existing entries are never repaired.
      await handle.chmod(0o600); await this.check(path, false);
      await handle.writeFile(JSON.stringify(value)); await handle.sync();
    } finally { await handle.close(); }
    return path;
  }
  async syncDir(area) { const fd = await fs.open(join(this.root, area), constants.O_RDONLY); try { await fd.sync(); } finally { await fd.close(); } }
  async writeEntry(id, value) { return safe(async () => {
    await this.validate('oauth');
    const path = this.path('oauth', id), old = await this.read('oauth', id);
    const entry = { ...value, generation: (old?.generation ?? 0) + 1 };
    const temp = await this.temp('oauth', entry);
    try {
      await this.beforeRename?.(temp);
      // Validate the destination again before replacement.
      try { await this.check(path, false); } catch (error) { if (!missing(error)) throw error; }
      await fs.rename(temp, path); await this.syncDir('oauth');
    } finally { await fs.rm(temp, { force: true }); }
    return entry;
  }); }
  async remove(area, id) { return safe(async () => {
    await this.validate(area); const path = this.path(area, id);
    try { await this.check(path, false); await fs.unlink(path); await this.syncDir(area); }
    catch (error) { if (!missing(error)) throw error; }
  }); }
  async receipt(fingerprint) { return this.locked(digest(`receipt\n${fingerprint}`), () => safe(async () => {
    await this.validate('receipts'); const path = this.path('receipts', fingerprint);
    const temp = await this.temp('receipts', { idempotencyKey: randomUUID() });
    try {
      try { await fs.link(temp, path); await this.syncDir('receipts'); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const value = await this.read('receipts', fingerprint);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value?.idempotencyKey)) fail('insecure_storage');
      return value.idempotencyKey;
    } finally { await fs.rm(temp, { force: true }); }
  })); }
  async ids() { return safe(async () => { await this.validate('oauth'); return (await fs.readdir(join(this.root, 'oauth'))).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0, -5)); }); }
  async lockRecord(path) {
    await this.check(path, false);
    const handle = await fs.open(path, constants.O_RDONLY | nofollow);
    try {
      const info = await handle.stat();
      if (info.uid !== this.uid || (info.mode & 0o7777) !== 0o600 || !info.isFile() || info.size > 65_536) fail('insecure_storage');
      const raw = await handle.readFile('utf8');
      let owner;
      try { owner = JSON.parse(raw); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      return { info, raw, owner };
    } finally { await handle.close(); }
  }
  staleLock(record, staleMs) {
    if (Date.now() - record.info.mtimeMs <= staleMs) return false;
    const pid = record.owner?.pid;
    // New records are published atomically. Incomplete old records are crash
    // remnants of the former create-then-write protocol; young ones stay busy.
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  }
  sameLock(a, b) {
    return a.info.ino === b.info.ino && a.info.dev === b.info.dev &&
      a.info.mtimeMs === b.info.mtimeMs && a.raw === b.raw;
  }
  async publishLock(path) {
    const owner = { pid: process.pid, nonce: randomUUID() };
    // link is exclusive, like O_EXCL, but exposes only a complete, fsynced
    // owner record. A crash during temp creation cannot publish an empty lock.
    const temp = await this.temp('oauth', owner);
    try { await fs.link(temp, path); }
    finally { await fs.rm(temp, { force: true }); }
    return owner;
  }
  async removeOwnedLock(path, owner) {
    const current = await this.lockRecord(path);
    if (current.owner?.pid !== owner.pid || current.owner?.nonce !== owner.nonce) fail('storage_error');
    if (!await this.retireLock(path, current, record => record.owner?.pid === owner.pid && record.owner?.nonce === owner.nonce)) fail('storage_error');
  }
  async retireLock(path, snapshot, eligible) {
    const tombstone = path + `.retired-${randomUUID()}`;
    try { await fs.rename(path, tombstone); }
    catch (error) { if (missing(error)) return false; throw error; }
    let removed = false;
    try {
      const displaced = await this.lockRecord(tombstone);
      removed = this.sameLock(snapshot, displaced) && eligible(displaced);
      return removed;
    } finally {
      if (!removed) {
        // Never overwrite a later publication when restoring a displaced owner.
        // Residual window: Node has no identity-conditional rename/unlink. A
        // replacement can be absent between rename and restoration, allowing
        // another process to publish/acquire there; EEXIST keeps that successor.
        // This detects displacement and makes this attempt busy, but cannot
        // guarantee exclusion against arbitrary replacements in that window.
        // A crash before restoration can strand the displaced record here.
        try { await fs.link(tombstone, path); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      // Only our private name is unlinked, never the shared checked pathname.
      await fs.unlink(tombstone);
    }
  }
  async locked(id, fn, { timeout = 60_000, staleMs = 30_000 } = {}) { return safe(async () => {
    await this.validate('oauth');
    const path = this.path('oauth', id) + '.lock', reclaim = path + '.reclaim';
    const end = Date.now() + timeout; let owner;
    while (!owner) {
      await this.validate('oauth');
      try {
        const guard = await this.lockRecord(reclaim);
        if (this.staleLock(guard, staleMs)) {
          const current = await this.lockRecord(reclaim);
          if (this.sameLock(guard, current) && this.staleLock(current, staleMs)) await this.retireLock(reclaim, current, record => this.staleLock(record, staleMs));
        }
        if (Date.now() >= end) fail('lock_timeout');
        await delay(25); continue;
      } catch (error) { if (!missing(error)) throw error; }
      try {
        owner = await this.publishLock(path);
        // A reclaimer may have appeared after the initial guard check. Yield
        // our own new lock before entering the critical section in that case.
        try { await this.check(reclaim, false); }
        catch (error) { if (missing(error)) break; throw error; }
        await this.removeOwnedLock(path, owner); owner = undefined;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const previous = await this.lockRecord(path);
          if (this.staleLock(previous, staleMs)) {
            let guard;
            try {
              guard = await this.publishLock(reclaim);
              const current = await this.lockRecord(path);
              if (this.sameLock(previous, current) && this.staleLock(current, staleMs)) await this.retireLock(path, current, record => this.staleLock(record, staleMs));
            } catch (error) { if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error; }
            finally { if (guard) await this.removeOwnedLock(reclaim, guard); }
          }
        } catch (error) { if (!missing(error)) throw error; }
      }
      if (Date.now() >= end) fail('lock_timeout'); await delay(25);
    }
    try { return await fn(); }
    finally { await this.removeOwnedLock(path, owner); }
  }); }
}
