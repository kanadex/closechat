import { spawnSync } from 'node:child_process';
import {
  accessSync, appendFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { serviceManager } from './native-services.ts';

const windows = process.platform === 'win32';
const cli = 'packages/api-server/dist/cli.js';
// sudo can preserve the caller's HOME. Keep system launchers and PATH in the effective account.
export const installHome = () => serviceManager.system && process.env.SUDO_USER ? userInfo().homedir : homedir();

export function launcher() {
  if (windows) return [
    '@echo off','setlocal DisableDelayedExpansion','set "base=%~dp0.."',
    'set /p "slot="<"%base%\\active" || exit /b 1',
    'set "CLOSECHAT_ROOT=%base%\\instance"',
    '"%base%\\versions\\%slot%\\runtime\\node.exe" "%base%\\versions\\%slot%\\packages\\api-server\\dist\\cli.js" %*',
    'exit /b %errorlevel%','',
  ].join('\r\n');
  return [
    '#!/bin/sh','set -eu','base=$(CDPATH= cd -P "$(dirname "$0")/.." && pwd)',
    'slot=$(cat "$base/active")','export CLOSECHAT_ROOT="$base/instance"',
    'exec "$base/versions/$slot/runtime/node" "$base/versions/$slot/'+cli+'" "$@"','',
  ].join('\n');
}

export const aliases = ['closechat','clct'] as const;
export const executable = (name:string)=>name+(windows?'.cmd':'');

// A piped installer cannot change the calling shell's PATH. A shared command
// must resolve the invoking account's registration, never the installer's home.
const dispatch = [
  '#!/bin/bash',
  'set -eu',
  'if ((EUID == 0)); then HOME=~root; fi',
  'record="$HOME/.closechat/managed-prefix"',
  'if [[ -f "$record" ]] && IFS= read -r base < "$record" && [[ "$base" = /* && -f "$base/path-registration.json" ]]; then',
  '  exec "$base/bin/${0##*/}" "$@"',
  'fi',
  'echo "当前账号未登记 CloseChat 命令。" >&2',
  'exit 1','',
].join('\n');

function isDispatch(file:string) {
  const stat=lstatSync(file,{throwIfNoEntry:false});
  return stat?.isFile() && stat.size===Buffer.byteLength(dispatch) && readFileSync(file,'utf8')===dispatch;
}

function registered(base:string) {
  const record=join(installHome(),'.closechat','managed-prefix');
  return existsSync(record) && resolve(readFileSync(record,'utf8').replace(/\r?\n$/,''))===base;
}

function sameCommand(found:string|undefined,file:string) {
  if (!found) return false;
  if (windows) return found.toLowerCase()===file.toLowerCase();
  if (found===file) return true;
  // The launcher uses cd -P. PATH can still name the same bin directory through /var.
  // Resolve only directories: a linked launcher in another bin would use a different base.
  try {
    const base=dirname(dirname(file));
    return realpathSync(dirname(found))===realpathSync(dirname(file)) ||
      !!isDispatch(found) && registered(base) && existsSync(join(base,'path-registration.json'));
  }
  catch { return false; }
}

export function commandPaths(base:string) {
  const bin=join(base,'bin');
  const dirs=(process.env.PATH??'').split(delimiter).filter(dir=>isAbsolute(dir));
  return aliases.map(name=>{
    const file=join(bin,executable(name));
    const names=windows ? ['.com','.exe','.bat','.cmd','.ps1'].map(ext=>name+ext) : [name];
    const found=dirs.flatMap(dir=>names.map(item=>join(dir,item))).find(path=>{
      if (windows) return existsSync(path);
      try { accessSync(path,constants.X_OK); return true; } catch { return false; }
    });
    const same=sameCommand(found,file);
    let intact=false;
    try {
      if (!windows) accessSync(file,constants.X_OK);
      intact=lstatSync(file).isFile() && readFileSync(file,'utf8')===launcher();
    } catch { /* Unavailable launcher. */ }
    return {name,file,found:found??null,intact,same};
  });
}

export function profilePath(content:string,bin:string,remove:boolean) {
  const value=exportPath(bin);
  const block='# CloseChat PATH\n'+value+'\n# End CloseChat PATH\n';
  if (remove) return content.replace(block,'');
  if (content.split(/\r?\n/).includes(value)) return content;
  return content+(content && !content.endsWith('\n')?'\n':'')+block;
}

const exportPath=(bin:string)=>"export PATH='"+bin.replaceAll("'","'\\''")+"'"+':"$PATH"';
const userBins=()=>[join(installHome(),'.local','bin'),join(installHome(),'bin')];
const systemBin='/usr/local/bin';

async function installDispatch(base:string,approveSudo:()=>Promise<boolean>) {
  if (!registered(base)) return;
  const paths=commandPaths(base);
  if (paths.every(item=>item.same) || paths.some(item=>item.found && !item.same)) return;
  const search=(process.env.PATH??'').split(delimiter);
  const missing=paths.filter(item=>!item.found).map(item=>item.name);
  const bins=serviceManager.system?[systemBin,...userBins()]:[...userBins(),systemBin];
  for (const dir of bins) {
    if (!search.includes(dir)) continue;
    let sudo=false;
    try {
      if (dir!==systemBin) mkdirSync(dir,{recursive:true,mode:0o755});
      if (missing.some(name=>lstatSync(join(dir,name),{throwIfNoEntry:false}))) continue;
      accessSync(dir,constants.W_OK);
    } catch {
      if (dir!==systemBin || serviceManager.system || !process.stdin.isTTY || !existsSync('/usr/bin/sudo')) continue;
      if (!await approveSudo()) return;
      sudo=true;
    }
    // Only constant command names and a home-independent script cross sudo.
    const args=['-c',[
      'set -euC','umask 022','cd "$1"','body=$2','shift 2',
      'for name in "$@"; do',
      '  [[ ! -e "$name" && ! -L "$name" ]] || exit 1',
      '  printf "%s" "$body" > "$name"',
      '  /bin/chmod 755 "$name"',
      'done',
    ].join('\n'),'closechat',dir,dispatch,...missing];
    const result=spawnSync(sudo?'/usr/bin/sudo':'/bin/bash',sudo?['/bin/bash',...args]:args,{stdio:'inherit'});
    if (result.status===0) return;
  }
}

function pathError(message:string):never {
  throw Object.assign(Error(message),{exit:1});
}

export async function writeCommandPath(base:string,remove:boolean,approveSudo:()=>Promise<boolean>) {
  const bin=join(base,'bin');
  const marker=join(base,'path-registration.json');
  const previous=existsSync(marker)?JSON.parse(readFileSync(marker,'utf8')):undefined;
  if (remove && !previous) return '没有由安装器添加的 PATH 记录。';
  if (windows) {
    const result=spawnSync(join(process.env.SystemRoot!,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',[
        "$ErrorActionPreference='Stop'",
        "$path=[Environment]::GetEnvironmentVariable('Path','User')",
        "$items=@($path -split ';')",
        remove ?
          "$list=[Collections.Generic.List[string]]::new([string[]]$items); if ($list.Remove($env:CLCT_BIN)) { [Environment]::SetEnvironmentVariable('Path',($list -join ';'),'User') }" :
          "if ($items -notcontains $env:CLCT_BIN) { [Environment]::SetEnvironmentVariable('Path',($env:CLCT_BIN+';'+$path),'User'); 'added' }",
      ].join(';')],{encoding:'utf8',windowsHide:true,env:{...process.env,CLCT_BIN:bin}});
    if (result.status!==0) pathError('无法更新当前用户 PATH。命令位于 '+bin);
    if (!remove && result.stdout.trim()==='added') writeFileSync(marker,'{}\n',{mode:0o600});
  } else {
    const profiles=['.zprofile','.bash_profile','.bash_login','.profile'];
    const home=installHome();
    const name=previous?.profile ?? (process.env.SHELL?.endsWith('/zsh')?'.zprofile':
      profiles.slice(1).find(file=>existsSync(join(home,file)))??'.profile');
    if (!profiles.includes(name)) pathError('请核对终端登录文件。');
    const profile=join(home,name);
    if (existsSync(profile) && !lstatSync(profile).isFile()) pathError('登录文件不是普通文件，命令位于 '+bin);
    const content=existsSync(profile)?readFileSync(profile,'utf8'):'';
    const changed=profilePath(content,bin,remove);
    if (content!==changed) {
      if (remove) writeFileSync(profile,changed);
      else {
        appendFileSync(profile,changed.slice(content.length),{mode:0o600});
        writeFileSync(marker,JSON.stringify({profile:name})+'\n',{mode:0o600});
      }
    } else if (remove && content.includes(bin)) pathError('登录文件中的 PATH 已改动，请先核对 '+profile);
    if (remove && registered(base)) {
      for (const dir of userBins()) for (const name of aliases) {
        const file=join(dir,name);
        if (isDispatch(file)) unlinkSync(file);
      }
    } else if (!remove && existsSync(marker)) await installDispatch(base,approveSudo);
  }
  if (remove) unlinkSync(marker);
  if (remove) return '已移除当前用户的命令路径，重新登录后生效。';
  if (windows) return '已登记 closechat 和 clct。命令目录  '+bin;
  if (commandPaths(base).every(item=>item.same && item.intact)) return '当前终端可直接使用 closechat 和 clct。';
  return '已登记登录路径。要在当前终端使用 closechat 和 clct，请运行\n  '+exportPath(bin);
}
