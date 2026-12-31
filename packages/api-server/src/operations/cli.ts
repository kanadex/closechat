/*
 * The source checkout and each release use the same command table. Program files
 * belong to this build, while all mutable files belong to the selected instance.
 * Never forward an unrecognised option to an operator command.
 */
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { userInfo } from 'node:os';
import { parseEnv, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readBuild } from '../../../../scripts/build/revision.ts';
import { repositoryRoot as program, resolveInstanceRoot, defaultSigningKey } from '../local-paths.ts';
import { EnvironmentCommand, EnvironmentError } from '../env-command.ts';
import { hostForUrl, readListenerConfig, isWildcard, originFor } from '../listener.ts';
import { ADMIN_EP } from '@closechat/shared/admin';
import { entryLines, heading } from '../log.ts';
import { prerequisites } from './native-services.ts';
import { resolveEnvironment } from '../config.ts';
import { checkRelease, commandPaths, registerPath, requireNative, debugRoot, rehearse, configure, finishSetup, stopSetup, guide, install, manage, serviceInstructions } from './installation.ts';

const commands = {
  'version': '显示版本，--check 查询指定镜像的稳定版',
  'help': '列出可用命令',
  'install': '从解压包安装到当前用户目录，支持 --dry-run',
  'init': '生成配置并补齐密钥，支持 --dry-run',
  'setup': '在管理面板完成首次配置，--listen 调整监听，--dry-run 预览',
  'guide': '查看 MySQL 和 Redis 安装方法',
  'status': '核对两个进程的健康响应和访问地址',
  'health': '检查聊天与管理监听，任一不可用返回非零',
  'doctor': '检查配置、文件、依赖和磁盘，不连接数据库',
  'config show': '列出配置和来源，隐藏凭据',
  'config validate': '只读校验配置',
  'config set': '预览热更新项，确认发布加 --confirm',
  'env init': '创建配置或补齐缺项',
  'env check': '校验本机配置',
  'secrets init': '补齐本机密钥材料',
  'db plan': '生成结构计划和摘要，不改表',
  'db check': '只读检查数据库结构',
  'db sync': '按已审阅的 --digest=<sha256> 同步，需 --confirm',
  'admin reset-mfa': '预演恢复指定用户名的验证器，执行需 --confirm',
  'admin token': '在本机终端显示有效的根初始化令牌',
  'run serve': '在前台启动聊天服务',
  'run admin': '在前台启动管理服务',
  'service install': '注册两个用户服务并启动，需 --confirm',
  'service status': '显示本机服务管理命令与监听状态',
  'service remove': '停用并移除本次注册的服务，保留数据，需 --confirm',
  'rollback': '停服后切回上次安装的程序，需 --confirm',
  'deps check': '核对归档生产依赖',
  'deps ensure': '按冻结锁文件准备归档依赖',
  'plugin list': '列出校验通过的发行包预置插件',
  'plugin info': '查看指定预置插件的权限和依赖',
  'audit query': '查看本机运维记录，支持 --limit',
  'path status': '检查两个命令的路径与启动文件',
  'path add': '登记当前用户的命令路径，需 --confirm',
  'path remove': '撤销安装器登记的路径，需 --confirm',
  'docs index': '生成源码文档索引',
  'docs check': '校验源码文档及索引',
} as const;
type Command = keyof typeof commands;
const args:string[] = [];
const raw = process.argv.slice(2).filter(value=>value!=='--');
const json = raw.includes('--json');
const switches = {
  json:{type:'boolean'},help:{type:'boolean',short:'h'},version:{type:'boolean',short:'v'},
  listen:{type:'boolean'},stop:{type:'boolean'},finish:{type:'boolean'},confirm:{type:'boolean'},'dry-run':{type:'boolean'},dev:{type:'boolean'},sandbox:{type:'boolean'},
  repair:{type:'boolean'},check:{type:'boolean'},mirror:{type:'string'},key:{type:'string'},
  portable:{type:'boolean'},upgrade:{type:'boolean'},prefix:{type:'string'},root:{type:'string'},
  limit:{type:'string'},reason:{type:'string'},digest:{type:'string'},
} as const;

function parseCommand() {
  let parsed;
  try { parsed = parseArgs({args:raw,options:switches,allowPositionals:true,tokens:true}); }
  catch { fail('参数无效或缺少值。运行 clct help 查看用法。'); }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind!=='option') continue;
    if (seen.has(token.name) || token.value==='') fail('请只填写一次有效的 --'+token.name);
    seen.add(token.name);
    if (token.name!=='json') args.push('--'+token.name+(token.value===undefined?'':'='+token.value));
  }
  args.unshift(...parsed.positionals);
  if (flag('--version')) args.unshift('version');
  if (flag('--help')) args.unshift('help');
}
const packaged = existsSync(join(program, 'packages/api-server/dist/release-runtime.mjs')) &&
  import.meta.url.endsWith('/cli.js');
const dist = join(program,'packages/api-server/dist');
const interactive = !!(process.stdin.isTTY && process.stderr.isTTY && !json);
const build = readBuild(program);

function fail(message:string, code = 4):never {
  throw Object.assign(new Error(message), { exit:code });
}

function output(data:unknown, lines:string[]) {
  console.log(json ? JSON.stringify(data) : lines.join('\n'));
}

function take(name:string) {
  const index = args.findIndex(value=>value.startsWith(name+'='));
  return index<0 ? undefined : args.splice(index,1)[0]!.slice(name.length+1);
}

function flag(name:string) {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index,1);
  return true;
}

function end() {
  if (args.length) fail('参数不正确。运行 clct help 查看用法。');
}

function terminal() {
  if (!interactive) fail('请在交互终端执行，不能重定向输入或使用 --json。',2);
}

function confirmed() {
  if (!flag('--confirm')) fail('核对目标实例和影响范围后再加 --confirm。',2);
  terminal();
}

function script(file:string, options:string[], root:string, timeout = 120000) {
  const result = spawnSync(process.execPath,[file === '--test' ? file : join(program,file),...options],{
    cwd:program, encoding:'utf8', env:{...process.env,CLOSECHAT_ROOT:root},
    timeout, windowsHide:true, maxBuffer:16*1024*1024,
  });
  if (result.error || result.status !== 0) {
    const message = result.stdout + result.stderr;
    const field = message.match(/\bCLOSECHAT_[A-Z0-9_]+\b/)?.[0];
    const hint = /EACCES|EPERM/.test(message) ? '检查目录权限' :
      /ECONNREFUSED|ETIMEDOUT/.test(message) ? '检查数据库监听与端口' :
      /ACCESS_DENIED/.test(message) ? '检查数据库账号和授权' :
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
    at:new Date().toISOString(), actor:userInfo().username, tool:'closechat', command, result, request, version:build.version,
  }) + '\n',{mode:0o600,flush:true});
}

async function change<T>(root:string, command:string, run:()=>T | Promise<T>) {
  const id = randomUUID();
  localAudit(root,command,'started',id);
  let value:T;
  try { value = await run(); }
  catch (error) { localAudit(root,command,'failed',id); throw error; }
  try { localAudit(root,command,'completed',id); }
  catch { fail('操作已执行，结果记录失败。请核对实际状态，避免重复执行。',1); }
  return value;
}

function initialize(root:string, command:Command) {
  mkdirSync(root,{recursive:true,mode:0o700});
  const lock = join(root,'.local','.init.lock');
  mkdirSync(join(root,'.local'),{recursive:true,mode:0o700});
  writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  try {
    if (command !== 'secrets init') script('scripts/init-env.mjs',[],root);
    if (command !== 'env init') script('scripts/init-secrets.mjs',[],root);
  } finally { unlinkSync(lock); }
}

function settings(root:string):NodeJS.ProcessEnv {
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

async function probe(root:string, service:'chat'|'admin') {
  const env = settings(root);
  const development = env.NODE_ENV === 'development';
  const { host,port } = readListenerConfig(service,development,env);
  const initializing = existsSync(join(root,'.local/setup.json'));
  const isolated = existsSync(join(root,'.local/setup-ports.json'));
  const address = originFor(initializing ? '127.0.0.1' : isWildcard(host) ? host === '::' ? '::1' : '127.0.0.1' : host,port);
  const url = development ? address : env[service === 'admin' ? 'CLOSECHAT_ADMIN_URL' : 'CLOSECHAT_PUBLIC_URL'];
  let entry = '';
  try {
    if (url && new URL(url).origin === url && (development || url.startsWith('https://')))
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

async function status(root:string, showToken = false) {
  const services = await Promise.all([probe(root,'chat'),probe(root,'admin')]);
  const lines = ['实例  ' + root];
  for (const item of services) {
    const state=item.live?'已就绪    PID '+item.pid:item.configuring?'正在配置，仅本机可访问':'未就绪';
    lines.push(...entryLines({name:item.service,host:item.host,port:item.port,path:item.path,state,
      ...(item.configuring ? {setupUrl:item.entry} : {}),
      ...(item.entry.startsWith('https://') ? {publicOrigin:new URL(item.entry).origin} : {})}));
  }
  output({root,build,services},lines);
  if (showToken && services[1]!.bootstrapAvailable) {
    terminal();
    const file = join(root,'.local/admin-bootstrap.txt');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077)))
      fail('请核对初始化令牌文件的所有者与读取权限。',3);
    const [,token,expiry] = readFileSync(file,'utf8').split(/\r?\n/);
    if (!token || !/^[\w-]{43}$/.test(token) || !(Date.parse(expiry?.split('：')[1] ?? '') > Date.now()))
      fail('令牌无效。未初始化时重启管理服务可重新签发。');
    console.error('\n'+heading('根管理员初始化令牌',process.stderr)+'\n  '+token+'\n  '+expiry+'\n  在管理面板设置根账号、强口令和验证器。');
  } else if (showToken) fail('管理端未就绪、已完成初始化或令牌已过期。',1);
  return services.every(item=>item.live);
}

function diagnose(root:string) {
  const checks:Array<{id:string;name:string;ok:boolean;hint:string}> = [];
  function check(id:string, name:string, hint:string, inspect:()=>boolean) {
    let ok = false;
    try { ok = inspect(); } catch { /* Only report the checked capability. */ }
    checks.push({id,name,ok,hint:ok ? '' : hint});
  }
  check('config','配置','运行 clct config validate',()=>{
    const command = new EnvironmentCommand(root,process.env);
    return command.test({revision:command.snapshot(true).revision,changes:{},fill:false},true).valid;
  });
  check('secrets','密钥材料','新装运行 clct secrets init，旧实例请从备份恢复',()=>{
    const values = parseEnv(readFileSync(join(root,'.local/secrets.env'),'utf8'));
    return !!readFileSync(defaultSigningKey(root)).length && ['MESSAGE_KEY','KEK_KEY','JWT_SIGNING_KEY',
      'JWT_REFRESH_KEY','ADMIN_SECRET','RATE_LIMIT_HMAC_KEY'].every(key=>/^[\w-]{43}$/.test(values['CLOSECHAT_'+key] ?? ''));
  });
  check('database','数据库配置','填写库名和连接凭据，再运行 clct db check',()=>{
    const env = settings(root);
    return (env.CLOSECHAT_DB_LAYOUT === 'single' ? ['DB'] : ['DB','KEY_DB','AUDIT_DB'])
      .every(prefix=>['HOST','USER','DATABASE','PASSWORD'].every(field=>!!env['CLOSECHAT_'+prefix+'_MYSQL_'+field]));
  });
  if (packaged) check('dependencies','生产依赖','运行 clct deps ensure',()=> {
    script('packages/api-server/dist/release-runtime.mjs',['--check'],root);
    return true;
  });
  check('disk','磁盘可用空间','检查实例路径和剩余空间',()=>statfsSync(root).bavail > 0);
  let dependencies:ReturnType<typeof prerequisites>=[];
  if (existsSync(join(root,'.env'))) {
    try { dependencies=prerequisites(settings(root)); }
    catch { checks.push({id:'listeners',name:'本机依赖',ok:false,hint:'核对数据库和缓存连接格式'}); }
  }
  let paths:ReturnType<typeof commandPaths>=[];
  if (packaged && existsSync(join(program,'.clct-native')) && existsSync(join(root,'..','active'))) {
    paths=commandPaths(requireNative(program,root));
    for (const entry of paths) check('path.'+entry.name,entry.name+' 启动文件','请核对 '+entry.file,()=>entry.intact);
  }
  output({root,build,checks,dependencies,paths},['实例  '+root,...checks.map(item=>item.name+'  '+(item.ok?'通过':item.hint)),
    ...paths.map(entry=>entry.name+'  '+(entry.same?'当前终端可用':entry.file)),
    ...dependencies.map(item=>item.name+'  '+item.address+'  '+item.status)]);
  if (checks.some(item=>!item.ok)) process.exitCode = 1;
}

const trialCommands = new Set<Command>(['version','help','doctor','guide','setup','config show','config validate',
  'status','health','service status','env check','deps check','plugin list','plugin info','audit query','path status']);

function help(debug:boolean) {
  const list = Object.entries(commands).filter(([name])=>{
    if (debug && !trialCommands.has(name as Command)) return false;
    if (name.startsWith('path ') && !existsSync(join(program,'.clct-native'))) return false;
    if (!packaged) return !name.startsWith('deps ') && !name.startsWith('path ');
    return !name.startsWith('docs ');
  });
  const topic=args.join(' ');
  const cmd=debug?'pnpm cli':'closechat';
  if (topic) {
    const selected=list.filter(([name])=>name===topic || name.startsWith(topic+' '));
    if (!selected.length) fail('没有此命令。请运行 '+cmd+' help 查看当前实例的命令。');
    const usage:Record<string,string[]>={
      version:['--check    只读检查稳定版','--mirror <HTTPS 根地址>    指定更新源','--key <公钥文件>    要求版本清单通过 Ed25519 验签'],
      install:['--prefix <绝对路径>    指定安装位置','--portable             独立安装，不修改 PATH 或注册服务',
        '--upgrade              停服后升级到新版本','--repair               停服后重装同一构建，保留实例','--dry-run              只预览'],
      setup:['--listen   调整地址和端口','--stop     结束配置并撤销密钥','--dry-run  只读预览',
        ...(debug?[]:['--finish   保存后审阅计划并引导启动'])],
      'config set':['<键> <值> [--confirm]    只接受可热更新项'],
      'plugin info':['<插件 ID>    查看随包版本、依赖、权限和说明文件状态'],
      'db sync':['--digest=<sha256> --confirm    使用最近一次审阅的计划摘要'],
      'admin reset-mfa':['<用户名> [--reason <原因>] [--confirm]    确认后撤销管理会话'],
      'audit query':['[--limit <条数>]    默认 20 条，最多 200 条'],
    };
    const detail=usage[topic]??[];
    return output({commands:Object.fromEntries(selected),usage:detail},[...selected.map(([name,label])=>cmd+' '+name+'  '+label),...detail]);
  }
  const groups:Record<string,string>={
    '常用命令':'version help status health doctor guide',
    '安装与更新':'install init setup rollback path deps',
    '配置与维护':'config env secrets db admin audit plugin',
    '服务管理':'run service',
    '开发文档':'docs',
  };
  const lines=['CloseChat  '+build.display,'closechat 和 clct 可互换使用。',debug?'试装实例    pnpm cli <命令> [--json]':'closechat <命令> [--root=绝对路径] [--json]'];
  for (const [title,keys] of Object.entries(groups)) {
    const rows=list.filter(([name])=>keys.split(' ').includes(name.split(' ')[0]!));
    if (rows.length) lines.push('',heading(title),...rows.map(([name,label])=>'  '+name.padEnd(20)+label));
  }
  output(Object.fromEntries(list),lines);
}

async function queryOperations(root:string) {
  const limit=Number(take('--limit')??20);
  end();
  if (!Number.isInteger(limit) || limit<1 || limit>200) fail('请指定 1 到 200 之间的条数。');
  const file=join(root,'.local/operations.jsonl');
  const rows=[];
  if (existsSync(file)) {
    if (!lstatSync(file).isFile()) fail('运维记录路径异常。');
    const stream=createReadStream(file,{encoding:'utf8',start:Math.max(0,lstatSync(file).size-256*1024)});
    const input=createInterface({input:stream,crlfDelay:Infinity});
    for await (const line of input) {
      let item;
      try { item=JSON.parse(line); } catch { continue; }
      if (!item || !Object.hasOwn(commands,item.command) || !['started','completed','failed'].includes(item.result) ||
          !/^[a-f0-9-]{36}$/.test(item.request) || !Number.isFinite(Date.parse(item.at))) continue;
      rows.push({at:new Date(item.at).toISOString(),command:item.command,result:item.result,request:item.request});
    }
  }
  const recent=rows.slice(-limit).reverse();
  output(recent,[heading('本机运维记录'),...recent.map(row=>'  '+row.at+'  '+row.command+'  '+row.result+'  '+row.request),
    ...(!recent.length?['  暂无记录']:[])]);
}

async function plugins(detail:boolean) {
  const id=detail?args.shift():undefined;
  end();
  if (detail && !id) fail('请指定插件 ID。');
  const {loadDistribution,packageDigest}=await import('../plugins/store.ts');
  const bundles=loadDistribution().filter(bundle=>!id || bundle.id===id);
  if (detail && !bundles.length) fail('发行包中没有此插件。运行 closechat plugin list 查看清单。');
  const items=bundles.map(bundle=>({
    id:bundle.id,version:bundle.version,permissions:bundle.permissions,requires:bundle.requires,optional:bundle.optional,
    readme:!!bundle.readme,sha256:packageDigest(bundle),
  }));
  const lines=[heading('发行包预置插件')];
  for (const item of items) {
    lines.push('  '+item.id+'  '+item.version+'  '+(item.readme?'含说明文档':'缺少说明文档'));
    if (detail) lines.push('  依赖    '+JSON.stringify(item.requires),'  可选    '+JSON.stringify(item.optional),
      '  权限    '+item.permissions.join(', '),'  SHA-256  '+item.sha256);
  }
  output({scope:'distribution',items},lines);
}

async function main() {
  parseCommand();
  const debug = flag('--sandbox');
  const explicit = take('--root');
  if (explicit && (!isAbsolute(explicit.trim()) || debug)) fail('请指定实例绝对路径。调试命令自动定位最近一次安装。');
  const root = debug && !packaged ? debugRoot(program,process.env.CLCT_DEV_INSTANCE) : resolveInstanceRoot(explicit);
  if (debug && !packaged && process.env.CLOSECHAT_ROOT && resolveInstanceRoot()!==root)
    fail('CLOSECHAT_ROOT 与当前调试实例不同。请核对目标实例后再操作。');
  const key = args.shift() ?? 'help';
  const command = (Object.hasOwn(commands,key) ? key : key + ' ' + args.shift()) as Command;
  if (!Object.hasOwn(commands,command)) fail('未知命令。运行 clct help 查看用法。');
  if (debug && !packaged && existsSync(join(root,'..','active'))) {
    const base=join(root,'..');
    const slot=readFileSync(join(base,'active'),'utf8').trim();
    if (!/^[\w-]+$/.test(slot)) fail('调试版本登记无效。');
    const target=join(base,'versions',slot);
    const result=spawnSync(join(target,'runtime',process.platform==='win32'?'node.exe':'node'),
      [join(target,'packages/api-server/dist/cli.js'),...raw],{
        env:{...process.env,CLOSECHAT_ROOT:root},cwd:target,stdio:'inherit',windowsHide:true,
      });
    process.exitCode=result.status??1;
    return;
  }
  if (debug && ['status','health','service status'].includes(command) && !existsSync(join(root,'.local/setup-ports.json')))
    fail('调试端口未分配。运行 pnpm cli setup。',1);
  if (debug && !trialCommands.has(command))
    fail('调试实例仅支持首次配置和只读检查。',3);
  const listen = (command==='setup' || command==='install' && !packaged && args.includes('--dev')) && flag('--listen');
  const dry = ['install','setup','init'].includes(command) && flag('--dry-run');
  if (command === 'help') return help(debug);
  if (command === 'audit query') return queryOperations(root);
  if (command.startsWith('plugin ')) return plugins(command==='plugin info');
  if (command.startsWith('path ')) {
    const base=requireNative(program,root);
    if (command==='path status') {
      end();
      const paths=commandPaths(base);
      output(paths,paths.map(entry=>entry.name+'  '+(entry.found??'当前 PATH 中未找到')+'  '+
        (!entry.intact?'请核对启动文件':entry.same?'当前实例':'本实例位于 '+entry.file)));
      if (!paths.every(entry=>entry.same && entry.intact)) process.exitCode=1;
      return;
    }
    confirmed(); end();
    if (command==='path add' && !commandPaths(base).every(entry=>entry.intact)) fail('请先检查两个命令文件。');
    console.error(await change(root,command,()=>registerPath(base,command==='path remove')));
    return;
  }
  if (command === 'version') {
    if (!flag('--check')) { end(); return output(build,[build.display]); }
    const mirror=take('--mirror');
    const key=take('--key');
    end();
    const release=await checkRelease(program,build.version,mirror,key);
    return output(release,['更新源  '+release.source,'当前    '+build.display,'稳定版  '+release.latest,
      release.verified?'发布清单验签通过':'仅检查 HTTPS 来源，未指定发布公钥。',
      release.state==='newer'?'有新版本。请核对发行说明，备份并停服后使用新版安装脚本升级。':
        release.state==='ahead'?'当前版本高于稳定版。':'当前版本与稳定版一致。']);
  }
  if (command === 'guide') { end(); const lines=guide(); return output({lines},lines); }
  if (command==='setup' && flag('--stop')) {
    end();
    if (dry || listen) fail('结束配置不能与预览或监听调整同时执行。');
    terminal();
    const instance=packaged||explicit||debug||process.env.CLOSECHAT_ROOT?root:debugRoot(program);
    console.error(await stopSetup(instance)?'配置已结束，原密钥已失效。':'当前没有进行中的配置。');
    return;
  }
  if (command==='setup' && flag('--finish')) {
    end(); terminal();
    if (debug || dry || listen || !packaged && !explicit && !process.env.CLOSECHAT_ROOT)
      fail('只可在已配置的正式实例中继续。',3);
    return finishSetup(program,root,packaged);
  }
  if (!packaged && !debug && !explicit && !process.env.CLOSECHAT_ROOT && command==='setup') {
    end();
    if (!dry) terminal();
    return rehearse(program,build,dry,json,root=>change(root,'init',()=>initialize(root,'init')),listen);
  }
  if (command === 'install') {
    if (!packaged && flag('--dev')) {
      end();
      if (!dry) terminal();
      if (explicit) fail('调试安装使用独立目录。');
      return rehearse(program,build,dry,json,root=>change(root,'init',()=>initialize(root,'init')),listen);
    }
    if (explicit) fail('安装使用 --prefix 指定目录。');
    const prefix = take('--prefix');
    const upgrade = flag('--upgrade');
    const repair = flag('--repair');
    if (upgrade && repair) fail('请单独选择 --upgrade 或 --repair。');
    const portable = flag('--portable');
    end();
    if (!dry && !portable) terminal();
    return install({program,build,prefix,upgrade,repair,portable,dry,packaged,json});
  }
  if (command === 'setup') {
    end();
    if (!dry) terminal();
    return configure({root,program,dry,json,packaged,sandbox:debug,listen});
  }
  if (['init','env init','secrets init'].includes(command)) {
    end();
    const files = [join(root,'.env'),join(root,'.local/secrets.env'),defaultSigningKey(root)];
    if (!dry) await change(root,command,()=>initialize(root,command));
    return output({root,dry,files},[dry?'初始化预览':'实例  '+root,...files,'首次部署可运行 clct setup']);
  }
  if (command.startsWith('docs ') || command.startsWith('deps ')) {
    end();
    const docs = command.startsWith('docs ');
    if (docs === packaged) fail(docs?'文档命令在源码根目录运行。':'依赖检查适用于发布归档。');
    const result = script(docs?'scripts/docs/index.mjs':'packages/api-server/dist/release-runtime.mjs',
      command.endsWith(' check')?['--check']:[],root,300000);
    if (command === 'docs check') script('--test',['scripts/docs/index.test.mjs'],root);
    return output({command,ok:true},[result]);
  }
  if (!existsSync(join(root,'.env')) && command !== 'doctor') fail('缺少 .env。请先运行 clct init 或 pnpm run env:init。',1);
  if (command === 'doctor') { end(); return diagnose(root); }
  if (command === 'admin token') terminal();
  if (['status','health','service status','admin token'].includes(command)) {
    end();
    if (command === 'service status' && !json) console.error(serviceInstructions());
    if (!await status(root,command === 'admin token') && command === 'health') process.exitCode = 1;
    return;
  }
  if (command.startsWith('config ') || command === 'env check') {
    const config = new EnvironmentCommand(root,process.env);
    const {fields,revision} = config.snapshot(true);
    if (command === 'config show') {
      end();
      const list = fields.map(({key,policy,source,value})=>({key,policy,source,
        value:policy==='secret' || source==='external' ? null : value}));
      return output(list,list.map(field=>field.key+'  '+(field.value??'******')+'  '+field.source));
    }
    if (command === 'config set') {
      const apply = flag('--confirm');
      const key = args.shift(), value = args.shift();
      end();
      if (!key || value===undefined || !fields.some(field=>field.key===key && field.policy==='runtime'))
        fail('用法  clct config set 键 值 [--confirm]，仅限热更新项。');
      const draft = {revision,changes:{[key]:value},fill:false};
      const plan = config.preview(draft);
      if (apply) { terminal(); await change(root,command,()=>config.apply(draft,plan.target,'cli')); }
      return output({changes:plan.changes,applied:apply},[apply?'已写入，下次请求读取':'预览，未写入',
        ...plan.changes.map(item=>item.key+'  '+item.before+' 改为 '+item.after)]);
    }
    end();
    const report = config.test({revision,changes:{},fill:false},true);
    output(report,report.checks.map(item=>item.label+'  '+item.info));
    if (!report.valid) process.exitCode = 4;
    return;
  }
  if (command.startsWith('service ') || command === 'rollback') {
    confirmed(); end();
    requireNative(program,root);
    if (command==='service install') {
      if (settings(root).NODE_ENV!=='production') fail('请先在 clct setup 完成生产配置。');
      script('packages/api-server/dist/schema-cli.js',['check','--require-ready'],root);
    }
    const started = await change(root,command,()=>manage(command,program,root));
    if (started) {
      const deadline = Date.now()+30000;
      let services;
      do {
        services = await Promise.all([probe(root,'chat'),probe(root,'admin')]);
        if (services.every(item=>item.live)) break;
        await delay(500);
      } while (Date.now()<deadline);
      if (!await status(root,services[1]!.bootstrapAvailable))
        fail('服务未全部就绪。请核对数据库计划和服务日志，已就绪的入口仍可使用。',1);
    }
    return;
  }
  if (command.startsWith('run ')) {
    end();
    if (json) fail('前台服务使用自己的日志格式。');
    const name = command==='run serve'?'server':'admin-server';
    if (!packaged && root!==resolveInstanceRoot()) {
      const result = spawnSync(process.execPath,[process.argv[1]!,...command.split(' ')],{
        cwd:program,stdio:'inherit',env:{...process.env,CLOSECHAT_ROOT:root},
      });
      process.exitCode=result.status??1;
      return;
    }
    process.env.CLOSECHAT_ROOT = root;
    if (packaged) process.env.NODE_ENV ??= 'production';
    const entry = packaged ? join(dist,name+'.js') :
      join(program,'packages/api-server/src',name==='server'?'':'admin',name+'.ts');
    process.argv = [process.execPath,entry];
    return void await import(pathToFileURL(entry).href);
  }
  const mfa = command==='admin reset-mfa';
  const options:string[] = [];
  let write = false;
  if (mfa) {
    const reason = take('--reason');
    const name = args.shift();
    if (!name || name.startsWith('-')) fail('请提供管理账号的用户名。');
    options.push(name);
    if (reason) options.push('--reason='+reason);
    if (args.includes('--confirm')) { confirmed(); write=true; options.push('--confirm'); }
  } else {
    options.push(command.slice(3));
    if (command==='db sync') {
      const digest = take('--digest');
      if (!digest || !/^[a-f0-9]{64}$/.test(digest)) fail('先运行 clct db plan，审阅备份和 SQL 后提供 --digest=<sha256>。');
      confirmed(); write=true; options.push('--digest='+digest);
    }
  }
  end();
  const file = mfa ? 'reset-mfa-cli' : 'schema-cli';
  if (command==='db check') options.push('--require-ready');
  const execute = ()=>script(packaged?'packages/api-server/dist/'+file+'.js':
    'packages/api-server/src/'+(mfa?'admin/':'')+file+'.ts',options,root);
  const result = write ? await change(root,command,execute) : execute();
  output({command,ok:true,result:mfa?undefined:result},[mfa?write?'已撤销管理会话，请重新登记验证器。':'预演通过，未写入。':result]);
}

main().catch((error:unknown) => {
  const failure = error as NodeJS.ErrnoException & {exit?:number};
  if (failure.exit===130) { console.error('已取消，保留原有实例。'); return; }
  const code = failure.exit ?? (['EACCES','EPERM'].includes(failure.code??'') ? 3 : 1);
  const message = failure.exit ? failure.message : error instanceof EnvironmentError ?
    '配置校验失败  ' + Object.keys(error.fields??{}).join(' ') :
    failure.code==='EEXIST' ? '文件已存在，检查实例目录和安装锁。' :
    '无法完成命令。请检查目录、文件权限及实例配置。';
  console.error(json?JSON.stringify({code,message}):message);
  process.exitCode = code;
});
