import { validReleaseRepository, latestSchema, parseStable, updateNotice, validUpdateUrl, type UpdateNotice } from '@supervisor/core/release';
export type UpdateEnv = { UPDATE_CHECK_ENABLED?: string; UPDATE_CHECK_URL?: string; UPDATE_CHECK_REPOSITORY?: string };
// Valid metadata only says which release was latest when it was read; a newer release can be
// published at any time, so it must not hide that release for long (releases can be hours apart).
const SUCCESS_TTL = 15 * 60 * 1000;
const UNAVAILABLE_TTL = 15 * 60 * 1000;
const FAILURE_TTL = 5 * 60 * 1000;
// Cache API entries outlive deployments; never trust one for longer than the current policy allows.
const MAX_TTL = Math.max(SUCCESS_TTL, UNAVAILABLE_TTL, FAILURE_TTL);
type Entry = { expires: number; value: unknown };
type Context = Pick<ExecutionContext, 'waitUntil'>;
// A separate authenticated endpoint keeps all network and cache work off the data path.
export function createReleaseCheck(fetcher: typeof fetch = fetch, cache?: Cache) {
  const memory = new Map<string, Entry>();
  const pending = new Map<string, Promise<UpdateNotice>>();
  return async (version: string, env: UpdateEnv = {}, ctx?: Context): Promise<UpdateNotice> => {
    const repository = env.UPDATE_CHECK_REPOSITORY;
    if (env.UPDATE_CHECK_ENABLED === 'false' || !validReleaseRepository(repository) || !parseStable(version)) return { available: false };
    const url = env.UPDATE_CHECK_URL ?? `https://github.com/${repository}/releases/latest/download/latest.json`;
    if (!validUpdateUrl(url)) return { available: false };
    const notice = (value: unknown): UpdateNotice => {
      const result = updateNotice(version, value);
      return result.available ? { ...result, notesUrl: `https://github.com/${repository}/releases/tag/v${result.latest}`, howToUpdateUrl: `https://github.com/${repository}/blob/v${result.latest}/docs/releases.md#upgrade` } : result;
    };
    const key = `${repository}#${url}#${version}`;
    const hit = memory.get(key);
    if (hit && hit.expires > Date.now()) return notice(hit.value);
    if (pending.has(key)) return pending.get(key)!;
    const controller = new AbortController();
    // Workers have no ambient cookie jar; omit also makes the policy explicit in browser-compatible runtimes.
    const init = { method: 'GET', redirect: 'follow' as const, credentials: 'omit' as const, headers: { 'User-Agent': `supervisor/${version}` }, signal: controller.signal };
    const request = new Request(url, init);
    const remember = (value: unknown, ttl: number): UpdateNotice => {
      const entry = { expires: Date.now() + ttl, value };
      memory.set(key, entry);
      if (cache && ctx) {
        // The response must never wait for a cache write; Workers may cancel untracked work.
        ctx.waitUntil(Promise.resolve().then(() => cache.put(request, Response.json(entry, {
          headers: { 'Cache-Control': `public, max-age=${ttl / 1000}` },
        }))).catch(() => {}));
      }
      return notice(value);
    };
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<UpdateNotice>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(remember(null, FAILURE_TTL));
      }, 2000);
    });
    const work = (async (): Promise<UpdateNotice> => {
      try {
        const cached = await cache?.match(request);
        if (controller.signal.aborted) return { available: false };
        if (cached) {
          const entry = await cached.json() as Entry;
          if (controller.signal.aborted) return { available: false };
          if (entry && Number.isFinite(entry.expires) && entry.expires > Date.now() && entry.expires - Date.now() <= MAX_TTL &&
              (entry.value === null || latestSchema.safeParse(entry.value).success)) {
            memory.set(key, entry);
            return notice(entry.value);
          }
        }
        const response = await fetcher(request);
        if (controller.signal.aborted) return { available: false };
        if (!response.ok) return remember(null, response.status === 404 ? UNAVAILABLE_TTL : FAILURE_TTL);
        let value: unknown;
        try { value = await response.json(); }
        catch { if (!controller.signal.aborted) return remember(null, UNAVAILABLE_TTL); return { available: false }; }
        if (controller.signal.aborted) return { available: false };
        const parsed = latestSchema.safeParse(value);
        return parsed.success ? remember(parsed.data, SUCCESS_TTL) : remember(null, UNAVAILABLE_TTL);
      } catch {
        return controller.signal.aborted ? { available: false } : remember(null, FAILURE_TTL);
      }
    })();
    // Cache reads/body parsing can also outlive the deadline; keep their cleanup alive.
    ctx?.waitUntil(work.then(() => {}));
    const result = Promise.race([work, timeout]).finally(() => { clearTimeout(timer); pending.delete(key); });
    pending.set(key, result);
    return result;
  };
}
let check: ReturnType<typeof createReleaseCheck> | undefined;
export function releaseNotice(version: string, env: UpdateEnv, ctx: Context) {
  check ??= createReleaseCheck(fetch, caches.default);
  return check(version, env, ctx);
}
