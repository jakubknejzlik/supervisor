import { test, expect, newContext, screenshot } from './proof.mjs';
import { readFileSync } from 'node:fs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
let keys, assertion;
test.beforeAll(async () => { keys = await fixture(); assertion = await keys.token(); });
const installed = JSON.parse(readFileSync('package.json')).version;
const newerMajor = BigInt(installed.split('.')[0]) + 1n;
const newer = `${newerMajor}.0.0`;
const next = `${newerMajor}.0.1`;
const releasePath = '/api/release.json';
const releaseResponse = response => response.url().endsWith(releasePath);
const releaseRuntime = version => runtime(keys.jwks, {
  extraBindings: { UPDATE_CHECK_ENABLED: 'true', UPDATE_CHECK_REPOSITORY: 'example-owner/supervisor', UPDATE_CHECK_URL: 'https://metadata.example.invalid/latest.json' },
  outboundService: () => Response.json({ schema: 1, version, tag: `v${version}`, publishedAt: '2026-11-28T00:00:00Z', notesUrl: `https://github.com/example-owner/supervisor/releases/tag/v${version}` }),
});
for (const [version, available] of [[newer, /^\d+\.\d+\.\d+$/.test(installed)], [installed, false]]) {
  test(`latest.json ${version}: localized notice matches the installed version`, async ({ browser }) => {
    const mf = await releaseRuntime(version);
    const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
    try {
      const page = await context.newPage();
      const completed = page.waitForResponse(releaseResponse);
      await page.goto(String(await mf.ready)); await completed;
      await expect(page.locator('#build-version')).toContainText(`v${installed}`);
      const toast = page.locator('#release-toast');
      for (const locale of ['en', 'cs']) {
        await page.locator('#locale').selectOption(locale);
        const notice = page.locator('#release-notice');
        if (available) {
          await expect(notice).toBeVisible();
          await expect(notice).toContainText(locale === 'en' ? `Supervisor v${newer} is available (installed v${installed})` : `Je dostupný Supervisor v${newer} (nainstalováno v${installed})`);
          await expect(notice.getByRole('link', { name: locale === 'en' ? 'Release notes' : 'Poznámky k vydání' })).toHaveAttribute('href', `https://github.com/example-owner/supervisor/releases/tag/v${version}`);
          await expect(notice.getByRole('link', { name: locale === 'en' ? 'How to update' : 'Jak aktualizovat' })).toHaveAttribute('href', `https://github.com/example-owner/supervisor/blob/v${version}/docs/releases.md#upgrade`);
          await expect(toast).toBeInViewport();
          await expect(toast.getByRole('link')).toHaveText(await notice.getByRole('link').allTextContents());
          for (const index of [0, 1]) await expect(toast.getByRole('link').nth(index)).toHaveAttribute('href', await notice.getByRole('link').nth(index).getAttribute('href'));
          const announcement = page.locator('[aria-live="polite"]#release-announcement');
          const message = locale === 'en' ? `Supervisor v${newer} is available (installed v${installed})` : `Je dostupný Supervisor v${newer} (nainstalováno v${installed})`;
          await expect(announcement).toHaveText(message);
          await expect(toast).toContainText(message);
          await expect(toast.getByRole('button', { name: locale === 'en' ? 'Dismiss update notice' : 'Zavřít upozornění na aktualizaci' })).toBeVisible();
        } else {
          await expect(notice).toBeHidden();
          await expect(toast).toBeHidden();
          await expect(page.locator('#release-announcement')).toBeEmpty();
        }
      }
      await screenshot(page, { path: test.info().outputPath(`release-${version}.png`), fullPage: true });
    } finally { await context.close(); await mf.dispose(); }
  });
}

test('endpoint failure leaves both release notices hidden', async ({ browser }) => {
  const mf = await releaseRuntime(newer);
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const page = await context.newPage();
    await page.route(`**${releasePath}`, route => route.fulfill({ status: 503 }));
    const failed = page.waitForResponse(releaseResponse);
    await page.goto(String(await mf.ready));
    expect((await failed).status()).toBe(503);
    await expect(page.locator('#build-version')).toContainText(`v${installed}`);
    await expect(page.locator('#release-toast')).toBeHidden();
    await expect(page.locator('#release-notice')).toBeHidden();
    await expect(page.locator('#release-announcement')).toBeEmpty();
  } finally { await context.close(); await mf.dispose(); }
});

test('manual dismissal survives reload, and fresh metadata for a newer version shows again', async ({ browser }) => {
  test.skip(!/^\d+\.\d+\.\d+$/.test(installed), 'Release checks require a stable installed version');
  const mf = await releaseRuntime(newer);
  const nextMf = await releaseRuntime(next);
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const page = await context.newPage();
    await page.clock.install();
    const readRelease = async navigate => {
      const response = page.waitForResponse(releaseResponse);
      await navigate();
      return (await response).json();
    };
    const base = String(await mf.ready);
    expect(await readRelease(() => page.goto(base))).toMatchObject({ available: true, latest: newer });
    const toast = page.locator('#release-toast');
    const footer = page.locator('footer #release-notice');
    await page.locator('#locale').selectOption('en');
    await expect(toast).toContainText(`v${newer}`);
    await page.locator('#theme').selectOption('light');
    const lightSurface = await toast.evaluate(node => getComputedStyle(node).backgroundColor);
    await screenshot(page, { path: test.info().outputPath('release-toast-light.png') });
    await page.locator('#theme').selectOption('dark');
    await expect.poll(() => toast.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe(lightSurface);
    await screenshot(page, { path: test.info().outputPath('release-toast-dark.png') });
    await page.clock.fastForward(5 * 60 * 1000);
    await expect(toast).toBeInViewport();
    expect(await readRelease(() => page.reload())).toMatchObject({ available: true, latest: newer });
    await expect(toast).toBeInViewport();
    const close = toast.getByRole('button', { name: 'Dismiss update notice' });
    await close.focus();
    await expect(close).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(toast).toBeHidden();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(footer).toBeVisible();

    expect(await readRelease(() => page.reload())).toMatchObject({ available: true, latest: newer });
    await expect(footer).toContainText(`v${newer}`);
    await expect(toast).toBeHidden();
    await expect(page.locator('#release-announcement')).toBeEmpty();
    await screenshot(page, { path: test.info().outputPath('release-toast-dismissed-after-reload.png') });

    // Keep the dashboard origin (and its storage), but read through a fresh
    // Worker cache for the second metadata version.
    const nextEndpoint = new URL(releasePath, await nextMf.ready).href;
    await page.route(`**${releasePath}`, async route => route.fulfill({ response: await route.fetch({ url: nextEndpoint }) }));
    expect(await readRelease(() => page.reload())).toMatchObject({ available: true, latest: next });
    await expect(toast).toContainText(`v${next}`);
    await expect(toast).toBeInViewport();
    await expect(footer).toContainText(`v${next}`);
    await screenshot(page, { path: test.info().outputPath('release-toast-next-version.png') });

    await close.click();
    await page.unroute(`**${releasePath}`);
    expect(await readRelease(() => page.reload())).toMatchObject({ available: true, latest: newer });
    await expect(footer).toContainText(`v${newer}`);
    await expect(toast).toBeHidden();
  } finally { await context.close(); await mf.dispose(); await nextMf.dispose(); }
});
