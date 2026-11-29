import PostalMime from 'postal-mime';
import { Parser } from 'htmlparser2';
import type { Identity } from '@supervisor/core/schema';
import type { AttachmentIO } from './attachments';

const MAX_FILE_BYTES = 2_097_152;
const TEXT_LIMIT = 256 * 1024;
const safeHeaders = {
  'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; sandbox; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const failure = (error: string, status: number) => Response.json({ error }, { status, headers: safeHeaders });
export function previewKind(file: { contentType: string; name: string }): 'image' | 'email' | null {
  if (['image/png', 'image/jpeg', 'image/webp'].includes(file.contentType)) return 'image';
  return file.contentType === 'message/rfc822' || /\.eml$/i.test(file.name) ? 'email' : null;
}
const ascii = (b: Uint8Array, a: number, z: number) => String.fromCharCode(...b.subarray(a, z));
export function imageType(b: Uint8Array, declared: string): string | null {
  if (b.length > MAX_FILE_BYTES) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let w = 0, h = 0, type = '';
  if (b.length >= 33 && ascii(b, 0, 8) === '\x89PNG\r\n\x1a\n' && v.getUint32(8) === 13 && ascii(b, 12, 16) === 'IHDR') {
    type = 'image/png'; w = v.getUint32(16); h = v.getUint32(20);
  } else if (b.length >= 4 && b[0] === 255 && b[1] === 216) {
    type = 'image/jpeg';
    for (let p = 2; p + 3 < b.length;) {
      if (b[p++] !== 255) return null;
      while (b[p] === 255) p++;
      const marker = b[p++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (p + 2 > b.length) return null;
      const n = v.getUint16(p);
      if (n < 2 || p + n > b.length) return null;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
        if (n < 8) return null;
        if (w || h) return null;
        h = v.getUint16(p + 3); w = v.getUint16(p + 5);
      }
      p += n;
    }
  } else if (b.length >= 20 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP' && v.getUint32(4, true) + 8 === b.length) {
    type = 'image/webp';
    const chunk = ascii(b, 12, 16), n = v.getUint32(16, true);
    if (20 + n > b.length) return null;
    const u24 = (p: number) => b[p] + b[p + 1] * 256 + b[p + 2] * 65536;
    if (chunk === 'VP8X' && n === 10) { w = 1 + u24(24); h = 1 + u24(27); }
    else if (chunk === 'VP8 ' && n >= 10 && ascii(b, 23, 26) === '\x9d\x01\x2a') { w = v.getUint16(26, true) & 0x3fff; h = v.getUint16(28, true) & 0x3fff; }
    else if (chunk === 'VP8L' && n >= 5 && b[20] === 0x2f) {
      w = 1 + (b[21] | (b[22] & 63) << 8); h = 1 + ((b[22] >> 6) | b[23] << 2 | (b[24] & 15) << 10);
    }
  }
  return type === declared && w > 0 && h > 0 && w * h <= 40_000_000 ? type : null;
}

type Part = { headers: Uint8Array; fields: Map<string, string>; start: number; end: number; type: string };
// Scan bytes before invoking ANY PostalMime parser. Header storage and recursion are
// independently bounded; body lines are never copied/decoded by this pass.
export function scanMime(raw: Uint8Array): Part[] {
  if (!raw.length || raw.length > MAX_FILE_BYTES) throw new Error('input limit');
  let count = 0, headerBytes = 0;
  const parts: Part[] = [];
  const line = (start: number, end: number) => {
    let p = start;
    while (p < end && raw[p] !== 10) p++;
    return { end: p > start && raw[p - 1] === 13 ? p - 1 : p, next: p < end ? p + 1 : end };
  };
  function visit(start: number, end: number, depth: number) {
    if (depth > 8 || ++count > 64) throw new Error('structure limit');
    const headStart = start, fields = new Map<string, string>();
    let lines = 0, key = '', separated = false;
    while (start < end) {
      const l = line(start, end), length = l.end - start;
      headerBytes += l.next - start;
      if (length > 16 * 1024 || headerBytes > 64 * 1024) throw new Error('header limit');
      if (!length) { start = l.next; separated = true; break; }
      if (++lines > 200) throw new Error('header count');
      const text = ascii(raw, start, l.end);
      if (/^[ \t]/.test(text)) {
        if (!key) throw new Error('orphan continuation');
        fields.set(key, fields.get(key) + ' ' + text.trim());
      } else {
        const m = /^([!-9;-~]+):[ \t]*(.*)$/.exec(text);
        if (!m) throw new Error('invalid header');
        key = m[1].toLowerCase();
        if (fields.has(key) && ['content-type','content-transfer-encoding','content-disposition'].includes(key)) throw new Error('ambiguous MIME');
        fields.set(key, m[2]);
      }
      start = l.next;
    }
    if (!separated || !fields.size) throw new Error('missing headers');
    const ct = fields.get('content-type') || 'text/plain';
    const type = ct.split(';')[0].trim().toLowerCase();
    const part = { headers: raw.slice(headStart, start), fields, start, end, type };
    parts.push(part);
    if (!type.startsWith('multipart/')) return;
    const match = /;\s*boundary\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(ct);
    const boundary = (match?.[1]?.replace(/\\(.)/g, '$1') ?? match?.[2]);
    if (!boundary || boundary.length > 70 || !/^[\x20-\x7e]+$/.test(boundary)) throw new Error('boundary');
    const delimiter = '--' + boundary;
    let child = -1, closed = false;
    for (let p = start; p < end;) {
      const l = line(p, end);
      if (l.end - p <= delimiter.length + 128) {
        const text = ascii(raw, p, l.end).replace(/[ \t]+$/, '');
        if (text === delimiter || text === delimiter + '--') {
          if (child >= 0) visit(child, p, depth + 1);
          if (text.endsWith('--') && text !== delimiter) { closed = true; break; }
          child = l.next;
        }
      }
      p = l.next;
    }
    if (!closed || child < 0) throw new Error('unclosed multipart');
  }
  visit(0, raw.length, 0);
  return parts;
}
// Decode transfer encodings incrementally. Attachment size is counted without
// allocating attachment contents. Text consumers can stop decoding at their cap.
function decodeBody(raw: Uint8Array, part: Part, consume: (bytes: Uint8Array) => boolean) {
  const encoding = (part.fields.get('content-transfer-encoding') || '8bit').toLowerCase();
  if (!['7bit','8bit','binary','base64','quoted-printable'].includes(encoding)) throw new Error('encoding');
  let buffer: number[] = [], quartet = '', padded = false;
  const flush = () => { const bytes = Uint8Array.from(buffer); buffer = []; return consume(bytes); };
  for (let p = part.start; p < part.end; p++) {
    const c = raw[p];
    if (encoding === 'base64') {
      if ([9,10,13,32].includes(c)) continue;
      if (padded || !/[A-Za-z0-9+/=]/.test(String.fromCharCode(c))) throw new Error('base64');
      quartet += String.fromCharCode(c);
      if (quartet.length === 4) {
        const decoded = atob(quartet);
        if (btoa(decoded) !== quartet) throw new Error('base64');
        for (const ch of decoded) buffer.push(ch.charCodeAt(0));
        padded = quartet.includes('='); quartet = '';
      }
    } else if (encoding === 'quoted-printable' && c === 61) {
      if (raw[p + 1] === 13 && raw[p + 2] === 10) { p += 2; continue; }
      if (raw[p + 1] === 10) { p++; continue; }
      const hex = ascii(raw, p + 1, p + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error('quoted printable');
      buffer.push(parseInt(hex, 16)); p += 2;
    } else buffer.push(c);
    if (buffer.length >= 1024 && !flush()) return;
  }
  if (quartet) throw new Error('base64 tail');
  if (buffer.length) flush();
}
export async function emailPreview(raw: Uint8Array, parse = (headers: Uint8Array) => new PostalMime({
  maxNestingDepth: 8, maxPartCount: 64, maxHeadersSize: 64 * 1024,
  maxRfc822NestingDepth: 0, forceRfc822Attachments: true,
}).parse(headers)) {
  const parts = scanMime(raw); // Must precede every parser invocation, including header parsing.
  // Only bounded headers reach postal-mime: it never fully decodes a body before
  // truncation, nor generates HTML-to-text containing link/attribute values.
  const root = await parse(parts[0].headers);
  const address = (v: unknown): string => {
    if (Array.isArray(v)) return v.map(address).join(', ');
    if (!v || typeof v !== 'object') return '';
    const a = v as { name?: string; address?: string; group?: unknown[] };
    return a.group ? address(a.group) : [a.name, a.address].filter(Boolean).join(' ');
  };
  let text = '', used = 0, truncated = false;
  const encoder = new TextEncoder();
  const append = (value: string) => {
    for (const ch of value) {
      const n = encoder.encode(ch).length;
      if (used + n > TEXT_LIMIT) { truncated = true; return false; }
      used += n; text += ch;
    }
    return true;
  };
  const leaves = parts.filter(p => !p.type.startsWith('multipart/'));
  const isBody = (p: Part) => !/^attachment\b/i.test(p.fields.get('content-disposition') || '') && ['text/plain','text/html'].includes(p.type);
  const plain = leaves.some(p => isBody(p) && p.type === 'text/plain');
  const attachments: { name: string; mediaType: string; size: number }[] = [];
  for (const part of leaves) {
    if (!isBody(part)) {
      const mail = await parse(part.headers);
      let size = 0;
      decodeBody(raw, part, b => { size += b.length; return true; });
      attachments.push({ name: mail.attachments[0]?.filename || '', mediaType: part.type, size });
      continue;
    }
    if (truncated || (plain && part.type !== 'text/plain')) continue;
    if (text && !append('\n')) continue;
    const charset = /;\s*charset\s*=\s*"?([^;"\s]+)/i.exec(part.fields.get('content-type') || '')?.[1] || 'utf-8';
    const decoder = new TextDecoder(charset);
    let drop = 0;
    const blocked = new Set(['script','style','template','head']);
    const html = plain ? null : new Parser({
      onopentag(name) { if (drop || blocked.has(name)) drop++; else if (['br','p','div','li','tr'].includes(name)) append('\n'); },
      onclosetag() { if (drop) drop--; },
      ontext(value) { if (!drop) append(value); },
    }, { decodeEntities: true });
    decodeBody(raw, part, b => {
      const chunk = decoder.decode(b, { stream: true });
      if (html) html.write(chunk); else append(chunk);
      return !truncated;
    });
    if (!truncated) { const end = decoder.decode(); if (html) html.end(end); else append(end); }
  }
  return { headers: { from: address(root.from), to: address(root.to), cc: address(root.cc), date: root.date || '', subject: root.subject || '' },
    body: { kind: plain ? 'text' : 'html-text', text }, attachments, truncated };
}
export async function previewAttachment(taskId: string, fileId: string, identity: Identity, { store, bucket }: AttachmentIO): Promise<Response> {
  let result, bytes: Uint8Array;
  try {
    result = await store.downloadFile({ taskId, fileId }, identity);
    if (result.outcome !== 'ready') return failure(result.error, result.error === 'insufficient_scope' ? 403 : 404);
    const object = await bucket.get(result.objectKey); // Exactly one GET; no HEAD / second read.
    const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');
    if (!object || object.size !== result.file.size || !object.checksums.sha256 || hex(object.checksums.sha256) !== result.file.sha256 || object.size > MAX_FILE_BYTES) return failure('content_unavailable', 503);
    bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.length !== result.file.size || hex(await crypto.subtle.digest('SHA-256', bytes)) !== result.file.sha256) return failure('content_unavailable', 503);
  } catch { return failure('attachments_unavailable', 503); }
  const kind = previewKind(result.file);
  if (kind === 'image') {
    const type = imageType(bytes, result.file.contentType);
    if (type) return new Response(bytes, { headers: { ...safeHeaders, 'Content-Type': type, 'Content-Disposition': 'inline' } });
  }
  if (kind === 'email') {
    try { return Response.json(await emailPreview(bytes), { headers: safeHeaders }); }
    catch { return failure('preview_failed', 422); }
  }
  return failure('preview_unsupported', 415);
}
