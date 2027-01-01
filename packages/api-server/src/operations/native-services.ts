/*
 * Service definitions invoke the same installed command as a foreground run.
 * Installation, setup and maintenance must address the same service manager.
 * The OS owns supervision and stop signals.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { styleText } from 'node:util';
import { entryLines, heading, localDeadline } from '../log.ts';
import { localAdapters, primaryUrl } from '../listener.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ManagedService, ServiceRole } from './maintenance.ts';

type LocalService = 'MySQL'|'Redis';
export type Listener = {host?:string; port:number; process:string; pid?:number};

function endpoint(value='') {
  const colon=value.lastIndexOf(':');
  return {host:value.slice(0,colon).replace(/^\[|\]$/g,''),port:Number(value.slice(colon+1))};
}

export function listeners(os:NodeJS.Platform,table:string,processes=''):Listener[] {
  const result:Listener[]=[];
  const names=new Map<string,string>();
  for (const line of processes.split(/\r?\n/)) {
    const match=/^"([^"]+)","(\d+)"/.exec(line);
    if (match) names.set(match[2]!,match[1]!);
  }
  for (const line of table.split(/\r?\n/)) {
    const fields=line.trim().split(/\s+/);
    if (os==='win32') {
      if (fields[0]!=='TCP' || fields[3]!=='LISTENING') continue;
      result.push({...endpoint(fields[1]),process:names.get(fields[4]!)??'',pid:Number(fields[4])});
    } else if (fields[0]==='LISTEN') {
      result.push({...endpoint(fields[3]),pid:Number(/pid=(\d+)/.exec(line)?.[1]),process:/users:\(\("([^"]+)"/.exec(line)?.[1]??''});
    } else if (line.endsWith('(LISTEN)')) {
      result.push({...endpoint(fields.at(-2)),process:fields[0]??'',pid:Number(fields[1])});
    }
  }
  return result;
}

function inspect(command:string, ...args:string[]) {
  const result=spawnSync(command,args,{encoding:'utf8',windowsHide:true,timeout:8000,maxBuffer:4*1024*1024});
  return result.status===0 ? result.stdout : undefined;
}

export function localListeners(withNames=true) {
  if (process.platform==='win32') {
    const system=join(process.env.SystemRoot!,'System32');
    const table=inspect(join(system,'netstat.exe'),'-ano');
    if (table===undefined) return;
    if (!withNames) return listeners('win32',table);
    const names=inspect(join(system,'WindowsPowerShell','v1.0','powershell.exe'),'-NoProfile','-NonInteractive','-Command',
      "Get-Process -Name mysqld,redis-server,valkey-server,wslrelay -ErrorAction SilentlyContinue | Select-Object ProcessName,Id | ConvertTo-Csv -NoTypeInformation; exit 0")
      ?? inspect(join(system,'tasklist.exe'),'/FO','CSV','/NH');
    return listeners('win32',table,names);
  }
  const table=inspect('ss','-H','-lntp')??inspect('lsof','-nP','-iTCP','-sTCP:LISTEN');
  if (table!==undefined) return listeners(process.platform,table);
}

export function prerequisite(name:LocalService, host:string, port:number, table:Listener[]|undefined,os=process.platform) {
  const mysql=name==='MySQL';
  const pattern=mysql?/^mysqld(?:\.exe)?$/i:/^(?:redis-ser|redis-server|valkey-server)(?:\.exe)?$/i;
  const address=(host.includes(':')?'['+host+']':host)+':'+port;
  const service=mysql?'mysql':'redis-server';
  const pkg=mysql?'mysql-server':'redis-server';
  const brew=mysql?'mysql@8.4':'redis';
  const local=['localhost','127.0.0.1','::1'].includes(host);
  const items=table?.filter(row=>row.port===port)??[];
  const detected=items.some(row=>pattern.test(row.process));
  const other=table?.find(row=>pattern.test(row.process) && row.port!==port);
  const state=!local?'external':!table?'unknown':detected?'listening':
    items.some(item=>/^wslrelay(?:\.exe)?$/i.test(item.process))?'forwarded':
    items.length?'occupied':other?'otherPort':'absent';
  const status={
    external:'外部服务，未连接',unknown:'无法读取系统监听表',listening:'已检测到服务监听',
    forwarded:'WSL 正在转发，请在子系统确认服务',occupied:'端口已监听，服务身份待确认',
    otherPort:'检测到其他端口 '+other?.port,absent:'未检测到监听',
  }[state];
  const commands:string[]=[];
  if (local && !detected && !items.length && !other) {
    if (os==='win32') commands.push(
      'wsl -d Ubuntu -- sudo apt-get update',
      'wsl -d Ubuntu -- sudo apt-get install '+pkg,
      'wsl -d Ubuntu -- sudo service '+service+' start');
    else if (os==='darwin') commands.push('brew install '+brew,'brew services start '+brew);
    else {
      const prefix=serviceManager.system?'':'sudo ';
      commands.push(prefix+'apt-get update',prefix+'apt-get install '+pkg,prefix+'systemctl enable --now '+service);
    }
  }
  if (local && os==='win32' && state==='forwarded') commands.push('wsl -- service '+service+' status');
  if (local) commands.push(os==='win32'?'Test-NetConnection '+host+' -Port '+port:
    os==='darwin'?'brew services info '+brew:'systemctl status '+service);
  return {name,address,state,status,detected,commands};
}

export function prerequisites(env:NodeJS.ProcessEnv,table=localListeners()) {
  const redis=new URL(env.CLOSECHAT_REDIS_URL!);
  return [
    prerequisite('MySQL',env.CLOSECHAT_DB_MYSQL_HOST!,Number(env.CLOSECHAT_DB_MYSQL_PORT),table),
    prerequisite('Redis',redis.hostname.replace(/^\[|\]$/g,''),Number(redis.port||6379),table),
  ];
}

export function progress(message:string,level:'info'|'ok'|'warn'='info') {
  const time=new Date().toTimeString().slice(0,8);
  const color={info:'cyan',ok:'green',warn:'yellow'} as const;
  console.error('['+time+'] [CloseChat] '+styleText(color[level],message,{stream:process.stderr}));
}

type ListenerConfig = {host:string;port:number};

// The two words share a baseline on wide terminals. Only the ASCII letterforms
// are split on narrow displays. The tagline occupies 28 terminal cells.
const closeLetters = String.raw`   ________
  / ____/ /___  ________
 / /   / / __ \/ ___/ _ \
/ /___/ / /_/ (__  )  __/
\____/_/\____/____/\___/`.split('\n');
const chatLetters = String.raw`   ________          __
  / ____/ /_  ____ _/ /_
 / /   / __ \/ __ '/ __/
/ /___/ / / / /_/ / /_
\____/_/ /_/\__,_/\__/`.split('\n');
const motto = '-你 的 对 话　　由 你 托 管-';

export function installationPage(columns:number, rows:number, interactive:boolean, stream=process.stderr) {
  if (!interactive) return '';
  const width = columns || 80;
  const single = width >= 51;
  const block = single ? 50 : width>=29 ? 28 : Math.min(width-1,25);
  const center = (value:string,cells:number)=>' '.repeat(Math.max(0,Math.floor((block-cells)/2)))+value;
  const accent = (line:string)=>styleText('cyan',line,{stream});
  const wordmark = single
    ? closeLetters.map((line,i)=>line.padEnd(26)+accent(chatLetters[i]!))
    : width>=26
      ? [...closeLetters.map(line=>center(line,25)),...chatLetters.map(line=>center(accent(line),24))]
      : [center('CloseChat',9)];
  const tagline = width>=29 ? [center(motto,28)] : motto.split('　　').map(line=>center(line,12));
  // Advance the viewport without erasing the scrollback or changing terminal modes.
  const page = rows>1 ? '\n'.repeat(rows)+'\x1b[H' : '\n';
  return page+[...wordmark,'',...tagline,''].join('\n');
}

export function setupResult(url:string, admin:ListenerConfig, chat:ListenerConfig, sandbox:boolean,
    session?:{key:string;expires:number;renewed?:boolean;bin?:string|undefined;live?:boolean;managed?:boolean},adapters=localAdapters()) {
  const stream=session?process.stderr:process.stdout;
  const title=(value:string)=>heading(value,stream);
  const live=session?.live;
  const cmd=sandbox && !live?'pnpm cli':'clct';
  const command=(action:string,description:string)=>{
    const name=styleText('yellow',action,{stream});
    return '  '+cmd+' '+name+' '.repeat(17-action.length)+description;
  };
  const {pathname:path,hostname}=new URL(url);
  const preferred=primaryUrl(admin.host,admin.port,path,adapters);
  const lines=['',title('管理面板地址')];
  if (preferred && preferred!==url) {
    lines.push('  '+preferred,'  本机    '+url);
  } else lines.push('  '+url);
  if (session) {
    const time=localDeadline(session.expires);
    lines.push('  在浏览器中打开，输入下方密钥。','',title('配置密钥'),'  '+session.key,
      '  有效期至 '+time+'，保存配置后失效。');
  } else {
    lines.push('  预览地址，尚未启动。','',title('配置密钥'),'  管理面板启动后显示。');
  }
  if (session && !sandbox && (hostname==='127.0.0.1' || hostname==='[::1]')) lines.push('',title('从自己的电脑打开面板'),
    '  在自己的电脑上运行，替换 SSH 用户名和服务器地址。',
    '  ssh -N -L '+hostname+':'+admin.port+':'+hostname+':'+admin.port+' operator@host.example.org',
    '  保持连接，在浏览器打开 '+url+'，保存后按 Ctrl+C 断开。');
  const pending=live || session?.managed?'同步后启动':sandbox?'试装预览':undefined;
  lines.push(
    ...entryLines({name:'admin',...admin,path,state:session?'正在配置':'尚未启动'},stream,adapters),
    ...entryLines({name:'chat',...chat,path:'/',state:pending??'等待数据库配置'},stream,adapters),
    '',title('服务状态'));
  if (live) lines.push('  在面板核对计划并同步数据库，两项服务会自动启动。',
    '  根管理员初始化令牌会显示在这里。退出终端将清理本次实例和数据。');
  else lines.push('  '+(session?'管理面板已启动，可以关闭终端。':'管理面板尚未启动。'),
    '  '+(sandbox?'试装只保存测试配置，保存后面板自动关闭。':session?.managed
      ? '确认同步并保存后，自动注册并启动聊天和管理服务。运行 clct admin token 获取根管理员初始化令牌。'
      : '请在面板核对数据库并保存，按页面提示启动服务。'));
  lines.push('',title(live?'服务启动后可用的命令':sandbox?'试装管理命令':'CloseChat 管理命令'),
    command('status','查看服务状态'),command('doctor','检查运行环境'));
  if (live) lines.push(command('health','检查聊天和管理服务'));
  else lines.push(command('setup','重新获取配置密钥，无需重装'),command('setup --listen','设置监听范围和端口'),
    command('setup --stop','结束配置并撤销密钥'));
  if (!sandbox) lines.push(command('setup --finish','仅保存配置后，继续检查数据库并启动服务'));
  if (!sandbox || live) lines.push(command('admin token','管理服务启动后，查看根管理员初始化令牌'),
    '  也可以使用完整命令名 closechat。');
  else lines.push('  运行 pnpm cli 进入试装命令行，可直接使用 clct 或 closechat。');
  if (session?.bin) lines.push('  当前终端可直接调用 '+session.bin);
  if (session && !sandbox) lines.push('','请为聊天和管理面板分别配置 HTTPS 地址。');
  if (session) lines.push('',styleText('green',session.renewed?'配置密钥已更新。':'安装完成，祝你使用愉快！',{stream}));
  return lines.join('\n');
}

const roles=['chat','admin'] as const;
type Role = typeof roles[number];

function failed(message:string):never {
  throw Object.assign(Error(message),{exit:1});
}

export function managerFor(os=process.platform,uid=process.geteuid?.()) {
  const system=os!=='win32' && uid===0;
  const scope=system?' 系统服务':' 用户服务';
  const common={os,uid,system,flags:[] as string[],directory:'',domain:''};
  if (os==='win32') return {...common,name:'任务计划程序'};
  if (os==='darwin') return {
    ...common,name:'launchd'+scope,domain:system?'system':'gui/'+uid,
    directory:system?'/Library/LaunchDaemons':join(homedir(),'Library','LaunchAgents'),
  };
  return {
    ...common,name:'systemd'+scope,flags:system?[]:['--user'],
    directory:system?'/etc/systemd/system':join(process.env.XDG_CONFIG_HOME||join(homedir(),'.config'),'systemd','user'),
  };
}

export const serviceManager=managerFor();

export function serviceInstructions(manager=serviceManager) {
  if (manager.os==='win32') return 'Get-ScheduledTask -TaskName CloseChat-*\nStart-ScheduledTask -TaskName CloseChat-admin\nStop-ScheduledTask -TaskName CloseChat-admin';
  if (manager.os==='darwin') {
    const target=manager.domain+'/org.closechat.admin';
    return 'launchctl print '+target+'\nlaunchctl kickstart -k '+target;
  }
  const control=['systemctl',...manager.flags].join(' ');
  const logs=['journalctl',...manager.flags].join(' ');
  return [control+' status closechat-chat closechat-admin',control+' restart closechat-admin',
    logs+' -u closechat-chat -u closechat-admin'].join('\n');
}

export function definition(base:string,role:Role,manager=serviceManager) {
  const entry=join(base,'bin','clct');
  const action=role==='chat'?'serve':'admin';
  const name='closechat-'+role;
  if (manager.os==='darwin') {
    const xml=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const label = 'org.closechat.'+role;
    const log = xml(join(base,role+'.log'));
    return {
      name:label, file:join(manager.directory,label+'.plist'),
      body:[
        '<?xml version="1.0" encoding="UTF-8"?>','<plist version="1.0"><dict>',
        '<key>Label</key><string>'+label+'</string>',
        '<key>ProgramArguments</key><array><string>'+xml(entry)+'</string><string>run</string><string>'+action+'</string></array>',
        '<key>RunAtLoad</key><true/>','<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
        '<key>ThrottleInterval</key><integer>10</integer>',
        '<key>StandardOutPath</key><string>'+log+'</string>',
        '<key>StandardErrorPath</key><string>'+log+'</string>','</dict></plist>','',
      ].join('\n'),
    };
  }
  const escape = (value:string)=>value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$','$$$$');
  return {name,file:join(manager.directory,name+'.service'),
    body:[
      '[Unit]','Description=CloseChat '+role,...(role==='admin'?['After=closechat-chat.service']:[]),
      'StartLimitIntervalSec=60','StartLimitBurst=5','','[Service]','Type=simple',
      'ExecStart="'+escape(entry)+'" run '+action,'Restart=on-failure','RestartSec=5','UMask=0077',
      'NoNewPrivileges=true','TimeoutStopSec=45','','[Install]',manager.system?'WantedBy=multi-user.target':'WantedBy=default.target','',
    ].join('\n')};
}

// A detached child can still belong to the SSH session's cgroup. Run the
// interactive setup in its own scope so the panel can outlive that session.
export function setupScope(node:string,entry:string,listen:boolean,manager=serviceManager) {
  return [...manager.flags,'--scope','--quiet','--collect',node,entry,'setup',...(listen?['--listen']:[])];
}

export function prepareSystemd(manager=serviceManager) {
  const check=(command:string,args:string[])=>spawnSync(command,args,{encoding:'utf8',timeout:10000});
  if (check('systemctl',[...manager.flags,'show','--property=Version']).status!==0 ||
      check('systemd-run',['--version']).status!==0)
    failed(manager.system?'无法连接 systemd 系统服务。请核对 systemd 和 systemd-run 是否可用。':
      '无法连接 systemd 用户服务。请用安装账号直接登录启用了 systemd 的主机。');
  if (manager.system) return;
  const uid=String(manager.uid);
  const persistent=()=>{
    const result=check('loginctl',['show-user',uid,'--property=Linger','--value']);
    return result.status===0 && result.stdout.trim()==='yes';
  };
  if (persistent()) return;
  const enable=spawnSync('loginctl',['enable-linger',uid],{stdio:'inherit'});
  if (enable.status!==0 || !persistent())
    failed('当前账号不能在退出登录后保留用户服务。请由管理员为安装账号启用 loginctl enable-linger。');
}

function run(command:string,args:string[],env:NodeJS.ProcessEnv=process.env) {
  const result=spawnSync(command,args,{env,encoding:'utf8',windowsHide:true,timeout:90000});
  if (result.status!==0) failed('服务管理器执行失败  '+command+'\n'+serviceInstructions()+
    '\n请核对服务管理器状态与权限。可以用 clct run serve 和 clct run admin 分别在前台启动。');
  return result.stdout.trim();
}

const taskCommand=[
  "  $target = if ($role -eq 'chat') { 'serve' } else { 'admin' }",
  "  $arg = '/d /s /c \"\"' + $env:CLCT_INSTALL + '\\bin\\clct.cmd\" run ' + $target + '\"'",
  "  $shell = Join-Path $PSHOME 'powershell.exe'",
  "  $hidden = '-NoProfile -NonInteractive -WindowStyle Hidden -Command \"& .\\bin\\clct.cmd run ' + $target + '; exit $LASTEXITCODE\"'",
  '  $owned = { param($job)',
  '    $action = $job.Actions[0]',
  '    $legacy = $action.Execute -eq $env:ComSpec -and $action.Arguments -eq $arg',
  '    $current = $action.Execute -eq $shell -and $action.Arguments -eq $hidden -and $action.WorkingDirectory -eq $env:CLCT_INSTALL',
  '    $job.Description -eq "CloseChat $env:CLCT_INSTALL" -and $job.Actions.Count -eq 1 -and ($legacy -or $current)',
  '  }',
];

export function taskRegistration(remove:boolean) {
  return [
    "$ErrorActionPreference = 'Stop'",
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
    '$marker = "CloseChat $env:CLCT_INSTALL"',
    "foreach ($role in 'chat','admin') {",
    '  $old = Get-ScheduledTask -TaskPath "\\" -TaskName "CloseChat-$role" -ErrorAction SilentlyContinue',
    ...taskCommand,
    "  if ($old -and !(& $owned $old)) { throw 'Task name in use' }",
    '}',
    "foreach ($role in 'chat','admin') {",
    '  $name = "CloseChat-$role"',
    '  if (Get-ScheduledTask -TaskName $name -TaskPath "\\" -ErrorAction SilentlyContinue) {',
    '    Stop-ScheduledTask -TaskName $name -TaskPath "\\"',
    '    Unregister-ScheduledTask -TaskName $name -TaskPath "\\" -Confirm:$false',
    '  }',
    ...(remove ? [] : [
      ...taskCommand,
      "  $action = New-ScheduledTaskAction -Execute $shell -Argument $hidden -WorkingDirectory $env:CLCT_INSTALL",
      '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
      '  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
      '  $settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
      '  Register-ScheduledTask -TaskName $name -Description $marker -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null',
      '  Start-ScheduledTask -TaskName $name',
    ]),'}',
  ].join('\n');
}

function windowsTasks(base:string,remove:boolean) {
  run('powershell.exe',['-NoProfile','-NonInteractive','-Command',taskRegistration(remove)],{...process.env,CLCT_INSTALL:base});
}

// A port or a familiar job name alone is never authority to stop a process.
function taskOperation(base:string,role:Role,action:'inspect'|'start'|'stop') {
  const script=[
    "$ErrorActionPreference = 'Stop'",
    '$role = $env:CLCT_ROLE',
    ...taskCommand,
    '$job = Get-ScheduledTask -TaskPath "\\" -TaskName "CloseChat-$role" -ErrorAction SilentlyContinue',
    action==='inspect'?'if (!$job) { return }':"if (!$job) { throw 'Missing task' }",
    'if (!(& $owned $job)) { throw "Task mismatch" }',
    action==='inspect' ? 'if ($job.State -eq "Running") { "running" } elseif ($job.State -eq "Queued") { throw "Busy" }' :
      action==='start' ? 'if ($job.State -ne "Running") { $job | Start-ScheduledTask }' :
      'if ($job.State -eq "Running") { $job | Stop-ScheduledTask }',
  ].join('\n');
  return run('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
    {...process.env,CLCT_INSTALL:base,CLCT_ROLE:role})==='running';
}

export function runningServices(base:string,probe:(role:ServiceRole)=>Promise<{live:boolean;pid:unknown}>,manager=serviceManager) {
  const running:ManagedService[]=[];
  for (const role of roles) {
    if (manager.os==='win32') {
      if (taskOperation(base,role,'inspect')) running.push({
        role,
        stop:()=>{ taskOperation(base,role,'stop'); },
        start:()=>{ taskOperation(base,role,'start'); },
        healthy:async()=>(await probe(role)).live && taskOperation(base,role,'inspect'),
      });
      continue;
    }
    const job=definition(base,role,manager);
    if (!existsSync(job.file)) continue;
    const mismatch=()=>failed('服务定义与安装目录不符，未操作 '+job.name+'。请核对 '+job.file);
    const owned=()=>{
      if (readFileSync(job.file,'utf8')!==job.body) mismatch();
    };
    if (manager.os==='darwin') {
      const {domain}=manager;
      const state=()=>{
        owned();
        const result=spawnSync('launchctl',['print',domain+'/'+job.name],{encoding:'utf8',timeout:10000});
        if (result.error) throw result.error;
        if (result.status!==0) return;
        const path=result.stdout.match(/^\s*path = (.+)$/m)?.[1];
        if (path!==job.file) mismatch();
        return Number(result.stdout.match(/^\s*pid = (\d+)/m)?.[1]??0);
      };
      if (state()) running.push({
        role,stop:()=>{ if (state()!==undefined) run('launchctl',['bootout',domain,job.file]); },
        start:()=>{ if (state()===undefined) run('launchctl',['bootstrap',domain,job.file]); },
        healthy:async()=>{
          const {live,pid}=await probe(role);
          return live && pid===state();
        },
      });
    } else {
      const state=()=>{
        owned();
        const raw=run('systemctl',[...manager.flags,'show',job.name,'--property=FragmentPath,ActiveState,MainPID,NeedDaemonReload,DropInPaths']);
        const fields=Object.fromEntries(raw.split('\n').map(line=>[line.split('=')[0],line.slice(line.indexOf('=')+1)]));
        if (fields.FragmentPath!==job.file || fields.DropInPaths || fields.NeedDaemonReload==='yes') mismatch();
        if (fields.ActiveState==='inactive' || fields.ActiveState==='failed') return 0;
        if (fields.ActiveState!=='active' || !(Number(fields.MainPID)>0)) failed(job.name+' 状态变化中，请稍后重试。');
        return Number(fields.MainPID);
      };
      if (state()) running.push({
        role,stop:()=>{ if (state()) run('systemctl',[...manager.flags,'stop',job.name]); },
        start:()=>{ if (!state()) run('systemctl',[...manager.flags,'start',job.name]); },
        healthy:async()=>{
          const {live,pid}=await probe(role);
          return live && pid===state();
        },
      });
    }
  }
  return running;
}

export function registerServices(base:string,remove:boolean,manager=serviceManager) {
  if (manager.os==='win32') windowsTasks(base,remove);
  else {
    const mac=manager.os==='darwin';
    const jobs=roles.map(role=>definition(base,role,manager));
    const {domain,flags}=manager;
    for (const job of jobs) {
      if (existsSync(job.file) && readFileSync(job.file,'utf8')!==job.body)
        failed('服务定义已有其他内容，请核对 '+job.file);
    }
    for (const job of remove?jobs.reverse():jobs) {
      if (remove) {
        if (!existsSync(job.file)) continue;
        if (mac) run('launchctl',['bootout',domain,job.file]);
        else run('systemctl',[...flags,'disable','--now',job.name]);
        unlinkSync(job.file);
      } else {
        if (!existsSync(job.file)) {
          mkdirSync(join(job.file,'..'),{recursive:true});
          writeFileSync(job.file,job.body,{mode:0o600,flag:'wx'});
        }
        if (mac) {
          const loaded=spawnSync('launchctl',['print',domain+'/'+job.name],{stdio:'ignore'}).status===0;
          if (!loaded) run('launchctl',['bootstrap',domain,job.file]);
          else run('launchctl',['kickstart',domain+'/'+job.name]);
        }
      }
    }
    if (!mac) {
      run('systemctl',[...flags,'daemon-reload']);
      if (!remove) run('systemctl',[...flags,'enable','--now',...jobs.map(job=>job.name)]);
    }
  }
  console.error(remove?'已移除服务，实例数据保留。':serviceInstructions(manager));
  return !remove;
}
