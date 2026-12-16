// Test-only CSP observation. Application code and Playwright internals are untouched.
import { test as base, expect } from '@playwright/test';
import { createServer, connect } from 'node:net';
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

// The header Settings entry is an icon-only, bordered 44 × 44 square with a centered
// 18 × 18 gear hidden from assistive technology; its name and tooltip are localized.
export async function expectSettingsGear(page, name) {
  const gear = page.locator('.top-bar').getByRole('button', { name, exact: true });
  await expect(gear).toBeInViewport({ ratio: 1 });
  await expect(gear).toHaveAttribute('aria-label', name);
  await expect(gear).toHaveAttribute('title', name);
  await expect(gear).toHaveText('');
  const shape = await gear.evaluate(button => {
    const box = node => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; };
    const style = getComputedStyle(button), icon = button.querySelector('svg');
    return {
      button: box(button), icon: box(icon), iconHidden: icon.getAttribute('aria-hidden'),
      children: [...button.children].map(child => child.localName), text: button.innerText.trim(),
      border: ['Top', 'Right', 'Bottom', 'Left'].map(side => [style[`border${side}Style`], parseFloat(style[`border${side}Width`])]),
    };
  });
  expect(shape.children).toEqual(['svg']);
  expect(shape.text).toBe('');
  expect(shape.iconHidden).toBe('true');
  for (const [style, width] of shape.border) { expect(style).toBe('solid'); expect(width).toBeGreaterThanOrEqual(1); }
  expect(shape.button.width).toBeCloseTo(44, 0);
  expect(shape.button.height).toBeCloseTo(44, 0);
  expect(shape.icon.width).toBeCloseTo(18, 0);
  expect(shape.icon.height).toBeCloseTo(18, 0);
  expect(Math.abs(shape.icon.x + shape.icon.width / 2 - (shape.button.x + shape.button.width / 2))).toBeLessThanOrEqual(0.5);
  expect(Math.abs(shape.icon.y + shape.icon.height / 2 - (shape.button.y + shape.button.height / 2))).toBeLessThanOrEqual(0.5);
  return gear;
}

// Map remote monotonic clocks to the runner using the shortest of three RPCs.
// Half the round trip bounds calibration uncertainty; no wall clocks are mixed.
export async function calibrateClock(read) {
  let best;
  for (let i = 0; i < 3; i++) {
    const before = performance.now(), remote = await read(), after = performance.now();
    const sample = { offset: (before + after) / 2 - remote, uncertainty: (after - before) / 2 };
    if (!best || sample.uncertainty < best.uncertainty) best = sample;
  }
  return best;
}

// Test-only transparent TCP tap. Observe RFC6455 close frames and TCP EOF on
// separate clocks from browser events, without Playwright WebSocket routing.
// The control optionally sends FIN after both close frames; it changes no bytes.
export async function dashboardSocketProbe(origin, { completeClose = false } = {}) {
  const target = new URL(origin), sockets = new Set(), connections = [];
  function observeFrames(onClose) {
    let buffer = Buffer.alloc(0), headers = true, upgraded = false;
    return chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (headers) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        upgraded = /\r\nupgrade:\s*websocket\r\n/i.test(buffer.subarray(0, end + 4).toString());
        headers = false; buffer = buffer.subarray(end + 4);
      }
      if (!upgraded) { buffer = Buffer.alloc(0); return; }
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15, masked = !!(buffer[1] & 128);
        let length = buffer[1] & 127, offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        const maskOffset = offset;
        if (masked) offset += 4;
        if (buffer.length < offset + length) return;
        if (opcode === 8) {
          const payload = Buffer.from(buffer.subarray(offset, offset + length));
          if (masked) for (let i = 0; i < length; i++) payload[i] ^= buffer[maskOffset + (i % 4)];
          onClose({ time: performance.now(), code: length >= 2 ? payload.readUInt16BE(0) : 1005 });
        }
        buffer = buffer.subarray(offset + length);
      }
    };
  }
  const server = createServer({ allowHalfOpen: true }, downstream => {
    const upstream = connect({ host: target.hostname, port: Number(target.port), allowHalfOpen: true });
    const timing = { serverCloseFrame: null, clientCloseFrame: null, serverEnd: null, clientEnd: null, injectedFin: null };
    const finish = () => {
      if (completeClose && timing.serverCloseFrame && timing.clientCloseFrame && timing.injectedFin === null) {
        timing.injectedFin = performance.now(); downstream.end();
      }
    };
    const fromServer = observeFrames(frame => { timing.serverCloseFrame = frame; connections.push(timing); finish(); });
    const fromClient = observeFrames(frame => { timing.clientCloseFrame = frame; finish(); });
    for (const socket of [upstream, downstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => { upstream.destroy(); downstream.destroy(); });
    }
    upstream.on('data', chunk => { downstream.write(chunk); fromServer(chunk); });
    downstream.on('data', chunk => { upstream.write(chunk); fromClient(chunk); });
    upstream.on('end', () => { timing.serverEnd = performance.now(); downstream.end(); });
    downstream.on('end', () => { timing.clientEnd = performance.now(); upstream.end(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`, connections,
    async dispose() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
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
