/*
 * Black-box CLI tests run from a different directory with a synthetic instance.
 * A missing flag must never resolve to the developer's configuration or service.
 */
import assert from 'node:assert/strict';
import childProcess, { execFile, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { parseEnv, promisify, stripVTControlCharacters } from 'node:util';
import {
  definition, listeners, managerFor, prepareSystemd, prerequisite, registerServices, runningServices,
  serviceInstructions, setupResult, installationPage, setupScope, taskRegistration,
} from '../../packages/api-server/src/operations/native-services.ts';
import { repositoryRoot } from '../../packages/api-server/src/local-paths.ts';
import { renderEnvExample } from '../../packages/api-server/src/config-schema.ts';
import { entryLines, localDeadline } from '../../packages/api-server/src/log.ts';
import { compareReleases } from '../../scripts/build/revision.ts';
import { checkRelease, conflictLines, releaseNotice, profilePath, debugRoot, selectDebugInstance, selectListeners, promptListeners, suggestPorts, installationStartup, update } from '../../packages/api-server/src/operations/installation.ts';
import { validateTrial } from './instance.mjs';
import { progressLine } from '../../deploy/transfer.mjs';
import { acquireFixtureLock, fixtureTargets } from '../../scripts/test-local.mjs';
import { archiveName, checksum, installationSite, installers, trialBuild, trialInputs, trialEnvironment } from '../../scripts/build/installers.mjs';

const cli=join(repositoryRoot,'packages/api-server/src/operations/cli.ts');
const manifest=JSON.parse(readFileSync(join(repositoryRoot,'package.json'),'utf8'));
test('a dead launcher releases the next trial, concurrent launchers and unknown locks stay protected',t=>{
  const root=mkdtempSync(join(tmpdir(),'clct-lock-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'test-fixtures.lock');
  const dead=spawnSync(process.execPath,['-e','']);
  assert.equal(dead.status,0);
  writeFileSync(file,String(dead.pid));
  const release=acquireFixtureLock(file);
  assert.throws(()=>acquireFixtureLock(file),new RegExp('PID '+process.pid));
  release();
  assert.ok(!existsSync(file));
  mkdirSync(file);
  writeFileSync(join(file,String(dead.pid)),'');
  const finish=acquireFixtureLock(file);
  release();
  assert.ok(existsSync(join(file,String(process.pid))));
  finish();
  for (const owner of [String(process.pid),'unknown']) {
    writeFileSync(file,owner);
    assert.throws(()=>acquireFixtureLock(file));
    assert.equal(readFileSync(file,'utf8'),owner);
  }
});

function fixture(t:TestContext) {
  const cwd=mkdtempSync(join(tmpdir(),'clct-test-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:3}));
  const root=join(cwd,'test instance');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(CLOSECHAT_|NODE_ENV|VITE_)/i.test(key)));
  env.CLOSECHAT_ROOT=root;
  const run=(args:string[],code=0)=>{
    const result=spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',timeout:30000});
    assert.equal(result.status,code,args[0]+' '+result.stderr);
    if (code && code!==1) assert.equal(result.stdout,'');
    return result;
  };
  const read=(name:string)=>readFileSync(join(root,name),'utf8');
  return {cwd,root,env,run,read};
}

test('automatic package trials refresh changed CLI code without rebuilding unchanged browser bundles',t=>{
  const {cwd}=fixture(t);
  const archive=join(cwd,'bundle.zip');
  const touch=(path:string)=>{
    const file=join(cwd,path);
    mkdirSync(join(file,'..'),{recursive:true});
    writeFileSync(file,'fixture');
    utimesSync(file,200,200);
  };
  assert.equal(trialBuild(undefined,cwd),'full');
  writeFileSync(archive,'test');
  utimesSync(archive,100,100);
  assert.equal(trialBuild(archive,cwd),'full');
  touch('packages/frontend/dist/index.html');
  touch('packages/frontend/dist-admin/admin.html');
  touch('packages/api-server/dist/cli.js');
  const stamp=()=>writeFileSync(archive+'.json',JSON.stringify({...trialInputs(cwd),archive:checksum(archive)}));
  stamp();
  touch('tests/s1/installation.test.ts');
  assert.equal(trialBuild(archive,cwd),'reuse');
  touch('scripts/build/release-runtime.mjs');
  assert.equal(trialBuild(archive,cwd),'repack');
  stamp();
  touch('deploy/transfer.mjs');
  assert.equal(trialBuild(archive,cwd),'repack');
  touch('packages/api-server/src/operations/native-services.ts');
  assert.equal(trialBuild(archive,cwd),'server');
  touch('packages/frontend/src/admin/environment.tsx');
  assert.equal(trialBuild(archive,cwd),'full');
  utimesSync(archive,Date.now()/1000+60,Date.now()/1000+60);
  assert.equal(trialBuild(archive,cwd),'full');
  stamp();
  assert.equal(trialBuild(archive,cwd),'reuse');
  writeFileSync(join(cwd,'packages/frontend/src/admin/environment.tsx'),'changed');
  assert.equal(trialBuild(archive,cwd),'full');
  stamp();
  writeFileSync(archive,'different');
  assert.equal(trialBuild(archive,cwd),'full');
});

test('trial commands keep listener preferences without inheriting another instance',()=>{
  const preferences = {CLOSECHAT_ADMIN_HOST:'::1', CLOSECHAT_HOST:'127.0.0.1',
    CLOSECHAT_DEV_HTTP_PORT:'18640', CLOSECHAT_DEV_ADMIN_PORT:'18643'};
  const parent = {...preferences, CLOSECHAT_ROOT:repositoryRoot, NODE_ENV:'production',
    CLCT_DEV_INSTANCE:'instance-test00', CLOSECHAT_DB_MYSQL_PASSWORD:'fixture', CLOSECHAT_HTTP_PORT:'18660'};
  assert.deepEqual(trialEnvironment(parent), preferences);
  assert.equal(parent.CLOSECHAT_ROOT,repositoryRoot);
});

test('workspace CLI previews use production ports and respect an explicit instance',t=>{
  const {root,env}=fixture(t);
  const entry=join(repositoryRoot,'scripts/build/installers.mjs');
  const preview=(inherited:NodeJS.ProcessEnv)=>{
    const result=spawnSync(process.execPath,[entry,'--cli','--source','setup','--dry-run','--json'],{
      cwd:repositoryRoot,env:{...inherited,CLOSECHAT_ADMIN_PORT:'18653',CLOSECHAT_DEV_ADMIN_PORT:'18643'},
      encoding:'utf8',timeout:30000,
    });
    assert.equal(result.status,0,result.stderr);
    const plan=JSON.parse(result.stdout);
    assert.equal(plan.admin.port,18653);
    return plan.root;
  };
  assert.equal(preview(env),root);
  assert.ok(!existsSync(root));
  delete env.CLOSECHAT_ROOT;
  assert.equal(preview(env),repositoryRoot);
});

test('preview has no prompts, files or implicit installation, command scopes reject ambiguous inputs',t=>{
  const {root,run,env}=fixture(t);
  assert.equal(JSON.parse(run(['--version','--json']).stdout).version,manifest.version);
  assert.match(run(['install','--help']).stdout,/--prefix/);
  assert.equal(JSON.parse(run(['setup','--dry-run','--json']).stdout).root,root);
  assert.equal(JSON.parse(run(['init','--dry-run','--json']).stdout).dry,true);
  const defaults=parseEnv(renderEnvExample());
  const dry=()=>JSON.parse(run(['install','--dev','--dry-run','--json']).stdout);
  assert.equal(dry().admin.port,Number(defaults.CLOSECHAT_DEV_ADMIN_PORT));
  assert.equal(dry().chat.port,Number(defaults.CLOSECHAT_DEV_HTTP_PORT));
  env.CLOSECHAT_DEV_ADMIN_PORT='18643';
  env.CLOSECHAT_DEV_HTTP_PORT='18640';
  env.CLOSECHAT_ADMIN_HOST='::';
  assert.deepEqual(dry().admin,{host:'::',port:18643});
  assert.match(run(['install','--dev','--dry-run']).stdout,/127\.0\.0\.1:18643\/admin\//);
  assert.equal(dry().chat.port,18640);
  assert.equal(JSON.parse(run(['setup','--dry-run','--json']).stdout).admin.port,Number(defaults.CLOSECHAT_ADMIN_PORT));
  env.CLOSECHAT_ADMIN_PORT='18653';
  env.CLOSECHAT_HTTP_PORT='18650';
  const production=JSON.parse(run(['setup','--dry-run','--json']).stdout);
  assert.deepEqual(production.admin,{host:'::',port:18653});
  assert.equal(production.chat.port,18650);
  assert.equal(dry().chat.port,18640);
  run(['init','--root=relative'],4);
  run(['init','--root',root,'--root',root],4);
  run(['init','--force'],4);
  run(['setup'],2);
  run(['setup','--listen'],2);
  run(['setup','--listen','--stop'],4);
  assert.equal(JSON.parse(run(['setup','--listen','--dry-run','--json']).stdout).root,root);
  run(['install','--dev','--listen'],2);
  run(['install','--dev'],2);
  run(['run','serve'],1);
  assert.ok(!existsSync(root));
});

test('setup preview follows the current listener, pending choices and committed instance ports',t=>{
  const {root,run}=fixture(t);
  const dir=join(root,'.local');
  mkdirSync(dir,{recursive:true});
  const preview=()=>{
    const {admin,chat}=JSON.parse(run(['setup','--listen','--dry-run','--json']).stdout);
    return [admin.port,chat.port];
  };
  writeFileSync(join(dir,'setup-listeners.json'),JSON.stringify({admin:18101,chat:18102,host:'127.0.0.1'}));
  assert.deepEqual(preview(),[18101,18102]);
  const lease=join(dir,'setup.json');
  writeFileSync(lease,JSON.stringify({port:18201,chat:18202,host:'127.0.0.1'}));
  assert.deepEqual(preview(),[18201,18202]);
  rmSync(lease);
  const env='NODE_ENV=production\nCLOSECHAT_ADMIN_PORT=18301\nCLOSECHAT_HTTP_PORT=18302\n';
  writeFileSync(join(root,'.env'),env);
  assert.deepEqual(preview(),[18301,18302]);
  assert.equal(readFileSync(join(root,'.env'),'utf8'),env);
  assert.ok(!existsSync(join(dir,'setup-ports.json')));
});

test('init from arbitrary cwd preserves custom configuration, key material, audit identity and secret redaction',t=>{
  const {root,cwd,run,read}=fixture(t);
  run(['init','--root',root]);
  assert.equal(read('.env'),renderEnvExample());
  const secret=randomBytes(18).toString('hex');
  const file=join(root,'.env');
  const oldKeys=read('.local/secrets.env');
  const key=read('.local/keys/server-rsa.pem');
  assert.match(key,/BEGIN PRIVATE KEY/);
  writeFileSync(file,read('.env').replace('CLOSECHAT_DB_MYSQL_PASSWORD=','CLOSECHAT_DB_MYSQL_PASSWORD='+secret)+'\n# keep\n');
  run(['init']);
  assert.ok(read('.env').includes(secret) && read('.env').includes('# keep'));
  assert.ok(read('.local/secrets.env')===oldKeys && read('.local/keys/server-rsa.pem')===key);
  if (process.platform!=='win32') for (const path of ['.env','.local/secrets.env','.local/keys/server-rsa.pem'])
    assert.equal(lstatSync(join(root,path)).mode & 0o077,0);
  assert.ok(!existsSync(join(cwd,'.env')));
  const output=run(['config','show','--json']).stdout;
  assert.ok(!output.includes(secret));
  const fields=JSON.parse(output);
  assert.ok(fields.some((field:{key:string;value:unknown})=>field.key==='CLOSECHAT_DB_MYSQL_PASSWORD' && field.value===null));
  const audit=read('.local/operations.jsonl');
  assert.ok(!audit.includes(secret));
  const records=audit.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(records.map(item=>item.result),['started','completed','started','completed']);
  assert.ok(records[0].actor && records[0].request===records[1].request && records[0].request!==records[2].request);
  assert.ok(JSON.parse(run(['config','validate','--json']).stdout).valid);
  assert.equal(JSON.parse(run(['doctor','--json'],1).stdout).checks.find((item:{id:string})=>item.id==='database').ok,false);
});

test('preview and input redirection cannot trigger changes, issue a token, or connect a migration',t=>{
  const {root,read,run}=fixture(t);
  run(['init']);
  const before=read('.env');
  const preview=['config','set','CLOSECHAT_MEDIA_MULTIPART','0'];
  assert.equal(JSON.parse(run([...preview,'--json']).stdout).applied,false);
  run([...preview,'--confirm'],2);
  run(['config','set','CLOSECHAT_HTTP_PORT','1234'],4);
  run(['config','set','CLOSECHAT_REDIS_URL','invalid'],4);
  run(['db','sync','--confirm'],4);
  run(['db','sync','--digest='+'f'.repeat(64),'--confirm'],2);
  for (const args of [['admin','token'],['admin','reset-mfa','example','--confirm'],['rollback','--confirm'],
    ['service','install','--confirm'],['service','remove','--confirm']]) run(args,2);
  assert.equal(read('.env'),before);
  assert.ok(!existsSync(join(root,'.local/db-plan.json')));
  assert.equal(read('.local/operations.jsonl').trim().split('\n').length,2);
});

test('health validates both roles independently and never treats the setup panel as production',async t=>{
  const {root,cwd,env,run}=fixture(t);
  run(['init']);
  let admin='setup';
  async function listen(role:()=>string) {
    const server=createServer((req,res)=>{
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({code:0,data:req.url==='/health/live'?{service:role(),status:'live',pid:process.pid}:{bootstrapAvailable:true}}));
    });
    await once(server.listen(0,'127.0.0.1'),'listening');
    t.after(()=>{ server.closeAllConnections(); server.close(); });
    const address=server.address();
    assert.ok(address && typeof address!=='string');
    return String(address.port);
  }
  env.CLOSECHAT_HOST=env.CLOSECHAT_ADMIN_HOST='127.0.0.1';
  env.CLOSECHAT_DEV_HTTP_PORT=await listen(()=>'chat');
  env.CLOSECHAT_DEV_ADMIN_PORT=await listen(()=>admin);
  const health=()=>promisify(execFile)(process.execPath,[cli,'health','--json'],{cwd,env});
  for (const wrong of ['setup','chat']) {
    admin=wrong;
    await assert.rejects(health(),(error:{stdout:string;code:number})=>{
      const {services}=JSON.parse(error.stdout);
      return error.code===1 && services[0].live && !services[1].live && services[1].configuring===(wrong==='setup');
    });
  }
  admin='admin';
  const result=JSON.parse((await health()).stdout);
  assert.equal(result.root,root);
  assert.equal(result.services[1].bootstrapAvailable,true);
  assert.match(result.services[1].entry,/\/admin\/$/);
});

test('only an active managed installation may register user services after setup',t=>{
  const base=mkdtempSync(join(tmpdir(),'clct-slot-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const program=join(base,'versions','one'),root=join(base,'instance');
  mkdirSync(program,{recursive:true});
  writeFileSync(join(base,'active'),'one\n');
  assert.equal(installationStartup(program,root),'manual');
  const marker=join(program,'.clct-native');
  for (const mode of ['','portable','managed']) {
    writeFileSync(marker,'0.1.0\n'+mode+'\n');
    assert.equal(installationStartup(program,root),mode==='managed'?'managed':'portable');
  }
  writeFileSync(join(base,'active'),'two\n');
  assert.throws(()=>installationStartup(program,root));
});

test('task scheduler registration prepares two hidden user jobs without invoking the scheduler',{skip:process.platform!=='win32'},()=>{
  // No task cmdlet is loaded. Exercise the generated script with in-memory substitutes.
  const script=[
    "$ErrorActionPreference = 'Stop'",
    "$env:CLCT_INSTALL = 'C:\\Fixture application'",
    "function Get-ScheduledTask { return $null }",
    "function Stop-ScheduledTask { throw 'unexpected stop' }",
    "function Unregister-ScheduledTask { throw 'unexpected removal' }",
    "function New-ScheduledTaskAction { param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory} }",
    "function New-ScheduledTaskTrigger { }",
    "function New-ScheduledTaskPrincipal { }",
    "function New-ScheduledTaskSettingsSet { }",
    "function Register-ScheduledTask { param($TaskName,$Action,$Description) if (!(& $owned ([pscustomobject]@{Description=$Description;Actions=@($Action)}))) { throw 'identity' }; $jobs[$TaskName]=$Action }",
    "function Start-ScheduledTask { param($TaskName) $jobs[$TaskName].Arguments }",
    '$jobs = @{}',
    taskRegistration(false),
  ].join('\n');
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  const actions=result.stdout.trim().split(/\r?\n/);
  assert.equal(actions.length,2);
  for (const [i,role] of ['serve','admin'].entries()) {
    assert.match(actions[i]!,/-WindowStyle Hidden/);
    assert.ok(actions[i]!.includes('clct.cmd run '+role));
  }
});

test('platform instructions and services use separate roles, recovery policy and no embedded credentials',()=>{
  const user=managerFor('linux',1000);
  const scope=setupScope('/path to/node','/path to/cli.js',true,user);
  assert.ok(scope.includes('--scope') && scope.includes('--user'));
  assert.deepEqual(scope.slice(-4),['/path to/node','/path to/cli.js','setup','--listen']);
  const linux=definition('/home/Application Data','admin',user).body;
  assert.match(linux,/After=closechat-chat\.service/);
  assert.doesNotMatch(linux,/Requires=|PASSWORD|SECRET/);
  assert.match(linux,/Restart=on-failure/);
  assert.match(linux,/run admin/);
  const mac=definition('/Users/test & me','chat',managerFor('darwin',501)).body;
  assert.match(mac,/&amp;/);
  assert.match(mac,/<string>serve<\/string>/);
  for (const os of ['linux','win32','darwin'] as const) {
    assert.match(prerequisite('MySQL','127.0.0.1',3306,[],os).commands.join(' '),/mysql/i);
    assert.match(prerequisite('Redis','127.0.0.1',6379,[],os).commands.join(' '),/redis/i);
    assert.match(serviceInstructions(managerFor(os)),/admin/);
  }
});

test('a macOS system install uses LaunchDaemons, a desktop install uses its login domain',()=>{
  const system=managerFor('darwin',0), desktop=managerFor('darwin',501);
  assert.equal(definition('/app','admin',system).file,join('/Library/LaunchDaemons','org.closechat.admin.plist'));
  assert.ok(definition('/app','admin',desktop).file.endsWith(join('Library','LaunchAgents','org.closechat.admin.plist')));
  assert.match(serviceInstructions(system),/kickstart -k system\/org\.closechat\.admin/);
  assert.match(serviceInstructions(desktop),/kickstart -k gui\/501\/org\.closechat\.admin/);
});

for (const uid of [0,1000]) test('Linux setup, registration and maintenance use one systemd scope for uid '+uid,async t=>{
  const {cwd,root}=fixture(t);
  const user=uid!==0;
  const manager=managerFor('linux',uid);
  const admin=definition(root,'admin',manager);
  assert.equal(admin.file.endsWith(join('systemd','user','closechat-admin.service')),user);
  if (!user) assert.equal(admin.file,join('/etc/systemd/system','closechat-admin.service'));
  assert.ok(admin.body.includes('WantedBy='+(user?'default':'multi-user')+'.target'));
  assert.equal(serviceInstructions(manager).includes('--user'),user);
  assert.deepEqual(setupScope('/node','/cli',false,manager),
    [...(user?['--user']:[]),'--scope','--quiet','--collect','/node','/cli','setup']);

  const local={...manager,directory:join(cwd,'units')};
  const active=new Set<string>();
  const calls:string[]=[];
  const spawn=t.mock.method(childProcess,'spawnSync',(command:string,args:string[])=>{
    const ok=(stdout='')=>({status:0,stdout});
    calls.push([command,...args].join(' '));
    if (command==='systemd-run') return ok();
    if (command==='loginctl') return ok('yes');
    assert.equal(command,'systemctl');
    assert.equal(args.includes('--user'),user);
    const [op,name,...rest]=args.filter(arg=>arg!=='--user');
    if (op==='enable') rest.forEach(unit=>active.add(unit));
    if (op==='disable') rest.forEach(unit=>active.delete(unit));
    if (op==='stop') active.delete(name);
    if (op==='start') active.add(name);
    if (op==='show' && name.startsWith('closechat-')) {
      const path=join(local.directory,name+'.service');
      return ok('FragmentPath='+path+'\nActiveState='+(active.has(name)?'active':'inactive')+'\nMainPID=123');
    }
    return ok();
  });
  syncBuiltinESMExports();
  t.after(()=>{ spawn.mock.restore(); syncBuiltinESMExports(); });
  prepareSystemd(local);
  assert.equal(calls.some(line=>line.startsWith('loginctl ')),user);
  registerServices(root,false,local);
  assert.deepEqual([...active],['closechat-chat','closechat-admin']);
  const probe=async()=>({live:true,pid:123});
  const jobs=runningServices(root,probe,local);
  assert.equal(jobs.length,2);
  jobs[1]!.stop();
  assert.deepEqual(runningServices(root,probe,local).map(job=>job.role),['chat']);
  jobs[1]!.start();
  assert.ok(await jobs[1]!.healthy());
  assert.throws(()=>registerServices(join(cwd,'other'),true,local),/服务定义/);
  registerServices(root,true,local);
  assert.equal(active.size,0);
  assert.ok(!existsSync(definition(root,'admin',local).file));
});

test('release assembly rejects incomplete sets and binds mirrored downloads to the original archive',t=>{
  const {cwd}=fixture(t);
  assert.throws(()=>installers(cwd));
  for (const os of ['linux','macos','windows']) writeFileSync(join(cwd,'closechat-'+manifest.version+'-'+os+(os==='windows'?'.zip':'.tar.gz')),os);
  assert.throws(()=>installers(cwd,undefined,'https://127.0.0.1:8000'));
  assert.throws(()=>installers(cwd,join(cwd,'archive'),'https://example.org'));
  const sums=installers(cwd);
  assert.equal(sums.length,6);
  for (const [index,ext] of ['sh','sh','ps1'].entries()) {
    const script=readFileSync(join(cwd,'install.'+ext),'utf8');
    assert.ok(script.includes(sums[index].slice(0,64)));
    assert.ok(script.includes(manifest.version));
    assert.doesNotMatch(script,/@[A-Z0-9]+@|\/latest\/|\/main\/|--insecure|127\.0\.0\.1/);
    assert.ok(script.includes('progressLine') && script.includes('CLCT_NODE_MIRROR'));
    assert.match(script,/\[Y\/回车\].*覆盖安装（保留数据）.*\[N\].*取消/);
    assert.doesNotMatch(script,/已备份，继续|保持现状（默认）|\\x1b\[(?:2K|\?25[lh])/);
    assert.ok(script.includes('https://github.com/') && script.includes('/releases/download'));
    assert.ok(script.includes('--proto-redir') && script.includes('=https'));
    assert.equal(new Set(script.match(/[a-f0-9]{64}/g)).size,ext==='ps1'?3:6);
  }
});

test('the installation host serves the checked release bytes and the stable entry without extra release assets', t=>{
  const {cwd,root,env}=fixture(t);
  const files=['linux','macos','windows'].map(archiveName);
  for (const file of files) writeFileSync(join(cwd,file),'fixture '+file);
  const base='https://get.example.org/closechat';
  const node='https://get.example.org/node';
  for (const bad of ['http://example.org',base+'/../test',base+'?token=secret',base+"'/",base+'/$HOME']) {
    assert.throws(()=>installationSite(cwd,root,{base:bad}));
    assert.ok(!existsSync(root));
  }
  assert.equal(installationSite(cwd,root,{base:base+'/',node}),base);
  const tagged=join(root,'v'+manifest.version);
  const entries=files.map(file=>checksum(join(tagged,file))+'  '+file);
  assert.equal(readFileSync(join(cwd,'SHA256SUMS'),'utf8'),entries.join('\n')+'\n');
  assert.ok(!existsSync(join(cwd,'install.ps1')));
  const stable=!manifest.version.includes('-');
  const channel=JSON.parse(readFileSync(join(tagged,stable?'stable.json':'prerelease.json'),'utf8'));
  assert.equal(existsSync(join(root,'channel','stable.json')),stable);
  if (stable) assert.equal(checksum(join(root,'channel','stable.json')),checksum(join(tagged,'stable.json')));
  for (const ext of ['sh','ps1']) {
    const name='install.'+ext;
    const source=join(tagged,name);
    assert.equal(channel.manifest.scripts[name],checksum(source));
    const script=readFileSync(source,'utf8');
    assert.ok(script.includes(base) && script.includes(node));
    assert.equal(existsSync(join(root,name)),stable);
    if (stable && ext==='sh') assert.equal(checksum(join(root,name)),checksum(source));
    if (stable && ext==='ps1') {
      const entry=readFileSync(join(root,name),'utf8');
      assert.match(entry,/^[\x00-\x7f]+$/);
      assert.ok(entry.includes(base+'/v'+manifest.version+'/install.ps1'));
      assert.ok(entry.includes(checksum(source)));
    }
    if (ext==='sh') {
      // Older shells can treat the first byte of adjacent UTF-8 text as part of the variable name.
      const ambiguous=script.match(/\$[a-zA-Z_][a-zA-Z_0-9]*[^\x00-\x7f]/u);
      assert.equal(ambiguous?.[0],undefined,'Brace shell variables immediately before non-ASCII text');
    }
    if (ext==='sh' && process.platform!=='win32') {
      const pipe=(input:string,...options:string[])=>spawnSync('bash',['-s','--','--dry-run',...options],{
        input,env:{...env,HOME:cwd,CLCT_MIRROR:''},encoding:'utf8',
      });
      const result=pipe(script);
      assert.equal(result.status,0,result.stderr);
      assert.ok(result.stderr.includes(base+'/v'+manifest.version+'/'));
      const npx=pipe('pnpm() { return 1; }\nnpx() { return 1; }\n'+script);
      assert.equal(npx.status,0,npx.stderr);
      assert.ok(npx.stderr.includes(manifest.packageManager+'（必要时通过 npx 获取）'),npx.stderr);
      const download=pipe([
        'command() {',
        '  case "$*" in "-v pnpm"|"-v npx") echo "Unexpected probe: $*" >&2; exit 1 ;; esac',
        '  builtin command "$@"',
        '}',
        script,
      ].join('\n'),'--download-only');
      assert.equal(download.status,0,download.stderr);
      const partial=pipe(script.slice(0,script.indexOf('preflight()')));
      assert.notEqual(partial.status,0);
      assert.ok(!partial.stderr.includes(base));
    }
  }
});

test('Windows web entry decodes a verified script and isolates its variables', {skip:process.platform!=='win32' || manifest.version.includes('-')}, async t=>{
  const {cwd,root}=fixture(t);
  for (const platform of ['linux','macos','windows']) writeFileSync(join(cwd,archiveName(platform)),platform);
  const base='https://get.example.org';
  installationSite(cwd,root,{base});
  const script=readFileSync(join(root,'v'+manifest.version,'install.ps1'));
  const entry=readFileSync(join(root,'install.ps1'),'utf8');
  let corrupt=false;
  const requests:string[]=[];
  const server=createServer((request,response)=>{
    requests.push(request.url!);
    response.setHeader('Content-Type','application/octet-stream');
    if (request.url==='/install.ps1') response.end(entry.replaceAll(base,origin));
    else if (request.url==='/v'+manifest.version+'/install.ps1') response.end(corrupt?'throw 1':script);
    else response.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const origin='http://127.0.0.1:'+address.port;
  // Reject the source before probing or changing the host, even on a real installation.
  const run=async()=>{
    requests.length=0;
    const command=[
      "$ErrorActionPreference='Stop'",
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
      "$version='outer'",
      "try { irm "+origin+"/install.ps1 | iex } catch { Write-Output $_.Exception.Message }",
      "if ($version -ne 'outer') { throw 'caller scope changed' }",
    ].join('; ');
    const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-Command',command],{
      cwd,env:{...process.env,CLCT_MIRROR:'http://invalid.example.org'},windowsHide:true,timeout:20000,
    });
    assert.deepEqual(requests,['/install.ps1','/v'+manifest.version+'/install.ps1']);
    return stdout;
  };
  assert.match(await run(),/[\u4e00-\u9fff].*HTTPS/);
  corrupt=true;
  assert.match(await run(),/SHA-256/);
});

test('passive listener checks distinguish missing daemons, WSL forwarding and unrelated port owners',()=>{
  const table=listeners('win32',[
    ' TCP 127.0.0.1:3306 0.0.0.0:0 LISTENING 131',
    ' TCP [::]:18983 [::]:0 LISTENING 134',
    ' TCP 127.0.0.1:6379 0.0.0.0:0 LISTENING 132',
    ' TCP 127.0.0.1:3306 127.0.0.1:55113 ESTABLISHED 133',
  ].join('\n'),'"wslrelay.exe","131"\n"redis-server.exe","132"\n"mysqld.exe","133"');
  assert.equal(table.length,3);
  const mysql=prerequisite('MySQL','127.0.0.1',3306,table,'win32');
  assert.equal(mysql.detected,false);
  assert.equal(mysql.state,'forwarded');
  assert.ok(!mysql.commands.some(item=>item.includes(' install ')));
  assert.ok(prerequisite('Redis','127.0.0.1',6379,table,'win32').detected);
  assert.equal(table.find(row=>row.pid===134)?.host,'::');
  const linux=listeners('linux','LISTEN 0 511 127.0.0.1:3306 0.0.0.0:* users:(("mysqld",pid=1,fd=1))');
  assert.ok(prerequisite('MySQL','127.0.0.1',3306,linux,'linux').detected);
  const mac=listeners('darwin','redis-ser 12 user 6u IPv4 0 0t0 TCP 127.0.0.1:6379 (LISTEN)');
  assert.ok(prerequisite('Redis','127.0.0.1',6379,mac,'darwin').detected);
  assert.equal(prerequisite('Redis','cache.example.org',6379,mac,'darwin').commands.length,0);
  assert.equal(prerequisite('Redis','127.0.0.1',6379,undefined,'linux').state,'unknown');
});

test('switching between source and archive rehearsals revokes only the old setup lease',async t=>{
  const {cwd,root}=fixture(t);
  const parent=join(cwd,'.local/install-tests');
  mkdirSync(parent,{recursive:true});
  const source=mkdtempSync(join(parent,'instance-'));
  const release=mkdtempSync(join(parent,'instance-'));
  const instance=join(release,'instance');
  writeFileSync(join(release,'active'),'slot');
  for (const path of [source,instance]) mkdirSync(join(path,'.local'),{recursive:true});
  await selectDebugInstance(cwd,source);
  assert.equal(debugRoot(cwd),source);
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  server.close();
  await once(server,'close');
  assert.ok(address && typeof address!=='string');
  const marker=JSON.stringify({port:address.port,pid:process.pid});
  const lease=(path:string)=>join(path,'.local/setup.json');
  writeFileSync(lease(source),marker);
  await assert.rejects(selectDebugInstance(cwd,root));
  assert.ok(existsSync(lease(source)));
  await selectDebugInstance(cwd,release);
  assert.equal(debugRoot(cwd),instance);
  assert.ok(!existsSync(lease(source)));
  writeFileSync(lease(instance),marker);
  await selectDebugInstance(cwd,source);
  assert.equal(debugRoot(cwd),source);
  assert.ok(!existsSync(lease(instance)));
});

test('a busy listener keeps its owner and suggests distinct nearby ports only on a conflict',async t=>{
  const server=createServer();
  await once(server.listen(0,'127.0.0.1'),'listening');
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const busy=address.port;
  const admin={host:'127.0.0.1',port:busy};
  const chat={host:admin.host,port:busy===65535?busy-1:busy+1};
  const {conflicts,ports}=await suggestPorts(admin,chat,undefined,[
    {host:'::1',port:busy,pid:1,process:'other'},
    {host:admin.host,port:busy,pid:process.pid,process:'test'},
  ]);
  assert.equal(conflicts[0]?.reason,'occupied');
  assert.equal(conflicts[0]?.pid,process.pid);
  assert.equal(conflicts[0]?.error?.code,'EADDRINUSE');
  assert.ok(conflicts[0]?.error?.stack);
  assert.ok(server.listening);
  assert.equal(admin.port,busy);
  assert.notEqual(ports.admin,busy);
  assert.notEqual(ports.chat,ports.admin);
  const next=await suggestPorts({...admin,port:ports.admin},{...chat,port:ports.chat});
  assert.deepEqual(next,{ports,conflicts:[]});
});

test('a wildcard covers both occupied loopback ports even when the OS permits a second, wildcard bind',async t=>{
  const sockets=[createServer(),createServer()];
  t.after(()=>{for (const socket of sockets) if (socket.listening) socket.close();});
  const table=await Promise.all(sockets.map(async socket=>{
    await once(socket.listen(0,'127.0.0.1'),'listening');
    const endpoint=socket.address();
    assert.ok(endpoint && typeof endpoint==='object');
    return {host:endpoint.address,port:endpoint.port,pid:process.pid,process:'test'};
  }));
  const admin={host:'0.0.0.0',port:table[0]!.port};
  const chat={host:'0.0.0.0',port:table[1]!.port};
  const {conflicts}=await suggestPorts(admin,chat,undefined,table);
  assert.deepEqual(conflicts.map(item=>item.service),['admin','chat']);
  assert.deepEqual(conflicts.map(item=>item.port),[admin.port,chat.port]);
  assert.ok(conflicts.every(item=>item.error?.code==='EADDRINUSE' && item.pid===process.pid));
  const lines=conflictLines(conflicts,100).map(stripVTControlCharacters);
  assert.deepEqual(lines.slice(0,2),conflicts.map(item=>item.error!.message));
  assert.ok(lines.slice(3).every(line=>line.includes('PID '+process.pid)));
  await Promise.all(sockets.map(socket=>new Promise<void>(resolve=>socket.close(()=>resolve()))));
  assert.deepEqual((await suggestPorts(admin,chat,undefined,[])).conflicts,[]);
});

test('both diagnostics precede aligned process rows, with compact output for narrow terminals',()=>{
  const issues:Parameters<typeof conflictLines>[0]=[
    {service:'admin',host:'::',port:18001,pid:231,reason:'occupied',suggested:18002,error:Error('listen EADDRINUSE :::18001')},
    {service:'chat',host:'0.0.0.0',port:8090,pid:9897,reason:'occupied',suggested:8091,error:Error('listen EADDRINUSE 0.0.0.0:8090')},
  ];
  const wide=conflictLines(issues,100).map(stripVTControlCharacters);
  assert.deepEqual(wide.slice(0,2),issues.map(item=>item.error!.message));
  assert.equal(wide[2],'');
  const [admin,chat]=wide.slice(3);
  assert.ok(admin && chat);
  assert.equal(admin.indexOf('PID 231'),chat.indexOf('PID 9897'));
  assert.equal(admin.indexOf('18002'),chat.indexOf('8091'));
  const narrow=conflictLines(issues,48).map(stripVTControlCharacters);
  assert.deepEqual(narrow.slice(0,3),wide.slice(0,3));
  assert.ok(narrow[3]?.includes('[::]:18001') && narrow[4]?.includes('PID 231'));
  assert.ok(narrow[5]?.includes('0.0.0.0:8090') && narrow[6]?.includes('PID 9897'));
  const env={...process.env,FORCE_COLOR:'1'};
  delete env.NO_COLOR;
  const script="import {conflictLines} from './packages/api-server/src/operations/installation.ts';"+
    "process.stdout.write(JSON.stringify(conflictLines(JSON.parse(process.argv[1]),100)))";
  const result=spawnSync(process.execPath,['--input-type=module','-e',script,
    JSON.stringify(issues.map(item=>({...item,error:{message:item.error!.message}})))],
    {cwd:repositoryRoot,env,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const colored=JSON.parse(result.stdout) as string[];
  assert.deepEqual(colored.map(stripVTControlCharacters),wide);
  for (const line of colored.slice(0,2)) assert.match(line,/^\x1b\[31mlisten EADDRINUSE.*\x1b\[39m$/);
  for (const line of colored.slice(3)) assert.match(line,/\x1b\[31m[^\x1b]+\x1b\[39m/);
});

test('the terminal echoes listener input before Enter and handles editing and cancellation',async t=>{
  for (const cancel of [false,true]) {
    const input=new PassThrough();
    const output=Object.assign(new PassThrough(),{isTTY:true,columns:100});
    t.after(()=>{input.destroy();output.destroy();});
    let screen='';
    output.on('data',chunk=>{screen+=chunk;});
    const result=promptListeners({
      admin:{host:'127.0.0.1',port:17883},chat:{host:'127.0.0.1',port:17880},
      sandbox:true,chooseScope:true,readPorts:()=>[],
    },{input,output});
    input.write('2');
    assert.ok(stripVTControlCharacters(screen).endsWith('2'));
    input.write('\x7fQ');
    assert.ok(stripVTControlCharacters(screen).endsWith('Q'));
    if (cancel) {
      input.write('\x03');
      await assert.rejects(result,{exit:130});
    } else {
      input.write('\r');
      assert.equal(await result,false);
      assert.match(screen,/Q\r?\n$/);
    }
  }
});

test('a wizard draft cannot redirect its isolated database, cache or storage',()=>{
  const initial={CLOSECHAT_DB_LAYOUT:'single',CLOSECHAT_DB_MYSQL_HOST:'127.0.0.1',
    CLOSECHAT_DB_MYSQL_PORT:'46123',CLOSECHAT_DB_MYSQL_DATABASE:'closechat_test',
    CLOSECHAT_REDIS_URL:'redis://127.0.0.1:46124/15'};
  validateTrial({...initial,CLOSECHAT_DB_MYSQL_USER:'fixture',CLOSECHAT_MEDIA_MULTIPART:'0'},initial);
  for (const key of Object.keys(initial)) assert.throws(()=>validateTrial({...initial,[key]:'changed'},initial));
  assert.throws(()=>validateTrial({...initial,CLOSECHAT_DATA_ROOT:'../outside'},initial));
  assert.throws(()=>validateTrial({...initial,CLOSECHAT_S3_BUCKET:'example'},initial));
});

test('listener scope must be selected before port conflicts, retries and cancellation stay in their step',async t=>{
  const server=createServer();
  await once(server.listen(0,'127.0.0.1'),'listening');
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const busy=address.port;
  const options={
    admin:{host:'0.0.0.0',port:busy},chat:{host:'127.0.0.1',port:busy},
    sandbox:true,chooseScope:true,readPorts:()=>[{port:busy,pid:process.pid,process:'test'}],
  };
  const pages:string[][]=[];
  const display=(_title:string,lines:string[])=>pages.push(lines);
  let step=0;
  const confirmed=await selectListeners(options,{async ask(title,fallback,valid){
    switch (++step) {
      case 1:
        assert.equal(fallback,'');
        assert.equal(valid(''),false);
        assert.equal(valid('P'),false);
        assert.ok(valid('1') && valid('127.0.0.1') && valid('::') && valid('q'));
        assert.ok(pages[0]!.every(row=>!row.includes('PID ')));
        return '1';
      case 2:
      case 5:
        assert.equal(fallback,'');
        assert.ok(valid('r') && valid('C') && !valid(String(busy)));
        assert.doesNotMatch(stripVTControlCharacters(title),/Q/i);
        assert.equal(options.admin.port,busy);
        return 'c';
      case 3:
        assert.equal(options.admin.host,'127.0.0.1');
        assert.notEqual(Number(fallback),busy);
        assert.ok(!valid('0') && !valid('65536') && !valid('r') && !valid('c') && valid('Q'));
        return String(busy);
      case 4:
      case 6:
      case 7:
        assert.ok(valid(fallback));
        return fallback;
      default: throw Error('extra prompt');
    }
  }},display);
  assert.ok(confirmed && server.listening);
  assert.equal(step,7);
  assert.equal(pages.length,5);
  assert.ok(pages[1]!.some(line=>line.includes('PID '+process.pid)));
  assert.ok(pages[1]!.some(line=>line.includes('EADDRINUSE') && line.includes('127.0.0.1:'+busy)));
  for (const page of [pages[2]!,pages[4]!]) assert.doesNotMatch(page.join('\n'),/EADDRINUSE|PID |\b[RCQ]\b/);
  assert.notEqual(options.admin.port,busy);
  assert.notEqual(options.chat.port,busy);
  assert.notEqual(options.admin.port,options.chat.port);
  assert.ok(await selectListeners({...options,chooseScope:false},{ask:async()=>{throw Error('unexpected prompt')}},display));
  for (const answers of [['q'],['1','Q'],['127.0.0.1','', 'q']]) {
    assert.equal(await selectListeners(options,{async ask(_title,fallback,valid){
      assert.ok(answers.length);
      const value=answers.shift() || fallback;
      assert.ok(valid(value));
      return value;
    }},display),false);
    assert.equal(answers.length,0);
  }
});

test('the conflict prompt retries the original pair and refreshes the owner before offering port inputs',async t=>{
  const server=createServer();
  await once(server.listen(0,'127.0.0.1'),'listening');
  t.after(()=>{if (server.listening) server.close();});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const busy=address.port;
  const admin={host:'127.0.0.1',port:busy};
  const chat={host:admin.host,port:busy===65535?busy-1:busy+1};
  const before={...admin};
  const pages:string[][]=[];
  let calls=0;
  let owner=111;
  const confirmed=await selectListeners({
    admin,chat,sandbox:true,chooseScope:true,
    readPorts:()=>server.listening?[{port:busy,process:'test',pid:owner}]:[],
  },{async ask(_title,fallback,valid){
    assert.deepEqual(admin,before);
    switch (++calls) {
      case 1: return '1';
      case 2:
        assert.ok(valid('R') && valid('c') && !valid(String(busy)));
        assert.equal(fallback,'');
        assert.ok(pages.at(-1)?.some(line=>line.includes('PID '+owner)));
        owner++;
        return 'R';
      case 3:
        assert.ok(pages.at(-1)?.some(line=>line.includes('PID '+owner)));
        assert.ok(valid('r'));
        await new Promise<void>(resolve=>server.close(()=>resolve()));
        return 'r';
      case 4:
        assert.equal(Number(fallback),busy);
        assert.ok(!valid('R'));
        assert.ok(pages.at(-1)?.every(line=>!line.includes('PID ') && !line.includes('EADDRINUSE')));
        return fallback;
      case 5: return fallback;
      default: throw Error('extra prompt');
    }
  }},(_title,lines)=>pages.push(lines));
  assert.ok(confirmed);
  assert.equal(calls,5);
  assert.deepEqual(admin,before);
});

test('a trial reservation on another interface has no invented socket exception and no unusable default',async()=>{
  const admin={host:'127.0.0.1',port:19833};
  const chat={host:admin.host,port:19880};
  const table=Array.from({length:33},(_,i)=>({host:'::1',port:admin.port+i,process:'test',pid:444}));
  const {conflicts}=await suggestPorts(admin,chat,undefined,table,true);
  assert.equal(conflicts[0]?.suggested,undefined);
  assert.ok(!conflicts[0]?.error);
  let prompts=0;
  const result=await selectListeners({admin,chat,sandbox:true,chooseScope:false,readPorts:()=>table},
    {async ask(_title,fallback,valid){
      assert.equal(fallback,'');
      if (++prompts===1) {
        assert.ok(valid('r') && valid('c'));
        return 'c';
      }
      assert.ok(!valid('') && !valid('r') && valid('q'));
      return 'q';
    }},()=>{});
  assert.equal(result,false);
  assert.equal(prompts,2);
  assert.equal(admin.port,19833);
});

test('startup, setup and status group administration and chat links by reachability',()=>{
  const adapters=[
    {name:'eth0',address:'192.0.2.7',internal:false,family:'IPv4' as const},
    {name:'Docker',address:'192.0.2.8',internal:false,family:'IPv4' as const},
    {name:'eth1',address:'2001:db8::7',internal:false,family:'IPv6' as const},
  ];
  const admin={name:'admin' as const,host:'::',port:18983,path:'/console/'};
  const view=entryLines(admin,process.stdout,adapters).join('\n');
  assert.ok(view.includes('http://[2001:db8::7]:18983/console/'));
  assert.ok(view.includes('http://192.0.2.7:18983/console/') && !view.includes('192.0.2.8'));
  assert.doesNotMatch(view,/http:\/\/\[::\]|·/);
  const production=entryLines({...admin,publicOrigin:'https://panel.example.org'},process.stdout,adapters).join('\n');
  assert.ok(production.includes('https://panel.example.org/console/') && !production.includes('http://'));
  const chat=entryLines({name:'chat',host:'127.0.0.1',port:18980,path:'/'},process.stdout,adapters).join('\n');
  assert.ok(chat.includes('http://127.0.0.1:18980/') && !chat.includes('192.0.2'));
});

test('panel preview follows the selected interface while setup and SSH use the verified local origin',()=>{
  const port=18983;
  const url='http://127.0.0.1:'+port+'/console/';
  const chat={host:'127.0.0.1',port:18980};
  const session={key:'test-only',expires:Date.now()+60000};
  const lan={name:'eth0',address:'10.1.2.3',family:'IPv4' as const,internal:false};
  const wan={...lan,address:'45.1.2.3',name:'eth1'};
  const ipv6={...lan,address:'2400::3',family:'IPv6' as const};
  const adapters=[lan,wan,ipv6];
  const render=(host:string,interfaces=adapters)=>stripVTControlCharacters(
    setupResult(url,{host,port},chat,false,session,interfaces));
  const first=(view:string)=>view.split(session.key)[0]!.match(/http:\/\/\S+/g);
  const dual=render('::');
  assert.deepEqual(first(dual),['http://[2400::3]:18983/console/',url]);
  assert.ok(dual.includes('ssh -N -L 127.0.0.1:18983:127.0.0.1:18983 '));
  const only4=render('0.0.0.0');
  assert.deepEqual(first(only4),['http://45.1.2.3:18983/console/',url]);
  assert.match(only4,/IPv4\s+http:\/\/45\.1\.2\.3:18983/);
  assert.ok(only4.includes(lan.address) && !only4.includes(ipv6.address));
  const fallback=render('::',[lan]);
  assert.deepEqual(first(fallback),['http://10.1.2.3:18983/console/',url]);
  assert.match(fallback,/IPv4[^\n]*NAT/);
  assert.deepEqual(first(render('::',[])),[url]);
  assert.ok(!render(lan.address).includes(wan.address));
  assert.ok(!render('127.0.0.1').includes(lan.address));
});

test('installation page preserves scrollback, letterforms and the project tagline across terminal widths',()=>{
  const text = '-你 的 对 话　　由 你 托 管-';
  const cells = (line:string)=>Array.from(line).reduce((sum,c)=>sum+(c.charCodeAt(0)>127?2:1),0);
  assert.equal(installationPage(120,30,false),'');
  for (const width of [24,26,28,29,40,50,51,80,145]) {
    const page=installationPage(width,30,true);
    assert.ok(page.startsWith('\n'.repeat(30)+'\x1b[H'));
    assert.doesNotMatch(page,/\x1b\[[23]J|\x1b\[\?1049|·/);
    const lines=stripVTControlCharacters(page).trimEnd().split('\n').slice(30);
    assert.ok(lines.every(row=>cells(row)<width),String(width));
    if (width>=29) assert.equal(lines.at(-1)!.trim(),text);
    if (width>=51) {
      assert.equal(lines.length,7);
      assert.equal(lines[0]!.match(/________/g)?.length,2);
      assert.equal(cells(lines[2]!)-cells(text),2*lines.at(-1)!.indexOf('-'));
    } else if (width>=26) {
      assert.ok(lines[0]!.includes('________') && lines[5]!.includes('________'));
    } else assert.equal(lines[0]!.trim(),'CloseChat');
  }
});

test('terminal deadlines show the local calendar date, time and UTC offset of the same instant',()=>{
  const instant = new Date('2026-12-31T20:47:12.103Z');
  const deadline = localDeadline(instant.getTime());
  const offset = -instant.getTimezoneOffset();
  const two = (n:number)=>String(n).padStart(2,'0');
  const zone = offset ? 'GMT'+(offset<0?'-':'+')+two(Math.floor(Math.abs(offset)/60))+':'+two(Math.abs(offset)%60) : 'GMT';
  assert.ok(deadline.includes(instant.getFullYear()+'年'+(instant.getMonth()+1)+'月'+instant.getDate()+'日'));
  assert.ok(deadline.includes(instant.toTimeString().slice(0,8)));
  assert.ok(deadline.includes(zone));
});

test('installation output keeps standalone headings, usable addresses and expiry recovery in both modes',()=>{
  const url='http://127.0.0.1:18183/admin/';
  const admin={host:'127.0.0.1',port:18183};
  const chat={host:'127.0.0.1',port:18180};
  const session={key:'test-credential',expires:new Date(2027,3,1,16,30).getTime()};
  for (const sandbox of [true,false]) {
    const raw=setupResult(url,admin,chat,sandbox,session);
    assert.ok(!raw.includes('\x1b[1m'));
    const view=stripVTControlCharacters(raw);
    const lines=view.split(/\r?\n/);
    const headings=lines.filter(line=>line.endsWith('：'));
    assert.ok(headings.length>=6);
    for (const heading of headings) {
      assert.ok(!heading.startsWith(' ') && lines[lines.indexOf(heading)+1]!.startsWith('  '));
    }
    for (const value of [url,session.key]) {
      const index=lines.indexOf('  '+value);
      assert.ok(index>0 && lines[index-1]!.endsWith('：'));
    }
    const expiry=localDeadline(session.expires);
    assert.ok(lines[lines.indexOf('  '+session.key)+1]!.includes(expiry));
    assert.equal(view.split(session.key).length,2);
    assert.ok(view.includes('http://127.0.0.1:18180/'));
    for (const action of ['status','doctor','setup','setup --listen','setup --stop']) {
      assert.ok(lines.some(line=>line.startsWith('  '+(sandbox?'pnpm cli':'clct')+' '+action+'  ')));
    }
    assert.equal(view.includes('clct setup --finish'),!sandbox);
    assert.equal(view.includes('clct admin token'),!sandbox);
    assert.equal(view.includes('ssh -N -L 127.0.0.1:18183:127.0.0.1:18183'),!sandbox);
    const reopened=stripVTControlCharacters(setupResult(url,admin,chat,sandbox,{...session,renewed:true}));
    const footer=lines.at(-1)!.trim();
    assert.ok(footer && !reopened.includes(footer) && reopened.includes(session.key));
    if (sandbox) {
      const live=stripVTControlCharacters(setupResult(url,admin,chat,sandbox,{...session,live:true}));
      assert.equal(live.split(session.key).length,2);
      assert.ok(live.includes(url) && live.includes(expiry) && live.endsWith(footer));
      for (const action of ['status','doctor','health','admin token']) assert.ok(live.includes('clct '+action+' '));
      assert.doesNotMatch(live,/pnpm cli|clct setup|ssh -N/);
    }
    const preview=stripVTControlCharacters(setupResult(url,admin,chat,sandbox));
    for (const value of [session.key,expiry,footer]) assert.ok(!preview.includes(value));
  }
});

test('两种命令名同源，运维查询只投影操作结果，过滤额外字段',t=>{
  const {run,root,read}=fixture(t);
  assert.equal(manifest.scripts.clct,manifest.scripts.closechat);
  assert.equal(manifest.scripts['clct:dev'],manifest.scripts['closechat:dev']);
  const list=JSON.parse(run(['help','--json']).stdout);
  for (const command of ['audit query','plugin list','plugin info','db check','docs check','config set']) assert.ok(list[command]);
  assert.ok(!list['path add'] && !list['deps ensure']);
  run(['init']);
  const records=read('.local/operations.jsonl').trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(records.every(record=>record.tool==='closechat'));
  const secret=randomBytes(20).toString('hex');
  writeFileSync(join(root,'.local/operations.jsonl'),records.map(item=>JSON.stringify({...item,extra:secret})).join('\n')+'\n');
  const output=run(['audit','query','--limit=1','--json']).stdout;
  assert.ok(!output.includes(secret));
  assert.deepEqual(JSON.parse(output),[{at:records[1].at,command:'init',request:records[1].request,result:'completed'}]);
  run(['audit','query','--limit=201'],4);
  run(['path','remove','--confirm'],1);
  run(['plugin','info'],4);
});

test('Shell 登录文件可重复登记，同名手工路径不被删除',()=>{
  const bin="/home/user/Close Chat's/bin";
  const profile='export PATH="/opt/bin:$PATH"\n';
  const registered=profilePath(profile,bin,false);
  assert.ok(registered.includes("Chat'\\''s/bin"));
  assert.equal(profilePath(registered,bin,false),registered);
  assert.equal(profilePath(registered,bin,true),profile);
  const manual=registered.split('\n').filter(line=>!line.startsWith('#')).join('\n');
  assert.equal(profilePath(manual,bin,true),manual);
  assert.equal(profilePath(manual,bin,false),manual);
});

test('both commands resolve from the original shell outside the installation directory', {
  skip:process.platform==='win32' || process.getuid?.()===0,
},t=>{
  const {cwd,env}=fixture(t);
  const bin=join(cwd,'.local','bin');
  const base=join(cwd,"Close Chat's");
  mkdirSync(bin,{recursive:true});
  mkdirSync(join(base,'bin'),{recursive:true});
  for (const name of ['clct','closechat']) {
    writeFileSync(join(base,'bin',name),'#!/bin/sh\nprintf "%s\\n" "$0" "$1"\n',{mode:0o755});
  }
  const setup=[
    "import {reserveInstallation,registerPath} from './packages/api-server/src/operations/installation.ts';",
    "const base=process.env.TEST_PREFIX;",
    "reserveInstallation(base,process.env.HOME,[]); await registerPath(base);",
  ].join('\n');
  const run=()=>spawnSync('/bin/bash',['--noprofile','--norc','-c',[
    'set -eu','before=$PATH','"$NODE" --input-type=module -e "$REGISTER"',
    'test "$before" = "$PATH"','cd /','closechat status','clct "one argument"',
  ].join('\n')],{cwd:repositoryRoot,encoding:'utf8',env:{...env,HOME:cwd,SHELL:'/bin/bash',PATH:bin+':/usr/bin:/bin',
    TEST_PREFIX:base,NODE:process.execPath,REGISTER:setup}});
  const result=run();
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,[join(base,'bin/closechat'),'status',join(base,'bin/clct'),'one argument',''].join('\n'));
  const profile=readFileSync(join(cwd,'.profile'),'utf8');
  writeFileSync(join(bin,'clct'),'#!/bin/sh\necho local\n');
  const repeat=run();
  assert.equal(repeat.status,0,repeat.stderr);
  assert.match(repeat.stdout,/local\n$/);
  assert.equal(readFileSync(join(cwd,'.profile'),'utf8'),profile);
});

test('进度条在窄终端保留最高优先级的进度，不换行，不用虚构速度或 ETA',()=>{
  const total=1024**2*10;
  for (const columns of [20,35,60,80,140]) {
    const frames=[1,25,50,99,100].map(n=>progressLine(total*n/100,total,total/10,columns));
    for (const frame of frames) {
      assert.ok(frame.length<columns);
      assert.doesNotMatch(frame,/[\r\n\x1b]/);
    }
    if (columns>=80) {
      assert.equal(new Set(frames.map(frame=>frame.indexOf(']'))).size,1);
      assert.match(frames[2]!,/50%.*5\.00\/10\.00 MiB.*1\.00 MiB\/s.*ETA 00:05/);
    }
  }
  assert.match(progressLine(10,0,0,100),/--%.*ETA --:--/);
  assert.match(progressLine(total,total,total/10,100,10),/100%.*in  00:10/);
});

test('完整试装严格限定三库与 Redis 15，忽略业务连接，拒绝不完整或改写目标的连接',()=>{
  const safe={
    CLOSECHAT_TEST_DATABASE_URL:'mysql://fixture:pw@127.0.0.1:3306/closechat_test',
    CLOSECHAT_TEST_KEY_DATABASE_URL:'mysql://fixture:pw@127.0.0.1:3306/closechat_keys_test',
    CLOSECHAT_TEST_AUDIT_DATABASE_URL:'mysql://fixture:pw@127.0.0.1:3306/closechat_audit_test',
    CLOSECHAT_TEST_REDIS_URL:'redis://127.0.0.1:6379/15',
  };
  assert.deepEqual(fixtureTargets({...safe,CLOSECHAT_DB_MYSQL_HOST:'example.org'}),safe);
  assert.equal(fixtureTargets({}),undefined);
  for (const url of ['','redis://127.0.0.1:6379/0','redis://localhost:6379/15','redis://127.0.0.1:6379/15?db=0']) {
    assert.throws(()=>fixtureTargets({...safe,CLOSECHAT_TEST_REDIS_URL:url}));
  }
  for (const url of ['mysql://a:b@127.0.0.1/prod','mysql://a:b@127.1/closechat_test',
    'mysql://a:b@127.0.0.1/prod/../closechat_test','mysql://a:b@example.org/closechat_test']) {
    assert.throws(()=>fixtureTargets({...safe,CLOSECHAT_TEST_DATABASE_URL:url}));
  }
});

test('稳定版检查只使用显式 HTTPS 源，验签覆盖版本与平台内容，预发布版本按语义比较',async t=>{
  const {cwd,run}=fixture(t);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const pem=publicKey.export({type:'spki',format:'pem'}).toString();
  for (const os of ['linux','macos','windows'])
    writeFileSync(join(cwd,'closechat-'+manifest.version+'-'+os+(os==='windows'?'.zip':'.tar.gz')),os);
  const sums=installers(cwd,undefined,undefined,privateKey.export({type:'pkcs8',format:'pem'}));
  const channel=manifest.version.includes('-')?'prerelease':'stable';
  const entry=channel+'.json';
  assert.ok(sums.some(value=>value.endsWith('  '+entry)));
  const body=readFileSync(join(cwd,entry),'utf8');
  const payload=JSON.parse(body);
  assert.equal(payload.manifest.channel,channel);
  assert.throws(()=>releaseNotice(body.replace('sha256','changed'),manifest.version,pem));
  if (channel==='stable') {
    assert.equal(releaseNotice(body,manifest.version,pem).state,'current');
    assert.equal(releaseNotice(body,manifest.version+'-rc.3',pem).state,'newer');
    assert.equal(releaseNotice(body,'999999.0.0',pem).state,'ahead');
    const fetchMock=t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
      assert.equal(url,'https://mirror.example.org/cc/channel/stable.json');
      assert.equal(init.redirect,'error');
      return new Response(body);
    });
    const key=join(cwd,'key.pem');
    writeFileSync(key,pem);
    const info=await checkRelease(cwd,manifest.version,'https://mirror.example.org/cc/',key);
    assert.equal(info.verified,true);
    assert.equal(fetchMock.mock.callCount(),1);
    fetchMock.mock.mockImplementation(async ()=>new Response('x'.repeat(65537)));
    await assert.rejects(checkRelease(cwd,manifest.version,'https://mirror.example.org/cc'),/64 KiB/);
  } else assert.throws(()=>releaseNotice(body,manifest.version,pem),{exit:1});
  assert.ok(compareReleases('1.10.0','1.9.9')>0);
  assert.ok(compareReleases('1.0.0-rc.10','1.0.0-rc.9')>0);
  assert.ok(compareReleases('1.0.0-beta.8','1.0.0-rc.1')<0);
  assert.throws(()=>compareReleases('1.x.0','1.0.0'));
  run(['version','--check','--mirror','http://example.org'],4);
  run(['version','--check','--mirror','https://user:pwd@example.org'],4);
  run(['install','--upgrade','--repair','--dry-run'],4);
  assert.match(run(['help','install']).stdout,/--repair/);
  run(['update','--json'],2);
});

test('update only uses the packaged script origin and refuses a changed installer before launch',async t=>{
  const {cwd}=fixture(t);
  const root=join(cwd,'instance');
  const program=join(cwd,'versions','slot');
  const site='https://get.example.org/chat';
  mkdirSync(program,{recursive:true});
  writeFileSync(join(cwd,'active'),'slot\n');
  writeFileSync(join(program,'.clct-native'),'fixture\nmanaged\n');
  writeFileSync(join(program,'package.json'),JSON.stringify({clctInstallSite:site}));
  writeFileSync(join(program,'.clct-mirror'),'https://mirror.example.org');
  const os=process.platform==='win32'?'windows':process.platform==='darwin'?'macos':'linux';
  const installer=os==='windows'?'install.ps1':'install.sh';
  const sha256='a'.repeat(64);
  const file='closechat-1.0.0-'+os+(os==='windows'?'.zip':'.tar.gz');
  const manifest={channel:'stable',version:'1.0.0',scripts:{[installer]:sha256},artifacts:{[os]:{file,sha256,bytes:5}}};
  const requests:string[]=[];
  let script='wrong';
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(init.redirect,'error');
    requests.push(url);
    return new Response(url.endsWith('.json')?JSON.stringify({manifest}):script);
  });
  const build={version:'0.1.0',codename:'',display:'0.1.0',commit:'',ref:'',release:''};
  await assert.rejects(update(program,root,build),/安装脚本校验失败/);
  assert.deepEqual(requests,[site+'/channel/stable.json',site+'/v1.0.0/'+installer]);
  assert.equal(readFileSync(join(cwd,'active'),'utf8'),'slot\n');
  writeFileSync(join(program,'.clct-archive-sha256'),sha256+'\n');
  await update(program,root,{...build,version:'1.0.0'});
  assert.equal(requests.length,3);
  script=os==='windows'?[
    'param([string]$Prefix,[switch]$Upgrade,[switch]$Portable)',
    'if (!$Upgrade -or $Portable -or $env:CLOSECHAT_ROOT) { throw "wrong target" }',
    '[IO.File]::WriteAllText((Join-Path $Prefix "invoked"), (Get-Location).Path)',
  ].join('\r\n'):[
    '#!/bin/bash','set -eu',
    '[[ "$1" == --prefix && "$3" == --upgrade && $# == 3 && -z "${CLOSECHAT_ROOT:-}" ]]',
    'pwd > "$2/invoked"',
  ].join('\n');
  manifest.scripts[installer]=createHash('sha256').update(script).digest('hex');
  await update(program,root,build);
  const work=readFileSync(join(cwd,'invoked'),'utf8').trim();
  assert.match(work,/clct-update-/);
  assert.equal(existsSync(work),false);
});
