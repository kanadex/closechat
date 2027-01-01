/*
 * Interactive installation collects public listener choices only. Credentials are
 * entered on the temporary administration page. A version becomes active only after
 * its own dependency gate, native imports and instance checks have succeeded.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID, createHash, createPublicKey, verify } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createServer, isIP } from 'node:net';
import { createInterface } from 'node:readline/promises';
import { compareReleases, isReleaseVersion, releaseArchive, type BuildInfo } from '../../../../scripts/build/revision.ts';
import { installerCommand } from '../../../../scripts/build/installer-command.ts';
import { resolveEnvironment } from '../config.ts';
import { renderEnvExample } from '../config-schema.ts';
import { debuglog, parseEnv, stripVTControlCharacters, styleText } from 'node:util';
import { heading } from '../log.ts';
import { listenerOrigin, hostForUrl, describeAddresses, localAdapters, readListenerConfig, readOriginList } from '../listener.ts';
import { registerServices, runningServices, serviceInstructions, prerequisites, localListeners, progress, setupResult, installationPage,
  prepareSystemd, serviceManager, setupScope } from './native-services.ts';
import { maintenanceAction, preparationError, switchProgram, type ManagedService, type ServiceRole } from './maintenance.ts';
import { recoverArchive } from './repair.ts';
import { aliases, commandPaths, executable, installHome, launcher, writeCommandPath } from './native-commands.ts';

export { commandPaths, profilePath } from './native-commands.ts';
export { serviceInstructions };
const windows = process.platform === 'win32';
const platform = windows ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
const cli = 'packages/api-server/dist/cli.js';
const log = (message:string) => console.error(message);

function stop(message:string, exit=1):never {
  throw Object.assign(Error(message),{exit});
}

export function guide(env:NodeJS.ProcessEnv=defaults,table=localListeners()) {
  const services=prerequisites(env,table);
  const provider=windows?'Windows 已有服务可直接使用。以下安装命令适用于已配置 Ubuntu 的 WSL。':
    platform==='macos'?'以下安装命令使用 Homebrew。':'以下安装命令适用于 Ubuntu，其他发行版请使用对应的软件源。';
  const lines=['',heading('数据库与缓存',process.stderr)];
  if (services.some(service=>service.commands.some(line=>line.includes('install ')))) lines.push(provider);
  for (const {name,address,status,commands} of services) {
    lines.push('',heading(name,process.stderr),'  '+address+'    '+status);
    for (const command of commands) lines.push('  '+command);
  }
  lines.push('','在管理面板填写 MySQL 和 Redis 的连接信息。');
  if (!services[0]!.detected) lines.push('建库与授权示例见 scripts/provision-databases.sql。');
  if (!services[1]!.detected) lines.push('Redis 离线期间无法注册新账号。');
  return lines;
}

const debugInstall = debuglog('closechat-install');
const format = (listener:{port:number;host:string})=>hostForUrl(listener.host)+':'+listener.port;

function probePort(port:number,host:string) {
  return new Promise<NodeJS.ErrnoException | null>(done=>{
    const socket = createServer();
    socket.once('error',done);
    socket.listen({port,host,exclusive:true},()=>socket.close(()=>done(null)));
  });
}

async function available(port:number,host:string) {
  return !await probePort(port,host);
}

type ListenerConfig = {host:string;port:number};

type PortConflict = ListenerConfig & {
  service:'admin'|'chat';
  reason:'occupied'|'duplicate'|'unavailable';
  error?:NodeJS.ErrnoException;
  pid?:number;
  suggested?:number;
};

function coversAddress(bind:string,address:string) {
  return bind===address || bind==='::' || (bind==='0.0.0.0' && isIP(address)===4);
}

export async function suggestPorts(admin:ListenerConfig,chat:ListenerConfig,activePort?:number,
    table?:ReturnType<typeof localListeners>,reserveListeners=false) {
  const conflicts:PortConflict[]=[];
  const ports={admin:admin.port,chat:chat.port};
  for (const service of ['admin','chat'] as const) {
    const listener=service==='admin'?admin:chat;
    const other=service==='admin'?ports.chat:ports.admin;
    async function check(port:number):Promise<PortConflict | undefined> {
      if (service==='admin' && port===activePort) return;
      const owners=table?.filter(row=>row.port===port) ?? [];
      const hosts=new Set([listener.host]);
      // On Windows a wildcard bind can succeed while a specific address is already taken.
      for (const {host} of owners) {
        if (host && isIP(host) && (coversAddress(listener.host,host) ||
            reserveListeners && coversAddress(host,listener.host))) hosts.add(host);
      }
      for (const host of hosts) {
        const error=await probePort(port,host);
        if (!error) continue;
        if (error.code!=='EADDRINUSE') return {service,host,port,reason:'unavailable',error};
        const owner=owners.find(row=>row.host===host) ?? owners.find(row=>
          !row.host || row.host==='*' || coversAddress(row.host,host) || coversAddress(host,row.host));
        return {service,host,port,reason:'occupied',error,...(owner?.pid?{pid:owner.pid}:{})};
      }
      // A trial reserves ports on other interfaces too, even when this bind succeeds.
      if (reserveListeners && owners.length) {
        const owner=owners[0]!;
        return {service,host:owner.host??listener.host,port,reason:'occupied',...(owner.pid?{pid:owner.pid}:{})};
      }
      if (port===other) return {service,host:listener.host,port,reason:'duplicate'};
    }

    const issue=await check(listener.port);
    if (!issue) continue;
    if (issue.error) debugInstall('%s',issue.error.stack);
    conflicts.push(issue);
    if (issue.error && !['EADDRINUSE','EACCES'].includes(issue.error.code??'')) continue;
    for (let offset=1;offset<=32;offset++) {
      const port=listener.port+offset<=65535?listener.port+offset:listener.port-offset;
      if (port===other || await check(port)) continue;
      issue.suggested=port;
      ports[service]=port;
      break;
    }
  }
  return {ports,conflicts};
}

export function conflictLines(conflicts:PortConflict[],columns=process.stderr.columns || 80) {
  const red=(text:string)=>styleText('red',text,{stream:process.stderr});
  const reasons={occupied:'占用',duplicate:'端口重复',unavailable:'无法监听'};
  const lines=conflicts.flatMap(issue=>issue.error?[red(issue.error.message)]:[]);
  if (lines.length) lines.push('');
  const rows=conflicts.map(issue=>({
    name:issue.service==='admin'?'管理面板':'聊天服务',
    address:format(issue),
    reason:reasons[issue.reason],
    pid:issue.pid?'PID '+issue.pid:'',
    suggestion:issue.suggested?'建议 '+issue.suggested:'请另选端口',
  }));
  const width=(key:'address'|'reason'|'pid')=>Math.max(0,...rows.map(row=>row[key].length));
  const addressWidth=width('address');
  const pidWidth=width('pid');
  const reasonWidth=width('reason')*2;
  const table=rows.map(row=>{
    const status=red(row.reason)+' '.repeat(reasonWidth-row.reason.length*2);
    const owner=pidWidth?'    '+row.pid.padEnd(pidWidth):'';
    const detail=status+owner+'    '+row.suggestion;
    const address=row.name+'    '+row.address.padEnd(addressWidth);
    return {address,detail,full:address+'    '+detail};
  });
  // Measure both rows including the panel indent before choosing a layout.
  const compact=table.some(row=>stripVTControlCharacters('  '+row.full).replace(/[^\x00-\x7f]/g,'  ').length>=columns);
  for (const row of table) {
    if (compact) lines.push(row.address.trimEnd(),'    '+row.detail);
    else lines.push(row.full);
  }
  return lines;
}

interface SetupAddress {url:string;key:string;expires:number;pid:number;managed:boolean}

export async function stopSetup(root:string) {
  const lease=join(root,'.local/setup.json');
  if (!existsSync(lease)) return false;
  if (!lstatSync(lease).isFile()) stop('请核对首次配置状态文件。');
  const {port,pid,host='127.0.0.1'}=JSON.parse(readFileSync(lease,'utf8'));
  if (!Number.isSafeInteger(port) || port<1 || port>65535) stop('首次配置端口记录无效。');
  unlinkSync(lease);
  for (let i=0;i<30;i++) {
    if (await available(port,host)) return true;
    await delay(100);
  }
  stop('首次配置已撤销，端口仍被占用。请核对进程 '+pid+'。');
}

export async function startSetup(program:string,root:string,packaged:boolean,host:string,port:number,chat:number,chatHost=defaults.CLOSECHAT_HOST!) {
  const entry=packaged?'packages/api-server/dist/admin-server.js':'packages/api-server/src/admin/admin-server.ts';
  const startup=packaged?installationStartup(program,root):'manual';
  const child=fork(join(program,entry),['--setup',host,String(port),String(chat),chatHost,startup],{
    cwd:program,env:{...process.env,CLOSECHAT_ROOT:root},execArgv:[],detached:true,
    stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,
  });
  try {
    const ready=await new Promise<SetupAddress>((done,reject)=>{
      const timeout=setTimeout(()=>reject(Error('timeout')),30000);
      const failed=()=>{ clearTimeout(timeout); reject(Error('setup')); };
      child.once('error',failed);
      child.once('exit',failed);
      child.once('message',(message:SetupAddress)=>{
        clearTimeout(timeout);
        done(message);
      });
    });
    if (ready.pid!==child.pid || new URL(ready.url).origin!==listenerOrigin(host,port) ||
        !/^[\w-]{43}$/.test(ready.key) || ready.expires<=Date.now()) throw Error();
    const live=await fetch(new URL('/health/live',ready.url),{redirect:'error',signal:AbortSignal.timeout(3000)});
    const health=await live.json() as {data?:{service:string;pid:number}};
    if (!live.ok || health.data?.service!=='setup' || health.data.pid!==child.pid) throw Error();
    const page=await fetch(ready.url,{redirect:'error',signal:AbortSignal.timeout(3000)});
    if (!page.ok || !(await page.text()).includes('<script')) throw Error();
    child.disconnect();
    child.unref();
    return ready;
  } catch {
    if (child.connected) child.disconnect();
    child.kill();
    stop('管理面板未就绪。请检查管理页面构建、实例权限及端口 '+port+'，再运行 clct setup。');
  }
}

type Setup = {root:string;program:string;dry:boolean;json:boolean;packaged:boolean;sandbox?:boolean;listen?:boolean};

function panel(title:string, lines:string[]) {
  log('\n'+heading(title,process.stderr));
  for (const line of lines) log('  '+line);
}

function question(input:NodeJS.ReadableStream=process.stdin,output:NodeJS.WritableStream=process.stderr) {
  let prompt:ReturnType<typeof createInterface> | undefined;
  const cancel = new AbortController();
  const interrupt = ()=>cancel.abort();
  async function ask(title:string, fallback:string, valid:(answer:string)=>boolean, hint='请重新输入。') {
    if (!prompt) {
      prompt = createInterface({input,output});
      prompt.once('SIGINT',interrupt);
      process.once('SIGINT',interrupt);
      prompt.once('close',interrupt);
    }
    for (;;) {
      const answer = (await prompt.question(title+(fallback?' ['+fallback+']':'')+'  ',{signal:cancel.signal})
        .catch(error=>{ if (cancel.signal.aborted) stop('已取消。',130); throw error; })).trim() || fallback;
      if (valid(answer)) return answer;
      log(hint);
    }
  }
  function close() {
    process.off('SIGINT',interrupt);
    prompt?.close();
  }
  return {ask,close};
}

const defaults = parseEnv(renderEnvExample());
const manager = serviceManager.name;
const settingsSteps = ['选择管理面板监听范围','确认管理和聊天端口','打开管理面板','填写入口、MySQL 和 Redis','审阅数据库计划','启动并检查两项服务'];

function listenerDefaults() {
  const config = {...defaults};
  for (const key of ['CLOSECHAT_HOST','CLOSECHAT_ADMIN_HOST','CLOSECHAT_DEV_ADMIN_PORT','CLOSECHAT_DEV_HTTP_PORT',
      'CLOSECHAT_ADMIN_PORT','CLOSECHAT_HTTP_PORT']) {
    if (process.env[key]) config[key]=process.env[key]!;
  }
  return config;
}

type ListenerSelection = {
  admin:ListenerConfig;
  chat:ListenerConfig;
  readPorts?:()=>ReturnType<typeof localListeners>;
  sandbox:boolean;
  activePort?:number | undefined;
  chooseScope:boolean;
};

export async function selectListeners(
    {admin,chat,sandbox,activePort,chooseScope,readPorts=()=>localListeners(false)}:ListenerSelection,
    {ask}:Pick<ReturnType<typeof question>,'ask'>, display=panel) {
  if (chooseScope) {
    const {external}=describeAddresses('::',admin.port,'',localAdapters());
    const choices=[
      {ip:'127.0.0.1',label:'仅本机'},
      {ip:'0.0.0.0',label:'全部 IPv4 网卡'},
      {ip:'::',label:'IPv6 与双栈'},
      ...external.map(item=>({ip:item.address,label:item.adapter})),
    ];
    const numberWidth=String(choices.length).length;
    const rows=choices.map(({ip,label},i)=>
      String(i+1).padStart(numberWidth)+'    '+ip.padEnd(15)+'    '+label+(ip===admin.host?'（当前设置）':''));
    display('管理面板监听范围',[...rows,'Q'.padStart(numberWidth)+'    稍后配置']);
    for (;;) {
      const selected=await ask('  序号或 IP 地址','',value=>
        /^q$/i.test(value) || !!isIP(value) || (/^[1-9]\d*$/.test(value) && Number(value)<=choices.length),
        '  请输入列表中的序号或本机 IP，输入 Q 稍后配置。');
      if (/^q$/i.test(selected)) return false;
      const host=choices[Number(selected)-1]?.ip ?? selected;
      const error=await probePort(0,host);
      if (!error) {
        admin.host=host;
        break;
      }
      debugInstall('%s',error.stack);
      display('无法监听',[error.message,host==='::'?'输入 2 改用全部 IPv4 网卡，或选择其他地址。':'请重新选择本机地址。']);
    }
  }

  // Keep the requested pair intact until both prompts and the final bind check succeed.
  const requested={admin:{...admin},chat:{...chat}};
  let step:'confirm'|'retry'|'check'=chooseScope?'confirm':'check';
  for (;;) {
    const {ports,conflicts}=await suggestPorts(requested.admin,requested.chat,activePort,readPorts(),sandbox);
    if (step==='check' && !conflicts.length) {
      admin.port=ports.admin;
      chat.port=ports.chat;
      return true;
    }
    if (conflicts.length) {
      const title=conflicts.some(issue=>issue.reason==='unavailable')?'监听失败':'端口冲突';
      display(title,[...conflictLines(conflicts),'']);
      const key=(letter:string)=>styleText('cyan','['+letter+']',{stream:process.stderr});
      const action=await ask('  '+key('R')+' 重试原端口    '+key('C')+' 继续选择端口','',
        answer=>/^[rc]?$/i.test(answer),'  输入 R 重试，或输入 C 继续。');
      if (!/^c$/i.test(action)) {
        step='retry';
        continue;
      }
    }
    const instructions=['回车采用括号内的端口，也可直接输入端口号。'];
    if (step==='retry' && !conflicts.length)
      instructions.unshift(styleText('green','原端口已可用。',{stream:process.stderr}));
    display('服务端口',instructions);
    for (const service of ['admin','chat'] as const) {
      const isAdmin=service==='admin';
      const missing=conflicts.some(issue=>issue.service===service && !issue.suggested);
      const fallback=missing || (!isAdmin && ports.chat===ports.admin)?'':String(ports[service]);
      const value=await ask(isAdmin?'  管理面板':'  聊天服务',fallback,answer=>
        /^q$/i.test(answer) ||
          (/^[1-9]\d{0,4}$/.test(answer) && Number(answer)<=65535 && (isAdmin || Number(answer)!==ports.admin)),
        isAdmin?'  请输入 1 至 65535 之间的端口号。':'  请输入 1 至 65535 之间的端口号，避开管理端口。');
      if (/^q$/i.test(value)) return false;
      ports[service]=Number(value);
    }
    requested.admin.port=ports.admin;
    requested.chat.port=ports.chat;
    step='check';
  }
}

export async function promptListeners(options:ListenerSelection,terminal?:{input:NodeJS.ReadableStream;output:NodeJS.WritableStream}) {
  const prompt=question(terminal?.input,terminal?.output);
  try { return await selectListeners(options,prompt); }
  finally { prompt.close(); }
}

export function showInstallation(admin:ListenerConfig,chat:ListenerConfig,sandbox:boolean,
    session:NonNullable<Parameters<typeof setupResult>[4]> & {url:string}) {
  const {columns,rows,isTTY}=process.stderr;
  const page=installationPage(columns,process.env.TERM==='dumb'?0:rows,!session.renewed && !!isTTY);
  log(page+setupResult(session.url,admin,chat,sandbox,session));
}

function pristine(root:string) {
  const file=join(root,'.env');
  return existsSync(file) && readFileSync(file,'utf8')===renderEnvExample();
}

// Only the untouched configuration accepted by the wizard can precede a database.
// A missing name in an existing deployment must still fail the candidate check.
export function awaitingSetup(root:string,inherited=process.env) {
  if (!pristine(root)) return false;
  const env=resolveEnvironment(root,inherited);
  return env.NODE_ENV==='development' && (!env.CLOSECHAT_DB_CLIENT || env.CLOSECHAT_DB_CLIENT==='mysql')
    && !env.CLOSECHAT_DB_MYSQL_DATABASE && !env.CLOSECHAT_DB_MYSQL_PASSWORD;
}

export async function configure({root,program,dry,json,packaged,sandbox,listen}:Setup) {
  const config=listenerDefaults();
  const file=join(root,'.env');
  const lease=join(root,'.local/setup.json');
  const prior=existsSync(lease) ? readFileSync(lease,'utf8') : undefined;
  const active=prior ? JSON.parse(prior) : undefined;
  // setup-ports.json also identifies a sandbox. Never create it in a real installation.
  const saved=join(root,'.local',sandbox?'setup-ports.json':'setup-listeners.json');
  const choices=active ?? (existsSync(saved) ? JSON.parse(readFileSync(saved,'utf8')) : undefined);
  if (choices) {
    const prefix=sandbox?'CLOSECHAT_DEV_':'CLOSECHAT_';
    config[prefix+'ADMIN_PORT']=String(choices.port ?? choices.admin);
    config[prefix+'HTTP_PORT']=String(choices.chat ?? config[prefix+'HTTP_PORT']);
    config.CLOSECHAT_ADMIN_HOST=choices.host ?? config.CLOSECHAT_ADMIN_HOST;
    config.CLOSECHAT_HOST=choices.chatHost ?? config.CLOSECHAT_HOST;
  }
  if (dry && !active && !sandbox && existsSync(file)) {
    const env=parseEnv(readFileSync(file,'utf8'));
    if (env.NODE_ENV==='production') {
      for (const key of ['CLOSECHAT_ADMIN_PORT','CLOSECHAT_HTTP_PORT','CLOSECHAT_ADMIN_HOST','CLOSECHAT_HOST']) {
        config[key]=process.env[key] || env[key] || config[key]!;
      }
    }
  }
  const admin = readListenerConfig('admin',!!sandbox,config);
  const chat = readListenerConfig('chat',!!sandbox,config);
  const summary = ()=>['管理服务    '+format(admin),'聊天服务    '+format(chat)];
  if (dry) {
    const plan = {root,admin,chat,steps:settingsSteps};
    console.log(json ? JSON.stringify(plan) : ['CloseChat  安装后配置预览','实例目录    '+root,...summary(),'',
      ...settingsSteps.map((step,i)=>(i+1)+'  '+step),'','仅预览。未写入文件、监听端口或连接数据库。'].join('\n'));
    return;
  }
  if (!pristine(root))
    stop('首次配置仅用于 clct init 生成的原始配置。已有实例请在管理端编辑，缺少文件请先运行 clct init。');
  if (!existsSync(join(program,'packages/frontend/dist-admin/admin.html')))
    stop('缺少管理页面。源码调试请先运行 pnpm --filter @closechat/frontend run build:admin。');
  if (packaged && !sandbox && process.platform==='linux' && installationStartup(program,root)==='managed' &&
      process.env.CLCT_SETUP_SCOPE!=='1') {
    const result=spawnSync('systemd-run',setupScope(process.execPath,join(program,cli),!!listen),{
      cwd:program,stdio:'inherit',env:{...process.env,CLOSECHAT_ROOT:root,CLCT_SETUP_SCOPE:'1'},
    });
    if (result.status!==0) stop('请核对 '+manager+'与管理面板状态。',result.status??1);
    return;
  }
  progress('正在检查本机的 MySQL 和 Redis 端口');
  log(guide(defaults).join('\n'));
  const confirmed=await promptListeners({
    admin,chat,sandbox:!!sandbox,activePort:active?.port,chooseScope:!active || !!listen,
  });
  if (!confirmed) {
    log('稍后运行 '+(sandbox?'pnpm cli':'clct')+' setup 继续配置。');
    return;
  }
  if ((existsSync(lease) ? readFileSync(lease,'utf8') : undefined)!==prior)
    stop('管理面板状态已变化，请运行 clct status 核对。');
  if (prior) await stopSetup(root);

  const listeners=JSON.stringify({admin:admin.port,chat:chat.port,host:admin.host,chatHost:chat.host});
  if (sandbox) writeFileSync(saved,listeners,{mode:0o600});
  progress('正在启动管理面板    '+format(admin));
  const ready=await startSetup(program,root,packaged,admin.host,admin.port,chat.port,chat.host);
  if (!sandbox) {
    const temp=saved+'.'+randomUUID();
    try {
      writeFileSync(temp,listeners,{mode:0o600,flag:'wx'});
      renameSync(temp,saved);
    } catch {
      rmSync(temp,{force:true});
      log('未能记住监听设置。关闭向导后重新配置时，请再次核对地址和端口。');
    }
  }
  const renewed = !!prior;
  const launcherPath = join(dirname(root),'bin',windows?'clct.cmd':'clct');
  const bin = !sandbox && existsSync(launcherPath) ? launcherPath : undefined;
  showInstallation(admin,chat,!!sandbox,{...ready,renewed,bin,managed:ready.managed===true});
}

export async function finishSetup(program:string,root:string,packaged:boolean) {
  const file=join(root,'.env');
  if (!existsSync(file) || parseEnv(readFileSync(file,'utf8')).NODE_ENV!=='production')
    stop('请在管理面板保存生产入口后再运行 clct setup --finish。');
  const env = parseEnv(readFileSync(file,'utf8'));
  const adminOrigin=readOriginList(env,'CLOSECHAT_ADMIN_URL','CLOSECHAT_ADMIN_ORIGINS')[0]!;
  const chatOrigin=readOriginList(env,'CLOSECHAT_PUBLIC_URL','CLOSECHAT_PUBLIC_ORIGINS')[0]!;
  panel('配置已保存',['管理入口    '+adminOrigin+env.CLOSECHAT_ADMIN_PATH+'/',
    '聊天入口    '+chatOrigin+'/', '服务尚未启动。首次建表须审阅计划。']);
  if (!env.CLOSECHAT_DB_MYSQL_DATABASE || !env.CLOSECHAT_DB_MYSQL_PASSWORD) {
    log('请先在 '+file+' 补齐数据库连接。使用 clct guide 查看安装命令，然后运行 clct db plan。');
    return;
  }
  const child = (args:string[])=>spawnSync(process.execPath,[join(program,packaged?cli:'packages/api-server/src/operations/cli.ts'),...args],
    {cwd:program,env:{...process.env,CLOSECHAT_ROOT:root},stdio:'inherit',windowsHide:true}).status===0;
  const confirm = async (label:string)=>{
    const input = question();
    try { return /^y$/i.test(await input.ask(label,'n',value=>/^[yn]$/i.test(value))); }
    finally { input.close(); }
  };
  if (!await confirm('连接数据库并查看结构计划？y/n') || !child(['db','plan'])) {
    log('数据库就绪后运行 clct db plan 继续。');
    return;
  }
  const {digest,plans} = JSON.parse(readFileSync(join(root,'.local/db-plan.json'),'utf8'));
  if (plans.some((plan:{blockers:string[]})=>plan.blockers.length)) stop('请核对 .local/db-plan.json 中的结构冲突。');
  if (plans.some((plan:{actions:unknown[]})=>plan.actions.length)) {
    if (!await confirm('已备份并审阅以上 SQL，执行这些新增操作？MySQL DDL 可能部分生效。y/n')) {
      log('保留计划。确认后运行 clct db sync --digest='+digest+' --confirm');
      return;
    }
    if (!child(['db','sync','--digest='+digest,'--confirm'])) stop('请复查数据库现状，重新生成并审阅计划。');
  }
  if (!child(['db','check'])) stop('数据库复查未通过，请核对结构和连接。');
  if (!packaged || !existsSync(join(program,'.clct-native'))) {
    log('请在两个终端分别运行 clct run serve 和 clct run admin。');
    return;
  }
  if (await confirm('通过'+manager+'注册并启动聊天和管理服务？y/n')) {
    if (!child(['service','install','--confirm'])) stop('请运行 clct service status 核对两项服务。');
  } else log('稍后运行 clct service install --confirm 注册并启动。');
}

const sandboxParent = (program:string)=>join(program,'.local','install-tests');

export function debugRoot(program:string,selected?:string) {
  const parent = sandboxParent(program);
  const path = join(parent,'current');
  if (!selected && !existsSync(path)) stop('请先运行 pnpm install:dev 创建调试实例。');
  const name = selected ?? readFileSync(path,'utf8').trim();
  if (!/^instance-[a-zA-Z0-9]{6}$/.test(name)) stop('调试实例登记无效。');
  const root = join(parent,name);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) stop('请核对调试实例目录。');
  return existsSync(join(root,'active')) ? join(root,'instance') : root;
}

export async function selectDebugInstance(program:string,root:string) {
  const parent = sandboxParent(program);
  if (dirname(root)!==parent || !/^instance-[a-zA-Z0-9]{6}$/.test(basename(root)) || !lstatSync(root).isDirectory())
    stop('调试实例必须位于当前工作区内。');
  if (existsSync(join(parent,'current'))) await stopSetup(debugRoot(program));
  const stage = join(parent,randomUUID());
  writeFileSync(stage,basename(root)+'\n',{flag:'wx',mode:0o600});
  renameSync(stage,join(parent,'current'));
}

function systemInfo(program:string) {
  const manifest = JSON.parse(readFileSync(join(program,'package.json'),'utf8'));
  const runtime = 'Node.js '+process.versions.node+'    '+manifest.packageManager;
  return {platform,arch:process.arch,runtime,manager};
}

export async function rehearse(program:string,build:BuildInfo,dry:boolean,json:boolean,init:(root:string)=>Promise<void>,listen=false) {
  const parent = sandboxParent(program);
  const system = systemInfo(program);
  const proposed=listenerDefaults();
  const admin=readListenerConfig('admin',true,proposed);
  const chat=readListenerConfig('chat',true,proposed);
  const portHint='端口占用时输入 R 重试，或输入 C 继续选择端口。';
  const steps = ['管理页面    '+(existsSync(join(program,'packages/frontend/dist-admin/admin.html'))?'可用':'首次运行时构建'),
    '配置文件    <实例>/.env','密钥目录    <实例>/.local/keys','管理监听    '+format(admin),'聊天监听    '+format(chat),
    '首次入口    '+listenerOrigin(admin.host,admin.port)+defaults.CLOSECHAT_ADMIN_PATH+'/',
    portHint,
    '本机服务    不启动聊天和正式管理服务','归档安装    pnpm run install:package'];
  const summary = [
    '版本        '+build.version+'  '+build.codename,
    '系统        '+system.platform+'  '+system.arch,'运行环境    '+system.runtime,
    '试装目录    '+parent,'本次试装使用独立配置，保留现有服务和数据库。',
  ];
  if (dry) {
    console.log(json?JSON.stringify({system,parent,steps,admin,chat,version:build.version}):
      [heading('CloseChat 安装预览'),...summary.map(line=>'  '+line),'',heading('安装前检查'),
        ...steps.slice(0,3).map(line=>'  '+line),'  '+portHint,
        setupResult(listenerOrigin(admin.host,admin.port)+defaults.CLOSECHAT_ADMIN_PATH+'/',admin,chat,true),
        '','运行 pnpm -s run install:dev 开始试装。测试归档请运行 pnpm -s run install:package。'].join('\n'));
    return;
  }
  panel('CloseChat 试装环境',summary);
  progress('检查管理页面和原生模块');
  const page = join(program,'packages/frontend/dist-admin/admin.html');
  if (!existsSync(page)) {
    const command = process.platform==='win32'?'cmd.exe':'pnpm';
    const args = process.platform==='win32'?['/d','/c','pnpm --filter @closechat/frontend run build:admin']:
      ['--filter','@closechat/frontend','run','build:admin'];
    if (spawnSync(command,args,{cwd:program,stdio:'inherit',windowsHide:true}).status!==0 || !existsSync(page))
      stop('构建管理页面失败。请先安装工作区依赖。');
  }
  checkNativeModules(process.execPath,program);
  progress('管理页面与运行模块检查通过  '+runtimeModules.join('  '),'ok');
  progress('创建独立实例并生成配置与密钥');
  mkdirSync(parent,{recursive:true,mode:0o700});
  const root = mkdtempSync(join(parent,'instance-'));
  await init(root);
  progress('核验配置文件和密钥权限');
  verifyFiles(root);
  await selectDebugInstance(program,root);
  progress('调试实例已创建  '+root,'ok');
  await configure({root,program,dry,json,packaged:false,sandbox:true,listen});
}

function verifyFiles(root:string) {
  for (const file of ['.env','.local/secrets.env','.local/keys/server-rsa.pem']) {
    const stat = lstatSync(join(root,file));
    if (!stat.isFile() || !stat.size || stat.nlink!==1) stop('实例文件异常，请核对 '+join(root,file));
  }
}

const runtimeModules = ['argon2','sharp','mysql2','ioredis'];
function checkNativeModules(node:string,target:string) {
  const result=spawnSync(node,['--input-type=module','-e',
    'for (const name of process.argv.slice(1)) { try { await import(name); } catch { console.error(name); process.exit(1); } }',
    ...runtimeModules],
    {cwd:join(target,'packages/api-server'),windowsHide:true,timeout:30000});
  if (result.status!==0) {
    const module=result.stderr?.toString().trim() ?? '';
    stop('无法载入 '+(runtimeModules.includes(module)?module:'运行模块')+'。请在目标平台按锁文件安装依赖。');
  }
}

function setSlot(base:string,entry:'active'|'previous',slot:string) {
  const path=join(base,entry);
  const stage=path+'.'+randomUUID();
  writeFileSync(stage,slot+'\n',{mode:0o600,flag:'wx'});
  renameSync(stage,path);
}

function activeSlot(base:string) {
  const slot = readFileSync(join(base,'active'),'utf8').trim();
  if (!/^[a-zA-Z0-9-]+$/.test(slot)) stop('安装登记无效，请核对 active 文件。');
  return slot;
}

// Native jobs and command names belong to the account. A custom prefix must
// also be discoverable before the next login has picked up its PATH.
export function reserveInstallation(base:string,home:string,registered:string[]) {
  const directory=join(home,'.closechat');
  const record=join(directory,'managed-prefix');
  const same=(a:string,b:string)=>windows?a.toLowerCase()===b.toLowerCase():a===b;
  const check=(other:string)=>{
    if (same(resolve(other),base)) return;
    if (existsSync(other) && existsSync(base) && same(realpathSync(other),realpathSync(base))) return;
    stop('当前用户已登记 CloseChat  '+other+'。请对原目录执行修复或升级。');
  };
  for (const other of [directory,...registered]) {
    if (existsSync(join(other,'active')) || existsSync(join(other,'instance','.env'))) check(other);
  }
  mkdirSync(directory,{mode:0o700,recursive:true});
  if (existsSync(record)) {
    const other=readFileSync(record,'utf8').replace(/\r?\n$/,'');
    if (!isAbsolute(other)) stop('请核对安装目录记录  '+record);
    check(other);
    return;
  }
  writeFileSync(record,base+'\n',{flag:'wx',mode:0o600});
  return ()=>{
    if (!existsSync(join(base,'active')) && readFileSync(record,'utf8')===base+'\n') unlinkSync(record);
  };
}

export function registerPath(base:string,remove=false) {
  return writeCommandPath(base,remove,async()=>{
    const input=question();
    try {
      panel('当前终端的命令路径',[
        '当前 PATH 中没有可写的用户命令目录。',
        '可用 sudo 将命令登记到 /usr/local/bin，各账号仍使用自己的实例。',
        '跳过后可使用完整路径，或在当前终端载入 PATH。','',
      ]);
      const answer=await input.ask('  [Y] 登记命令    [N] 跳过（默认）','',value=>/^[yn]?$/i.test(value));
      return /^y$/i.test(answer);
    } finally { input.close(); }
  });
}

function verifyCommands(base:string,build:BuildInfo) {
  for (const entry of commandPaths(base)) {
    if (!entry.intact) stop('请核对安装命令  '+entry.file);
    const result=spawnSync(windows?'cmd.exe':entry.file,
      windows?['/d','/c',executable(entry.name)+' --version --json']:['--version','--json'],
      {cwd:join(base,'bin'),windowsHide:true,encoding:'utf8',timeout:30000});
    if (result.status!==0 || JSON.parse(result.stdout).display!==build.display)
      stop('命令验证失败，请检查安装目录和运行环境  '+entry.file);
  }
}

// The channel supplies hashes, never executable URLs or command arguments.
export function releaseNotice(data:string,current:string,publicKey?:string) {
  const {manifest,signature}=JSON.parse(data);
  if (publicKey!==undefined) {
    const key=createPublicKey(publicKey);
    if (key.asymmetricKeyType!=='ed25519' || typeof signature!=='string' ||
        !verify(null,Buffer.from(JSON.stringify(manifest)),key,Buffer.from(signature,'base64')))
      stop('版本清单验签失败，请核对发布公钥和镜像。');
  }
  if (manifest?.channel!=='stable' || typeof manifest.version!=='string' || !isReleaseVersion(manifest.version) ||
      manifest.version.includes('-')) stop('更新源没有提供有效的稳定版清单。');
  const artifact=manifest.artifacts?.[platform];
  const latest=manifest.version;
  const file=releaseArchive(platform,latest);
  if (artifact?.file!==file || !Number.isSafeInteger(artifact.bytes) || artifact.bytes<1 ||
      typeof artifact.sha256!=='string' || !/^[a-f0-9]{64}$/.test(artifact.sha256)) stop('请检查更新源上的平台归档信息。');
  const order=compareReleases(latest,current);
  const installer=windows?'install.ps1':'install.sh';
  const scriptDigest=manifest.scripts?.[installer];
  return {current,latest,platform,file,bytes:artifact.bytes as number,sha256:artifact.sha256 as string,
    installer,scriptDigest:typeof scriptDigest==='string'?scriptDigest:undefined,
    verified:publicKey!==undefined,state:order>0?'newer':order===0?'current':'ahead'};
}

export async function checkRelease(program:string,current:string,mirror?:string,key?:string) {
  const record=join(program,'.clct-mirror');
  const source=mirror ?? process.env.CLCT_MIRROR ?? (existsSync(record)?readFileSync(record,'utf8').trim():'');
  if (!source) stop('尚未指定更新源。请用 version --check --mirror <HTTPS 镜像根地址>。',4);
  if (!/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?(\/[a-zA-Z0-9._~/-]*)?$/.test(source) || !URL.canParse(source))
    stop('请使用不含凭据和查询参数的 HTTPS 镜像根地址。',4);
  const url=source.replace(/\/+$/,'')+'/channel/stable.json';
  const pinned=key ?? process.env.CLCT_CHANNEL_PUBLIC_KEY;
  let pem:string|undefined;
  if (pinned!==undefined) {
    try { pem=readFileSync(pinned,'utf8'); }
    catch { stop('无法读取指定的发布公钥文件。',4); }
  }
  let text='';
  try {
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(8000)});
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      stop('更新源返回 HTTP '+response.status+'，当前版本 '+current+'。');
    }
    const chunks:Buffer[]=[];
    let size=0;
    const reader=response.body.getReader();
    for (;;) {
      const chunk=await reader.read();
      if (chunk.done) break;
      size+=chunk.value.byteLength;
      if (size>65536) {
        await reader.cancel();
        stop('版本清单超过 64 KiB。');
      }
      chunks.push(Buffer.from(chunk.value));
    }
    text=Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if ((error as {exit?:number}).exit) throw error;
    stop('无法访问更新源，请检查 HTTPS 地址和网络。当前版本 '+current+'。');
  }
  try { return {...releaseNotice(text,current,pem),source:url}; }
  catch (error) {
    if ((error as {exit?:number}).exit) throw error;
    stop('无法验证版本清单，请核对格式及发布公钥。');
  }
}

// Archive mirrors can supply checked bytes, but never select the program to run.
export async function update(program:string,root:string,build:BuildInfo) {
  const base=requireNative(program,root);
  const site=JSON.parse(readFileSync(join(program,'package.json'),'utf8')).clctInstallSite;
  if (typeof site!=='string') stop('请使用安装站点的一键安装命令升级。');
  progress('检查稳定版  '+site);
  const release=await checkRelease(program,build.version,site);
  const receipt=join(program,'.clct-archive-sha256');
  if (release.state==='ahead') return log('当前版本 '+build.display+' 高于稳定版 '+release.latest+'。');
  if (release.state==='current' && existsSync(receipt) && readFileSync(receipt,'utf8').trim()===release.sha256)
    return log('已是最新版本  '+build.display);
  if (!release.scriptDigest || !/^[a-f0-9]{64}$/.test(release.scriptDigest))
    stop('版本清单缺少安装脚本摘要，请核对安装站点。');
  const url=site+'/v'+release.latest+'/'+release.installer;
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)})
    .catch(()=>stop('无法获取安装脚本  '+url));
  if (!response.ok) stop('获取安装脚本失败  HTTP '+response.status+'  '+url);
  const bytes=Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex')!==release.scriptDigest)
    stop('安装脚本校验失败，未更改当前实例。请核对安装站点。');
  const temp=mkdtempSync(join(tmpdir(),'clct-update-'));
  try {
    const file=join(temp,release.installer);
    writeFileSync(file,bytes,{mode:0o600,flag:'wx'});
    const mirror=join(program,'.clct-mirror');
    const env:NodeJS.ProcessEnv={...process.env};
    delete env.CLOSECHAT_ROOT;
    if (!env.CLCT_MIRROR && existsSync(mirror)) env.CLCT_MIRROR=readFileSync(mirror,'utf8').trim();
    const portable=installationStartup(program,root)==='portable';
    const child=installerCommand(temp,{Prefix:base,Upgrade:true,Portable:portable},env,release.scriptDigest);
    const result=spawnSync(child.command,child.args,{cwd:temp,env:child.env,stdio:'inherit',windowsHide:true});
    if (result.status!==0) stop('更新未完成，请核对上方的安装结果。',result.status??1);
  } finally {
    rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
}

interface Install extends Omit<Setup,'root'> {
  // The live trial owns real child processes without registering jobs on the host.
  supervisor?:{name:string;services:ManagedService[]};
  probe:(root:string,service:ServiceRole)=>Promise<{live:boolean;pid:unknown}>;
  prefix:string|undefined;
  upgrade:boolean;
  repair:boolean;
  portable:boolean;
  build:BuildInfo;
}

export async function install({program,prefix,packaged,upgrade,repair,portable,dry,json,build,probe,supervisor}:Install) {
  const report = (message:string,level?:'ok') => { if (!json) progress(message,level); };
  const base = resolve(prefix || join(installHome(),'.closechat'));
  if (portable && !prefix) stop('独立安装请使用 --prefix 指定独立目录。',4);
  if (prefix && !isAbsolute(prefix) || /[\r\n%]/.test(base)) stop('请为 --prefix 指定绝对路径。',4);
  const root = join(base,'instance');
  const current = existsSync(join(base,'active'));
  if (base===dirname(base) || (windows && /[;!]/.test(base)) || !windows && base.includes(':'))
    stop('请选择独立安装目录，避免 PATH 分隔符和磁盘根目录。',4);
  const system = systemInfo(program);
  if (upgrade && repair) stop('请单独选择 --upgrade 或 --repair。',4);
  const oldSlot=current ? activeSlot(base) : undefined;
  const oldProgram=oldSlot ? join(base,'versions',oldSlot) : undefined;
  const installed=oldProgram && JSON.parse(readFileSync(join(oldProgram,'package.json'),'utf8'));
  const oldBuild=installed?.clctBuild as BuildInfo | undefined;
  let archiveDigest=process.env.CLCT_ARCHIVE_SHA256;
  if (archiveDigest && !/^[a-f0-9]{64}$/.test(archiveDigest)) stop('无效的安装包摘要。',4);
  const mirror=process.env.CLCT_MIRROR;
  if (mirror && (!/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?(\/[a-zA-Z0-9._~/-]*)?$/.test(mirror) || !URL.canParse(mirror)))
    stop('请使用不含凭据和查询参数的 HTTPS 镜像根地址。',4);
  if (current && (!oldBuild || !isReleaseVersion(oldBuild.version))) stop('无法识别已安装版本，请核对安装目录。');
  const order=oldBuild ? compareReleases(build.version,oldBuild.version) : 0;
  const same=!!oldBuild && oldBuild.display===build.display && oldBuild.commit===build.commit;
  const managed=!portable || !!supervisor;
  let action=maintenanceAction({current,order,same,portable:!managed,repair,upgrade});
  const confirmedSlot=process.env.CLCT_REPAIR_SLOT;
  delete process.env.CLCT_REPAIR_SLOT;
  const plan = {...system,version:build.display,base,root,upgrade,repair,portable,action,installed:oldBuild?.display};
  const lines = ['CloseChat  '+build.display,platform+'  '+process.arch,system.runtime,'程序目录  '+base,'实例目录  '+root,
    ...(oldBuild?['原版本    '+oldBuild.display]:[]),
    portable?'仅在安装目录创建命令':'命令目录  '+join(base,'bin')];
  if (dry) { console.log(json?JSON.stringify(plan):[...lines,'操作      '+action].join('\n')); return; }
  const candidate=JSON.parse(readFileSync(join(program,'package.json'),'utf8'));
  if (!packaged || candidate.clctPlatform!==platform)
    stop('请在对应平台解压的发布包中运行安装命令。');
  if (existsSync(join(base,'install.lock'))) stop('安装目录已锁定，请核对上一次安装是否结束。');
  const origin=installed?.clctReleaseOrigin ?? candidate.clctReleaseOrigin;
  const receipt=oldProgram && join(oldProgram,'.clct-archive-sha256');
  const digest=receipt && existsSync(receipt) ? readFileSync(receipt,'utf8').trim() : undefined;
  const offerRepair=action==='upgrade' && managed && !!digest && /^[a-f0-9]{64}$/.test(digest) && !!origin;
  let recover=false;
  if (current) {
    verifyFiles(root);
    if (order<0) stop('已安装更高版本 '+oldBuild!.version+'。需要恢复旧程序时请核对备份后使用 rollback。');
    if (repair && order!==0) stop('覆盖安装需要相同版本的发行包。更新到新版请使用新版安装命令。');
    if (same && archiveDigest && digest && digest!==archiveDigest)
      stop('同一构建的归档摘要不同，请核对发布来源。');
    if (confirmedSlot && (!repair || portable || !same || oldSlot!==confirmedSlot || !archiveDigest || digest!==archiveDigest))
      stop('确认后安装状态已变化，未切换程序。');
    if (action==='unchanged') {
      verifyCommands(base,build);
      console.log(json?JSON.stringify(plan):'已安装 '+build.display+'，服务和配置保持不变。');
      return;
    }
    if (action==='replace' && (!archiveDigest || !managed))
      stop('版本号相同但构建不同，请在原实例使用已校验的一键安装脚本核对并确认覆盖。');
    if (!managed && !awaitingSetup(root)) await stopped(root);
  } else if (upgrade || repair || existsSync(root) || existsSync(join(base,'bin')) || existsSync(join(base,'versions'))) {
    stop('安装目录与操作不匹配。请核对原实例或选择空目录。');
  }
  if (action==='upgrade' && (!process.stdin.isTTY || !process.stderr.isTTY || json)) stop('升级需要在终端确认。',2);
  if ((managed || action==='upgrade') && !confirmedSlot) {
    const input=question();
    try {
      if (oldBuild) {
        const title=action==='upgrade'?'升级':'覆盖安装';
        panel('CloseChat  '+title,[
          '当前版本    '+oldBuild.display,'目标版本    '+build.display,'实例目录    '+root,'',
          ...(action==='replace'?['同一版本的构建已变更，请核对上方提交号和发布来源。']:[]),
          '保留配置、密钥和数据，重新安装程序和依赖。',
          ...(managed?['切换时短暂停服，自动恢复此前运行的托管服务。']:[]),'',
        ]);
        const key=(letter:string)=>styleText('cyan','['+letter+']',{stream:process.stderr});
        const repairLabel='覆盖安装（保留数据）';
        const primary=action==='upgrade'?'更新至 '+build.version:repairLabel;
        const choices=[key('Y/回车')+' '+primary];
        if (offerRepair) choices.push(key('R')+' '+repairLabel);
        choices.push(key('N')+' 取消');
        const answer=await input.ask('  '+choices.join('    '),'',
          value=>/^[yn]?$/i.test(value) || offerRepair && /^r$/i.test(value),
          offerRepair?'  请输入 Y、R 或 N。':'  请输入 Y 或 N。');
        recover=/^r$/i.test(answer);
        if (/^n$/i.test(answer)) {
          log('  配置和服务保持不变。命令位置  '+join(base,'bin',executable('clct')));
          return;
        }
      } else {
        log(lines.join('\n'));
        log('数据库同步后通过'+manager+'自动启动聊天和管理服务。');
        if (serviceManager.system) log('两项服务将以 root 身份运行，随系统启动。');
        else if (platform==='linux') log('为当前账号启用 linger，退出 SSH 后用户服务继续运行。');
        const answer=await input.ask('继续安装并登记当前用户 PATH？y/n','y',value=>/^[yn]$/i.test(value));
        if (!/^y$/i.test(answer)) stop('已取消。',130);
      }
    } finally { input.close(); }
  }
  mkdirSync(base,{recursive:true,mode:0o700});
  const lock = join(base,'install.lock');
  writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'});
  let releaseReservation:(()=>void)|undefined;
  let temporary:string | undefined;
  try {
    if (existsSync(join(base,'active'))!==current || current && activeSlot(base)!==oldSlot) stop('安装状态已变化，请重新核对实例。');
    if (recover) {
      if (!receipt || !digest || !oldBuild || readFileSync(receipt,'utf8').trim()!==digest)
        stop('原安装记录已变化，请重新核对实例。');
      report('重新下载当前版本  '+oldBuild.display);
      temporary=mkdtempSync(join(tmpdir(),'clct-repair-'));
      program=await recoverArchive(temporary,{platform,build:oldBuild,digest,origin,mirror,
        meter:join(program,'packages/api-server/dist/transfer.mjs')});
      build=oldBuild;
      archiveDigest=digest;
      action='repair';
    }
    if (!portable) {
      const registered=commandPaths(base).flatMap(({found})=>found?[dirname(dirname(found))]:[])
        .filter(path=>existsSync(join(path,'path-registration.json')));
      releaseReservation=reserveInstallation(base,installHome(),registered);
      if (!current && platform==='linux') prepareSystemd();
    }
    report('准备独立版本目录');
    const slot = randomUUID();
    const target = join(base,'versions',slot);
    mkdirSync(target,{recursive:true,mode:0o700});
    const instance=current ? root : join(base,'instance-'+slot);
    const index = JSON.parse(readFileSync(join(program,'release-files.json'),'utf8')) as Record<string,string>;
    for (const [entry,expected] of Object.entries(index)) {
      const parts = entry.split('/');
      if (parts.some(part=>!part || /[\\:]/.test(part) || ['.','..','.local','.env','node_modules'].includes(part)))
        stop('发布清单无效。');
      const source=join(program,...parts);
      const dest=join(target,...parts);
      if (!lstatSync(source).isFile() || createHash('sha256').update(readFileSync(source)).digest('hex')!==expected)
        stop('文件与发布清单不一致，请重新下载归档  '+entry);
      mkdirSync(dirname(dest),{recursive:true,mode:0o700});
      copyFileSync(source,dest);
    }
    copyFileSync(join(program,'release-files.json'),join(target,'release-files.json'));
    // cmd.exe searches the working directory before PATH. Keep the service runtime
    // out of pnpm's working directory, including on subsequent repairs.
    const runtime = join(target,'runtime');
    const node = join(runtime,windows?'node.exe':'node');
    const run = (files:string[], visible=false) => {
      const command=files[0]===cli;
      const result=spawnSync(existsSync(node)?node:process.execPath,command?[...files,'--json']:files,{
        cwd:target,env:{...process.env,CLOSECHAT_ROOT:instance},encoding:'utf8',
        stdio:visible && !json?['ignore',2,2]:['ignore','pipe','pipe'],windowsHide:true,timeout:300000});
      if (result.status!==0) {
        if (result.signal==='SIGINT' || result.status===130) stop('已取消，未切换版本。',130);
        const step=command?'clct '+files.slice(1).join(' '):visible?'安装生产依赖':'检查生产依赖';
        const state=oldBuild?'未切换版本，仍使用 '+oldBuild.display+'。':'安装未完成。';
        stop(preparationError(step,result)+'\n'+state);
      }
    };
    report('发行文件校验通过，共 '+Object.keys(index).length+' 个文件','ok');
    report('安装服务端生产依赖');
    run(['packages/api-server/dist/release-runtime.mjs','--install'],true);
    run(['packages/api-server/dist/release-runtime.mjs','--check']);
    report('依赖清单与模块入口检查通过','ok');
    report('准备实例运行时  Node.js '+process.version+'  '+process.arch);
    mkdirSync(runtime,{mode:0o700});
    copyFileSync(process.execPath,node);
    for (const path of [join(dirname(process.execPath),'LICENSE'),join(dirname(process.execPath),'../LICENSE')]) {
      if (existsSync(path) && readFileSync(path,'utf8').includes('Node.js')) {
        copyFileSync(path,join(runtime,'LICENSE'));
        break;
      }
    }
    checkNativeModules(node,target);
    report('模块载入成功  '+runtimeModules.join('  '),'ok');
    writeFileSync(join(target,'.clct-native'),build.display+'\n'+(portable?'portable':'managed')+'\n',{mode:0o600});
    if (archiveDigest) writeFileSync(join(target,'.clct-archive-sha256'),archiveDigest+'\n',{mode:0o600});
    const oldMirror=oldProgram && join(oldProgram,'.clct-mirror');
    if (mirror) writeFileSync(join(target,'.clct-mirror'),mirror+'\n',{mode:0o600});
    else if (oldMirror && existsSync(oldMirror)) copyFileSync(oldMirror,join(target,'.clct-mirror'));
    report(current?'检查原实例配置与密钥':'生成实例配置与密钥');
    const pending=current && awaitingSetup(instance);
    if (!current) run([cli,'init']);
    else if (action==='upgrade' || action==='replace') {
      run([cli,'config','validate']);
      if (!pending) {
        report('检查数据库结构');
        run([cli,'db','check']);
      }
    }
    verifyFiles(instance);
    report('配置与密钥检查通过，登记版本和命令','ok');
    const bin=join(base,current?'bin':'bin-'+slot);
    mkdirSync(bin,{recursive:true,mode:0o700});
    for (const name of aliases) {
      const file=join(bin,executable(name));
      if (!existsSync(file)) writeFileSync(file,launcher(),{mode:0o755,flag:'wx'});
      else {
        const stat=lstatSync(file);
        if (!stat.isFile() || readFileSync(file,'utf8')!==launcher()) stop('命令文件有本地改动，请先核对 '+file);
        if (!windows && !(stat.mode & 0o100)) chmodSync(file,stat.mode | 0o100);
      }
    }
    let serviceState=!current && !portable?'同步后自动启动':'未变更';
    if (oldSlot) {
      const services=supervisor?.services ?? (portable?[]:runningServices(base,role=>probe(root,role)));
      if (pending && services.length) stop('服务正在运行，但实例配置仍是初始模板。请核对服务使用的实例目录，未切换版本。');
      const controller=new AbortController();
      const cancel=()=>controller.abort(Error('已取消更新'));
      process.on('SIGINT',cancel);
      process.on('SIGTERM',cancel);
      try {
        await switchProgram({
          services, report, signal:controller.signal,
          stopped:async()=>{
            if (!pending) return stopped(root);
            if (!pristine(root)) stop('首次配置已保存，请按新配置重新检查。');
          },
          activate:()=>{
            if (activeSlot(base)!==oldSlot) stop('安装状态已变化，请重新核对实例。');
            report('切换程序版本  '+build.display);
            setSlot(base,'active',slot);
          },
          verify:()=>verifyCommands(base,build),
          restore:()=>setSlot(base,'active',oldSlot),
        });
      } catch (error) {
        stop(error instanceof Error?error.message:'更新失败，请核对服务状态。');
      } finally {
        process.off('SIGINT',cancel);
        process.off('SIGTERM',cancel);
      }
      if (action==='upgrade' || action==='replace') setSlot(base,'previous',oldSlot);
      if (services.length) serviceState=services.map(job=>job.role).join('、')+' 已恢复';
    } else {
      renameSync(instance,root);
      try { renameSync(bin,join(base,'bin')); }
      catch (error) { renameSync(root,instance); throw error; }
      setSlot(base,'active',slot);
      verifyCommands(base,build);
    }
    if (!portable && (!current || existsSync(join(base,'path-registration.json')))) log(await registerPath(base));
    const handoff=portable && !current && process.env.CLCT_SETUP_HANDOFF==='1';
    if (json) console.log(JSON.stringify(plan));
    else if (handoff) report('已安装 '+build.display,'ok');
    else panel('CloseChat  程序已安装',['版本        '+build.display,'程序目录    '+target,'实例目录    '+root,
      '命令        '+join(base,'bin',windows?'clct.cmd':'clct'),'服务管理    '+(supervisor?.name??manager)+'（'+serviceState+'）']);
    const resume=pending && !json && process.stdin.isTTY && process.stderr.isTTY && existsSync(join(root,'.local/setup.json'));
    if ((!current && !portable) || resume) {
      const result=spawnSync(node,[cli,'setup'],{cwd:target,stdio:'inherit',env:{...process.env,CLOSECHAT_ROOT:root},windowsHide:true});
      if (result.status!==0) stop('程序已安装。可用 clct setup 继续。',result.signal==='SIGINT'?130:1);
    }
    else if (!json && !handoff && (!current || pending))
      log((current?'继续首次配置    ':'从安装目录打开管理面板    ')+(portable?(windows?'.\\bin\\clct.cmd':'./bin/clct'):'clct')+' setup');
  } finally {
    unlinkSync(lock);
    releaseReservation?.();
    if (temporary) rmSync(temporary,{recursive:true,force:true,maxRetries:3});
  }
}

async function stopped(root:string) {
  const table=windows?localListeners():[];
  if (!table) stop('无法读取 Windows 监听表，请核对系统网络工具后再试。');
  const env=parseEnv(readFileSync(join(root,'.env'),'utf8'));
  for (const role of ['chat','admin'] as const) {
    const {host,port}=readListenerConfig(role,env.NODE_ENV==='development',env);
    if (table.some(row=>row.port===port) || !await available(port,host)) stop('无法确认服务已停止。请先检查 '+hostForUrl(host)+':'+port);
  }
}

export function installationStartup(program:string,root:string) {
  const marker=join(program,'.clct-native');
  if (!existsSync(marker)) return 'manual';
  requireNative(program,root);
  // Older installations did not record consent to register services.
  return readFileSync(marker,'utf8').split(/\r?\n/)[1]==='managed'?'managed':'portable';
}

export function requireNative(program:string,root:string) {
  const base=dirname(root);
  if (!existsSync(join(program,'.clct-native')) || !existsSync(join(base,'active')) ||
      root!==join(base,'instance') || program!==join(base,'versions',activeSlot(base)))
    stop('仅管理由 clct install 注册的实例。手动部署请使用 clct run。');
  return base;
}

export async function manage(command:string,program:string,root:string) {
  const base=requireNative(program,root);
  if (command==='rollback') {
    const previous=readFileSync(join(base,'previous'),'utf8').trim();
    if (existsSync(join(base,'install.lock'))) stop('安装尚未结束。');
    if (!/^[\w-]+$/.test(previous) || !existsSync(join(base,'versions',previous,cli))) stop('没有可恢复的旧程序。');
    await stopped(root);
    const lock=join(base,'install.lock');
    writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'});
    try {
      const target=join(base,'versions',previous);
      const node=join(target,'runtime',windows?'node.exe':'node');
      for (const args of [['deps','check'],['config','validate'],['db','check']]) {
        const result=spawnSync(node,[join(target,cli),...args],{cwd:target,env:{...process.env,CLOSECHAT_ROOT:root},timeout:120000});
        if (result.status!==0) stop('旧版本检查失败。请核对依赖、配置和数据库兼容性。');
      }
      setSlot(base,'active',previous);
    } finally { unlinkSync(lock); }
    log('已切回旧程序，数据库和配置未回退。请确认兼容性后启动。');
    return false;
  }
  return registerServices(base,command==='service remove');
}
