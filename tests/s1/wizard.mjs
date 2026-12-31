import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { showInstallation } from '../../packages/api-server/src/operations/installation.ts';
import { progress } from '../../packages/api-server/src/operations/native-services.ts';
import { ADMIN_EP, ADMIN_REQUEST_HEADER } from '../../packages/shared/src/admin.ts';
import { createInstallationApp } from '../../packages/api-server/src/admin/admin-app.ts';
import { installationDatabase } from '../../packages/api-server/src/admin/setup-database.ts';

const host='127.0.0.1';

async function freePorts() {
  const listeners=[createServer(),createServer()];
  try {
    for (const server of listeners) await once(server.listen(0,host),'listening');
    return listeners.map(server=>server.address().port);
  } finally {
    for (const server of listeners) server.close();
  }
}

export async function temporaryDatabases(controller) {
  const [mysql,redis]=await freePorts();
  const secret=()=>randomBytes(24).toString('hex');
  const password=secret();
  // Never derive a disposable instance from the shared integration fixtures.
  const urls={
    CLOSECHAT_TEST_DATABASE_URL:'mysql://fixture:'+password+'@'+host+':'+mysql+'/closechat_test',
    CLOSECHAT_TEST_REDIS_URL:'redis://'+host+':'+redis+'/15',
  };
  const distro=process.env.CLOSECHAT_TEST_WSL_DISTRO;
  const script=readFileSync(new URL('./temporary-databases.sh',import.meta.url),'utf8').replaceAll('\r\n','\n');
  const [program,...args]=process.platform==='win32'
    ? ['wsl.exe',...(distro?['-d',distro]:[]),'-u','mysql','-e','/bin/bash']
    : process.getuid()===0 ? ['runuser','-u','mysql','--','bash'] : ['bash'];
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(MYSQL|REDIS|CLOSECHAT_|CLCT_)/i.test(key)));
  // The terminal owns the Node launcher. Only EOF should stop its database
  // supervisor, including when Windows dispatches Ctrl+C to the whole console.
  const child=spawn(program,[...args,'-c',script],{env,stdio:['pipe','pipe','inherit'],windowsHide:true,detached:true});
  const messages=createInterface({input:child.stdout,crlfDelay:Infinity});
  const closed=new Promise(resolve=>child.once('close',resolve));
  let closing=false;
  let folder;
  let cleaned=false;
  const stop=async ()=>{
    closing=true;
    child.stdin.end();
    const code=await closed;
    if (folder && !cleaned) throw Error('临时数据库清理未确认，请核对 '+folder+'（退出码 '+code+'）');
  };
  try {
    const ready=new Promise((resolve,reject)=>{
      child.on('error',reject);
      child.stdin.on('error',reject);
      messages.on('line',line=>{
        if (line.startsWith('created ')) folder=line.slice(8);
        if (line==='ready' && folder) resolve();
        if (line==='cleaned') cleaned=true;
      });
      child.once('close',code=>{
        reject(Error('临时数据库未就绪，请检查 MySQL 8、Redis 和可用端口 ('+code+')'));
        if (!closing) controller.abort(Error('临时数据库进程意外退出'));
      });
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(90000)]);
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    child.stdin.write([mysql,redis,password,secret()].join(' ')+'\n');
    await ready;
    progress('临时 MySQL  '+host+':'+mysql+'    Redis  '+host+':'+redis+'/15','ok');
    return {urls,stop};
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function runWizard({root,program,node,initial,validate,adminPath,admin,chat,adminOrigin,signal,cancel,drive,verify}) {
  const port=admin.port;
  const origin=adminOrigin;
  const key=randomBytes(32).toString('base64url');
  const proposed={CLOSECHAT_HOST:chat.host,CLOSECHAT_ADMIN_HOST:admin.host,
    CLOSECHAT_HTTP_PORT:String(chat.port),CLOSECHAT_ADMIN_PORT:String(admin.port)};
  const db=installationDatabase(program,root,true,node);
  const {promise,resolve:saved}=Promise.withResolvers();
  const expires=Date.now()+86400000;
  const app=createInstallationApp({
    root,adminPath,key,proposed,saved,rehearsal:{initial,validate},expires,
    webRoot:join(program,'packages/frontend/dist-admin'),
    database:{
      async plan(config) {
        const result=await db.plan(config);
        verify(result);
        return result;
      },
      apply:db.apply,
    },
    active:()=>!signal.aborted,
  });
  const server=createServer(app.callback());
  await once(server.listen(port,admin.host),'listening');
  const interrupt=()=>{
    saved(false);
    server.closeAllConnections();
  };
  signal.addEventListener('abort',interrupt,{once:true});
  let prompt;
  try {
    signal.throwIfAborted();
    const url=origin+adminPath+'/';
    if (drive) await drive({origin,key,url});
    else {
      showInstallation(admin,chat,true,{url,key,expires,live:true});
      console.error('\n等待面板配置    Ctrl+C 或输入 exit 退出试装');
      prompt=createInterface({input:process.stdin,output:process.stderr});
      prompt.on('SIGINT',cancel);
      prompt.on('close',cancel);
      prompt.on('line',line=>{
        if (/^exit$/i.test(line.trim())) cancel();
      });
    }
    return await promise;
  } finally {
    signal.removeEventListener('abort',interrupt);
    if (prompt) {
      prompt.off('close',cancel);
      prompt.close();
      if (!signal.aborted) console.error();
    }
    await new Promise(done=>server.close(done));
  }
}

export async function checkWizard({origin,key},fresh=false) {
  async function post(request) {
    const response=await fetch(origin+ADMIN_EP.setup,{
      method:'POST',headers:{origin,'content-type':'application/json',[ADMIN_REQUEST_HEADER]:'1'},
      redirect:'error',body:JSON.stringify({key,...request}),signal:AbortSignal.timeout(150000),
    });
    const result=await response.json();
    if (!response.ok || result.code!==0) throw Error('部署向导 '+(request.action??'preview')+'  HTTP '+response.status+'  '+result.message);
    return result.data;
  }
  const fields=await post({});
  const draft={revision:fields.revision,changes:{...fields.proposed,
    CLOSECHAT_PUBLIC_URL:'https://chat.example.org',CLOSECHAT_ADMIN_URL:'https://admin.example.org',
    CLOSECHAT_MEDIA_MULTIPART:'0'},fill:false};
  const {target}=await post({draft});
  const {plans,digest,tables}=await post({draft,target,action:'plan'});
  if (new Set(plans.map(p=>p.name)).size!==(fresh?1:3) || plans.some(p=>!tables[p.role]?.length))
    throw Error('数据库布局或结构明细不完整');
  if (plans.length!==3 || plans.some(p=>p.blockers.length || (fresh && !p.actions.length))) throw Error('请核对业务、密钥和审计表的建表计划');
  const result=await post({draft,target,action:'sync',confirm:true,digest});
  if (!result.saved) throw Error('部署向导未保存');
}
