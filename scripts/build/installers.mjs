/*
 * Bind the bootstrap scripts to this build's exact bytes. The single-archive
 * variant exercises the same renderer on each runner before artifact upload.
 */
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { isReleaseVersion } from './revision.ts';

const manifest = JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
const {version} = manifest;
const repo = process.env.GITHUB_REPOSITORY ?? 'kanadex/closechat';
export const node = '22.22.2';
export const nodeDistribution = 'https://nodejs.org/dist';
// Pin the official SHASUMS256.txt entries alongside the runtime version.
// Neither a mirror nor an installation host supplies the expected digest.
const runtimeFiles = `db4b275b83736df67533529a18cc55de2549a8329ace6c7bcc68f8d22d3c9000  node-v22.22.2-darwin-arm64.tar.gz
 12a6abb9c2902cf48a21120da13f87fde1ed1b71a13330712949e8db818708ba  node-v22.22.2-darwin-x64.tar.gz
 b2f3a96f31486bfc365192ad65ced14833ad2a3c2e1bcefec4846902f264fa28  node-v22.22.2-linux-arm64.tar.gz
 978978a635eef872fa68beae09f0aad0bbbae6757e444da80b570964a97e62a3  node-v22.22.2-linux-x64.tar.gz
 380d375cf650c5a7f2ef3ce29ac6ea9a1c9d2ec8ea8e8391e1a34fd543886ab3  node-v22.22.2-win-arm64.zip
 7c93e9d92bf68c07182b471aa187e35ee6cd08ef0f24ab060dfff605fcc1c57c  node-v22.22.2-win-x64.zip`.split('\n').map(row=>row.trim());
const platforms = ['linux','macos','windows'];
const checksum = file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const name = platform=>'closechat-'+version+'-'+platform+(platform==='windows'?'.zip':'.tar.gz');

// Origins are inserted into executable shell and PowerShell source.
function mirrorUrl(value) {
  if (!value) return '';
  if (!/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[a-zA-Z0-9._~/-]*)?$/.test(value) ||
      value.split('/').some(segment=>segment==='.' || segment==='..')) {
    throw Error('Expected an HTTPS installation origin and optional path');
  }
  return new URL(value).href.replace(/\/+$/, '');
}

export function installers(directory,archive,loopback,signingKey,mirrors={}) {
  if (!isReleaseVersion(version) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid release identity');
  if (loopback !== undefined && (!archive || !/^https:\/\/127\.0\.0\.1:\d+$/.test(loopback))) {
    throw Error('Only a single-platform test can use a loopback origin');
  }
  const range = /^>=(\d+)\.(\d+) <(\d+)$/.exec(manifest.engines.node);
  if (!range) throw Error('Review the bootstrap Node.js range');
  const [,major,minor,ceiling] = range.map(Number);
  const check = 'const [m,n]=process.versions.node.split(String.fromCharCode(46)).map(Number);'+
    'process.exit((m>'+major+'||m==='+major+'&&n>='+minor+')&&m<'+ceiling+'?0:1)';
  if ((Number(node.split('.')[0])!==major || Number(node.split('.')[1])<minor)) throw Error('Review pinned Node.js version');
  const values = {VERSION:version,NODE:node,CHECK:check,ENGINE:manifest.engines.node,PNPM:manifest.packageManager,
    MIRROR:mirrorUrl(mirrors.base),NODEMIRROR:mirrorUrl(mirrors.node),
    TRANSFER:readFileSync(new URL('../../deploy/transfer.mjs',import.meta.url),'utf8').replaceAll('\r\n','\n').trimEnd(),
    NODERELEASES:loopback?loopback+'/node':nodeDistribution,
    RELEASES:loopback ? loopback+'/official' : 'https://github.com/'+repo+'/releases/download'};
  for (const platform of ['linux','darwin','win']) {
    for (const arch of ['x64','arm64']) {
      const file='node-v'+node+'-'+platform+'-'+arch+(platform==='win'?'.zip':'.tar.gz');
      const row=runtimeFiles.find(line=>line.endsWith('  '+file));
      if (!row || !/^[a-f0-9]{64}  node-/.test(row)) throw Error('Missing Node.js checksum for '+file);
      values[platform.toUpperCase()+arch.toUpperCase()]=row.slice(0,64);
    }
  }
  const selected = platforms.filter(os=>!archive || name(os)===basename(archive));
  if (!selected.length) throw Error('Archive does not match version or platform');
  const sums = [];
  for (const os of selected) {
    const path = archive ?? join(directory,name(os));
    if (!statSync(path).isFile() || !statSync(path).size) throw Error('Empty archive '+path);
    const digest = checksum(path);
    values[os.toUpperCase()] = digest;
    values[os.toUpperCase()+'SIZE'] = String(statSync(path).size);
    sums.push(digest+'  '+name(os));
  }
  for (const ext of new Set(selected.map(os=>os==='windows'?'ps1':'sh'))) {
    const script = 'install.'+ext;
    const template = readFileSync(new URL('../../deploy/'+script,import.meta.url),'utf8').replaceAll('\r\n','\n');
    const body = template.replace(/@([A-Z0-9]+)@/g,(_,key)=>{
      if (archive && /^(LINUX|MACOS)(SIZE)?$/.test(key) && !values[key]) return 'unavailable';
      if (!Object.hasOwn(values,key)) throw Error('Missing installer setting '+key);
      return values[key];
    });
    const file = join(directory,script);
    writeFileSync(file,ext==='ps1'?'\ufeff'+body.replaceAll('\n','\r\n'):body,{mode:0o755});
    sums.push(checksum(file)+'  '+script);
  }
  if (!archive) {
    const channel=version.includes('-')?'prerelease':'stable';
    const artifacts=Object.fromEntries(selected.map(os=>[os,{
      file:name(os),bytes:Number(values[os.toUpperCase()+'SIZE']),sha256:values[os.toUpperCase()],
    }]));
    const manifest={channel,version,artifacts};
    const record={manifest};
    if (signingKey) {
      const key=createPrivateKey(signingKey);
      if (key.asymmetricKeyType!=='ed25519') throw Error('Channel signing requires an Ed25519 key');
      record.signature=sign(null,Buffer.from(JSON.stringify(manifest)),key).toString('base64');
    }
    const file=channel+'.json';
    writeFileSync(join(directory,file),JSON.stringify(record,null,2)+'\n');
    sums.push(checksum(join(directory,file))+'  '+file);
  }
  writeFileSync(join(directory,'SHA256SUMS'),sums.join('\n')+'\n');
  return sums;
}

function verifiedPowerShell(digest) {
  return [
    "$hash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-','')",
    "if ($hash -ne '"+digest+"') { throw 'Installer SHA-256 mismatch' }",
    '& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xfeff))) @params',
  ];
}

// Invoke-RestMethod can misdecode UTF-8 on Windows PowerShell 5.1, and
// Invoke-Expression treats a leading BOM as part of the first token.
function windowsEntry(mirror,digest) {
  const url=mirror+'/v'+version+'/install.ps1';
  return [
    "if ($args.Count) { throw 'For installation options, download "+url+"' }",
    '& {',
    "  $ErrorActionPreference='Stop'",
    "  $script=Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri '"+url+"'",
    '  $bytes=$script.RawContentStream.ToArray()',
    '  $params=@{}',
    ...verifiedPowerShell(digest).map(line=>'  '+line),
    '}',
    '',
  ].join('\r\n');
}

// The release and the installation host serve different files. Both are
// assembled from the same three archives without rebuilding or repacking.
export function installationSite(directory,site,{base,node,signingKey}={}) {
  const [owner,project]=repo.split('/');
  const mirror=mirrorUrl(base || 'https://'+owner.toLowerCase()+'.github.io/'+project);
  const tagged=join(site,'v'+version);
  mkdirSync(site);
  mkdirSync(tagged);
  for (const platform of platforms) {
    const file=name(platform);
    copyFileSync(join(directory,file),join(tagged,file));
  }
  const sums=installers(tagged,undefined,undefined,signingKey,{base:mirror,node});
  writeFileSync(join(directory,'SHA256SUMS'),sums.slice(0,platforms.length).join('\n')+'\n');
  if (!version.includes('-')) {
    mkdirSync(join(site,'channel'));
    copyFileSync(join(tagged,'stable.json'),join(site,'channel','stable.json'));
    copyFileSync(join(tagged,'install.sh'),join(site,'install.sh'));
    writeFileSync(join(site,'install.ps1'),windowsEntry(mirror,checksum(join(tagged,'install.ps1'))));
  }
  return mirror;
}

const windows = process.platform==='win32';
function windowsShell() {
  const system = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  if (existsSync(system)) return system;
  if (spawnSync('pwsh.exe',['-NoProfile','-Command','exit 0'],{windowsHide:true,timeout:10000}).status===0) return 'pwsh.exe';
  throw Error('找不到 Windows PowerShell 或 PowerShell 7，请检查系统组件和 PATH。');
}

// Pass paths as data, including spaces and quotes. The script block is created
// from the same UTF-8 bytes that were hashed by the local release renderer.
export function invocation(directory,options,env) {
  const file=join(directory,windows?'install.ps1':'install.sh');
  if (!windows) {
    const args=[file];
    for (const [key,value] of Object.entries(options)) {
      if (!value) continue;
      args.push('--'+key.replace(/[A-Z]/g,(letter,i)=>(i?'-':'')+letter.toLowerCase()));
      if (value!==true) args.push(value);
    }
    return {command:'bash',args,env};
  }
  const digest=readFileSync(join(directory,'SHA256SUMS'),'utf8').match(/^([a-f0-9]{64})  install\.ps1$/m)?.[1];
  if (!digest) throw Error('缺少安装脚本摘要。');
  const command = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    '$inputData=ConvertFrom-Json $env:CLCT_LOCAL_INSTALL',
    'Remove-Item Env:CLCT_LOCAL_INSTALL',
    '$bytes=[IO.File]::ReadAllBytes($inputData.file)',
    '$params=@{}',
    'foreach ($item in $inputData.options.PSObject.Properties) { $params[$item.Name]=$item.Value }',
    ...verifiedPowerShell(digest),
  ].join('; ');
  return {command:windowsShell(),args:['-NoProfile','-Command',command],
    env:{...env,CLCT_LOCAL_INSTALL:JSON.stringify({file,options})}};
}
const hostPlatform = windows?'windows':process.platform==='darwin'?'macos':'linux';
export function localArchive() {
  const filename=name(hostPlatform);
  if (!existsSync('release')) return;
  return ['.',...readdirSync('release').filter(item=>item.startsWith('verify-'))]
    .map(folder=>resolve('release',folder,filename)).filter(existsSync)
    .sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)[0];
}

export function trialArchive(cwd=process.cwd()) {
  return join(cwd,'.local','trial-build',hostPlatform,name(hostPlatform));
}

export function trialInputs(cwd=process.cwd()) {
  const digest=patterns=>{
    const hash=createHash('sha256');
    for (const path of globSync(patterns,{cwd}).sort()) {
      const file=join(cwd,path);
      if (!statSync(file).isFile()) continue;
      const data=readFileSync(file);
      hash.update(JSON.stringify([path,data.length])).update(data);
    }
    return hash.digest('hex');
  };
  const frontend=digest([
    'package.json','pnpm-lock.yaml','pnpm-workspace.yaml','.npmrc','packages/*/package.json',
    'packages/{frontend,shared}/src/**/*','packages/plugin-loader/*.ts','packages/frontend/*.{html,ts}','packages/*/tsconfig.json',
    'scripts/build/{build-frontend.mjs,revision.ts}',
  ]);
  const server=digest([
    'packages/{api-server,ws-server}/src/**/*',
    'plugins/{builtin,examples,sdk}/**/*','stickers/builtin/**/*','scripts/build/{build-server,plugins,stickers}.mjs',
  ]);
  const packaging=digest([
    'scripts/build/{package,release-runtime}.mjs','scripts/provision-databases.sql','.env.example',
    'LICENSE','COPYING.LESSER','LICENSING.md','sentry.json','docs/{PRIVACY,TERMS,operations/SENTRY}.md',
  ]);
  const clientFiles=digest(['packages/frontend/{dist,dist-admin}/**/*']);
  const serverFiles=digest(['packages/api-server/dist/**/*','plugins/dist/**/*']);
  return {frontend,server,packaging,clientFiles,serverFiles};
}

// Automatic trials use only the archive whose source and build outputs we recorded.
// A release or an explicitly named archive is never replaced by this cache.
export function trialBuild(archive,cwd=process.cwd(),current=trialInputs(cwd)) {
  if (!archive || !existsSync(archive)) return 'full';
  let previous;
  try { previous=JSON.parse(readFileSync(archive+'.json','utf8')); }
  catch { return 'full'; }
  if (previous?.archive!==checksum(archive) || previous.frontend!==current.frontend) return 'full';
  const server=previous.server!==current.server;
  if (!server && previous.packaging===current.packaging) return 'reuse';
  if (previous.clientFiles!==current.clientFiles ||
      !['dist/index.html','dist-admin/admin.html'].every(path=>existsSync(join(cwd,'packages/frontend',path)))) return 'full';
  return server || previous.serverFiles!==current.serverFiles || !existsSync(join(cwd,'packages/api-server/dist/cli.js')) ? 'server' : 'repack';
}

export function bootstrap(directory,archive,prefix,{env=process.env,stdio='pipe',dry=false,repair=false,noAutoInstall=false}={}) {
  const child=invocation(directory,{Archive:archive,Prefix:prefix,Portable:true,DryRun:dry,Repair:repair,NoAutoInstall:noAutoInstall},env);
  return spawnSync(child.command,child.args,{
    env:child.env,stdio,encoding:'utf8',timeout:420000,windowsHide:true,
  });
}

// The login shell's PATH is untouched. Both names resolve inside this child
// shell only. Keep the instance selected at entry even if another trial starts.
export async function openCliShell({bin,root,env=process.env,signal,cancel}) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('请在终端中进入命令行。');
  const shell=windows ? windowsShell() :
    process.platform==='darwin'?'/bin/zsh':'/bin/bash';
  const options=windows?['-NoLogo','-NoProfile']:shell.endsWith('zsh')?['-f']:['--noprofile','--norc'];
  const childEnv=Object.fromEntries(Object.entries(env).filter(([name])=>name.toLowerCase()!=='path'));
  Object.assign(childEnv,{PATH:bin+delimiter+(env.PATH??env.Path),CLOSECHAT_ROOT:root});
  console.error('\nCloseChat 命令行\n  实例    '+root+'\n  命令    clct help    closechat status    exit\n');
  const launch=args=>spawn(shell,[...options,...args],{env:childEnv,stdio:'inherit',windowsHide:true});
  if (signal) {
    // The fixture owns the foreground prompt. An interactive PowerShell consumes
    // Ctrl+C as "clear input", so give the shell only the command being run.
    const prompt=createInterface({input:process.stdin,output:process.stderr});
    prompt.on('SIGINT',cancel);
    prompt.once('close',cancel);
    try {
      while (!signal.aborted) {
        const line=(await prompt.question('CloseChat > ',{signal})).trim();
        if (!line) continue;
        if (/^exit$/i.test(line)) return;
        prompt.pause();
        const child=launch([windows?'-Command':'-c',line]);
        const stop=()=>child.kill();
        signal.addEventListener('abort',stop,{once:true});
        try { await once(child,'close'); }
        finally {
          signal.removeEventListener('abort',stop);
          prompt.resume();
        }
      }
    } finally {
      prompt.off('close',cancel);
      prompt.close();
    }
    return;
  }
  const child=launch(windows?[]:['-i']);
  const interrupt=()=>{};
  process.on('SIGINT',interrupt);
  try {
    const [code]=await once(child,'close');
    if (code) process.exitCode=code;
  } finally {
    process.off('SIGINT',interrupt);
  }
}

// A trial can inherit listener preferences, never another instance's identity or credentials.
export function trialEnvironment(parent = process.env) {
  const env = Object.fromEntries(Object.entries(parent).filter(([name]) =>
    !/^(CLOSECHAT_|VITE_|NODE_ENV$|CLCT_DEV_INSTANCE$)/i.test(name)));
  for (const name of ['CLOSECHAT_HOST','CLOSECHAT_ADMIN_HOST','CLOSECHAT_DEV_ADMIN_PORT','CLOSECHAT_DEV_HTTP_PORT']) {
    if (parent[name]) env[name] = parent[name];
  }
  return env;
}

async function debugCli() {
  const args=process.argv.slice(3);
  if (args[0]==='--') args.shift();
  const source=args[0]==='--source';
  if (source) args.shift();
  const program=resolve('.');
  const env=source ? {...process.env} : trialEnvironment();
  delete env.CLCT_DEV_INSTANCE;
  if (source) env.CLOSECHAT_ROOT=(await import('../../packages/api-server/src/local-paths.ts')).instanceRoot;
  const parent=join(program,'.local','install-tests');
  if (!source && args[0]==='--list') {
    if (args.length!==1) throw Error('用法  pnpm cli --list');
    const current=existsSync(join(parent,'current'))?readFileSync(join(parent,'current'),'utf8').trim():'';
    const instances=existsSync(parent)?readdirSync(parent,{withFileTypes:true}).filter(item=>
      item.isDirectory() && /^instance-[a-zA-Z0-9]{6}$/.test(item.name)):[];
    for (const {name} of instances) {
      const packaged=existsSync(join(parent,name,'active'));
      if (!existsSync(join(parent,name,packaged?'instance':'','.env'))) continue;
      console.log(name+'    '+(packaged?'归档':'源码')+(current===name?'    当前':''));
    }
    if (!current) console.error('运行 pnpm install:dev 或 pnpm install:package 创建试装实例。');
    return;
  }
  let selected;
  if (!source && args[0]==='--instance') {
    args.shift();
    selected=args.shift();
    if (!selected || !/^instance-[a-zA-Z0-9]{6}$/.test(selected)) throw Error('运行 pnpm cli --list 查看可选实例。');
    env.CLCT_DEV_INSTANCE=selected;
  }
  const entry=join(program,'packages/api-server/src/operations/cli.ts');
  const flags=source?[]:['--sandbox'];
  if (args.length) {
    const result=spawnSync(process.execPath,[entry,...flags,...args],{env,stdio:'inherit',windowsHide:true});
    if (result.error) throw result.error;
    process.exitCode=result.status??1;
    return;
  }
  const {debugRoot}=await import('../../packages/api-server/src/operations/installation.ts');
  const root=source ? env.CLOSECHAT_ROOT : debugRoot(program,selected);
  mkdirSync(join(program,'.local'),{recursive:true,mode:0o700});
  if (!source) env.CLCT_DEV_INSTANCE=basename(existsSync(join(root,'..','active'))?join(root,'..'):root);
  const bin=mkdtempSync(join(program,'.local','cli-'));
  try {
    const command=windows?
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%CLCT_DEV_NODE%" "%CLCT_DEV_ENTRY%" '+flags.join(' ')+' %*\r\nexit /b %errorlevel%\r\n':
      '#!/bin/sh\nexec "$CLCT_DEV_NODE" "$CLCT_DEV_ENTRY" '+flags.join(' ')+' "$@"\n';
    for (const name of ['clct','closechat']) {
      writeFileSync(join(bin,name+(windows?'.cmd':'')),command,{mode:0o700,flag:'wx'});
    }
    await openCliShell({bin,root,env:{...env,CLCT_DEV_NODE:process.execPath,CLCT_DEV_ENTRY:entry}});
  } finally { rmSync(bin,{recursive:true,force:true,maxRetries:3}); }
}

export { checksum, hostPlatform, name as archiveName };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    if (process.argv[2]==='--cli') await debugCli();
    else if (process.argv[2]==='--site') {
      const base=installationSite(resolve(process.argv[3]),resolve(process.argv[4]),{
        base:process.env.CLCT_INSTALL_BASE,node:process.env.CLCT_NODE_MIRROR,
        signingKey:process.env.CLCT_CHANNEL_SIGNING_KEY,
      });
      console.log('Installation site: '+base+'/v'+version+'/');
    } else console.log(installers(resolve(process.argv[2]??'dist'),undefined,undefined,process.env.CLCT_CHANNEL_SIGNING_KEY).join('\n'));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
