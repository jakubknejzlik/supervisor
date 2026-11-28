import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// Codex CallbackSpecific: hash the serialized server URL without its fragment.
export function codexCallbackId(mcpUrl) {
  const url = new URL(mcpUrl);
  url.hash = '';
  return createHash('sha256').update(url.href).digest().subarray(0, 9).toString('base64url');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mcpUrl, port = '45172', ...extra] = process.argv.slice(2);
    const url = new URL(mcpUrl);
    if (extra.length || url.href !== mcpUrl || url.protocol !== 'https:' ||
        url.username || url.password || /[?#]/.test(mcpUrl) || url.pathname !== '/mcp' ||
        /[\\*]/.test(decodeURIComponent(mcpUrl)) ||
        !/^[1-9][0-9]*$/.test(port) || Number(port) > 65535 || Number(port) === 80) throw new Error();
    console.log(`http://127.0.0.1:${port}/callback/${codexCallbackId(mcpUrl)}`);
  } catch {
    console.error('Usage: node scripts/codex-callback.mjs https://<host>/mcp [port] (default 45172). Use an exact canonical URL and a non-default HTTP port. Values redacted.');
    process.exitCode = 1;
  }
}
