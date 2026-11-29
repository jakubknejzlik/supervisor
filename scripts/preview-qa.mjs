// Optional read-only external QA inputs. Nothing is copied into repository fixtures.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { chromium } from '@playwright/test';
import { fixture } from '../apps/worker/test/fixture.mjs';
import { runtime } from '../apps/worker/test/runtime.mjs';
const directory=resolve(process.argv[2]||(()=>{throw new Error('Pass external QA directory');})());
const keys=await fixture(),aud={dashboard:['qa-d'],mcp:['qa-m']},d=await keys.token({aud:aud.dashboard}),m=await keys.token({aud:aud.mcp});
const mf=await runtime(keys.jwks,{audiences:{'127.0.0.1':aud},extraBindings:{ATTACHMENTS_ENABLED:'true'}});
let browser;
try{
  const base=await mf.ready;
  const call=async(name,args)=>{
    const r=await fetch(new URL('/mcp',base),{method:'POST',headers:{'Cf-Access-Jwt-Assertion':m,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    const {result}=await r.json();if(result.isError)throw new Error('QA MCP tool failed: '+result.content[0].text);return JSON.parse(result.content[0].text);
  };
  const taskId='synthetic:external-qa';await call('upsert_record',{id:taskId,expectedRev:0,patch:{name:'Synthetic external QA'}});
  const results=[];
  browser=await chromium.launch();const context=await browser.newContext({extraHTTPHeaders:{'Cf-Access-Jwt-Assertion':d}}),page=await context.newPage();
  for(const [name,contentType] of [['synthetic-review.eml','message/rfc822'],['synthetic-html-only.eml','message/rfc822'],['synthetic-mockup.png','image/png'],['synthetic-download.txt','text/plain']]) {
    const bytes=readFileSync(join(directory,name)),sha256=createHash('sha256').update(bytes).digest('hex');
    const {file}=await call('upload_file',{taskId,name:basename(name),contentType,size:bytes.length,sha256,idempotencyKey:randomUUID(),dataBase64:bytes.toString('base64')});
    const path=`/api/tasks/${encodeURIComponent(taskId)}/files/${file.id}`;
    const preview=await fetch(new URL(path+'/preview',base),{headers:{'Cf-Access-Jwt-Assertion':d}});
    const download=await fetch(new URL(path+'/download',base),{headers:{'Cf-Access-Jwt-Assertion':d}}),downloaded=Buffer.from(await download.arrayBuffer());
    if(download.status!==200||!downloaded.equals(bytes))throw new Error('QA download bytes differ');
    const result={name,size:bytes.length,sha256,previewStatus:preview.status,downloadStatus:download.status,downloadSha256:createHash('sha256').update(downloaded).digest('hex')};
    if(contentType==='message/rfc822') {const mail=await preview.json();result.bodyKind=mail.body?.kind;result.textBytes=Buffer.byteLength(mail.body?.text||'');result.nestedAttachments=mail.attachments?.length;result.truncated=mail.truncated;if(preview.status!==200)throw new Error('QA email preview failed');}
    if(contentType==='image/png') {await page.goto(new URL('/?record='+encodeURIComponent(taskId),base).href);const row=page.locator(`[data-file-id="${file.id}"]`);await row.getByRole('button',{name:'Preview',exact:true}).click();await row.locator('img').waitFor();result.naturalWidth=await row.locator('img').evaluate(n=>n.naturalWidth);if(!result.naturalWidth)throw new Error('QA image did not decode');}
    results.push(result);
  }
  mkdirSync('.local',{recursive:true});writeFileSync('.local/preview-qa.json',JSON.stringify(results,null,2)+'\n');console.log(JSON.stringify(results,null,2));
}finally{await browser?.close();await mf.dispose();}
