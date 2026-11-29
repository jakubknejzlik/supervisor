// Test-only CSP observation. Application code and Playwright internals are untouched.
import { test as base, expect } from '@playwright/test';
let proof;
const enabled = () => process.env.SUPERVISOR_TEST_ATTACHMENTS === 'true';
async function observe(context) {
  if (!enabled() || !proof || proof.contexts.has(context)) return;
  proof.contexts.add(context);
  const current = proof;
  await context.exposeBinding('__recordCSPViolation', (_source, value) => current.violations.push(value));
  await context.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => {
      const value = { blockedURI: event.blockedURI, violatedDirective: event.violatedDirective, sourceFile: event.sourceFile };
      window.__cspViolations.push(value);
      window.__recordCSPViolation(value);
    });
  });
}
export const test = base.extend({
  cspProof: [async ({ context }, use, info) => {
    proof = { contexts: new Set(), violations: [], screenshots: 0 };
    await observe(context);
    await use();
    if (enabled()) {
      expect(proof.screenshots, 'functional CSP pass takes no screenshots').toBe(0);
      expect(proof.violations, 'real securitypolicyviolation events').toEqual([]);
      await info.attach('functional-csp-proof', { body: JSON.stringify({ violations: proof.violations, screenshotsBeforeAssertion: proof.screenshots }), contentType: 'application/json' });
    }
    proof = undefined;
  }, { auto: true }],
});
export { expect };
export async function newContext(browser, options) {
  const context = await browser.newContext(options);
  await observe(context);
  return context;
}
export async function screenshot(target, options) {
  // WebKit's screenshot instrumentation injects inline CSS. Visual evidence runs
  // with the flag off; flag-on functional coverage must never call screenshot.
  if (enabled()) return;
  if (proof) proof.screenshots++;
  return target.screenshot(options);
}
export function assertFunctionalCSP() {
  expect(proof.screenshots).toBe(0);
  expect(proof.violations).toEqual([]);
}
