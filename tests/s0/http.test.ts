import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { renderEnvExample } from '../../packages/api-server/src/config-schema.ts';
import { AccountActivity, activityReport, readActivity } from '../../packages/api-server/src/activity/accounts.ts';
import { parseSample, ProcessMeter, chatMonitor } from '../../packages/api-server/src/activity/telemetry.ts';
import { EnvironmentCommand } from '../../packages/api-server/src/env-command.ts';
import { once } from 'node:events';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { ADMIN_REQUEST_HEADER, ADMIN_SESSION_COOKIE } from '../../packages/shared/src/admin.ts';
import { createAdminApp } from '../../packages/api-server/src/admin/admin-app.ts';
import { AdminService, serviceChecks } from '../../packages/api-server/src/admin/admin-service.ts';
import { generateTotpSecret, sealMfaCredential, totpCode, totpStep } from '../../packages/api-server/src/admin/mfa.ts';
import { hashPassword } from '../../packages/api-server/src/password.ts';
import { FakeAdminStore, FakeAuditStore } from './admin-fixtures.ts';

const password = 'correct horse battery staple';

async function serve(t: any, extra: Partial<import('../../packages/api-server/src/admin/admin-service.ts').AdminServiceDeps> = {}) {
  const store = new FakeAdminStore();
  const audit = new FakeAuditStore();
  const kek = randomBytes(32);
  const secret = generateTotpSecret();
  const accountId = store.addAccount({ username: 'alice', passwordHash: await hashPassword(password), mfaCiphertext: sealMfaCredential(kek, secret, 0) });
  store.grants.set('grant-1', { accountId, role: 'admin', grantedBy: accountId, grantedAt: 0, expiresAt: null });
  const service = new AdminService({ store, audit, adminSecret: randomBytes(32), kek, ...extra });
  const app = createAdminApp({ service, adminPath: '/admin', isProduction: false });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port + '/admin/api/v1';
  return {
    secret, store, accountId, audit,
    async request(path: string, init: { method?: string; body?: unknown; cookie?: string; marker?: boolean } = {}) {
      const headers: Record<string, string> = {};
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      if (init.cookie) headers.cookie = init.cookie;
      if (init.marker !== false && init.method && init.method !== 'GET') headers[ADMIN_REQUEST_HEADER] = '1';
      const response = await fetch(base + path, {
        method: init.method ?? 'GET', headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(4000),
      });
      const payload = await response.json().catch(() => null) as any;
      const setCookie = response.headers.getSetCookie().find(value => value.startsWith(ADMIN_SESSION_COOKIE + '='));
      return { status: response.status, payload, cache:response.headers.get('cache-control'), cookie: setCookie?.split(';')[0] ?? null, rawCookie: setCookie };
    },
  };
}

test('bootstrap state is readable before any session exists', async (t) => {
  const api = await serve(t);
  const state = await api.request('/bootstrap/state');
  assert.equal(state.status, 200);
  assert.equal(state.payload.data.initialized, false);
});

test('bootstrap rejects a mismatched code without consuming the token and accepts a valid retry', async (t) => {
  const store = new FakeAdminStore();
  const now = 1_800_000_000_000;
  const service = new AdminService({ store, audit: new FakeAuditStore(), adminSecret: randomBytes(32), kek: randomBytes(32), now: () => now });
  const token = randomBytes(32).toString('base64url');
  await store.stageBootstrapToken(service.tokenDigest(token, 'action'), now + 60_000);
  const server = createAdminApp({ service, adminPath: '/admin', isProduction: false }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const step = totpStep(now);
  const neighboringCodes = [-1, 0, 1].map(offset => totpCode(secret, step + offset));
  const wrong = ['000000', '000001', '000002', '000003'].find(code => !neighboringCodes.includes(code))!;
  const redeem = (code: string) => fetch('http://127.0.0.1:' + address.port + '/admin/api/v1/bootstrap/redeem', {
    method: 'POST', headers: { 'content-type': 'application/json', [ADMIN_REQUEST_HEADER]: '1' },
    body: JSON.stringify({ token, username: 'root-fixture', password: 'root-fixture-Passphrase-2026', mfa_secret: secret, mfa_code: code }),
    signal: AbortSignal.timeout(4000),
  });
  const rejected = await redeem(wrong);
  assert.equal(rejected.status, 400);
  const response = await rejected.json();
  assert.equal(response.code, 'invalid_mfa_code');
  assert.deepEqual(response.data.fields, { mfa_code: 'invalid_mfa_code' });
  assert.equal(store.root.bootstrapConsumed, false);
  const accepted = await redeem(totpCode(secret, step));
  assert.equal(accepted.status, 200);
  await accepted.json();
  assert.equal(store.root.initialized, true);
});

test('protected routes reject missing sessions and missing request markers', async (t) => {
  const api = await serve(t);
  assert.equal((await api.request('/users')).status, 401);
  const noMarker = await api.request('/login', { method: 'POST', body: { username: 'alice', password }, marker: false });
  assert.equal(noMarker.status, 403);
  assert.equal(noMarker.payload.code, 'request_header_required');
});

test('login sets an HttpOnly session cookie and the session reads users', async (t) => {
  const api = await serve(t);
  const rejected = await api.request('/login', { method: 'POST', body: { username: 'alice', password: 'wrong password value', totp: '000000' } });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.payload.code, 'invalid_credentials');

  const accepted = await api.request('/login', {
    method: 'POST', body: { username: 'alice', password, totp: totpCode(api.secret, totpStep(Date.now())) },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.payload.data.actor.username, 'alice');
  assert.ok(accepted.cookie);
  assert.match(accepted.rawCookie ?? '', /HttpOnly/);
  assert.match(accepted.rawCookie ?? '', /SameSite=Strict/);

  const users = await api.request('/users', { cookie: accepted.cookie! });
  assert.equal(users.status, 200);
  assert.equal(users.payload.data.users.length, 1);
  assert.equal(users.payload.data.users[0].username, 'alice');

  const logout = await api.request('/logout', { method: 'POST', cookie: accepted.cookie!, body: {} });
  assert.equal(logout.status, 200);
  assert.equal((await api.request('/users', { cookie: accepted.cookie! })).status, 401);
});

test('an uninitialised deployment refuses login until bootstrap completes', async (t) => {
  const store = new FakeAdminStore();
  const service = new AdminService({ store, audit: new FakeAuditStore(), adminSecret: randomBytes(32), kek: randomBytes(32) });
  const app = createAdminApp({ service, adminPath: '/admin', isProduction: false });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const response = await fetch('http://127.0.0.1:' + address.port + '/admin/api/v1/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', [ADMIN_REQUEST_HEADER]: '1' },
    body: JSON.stringify({ username: 'alice', password }),
  });
  assert.equal(response.status, 401);
});

test('console reads require a session, project accounts, fail independently and gate configuration changes', async t => {
  const dir = mkdtempSync(join(tmpdir(),'closechat-admin-http-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'.env'),'CLOSECHAT_DB_MYSQL_PASSWORD=redacted-example');
  const api = await serve(t,{
    environment:new EnvironmentCommand(dir,{}),
    overview:async include=>({accounts:3,registrations:1,active:2,invitations:1,remaining:4,grants:include?1:null}),
    activity:async()=>{throw Error('offline');},
    limiterMode:()=> 'memory',
  });
  for (const path of ['/overview','/activity','/environment']) assert.equal((await api.request(path)).status,401);
  const login = await api.request('/login',{method:'POST',body:{username:'alice',password,totp:totpCode(api.secret,totpStep(Date.now()))}});
  const cookie = login.cookie!;
  const dashboard = (await api.request('/overview',{cookie})).payload.data;
  assert.equal(dashboard.accounts,3);
  assert.equal(dashboard.chat,null);
  assert.ok(dashboard.management.rss > 0 && dashboard.management.capacity >= 1);
  assert.equal(dashboard.activity,null);
  assert.equal(dashboard.limiter,'memory');
  const config = await api.request('/environment',{cookie});
  assert.equal(config.status,200);
  assert.doesNotMatch(JSON.stringify(config.payload),/redacted-example/);
  for (const path of ['/environment/document','/environment/test','/environment/preview','/environment']) {
    assert.equal((await api.request(path,{cookie,method:'POST',body:{}})).status,403);
    assert.equal((await api.request(path,{cookie,method:'POST',marker:false,body:{}})).status,403);
  }
  const picker = await api.request('/users?picker=1&query=ali&limit=100',{cookie});
  assert.equal(picker.payload.data.limit,8);
  assert.deepEqual(Object.keys(picker.payload.data.users[0]).sort(),['account_id','avatar','is_root','nickname','roles','status','username']);
  assert.equal((await api.request('/audit?actor_id=invalid',{cookie})).status,400);
  const id = picker.payload.data.users[0].account_id;
  const profile = await api.request('/users/'+id+'/profile',{cookie,method:'PATCH',body:{
    nickname:'Member',avatar:'data:image/png;base64,'+'A'.repeat(48000),
  }});
  assert.equal(profile.payload.code,'invalid_avatar');
});

test('list endpoints apply state, role, scope, expiry and outcome before paging',async t=>{
  const api = await serve(t);
  const login = await api.request('/login',{method:'POST',body:{username:'alice',password,totp:totpCode(api.secret,totpStep(Date.now()))}});
  const cookie=login.cookie!;
  const query=async (path:string)=>{
    const response=await api.request(path,{cookie});
    assert.equal(response.status,200,path);
    return response.payload.data;
  };
  const extra=api.store.addAccount({username:'member',status:'suspended',passwordHash:'unused'});
  api.store.grants.set('expired',{role:'viewer',grantedBy:api.accountId,accountId:extra,grantedAt:0,expiresAt:1});
  assert.equal((await query('/users?role=none&status=suspended&order=username')).users[0].account_id,extra);
  assert.equal((await query('/users?status=active&role=none')).total,0);
  assert.equal((await query('/users?role=admin')).total,1);
  assert.equal((await query('/users?picker=1')).limit,8);
  assert.equal((await query('/grants?role=viewer&status=expired&order=expiry')).grants[0].status,'expired');
  assert.equal((await query('/grants?role=viewer&status=valid')).total,0);
  for (const [i,creator] of [api.accountId,api.accountId,extra,api.accountId,api.accountId].entries()) {
    const id=await api.store.createInvitation({digest:Buffer.alloc(32),createdBy:creator,maxUses:1,expiresAt:i===3?1:null});
    if (i===4) await api.store.revokeInvitation(id);
  }
  const result=await query('/invitations?mine=1&status=active&limit=1&offset=1');
  assert.equal(result.total,2);
  assert.equal(result.invitations.length,1);
  assert.equal(result.invitations[0].status,'active');
  assert.equal((await query('/invitations?status=expired')).total,1);
  assert.equal((await query('/invitations?status=revoked')).total,1);
  assert.equal((await query('/audit?outcome=denied')).total,0);
  assert.ok((await query('/audit?outcome=success')).total>=1);
  for(const invalid of ['/users?role=system','/users?order=desc','/users?status=active&status=closed',
    '/invitations?mine=2','/invitations?status=all','/grants?role=root','/grants?status=test','/audit?outcome=bad']) {
    assert.equal((await api.request(invalid,{cookie})).status,400,invalid);
  }
});

test('process samples retain numeric fields only, reject staleness and degrade on unavailable Redis',async()=>{
  const meter=new ProcessMeter();
  const sample={...meter.read(),connections:2};
  assert.ok(sample.rss>0 && sample.hostMemory>0 && sample.capacity>=1);
  assert.deepEqual(parseSample(JSON.stringify({...sample,extra:'private'}),sample.at),sample);
  for(const invalid of [{cpu:101},{at:sample.at-40000},{at:sample.at+6000},{connections:-1},{heap:'1'},{loop:-0.1}])
    assert.equal(parseSample(JSON.stringify({...sample,...invalid}),sample.at),null);
  assert.equal(parseSample('{',sample.at),null);
  assert.deepEqual(parseSample(JSON.stringify({...sample,media:{state:'idle',version:null,private:1}}),sample.at)?.media,
    {state:'idle',version:null});
  assert.equal(parseSample(JSON.stringify({...sample,media:{state:'retained',version:'not-a-version'}}),sample.at)?.media,undefined);
  assert.equal(await chatMonitor({status:'end'} as never,'fixture')(sample.at),null);
  assert.equal(await chatMonitor({status:'ready',pipeline(){throw Error('offline');}} as never,'fixture')(sample.at),null);
});

test('root configuration HTTP flow covers document, dry run, real policy, action proof, commit and audit',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'closechat-http-editor-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'.env');
  const original=renderEnvExample().replace('CLOSECHAT_MEDIA_MULTIPART=1','')
    .replace('CLOSECHAT_DB_MYSQL_PASSWORD=','CLOSECHAT_DB_MYSQL_PASSWORD=old-private');
  writeFileSync(file,original);
  let now=1_800_000_000_000;
  const api=await serve(t,{environment:new EnvironmentCommand(dir,{}),now:()=>now,
    checkServices:serviceChecks({database:async()=>true,redis:async()=>false})});
  api.store.root={...api.store.root,initialized:true,rootAccountId:api.accountId};
  const code=()=>totpCode(api.secret,totpStep(now));
  const login=await api.request('/login',{method:'POST',body:{username:'alice',password,totp:code()}});
  const cookie=login.cookie!;
  const post=(path:string,body:unknown)=>api.request(path,{cookie,method:'POST',body});
  const current=await api.request('/environment',{cookie});
  assert.equal(current.cache,'no-store');
  const base={revision:current.payload.data.revision,changes:{},fill:true};
  const repair=await post('/environment/document',{draft:base});
  assert.equal(repair.status,200);
  const document=repair.payload.data.document.replace('CLOSECHAT_MEDIA_MULTIPART=1','CLOSECHAT_MEDIA_MULTIPART=0 # sample')
    .replace('CLOSECHAT_MEDIA_DOWNLOAD_PAIR=360','CLOSECHAT_MEDIA_DOWNLOAD_PAIR=2');
  const draft={...base,document,replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'new-private #2'}};
  const test=await post('/environment/test',{draft,trial:{requests:5}});
  assert.equal(test.status,200);
  assert.equal(test.payload.data.trial.multipart,false);
  assert.equal(test.payload.data.trial.accepted,2);
  assert.deepEqual(test.payload.data.services.map(row=>row.status),['pass','error']);
  const preview=await post('/environment/preview',{draft});
  assert.equal(preview.status,200);
  const target=preview.payload.data.target;
  assert.equal(readFileSync(file,'utf8'),original);
  now+=30000;
  const proof=await post('/reauth',{action:'configuration.apply',target_id:target,password,totp:code()});
  assert.equal(proof.status,200);
  const published=await post('/environment',{draft,target,action_token:proof.payload.data.token});
  assert.equal(published.status,200);
  assert.equal(published.payload.data.auditRecorded,true);
  assert.equal(parseEnv(readFileSync(file,'utf8')).CLOSECHAT_DB_MYSQL_PASSWORD,'new-private #2');
  assert.match(readFileSync(file,'utf8'),/CLOSECHAT_MEDIA_MULTIPART=0 # sample/);
  const next=await api.request('/environment',{cookie});
  assert.equal(next.payload.data.history.length,1);
  assert.doesNotMatch(JSON.stringify([current,repair,test,preview,published,next,api.audit.events]),/old-private|new-private/);
});

test('daily coverage and the rolling window use the deployment calendar across DST', () => {
  const source = new URL('../../packages/api-server/src/activity/accounts.ts', import.meta.url);
  for (const [zone,month,date,hours] of [
    ['America/New_York',2,8,23], ['America/New_York',10,1,25], ['Asia/Kathmandu',2,8,24],
  ] as const) {
    // 在进程启动前确定部署时区。运行中切换 TZ 也会改变同进程其他测试的本地日期。
    const result = execFileSync(process.execPath, ['--input-type=module', '--eval', `
      import { readActivity } from '${source.href}';
      const start = new Date(2026,${month},${date}).getTime();
      const now = new Date(2026,${month},${date}+1).getTime();
      const first = new Date(2026,${month},${date}-28).getTime();
      const rows = Array.from({ length: 30 }, () => Array(10).fill(null));
      rows[28] = [1,1,0,1,0,0,0,${hours}*60,0,now-1];
      process.stdout.write(JSON.stringify({ start, now, first, report: readActivity(now,[...rows,0,1,1]) }));
    `], { encoding: 'utf8', env: { ...process.env, TZ: zone } });
    const { start, now, first, report } = JSON.parse(result);
    assert.equal(now-start,hours*3600000);
    assert.equal(report.days[28].start,start);
    assert.equal(report.days[28].incomplete,false);
    assert.equal(report.days[29].start,now);
    assert.equal(report.days[0].start,first);
    assert.equal(report.weekly,1);
  }
});

test('activity HTTP projects calendar windows and separates absence from a measured zero',async t=>{
  const now=new Date(2026,2,1,0,0,12).getTime();
  const rows=Array.from({length:30},()=>Array(10).fill(null));
  rows[29]=['0','0','0','0','0','512','1024','1','0',String(now)];
  rows[28]=['3','2','2','7','1','1024','4096','1405','0',String(now-18000)];
  const input=[...rows,0,3,3];
  let healthy=true;
  const api=await serve(t,{engagement:async()=>{
    if (!healthy) throw Error('internal-redis-details');
    return readActivity(now,input);
  }});
  const login=await api.request('/login',{method:'POST',body:{username:'alice',password,totp:totpCode(api.secret,totpStep(Date.now()))}});
  const cookie=login.cookie!;
  const data=(await api.request('/activity',{cookie})).payload.data;
  assert.equal(data.days.length,30);
  assert.equal(data.weekly,3);
  assert.equal(data.days[29].active,0);
  assert.equal(data.days[29].incomplete,false);
  assert.equal(data.days[28].incomplete,true);
  assert.equal(data.days[27].minutes,0);
  assert.equal(data.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(data.days[0].start,new Date(2026,0,31).getTime());
  assert.equal(readActivity(now,[...rows,0,6,6]).weekly,null);
  const batch={hmget(){},zcount(){},async exec(){return input.map(item=>[null,item]);}};
  const redis={status:'ready',multi:()=>batch};
  const read=activityReport(redis as never,'fixture');
  assert.equal((await read(now)).weekly,3);
  redis.status='end';
  const saved=await read(now+5000);
  assert.equal(saved.stale,true);
  assert.equal(saved.observedAt,now);
  await assert.rejects(read(now+300001),/unavailable/);
  for (const value of [-1,'1.5',2**54,{}]) {
    rows[29]![6]=value;
    const partial=readActivity(now,input);
    assert.equal(partial.days[29].invalid,true);
    assert.equal(partial.days[28].active,3);
  }
  healthy=false;
  const failure=await api.request('/activity',{cookie});
  assert.equal(failure.status,503);
  assert.doesNotMatch(JSON.stringify(failure.payload),/internal-redis-details/);
});

test('activity batching keeps concurrent flags and retries lost replies without publishing account identifiers',async()=>{
  const activity=new AccountActivity('isolated-test','fixture');
  const calls:unknown[][]=[];
  let attempt=0;
  const now=Date.UTC(2026,0,1);
  const batch={eval(...args:unknown[]){ calls.push(args); },async exec(){
    if (!attempt++) return [[Error('timeout'),null]];
    if (attempt===2) activity.record('fixture-user','read',now);
    return [[null,1]];
  }};
  const flush=()=>activity.flush({pipeline:()=>batch} as never,'instance',now,[]);
  for(let i=0;i<50;i++) activity.record('fixture-user','send',now);
  await assert.rejects(flush(),/write_failed/);
  await flush();
  await flush();
  await flush();
  const writes=calls.filter(args=>args[1]===3);
  assert.deepEqual(writes.map(args=>args.at(-1)),[1,1,3]);
  assert.equal(new Set(writes.map(args=>args.at(-2))).size,1);
  assert.doesNotMatch(JSON.stringify(calls),/fixture-user|isolated-test/);
});
