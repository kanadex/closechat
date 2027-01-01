/*
 * Exercise the generated script and the platform curl over a private HTTPS origin.
 * Both download paths stay on loopback. Only this subprocess trusts the temporary
 * certificate. An explicit new destination joins the same transfer to a portable installation.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { getCACertificates } from 'node:tls';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { archiveName, bootstrap, checksum, hostPlatform, installers, invocation, localArchive, node as runtimeVersion, nodeDistribution, trialArchive, trialBuild, trialInputs, trialEnvironment } from '../../scripts/build/installers.mjs';

const win = process.platform === 'win32';
const {version,packageManager,engines} = JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
const scenarios = ['normal','fallback','corrupt','interrupt','invalid','preview','redirect','cold'];

export function withoutRuntime(working,env) {
  const clean=Object.fromEntries(Object.entries(env).filter(([key])=>!/^path$/i.test(key)));
  if (win) clean.PATH=join(process.env.SystemRoot,'System32');
  else {
    const tools=mkdtempSync(join(working,'tools-'));
    const system=['bash','sh','cat','date','mkdir','mktemp','rm','tar','gzip','uname','sha256sum','shasum','curl','apt-get',
      'dirname','basename','sed','tr','cp','mv','readlink','ln','env','find','touch','chmod','pwd','cut','xargs','awk','sort'];
    for (const name of system) {
      const file=['/usr/bin','/bin','/usr/sbin'].map(directory=>join(directory,name)).find(existsSync);
      if (file) symlinkSync(file,join(tools,name));
    }
    clean.PATH=tools;
  }
  return clean;
}

export function certificate(dir) {
  let openssl = 'openssl';
  if (win && spawnSync(openssl,['version'],{windowsHide:true}).error) {
    const git = execFileSync('git',['--exec-path'],{encoding:'utf8', windowsHide:true}).trim();
    openssl = resolve(git,'../../../usr/bin/openssl.exe');
  }
  const config = join(dir,'server.cnf');
  const key = join(dir,'key.pem');
  const cert = join(dir,'cert.pem');
  writeFileSync(config,[
    '[req]','prompt = no','distinguished_name = dn','x509_extensions = extensions',
    '[dn]','CN = 127.0.0.1','[extensions]','subjectAltName = IP:127.0.0.1',
    'basicConstraints = critical,CA:TRUE','extendedKeyUsage = serverAuth','',
  ].join('\n'));
  const result = spawnSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-sha256',
    '-config',config,'-keyout',key,'-out',cert],{encoding:'utf8',windowsHide:true,timeout:15000});
  if (result.status!==0) throw Error('生成本机 HTTPS 测试证书失败，请检查 OpenSSL。'+(result.error?.message??result.stderr));
  return {key:readFileSync(key),cert:readFileSync(cert)};
}

export async function verifyDownloads(archive, demo, destination, coldInstall=false) {
  if (!archive || !existsSync(archive)) throw Error('未找到本机归档。请先运行 pnpm run package，或指定归档路径。');
  if (destination && existsSync(destination) && (!lstatSync(destination).isDirectory() || readdirSync(destination).length)) throw Error('试装需要全新目录。');
  const bytes = readFileSync(archive);
  const asset = '/v'+version+'/'+basename(archive);
  const root = mkdtempSync(join(tmpdir(),'clct-transfer-'));
  const published = join(root,'release');
  const filename = win?'install.ps1':'install.sh';
  const scriptPath = '/v'+version+'/'+filename;
  // Include a character outside both Western and Simplified Chinese ANSI code pages.
  const scratchName = win ? '临时文件 𠮷 test' : '临时文件 test';
  const scratch = join(root, demo ? 'tmp' : scratchName);
  const prefix = join(root,'application');
  let server, origin, scenario;
  const requests = [];
  const stopped = new AbortController();
  const cancel = () => {
    stopped.abort();
    server?.closeAllConnections();
  };
  process.on('SIGINT',cancel);
  process.on('SIGTERM',cancel);
  try {
    mkdirSync(published);
    mkdirSync(scratch);
    const marker = join(scratch,'keep.txt');
    writeFileSync(marker,'unrelated');
    server = createServer(certificate(root),(req,res)=>{
      requests.push(req.url);
      if (req.url===scriptPath) {
        res.writeHead(200,{'Content-Type':'application/octet-stream'}).end(readFileSync(join(published,filename)));
        return;
      }
      if (scenario==='cold' && req.url.startsWith('/node/')) {
        res.writeHead(200,{'Content-Type':'application/octet-stream'}).end('invalid-runtime');
        return;
      }
      const mirror = req.url==='/mirror'+asset;
      if ((!mirror && req.url!=='/official'+asset) || (mirror && scenario==='fallback')) {
        res.writeHead(404).end();
        return;
      }
      if (scenario==='redirect' && mirror) {
        res.writeHead(302,{Location:origin+'/official'+asset}).end();
        return;
      }
      res.writeHead(200,{'Content-Length':bytes.length,'Content-Type':'application/octet-stream'});
      if (scenario==='interrupt') {
        res.end(bytes.subarray(0,Math.floor(bytes.length/2)));
        return;
      }
      if (scenario==='corrupt') {
        const copy = Buffer.from(bytes);
        copy[0] ^= 1;
        res.end(copy);
        return;
      }
      if (!demo) { res.end(bytes); return; }
      let offset=0;
      const chunk = Math.max(1,Math.ceil(bytes.length/100));
      const timer=setInterval(()=>{
        if (res.writableNeedDrain) return;
        res.write(bytes.subarray(offset,offset+chunk));
        offset+=chunk;
        if (offset>=bytes.length) { clearInterval(timer); res.end(); }
      },scenario==='slow'?300:65);
      res.on('close',()=>clearInterval(timer));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    origin='https://127.0.0.1:'+server.address().port;
    const checksums=installers(published,archive,origin);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>
      !/^(CLCT_|CLOSECHAT_|CURL_|NODE_OPTIONS$|(?:HTTPS?|ALL|NO)_PROXY$)/i.test(key)));
    Object.assign(env,{TEMP:scratch,TMP:scratch,TMPDIR:scratch,NO_PROXY:'127.0.0.1',CLCT_CA_FILE:join(root,'cert.pem')});
    if (demo) console.error('['+new Date().toTimeString().slice(0,8)+'] [CloseChat] '+(destination?'归档试装':'下载测试')+'  '+origin+scriptPath);
    const file=join(root,filename);
    await promisify(execFile)(win?'curl.exe':'curl',[
      '-q','--proto','=https','--cacert',env.CLCT_CA_FILE,'--max-time','15','-fsS',origin+scriptPath,'-o',file,
    ],{env,windowsHide:true});
    const digest=createHash('sha256').update(readFileSync(file)).digest('hex');
    assert.ok(checksums.includes(digest+'  '+filename),'下载的脚本与本次构建不一致');
    assert.deepEqual(requests,[scriptPath]);
    writeFileSync(join(root,'SHA256SUMS'),checksums.join('\n')+'\n');

    const cases=demo?[demo]:scenarios;
    for (scenario of destination?[...cases.filter(name=>name!=='normal'),'install']:cases) {
      if (stopped.signal.aborted) break;
      requests.length=0;
      const source=scenario==='invalid'?'http://127.0.0.1':origin+'/mirror';
      const install=scenario==='install';
      let script;
      if (scenario==='cold') {
        const clean=withoutRuntime(root,env);
        const cold=bootstrap(root,archive,prefix,{env:clean,dry:true});
        assert.equal(cold.status,0,cold.stderr);
        assert.ok(cold.stderr.includes('Node.js '+runtimeVersion) && cold.stderr.includes(packageManager));
        const denied=bootstrap(root,archive,prefix,{env:clean,noAutoInstall:true});
        assert.notEqual(denied.status,0);
        assert.ok(denied.stderr.includes(engines.node) && denied.stderr.includes(packageManager));
        assert.ok(!existsSync(prefix));
        if (demo) console.error('  已隐藏 Node.js 和 pnpm。预检与禁止自动安装均通过，正在验证损坏的运行时会被拒绝。');
        script=invocation(root,{Portable:true,Prefix:prefix,Mirror:source},clean);
      } else {
        const options=install?{Portable:true,Prefix:destination}:
          {DownloadOnly:scenario!=='preview',Prefix:prefix,Mirror:source,DryRun:scenario==='preview'};
        let childEnv=env;
        if (scenario==='fallback' && !demo) {
          // Exercise both download attempts through a linked temp directory on every runner.
          const linked=join(root,'linked '+scratchName);
          symlinkSync(scratch,linked,win?'junction':'dir');
          childEnv={...env,TEMP:linked,TMP:linked,TMPDIR:linked};
        }
        if (install && coldInstall) {
          childEnv=withoutRuntime(root,env);
          options.NodeMirror=nodeDistribution;
          const bundle=join(root,'install-ca.pem');
          writeFileSync(bundle,[readFileSync(env.CLCT_CA_FILE,'utf8'),...getCACertificates('default')].join('\n'));
          childEnv.CLCT_CA_FILE=bundle;
        }
        if (install) childEnv={...childEnv,CLCT_SETUP_HANDOFF:'1'};
        script=invocation(root,options,childEnv);
      }
      const show=demo && scenario!=='cold';
      const child=spawn(script.command,script.args,{
        env:script.env,cwd:root,windowsHide:true,timeout:install?420000:60000,stdio:['ignore',show?'inherit':'pipe',show?'inherit':'pipe'],
      });
      let output='';
      for (const stream of [child.stdout,child.stderr]) {
        stream?.setEncoding('utf8').on('data',part=>{output+=part;});
      }
      const [code,signal]=await once(child,'close');
      assert.deepEqual(readdirSync(scratch).filter(name=>/^clct[.-]/.test(name)),[],'下载目录未清理\n'+output);
      assert.equal(readFileSync(marker,'utf8'),'unrelated');
      assert.ok(!existsSync(prefix),'下载检查不应创建实例');
      if (stopped.signal.aborted || signal==='SIGINT') {
        cancel();
        break;
      }
      assert.equal(signal,null,'下载脚本未正常退出');
      const paths=['preview','invalid'].includes(scenario)?[]:[(install?'/official':'/mirror')+asset];
      if (['fallback','redirect','interrupt'].includes(scenario)) paths.push('/official'+asset);
      if (scenario==='cold') {
        assert.match(requests[1]??'',/^\/node\/v[0-9.]+\/node-v[0-9.]+-(?:win|linux|darwin)-(?:x64|arm64)\.(?:tar\.gz|zip)$/,output);
        assert.match(output,/Node\.js[^\n]*SHA-256 mismatch/,output);
        paths.push(requests[1]);
      }
      assert.deepEqual(requests,paths,scenario+'\n'+output);
      const rejected=['invalid','corrupt','interrupt','cold'].includes(scenario);
      assert.equal(code===0,!rejected,scenario+'  exit '+code+'\n'+output);
      if (install) {
        const slot=readFileSync(join(destination,'active'),'utf8').trim();
        assert.ok(!existsSync(join(destination,'versions',slot,'.clct-mirror')));
        assert.ok(existsSync(join(destination,'instance','.env')));
        if (!demo) {
          assert.ok(output.includes(packageManager));
          assert.match(output,/--filter @closechat\/api-server\.\.\. install --prod --frozen-lockfile/);
          assert.match(output,/Progress: .*reused \d+.*downloaded \d+.*added \d+/);
          for (const name of ['argon2','sharp','mysql2','ioredis']) assert.ok(output.includes(name),name);
          assert.doesNotMatch(output,/\bclct(?:\.cmd)? setup\b/);
        }
      }
      if (!demo) {
        assert.doesNotMatch(output,/\x1b\[|\r(?!\n)/);
        if (scenario==='corrupt') assert.match(output,/SHA-256 mismatch/);
        if (install && coldInstall) {
          assert.ok(output.includes(nodeDistribution+'/v'+runtimeVersion+'/'));
          assert.match(output,/HTTP 200 +\d+ B +[\d.]+ B\/s/);
        } else if (!rejected && scenario!=='preview') assert.match(output,/MiB\/s/);
        if (scenario==='preview') {
          assert.ok(output.includes(origin+'/mirror'+asset));
          assert.ok(output.includes('Node.js') && output.includes(packageManager));
        }
      }
      if (demo && scenario==='cold') console.error('  已拒绝损坏的 Node.js，未创建实例。');
      else if (demo && rejected) console.error('已按预期拒绝异常下载。');
    }
    if (stopped.signal.aborted) {
      process.exitCode=130;
      if (destination) throw Error('已取消试装。');
    } else if (!demo) console.log('[release] HTTPS script and archive, fallback, digest rejection, truncation, scheme, preview, redirect and cleanup verified');
  } finally {
    process.off('SIGINT',cancel);
    process.off('SIGTERM',cancel);
    server?.close();
    server?.closeAllConnections();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
  if (demo && !destination) console.error(stopped.signal.aborted?'已取消下载，临时文件已清理。':'下载测试完成，临时文件已清理。');
}

export function buildTrial(archive,plan) {
  if (plan!=='reuse') {
    archive=trialArchive();
    const parent=dirname(archive);
    mkdirSync(parent,{recursive:true});
    const stage=mkdtempSync(join(parent,'build-'));
    try {
      const before=trialInputs();
      const flags=plan==='server'?['--reuse-frontend']:plan==='repack'?['--skip-build']:[];
      const args=['scripts/build/package.mjs','--trial-dir',basename(stage),'--platform',hostPlatform,...flags];
      const result=spawnSync(process.execPath,args,{stdio:'inherit'});
      if (result.status!==0) throw Error('未生成调试归档');
      const after=trialInputs();
      if (['frontend','server','packaging'].some(key=>before[key]!==after[key]))
        throw Error('构建期间源码已变化，请保存后重新试装。');
      const built=join(stage,basename(archive));
      writeFileSync(built+'.json',JSON.stringify({...after,archive:checksum(built)}));
      renameSync(built,archive);
      renameSync(built+'.json',archive+'.json');
    } finally {
      rmSync(stage,{recursive:true,force:true,maxRetries:5,retryDelay:200});
    }
  }
  if (!archive || basename(archive)!==archiveName(hostPlatform)) throw Error('请提供本机平台对应的 '+archiveName(hostPlatform));
  return archive;
}

async function installTrial() {
  const {values,positionals}=parseArgs({
    args:process.argv.slice(3).filter(arg=>arg!=='--'),allowPositionals:true,
    options:{'dry-run':{type:'boolean'},build:{type:'boolean'},cold:{type:'boolean'},download:{type:'boolean'},'verify-to':{type:'string'}},
  });
  if (positionals.length>1 || values.build && positionals.length) throw Error('请指定一个归档路径，或使用 --build');
  const parent=resolve('.local','install-tests');
  let archive=positionals[0]?resolve(positionals[0]):trialArchive();
  const plan=positionals.length?'reuse':values.build?'full':trialBuild(archive);
  const action={
    full:'构建前端和服务端并打包',server:'更新服务端并打包，复用前端构建',
    repack:'用现有构建重新打包',reuse:'使用本地归档',
  }[plan];
  if (values['dry-run']) {
    console.log('CloseChat '+version+'   '+hostPlatform+' '+process.arch);
    console.log('试装       '+action);
    if (values.cold) console.log('运行环境   Node.js '+runtimeVersion+'    '+packageManager);
    if (plan==='reuse') console.log('来源       '+archive+'\nSHA-256    '+checksum(archive));
    console.log('安装位置   '+parent+'\n安装范围   仅此工作区，不改 PATH，不注册服务\n命令       pnpm cli status');
    return;
  }
  const verify=values['verify-to'];
  if (verify!==undefined && (!verify || !values.download || values.build || !positionals.length || existsSync(verify)))
    throw Error('归档验收需要指定归档、--download 和未使用的目标目录。');
  if (!verify && (!process.stdin.isTTY || !process.stderr.isTTY)) throw Error('请在终端执行安装调试');
  if (plan!=='reuse') console.error('[CloseChat] '+action);
  archive=buildTrial(archive,plan);
  if (!verify) {
    console.error('[CloseChat] 试装归档    '+archive);
    mkdirSync(parent,{recursive:true,mode:0o700});
  }
  const base=verify?resolve(verify):mkdtempSync(join(parent,'instance-'));
  const env=trialEnvironment();
  Object.assign(env,{TEMP:base,TMP:base,TMPDIR:base});
  try {
    if (values.download || values.cold) {
      await verifyDownloads(archive,verify?undefined:'normal',base,values.cold);
      if (verify) return;
    } else {
      installers(base,archive);
      const result=bootstrap(base,archive,base,{env:{...env,CLCT_SETUP_HANDOFF:'1'},stdio:'inherit'});
      if (result.status!==0) throw Error('安装未完成，保留此前的调试实例。请核对归档和依赖源。');
    }
  } catch (error) {
    if (!verify && !existsSync(join(base,'active'))) rmSync(base,{recursive:true,force:true,maxRetries:3});
    throw error;
  }
  const {selectDebugInstance}=await import('../../packages/api-server/src/operations/installation.ts');
  await selectDebugInstance(resolve('.'),base);
  const setup=spawnSync(process.execPath,['packages/api-server/src/operations/cli.ts','--sandbox','setup'],{env,stdio:'inherit'});
  if (setup.status!==0) console.error('试装已保留，运行 pnpm cli setup 继续。');
  process.exitCode=setup.status??1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    if (process.argv[2]==='--install') await installTrial();
    else {
      const {values,positionals}=parseArgs({args:process.argv.slice(2).filter(value=>value!=='--'),allowPositionals:true,
        options:Object.fromEntries([...scenarios,'all','slow'].map(name=>[name,{type:'boolean'}]))});
      if (positionals.length>1 || Object.keys(values).length>1) throw Error('请指定一个平台归档和一种测试情形。');
      const archive=positionals.length?resolve(positionals[0]):localArchive();
      await verifyDownloads(archive,values.all?undefined:Object.keys(values)[0]??'normal');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode??=1;
  }
}
