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

// Observe native browser events independently of Playwright transport events.
export async function observeReconnect(page, id, basePath = '') {
  await page.addInitScript(({ path, socketPath, id }) => {
    const state = window.__reconnectTiming = { sockets: 0, opened: 0, closed: 0, clientClose: null, clientOpen: null, frames: [], fetches: [], rows: {} };
    let delivery = null;
    const bodyReads = [], sockets = [];
    window.__readReconnectTiming = async () => { await Promise.allSettled(bodyReads); return { ...state, readyStates: sockets.map(socket => socket.readyState) }; };
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(...args) {
        super(...args);
        if (new URL(String(args[0]), location.href).pathname !== socketPath) return;
        const index = state.sockets++;
        sockets.push(this);
        this.addEventListener('close', () => { state.closed++; if (index === 0) state.clientClose = performance.now(); });
        this.addEventListener('open', () => { state.opened++; if (index > 0 && state.clientOpen === null) state.clientOpen = performance.now(); });
        this.addEventListener('message', event => {
          try {
            const frame = JSON.parse(event.data);
            if (frame.type !== 'changed' || !Array.isArray(frame.ids)) return;
            const observed = { time: performance.now(), socket: index, version: frame.version, ids: frame.ids };
            state.frames.push(observed);
            if (!frame.ids.length || frame.ids.includes(id)) delivery = observed;
          } catch {}
        });
      }
    };
    const nativeFetch = window.fetch;
    window.fetch = function (...args) {
      const url = new URL(args[0] instanceof Request ? args[0].url : String(args[0]), location.href);
      const timing = url.pathname === path ? { request: performance.now(), response: null, status: null, frame: delivery } : null;
      if (timing) {
        state.fetches.push(timing);
        const signal = args[1]?.signal ?? (args[0] instanceof Request ? args[0].signal : null);
        if (signal?.aborted) timing.aborted = performance.now();
        else signal?.addEventListener('abort', () => { timing.aborted = performance.now(); }, { once: true });
      }
      const pending = nativeFetch.apply(this, args);
      if (timing) pending.then(response => {
        timing.response = performance.now(); timing.status = response.status;
        // Observe a clone: never delay or consume the product's response body.
        bodyReads.push(response.clone().json().then(body => { timing.version = body.version; timing.fileIds = body.files?.map(file => file.fileId); }).catch(() => {}));
      }, () => { timing.error = performance.now(); });
      return pending;
    };
    new MutationObserver(() => {
      for (const node of document.querySelectorAll('.attachment-row[data-file-id]')) {
        const box = node.getBoundingClientRect();
        if (box.width && box.height && getComputedStyle(node).visibility !== 'hidden') state.rows[node.dataset.fileId] ??= performance.now();
      }
    }).observe(document, { childList: true, subtree: true, attributes: true });
  }, { path: `${basePath}/api/tasks/${encodeURIComponent(id)}/files`, socketPath: basePath + '/api/ws', id });
}
