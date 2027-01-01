import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_EP } from '@closechat/shared/admin';
import { readBuild } from '../../../../scripts/build/revision.ts';
import { resolveEnvironment } from '../config.ts';
import { hostForUrl, readListenerConfig, listenerOrigin, readOriginList } from '../listener.ts';
import { repositoryRoot as program } from '../local-paths.ts';
import { manage, requireNative } from './installation.ts';

export function fail(message:string, code = 4):never {
  throw Object.assign(new Error(message), { exit:code });
}

export function script(file:string, options:string[], root:string, timeout = 120000) {
  const result = spawnSync(process.execPath,[file === '--test' ? file : join(program,file),...options],{
    cwd:program, encoding:'utf8', env:{...process.env,CLOSECHAT_ROOT:root},
    timeout, windowsHide:true, maxBuffer:16*1024*1024,
  });
  if (result.error || result.status !== 0) {
    const message = result.stdout + result.stderr;
    const field = message.match(/\bCLOSECHAT_[A-Z0-9_]+\b/)?.[0];
    const hint = /EACCES|EPERM/.test(message) ? '检查目录权限' :
      /缺少数据库配置/.test(message) && field ? '缺少数据库配置 '+field+'，请核对实例配置和外部环境变量' :
      /结构存在不安全差异/.test(message) ? '数据库结构冲突，运行 clct db plan 查看差异' :
      /Unknown database|ER_BAD_DB_ERROR/.test(message) ? '数据库不存在，请核对库名' :
      /ENOTFOUND|EAI_AGAIN/.test(message) ? '无法解析数据库主机名' :
      /ECONNREFUSED|ETIMEDOUT/.test(message) ? '检查数据库监听与端口' :
      /ACCESS_DENIED|Access denied/.test(message) ? '检查数据库账号和授权' :
      /待应用/.test(message) ? '请先运行 clct db plan 审阅待应用结构' :
      /digest|摘要/.test(message) ? '重新执行 clct db plan，审阅最新摘要' :
      field ? '核对 ' + field : '检查实例配置与依赖。运行 clct doctor 查看详情';
    fail('执行失败，' + hint + '。',1);
  }
  if (options[0]==='plan' && result.stderr.includes('[blocker]'))
    fail('结构存在冲突。请检查实例 .local/db-plan.json 的 blockers 后重新生成计划。',1);
  return result.stdout.trim();
}

function localAudit(root:string, command:string, result:string, request:string) {
  const directory = join(root,'.local');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const file = join(directory,'operations.jsonl');
  if (existsSync(file) && !lstatSync(file).isFile()) fail('运维记录路径异常。');
  appendFileSync(file, JSON.stringify({
    at:new Date().toISOString(), actor:userInfo().username, tool:'closechat', command, result, request, version:readBuild(program).version,
  }) + '\n',{mode:0o600,flush:true});
}

export async function change<T>(root:string, command:string, run:()=>T | Promise<T>) {
  const id = randomUUID();
  localAudit(root,command,'started',id);
  let value:T;
  try { value = await run(); }
  catch (error) { localAudit(root,command,'failed',id); throw error; }
  try { localAudit(root,command,'completed',id); }
  catch { fail('操作已执行，结果记录失败。请核对实际状态，避免重复执行。',1); }
  return value;
}

export function settings(root:string):NodeJS.ProcessEnv {
  const sandbox = existsSync(join(root,'.local/setup-ports.json'));
  const env = resolveEnvironment(root,sandbox?{}:process.env);
  const active=join(root,'.local/setup.json');
  if (existsSync(active)) {
    const {port,chat,host,chatHost}=JSON.parse(readFileSync(active,'utf8'));
    return {...env,NODE_ENV:'development',CLOSECHAT_DEV_ADMIN_PORT:String(port),CLOSECHAT_DEV_HTTP_PORT:String(chat),
      CLOSECHAT_HOST:chatHost??env.CLOSECHAT_HOST,CLOSECHAT_ADMIN_HOST:host??env.CLOSECHAT_ADMIN_HOST};
  }
  if (sandbox && env.NODE_ENV==='development') {
    const {admin,chat,host,chatHost} = JSON.parse(readFileSync(join(root,'.local/setup-ports.json'),'utf8'));
    Object.assign(env,{CLOSECHAT_DEV_ADMIN_PORT:String(admin),CLOSECHAT_DEV_HTTP_PORT:String(chat),
      CLOSECHAT_HOST:chatHost??env.CLOSECHAT_HOST,CLOSECHAT_ADMIN_HOST:host??env.CLOSECHAT_ADMIN_HOST});
  }
  return env;
}

export async function probe(root:string, service:'chat'|'admin') {
  const env = settings(root);
  const development = env.NODE_ENV === 'development';
  const { host,port } = readListenerConfig(service,development,env);
  const initializing = existsSync(join(root,'.local/setup.json'));
  const isolated = existsSync(join(root,'.local/setup-ports.json'));
  const address = listenerOrigin(host,port);
  let entry = '';
  try {
    const prefix=service==='admin'?'CLOSECHAT_ADMIN':'CLOSECHAT_PUBLIC';
    const url=development || initializing ? address : readOriginList(env,prefix+'_URL',prefix+'_ORIGINS')[0]!;
    entry = url + (service === 'admin' ? env.CLOSECHAT_ADMIN_PATH : '') + '/';
  } catch { /* Invalid origins are reported by config validate. */ }
  const get = async (path:string) => {
    const response = await fetch(address + path,{redirect:'error',signal:AbortSignal.timeout(2500)});
    if (response.status !== 200) return;
    const body = await response.json() as {code:unknown;data?:Record<string,unknown>};
    return body.code === 0 ? body.data : undefined;
  };
  const data = initializing && service==='chat' || isolated && !initializing ? undefined : await get('/health/live').catch(()=>undefined);
  const configuring = service==='admin' && data?.status==='live' && data.service==='setup';
  const live = data?.status === 'live' && data.service === service && Number.isSafeInteger(data.pid);
  const bootstrap = live && service === 'admin' ? await get(ADMIN_EP.bootstrapState).catch(()=>undefined) : undefined;
  const path = (service==='admin' ? env.CLOSECHAT_ADMIN_PATH : '')+'/';
  return {service,configuring,listen:hostForUrl(host)+':'+port,host,port,path,
    entry,live,pid:live ? data.pid : null,
    bootstrapAvailable:bootstrap?.bootstrapAvailable === true};
}

export async function changeService(root:string, command:'service install'|'service remove'|'rollback') {
  requireNative(program,root);
  const started = await change(root,command,()=>{
    if (command==='service install') {
      if (settings(root).NODE_ENV!=='production') fail('请先在 clct setup 完成生产配置。');
      script('packages/api-server/dist/schema-cli.js',['check','--require-ready'],root);
    }
    return manage(command,program,root);
  });
  if (!started) return;
  const deadline = Date.now()+30000;
  do {
    const services = await Promise.all([probe(root,'chat'),probe(root,'admin')]);
    if (services.every(item=>item.live) || Date.now()>=deadline) return services;
    await delay(500);
  } while (true);
}
