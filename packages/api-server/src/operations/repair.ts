import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { windowsShell } from '../../../../scripts/build/installer-command.ts';
import { isReleaseVersion, releaseArchive, type BuildInfo } from '../../../../scripts/build/revision.ts';

interface RepairSource {
  platform:string;
  build:BuildInfo;
  digest:string;
  origin:string;
  mirror?:string | undefined;
  meter:string;
}

// Use the receipt from the original installation, even if a release was later re-uploaded.
export async function recoverArchive(work:string,{platform,build,digest,origin,mirror,meter}:RepairSource) {
  if (!isReleaseVersion(build.version) || !/^[a-f0-9]{64}$/.test(digest)) throw Error('请核对原版本和归档摘要。');
  const name=releaseArchive(platform,build.version);
  const file=join(work,name);
  const flags=['-q','--proto','=https','--proto-redir','=https','--retry','2','--connect-timeout','12',
    '--speed-limit','256','--speed-time','40','--max-time','7200','-fL'];
  if (process.env.CLCT_CA_FILE) flags.push('--cacert',process.env.CLCT_CA_FILE);
  for (const base of new Set([mirror,origin])) {
    if (!base) continue;
    const url=base.replace(/\/+$/,'')+'/v'+build.version+'/'+name;
    const child=spawn(process.execPath,[meter,file,'0',url,...flags],{stdio:'inherit',windowsHide:true});
    const [code]=await once(child,'close');
    if (code===0) break;
    if (code===null || code>=128) throw Error('已取消修复。');
    if (base===origin) throw Error('无法下载原版发行包，已保留当前实例。请核对下载源或使用备份归档。');
    console.error('镜像下载失败，正在尝试发行源。');
  }
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex')!==digest) throw Error('发行包与原安装记录的 SHA-256 不符，未切换版本。');

  const program=unpackArchive(work,name,platform);
  const {clctBuild:source,clctPlatform}=JSON.parse(readFileSync(join(program,'package.json'),'utf8'));
  if (clctPlatform!==platform || source?.version!==build.version || source.commit!==build.commit || source.display!==build.display)
    throw Error('原版发行包与当前平台或构建不符，未切换版本。');
  return program;
}

// Relative paths avoid the Windows tar code-page conversion of the temporary directory.
export function unpackArchive(work:string,name:string,platform:string) {
  const program=join(work,'app');
  mkdirSync(program);
  const windows=platform==='windows';
  const tar=windows ? join(process.env.SystemRoot!,'System32','tar.exe') : 'tar';
  const result=windows && !existsSync(tar)
    ? spawnSync(windowsShell(),['-NoProfile','-Command',
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; "+
        '[IO.Compression.ZipFile]::ExtractToDirectory($env:CLCT_ZIP,$env:CLCT_DEST)'],
        {env:{...process.env,CLCT_ZIP:join(work,name),CLCT_DEST:program},windowsHide:true})
    : spawnSync(tar,['-xf',name,'-C','app'],{cwd:work,windowsHide:true});
  if (result.status!==0) throw Error('发行包解压失败，未切换版本。');
  return program;
}
