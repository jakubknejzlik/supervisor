import { test, expect, newContext, screenshot, assertFunctionalCSP } from './proof.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { png, eml, htmlEml, txt } from '../../../worker/test/preview-fixtures.mjs';
let mf,base,d,m,stub;
const aud={dashboard:['attachment-e2e-d'],mcp:['attachment-e2e-m']};
const sha=b=>createHash('sha256').update(b).digest('hex');
async function tool(name,args) {
  const response=await fetch(new URL('/mcp',base),{method:'POST',headers:{'Cf-Access-Jwt-Assertion':m,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const {result}=await response.json();expect(result.isError).not.toBe(true);return JSON.parse(result.content[0].text);
}
async function task(name='Synthetic attachments') {const id='attachment:'+randomUUID();await tool('upsert_record',{id,expectedRev:0,patch:{name,state:'running'}});return id;}
async function upload(taskId,bytes,name,contentType) {return (await tool('upload_file',{taskId,name,contentType,size:bytes.length,sha256:sha(bytes),idempotencyKey:randomUUID(),dataBase64:bytes.toString('base64')})).file;}
const unlink=(taskId,fileId)=>tool('unlink_file',{taskId,fileId,idempotencyKey:randomUUID()});
const listPath=id=>`/api/tasks/${encodeURIComponent(id)}/files`;
const row=(page,file)=>page.locator(`.attachment-row[data-file-id="${file.id}"]`);
test.beforeAll(async()=>{
  const keys=await fixture();d=await keys.token({aud:aud.dashboard});m=await keys.token({aud:aud.mcp});
  mf=await runtime(keys.jwks,{audiences:{'127.0.0.1':aud},extraBindings:{ATTACHMENTS_ENABLED:'true',TEST_LOCAL_ASSERTION:JSON.stringify({dashboard:d,mcp:m})}});base=await mf.ready;
  const ns=await mf.getDurableObjectNamespace('STORE');stub=ns.get(ns.idFromName('supervisor-store-v1'));
});
test.afterAll(async()=>{await mf?.dispose();});
test.beforeEach(async({context})=>{ await context.setExtraHTTPHeaders({'Cf-Access-Jwt-Assertion':d}); });
async function open(page,id,locale='en') {await page.goto(new URL('/?record='+encodeURIComponent(id),base).href);await page.locator('#locale').selectOption(locale);await expect(page.locator('.attachments')).toBeVisible();await expect(page.locator('#connection-status')).toHaveText(/Live|Živě/);}
const previewButton=node=>node.getByRole('button',{name:/^(Preview|Náhled)$/});
for(const language of ['en','cs']) test(`safe image / EML / exact download, network isolation and mobile layout (${language})`,async({page},info)=>{
  const id=await task(), image=await upload(id,png,'Synthetic readable image filename.png','image/png'), email=await upload(id,eml,'Synthetic multipart.eml','message/rfc822'), html=await upload(id,htmlEml,'Synthetic HTML only.eml','message/rfc822'), text=await upload(id,txt,'Synthetic download.txt','text/plain');
  const requests=[];
  await page.route('**/*',route=>{requests.push(route.request().url());return route.continue();});
  await open(page,id,language);
  await expect(page.locator('.attachment-row')).toHaveCount(4);
  await expect(row(page,image).locator('.attachment-name')).toHaveText(image.name);await expect(row(page,image).locator('.attachment-name')).toHaveAttribute('title',image.name);
  await previewButton(row(page,image)).click();
  await expect.poll(()=>row(page,image).locator('img').evaluateAll(nodes=>nodes[0]?.naturalWidth||0)).toBeGreaterThan(0);
  await previewButton(row(page,email)).click();await expect(row(page,email).locator('pre')).toContainText('Synthetic plain body');await expect(row(page,email).locator('dl')).toContainText('Synthetic multipart');
  await expect(row(page,email).locator('.attachment-preview')).toContainText('nested.txt');await expect(row(page,email).locator('.attachment-preview a')).toHaveCount(0);
  await previewButton(row(page,html)).click();await expect(row(page,html).locator('pre')).toContainText('Safe HTML body');await expect(row(page,html).locator('pre')).not.toContainText('SECRET');
  await expect(row(page,text)).toContainText(language==='en'?'Preview not available':'Náhled není k dispozici');
  const [download]=await Promise.all([page.waitForEvent('download'),row(page,text).getByRole('link',{name:language==='en'?'Download':'Stáhnout'}).click()]);
  const downloaded=readFileSync(await download.path());expect(downloaded.equals(txt)).toBe(true);expect(sha(downloaded)).toBe(sha(txt));
  await row(page,image).scrollIntoViewIfNeeded();
  await screenshot(page, {path:info.outputPath(`attachments-image-${language}.png`),fullPage:true,caret:'initial'});
  await row(page,email).locator('pre').scrollIntoViewIfNeeded();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);
  for(const node of await row(page,email).locator('button,a').all()) expect((await node.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await screenshot(page, {path:info.outputPath(`attachments-${language}.png`),fullPage:true,caret:'initial'});
  expect(requests.length).toBeGreaterThan(0);
  for(const request of requests){const u=new URL(request);expect(u.origin).toBe(new URL(base).origin);expect(u.pathname==='/'||u.pathname.startsWith('/api/')||['/app.js','/style.css','/favicon.svg','/favicon-review.svg','/chevron.svg'].includes(u.pathname)).toBe(true);}
  // Changing the language while a preview is focused preserves modal, focus and reading position.
  await page.locator('#record-modal-content').evaluate(n=>{n.scrollTop=Math.min(100,(n.scrollHeight-n.clientHeight)/2);});
  await row(page,email).getByRole('button').evaluate(n=>n.focus({preventScroll:true}));const before=await page.locator('#record-modal-content').evaluate(n=>n.scrollTop);
  await page.locator('#locale').evaluate(n=>{n.value=n.value==='en'?'cs':'en';n.dispatchEvent(new Event('change'));});
  await expect(page.getByRole('dialog')).toBeVisible();await expect(row(page,email).getByRole('button')).toBeFocused();
  expect(Math.abs(await page.locator('#record-modal-content').evaluate(n=>n.scrollTop)-before)).toBeLessThanOrEqual(2);
  await unlink(id,image.id);await expect(row(page,image)).toHaveCount(0);await expect(page.locator('.attachments')).toContainText(/No longer available|Již není k dispozici/);
});
async function pageFiles(id,n=103) {const files=[];for(let i=0;i<n;i++)files.push(await upload(id,i%2?txt:png,`Synthetic page ${i}.`+(i%2?'txt':'png'),i%2?'text/plain':'image/png'));return files;}
test('paging appends by fileId without duplicates, then removes Load more',async({page})=>{
  const id=await task();await pageFiles(id);await open(page,id);
  await expect(page.locator('.attachment-row')).toHaveCount(100);await expect(page.locator('.attachment-more')).toBeVisible();
  await page.locator('.attachment-more').click();await expect(page.locator('.attachment-row')).toHaveCount(103);await expect(page.locator('.attachment-more')).toBeHidden();
  expect(await page.locator('.attachment-row').evaluateAll(nodes=>new Set(nodes.map(n=>n.dataset.fileId)).size)).toBe(103);
});
test('same-task generation race: delayed preview Y and page 2 Z cannot reappear after WS reset',async({page})=>{
  const id=await task();const files=await pageFiles(id);const ordered=files.sort((a,b)=>a.id.localeCompare(b.id));const y=ordered.slice(0,100).find(f=>f.contentType==='image/png'),z=ordered[100];
  await open(page,id);await expect(page.locator('.attachment-row')).toHaveCount(100);
  let releasePreview,releasePage,previewHeld=false,pageHeld=false;
  const previewGate=new Promise(r=>releasePreview=r),pageGate=new Promise(r=>releasePage=r);
  await page.route('**/api/tasks/**/files/**/preview',async route=>{const response=await route.fetch();previewHeld=true;await previewGate;await route.fulfill({response}).catch(()=>{});});
  await page.route('**/api/tasks/**/files?cursor=*',async route=>{const response=await route.fetch();pageHeld=true;await pageGate;await route.fulfill({response}).catch(()=>{});});
  await previewButton(row(page,y)).click();await page.locator('.attachment-more').click();
  await expect.poll(()=>previewHeld&&pageHeld).toBe(true);
  await unlink(id,y.id);await unlink(id,z.id);
  await expect(row(page,y)).toHaveCount(0);await expect(row(page,z)).toHaveCount(0);await expect(page.locator('.attachment-row')).toHaveCount(100);
  releasePreview();releasePage();await page.waitForTimeout(200);
  await expect(row(page,y)).toHaveCount(0);await expect(row(page,z)).toHaveCount(0);await expect(page.locator('.attachment-preview img')).toHaveCount(0);await expect(page.locator('.attachment-more')).toBeVisible();
  await page.unroute('**/api/tasks/**/files?cursor=*');await page.locator('.attachment-more').click();await expect(page.locator('.attachment-row')).toHaveCount(101);await expect(page.locator('.attachment-more')).toBeHidden();
});
test('1-to-1 replacement with the same count closes old preview and shows new file',async({page})=>{
  const id=await task(),other=await task(),old=await upload(id,png,'Synthetic old.png','image/png'),fresh=await upload(other,png,'Synthetic new.png','image/png');
  await open(page,id);await previewButton(row(page,old)).click();await expect(row(page,old).locator('img')).toBeVisible();
  // Deliberately delay list requests until both mutations have committed: count stays one.
  let release,holding=false;const gate=new Promise(r=>release=r);
  await page.route('**/api/tasks/**/files',async route=>{holding=true;await gate;await route.continue().catch(()=>{});});
  await unlink(id,old.id);await tool('attach_file',{fileId:fresh.id,taskIds:[id],idempotencyKey:randomUUID()});
  await expect.poll(()=>holding).toBe(true);release();
  await expect(row(page,old)).toHaveCount(0);await expect(row(page,fresh)).toBeVisible();await expect(page.locator('.attachment-preview img')).toHaveCount(0);await expect(page.locator('.attachments')).toContainText('No longer available');
});
test('server close during change reconnects with ids:[] and refreshes without reload',async({page})=>{
  test.setTimeout(60000);
  const sockets=[],frames=[];
  page.on('websocket',ws=>{sockets.push(ws);ws.on('framereceived',event=>{try{frames.push({socket:ws,event:JSON.parse(event.payload)});}catch{}});});
  const id=await task(),old=await upload(id,png,'Synthetic before disconnect.png','image/png');await open(page,id);await expect(row(page,old)).toBeVisible();
  expect(sockets).toHaveLength(1);
  const closed=sockets[0].waitForEvent('close',{timeout:45000});
  await page.evaluate(()=>{window.__sameDocument=true;});
  await stub.closeDashboardSockets();await unlink(id,old.id);const fresh=await upload(id,png,'Synthetic after reconnect.png','image/png');
  const {version}=await tool('list_task_files',{taskId:id});
  // Native close handshakes can outlast the 5s DOM assertion budget on Linux WebKit.
  // Wait for the transport and its real resync frame, then require a prompt UI refresh.
  await closed;
  await expect.poll(()=>frames.some(({socket,event:e})=>socket!==sockets[0]&&e.type==='changed'&&e.ids.length===0&&e.version>=version),{timeout:10000}).toBe(true);
  await expect(page.locator('#connection-status')).toHaveText('Live');
  await expect(row(page,fresh)).toBeVisible();await expect(row(page,old)).toHaveCount(0);
  expect(await page.evaluate(()=>window.__sameDocument)).toBe(true);
});
test('over-100-id broadcast ids:[] refreshes open attachment list',async({page})=>{
  await page.routeWebSocket('**/api/ws',ws=>{const server=ws.connectToServer();server.onMessage(message=>{try{const e=JSON.parse(String(message));if(e.type==='changed'&&e.ids.length)return;}catch{}ws.send(message);});});
  const id=await task(),old=await upload(id,png,'Synthetic before batch.png','image/png');await open(page,id);await expect(row(page,old)).toBeVisible();
  await unlink(id,old.id);const fresh=await upload(id,png,'Synthetic after batch.png','image/png');
  await stub.broadcastTestResync(Array.from({length:101},(_,i)=>'synthetic:batch-'+i));
  await expect(row(page,old)).toHaveCount(0);await expect(row(page,fresh)).toBeVisible();
});
for(const action of ['switch','close']) test(`task lifetime race discards delayed A list/preview after ${action}`,async({page})=>{
  const a=await task('Synthetic task A'),b=await task('Synthetic task B'),image=await upload(a,png,'Synthetic A only.png','image/png'),bfile=await upload(b,txt,'Synthetic B only.txt','text/plain');
  await tool('add_task_relationship',{type:'relates_to',fromTaskId:a,toTaskId:b});
  await open(page,a);await expect(row(page,image)).toBeVisible();
  const held=[],requests=[];const failures=[];
  page.on('request',req=>{if(req.url().includes(listPath(a)))requests.push(req.url());});page.on('requestfailed',req=>failures.push(req.url()));
  let release;const gate=new Promise(r=>release=r);
  await page.route('**/api/tasks/**/files/**/preview',async route=>{const response=await route.fetch();held.push('preview');await gate;await route.fulfill({response}).catch(()=>{});});
  await previewButton(row(page,image)).click();
  await page.route('**/api/tasks/**/files',async route=>{if(!route.request().url().includes(listPath(a)))return route.continue();const response=await route.fetch();held.push('list');await gate;await route.fulfill({response}).catch(()=>{});});
  await stub.broadcastTestResync([]);await expect.poll(()=>held.length).toBe(2);
  if(action==='switch')await page.locator('.record-relationships').getByRole('link',{name:'Synthetic task B',exact:true}).click();else await page.locator('#record-modal-close').click();
  const requestCount=requests.length;
  await unlink(a,image.id);release();await page.waitForTimeout(250);
  if(action==='switch'){await expect(page.getByRole('dialog').getByRole('heading',{name:'Synthetic task B',exact:true})).toBeVisible();await expect(row(page,bfile)).toBeVisible();await expect(row(page,image)).toHaveCount(0);}
  else {await expect(page.getByRole('dialog')).not.toBeVisible();await expect(page.locator('.attachments')).toHaveCount(0);}
  await expect(page.locator('.attachment-preview img')).toHaveCount(0);expect(requests.length).toBe(requestCount);expect(failures.filter(url=>url.includes(listPath(a))).length).toBeGreaterThanOrEqual(1);
});
test('flag-off client renders no attachment strings and issues no files or preview requests',async({page})=>{
  const keys=await fixture(),token=await keys.token({aud:aud.dashboard});const off=await runtime(keys.jwks,{audiences:{'127.0.0.1':aud},extraBindings:{ATTACHMENTS_ENABLED:'false'}});
  try{
    const origin=await off.ready;await page.context().setExtraHTTPHeaders({'Cf-Access-Jwt-Assertion':token});
    await page.route('**/api/data.json',async route=>{const response=await route.fetch();const data=await response.json();await route.fulfill({response,json:{...data,records:[{id:'synthetic:off',name:'Synthetic flag off',state:'running',attachmentCount:99}]}});});
    const requests=[];page.on('request',request=>requests.push(request.url()));await page.goto(new URL('/?record=synthetic%3Aoff',origin).href);
    await expect(page.getByRole('dialog')).toBeVisible();await expect(page.locator('.attachments')).toHaveCount(0);await expect(page.getByRole('dialog')).not.toContainText(/Attachments|Přílohy|Load more|Načíst další|No attachments|Žádné přílohy/);
    await page.locator('#locale').selectOption('cs');await page.waitForTimeout(150);expect(requests.filter(url=>/\/files(?:\/|\?|$)|\/preview(?:\?|$)/.test(url))).toEqual([]);
  }finally{await off.dispose();}
});
test('415 and 422 previews show localized fallback and retain Download',async({page})=>{
  const id=await task(),badImage=await upload(id,txt,'Synthetic mismatched.png','image/png'),badMail=await upload(id,Buffer.from('Corrupt synthetic email'),'Synthetic corrupt.eml','message/rfc822');
  await open(page,id,'cs');
  for(const file of [badImage,badMail]) {
    await previewButton(row(page,file)).click();await expect(row(page,file).locator('.attachment-preview')).toHaveText('Náhled není k dispozici');await expect(row(page,file).getByRole('link',{name:'Stáhnout'})).toBeVisible();
  }
});
for (const kind of ['email', 'image']) test(`one-shot 503 ${kind} retry survives EN-CS-EN with content and translated labels`, async ({ page }) => {
  const id = await task(), file = await upload(id, kind === 'email' ? eml : png, `Synthetic retry.${kind === 'email' ? 'eml' : 'png'}`, kind === 'email' ? 'message/rfc822' : 'image/png');
  let failed = false;
  await page.route('**/api/tasks/**/files/**/preview', async route => {
    if (!failed) { failed = true; return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"preview_failed"}' }); }
    return route.continue();
  });
  await open(page, id);
  const item = row(page, file), preview = item.locator('.attachment-preview');
  await previewButton(item).click(); await expect(preview).toHaveText('Preview not available');
  await item.getByRole('button', { name: 'Hide preview', exact: true }).click();
  await previewButton(item).click();
  if (kind === 'email') await expect(preview.locator('pre')).toContainText('Synthetic plain body');
  else await expect.poll(() => preview.locator('img').evaluateAll(nodes => nodes[0]?.naturalWidth || 0)).toBeGreaterThan(0);
  const body = kind === 'email' ? await preview.locator('pre').textContent() : null;
  for (const locale of ['cs', 'en']) {
    await page.locator('#locale').evaluate((node, locale) => { node.value = locale; node.dispatchEvent(new Event('change')); }, locale);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(preview).not.toHaveAttribute('data-attachment-i18n');
    await expect(preview).not.toContainText(/Preview not available|Náhled není k dispozici/);
    if (kind === 'email') {
      expect(await preview.locator('pre').textContent()).toBe(body);
      await expect(preview.locator('dt').first()).toHaveText(locale === 'cs' ? 'Od' : 'From');
      await expect(preview.locator('dt').last()).toHaveText(locale === 'cs' ? 'Předmět' : 'Subject');
    } else {
      await expect(preview.locator('img')).toHaveCount(1);
      expect(await preview.locator('img').evaluate(node => node.naturalWidth)).toBeGreaterThan(0);
    }
  }
});
test('functional CSP proof includes filters and preview dialog with zero events and no screenshots before assertion', async ({ page }) => {
  const id = await task(), file = await upload(id, png, 'Synthetic CSP.png', 'image/png');
  await open(page, id);
  await previewButton(row(page, file)).click(); await expect(row(page, file).locator('img')).toBeVisible();
  await page.locator('#record-modal-close').click();
  for (const theme of ['light', 'dark']) {
    await page.locator('#theme').selectOption(theme);
    for (const select of await page.locator('.filters select').all()) await select.selectOption({ index: 0 });
  }
  await page.locator('[data-record-id="' + id + '"] .record-title-button').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
  assertFunctionalCSP();
});
