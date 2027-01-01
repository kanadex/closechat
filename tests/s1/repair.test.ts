import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Interface } from 'node:readline/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { install } from '../../packages/api-server/src/operations/installation.ts';
import { recoverArchive } from '../../packages/api-server/src/operations/repair.ts';
import { certificate } from './download.mjs';
import { hostPlatform as platform } from '../../scripts/build/installers.mjs';

test('repair chooses the installed release, never substitutes the update, and keeps the instance on failure', async t=>{
  const root=mkdtempSync(join(tmpdir(),'clct-repair-test-'));
  const old=join(root,'versions','original');
  const candidate=join(root,'candidate');
  const instance=join(root,'instance');
  const meter=join(candidate,'packages/api-server/dist/transfer.mjs');
  const build={version:'0.1.0',commit:'a'.repeat(40),display:'0.1.0-Soule-aaaaaaa(v0.1.0)',ref:'v0.1.0',release:'',codename:'Soule'};
  const next={...build,version:'0.1.1',commit:'b'.repeat(40),display:'0.1.1-Soule-bbbbbbb(v0.1.1)',ref:'v0.1.1'};
  const files=['.env','.local/secrets.env','.local/keys/server-rsa.pem'];
  const requests:string[]=[];
  const env={CLCT_CA_FILE:process.env.CLCT_CA_FILE,NO_PROXY:process.env.NO_PROXY,CLCT_MIRROR:process.env.CLCT_MIRROR};
  const descriptors=[process.stdin,process.stderr].map(stream=>Object.getOwnPropertyDescriptor(stream,'isTTY'));
  t.after(()=>{
    for (const [key,value] of Object.entries(env)) {
      if (value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
    [process.stdin,process.stderr].forEach((stream,i)=>{
      if (descriptors[i]) Object.defineProperty(stream,'isTTY',descriptors[i]!);
      else Reflect.deleteProperty(stream,'isTTY');
    });
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  mkdirSync(old,{recursive:true});
  mkdirSync(join(candidate,'packages/api-server/dist'),{recursive:true});
  mkdirSync(join(instance,'.local/keys'),{recursive:true});
  for (const file of files) writeFileSync(join(instance,file),'keep '+file);
  copyFileSync(fileURLToPath(new URL('../../deploy/transfer.mjs',import.meta.url)),meter);
  writeFileSync(join(root,'active'),'original\n');
  writeFileSync(join(old,'package.json'),JSON.stringify({clctBuild:build,clctPlatform:platform}));
  const name='closechat-0.1.0-'+platform+(platform==='windows'?'.zip':'.tar.gz');
  execFileSync('tar',['-acf',name,'-C','versions/original','package.json'],{cwd:root,windowsHide:true});
  const bytes=readFileSync(join(root,name));
  const digest=createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(old,'.clct-archive-sha256'),digest+'\n');
  let scenario='original';
  const server=createServer(certificate(root),(req,res)=>{
    requests.push(req.url!);
    if (scenario==='missing' || req.url!=='/official/v0.1.0/'+name) return res.writeHead(404).end();
    res.end(scenario==='original'?bytes:Buffer.from('replaced'));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const site='https://127.0.0.1:'+address.port;
  const origin=site+'/official';
  process.env.NO_PROXY='127.0.0.1';
  process.env.CLCT_CA_FILE=join(root,'cert.pem');
  delete process.env.CLCT_MIRROR;
  const work=mkdtempSync(join(root,'unpack-'));
  const source=await recoverArchive(work,{platform,build,digest,origin,meter,mirror:site+'/mirror'});
  assert.deepEqual(requests,['/mirror/v0.1.0/'+name,'/official/v0.1.0/'+name]);
  assert.deepEqual(JSON.parse(readFileSync(join(source,'package.json'),'utf8')).clctBuild,build);

  writeFileSync(join(candidate,'package.json'),JSON.stringify({clctBuild:next,clctPlatform:platform,clctReleaseOrigin:origin}));
  for (const stream of [process.stdin,process.stderr]) Object.defineProperty(stream,'isTTY',{value:true,configurable:true});
  let answer='n';
  t.mock.method(Interface.prototype,'question',async (prompt:string)=>{
    assert.match(prompt,/\[Y\/回车\].*更新至 0\.1\.1.*\[R\].*覆盖安装（保留数据）.*\[N\].*取消/);
    return answer;
  });
  const run=()=>install({program:candidate,prefix:root,build:next,portable:false,repair:false,upgrade:false,
    packaged:true,dry:false,json:false,probe:async()=>{ throw Error('unexpected service operation'); }});
  requests.length=0;
  await run();
  assert.deepEqual(requests,[]);
  answer='R';
  for (scenario of ['replaced','missing']) {
    requests.length=0;
    await assert.rejects(run(),scenario==='missing'?/无法下载原版/:/SHA-256/);
    assert.deepEqual(requests,['/official/v0.1.0/'+name]);
    assert.equal(readFileSync(join(root,'active'),'utf8'),'original\n');
    assert.equal(existsSync(join(root,'install.lock')),false);
    for (const file of files) assert.equal(readFileSync(join(instance,file),'utf8'),'keep '+file);
  }
});
