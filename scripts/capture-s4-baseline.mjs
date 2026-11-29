import { upgradeHeaders } from '../apps/worker/test/runtime.mjs';
// Test-only snapshot generator. No historic asset is retained in the repository.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fixture, issuer, actor } from '../apps/worker/test/fixture.mjs';
const source = '0cb00f25a06bad67a560ab64afe2f363ba725717';
const root = process.cwd(), scratch = mkdtempSync(join(tmpdir(),'supervisor-s4-baseline-'));
let mf;
try {
  const manifest = JSON.parse(execFileSync('git',['show',source+':scripts/export-boundary.json'],{encoding:'utf8'}));
  for (const { from } of manifest.files) {
    const path = join(scratch,from); mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,execFileSync('git',['show',source+':'+from]));
  }
  symlinkSync(join(root,'node_modules'),join(scratch,'node_modules'));
  // Generate only within scratch and delete in finally. The runtime bundle maps
  // core imports back to S4 sources, never the candidate's patched schemas.
  execFileSync('bun',['scripts/build.ts','--assets-only'],{cwd:scratch,stdio:'pipe'});
  const output = await build({entryPoints:[join(scratch,'apps/worker/test/entry.ts')],bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['cloudflare:workers','node:*'],target:'es2022',alias:{'@supervisor/core':join(scratch,'packages/core/src')},nodePaths:[join(root,'apps/worker/node_modules')],define:{__SUPERVISOR_VERSION__:'"0.1.0"',__SUPERVISOR_COMMIT__:'"0cb00f2"'}});
  const keys = await fixture(), audience = 'baseline-d';
  mf = new Miniflare(convertV4MiniflareOptions({modules:true,script:output.outputFiles[0].text,compatibilityDate:'2026-11-23',compatibilityFlags:['nodejs_compat'],r2Buckets:['ATTACHMENTS'],durableObjects:{STORE:{className:'SupervisorStore',useSQLite:true}},bindings:{UPDATE_CHECK_ENABLED:'false',ACCESS_TEAM_DOMAIN:new URL(issuer).host,ACCESS_AUDS:JSON.stringify({'127.0.0.1':{dashboard:[audience],mcp:['baseline-m']}}),ALLOWED_EMAILS:JSON.stringify({[actor]:['supervisor:read','supervisor:write']}),TEST_JWKS:JSON.stringify(keys.jwks)}}));
  const base=await mf.ready, d=await keys.token({aud:audience}), m=await keys.token({aud:'baseline-m'});
  const records=[];
  for(const [method,path] of [['GET','/'],['HEAD','/'],['GET','/index.html'],['GET','/app.js'],['GET','/style.css'],['GET','/api/data.json'],['GET','/api/tasks/a/files'],['GET','/api/tasks/a/files/f/preview'],['GET','/api/tasks/a/files/f/download']]) {
    const response=await mf.dispatchFetch(new URL(path,base),{method,headers:{'Cf-Access-Jwt-Assertion':d}});
    const body=await response.text();
    records.push({method,path,status:response.status,headers:[...response.headers].sort(),...(path.includes('/files')?{body}:path==='/api/data.json'?{json:JSON.parse(body)}:{})});
  }
  const ws=await upgradeHeaders(base,d);
  records.push({method:'GET',path:'/api/ws',...ws});
  const response=await mf.dispatchFetch(new URL('/mcp',base),{method:'POST',headers:{'Cf-Access-Jwt-Assertion':m,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  const tools=await response.json();
  const called = await mf.dispatchFetch(new URL('/mcp',base),{method:'POST',headers:{'Cf-Access-Jwt-Assertion':m,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'upsert_record',arguments:{id:'baseline:extension',expectedRev:0,patch:{name:'Legacy extension',attachmentCount:917}}}})});
  const extension = JSON.parse((await called.json()).result.content[0].text);
  const extensionData = await (await mf.dispatchFetch(new URL('/api/data.json',base),{headers:{'Cf-Access-Jwt-Assertion':d}})).json();
  writeFileSync(resolve('apps/worker/test/s4-baseline.json'),JSON.stringify({source,records,tools,extension,extensionData},null,2)+'\n');
  console.log('Captured S4 route/header and tools/list JSON baseline');
} finally { await mf?.dispose(); rmSync(scratch,{recursive:true,force:true}); }
