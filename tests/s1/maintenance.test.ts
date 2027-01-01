import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveInstallation } from '../../packages/api-server/src/operations/installation.ts';
import { maintenanceAction, switchProgram, type ServiceRole } from '../../packages/api-server/src/operations/maintenance.ts';
import { previousVersion } from './update.mjs';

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
