/*
 * Exercise the compiled panel on a fresh loopback listener. No database,
 * existing .env, browser profile or running development server is used.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv } from 'node:util';
import { chromium } from 'playwright';
import { ADMIN_EP, ADMIN_REQUEST_HEADER } from '@closechat/shared/admin';
import { startSetup, stopSetup } from '../src/operations/installation.ts';
import { createInstallationApp } from '../src/admin/admin-app.ts';
import { renderEnvExample } from '../src/config-schema.ts';
import { repositoryRoot } from '../src/local-paths.ts';

async function start(t:TestContext,expired=false) {
  const root = mkdtempSync(join(tmpdir(),'clct-browser-'));
  const file = join(root,'.env');
  writeFileSync(file,renderEnvExample(),{mode:0o600});
  const webRoot = join(repositoryRoot,'packages/frontend/dist-admin');
  const server = createServer();
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(done=>server.close(()=>done()));
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  await once(server.listen(0,'127.0.0.1'),'listening');
  const address = server.address();
  assert.ok(address && typeof address==='object');
  const origin = 'http://127.0.0.1:'+address.port;
  const adminPath = parseEnv(renderEnvExample()).CLOSECHAT_ADMIN_PATH!;
  const key = randomBytes(32).toString('base64url');
  const proposed = {CLOSECHAT_ADMIN_HOST:'127.0.0.1',CLOSECHAT_ADMIN_PORT:String(address.port)};
  let saves = 0;
  const app = createInstallationApp({root,webRoot,adminPath,origin,key,proposed,expires:Date.now()+(expired?-1:90000),saved:()=>{ saves++; }});
  server.on('request',app.callback());
  async function post(body:unknown,from=origin,header='1') {
    const response=await fetch(origin+ADMIN_EP.setup,{method:'POST',headers:{
      origin:from,'content-type':'application/json',[ADMIN_REQUEST_HEADER]:header,
    },body:JSON.stringify(body)});
    const text=await response.text();
    assert.ok(!text.includes(key));
    return {status:response.status,data:JSON.parse(text).data};
  }
  return {key,origin,url:origin+adminPath+'/',file,post,saves:()=>saves};
}

test('installation rejects expired and foreign requests, non-setup edits and changed files',async t=>{
  const expired=await start(t,true);
  assert.equal((await expired.post({key:expired.key})).status,409);
  const {key,post,origin,file,saves}=await start(t);
  assert.equal((await post({key},'https://another.example.org')).status,403);
  assert.equal((await post({key},origin,'0')).status,403);
  assert.equal((await post({key:'x'.repeat(43)})).status,403);
  assert.equal((await fetch(origin+ADMIN_EP.environment)).status,404);
  const {data}=await post({key});
  assert.equal(data.fields.filter((field:{policy:string;value:unknown})=>field.policy==='secret' && field.value!==null).length,0);
  const draft={revision:data.revision,fill:false,changes:{CLOSECHAT_MEDIA_MULTIPART:'0'}};
  assert.equal((await post({key,draft})).status,400);
  assert.equal((await post({key,draft:{...draft,changes:{},document:'NODE_ENV=production'}})).status,400);
  assert.equal((await post({key,draft:{...draft,changes:{}},target:'unreviewed'})).status,400);
  const before=renderEnvExample()+'\n# operator edit\n';
  writeFileSync(file,before);
  assert.equal((await post({key})).status,409);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(saves(),0);
});

test('first-run panel without MySQL or Redis, preview, correct, save once and retire the key',async t=>{
  const {url,key,post,file,saves}=await start(t);
  const channel=process.env.CLOSECHAT_TEST_BROWSER_CHANNEL;
  const browser=await chromium.launch(channel?{channel}:{});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:960,height:740}});
  page.setDefaultTimeout(10000);
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.name));
  await page.goto(url);
  const credential=page.getByLabel('配置密钥');
  await credential.fill(key);
  await page.getByRole('button',{name:'继续',exact:true}).click();
  const chat=page.getByLabel('聊天主入口',{exact:true});
  await chat.waitFor();
  for (const width of [320,600,960]) {
    await page.setViewportSize({width,height:720});
    await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),String(width));
    const action=page.getByRole('button',{name:'预览配置'});
    await action.scrollIntoViewIfNeeded();
    await action.click({trial:true});
  }
  const admin=page.getByLabel('管理主入口',{exact:true});
  await chat.fill('http://chat.example.org');
  await admin.fill('https://console.example.org');
  await page.getByRole('button',{name:'预览配置'}).click();
  await page.locator('input[aria-invalid=true]').first().waitFor();
  await chat.fill('https://chat.example.org');
  const password=randomBytes(18).toString('hex');
  await page.getByLabel('数据库口令',{exact:true}).fill(password);
  await page.getByRole('button',{name:'预览配置'}).click();
  await page.getByRole('button',{name:'返回修改'}).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes(password));
  assert.equal(readFileSync(file,'utf8'),renderEnvExample());
  await page.getByRole('button',{name:'返回修改'}).click();
  await admin.fill('https://admin.example.org');
  await page.getByRole('button',{name:'预览配置'}).click();
  await page.getByRole('button',{name:'保存并关闭'}).click();
  await page.getByText('配置已保存',{exact:true}).waitFor();
  const env=parseEnv(readFileSync(file,'utf8'));
  assert.equal(env.NODE_ENV,'production');
  assert.equal(env.CLOSECHAT_ADMIN_URL,'https://admin.example.org');
  assert.equal(env.CLOSECHAT_PUBLIC_URL,'https://chat.example.org');
  assert.ok(env.CLOSECHAT_DB_MYSQL_PASSWORD===password);
  assert.equal((await post({key})).status,409);
  assert.equal(saves(),1);
  assert.deepEqual(errors,[]);
});

test('a detached setup listener survives launcher disconnect, rotates and relinquishes its port',async t=>{
  const root=mkdtempSync(join(tmpdir(),'clct-detached-'));
  const file=join(root,'.env');
  writeFileSync(file,renderEnvExample(),{mode:0o600});
  t.after(async ()=>{
    await stopSetup(root);
    rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  });
  const probe=createServer();
  await once(probe.listen(0,'127.0.0.1'),'listening');
  const address=probe.address();
  assert.ok(address && typeof address==='object');
  const port=address.port;
  await new Promise<void>(resolve=>probe.close(()=>resolve()));
  const launch=()=>startSetup(repositoryRoot,root,false,'127.0.0.1',port,port===45001?45002:45001);
  const before=Date.now();
  const first=await launch();
  assert.ok(first.expires>=before+92*24*60*60*1000);
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal((await fetch(first.url)).status,200);
  assert.ok(!readFileSync(join(root,'.local/setup.json'),'utf8').includes(first.key));
  assert.ok(await stopSetup(root));
  await assert.rejects(fetch(first.url));
  const current=await launch();
  assert.ok(current.key!==first.key);
  const origin=new URL(current.url).origin;
  const post=(body:unknown)=>fetch(origin+ADMIN_EP.setup,{method:'POST',
    headers:{origin,'content-type':'application/json',[ADMIN_REQUEST_HEADER]:'1'},body:JSON.stringify(body)});
  assert.equal((await post({key:first.key})).status,403);
  const key=current.key;
  const {data}=await (await post({key})).json() as {data:{revision:string;proposed:Record<string,string>}};
  const draft={revision:data.revision,fill:false,changes:{...data.proposed,
    CLOSECHAT_ADMIN_URL:'https://admin.example.org',CLOSECHAT_PUBLIC_URL:'https://chat.example.org'}};
  const plan=await (await post({key,draft})).json() as {data:{target:string}};
  assert.equal((await post({key,draft,target:plan.data.target})).status,200);
  assert.equal(parseEnv(readFileSync(file,'utf8')).NODE_ENV,'production');
  await assert.rejects(fetch(current.url));
});
