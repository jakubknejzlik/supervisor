import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const installed = JSON.parse(readFileSync('package.json')).version;
const newer = `${BigInt(installed.split('.')[0]) + 1n}.0.0`;
let keys, assertion;
test.beforeAll(async () => { keys = await fixture(); assertion = await keys.token(); });

for (const locale of ['en', 'cs']) for (const populated of [false, true]) {
  test(`${locale}: ${populated ? 'populated' : 'empty'} footer keeps version and release notice through a live update`, async ({ browser }) => {
    const mf = await runtime(keys.jwks, {
      extraBindings: { UPDATE_CHECK_ENABLED: 'true', UPDATE_CHECK_REPOSITORY: 'example-owner/supervisor' },
      outboundService: () => Response.json({ schema: 1, version: newer, tag: `v${newer}`, publishedAt: '2026-11-28T00:00:00Z', notesUrl: `https://github.com/example-owner/supervisor/releases/tag/v${newer}` }),
    });
    const headers = { 'Cf-Access-Jwt-Assertion': assertion };
    const client = new Client({ name: 'footer-test', version: '1' });
    const context = await browser.newContext({ ...test.info().project.use, extraHTTPHeaders: headers });
    try {
      const base = String(await mf.ready);
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers } }));
      const write = (expectedRev, patch) => client.callTool({ name: 'upsert_record', arguments: { id: 'sample:footer', expectedRev, patch } });
      if (populated) expect((await write(0, { name: 'Footer task', status: 'Before update', state: 'running' })).isError).not.toBe(true);
      await context.addInitScript(locale => localStorage.setItem('supervisor.locale', locale), locale);
      const page = await context.newPage();
      let navigations = 0;
      page.on('request', request => { if (request.resourceType() === 'document') navigations++; });
      const socketReady = page.waitForEvent('websocket');
      const initialData = page.waitForResponse(response => response.url().endsWith('/api/data.json'));
      await page.goto(base);
      const before = await (await initialData).json();
      const socket = await socketReady;
      await expect(page.locator('#connection-status')).toHaveText(locale === 'en' ? 'Live' : 'Živě');
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator('#rows .summary-row')).toHaveCount(populated ? 1 : 0);
      expect(before.sourceRevision).toBe(`do:${before.version}`);
      const footer = page.locator('footer');
      const version = footer.locator('#build-version');
      const notice = footer.locator('#release-notice');
      const assertFooter = async () => {
        await expect(footer).toBeVisible();
        await expect(footer).not.toContainText(/do:|source\s+revision|source|zdroj|revize/i);
        await expect(footer.locator('#revision')).toHaveCount(0);
        await expect(version).toBeVisible();
        await expect(version).toHaveText(` · v${installed} · ${before.build.commit}`);
        await expect(notice).toBeVisible();
        await expect(notice).toContainText(locale === 'en' ? `Supervisor v${newer} is available (installed v${installed})` : `Je dostupný Supervisor v${newer} (nainstalováno v${installed})`);
        await expect(notice.getByRole('link')).toHaveCount(2);
      };
      await assertFooter();
      await page.screenshot({ path: test.info().outputPath(`footer-${locale}-${populated ? 'data' : 'empty'}.png`), fullPage: true });
      await page.evaluate(() => { window.__footerDocument = 'same-document'; });
      const pushed = socket.waitForEvent('framereceived', { predicate: ({ payload }) => {
        const event = JSON.parse(String(payload));
        return event.type === 'changed' && event.version > before.version;
      } });
      const refreshed = page.waitForResponse(response => response.url().endsWith('/api/data.json'));
      expect((await write(populated ? 1 : 0, { name: 'Pushed footer task', status: 'Pushed footer update', state: 'running' })).isError).not.toBe(true);
      await pushed;
      const after = await (await refreshed).json();
      expect(after.version).toBe(before.version + 1);
      expect(after.sourceRevision).toBe(`do:${after.version}`);
      await expect(page.locator('[data-record-id="sample:footer"]')).toContainText('Pushed footer task');
      await assertFooter();
      expect(await page.evaluate(() => window.__footerDocument)).toBe('same-document');
      expect(navigations).toBe(1);
    } finally { await context.close(); await client.close(); await mf.dispose(); }
  });
}
