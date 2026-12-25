import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { renderEnvExample } from '../../packages/api-server/src/config-schema.ts';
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

test('console reads require a session, project accounts and gate configuration changes', async t => {
  const dir = mkdtempSync(join(tmpdir(),'closechat-admin-http-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'.env'),'CLOSECHAT_DB_MYSQL_PASSWORD=redacted-example');
  const api = await serve(t,{
    environment:new EnvironmentCommand(dir,{}),
  });
  for (const path of ['/environment']) assert.equal((await api.request(path)).status,401);
  const login = await api.request('/login',{method:'POST',body:{username:'alice',password,totp:totpCode(api.secret,totpStep(Date.now()))}});
  const cookie = login.cookie!;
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
