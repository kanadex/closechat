/*
 * Service definitions invoke the same installed command as a foreground run.
 * Keep registration scoped to the installing account and refuse to replace
 * another application's job. The OS owns supervision and stop signals.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { styleText } from 'node:util';
import { entryLines, heading } from '../log.ts';
import { localAdapters, primaryUrl } from '../listener.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
    else commands.push('sudo apt-get update','sudo apt-get install '+pkg,'sudo systemctl enable --now '+service);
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
    session?:{key:string;expires:number;renewed?:boolean;bin?:string|undefined},adapters=localAdapters()) {
  const stream=session?process.stderr:process.stdout;
  const title=(value:string)=>heading(value,stream);
  const cmd=sandbox?'pnpm cli':'clct';
  const command=(action:string,description:string)=>{
    const name=styleText('yellow',action,{stream});
    return '  '+cmd+' '+name+' '.repeat(17-action.length)+description;
  };
  const path=new URL(url).pathname;
  const preferred=primaryUrl(admin.host,admin.port,path,adapters);
  const lines=['',title('管理面板地址')];
  if (preferred && preferred!==url) {
    lines.push('  监听预览    '+preferred,'  本机配置    '+url);
  } else lines.push('  '+url);
  if (session) {
    const time=new Date(session.expires).toLocaleString('zh-CN',{hour12:false,dateStyle:'long',timeStyle:'medium'});
    lines.push('  在浏览器中打开本机地址，输入下方密钥。','',title('配置密钥'),'  '+session.key,
      '  有效期至 '+time+'，保存配置后失效。');
  } else {
    lines.push('  预览地址，尚未启动。','',title('配置密钥'),'  管理面板启动后显示。');
  }
  if (session && !sandbox) lines.push('',title('从自己的电脑打开面板'),
    '  在自己的电脑上运行，替换 SSH 用户名和服务器地址。',
    '  ssh -N -L 127.0.0.1:'+admin.port+':127.0.0.1:'+admin.port+' operator@host.example.org',
    '  保持连接，在浏览器打开 '+url+'，保存后按 Ctrl+C 断开。');
  lines.push(
    ...entryLines({name:'admin',...admin,path,state:sandbox?'试装预览':'正式服务尚未启动'},stream,adapters),
    ...entryLines({name:'chat',...chat,path:'/',state:sandbox?'试装预览':'等待数据库配置'},stream,adapters),
    '',title('服务状态'),
    '  '+(session?'管理面板已在本机启动，可以关闭终端。':'管理面板尚未启动。'),
    '  '+(sandbox?'试装只保存测试配置，保存后面板自动关闭。':'保存配置后，运行 clct setup --finish 启动服务。'),
    '',title(sandbox?'试装管理命令':'CloseChat 管理命令'),
    command('status','查看服务状态'),command('doctor','检查运行环境'),
    command('setup','重新获取配置密钥，无需重装'),command('setup --listen','设置监听范围和端口'),
    command('setup --stop','结束配置并撤销密钥'));
  if (sandbox) lines.push('  运行 pnpm cli 进入试装命令行，可直接使用 clct 或 closechat。');
  else lines.push(command('setup --finish','查看建表计划并启动服务'),'  也可以使用完整命令名 closechat。');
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

export function serviceInstructions(os=process.platform) {
  if (os==='win32') return 'Get-ScheduledTask -TaskName CloseChat-*\nStart-ScheduledTask -TaskName CloseChat-admin\nStop-ScheduledTask -TaskName CloseChat-admin';
  if (os==='darwin') return 'launchctl print gui/$(id -u)/org.closechat.admin\nlaunchctl kickstart -k gui/$(id -u)/org.closechat.admin';
  return 'systemctl --user status closechat-chat closechat-admin\nsystemctl --user restart closechat-admin\njournalctl --user -u closechat-chat -u closechat-admin';
}

export function definition(base:string,role:Role,os=process.platform) {
  const entry=join(base,'bin','clct');
  const action=role==='chat'?'serve':'admin';
  const name='closechat-'+role;
  if (os==='darwin') {
    const xml=(text:string)=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const label = 'org.closechat.'+role;
    const log = xml(join(base,role+'.log'));
    return {
      name:label, file:join(homedir(),'Library','LaunchAgents',label+'.plist'),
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
  return {name,file:join(process.env.XDG_CONFIG_HOME||join(homedir(),'.config'),'systemd','user',name+'.service'),
    body:[
      '[Unit]','Description=CloseChat '+role,...(role==='admin'?['After=closechat-chat.service']:[]),
      'StartLimitIntervalSec=60','StartLimitBurst=5','','[Service]','Type=simple',
      'ExecStart="'+escape(entry)+'" run '+action,'Restart=on-failure','RestartSec=5','UMask=0077',
      'NoNewPrivileges=true','TimeoutStopSec=45','','[Install]','WantedBy=default.target','',
    ].join('\n')};
}

function run(command:string,args:string[],env:NodeJS.ProcessEnv=process.env) {
  const result=spawnSync(command,args,{env,encoding:'utf8',windowsHide:true,timeout:90000});
  if (result.status!==0) failed('服务管理器执行失败  '+command+'\n'+serviceInstructions()+
    '\n请核对当前用户的登录会话与服务权限。可以用 clct run serve 和 clct run admin 分别在前台启动。');
}

function windowsTasks(base:string,remove:boolean) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
    '$marker = "CloseChat $env:CLCT_INSTALL"',
    "foreach ($role in 'chat','admin') {",
    '  $old = Get-ScheduledTask -TaskPath "\\" -TaskName "CloseChat-$role" -ErrorAction SilentlyContinue',
    "  if ($old -and $old.Description -ne $marker) { throw 'Task name in use' }",
    '}',
    "foreach ($role in 'chat','admin') {",
    '  $name = "CloseChat-$role"',
    '  if (Get-ScheduledTask -TaskName $name -TaskPath "\\" -ErrorAction SilentlyContinue) {',
    '    Stop-ScheduledTask -TaskName $name -TaskPath "\\"',
    '    Unregister-ScheduledTask -TaskName $name -TaskPath "\\" -Confirm:$false',
    '  }',
    ...(remove ? [] : [
      "  $target = if ($role -eq 'chat') { 'serve' } else { 'admin' }",
      "  $arg = '/d /s /c \"\"' + $env:CLCT_INSTALL + '\\bin\\clct.cmd\" run ' + $target + '\"'",
      "  $action = New-ScheduledTaskAction -Execute $env:ComSpec -Argument $arg -WorkingDirectory $env:CLCT_INSTALL",
      '  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
      '  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
      '  $settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
      '  Register-ScheduledTask -TaskName $name -Description $marker -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null',
      '  Start-ScheduledTask -TaskName $name',
    ]),'}',
  ].join('\n');
  run('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{...process.env,CLCT_INSTALL:base});
}

export function registerServices(base:string,remove:boolean) {
  if (process.platform==='win32') windowsTasks(base,remove);
  else {
    const mac=process.platform==='darwin';
    const jobs=roles.map(role=>definition(base,role));
    const domain='gui/'+process.getuid!();
    for (const job of jobs) {
      if (existsSync(job.file) && readFileSync(job.file,'utf8')!==job.body)
        failed('服务定义已有其他内容，请核对 '+job.file);
    }
    for (const job of remove?jobs.reverse():jobs) {
      if (remove) {
        if (!existsSync(job.file)) continue;
        if (mac) run('launchctl',['bootout',domain,job.file]);
        else run('systemctl',['--user','disable','--now',job.name]);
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
      run('systemctl',['--user','daemon-reload']);
      if (!remove) run('systemctl',['--user','enable','--now',...jobs.map(job=>job.name)]);
    }
  }
  console.error(remove?'已移除用户服务，实例数据保留。':serviceInstructions());
  return !remove;
}
