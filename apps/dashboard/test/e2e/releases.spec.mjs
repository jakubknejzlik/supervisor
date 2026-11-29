import { test, expect, newContext, screenshot } from './proof.mjs';
import { readFileSync } from 'node:fs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
let keys, assertion;
test.beforeAll(async () => { keys = await fixture(); assertion = await keys.token(); });
const installed = JSON.parse(readFileSync('package.json')).version;
const newer = `${BigInt(installed.split('.')[0]) + 1n}.0.0`;
for (const [version, available] of [[newer, /^\d+\.\d+\.\d+$/.test(installed)], [installed, false]]) {
  test(`latest.json ${version}: localized notice matches the installed version`, async ({ browser }) => {
    const mf = await runtime(keys.jwks, {
      extraBindings: { UPDATE_CHECK_ENABLED: 'true', UPDATE_CHECK_REPOSITORY: 'example-owner/supervisor' },
      outboundService: () => Response.json({ schema: 1, version, tag: `v${version}`, publishedAt: '2026-11-28T00:00:00Z', notesUrl: `https://github.com/example-owner/supervisor/releases/tag/v${version}` }),
    });
    const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
    try {
      const page = await context.newPage();
      const completed = page.waitForResponse(response => response.url().endsWith('/api/release.json'));
      await page.goto(String(await mf.ready)); await completed;
      await expect(page.locator('#build-version')).toContainText(`v${installed}`);
      for (const locale of ['en', 'cs']) {
        await page.locator('#locale').selectOption(locale);
        const notice = page.locator('#release-notice');
        if (available) {
          await expect(notice).toBeVisible();
          await expect(notice).toContainText(locale === 'en' ? `Supervisor v${newer} is available (installed v${installed})` : `Je dostupný Supervisor v${newer} (nainstalováno v${installed})`);
          await expect(notice.getByRole('link', { name: locale === 'en' ? 'Release notes' : 'Poznámky k vydání' })).toHaveAttribute('href', `https://github.com/example-owner/supervisor/releases/tag/v${version}`);
          await expect(notice.getByRole('link', { name: locale === 'en' ? 'How to update' : 'Jak aktualizovat' })).toHaveAttribute('href', `https://github.com/example-owner/supervisor/blob/v${version}/docs/releases.md#upgrade`);
        } else await expect(notice).toBeHidden();
      }
      await screenshot(page, { path: test.info().outputPath(`release-${version}.png`), fullPage: true });
    } finally { await context.close(); await mf.dispose(); }
  });
}
