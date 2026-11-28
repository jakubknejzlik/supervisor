import { createHash } from 'node:crypto';

// Codex CallbackSpecific: hash the serialized server URL without its fragment.
export function codexCallbackId(mcpUrl) {
  const url = new URL(mcpUrl);
  url.hash = '';
  return createHash('sha256').update(url.href).digest().subarray(0, 9).toString('base64url');
}
