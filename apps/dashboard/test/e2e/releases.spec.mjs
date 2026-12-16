import { test, expect, newContext, screenshot, expectSettingsGear } from './proof.mjs';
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
const indicatorName = (locale, version) => locale === 'en' ? `Update v${version}` : `Aktualizace v${version}`;
const linkAttributes = links => links.evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, href: node.getAttribute('href'), target: node.getAttribute('target'), rel: node.getAttribute('rel') })));
// Header row stays one line without horizontal overflow; every control fits inside it.
async function expectHeaderRow(page, width) {
  const layout = await page.evaluate(() => {
    const box = node => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; };
    const row = document.querySelector('.top-bar');
    return {
      row: box(row), scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
      items: [document.querySelector('.brand'), ...document.querySelector('.preferences').children].map(box),
      label: (({ scrollWidth, clientWidth }) => ({ scrollWidth, clientWidth }))(document.querySelector('#release-indicator')),
    };
  });
  expect(layout.scrollWidth).toBe(layout.clientWidth);
  expect(layout.label.scrollWidth).toBeLessThanOrEqual(layout.label.clientWidth);
  expect(layout.row.height).toBeLessThanOrEqual(48);
  for (const [index, item] of layout.items.entries()) {
    expect(item.x).toBeGreaterThanOrEqual(0);
    expect(item.x + item.width).toBeLessThanOrEqual(width);
    expect(item.y).toBeGreaterThanOrEqual(layout.row.y);
    expect(item.y + item.height).toBeLessThanOrEqual(layout.row.y + layout.row.height);
    if (index) expect(layout.items[index - 1].x + layout.items[index - 1].width).toBeLessThanOrEqual(item.x);
  }
}
// Safari reaches buttons and links with Alt+Tab (same convention as footer.spec.mjs); Chromium uses Tab.
async function tabFromSkip(page, browserName, target) {
  await page.locator('.skip').focus();
  for (let tabs = 0; tabs < 6 && !await target.evaluate(node => node === document.activeElement); tabs++) await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(target).toBeFocused();
  expect(await target.evaluate(node => node.matches(':focus-visible'))).toBe(true);
}
const headerClip = async (page, width) => {
  const header = await page.locator('.page-header').boundingBox();
  return { x: 0, y: 0, width, height: Math.ceil(header.y + header.height + 8) };
};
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
          await expect(page.locator('.preferences').getByRole('button', { name: indicatorName(locale, newer), exact: true })).toBeInViewport();
        } else {
          await expect(notice).toBeHidden();
          await expect(toast).toBeHidden();
          await expect(page.locator('#release-indicator')).toBeHidden();
          await expect(page.locator('#release-panel')).toBeHidden();
          await expect(page.locator('#release-announcement')).toBeEmpty();
        }
      }
      await screenshot(page, { path: test.info().outputPath(`release-${version}.png`), fullPage: true });
    } finally { await context.close(); await mf.dispose(); }
  });
}

// Reported path (#144): installed N and the next stable minor release N+1 (as in v0.4.0 → v0.5.0).
test('next minor release: toast, then header indicator with the available version after dismissal', async ({ browser }) => {
  test.skip(!/^\d+\.\d+\.\d+$/.test(installed), 'Release checks require a stable installed version');
  const [major, minor] = installed.split('.');
  const nextMinor = `${major}.${BigInt(minor) + 1n}.0`;
  const message = `Supervisor v${nextMinor} is available (installed v${installed})`;
  const mf = await releaseRuntime(nextMinor);
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const page = await context.newPage();
    const completed = page.waitForResponse(releaseResponse);
    await page.goto(String(await mf.ready));
    expect(await (await completed).json()).toMatchObject({ available: true, installed, latest: nextMinor });
    await page.locator('#locale').selectOption('en');
    const toast = page.locator('#release-toast');
    await expect(toast).toBeInViewport();
    await expect(toast).toContainText(message);
    await toast.getByRole('button', { name: 'Dismiss update notice' }).click();
    await expect(toast).toBeHidden();
    const indicator = page.locator('.preferences').getByRole('button', { name: `Update v${nextMinor}`, exact: true });
    await expect(indicator).toBeInViewport();
    await indicator.click();
    await expect(page.locator('#release-panel')).toBeVisible();
    await expect(page.locator('#release-panel')).toContainText(message);
    await expect(page.locator('footer #release-notice')).toContainText(message);
  } finally { await context.close(); await mf.dispose(); }
});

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
    await expect(page.locator('#release-indicator')).toBeHidden();
    await expect(page.locator('#release-panel')).toBeHidden();
    await expect(page.locator('#release-announcement')).toBeEmpty();
  } finally { await context.close(); await mf.dispose(); }
});

test('unstable or unavailable release metadata hides the header indicator like the footer notice', async ({ browser }) => {
  test.skip(!/^\d+\.\d+\.\d+$/.test(installed), 'Release checks require a stable installed version');
  const mf = await releaseRuntime(newer);
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const page = await context.newPage();
    const notesUrl = `https://github.com/example-owner/supervisor/releases/tag/v${newer}`;
    for (const [body, shown] of [
      [{ available: true, installed, latest: `${newer}-rc.1`, notesUrl: `${notesUrl}-rc.1` }, false],
      [{ available: true, installed: `${installed}-dev`, latest: newer, notesUrl }, false],
      [{ available: false, installed, latest: newer, notesUrl }, false],
      // Positive control: the same route with stable metadata shows all three surfaces.
      [{ available: true, installed, latest: newer, notesUrl }, true],
    ]) {
      await page.route(`**${releasePath}`, route => route.fulfill({ json: body }));
      const completed = page.waitForResponse(releaseResponse);
      await page.goto(String(await mf.ready)); await completed;
      await expect(page.locator('#build-version')).toContainText(`v${installed}`);
      if (shown) {
        await expect(page.locator('#release-notice')).toBeVisible();
        await expect(page.locator('#release-indicator')).toBeVisible();
        continue;
      }
      // Let the client finish handling the response before asserting absence.
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
      await expect(page.locator('#release-notice')).toBeHidden();
      await expect(page.locator('#release-toast')).toBeHidden();
      await expect(page.locator('#release-indicator')).toBeHidden();
      await expect(page.locator('#release-panel')).toBeHidden();
      await expect(page.locator('.preferences button')).toHaveCount(0);
      await page.unroute(`**${releasePath}`);
    }
  } finally { await context.close(); await mf.dispose(); }
});

for (const width of [390, 1440]) {
  test(`header update indicator at ${width}px: viewport, row, keyboard and links in both themes and locales`, async ({ browser, browserName }) => {
    test.skip(!/^\d+\.\d+\.\d+$/.test(installed), 'Release checks require a stable installed version');
    const mf = await releaseRuntime(newer);
    const viewport = { width, height: width === 390 ? 844 : 900 };
    const context = await newContext(browser, { ...test.info().project.use, viewport, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
    try {
      const page = await context.newPage();
      const completed = page.waitForResponse(releaseResponse);
      await page.goto(String(await mf.ready)); await completed;
      const indicator = page.locator('#release-indicator'), panel = page.locator('#release-panel'), toast = page.locator('#release-toast');
      for (const locale of ['en', 'cs']) {
        await page.locator('#locale').selectOption(locale);
        for (const theme of ['light', 'dark']) {
          await page.locator('#theme').selectOption(theme);
          await page.locator('#theme').blur();
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          const named = page.locator('.preferences').getByRole('button', { name: indicatorName(locale, newer), exact: true });
          await expect(named).toBeInViewport({ ratio: 1 });
          await expect(named).toHaveAttribute('aria-expanded', 'false');
          const target = await named.boundingBox();
          expect(target.width).toBeGreaterThanOrEqual(44);
          expect(target.height).toBeGreaterThanOrEqual(44);
          await expectHeaderRow(page, width);
          // Beside the update notice, Settings stays the icon-only 44 × 44 gear with its localized name.
          await expectSettingsGear(page, locale === 'en' ? 'Settings' : 'Nastavení');
          await screenshot(page, { path: test.info().outputPath(`release-indicator-${width}-${locale}-${theme}.png`), clip: await headerClip(page, width) });

          // Keyboard: the indicator is reached from the skip link and toggles the release links.
          await tabFromSkip(page, browserName, indicator);
          await page.keyboard.press('Enter');
          await expect(indicator).toHaveAttribute('aria-expanded', 'true');
          await expect(panel).toBeVisible();
          await expect(panel).toContainText(locale === 'en' ? `Supervisor v${newer} is available (installed v${installed})` : `Je dostupný Supervisor v${newer} (nainstalováno v${installed})`);
          const panelLinks = await linkAttributes(panel.getByRole('link'));
          expect(panelLinks.map(link => link.text)).toEqual(locale === 'en' ? ['Release notes', 'How to update'] : ['Poznámky k vydání', 'Jak aktualizovat']);
          expect(panelLinks).toEqual(await linkAttributes(toast.getByRole('link')));
          for (const link of panelLinks) expect(link).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' });
          await expectHeaderRow(page, width);
          await screenshot(page, { path: test.info().outputPath(`release-indicator-${width}-${locale}-${theme}-open.png`), clip: await headerClip(page, width) });
          await panel.getByRole('link').first().focus();
          await page.keyboard.press('Escape');
          await expect(panel).toBeHidden();
          await expect(indicator).toBeFocused();
          await expect(indicator).toHaveAttribute('aria-expanded', 'false');
          await page.keyboard.press('Space');
          await expect(panel).toBeVisible();
          await page.keyboard.press('Space');
          await expect(panel).toBeHidden();
        }
        // With the notice present, the gear opens the drawer by keyboard and pointer and focus returns to it.
        const gear = await expectSettingsGear(page, locale === 'en' ? 'Settings' : 'Nastavení');
        const drawer = page.getByRole('dialog', { name: locale === 'en' ? 'Settings' : 'Nastavení', exact: true });
        await gear.focus();
        await page.keyboard.press('Enter');
        await expect(drawer).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(drawer).toBeHidden();
        await expect(gear).toBeFocused();
        await gear.click();
        await expect(drawer).toBeVisible();
        await drawer.getByRole('button', { name: locale === 'en' ? 'Close settings' : 'Zavřít nastavení', exact: true }).click();
        await expect(drawer).toBeHidden();
        await expect(gear).toBeFocused();
      }
    } finally { await context.close(); await mf.dispose(); }
  });
}

test('manual dismissal survives reload, and fresh metadata for a newer version shows again', async ({ browser, browserName }) => {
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
    const footerBefore = await footer.innerHTML();
    await page.keyboard.press('Enter');
    await expect(toast).toBeHidden();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(footer).toBeVisible();

    expect(await readRelease(() => page.reload())).toMatchObject({ available: true, latest: newer });
    await expect(footer).toContainText(`v${newer}`);
    await expect(toast).toBeHidden();
    await expect(page.locator('#release-announcement')).toBeEmpty();
    expect(await footer.innerHTML()).toBe(footerBefore);
    const indicator = page.locator('.preferences').getByRole('button', { name: `Update v${newer}`, exact: true });
    await expect(indicator).toBeInViewport({ ratio: 1 });
    await tabFromSkip(page, browserName, indicator);
    await page.keyboard.press('Enter');
    await expect(page.locator('#release-panel')).toBeVisible();
    await expect(toast).toBeHidden();
    expect(await linkAttributes(page.locator('#release-panel').getByRole('link'))).toEqual(await linkAttributes(footer.getByRole('link')));
    await page.keyboard.press('Enter');
    await expect(page.locator('#release-panel')).toBeHidden();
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
