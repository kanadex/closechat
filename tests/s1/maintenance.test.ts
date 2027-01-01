import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderEnvExample } from '../../packages/api-server/src/config-schema.ts';
import { awaitingSetup, reserveInstallation } from '../../packages/api-server/src/operations/installation.ts';
import { maintenanceAction, preparationError, switchProgram, type ServiceRole } from '../../packages/api-server/src/operations/maintenance.ts';
import { previousVersion } from './update.mjs';

test('the unsaved wizard can update without MySQL, but a damaged or externally configured instance cannot bypass checks',t=>{
  const root=mkdtempSync(join(tmpdir(),'clct-unsaved-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'.env');
  const original=renderEnvExample();
  writeFileSync(file,original);
  mkdirSync(join(root,'.local'));
  assert.ok(awaitingSetup(root,{}));
  writeFileSync(join(root,'.local/setup.json'),'{}');
  assert.ok(awaitingSetup(root,{}));
  assert.ok(!awaitingSetup(root,{NODE_ENV:'production'}));
  assert.ok(!awaitingSetup(root,{CLOSECHAT_DB_MYSQL_DATABASE:'closechat_test'}));
  const secrets=join(root,'.local/secrets.env');
  writeFileSync(secrets,'CLOSECHAT_DB_MYSQL_PASSWORD=fixture\n');
  assert.ok(!awaitingSetup(root,{}));
  writeFileSync(secrets,'');
  writeFileSync(file,original+'\n# saved deployment\n');
  assert.ok(!awaitingSetup(root,{}));
});

test('candidate checks identify the failing field and never echo raw driver diagnostics',t=>{
  const root=mkdtempSync(join(tmpdir(),'clct-check-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(CLOSECHAT_|NODE_ENV)/i.test(key)));
  const check=(command:string)=>spawnSync(process.execPath,[
    'packages/api-server/src/operations/cli.ts',...command.split(' '),'--json',
  ],{encoding:'utf8',env:{...env,CLOSECHAT_ROOT:root},windowsHide:true});
  const original=renderEnvExample();
  writeFileSync(join(root,'.env'),original);
  const db=check('db check');
  assert.equal(db.status,1);
  assert.match(preparationError('clct db check',db),/db check.*缺少数据库配置 CLOSECHAT_DB_MYSQL_DATABASE/s);
  const malformed=original.replace(/^CLOSECHAT_REDIS_URL=.*$/m,'CLOSECHAT_REDIS_URL=https://user:private@localhost');
  writeFileSync(join(root,'.env'),malformed);
  const config=check('config validate');
  assert.equal(config.status,4);
  const reason=preparationError('clct config validate',config);
  assert.match(reason,/CLOSECHAT_REDIS_URL/);
  assert.doesNotMatch(reason,/private/);
  assert.doesNotMatch(preparationError('clct db check',{...db,stderr:'mysql://user:private@localhost'}),/private/);
});

test('the update trial chooses the nearest earlier stable release, including for a release candidate',()=>{
  const notes=['v0.1.9.md','v0.1.10.md','v0.1.11-rc.1.md','v0.1.11.md','v0.2.0.md','README.md'];
  assert.equal(previousVersion('0.1.11',notes),'0.1.10');
  assert.equal(previousVersion('0.1.11-rc.2',notes),'0.1.10');
  assert.throws(()=>previousVersion('0.1.9',notes),/正式版本/);
});

test('one installation command selects the operation without changing the portable repeat contract',()=>{
  const installed={current:true,order:0,same:true,portable:false,repair:false,upgrade:false};
  assert.equal(maintenanceAction({...installed,current:false,same:false}),'install');
  assert.equal(maintenanceAction(installed),'repair');
  assert.equal(maintenanceAction({...installed,upgrade:true}),'unchanged');
  assert.equal(maintenanceAction({...installed,portable:true}),'unchanged');
  assert.equal(maintenanceAction({...installed,portable:true,repair:true}),'repair');
  assert.equal(maintenanceAction({...installed,same:false}),'replace');
  assert.equal(maintenanceAction({...installed,same:false,order:1}),'upgrade');
  assert.equal(maintenanceAction({...installed,same:false,order:-1}),'older');
});

test('an account cannot register a second installation under a different prefix',t=>{
  const home=mkdtempSync(join(tmpdir(),'closechat-home-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const original=join(home,'first');
  const second=join(home,'.closechat');
  const file=join(second,'managed-prefix');
  mkdirSync(original);
  const failed=reserveInstallation(original,home,[]);
  assert.throws(()=>reserveInstallation(second,home,[]));
  failed?.();
  assert.ok(!existsSync(file));
  const installed=reserveInstallation(original,home,[]);
  writeFileSync(join(original,'active'),'slot\n');
  installed?.();
  assert.equal(readFileSync(file,'utf8'),original+'\n');
  assert.equal(reserveInstallation(original,home,[]),undefined);
  assert.throws(()=>reserveInstallation(second,home,[]));
  assert.throws(()=>reserveInstallation(join(home,'third'),home,[original]));
});

function fixture(roles:ServiceRole[]=['chat','admin']) {
  const controller=new AbortController();
  const events:string[]=[];
  const active=new Set(roles);
  let current='old';
  const services=roles.map(role=>({
    role,
    start:()=>{ events.push('start '+current+' '+role); active.add(role); },
    stop:()=>{ events.push('stop '+current+' '+role); active.delete(role); },
    healthy:async()=>{ events.push('live '+current+' '+role); return active.has(role); },
  }));
  const options={
    services,signal:controller.signal,timeout:0,report:()=>{},
    stopped:async()=>{ assert.equal(active.size,0); },
    activate:()=>{ events.push('activate'); current='new'; },
    verify:()=>{ events.push('verify'); },
    restore:()=>{ events.push('restore'); current='old'; },
  };
  return {options,events,active,controller,version:()=>current};
}

test('a switch pauses in reverse order and waits for chat health before starting admin',async()=>{
  const f=fixture();
  await switchProgram(f.options);
  assert.deepEqual(f.events,['stop old admin','stop old chat','activate','verify',
    'start new chat','live new chat','start new admin','live new admin']);
  for (const roles of [[],['admin'],['chat']] as ServiceRole[][]) {
    const f=fixture(roles);
    await switchProgram(f.options);
    assert.deepEqual([...f.active],roles);
    assert.equal(f.version(),'new');
  }
});

test('the switch waits for trial processes to exit and become ready before continuing',async()=>{
  const f=fixture();
  for (const job of f.options.services) {
    const {stop,start}=job;
    job.stop=async()=>{ await new Promise(resolve=>setImmediate(resolve)); stop(); };
    job.start=async()=>{ await new Promise(resolve=>setImmediate(resolve)); start(); };
  }
  await switchProgram(f.options);
  assert.deepEqual(f.events,['stop old admin','stop old chat','activate','verify',
    'start new chat','live new chat','start new admin','live new admin']);
});

test('a failed candidate, interruption or post-switch check restores both original jobs',async()=>{
  for (const fault of ['admin','verify','interrupt']) {
    const f=fixture();
    if (fault==='admin') {
      const admin=f.options.services[1]!;
      const healthy=admin.healthy;
      admin.healthy=async()=>await healthy() && f.version()==='old';
    }
    if (fault==='verify') f.options.verify=()=>{throw Error('verification');};
    if (fault==='interrupt') f.options.verify=()=>f.controller.abort();
    await assert.rejects(switchProgram(f.options));
    assert.equal(f.version(),'old');
    assert.deepEqual([...f.active],['chat','admin']);
    assert.deepEqual(f.events.slice(-5),['restore','start old chat','live old chat','start old admin','live old admin']);
  }
});

test('a foreign listener or failed stop cannot change the active slot',async()=>{
  const foreign=fixture([]);
  foreign.options.stopped=async()=>{throw Error('occupied');};
  await assert.rejects(switchProgram(foreign.options),/occupied/);
  assert.deepEqual(foreign.events,[]);
  const f=fixture();
  f.options.services[0]!.stop=()=>{throw Error('manager error');};
  await assert.rejects(switchProgram(f.options),/manager error/);
  assert.equal(f.version(),'old');
  assert.equal(f.active.size,2);
});
