// Only entered after identity.mysql.integration.test.ts verifies all four fixture targets.
// Historical product code comes from an immutable tree. Only third-party modules
// are linked from this checkout, never a workspace package from a different era.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,existsSync,readdirSync,symlinkSync,rmSync,realpathSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {once,EventEmitter} from 'node:events';
import {generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {chromium} from 'playwright';

const ref='2f064342657a7374703a1104f83d83d8ed8ac028';
const root=fileURLToPath(new URL('../../../',import.meta.url));
function extract(dir){
  const tar=join(dir,'baseline.tar');
  execFileSync('git',['--no-replace-objects','archive','--format=tar','--output='+tar,ref,'packages','plugins','scripts','package.json','tsconfig.base.json'],{cwd:root});
  execFileSync('tar',['-xf',tar],{cwd:dir});
  for(const pkg of ['', 'packages/api-server','packages/shared','packages/frontend','packages/ws-server','plugins/sdk']){
    const from=join(root,pkg,'node_modules');
    if(!existsSync(from))continue;
    const dst=join(dir,pkg,'node_modules');
    mkdirSync(dst,{recursive:true});
    for(const name of readdirSync(from)){
      if(name.startsWith('.')||name==='@closechat')continue;
      symlinkSync(realpathSync(join(from,name)),join(dst,name),'junction');
    }
    mkdirSync(join(dst,'@closechat'));
    for(const name of ['shared','ws-server'])symlinkSync(join(dir,'packages',name),join(dst,'@closechat',name),'junction');
  }
  execFileSync(process.execPath,['scripts/build/plugins.mjs'],{cwd:dir,stdio:'inherit'});
  execFileSync(process.execPath,[join(root,'packages/frontend/node_modules/vite/bin/vite.js'),'build'],{cwd:join(dir,'packages/frontend'),stdio:'inherit'});
}
async function product(dir,client,fixture,browser){
  const {business:pool,keys,audit,winner,limiter,cwd}=fixture;
  const load=path=>import(pathToFileURL(join(dir,'packages',path)).href);
  const api=name=>load('api-server/src/'+name+'.ts');
  const [{createChatApi},{DeviceHandshake,loadServerKeys},{MySqlChatStore},{ChatSessions},{handleSocial,handleProfileRead},
    {PluginPackageStore},{ChatGateway},{createCredentialVerifier}]=await Promise.all([
    api('http'),api('handshake'),api('mysql-store'),api('session'),api('social'),api('plugins/store'),
    load('ws-server/src/gateway.ts'),api('registration')]);
  const {key,conversation,accepted}=fixture;
  const store=new MySqlChatStore(pool,keys,key,key,new PluginPackageStore(join(cwd,'matrix')));
  const sessions=new ChatSessions(key,randomBytes(32).toString('base64url'));
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  const handshake=new DeviceHandshake(loadServerKeys(privateKey),store);
  const verify=async token=>{
    const claims=sessions.verifyAccess(token);
    return claims&&await store.isSessionActive(claims.sessionId,claims.sub,claims.deviceId)?claims:null;
  };
  let connected=false;
  const gateway=new ChatGateway({store,keys:store,auth:{async resolve(token,device){
    const claims=await verify(token);
    if(claims?.deviceId!==device||!await store.hasActiveAuthKey(device))return null;
    connected=true;
    return {accountId:claims.sub};
  }}});
  const {projectAvatar,projectConversation}=await load('shared/src/projection.ts');
  const sealBytes=(device,bytes)=>store.sealForDevice(device,Buffer.from(bytes));
  const social={pool,store,presence:async()=>({}),events:{
    toAccount:(id,f)=>gateway.emit(id,f),toAccountDevices:(id,p)=>gateway.emitForDevices(id,p),
    publishMessage:m=>gateway.publishCommitted(m)},
    pluginOperationLimit:(...args)=>limiter.pluginOperation(...args),
    pluginTraffic:(...args)=>limiter.pluginTraffic(...args),pluginLimit:(...args)=>limiter.pluginCommand(...args),
    projectAvatar:(avatar,d)=>projectAvatar(sealBytes,avatar,d),
    projectConversation:(state,d)=>projectConversation(state,'unknown',d,sealBytes),
    sealForDevice:(id,data)=>store.sealForDevice(id,data),history:(items,d)=>store.sealHistoryForDevice(items,d)};
  const http=createServer(createChatApi({pool,sessions,sessionPorts:store,registrationLimiter:limiter,handshake,
    verifyCredentials:await createCredentialVerifier(pool),ensureDevice:(...args)=>store.ensureDevice(...args),
    authenticate:ctx=>verify(ctx.get('authorization').slice(7)),social:(ctx,claims)=>handleSocial(ctx,social,claims),
    profileRead:(ctx,viewer,name)=>handleProfileRead(ctx,social,viewer,name),
    webRoot:join(client,'packages/frontend/dist'),devPage:()=>undefined}).callback());
  http.on('upgrade',gateway.handleUpgrade);
  const label='client '+(client===root?'current':ref.slice(0,7))+' / server '+(dir===root?'current':ref.slice(0,7));
  const id='matrix.contract';
  const marker={id,name:'跨版本测试入口',version:'1.0.0',apiVersion:1,author:'Fixture',description:'matrix',readme:'# matrix',
    engines:{server:'^1.0.0'},platforms:[],requires:[],optional:[],permissions:['message.limit.v1'],server:{maxLength:128}};
  const change=async action=>store.plugins.change({id,revision:(await store.plugins.read()).revision,action,
    enabled:action==='install',policy:'optional',reason:'',...(action==='install'?{bundle:marker}:{})},winner.accountId,audit);
  let installed=false;
  const context=await browser.newContext({reducedMotion:'reduce'});
  try{
    console.log('[matrix] starting '+label);
    await change('install');installed=true;
    http.listen(0,'127.0.0.1');await once(http,'listening');
    const base='http://127.0.0.1:'+http.address().port;
    const page=await context.newPage();
    page.setDefaultTimeout(12000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.name+' '+error.message.slice(0,140)));
    await page.goto(base+'/login');
    const form=page.locator('form');
    await form.getByLabel(/^用户名/).fill(winner.username);
    await form.getByLabel(/^密码/).fill('correct horse battery staple');
    page.on('response',response=>{
      const path=new URL(response.url()).pathname;
      if(response.status()>=500)errors.push(response.status()+' '+path);
      if(response.status()>=400)console.log('[matrix] HTTP',response.status(),path);
    });
    const request=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/plugins'&&r.request().method()==='GET');
    void request.catch(()=>{});
    await form.getByRole('button',{name:'登录',exact:true}).click();
    await page.getByRole('button',{name:'稍后再说，先进入聊天'}).click();
    const response=await request;
    assert.equal(response.status(),200);
    const data=(await response.json()).data;
    assert.equal(!!data.profile,dir===root&&client===root);
    assert.ok(data.items.some(i=>i.bundle.id===id));
    assert.ok(data.items.every(i=>!i.bundle.server));
    await page.goto(base+'/plugins');
    await page.getByRole('button',{name:/进入插件管理/}).click();
    await page.getByText('跨版本测试入口',{exact:true}).first().waitFor().catch(async e=>{console.log((await page.locator('body').innerText()).slice(-500));throw e;});
    assert.ok(connected);
    // Keep one real conversation and body key through the entire upgrade/downgrade.
    // A successful catalogue GET does not prove either the write or the hook.
    await page.goto(base+'/messages/'+conversation);
    const editor=page.getByRole('textbox',{name:'输入消息'});
    await editor.waitFor();
    const row=text=>page.locator('[data-seq]').filter({has:page.getByText(text,{exact:true})});
    for(const text of accepted)await row(text).first().waitFor();
    const send=async text=>{
      await editor.fill(text);
      await page.getByRole('button',{name:'发送',exact:true}).click();
    };
    const history=()=>store.history(conversation,{limit:20,viewerId:winner.accountId});
    const before=(await history()).length;
    await send(label);
    await page.locator('[data-seq="'+(before+1)+'"]').filter({has:page.getByText(label,{exact:true})}).first().waitFor();
    assert.equal((await history()).length,before+1);
    accepted.push(label);
    const original=store.append;
    const blocked='x'.repeat(129);
    const observer=new EventEmitter();
    store.append=async function(input){
      try{return await original.call(this,input);}
      catch(error){if(input.body===blocked)observer.emit('deny',error.message);throw error;}
    };
    const result=once(observer,'deny',{signal:AbortSignal.timeout(15000)});
    void result.catch(()=>{});
    await send(blocked);
    const [denial]=await result;
    assert.equal(denial,'plugin_limit');
    assert.equal((await history()).length,before+1);
    assert.deepEqual(errors,[],label+' should not have browser or server errors');
    console.log('[matrix] PASS '+label+' items='+data.items.length+' writes='+accepted.length+' rejected='+denial);
  }finally{
    await context.close();await gateway.close();http.closeAllConnections();http.close();
    if(installed)await change('remove');
  }
}
export async function matrix(fixture){
  const peer=randomUUID(),owner=fixture.winner.accountId;
  const {openConversation}=await import('../src/social.ts');
  await fixture.business.execute('INSERT INTO users (account_id,username,nickname,joined_at) VALUES (UUID_TO_BIN(?),?,?,UTC_TIMESTAMP(3))',[peer,'matrix-peer','Matrix peer']);
  await fixture.business.execute("INSERT INTO friends (account_id,friend_id,status,requested_by) VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),'accepted',UUID_TO_BIN(?)),(UUID_TO_BIN(?),UUID_TO_BIN(?),'accepted',UUID_TO_BIN(?))",[owner,peer,owner,peer,owner,owner]);
  const shared={...fixture,key:randomBytes(32).toString('base64url'),accepted:[],conversation:await openConversation(fixture.business,owner,peer)};
  const base=resolve(root,'.local');
  mkdirSync(base,{recursive:true});
  const dir=mkdtempSync(join(base,'matrix-'));
  try{
    extract(dir);
    const browser=await chromium.launch({channel:process.env.CLOSECHAT_TEST_BROWSER_CHANNEL});
    try{
      for(const server of [dir,root])for(const client of [dir,root])await product(server,client,shared,browser);
    }finally{await browser.close();}
  }finally{
    if(dirname(realpathSync(dir))!==realpathSync(base))throw Error('unsafe fixture directory');
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
