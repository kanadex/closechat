import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { basename, dirname, join } from 'node:path';
import { install } from '../../packages/api-server/src/operations/installation.ts';
import { progress } from '../../packages/api-server/src/operations/native-services.ts';
import { unpackArchive } from '../../packages/api-server/src/operations/repair.ts';
import { checksum, hostPlatform, releaseOrigin } from '../../scripts/build/installers.mjs';
import { compareReleases, isReleaseVersion, readBuild, releaseArchive } from '../../scripts/build/revision.ts';
import { certificate } from './download.mjs';

export function previousVersion(current,notes) {
  const stable=notes.filter(name=>/^v[\d.]+\.md$/.test(name)).map(name=>name.slice(1,-3))
    .filter(version=>isReleaseVersion(version) && compareReleases(version,current)<0);
  const version=stable.sort(compareReleases).at(-1);
  if (!version) throw Error('找不到早于 '+current+' 的正式版本。');
  return version;
}

function baseline(archive,version) {
  const folder=join(dirname(archive),'baseline','v'+version);
  const name=releaseArchive(hostPlatform,version);
  const file=join(folder,name);
  function verified(dir) {
    const sums=join(dir,'SHA256SUMS');
    const path=join(dir,name);
    return existsSync(sums) && existsSync(path) &&
      readFileSync(sums,'utf8').split(/\r?\n/).includes(checksum(path)+'  '+name);
  }
  if (verified(folder)) return file;
  progress('下载试装基线  '+name);
  mkdirSync(folder,{recursive:true});
  const stage=mkdtempSync(join(folder,'download-'));
  try {
    for (const asset of ['SHA256SUMS',name]) {
      execFileSync(process.platform==='win32'?'curl.exe':'curl',[
        '-q','--proto','=https','--proto-redir','=https','-fsSL','--connect-timeout','15','--max-time','300',
        '-o',join(stage,asset),releaseOrigin+'/v'+version+'/'+asset,
      ],{stdio:'inherit',windowsHide:true});
    }
    if (!verified(stage)) throw Error('旧版归档与发行校验清单不符。');
    for (const asset of [name,'SHA256SUMS']) renameSync(join(stage,asset),join(folder,asset));
  } finally {
    rmSync(stage,{recursive:true,force:true});
  }
  return file;
}

async function installArchive(prefix,file,version,supervisor) {
  const stage=mkdtempSync(join(dirname(prefix),'archive-'));
  const env=process.env;
  try {
    const name=basename(file);
    copyFileSync(file,join(stage,name));
    const program=unpackArchive(stage,name,hostPlatform);
    const build=readBuild(program);
    if (build.version!==version) throw Error('试装归档版本与预期不一致。');
    const isolated=Object.fromEntries(Object.entries(env).filter(([key])=>
      !/^(CLOSECHAT_|CLCT_|VITE_|NODE_ENV$|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
    isolated.CLCT_ARCHIVE_SHA256=checksum(join(stage,name));
    if (!supervisor) {
      // Keep the original release's launchers and installation receipt for the upgrade.
      execFileSync(process.execPath,['packages/api-server/dist/cli.js','install','--portable','--prefix',prefix],
        {cwd:program,env:{...isolated,CLCT_SETUP_HANDOFF:'1'},stdio:'inherit',windowsHide:true});
      return;
    }
    process.env=isolated;
    if (supervisor.mirror) Object.assign(process.env,{
      CLCT_MIRROR:supervisor.mirror,CLCT_CA_FILE:join(dirname(prefix),'cert.pem'),NO_PROXY:'127.0.0.1',
    });
    await install({program,prefix,build,supervisor,portable:true,packaged:true,dry:false,json:false,
      upgrade:false,repair:false,probe:async()=>{ throw Error('试装不能访问系统服务。'); }});
    return build;
  } finally {
    process.env=env;
    rmSync(stage,{recursive:true,force:true,maxRetries:3});
  }
}

export function maintenanceTrial(archive,upgrade,beforeSetup=false) {
  const target=readBuild(process.cwd()).version;
  const source=upgrade ? previousVersion(target,readdirSync('docs/changelogs')) : target;
  progress('隔离试装  '+(upgrade ? source+' → '+target : '覆盖安装 '+target));
  console.error(beforeSetup ? '  保留首次配置前的实例，不启动数据库或服务。退出后清理实例。' :
    '  自动配置临时 MySQL 和 Redis，启动两项服务。退出后清理实例，不注册系统服务或修改 PATH。');
  let original;
  return {
    async initialize(prefix) {
      original=upgrade ? baseline(archive,source) : archive;
      await installArchive(prefix,original,source);
    },
    async run(prefix,services) {
      const slot=()=>readFileSync(join(prefix,'active'),'utf8').trim();
      const before=slot();
      const files=['.env','.local/secrets.env','.local/keys/server-rsa.pem'].map(file=>join(prefix,'instance',file));
      const saved=files.map(checksum);
      const previous=readBuild(join(prefix,'versions',before));
      const supervisor={name:'试装进程',services};
      let server,candidate;
      try {
        if (upgrade) {
          // Serve the exact installed bytes to the normal repair downloader.
          const path='/v'+source+'/'+basename(original);
          server=createServer(certificate(dirname(prefix)),(req,res)=>{
            if (req.url!==path) return res.writeHead(404).end();
            res.end(readFileSync(original));
          });
          await once(server.listen(0,'127.0.0.1'),'listening');
          supervisor.mirror='https://127.0.0.1:'+server.address().port;
        }
        candidate=await installArchive(prefix,archive,target,supervisor);
      } finally {
        server?.close();
        server?.closeAllConnections();
      }
      if (files.some((file,i)=>checksum(file)!==saved[i])) throw Error('试装配置或密钥发生变化。');
      const program=join(prefix,'versions',slot());
      const build=readBuild(program);
      const version=build.version;
      const digest=readFileSync(join(program,'.clct-archive-sha256'),'utf8').trim();
      const expected=version===source ? previous : candidate;
      if (![source,target].includes(version) || build.commit!==expected.commit ||
          checksum(version===source ? original : archive)!==digest)
        throw Error('切换后的程序与归档不符。');
      const action=slot()===before ? '保持原版本' : version===source ? '已重装' : '已升级到';
      progress(action+' '+version+'，配置、端口和密钥保持不变。','ok');
    },
  };
}
