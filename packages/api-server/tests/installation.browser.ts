/*
 * Exercise the compiled panel on a fresh loopback listener. No database,
 * existing .env, browser profile or running development server is used.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv } from 'node:util';
import { chromium } from 'playwright';
import { ADMIN_EP, ADMIN_REQUEST_HEADER } from '@closechat/shared/admin';
import { startSetup, stopSetup } from '../src/operations/installation.ts';
import { createInstallationApp } from '../src/admin/admin-app.ts';
import { renderEnvExample } from '../src/config-schema.ts';
import { repositoryRoot } from '../src/local-paths.ts';

async function start(t:TestContext,expired=false,options:Pick<Parameters<typeof createInstallationApp>[0],'database'|'sandbox'|'startup'>={},bind='127.0.0.1') {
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
  await once(server.listen(0,bind),'listening');
  const address = server.address();
  assert.ok(address && typeof address==='object');
  const origin = 'http://'+bind+':'+address.port;
  const adminPath = parseEnv(renderEnvExample()).CLOSECHAT_ADMIN_PATH!;
  const key = randomBytes(32).toString('base64url');
  const proposed = {CLOSECHAT_ADMIN_HOST:bind,CLOSECHAT_ADMIN_PORT:String(address.port),
    CLOSECHAT_HTTP_PORT:address.port===19340?'19341':'19340'};
  const completions:boolean[]=[];
  const app = createInstallationApp({root,webRoot,adminPath,key,proposed,...options,
    expires:Date.now()+(expired?-1:90000),saved:ready=>completions.push(ready)});
  server.on('request',app.callback());
  async function post(body:unknown,from=origin,header='1') {
    const response=await fetch(origin+ADMIN_EP.setup,{method:'POST',headers:{
      origin:from,'content-type':'application/json',[ADMIN_REQUEST_HEADER]:header,
    },body:JSON.stringify(body)});
    const text=await response.text();
    assert.ok(!text.includes(key));
    return {status:response.status,data:JSON.parse(text).data};
  }
  return {key,origin,url:origin+adminPath+'/',file,post,saves:()=>completions.length,completions};
}

test('installation rejects expired and foreign requests, non-setup edits and changed files',async t=>{
  const expired=await start(t,true);
  assert.equal((await expired.post({key:expired.key})).status,409);
  const {key,post,origin,file,saves}=await start(t);
  assert.equal((await post({key},'https://another.example.org')).status,403);
  assert.equal((await post({key},origin,'0')).status,403);
  assert.equal((await post({key:'x'.repeat(43)})).status,403);
  assert.equal((await fetch(origin+ADMIN_EP.environment)).status,404);
  for (const path of [ADMIN_EP.login,ADMIN_EP.bootstrapRedeem]) {
    const response=await fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',[ADMIN_REQUEST_HEADER]:'1'},
      body:JSON.stringify({key,token:key})});
    assert.equal(response.status,404);
    assert.equal(response.headers.has('set-cookie'),false);
  }
  const {data}=await post({key});
  for (const name of ['CLOSECHAT_ADMIN_HOST','CLOSECHAT_ADMIN_PORT','CLOSECHAT_HTTP_PORT']) {
    assert.equal(data.fields.find((field:{key:string})=>field.key===name).fallback,data.proposed[name]);
  }
  assert.equal(data.fields.filter((field:{policy:string;value:unknown})=>field.policy==='secret' && field.value!==null).length,0);
  const draft={revision:data.revision,fill:false,changes:{NODE_ENV:'development'}};
  assert.equal((await post({key,draft})).status,400);
  assert.equal((await post({key,draft:{...draft,changes:{},document:'NODE_ENV=production'}})).status,400);
  const editor={key,action:'document',draft:{...draft,changes:{}}};
  const {document}=(await post(editor)).data;
  assert.ok(!document.includes('NODE_ENV=') && !document.includes('CLOSECHAT_DB_MYSQL_PASSWORD='));
  assert.equal((await post({...editor,text:document+'\nNODE_ENV=development'})).status,400);
  assert.equal((await post({...editor,text:document+'\nCLOSECHAT_DB_MYSQL_PASSWORD=value'})).status,400);
  assert.equal((await post({key,draft:{...draft,changes:{}},target:'unreviewed'})).status,400);
  const before=renderEnvExample()+'\n# operator edit\n';
  writeFileSync(file,before);
  assert.equal((await post({key})).status,409);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(saves(),0);
});

test('leaving setup retires the key without touching the environment or enabling bootstrap',async t=>{
  const {key,origin,post,file,saves}=await start(t);
  const state=await (await fetch(origin+ADMIN_EP.bootstrapState)).json();
  assert.equal(state.data.setup,true);
  assert.equal(state.data.bootstrapAvailable,undefined);
  assert.equal((await post({key,action:'skip',confirm:true})).data.saved,false);
  assert.equal((await post({key})).status,409);
  assert.equal(readFileSync(file,'utf8'),renderEnvExample());
  assert.equal(saves(),1);
});

test('setup binds schema approval to the reviewed configuration, digest and active key',async t=>{
  const password=randomBytes(24).toString('hex');
  const digest=randomBytes(32).toString('hex');
  let blocked=true;
  let writes=0;
  let release!:()=>void;
  let notify!:()=>void;
  const pending=new Promise<void>(resolve=>{ release=resolve; });
  const started=new Promise<void>(resolve=>{ notify=resolve; });
  const {key,post,file,saves}=await start(t,false,{database:{
    async plan(values) {
      assert.ok(values.CLOSECHAT_DB_MYSQL_PASSWORD===password);
      return {digest,checkedAt:Date.now(),tables:{business:[]},plans:[{role:'business',name:JSON.stringify(['127.0.0.1',3306,'closechat_test']),
        actions:[{table:'example',sql:'CREATE TABLE example (id INT)'}],blockers:blocked?['example.id']:[]}]};
    },
    async apply(_,approved) {
      assert.equal(approved,digest);
      writes++;
      notify();
      await pending;
    },
  }});
  const {data}=await post({key});
  const draft={revision:data.revision,fill:false,replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:password},
    changes:{...data.proposed,CLOSECHAT_DB_MYSQL_DATABASE:'closechat_test',
      CLOSECHAT_ADMIN_URL:'https://admin.example.org',CLOSECHAT_PUBLIC_URL:'https://chat.example.org'}};
  const {target}=(await post({key,draft})).data;
  const review={key,draft,target,action:'plan'};
  const sync={...review,action:'sync',digest,confirm:true};
  assert.equal((await post(sync)).status,409);
  assert.equal((await post(review)).status,200);
  assert.equal((await post(sync)).status,409);
  blocked=false;
  const plan=await post(review);
  assert.equal(plan.data.digest,digest);
  assert.ok(!JSON.stringify(plan.data).includes(password));
  assert.equal((await post({...sync,confirm:false})).status,409);
  assert.equal((await post({...sync,startServices:true})).status,409);
  assert.equal((await post({...sync,digest:'0'.repeat(64)})).status,409);
  assert.equal((await post({...sync,draft:{...draft,replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'changed'}}})).status,400);
  assert.equal(writes,0);
  assert.equal(readFileSync(file,'utf8'),renderEnvExample());
  const saving=post(sync);
  await started;
  try {
    assert.equal((await post(sync)).status,409);
    assert.equal((await post({key,action:'skip',confirm:true})).status,409);
  } finally { release(); }
  assert.equal((await saving).data.saved,true);
  assert.equal((await post(sync)).status,409);
  assert.equal(writes,1);
  assert.equal(saves(),1);
});

function readyDatabase(checked:()=>void) {
  return {
    async plan() {
      checked();
      return {digest:'1'.repeat(64),checkedAt:Date.now(),tables:{business:[]},plans:[{
        role:'business' as const,name:JSON.stringify(['127.0.0.1',3306,'closechat_test']),actions:[],blockers:[],
      }]};
    },
    async apply() { assert.fail('empty plan must not execute DDL'); },
  };
}

test('managed setup advances one step at a time and hands off only a confirmed, current plan',async t=>{
  let plans=0;
  const {url,key,completions,origin,file}=await start(t,false,{startup:'managed',database:readyDatabase(()=>plans++)});
  const pending=join(dirname(file),'.local/setup-listeners.json');
  mkdirSync(dirname(pending),{recursive:true});
  writeFileSync(pending,'{}');
  const channel=process.env.CLOSECHAT_TEST_BROWSER_CHANNEL;
  const browser=await chromium.launch(channel?{channel}:{});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1120,height:720},colorScheme:'dark'});
  page.setDefaultTimeout(10000);
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.name));
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await page.goto(url);
  await page.getByLabel('配置密钥').fill(key);
  assert.equal(await button('返回密钥验证').count(),0);
  await button('继续').click();
  await button('返回密钥验证').click();
  await button('取消').click();
  const categories=page.getByRole('navigation',{name:'配置分类'});
  const port=new URL(origin).port;
  for (const [category,label,expected] of [['服务入口','聊天端口',port==='19340'?'19341':'19340'],['管理端','管理端口',port]] as const) {
    await categories.getByRole('button',{name:new RegExp(category)}).click();
    const control=page.getByLabel(label,{exact:true});
    assert.equal(await control.inputValue(),expected);
    assert.equal(await control.getAttribute('placeholder'),expected);
  }
  await page.getByRole('navigation',{name:'配置分类'}).getByRole('button',{name:/MySQL/}).click();
  await page.getByLabel('业务库名',{exact:true}).fill('closechat_test');
  const password=randomBytes(18).toString('hex');
  await page.getByLabel('数据库口令',{exact:true}).fill(password);
  await button('预览配置').click();
  const back=button('返回修改'),next=button('检查数据库');
  await next.waitFor();
  const a=await back.boundingBox(),b=await next.boundingBox();
  assert.ok(a && b && a.x===b.x && a.y+a.height<b.y);
  await button('查看完整配置差异').click();
  assert.ok(!(await page.locator('body').innerText()).includes(password));
  await next.click();
  await button('返回核对配置').click();
  await next.click();
  await button('保存并继续').click();
  await button('取消').click();
  assert.deepEqual(completions,[]);
  assert.equal(readFileSync(file,'utf8'),renderEnvExample());
  await button('保存并继续').click();
  await button('确认保存').click();
  await page.getByText('clct admin token',{exact:true}).waitFor();
  assert.equal(await page.getByText(/^ssh -N/).count(),0);
  const copy=button('复制获取令牌命令');
  await page.mouse.move(1,1);
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('code + button')!).opacity==='0');
  await copy.focus();
  await page.waitForFunction(()=>getComputedStyle(document.activeElement!).opacity==='1');
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{
    writeText:(value:string)=>{ document.title=value; },
  }}));
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.title==='clct admin token');
  assert.deepEqual(completions,[true]);
  assert.equal(existsSync(pending),false);
  assert.equal(plans,3);
  await button('查看已保存的配置').click();
  assert.equal(await next.count(),0);
  await button('返回初始化指引').click();
  await button('继续创建根管理员').click();
  await page.getByRole('alert').waitFor();
  assert.equal(await button('继续创建根管理员').count(),1);
  await page.route(origin+ADMIN_EP.bootstrapState,route=>route.fulfill({json:{code:0,
    data:{initialized:false,bootstrapAvailable:true,rootPresent:false,time:Date.now()}}}));
  await button('继续创建根管理员').click();
  await page.getByLabel('一次性初始化令牌').waitFor();
  await button('复制获取令牌命令').waitFor();
  const setup=page.getByRole('region',{name:'绑定验证器'});
  const keyBlock=setup.locator('code').first();
  const manual=button('手动设置与导入链接');
  const secret=await keyBlock.textContent();
  assert.ok(secret && /^[A-Z2-7]+$/.test(secret));
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
    writeText:(value:string)=>{ document.title=value.length.toString(); },
  }}));
  await button('复制验证器密钥').click();
  assert.equal(await page.title(),String(secret.length));
  await manual.click();
  await button('复制验证器导入链接').waitFor();
  assert.ok((await setup.locator('code').last().textContent())?.includes('secret='+secret));
  await page.setViewportSize({width:320,height:760});
  await button('复制验证器导入链接').click();
  assert.ok(Number(await page.title())>secret.length);
  assert.ok(await setup.evaluate(node=>node.scrollWidth<=node.clientWidth && document.documentElement.scrollWidth<=innerWidth));
  await manual.click();
  await button('复制验证器导入链接').waitFor({state:'hidden'});
  assert.ok(await keyBlock.textContent()===secret);
  assert.equal(await page.locator('[aria-invalid=true]').count(),0);
  assert.deepEqual(errors,[]);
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
  await page.getByRole('button',{name:'测试配置'}).click();
  await page.getByRole('button',{name:'返回配置'}).click();
  await page.getByRole('button',{name:'编辑配置文件'}).click();
  const editor=page.getByRole('textbox',{name:'配置文件内容'});
  const source=await editor.inputValue();
  assert.match(source,/^CLOSECHAT_PUBLIC_URL=.*https:\/\/chat\.example\.org/m);
  await editor.fill(source.replace(/^CLOSECHAT_PUBLIC_URL=.*$/m,'CLOSECHAT_PUBLIC_URL=https://web.example.org'));
  const edited=page.waitForResponse(r=>r.url().endsWith(ADMIN_EP.setup) && r.request().method()==='POST');
  await page.getByRole('button',{name:'应用到表单'}).click();
  const response=await edited;
  if (!response.ok()) {
    const error=await response.json();
    assert.fail([response.status(),error.code,error.data?.fields?.document].join(' '));
  }
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert.equal(await chat.inputValue(),'https://web.example.org');
  await chat.fill('https://chat.example.org');
  const categories=page.getByRole('navigation',{name:'配置分类'});
  const search=page.getByRole('textbox',{name:'搜索配置'});
  await search.fill('CLOSECHAT_MEDIA_MULTIPART');
  await page.getByText('CLOSECHAT_MEDIA_MULTIPART',{exact:true}).waitFor();
  await categories.getByRole('button',{name:/MySQL/}).click();
  const password=randomBytes(18).toString('hex');
  await page.getByLabel('数据库口令',{exact:true}).fill(password);
  await page.getByRole('button',{name:'预览配置'}).click();
  await page.getByRole('button',{name:'返回修改'}).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes(password));
  assert.equal(readFileSync(file,'utf8'),renderEnvExample());
  await page.getByRole('button',{name:'返回修改'}).click();
  await categories.getByRole('button',{name:/服务入口/}).click();
  await admin.fill('https://admin.example.org');
  await page.getByRole('button',{name:'预览配置'}).click();
  const save=page.getByRole('button',{name:'保存配置',exact:true});
  await save.click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'取消'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(saves(),0);
  await save.click();
  await dialog.getByRole('button',{name:'确认保存'}).click();
  await page.getByText('closechat setup --finish',{exact:true}).waitFor();
  const env=parseEnv(readFileSync(file,'utf8'));
  assert.equal(env.NODE_ENV,'production');
  assert.equal(env.CLOSECHAT_ADMIN_URL,'https://admin.example.org');
  assert.equal(env.CLOSECHAT_PUBLIC_URL,'https://chat.example.org');
  assert.ok(env.CLOSECHAT_DB_MYSQL_PASSWORD===password);
  assert.equal((await post({key})).status,409);
  assert.equal(saves(),1);
  assert.deepEqual(errors,[]);
});

function privateInterface() {
  return Object.values(networkInterfaces()).flat().find(adapter=>
    adapter?.family==='IPv4' && !adapter.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(adapter.address));
}

test('the LAN guide copies the real SSH destination on HTTP and wraps commands on narrow screens',async t=>{
  const lan=privateInterface();
  if (!lan) return t.skip('No private IPv4 interface');
  const {url,key}=await start(t,false,{startup:'managed',database:readyDatabase(()=>{})},lan.address);
  const port=new URL(url).port;
  const channel=process.env.CLOSECHAT_TEST_BROWSER_CHANNEL;
  const browser=await chromium.launch(channel?{channel}:{});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1120,height:860},colorScheme:'dark'});
  page.setDefaultTimeout(10000);
  await page.goto(url);
  await page.getByLabel('配置密钥').fill(key);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await button('继续').click();
  await page.getByRole('navigation',{name:'配置分类'}).getByRole('button',{name:/MySQL/}).click();
  await page.getByLabel('业务库名',{exact:true}).fill('closechat_test');
  await page.getByLabel('数据库口令',{exact:true}).fill(randomBytes(18).toString('hex'));
  for (const name of ['预览配置','检查数据库','保存并继续','确认保存']) await button(name).click();
  const command='ssh -N -L 127.0.0.1:'+port+':'+lan.address+':'+port+' '+lan.address;
  const text=page.getByText(command,{exact:true});
  await text.waitFor();
  await text.hover();
  const copy=button('复制SSH 转发命令');
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('code + button[aria-label*="SSH"]')!).opacity==='1');
  await page.evaluate(()=>{
    document.execCommand=action=>{
      if (action!=='copy' || !(document.activeElement instanceof HTMLTextAreaElement)) return false;
      document.title=document.activeElement.value;
      return true;
    };
  });
  await copy.click();
  await page.waitForFunction(value=>document.title===value,command);
  assert.equal(await page.locator('textarea').count(),0);
  assert.equal(await page.locator('[aria-expanded]').count(),0);
  for (const width of [600,320]) {
    await page.setViewportSize({width,height:680});
    assert.ok(await text.evaluate(node=>node.scrollWidth<=node.clientWidth && document.documentElement.scrollWidth<=innerWidth));
    await copy.click({trial:true});
  }
});

test('setup uses the selected IPv4 interface and accepts only the actual socket origin',async t=>{
  const lan=privateInterface();
  if (!lan) return t.skip('No private IPv4 interface');
  const root=mkdtempSync(join(tmpdir(),'clct-bind-'));
  writeFileSync(join(root,'.env'),renderEnvExample(),{mode:0o600});
  t.after(async()=>{
    await stopSetup(root);
    rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  });
  for (const host of ['0.0.0.0',lan.address]) {
    const probe=createServer();
    await once(probe.listen(0,host),'listening');
    const address=probe.address();
    assert.ok(address && typeof address==='object');
    const {port}=address;
    await new Promise<void>(done=>probe.close(()=>done()));
    const {key,url}=await startSetup(repositoryRoot,root,false,host,port,port===45001?45002:45001);
    const origin:string='http://'+lan.address+':'+port;
    const loopback='http://127.0.0.1:'+port;
    assert.equal(new URL(url).origin,host===lan.address?origin:loopback);
    assert.equal((await fetch(origin+new URL(url).pathname)).status,200);
    const post=(from:string)=>fetch(origin+ADMIN_EP.setup,{method:'POST',
      headers:{origin:from,'content-type':'application/json',[ADMIN_REQUEST_HEADER]:'1'},
      body:JSON.stringify({key})});
    assert.equal((await post(loopback)).status,403);
    assert.equal((await post(origin)).status,200);
    if (host===lan.address) {
      const channel=process.env.CLOSECHAT_TEST_BROWSER_CHANNEL;
      const browser=await chromium.launch(channel?{channel}:{});
      try {
        const page=await browser.newPage({colorScheme:'dark'});
        page.setDefaultTimeout(10000);
        await page.goto(url);
        assert.equal(await page.evaluate(()=>window.isSecureContext),false);
        await page.getByRole('note').waitFor();
        await page.getByLabel('配置密钥').fill(key);
        await page.getByRole('button',{name:'继续',exact:true}).click();
        const entry=page.getByLabel('管理主入口',{exact:true});
        assert.equal(await entry.inputValue(),'');
        assert.equal(await entry.getAttribute('placeholder'),loopback);
        assert.notEqual(await entry.getAttribute('aria-invalid'),'true');
        const search=page.getByRole('textbox',{name:'搜索配置'});
        for (const name of ['CLOSECHAT_S3_ACCESS_KEY','CLOSECHAT_S3_SECRET_KEY','CLOSECHAT_REDIS_URL','CLOSECHAT_DB_MYSQL_PASSWORD']) {
          await search.fill(name);
          await page.getByText(name,{exact:true}).waitFor();
          await page.getByRole('note').waitFor();
          assert.ok(await page.locator('input[type=password]').isEditable());
        }
        const replacement=randomBytes(18).toString('hex');
        await page.locator('input[type=password]').fill(replacement);
        await page.getByRole('button',{name:'预览配置'}).click();
        await page.getByRole('button',{name:'返回修改'}).waitFor();
        assert.ok(!(await page.locator('body').innerText()).includes(replacement));
        assert.equal(readFileSync(join(root,'.env'),'utf8'),renderEnvExample());
        // Exercise the next page on the same HTTP origin, without issuing a real root token.
        const errors:string[]=[];
        page.on('pageerror',error=>errors.push(error.name));
        await page.route(origin+ADMIN_EP.bootstrapState,route=>route.fulfill({json:{code:0,
          data:{initialized:false,bootstrapAvailable:true,rootPresent:false,time:Date.now()}}}));
        await page.reload();
        await page.getByRole('status').getByText('clct status',{exact:true}).waitFor();
        assert.equal(await page.locator('input[type=password]').count(),0);
        assert.deepEqual(errors,[]);
      } finally { await browser.close(); }
    }
    assert.ok(await stopSetup(root));
  }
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
