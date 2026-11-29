import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { fixture } from './fixture.mjs';
import { runtime } from './runtime.mjs';
import { emailPreview, imageType, previewAttachment } from '../src/previews.ts';
import { png, eml, htmlEml, txt, nested, manyParts } from './preview-fixtures.mjs';
const aud = { dashboard: ['preview-d'], mcp: ['preview-m'] };
let mf, base, keys, d, m, noRead, bucket, db;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function tool(name, args, token = m) {
  const response = await fetch(new URL('/mcp', base), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type':'application/json', Accept:'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{ name, arguments:args } }) });
  const { result } = await response.json(); expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text);
}
async function upload(bytes, name, contentType, taskId = 'preview:a') {
  return (await tool('upload_file', { taskId, name, contentType, size:bytes.length, sha256:sha(bytes), idempotencyKey:randomUUID(), dataBase64:bytes.toString('base64') })).file.id;
}
const get = (path, token = d) => fetch(new URL(path, base), { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
const path = (id, task = 'preview:a') => `/api/tasks/${encodeURIComponent(task)}/files/${id}/preview`;
beforeAll(async () => {
  keys = await fixture(); d = await keys.token({ aud:aud.dashboard }); m = await keys.token({ aud:aud.mcp });
  noRead = await keys.token({ aud:aud.dashboard, email:'writer@example.invalid' });
  mf = await runtime(keys.jwks, { audiences: { '127.0.0.1':aud }, extraBindings:{ ATTACHMENTS_ENABLED:'true' } }); base = await mf.ready;
  bucket = await mf.getR2Bucket('ATTACHMENTS');
  db = await mf.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
  for (const id of ['preview:a','preview:b']) await tool('upsert_record',{ id, expectedRev:0, patch:{ name:id } });
});
afterAll(async () => { await mf?.dispose(); });
it('real Worker preview permission matrix matches download: 401 / M 403 / missing 404 / other task 404 / linked 200', async () => {
  const id = await upload(png,'synthetic.png','image/png');
  for (const suffix of ['preview','download']) {
    const p = path(id).replace('preview', 'preview'); const route = p.slice(0,p.lastIndexOf('/')) + '/' + suffix;
    expect((await get(route,null)).status).toBe(401);
    expect((await get(route,m)).status).toBe(403);
    expect((await get(route,noRead)).status).toBe(403);
    expect((await get(route.replace(id,randomUUID()))).status).toBe(404);
    expect((await get(route.replace('preview%3Aa','preview%3Ab'))).status).toBe(404);
    const response = await get(route); expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(suffix === 'preview' ? 'image/png' : 'application/octet-stream');
    expect(response.headers.get('content-disposition')).toMatch(suffix === 'preview' ? /^inline$/ : /^attachment;/);
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
  }
  await tool('unlink_file',{ fileId:id,taskId:'preview:a',idempotencyKey:randomUUID() });
  expect((await get(path(id))).status).toBe(404);
});
it('real Worker rejects mismatched magic, SVG, GIF and oversized image dimensions with 415', async () => {
  const giant = Buffer.from(png); giant.writeUInt32BE(40000001,16);
  for (const [bytes,name,type] of [[png,'wrong.jpg','image/jpeg'],[Buffer.from('<svg/>'),'image.svg','image/svg+xml'],[Buffer.from('GIF89a'),'image.gif','image/gif'],[giant,'giant.png','image/png']]) {
    const response = await get(path(await upload(bytes,name,type))); expect(response.status).toBe(415); expect(await response.json()).toEqual({ error:'preview_unsupported' });
  }
});
it('real Worker EML multipart returns headers, text and nested attachment names only', async () => {
  const response = await get(path(await upload(eml,'synthetic.eml','message/rfc822'))); expect(response.status).toBe(200);
  const body = await response.json(); expect(body.headers.subject).toBe('Synthetic multipart'); expect(body.headers.from).toContain('sender@example.invalid');
  expect(body.body.kind).toBe('text'); expect(body.body.text).toContain('Synthetic plain body'); expect(body.attachments).toEqual([{ name:'nested.txt',mediaType:'text/plain',size:txt.length }]);
});
it('real Worker HTML-only EML drops every attribute and script/style/template/head content', async () => {
  const response = await get(path(await upload(htmlEml,'synthetic-html.eml','message/rfc822'))); expect(response.status).toBe(200);
  const body = await response.json(); expect(body.body.kind).toBe('html-text'); expect(body.body.text).toContain('Safe HTML body'); expect(body.body.text).toContain('Readable link');
  expect(JSON.stringify(body)).not.toMatch(/SECRET|https:|cid:|onclick|srcset/);
});
it('real Worker truncates decoded text at 256 KiB and rejects corrupt EML', async () => {
  const bytes = Buffer.from('Subject: Long\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n' + Buffer.from('ě'.repeat(180000)).toString('base64'));
  const response = await get(path(await upload(bytes,'long.eml','message/rfc822'))); expect(response.status).toBe(200);
  const body = await response.json(); expect(body.truncated).toBe(true); expect(Buffer.byteLength(body.body.text)).toBeLessThanOrEqual(256*1024);
  for (const bytes of [Buffer.from('corrupt EML'), Buffer.from('Subject: corrupt\r\nContent-Transfer-Encoding: base64\r\n\r\n$bad')]) {
    const r = await get(path(await upload(bytes,'bad.eml','message/rfc822'))); expect(r.status).toBe(422); expect(await r.json()).toEqual({error:'preview_failed'});
  }
});
for (const [name,bytes] of [
  ['depth 9',nested(9)], ['65 parts',manyParts(64)],
  ['201 headers',Buffer.from(Array.from({length:201},(_,i)=>`X-${i}: x`).join('\r\n')+'\r\n\r\nBody')],
  ['1 MiB header line',Buffer.from('Subject: '+'x'.repeat(1024*1024)+'\r\n\r\nBody')],
  ['total headers over 64 KiB',Buffer.from(Array.from({length:100},(_,i)=>`X-${i}: ${'x'.repeat(700)}`).join('\r\n')+'\r\n\r\nBody')],
]) it(`pre-scan ${name}: real Worker 422; parser invocation count stays zero`, async () => {
  const parser = vi.fn(); await expect(emailPreview(bytes,parser)).rejects.toThrow(); expect(parser).not.toHaveBeenCalled();
  const response = await get(path(await upload(bytes,'limit.eml','message/rfc822'))); expect(response.status).toBe(422); expect(await response.json()).toEqual({error:'preview_failed'});
});
it('list route passes signed cursor through unchanged and rejects invalid/foreign cursor exactly like MCP', async () => {
  // Reuse the store page size (100); all files travel through the real MCP upload path.
  for (let i=0;i<101;i++) await upload(txt,`page-${i}.txt`,'text/plain');
  const url = '/api/tasks/preview%3Aa/files';
  const http = await (await get(url)).json(), mcp = await tool('list_task_files',{taskId:'preview:a'});
  expect(http.nextCursor).toBe(mcp.nextCursor); expect(http.files.map(f=>f.fileId)).toEqual(mcp.files.map(f=>f.id));
  expect(Object.keys(http.files[0]).sort()).toEqual(['createdAt','fileId','mediaType','name','preview','sha256','size']);
  const page2 = await (await get(url+'?cursor='+encodeURIComponent(http.nextCursor))).json(); expect(page2.files.length).toBeGreaterThan(0); expect(page2.nextCursor).toBe(null);
  for (const route of [url+'?cursor=bad', '/api/tasks/preview%3Ab/files?cursor='+encodeURIComponent(http.nextCursor),url+'?cursor=']) {
    const r = await get(route); expect(r.status).toBe(400); expect(await r.json()).toEqual({error:'invalid_arguments'});
  }
});
it('snapshot exposes only authoritative per-task count, reserved against patches', async () => {
  const snapshot = await (await get('/api/data.json')).json(); const task = snapshot.records.find(r=>r.id==='preview:a');
  const counts = await db.exec("SELECT count(*) AS n FROM task_files WHERE task_id='preview:a'"); expect(task.attachmentCount).toBe(counts[0].n);
  expect(JSON.stringify(snapshot)).not.toContain('dataBase64'); expect(task.files).toBeUndefined();
  const r = await fetch(new URL('/mcp',base),{method:'POST',headers:{'Cf-Access-Jwt-Assertion':m,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'upsert_record',arguments:{id:'preview:a',expectedRev:1,patch:{attachmentCount:900}}}})});
  expect((await r.json()).result.isError).toBe(true);
});
it('preview independently checks ready generation and GET checksum, with no HEAD or bytes on failure', async () => {
  const id = await upload(png,'integrity.png','image/png');
  const row = (await db.exec('SELECT * FROM files WHERE id=?',id))[0]; await bucket.delete(row.object_key);
  const response = await get(path(id)); expect(response.status).toBe(503); expect(await response.json()).toEqual({error:'content_unavailable'});
  const body = { objectKey:'key',file:{ name:'x.png',contentType:'image/png',size:png.length,sha256:sha(png) },outcome:'ready' };
  const getter = vi.fn(async()=>({size:png.length,checksums:{sha256:Uint8Array.from(Buffer.from(sha(png),'hex')).buffer},arrayBuffer:async()=>new Uint8Array(png.length).buffer}));
  const head = vi.fn();
  const mismatch = await previewAttachment('a','b',{capabilities:['supervisor:read']},{store:{downloadFile:async()=>body},bucket:{get:getter,head}});
  expect(mismatch.status).toBe(503); expect(getter).toHaveBeenCalledTimes(1); expect(head).not.toHaveBeenCalled();
});
it('parses JPEG SOF and all three WebP header layouts and enforces declared type', () => {
  const jpeg = Buffer.from([255,216,255,192,0,8,8,0,2,0,3,1]); expect(imageType(jpeg,'image/jpeg')).toBe('image/jpeg');
  for (const chunk of ['VP8X','VP8 ','VP8L']) {
    const b=Buffer.alloc(30); b.write('RIFF'); b.writeUInt32LE(22,4); b.write('WEBP',8); b.write(chunk,12); b.writeUInt32LE(10,16);
    if(chunk==='VP8 ') { b.set([0x9d,1,0x2a],23); b.writeUInt16LE(1,26); b.writeUInt16LE(1,28); }
    if(chunk==='VP8L') b[20]=0x2f;
    expect(imageType(b,'image/webp')).toBe('image/webp'); expect(imageType(b,'image/png')).toBe(null);
  }
});
it('read capability is required independently on files, preview and download', async () => {
  const denied = await runtime(keys.jwks,{permissions:['supervisor:write'],audiences:{'127.0.0.1':aud},extraBindings:{ATTACHMENTS_ENABLED:'true'}});
  try {
    const origin = await denied.ready;
    for(const path of ['/api/tasks/a/files','/api/tasks/a/files/b/preview','/api/tasks/a/files/b/download']) {
      const response = await fetch(new URL(path,origin),{headers:{'Cf-Access-Jwt-Assertion':d}});
      expect(response.status).toBe(403); expect(await response.json()).toEqual({error:'insufficient_scope'});
    }
  } finally {await denied.dispose();}
});
