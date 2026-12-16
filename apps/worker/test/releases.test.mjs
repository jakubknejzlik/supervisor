import { afterEach, expect, it, vi } from 'vitest';
import { createReleaseCheck } from '../src/releases.ts';
import { dashboardData } from '../src/dashboard.ts';
import { parseStable } from '@supervisor/core/release';
import { readFileSync } from 'node:fs';
import { fixture } from './fixture.mjs';
import { runtime } from './runtime.mjs';
const configured = { UPDATE_CHECK_REPOSITORY: 'example-owner/supervisor' };
const metadataUrl = 'https://github.com/example-owner/supervisor/releases/latest/download/latest.json';
const latest = (version = '0.2.0') => ({ schema: 1, version, tag: `v${version}`, publishedAt: '2026-11-28T00:00:00Z', notesUrl: `https://github.com/example-owner/supervisor/releases/tag/v${version}` });
afterEach(() => vi.useRealTimers());
function context() {
  const tasks = [];
  return { waitUntil: vi.fn(task => tasks.push(task)), drain: () => Promise.all(tasks) };
}
it.each(['unknown', '', 'garbage', '0.0.0-dev', '0.1.0-rc.1', '0.1.0+build'])('installed version %s makes zero fetch or cache calls', async version => {
  const fetcher = vi.fn(); const cache = { match: vi.fn(), put: vi.fn() }; const ctx = context();
  expect(await createReleaseCheck(fetcher, cache)(version, configured, ctx)).toEqual({ available: false });
  expect(fetcher).not.toHaveBeenCalled(); expect(cache.match).not.toHaveBeenCalled(); expect(cache.put).not.toHaveBeenCalled();
});
it.each([['newer', '0.2.0', true], ['current', '0.1.0', false], ['prerelease', '0.2.0-rc.1', false]])('Worker release fetch handles %s metadata', async (_name, version, available) => {
  const fetcher = vi.fn(async () => Response.json(latest(version)));
  const notice = await createReleaseCheck(fetcher)('0.1.0', configured);
  expect(notice).toMatchObject({ available });
  if (available) expect(notice.howToUpdateUrl).toBe(`https://github.com/${configured.UPDATE_CHECK_REPOSITORY}/blob/v${version}/docs/releases.md#upgrade`);
  if (available) expect(notice.notesUrl).toBe(`https://github.com/${configured.UPDATE_CHECK_REPOSITORY}/releases/tag/v${version}`);
});
it('disabled check makes zero outbound requests even with a warm cache', async () => {
  const fetcher = vi.fn(async () => Response.json(latest()));
  const check = createReleaseCheck(fetcher);
  expect(await check('0.1.0', { ...configured, UPDATE_CHECK_ENABLED: 'false' })).toEqual({ available: false });
  expect(fetcher).not.toHaveBeenCalled();
  await check('0.1.0', configured); fetcher.mockClear();
  expect(await check('0.1.0', { ...configured, UPDATE_CHECK_ENABLED: 'false' })).toEqual({ available: false });
  expect(fetcher).not.toHaveBeenCalled();
});
it.each([
  ['404', () => new Response(null, { status: 404 })], ['network error', () => { throw new Error('offline'); }],
  ['invalid JSON', () => new Response('{')], ['invalid schema', () => Response.json({ version: '0.2.0' })],
])('unavailable metadata (%s) returns no notice and preserves dashboard payload', async (_name, response) => {
  expect(await createReleaseCheck(vi.fn(async () => response()))('0.1.0', configured)).toEqual({ available: false });
  expect(dashboardData({ version: 42, records: [] })).toMatchObject({ sourceRevision: 'do:42', build: { version: expect.any(String), commit: expect.any(String) }, records: [] });
});
it('two-second deadline aborts a hung fetch with fake timers while dashboard data returns immediately', async () => {
  vi.useFakeTimers(); let signal;
  const check = createReleaseCheck(vi.fn(request => { signal = request.signal; return new Promise(() => {}); }));
  const pending = check('0.1.0', configured);
  expect(dashboardData({ version: 4, records: [] }).sourceRevision).toBe('do:4');
  await vi.advanceTimersByTimeAsync(1999); expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1); expect(await pending).toEqual({ available: false }); expect(signal.aborted).toBe(true);
});
it('request contains only the public URL and version UA with no identity, hostname, body or credentials', async () => {
  const fetcher = vi.fn(async () => Response.json(latest()));
  await createReleaseCheck(fetcher)('0.1.0', configured);
  const [request] = fetcher.mock.calls[0];
  expect(request.url).toBe(metadataUrl); expect(new URL(request.url).search).toBe('');
  expect([...request.headers]).toEqual([['user-agent', 'supervisor/0.1.0']]);
  expect(request.headers.has('cookie')).toBe(false); expect(request.headers.has('authorization')).toBe(false);
  expect(request.credentials).toBe('omit'); expect(request.body).toBeNull(); expect(request.method).toBe('GET'); expect(request.redirect).toBe('follow');
  expect(JSON.stringify({ url: request.url, headers: [...request.headers] })).not.toContain('supervisor.example.invalid');
});
it('successful memory cache and simultaneous checks avoid a second fetch, then expire after fifteen minutes', async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => Response.json(latest())); const check = createReleaseCheck(fetcher);
  await Promise.all([check('0.1.0', configured), check('0.1.0', configured)]); await check('0.1.0', configured); expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(15 * 60 * 1000 - 1); await check('0.1.0', configured); expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1); await check('0.1.0', configured); expect(fetcher).toHaveBeenCalledTimes(2);
});
// Reported path (#144): each release was published within hours of the previous one, while a
// successful check that saw the installed version as latest was trusted for twelve hours.
it.each([['0.3.0', '0.4.0'], ['0.4.0', '0.5.0']])('installed v%s shows v%s within fifteen minutes of its publication, in this and a fresh isolate', async (installedVersion, published) => {
  vi.useFakeTimers(); let saved; let feed = installedVersion;
  const cache = { match: vi.fn(async () => saved?.clone()), put: vi.fn(async (_request, value) => { saved = value; }) };
  const fetcher = vi.fn(async () => Response.json(latest(feed))); const ctx = context();
  const check = createReleaseCheck(fetcher, cache);
  // Already on the latest stable release: no notice.
  expect(await check(installedVersion, configured, ctx)).toEqual({ available: false }); await ctx.drain();
  feed = published;
  await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
  const expected = { available: true, installed: installedVersion, latest: published, notesUrl: `https://github.com/example-owner/supervisor/releases/tag/v${published}` };
  expect(await createReleaseCheck(fetcher, cache)(installedVersion, configured, ctx)).toMatchObject(expected); await ctx.drain();
  // The first isolate's expired memory entry falls through to the refreshed Cache API entry.
  expect(await check(installedVersion, configured, ctx)).toMatchObject(expected);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('a Cache API entry kept by a previous deployment under a longer TTL cannot hide the next release', async () => {
  // The previous deployment (v0.4.0, twelve-hour policy) cached v0.4.0 as latest just before v0.5.0 was published.
  const previous = Response.json({ expires: Date.now() + 12 * 60 * 60 * 1000, value: latest('0.4.0') });
  const cache = { match: vi.fn(async () => previous.clone()), put: vi.fn(async () => {}) };
  const fetcher = vi.fn(async () => Response.json(latest('0.5.0'))); const ctx = context();
  expect(await createReleaseCheck(fetcher, cache)('0.4.0', configured, ctx)).toMatchObject({ available: true, installed: '0.4.0', latest: '0.5.0' });
  expect(fetcher).toHaveBeenCalledTimes(1); await ctx.drain();
  expect(await createReleaseCheck(vi.fn(async () => Response.json(latest('0.5.0'))), cache)('0.5.0', configured, ctx)).toEqual({ available: false });
});
it('Cache API hit avoids fetch in a fresh isolate and stores only validated metadata', async () => {
  const fetcher = vi.fn(async () => Response.json(latest())); let saved;
  const cache = { match: vi.fn(async () => saved?.clone()), put: vi.fn(async (_request, response) => { saved = response; }) };
  const ctx = context();
  expect((await createReleaseCheck(fetcher, cache)('0.1.0', configured, ctx)).available).toBe(true);
  await ctx.drain();
  expect(saved.headers.get('Cache-Control')).toBe('public, max-age=900');
  expect((await createReleaseCheck(fetcher, cache)('0.1.0', configured, ctx)).available).toBe(true); expect(fetcher).toHaveBeenCalledTimes(1);
});
it('invalid custom URL causes no fetch', async () => {
  const fetcher = vi.fn();
  for (const url of ['http://example.invalid/latest.json', 'https://example.invalid/latest.json?host=private', 'https://user:pass@example.invalid/latest.json']) expect(await createReleaseCheck(fetcher)('0.1.0', { ...configured, UPDATE_CHECK_URL: url })).toEqual({ available: false });
  expect(fetcher).not.toHaveBeenCalled();
});
const installed = JSON.parse(readFileSync('package.json')).version;
const newer = `${BigInt(installed.split('.')[0]) + 1n}.0.0`;
it.each([
  ['newer', () => Response.json(latest(newer)), true],
  ['current', () => Response.json(latest(installed)), false],
  ['prerelease', () => Response.json(latest(`${newer}-rc.1`)), false],
  ['404', () => new Response(null, { status: 404 }), false],
  ['network error', () => { throw new Error('offline'); }, false],
  ['invalid JSON', () => new Response('{'), false],
  ['disabled', () => { throw new Error('must not fetch'); }, false],
  ['unconfigured', () => { throw new Error('must not fetch'); }, false],
])('authenticated Worker serves dashboard and independent build/DO revisions for %s release check', async (name, response, available) => {
  const keys = await fixture(); let calls = 0;
  const mf = await runtime(keys.jwks, {
    extraBindings: { UPDATE_CHECK_REPOSITORY: name === 'unconfigured' ? '' : configured.UPDATE_CHECK_REPOSITORY, UPDATE_CHECK_ENABLED: String(name !== 'disabled') },
    outboundService: request => {
      calls++;
      expect(request.url).toBe(metadataUrl);
      expect(request.headers.get('user-agent')).toBe(`supervisor/${installed}`);
      for (const header of ['cookie', 'authorization', 'cf-access-jwt-assertion']) expect(request.headers.has(header)).toBe(false);
      expect(JSON.stringify([request.url, [...request.headers]])).not.toContain('127.0.0.1');
      return response();
    },
  });
  try {
    const headers = { 'Cf-Access-Jwt-Assertion': await keys.token() };
    const base = await mf.ready;
    expect((await mf.dispatchFetch(new URL('/', base), { headers })).status).toBe(200);
    const data = await mf.dispatchFetch(new URL('/api/data.json', base), { headers });
    expect(data.status).toBe(200); expect(await data.json()).toMatchObject({ build: { version: installed, commit: expect.any(String) }, sourceRevision: 'do:0' });
    const notice = await mf.dispatchFetch(new URL('/api/release.json', base), { headers });
    expect(await notice.json()).toMatchObject({ available: available && !!parseStable(installed) });
    expect(calls).toBe(['disabled', 'unconfigured'].includes(name) ? 0 : 1);
    expect((await mf.dispatchFetch(new URL('/api/data.json', base), { headers })).status).toBe(200);
  } finally { await mf.dispose(); }
});
it('a Cache API failure cannot throw or hide a valid fetched release', async () => {
  const cache = { match: async () => undefined, put: async () => { throw new Error('cache unavailable'); } };
  const ctx = context();
  expect((await createReleaseCheck(async () => Response.json(latest()), cache)('0.1.0', configured, ctx)).available).toBe(true);
  await ctx.drain();
});


it('cache writes are registered with waitUntil and never delay the response', async () => {
  let finish;
  const write = new Promise(resolve => { finish = resolve; });
  const cache = { match: async () => undefined, put: vi.fn(() => write) };
  const ctx = context();
  const check = createReleaseCheck(async () => Response.json(latest()), cache);
  expect((await check('0.1.0', configured, ctx)).available).toBe(true);
  expect(cache.put).toHaveBeenCalledTimes(1);
  let persisted = false;
  const background = ctx.drain().then(() => { persisted = true; });
  await Promise.resolve(); expect(persisted).toBe(false);
  finish(); await background; expect(persisted).toBe(true);
});

it.each([
  ['404', () => new Response(null, { status: 404 }), 15],
  ['invalid JSON', () => new Response('{'), 15],
  ['invalid schema', () => Response.json({ version: '0.2.0' }), 15],
  ['prerelease', () => Response.json(latest('0.2.0-rc.1')), 15],
  ['network error', () => { throw new Error('offline'); }, 5],
  ['server error', () => new Response(null, { status: 503 }), 5],
])('negative cache for %s survives a fresh isolate and refetches after its TTL', async (_name, response, minutes) => {
  vi.useFakeTimers(); let saved;
  const cache = { match: vi.fn(async () => saved?.clone()), put: vi.fn(async (_request, value) => { saved = value; }) };
  const fetcher = vi.fn(async () => response()); const ctx = context();
  const check = createReleaseCheck(fetcher, cache);
  expect(await check('0.1.0', configured, ctx)).toEqual({ available: false }); await ctx.drain();
  expect(saved.headers.get('Cache-Control')).toBe(`public, max-age=${minutes * 60}`);
  await vi.advanceTimersByTimeAsync(minutes * 60000 - 1);
  expect(await check('0.1.0', configured, ctx)).toEqual({ available: false });
  const fresh = createReleaseCheck(fetcher, cache);
  expect(await fresh('0.1.0', configured, ctx)).toEqual({ available: false });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await fresh('0.1.0', configured, ctx)).toEqual({ available: false });
  expect(fetcher).toHaveBeenCalledTimes(2); await ctx.drain();
});

it('timeout is negative-cached for five minutes and a late success cannot replace it', async () => {
  vi.useFakeTimers(); let complete; let saved;
  const cache = { match: async () => saved?.clone(), put: async (_request, value) => { saved = value; } };
  const fetcher = vi.fn(() => new Promise(resolve => { complete = resolve; })); const ctx = context();
  const check = createReleaseCheck(fetcher, cache);
  const pending = check('0.1.0', configured, ctx);
  await vi.advanceTimersByTimeAsync(2000); expect(await pending).toEqual({ available: false });
  expect(saved.headers.get('Cache-Control')).toBe('public, max-age=300');
  complete(Response.json(latest())); await ctx.drain();
  await vi.advanceTimersByTimeAsync(5 * 60000 - 1);
  expect(await createReleaseCheck(fetcher, cache)('0.1.0', configured, ctx)).toEqual({ available: false });
  expect(fetcher).toHaveBeenCalledTimes(1);
  fetcher.mockImplementation(async () => Response.json(latest()));
  await vi.advanceTimersByTimeAsync(1);
  expect((await check('0.1.0', configured, ctx)).available).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2); await ctx.drain();
});


it('an unconfigured or invalid repository makes zero fetch or cache calls even with a URL override and warm cache', async () => {
  const fetcher = vi.fn(async () => Response.json(latest()));
  const cache = { match: vi.fn(), put: vi.fn() }; const ctx = context();
  const check = createReleaseCheck(fetcher, cache);
  await check('0.1.0', configured, ctx); await ctx.drain();
  fetcher.mockClear(); cache.match.mockClear(); cache.put.mockClear();
  expect(await check('0.1.0')).toEqual({ available: false });
  for (const repository of [undefined, '', 'owner', 'owner/repo/extra', 'owner/repo?query', 'owner/repo\n']) {
    expect(await check('0.1.0', { UPDATE_CHECK_REPOSITORY: repository }, ctx)).toEqual({ available: false });
    expect(await check('0.1.0', { UPDATE_CHECK_REPOSITORY: repository, UPDATE_CHECK_URL: metadataUrl }, ctx)).toEqual({ available: false });
  }
  expect(fetcher).not.toHaveBeenCalled(); expect(cache.match).not.toHaveBeenCalled(); expect(cache.put).not.toHaveBeenCalled();
});

it('repository configuration drives both URLs and isolates cached notices with a shared metadata override', async () => {
  const fetcher = vi.fn(async () => Response.json(latest()));
  const check = createReleaseCheck(fetcher);
  const repository = 'another-owner/custom.repo';
  expect(await check('0.1.0', { UPDATE_CHECK_REPOSITORY: repository })).toMatchObject({
    available: true, notesUrl: `https://github.com/${repository}/releases/tag/v0.2.0`, howToUpdateUrl: `https://github.com/${repository}/blob/v0.2.0/docs/releases.md#upgrade`,
  });
  expect(fetcher.mock.calls[0][0].url).toBe(`https://github.com/${repository}/releases/latest/download/latest.json`);
  for (const source of ['example-owner/supervisor', repository]) {
    expect(await check('0.1.0', { UPDATE_CHECK_REPOSITORY: source, UPDATE_CHECK_URL: metadataUrl })).toMatchObject({
      available: true, notesUrl: `https://github.com/${source}/releases/tag/v0.2.0`, howToUpdateUrl: `https://github.com/${source}/blob/v0.2.0/docs/releases.md#upgrade`,
    });
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it('remote notesUrl pointing at a foreign GitHub repo is ignored; notes link comes from configured repository + tag', async () => {
  const fetcher = vi.fn(async () => Response.json({ ...latest(), notesUrl: 'https://github.com/foreign-owner/other/releases/tag/v0.2.0' }));
  const notice = await createReleaseCheck(fetcher)('0.1.0', configured);
  expect(notice).toMatchObject({ available: true, notesUrl: 'https://github.com/example-owner/supervisor/releases/tag/v0.2.0' });
});
