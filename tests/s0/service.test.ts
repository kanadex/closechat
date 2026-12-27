import {deviceLabel,canonicalIp,locateIp,loginAddress,loginProxies} from '../../packages/api-server/src/devices.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvironmentCommand } from '../../packages/api-server/src/env-command.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { AdminService, AdminError, serviceChecks } from '../../packages/api-server/src/admin/admin-service.ts';
import { generateTotpSecret, sealMfaCredential, totpCode, totpStep, openMfaCredential } from '../../packages/api-server/src/admin/mfa.ts';
import { hashPassword } from '../../packages/api-server/src/password.ts';
import { FakeAdminStore, FakeAuditStore } from './admin-fixtures.ts';

const adminSecret = randomBytes(32);
const kek = randomBytes(32);
const password = 'correct horse battery staple';
const fixedNow = 1_800_000_000_000;

async function setup() {
  const store = new FakeAdminStore();
  const audit = new FakeAuditStore();
  const passwordHash = await hashPassword(password);
  const secret = generateTotpSecret();
  const accountId = store.addAccount({ username: 'alice', passwordHash, mfaCiphertext: sealMfaCredential(kek, secret, 0) });
  store.grants.set('grant-1', { accountId, role: 'admin', grantedBy: accountId, grantedAt: 0, expiresAt: null });
  const service = new AdminService({ store, audit, adminSecret, kek, now: () => fixedNow });
  return { store, audit, service, accountId, secret, passwordHash };
}

const codeFor = (secret: string, offset = 0) => totpCode(secret, totpStep(fixedNow) + offset);

function expectFailure(promise: Promise<unknown>, status: number, code?: string) {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AdminError);
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    return true;
  });
}

test('business schema sync requires the root, an unblocked fresh digest and one scoped proof', async () => {
  const { store, audit, secret, accountId } = await setup();
  const target = randomUUID();
  const digest = randomBytes(32).toString('hex');
  const writes: string[] = [];
  const blockers: string[] = [];
  const service = new AdminService({
    store, audit, adminSecret, kek, now: () => fixedNow,
    community: async expected => {
      if (expected !== undefined) writes.push(expected);
      return {
        target, digest, checkedAt: fixedNow, blockers, tables: [], applied: expected ? 1 : 0,
        actions: expected ? [] : [{ table: 'profile_options', sql: 'fixture' }],
      };
    },
  });
  const manager = { ...await service.actorFor(accountId), role: 'superadmin' as const };
  await expectFailure(service.communitySchema(manager),403);
  await expectFailure(service.reauth(manager,{ action:'community.sync', target_id:target, totp:codeFor(secret) }),403);
  store.root.rootAccountId = accountId;
  const actor = await service.actorFor(accountId);
  const proof = await service.reauth(actor,{ action:'community.sync', target_id:target, totp:codeFor(secret) });
  const request = { digest, action_token:proof.token };
  await expectFailure(service.communitySchema(actor,{ digest }),428);
  await expectFailure(service.communitySchema(actor,{ ...request, digest: 'obsolete' }),409);
  blockers.push('profile_options: incompatible');
  await expectFailure(service.communitySchema(actor,request),409);
  blockers.pop();
  assert.deepEqual(writes,[]);
  assert.equal((await service.communitySchema(actor,request)).applied,1);
  assert.deepEqual(audit.events.slice(-2).map(row => row.action),['community.review','community.sync']);
  await expectFailure(service.communitySchema(actor,request),401);
  assert.deepEqual(writes,[digest]);
});

test('private detail removal is account-bound and never exposes the record', async () => {
  const { store, audit, secret, accountId, passwordHash } = await setup();
  const root = store.addAccount({username:'origin',passwordHash});
  const target = store.addAccount({username:'member',passwordHash});
  store.root.rootAccountId = root;
  const cleared: string[] = [];
  const service = new AdminService({
    store, audit, adminSecret, kek, now: () => fixedNow,
    clearDetails: async id => cleared.push(id),
  });
  const actor = await service.actorFor(accountId);
  await expectFailure(service.clearDetails(actor,root,''),403);
  await expectFailure(service.clearDetails({...actor,role:'viewer'},target,''),403);
  await expectFailure(service.clearDetails(actor,target,''),428);
  const {token} = await service.reauth(actor,{ action:'user.details.clear', target_id:target, totp:codeFor(secret) });
  await expectFailure(service.clearDetails(actor,accountId,token),401);
  assert.equal(await service.clearDetails(actor,target,token),undefined);
  assert.deepEqual(audit.events.at(-1)?.metadata,{});
  await expectFailure(service.clearDetails(actor,target,token),401);
  assert.deepEqual(cleared,[target]);
});

test('login requires a fresh TOTP code and records the decision', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  assert.equal(session.actor.role, 'admin');
  assert.equal(session.actor.is_root, false);
  assert.equal(context.audit.events.at(-1)?.action, 'admin.login');
  assert.ok(await context.service.readSession(session.token));

  await expectFailure(context.service.login({ username: 'alice', password, totp: codeFor(context.secret) }), 401, 'invalid_credentials');
  assert.equal(context.audit.events.at(-1)?.action, 'admin.login.denied');
});

test('signed-in actions require a fresh code, the server can still select both factors', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);

  const created = await context.service.reauth(session.actor, {
    password: '', totp: codeFor(context.secret, 1), action: 'invitation.create', target_id: null,
  });
  assert.equal(created.action, 'invitation.create');

  assert.equal(session.actor.reauth_method, 'totp');
  const action = { totp: codeFor(context.secret, 1), action: 'user.status.change', target_id: null };
  await expectFailure(context.service.reauth(session.actor, action), 401, 'invalid_credentials');
  const next = { ...action, totp: codeFor(context.secret, 2) };
  const strict = new AdminService({ ...context, adminSecret, kek, now: () => fixedNow + 30_000, reauthMethod: 'password_totp' });
  assert.equal((await strict.actorFor(context.accountId)).reauth_method, 'password_totp');
  await expectFailure(strict.reauth(session.actor, next), 401, 'invalid_credentials');
  assert.ok((await strict.reauth(session.actor, { ...next, password })).token);
});

test('an active admin session slides forward instead of expiring on a fixed date', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  const fourteenDays = 14 * 24 * 60 * 60 * 1000;
  assert.equal(session.expiresAt - fixedNow, fourteenDays);

  // 十三天后再来一次请求：绝对到期时间必须继续往后滚，而不是停在首次登录那天。
  const later = fixedNow + 13 * 24 * 60 * 60 * 1000;
  const sliding = new AdminService({
    store: context.store, audit: context.audit, adminSecret, kek, now: () => later,
  });
  assert.ok(await sliding.readSession(session.token));
  const record = context.store.sessions.get(session.sessionId);
  assert.equal(record?.expiresAt, later + fourteenDays);
});

test('wrong password, unknown account and missing grant answer identically', async () => {
  const context = await setup();
  await expectFailure(context.service.login({ username: 'alice', password: 'wrong password value', totp: codeFor(context.secret) }), 401, 'invalid_credentials');
  await expectFailure(context.service.login({ username: 'nobody', password, totp: codeFor(context.secret) }), 401, 'invalid_credentials');

  const viewerId = context.store.addAccount({ username: 'bob', passwordHash: await hashPassword(password), mfaCiphertext: sealMfaCredential(kek, generateTotpSecret(), 0) });
  await expectFailure(context.service.login({ username: 'bob', password, totp: codeFor(openMfaCredential(kek, context.store.accounts.get(viewerId)!.mfaCiphertext!).secret) }), 401);
});

test('an account without MFA can only enrol, and the ticket is single use', async () => {
  const context = await setup();
  const secret = generateTotpSecret();
  const accountId = context.store.addAccount({ username: 'carol', passwordHash: await hashPassword(password) });
  context.store.grants.set('grant-2', { accountId, role: 'viewer', grantedBy: accountId, grantedAt: 0, expiresAt: null });

  const pending = await context.service.login({ username: 'carol', password, totp: '', ip: '127.0.0.1' });
  assert.ok('status' in pending && pending.status === 'mfa_enrollment_required');
  const ticket = pending.ticket;
  await expectFailure(context.service.enrollMfa({ ticket, secret, code: '000000', ip: '127.0.0.1' }), 400, 'invalid_mfa_code');
  const enrolled = await context.service.enrollMfa({ ticket, secret, code: totpCode(secret, totpStep(fixedNow)), ip: '127.0.0.1' });
  assert.equal(enrolled.actor.role, 'viewer');
  assert.ok(context.store.accounts.get(accountId)?.mfaCiphertext);
  await expectFailure(context.service.enrollMfa({ ticket, secret, code: totpCode(secret, totpStep(fixedNow) + 1), ip: '127.0.0.1' }), 401, 'invalid_ticket');
});

test('sensitive writes need a single-use action token bound to the target', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  const actor = session.actor;
  const target = context.store.addAccount({ username: 'dave', passwordHash: await hashPassword(password) });

  await expectFailure(context.service.setUserStatus(actor, { accountId: target, status: 'suspended', actionToken: '' }), 428, 'action_token_required');
  const reauth = await context.service.reauth(actor, { password, totp: codeFor(context.secret, 1), action: 'user.status.change', target_id: target });
  // A token bound to one target cannot drive the same action on another account.
  const other = context.store.addAccount({ username: 'eve', passwordHash: await hashPassword(password) });
  await expectFailure(context.service.setUserStatus(actor, { accountId: other, status: 'suspended', actionToken: reauth.token }), 401, 'action_token_invalid');
  await context.service.setUserStatus(actor, { accountId: target, status: 'suspended', actionToken: reauth.token });
  assert.equal(context.store.accounts.get(target)?.status, 'suspended');
  await expectFailure(context.service.setUserStatus(actor, { accountId: target, status: 'active', actionToken: reauth.token }), 401, 'action_token_invalid');
  assert.equal(context.audit.events.at(-1)?.action, 'user.status.change');
  assert.equal(context.audit.events.at(-1)?.metadata.previous_status, 'active');
});

test('an admin edits nickname and avatar with a bound token and audit', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  const target = context.store.addAccount({ username: 'hugo', passwordHash: await hashPassword(password) });

  await expectFailure(context.service.updateUserProfile(session.actor, {
    accountId: target, nickname: 'Hugo', avatar: null, actionToken: '',
  }), 428, 'action_token_required');
  await expectFailure(context.service.updateUserProfile(session.actor, {
    accountId: target, nickname: '   ', avatar: null, actionToken: 'x',
  }), 400, 'invalid_nickname');
  await expectFailure(context.service.updateUserProfile(session.actor, {
    accountId: target, nickname: 'Hugo', avatar: 'data:image/png;base64,AAAA', actionToken: 'x',
  }), 400, 'invalid_avatar');

  const reauth = await context.service.reauth(session.actor, {
    password, totp: codeFor(context.secret, 1), action: 'user.profile.update', target_id: target,
  });
  await context.service.updateUserProfile(session.actor, {
    accountId: target, nickname: 'Hugo', avatar: null, actionToken: reauth.token,
  });
  assert.equal(context.store.accounts.get(target)?.nickname, 'Hugo');
  assert.equal(context.audit.events.at(-1)?.action, 'user.profile.update');
  assert.equal(context.audit.events.at(-1)?.metadata.nickname, 'Hugo');

  await expectFailure(context.service.updateUserProfile(session.actor, {
    accountId: target, nickname: 'Hugo 2', avatar: null, actionToken: reauth.token,
  }), 401, 'action_token_invalid');
});

test('a viewer cannot change status even with a valid token', async () => {
  const context = await setup();
  const viewerId = context.store.addAccount({ username: 'erin', passwordHash: await hashPassword(password), mfaCiphertext: sealMfaCredential(kek, generateTotpSecret(), 0) });
  context.store.grants.set('grant-3', { accountId: viewerId, role: 'viewer', grantedBy: viewerId, grantedAt: 0, expiresAt: null });
  const secret = openMfaCredential(kek, context.store.accounts.get(viewerId)!.mfaCiphertext!).secret;
  const session = await context.service.login({ username: 'erin', password, totp: codeFor(secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  const target = context.store.addAccount({ username: 'frank', passwordHash: await hashPassword(password) });
  await expectFailure(context.service.setUserStatus(session.actor, { accountId: target, status: 'suspended', actionToken: 'x' }), 403, 'forbidden');
});

test('a stalled audit outbox blocks sensitive writes', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  const target = context.store.addAccount({ username: 'gina', passwordHash: await hashPassword(password) });
  const reauth = await context.service.reauth(session.actor, { password, totp: codeFor(context.secret, 1), action: 'user.status.change', target_id: target });
  context.audit.backlog = 501;
  await expectFailure(context.service.setUserStatus(session.actor, { accountId: target, status: 'suspended', actionToken: reauth.token }), 503, 'audit_backlog');
  assert.equal(context.store.accounts.get(target)?.status, 'active');
});

test('bootstrap creates the root exactly once and refuses replay', async () => {
  const store = new FakeAdminStore();
  const audit = new FakeAuditStore();
  const service = new AdminService({ store, audit, adminSecret, kek, now: () => fixedNow });
  const token = randomBytes(32).toString('base64url');
  await store.stageBootstrapToken(service.tokenDigest(token, 'action'), fixedNow + 3_600_000);
  const secret = generateTotpSecret();
  const result = await service.bootstrap({
    token, username: 'root-user', password: 'Str0ng-Passphrase-2026',
    mfa_secret: secret, mfa_code: totpCode(secret, totpStep(fixedNow)),
  });
  assert.equal(result.username, 'root-user');
  assert.equal(store.root.initialized, true);
  assert.equal(store.root.rootAccountId, result.account_id);
  assert.equal(audit.events.at(-1)?.action, 'root.bootstrap');
  await expectFailure(service.bootstrap({
    token, username: 'second-root', password: 'Str0ng-Passphrase-2026',
    mfa_secret: secret, mfa_code: totpCode(secret, totpStep(fixedNow)),
  }), 400, 'bootstrap_already_initialized');
});

test('a rejected bootstrap code names the clock gap instead of failing silently', async () => {
  const store = new FakeAdminStore();
  const audit = new FakeAuditStore();
  const service = new AdminService({ store, audit, adminSecret, kek, now: () => fixedNow });
  const token = randomBytes(32).toString('base64url');
  await store.stageBootstrapToken(service.tokenDigest(token, 'action'), fixedNow + 3_600_000);
  const secret = generateTotpSecret();
  // Four steps ahead is the shape of a host whose clock runs two minutes behind.
  await assert.rejects(
    service.bootstrap({
      token, username: 'root-user', password: 'Str0ng-Passphrase-2026',
      mfa_secret: secret, mfa_code: totpCode(secret, totpStep(fixedNow) + 4),
    }),
    (error: unknown) => {
      assert.ok(error instanceof AdminError);
      assert.equal(error.code, 'invalid_mfa_code');
      assert.equal(error.details?.skew_steps, 4);
      assert.equal(error.details?.skew_seconds, 120);
      assert.equal(error.details?.server_time, fixedNow);
      return true;
    },
  );
  assert.equal(store.root.initialized, false, 'a rejected code must not create the root');
});

test('root-only actions are refused for granted administrators', async () => {
  const context = await setup();
  const session = await context.service.login({ username: 'alice', password, totp: codeFor(context.secret), ip: '127.0.0.1' });
  assert.ok('token' in session);
  await expectFailure(context.service.transferRoot(session.actor, {
    targetUsername: 'alice', confirmation: 'TRANSFER', actionToken: 'x',
  }), 403, 'forbidden');
  assert.equal(context.store.grants.size, 1);
});


test('failed plugin changes retain the registry request id and only verified metadata',async()=>{
  const {store,audit,service,secret}=await setup();
  const login=await service.login({username:'alice',password,totp:codeFor(secret),ip:'127.0.0.1'});
  assert.ok('token' in login);
  let received='';
  const plugins={change:async(_change:unknown,_id:string,_audit:unknown,id:string)=>{
    received=id;
    throw Error('plugin_untrusted');
  }} as unknown as import('../../packages/api-server/src/plugins/loader.ts').PluginRegistry;
  const admin=new AdminService({store,audit,plugins,adminSecret,kek,now:()=>fixedNow});
  const change={revision:1,id:'example.trial',action:'configure',policy:'optional',enabled:true,reason:'private reason'};
  await expectFailure(admin.plugins(login.actor,{change}),403,'forbidden');
  assert.deepEqual(audit.events.at(-1)?.metadata,{});
  assert.equal(received,'');
  await expectFailure(admin.plugins({...login.actor,role:'superadmin'},{change}),409,'plugin_untrusted');
  assert.ok(received);
  assert.equal(audit.events.at(-1)?.requestId,received);
  assert.deepEqual(audit.events.at(-1)?.metadata,{plugin:change.id,operation:'configure'});
});

test('device access requires admin permission and revocation consumes a session-bound token',async()=>{
  const {store,audit,secret}=await setup();
  const target='00000000-0000-4000-8000-000000000001';
  const login='00000000-0000-4000-8000-000000000002';
  const calls:string[]=[];
  const service=new AdminService({store,audit,adminSecret,kek,now:()=>fixedNow,devices:{
    list:async()=>[],revoke:async(a,id)=>{calls.push(a,id);return true;},changed:async a=>{calls.push(a);},
  }});
  const session=await service.login({username:'alice',password,totp:codeFor(secret)});
  assert.ok('actor' in session);
  const actor=session.actor;
  await expectFailure(service.userDevices({...actor,role:'moderator'},target),403);
  await service.userDevices(actor,target);
  await expectFailure(service.userDevices(actor,target,login),428);
  const action=await service.reauth(actor,{password,totp:codeFor(secret,1),action:'user.device.revoke',target_id:login});
  await expectFailure(service.userDevices(actor,target,target,action.token),401);
  await service.userDevices(actor,target,login,action.token);
  assert.equal(audit.events.at(-1)?.action,'user.device.revoke');
  await expectFailure(service.userDevices(actor,target,login,action.token),401);
  assert.deepEqual(calls,[target,login,target]);
});

test('Web login hints preserve mobile precedence and IP lookup uses both bundled address families',async()=>{
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/ABC)',{}),'Android|Pixel 9');
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 10; K)',{model:'OnePlus 13'}),'Android|OnePlus 13');
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18 like Mac OS X)',{}),'iOS|iPhone');
  assert.equal(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X)',{touch:true}),'iOS|iPad');
  assert.equal(canonicalIp('::ffff:127.0.0.1'),'127.0.0.1');
  const peers=loginProxies('10.1.0.1,::1');
  assert.equal(loginAddress('10.1.0.2',{'x-real-ip':'1.2.3.4'},peers),'10.1.0.2');
  assert.equal(loginAddress('::ffff:10.1.0.1',{'x-real-ip':'2400:3200::1'},peers),'2400:3200::1');
  assert.equal(loginAddress('::1',{'x-real-ip':'1.2.3.4, 1.2.3.5'},peers),'');
  assert.throws(()=>loginProxies('127.0.0.1,0.0.0.0/0'));
  assert.equal(await locateIp('fd00::1'),'局域网');
  assert.equal(await locateIp('invalid'),null);
  assert.ok(await locateIp('8.8.8.8'));
  assert.ok(await locateIp('2400:3200::1'));
});

test('HTTP and upgraded sockets accept only the configured immediate proxy and its exact header',()=>{
  const trust=loginProxies('127.0.0.1','::1,2606:4700::/32,173.245.48.0/20');
  const headers={'cf-connecting-ip':'2400:3200::1','x-real-ip':'8.8.8.8','x-forwarded-for':'127.0.0.1, 1.1.1.1'};
  assert.equal(loginAddress('2400:3200::2',headers,trust),'2400:3200::2');
  assert.equal(loginAddress('173.245.64.1',headers,trust),'173.245.64.1');
  assert.equal(loginAddress('::ffff:127.0.0.1',headers,trust),'8.8.8.8');
  assert.equal(loginAddress('127.0.0.1',{'x-forwarded-for':'1.1.1.1'},trust),'');
  for(const peer of ['::1','2606:4700:ffff::1','173.245.48.1']){
    assert.equal(loginAddress(peer,headers,trust),'2400:3200::1');
    assert.equal(loginAddress(peer,{'cf-connecting-ip':'240.0.0.1','cf-connecting-ipv6':'2400:3200::2'},trust),'2400:3200::2');
    assert.equal(loginAddress(peer,{'cf-connecting-ip':'8.8.8.8','cf-connecting-ipv6':'2400:3200::2'},trust),'8.8.8.8');
    for(const invalid of ['', '127.0.0.1','::1','240.0.0.1','1.1.1.1, 8.8.8.8','::1%eth0','0x08080808']){
      assert.equal(loginAddress(peer,{'cf-connecting-ip':invalid},trust),'');
    }
  }
  assert.throws(()=>loginProxies('::1','::1'));
  for(const invalid of ['::/0','0.0.0.0/0','localhost','::ffff:127.0.0.1/32','1.2.3.4/33','1.2.3.4/24/x'])
    assert.throws(()=>loginProxies('',invalid));
});

test('single-hop ingress takes only the rightmost XFF from explicitly named peers',()=>{
  const trust=loginProxies('','','127.0.0.1,::1');
  const headers={'x-real-ip':'8.8.8.8','cf-connecting-ip':'1.1.1.1','x-forwarded-for':'192.0.2.123, 2400:3200::1'};
  assert.equal(loginAddress('::ffff:127.0.0.1',headers,trust),'2400:3200::1');
  assert.equal(loginAddress('::1',{'x-forwarded-for':'8.8.8.8'},trust),'8.8.8.8');
  assert.equal(loginAddress('2001:4860:4860::8888',headers,trust),'2001:4860:4860::8888');
  assert.equal(loginAddress('127.0.0.1',headers,loginProxies()),'127.0.0.1');
  for(const invalid of ['1.1.1.1,', '1.1.1.1, unknown','[::1]:443','::1%eth0',''])
    assert.equal(loginAddress('127.0.0.1',{...headers,'x-forwarded-for':invalid},trust),'');
  assert.throws(()=>loginProxies('127.0.0.1','','::ffff:127.0.0.1'));
  assert.throws(()=>loginProxies('','::1','::1'));
});

test('grants and root transfers bind the exact selected identity and reject replacement or replay', async () => {
  for (const action of ['grant.create','root.transfer'] as const) {
    const { store,service,secret,accountId,passwordHash } = await setup();
    store.root.rootAccountId = accountId;
    const actor = await service.actorFor(accountId);
    const bob = store.addAccount({ username:'bob', passwordHash });
    store.addAccount({ username:'carol', passwordHash });
    const auth = { action, password, totp:codeFor(secret), target_id:bob };
    await expectFailure(service.reauth(actor,{...auth,target_id:null}),400,'invalid_target');
    const proof = await service.reauth(actor,auth);
    const submit = (username:string) => action === 'grant.create'
      ? service.createGrant(actor,{username,role:'viewer',expiresInDays:7,actionToken:proof.token})
      : service.transferRoot(actor,{targetUsername:username,confirmation:'TRANSFER',actionToken:proof.token});
    await expectFailure(submit('carol'),401,'action_token_invalid');
    await submit('bob');
    if (action === 'grant.create') assert.deepEqual(await store.activeRoles(bob,fixedNow),['viewer']);
    else assert.equal(store.root.rootAccountId,bob);
    await expectFailure(submit('bob'),401,'action_token_invalid');
  }
});

test('configuration permissions, token binding, outbox pressure and audit errors protect publication', async t => {
  const dir = mkdtempSync(join(tmpdir(),'closechat-config-service-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'.env');
  const original = 'CLOSECHAT_MEDIA_DOWNLOAD_MODE=direct\nCLOSECHAT_DB_MYSQL_PASSWORD=omit-this-value\n';
  writeFileSync(file, original);
  const {store,audit,secret,accountId} = await setup();
  const make = () => new AdminService({store,audit,kek,adminSecret,now:()=>fixedNow,environment:new EnvironmentCommand(dir,{})});
  const service = make();
  const reader = await service.actorFor(accountId);
  const viewer = {...reader,role:'viewer' as const};
  const actor = {...reader,role:'superadmin' as const};
  assert.throws(()=>service.environment(viewer),/权限/);
  const snapshot = service.environment(reader);
  assert.doesNotMatch(JSON.stringify(snapshot),/omit-this-value/);
  const draft = {revision:snapshot.revision,fill:false,changes:{CLOSECHAT_MEDIA_DOWNLOAD_MODE:'relay'}};
  assert.throws(()=>service.previewEnvironment(reader,draft),/权限/);
  const credential = {...draft,replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'replacement-only'}};
  const restart = {...draft,fill:true,changes:{CLOSECHAT_HTTP_PORT:'18087'}};
  for (const input of [credential,restart]) {
    await expectFailure(service.testEnvironment(actor,input),403);
    assert.throws(()=>service.previewEnvironment(actor,input),/权限/);
  }
  const owner = {...actor,is_root:true};
  assert.ok((await service.testEnvironment(owner,credential)).valid);
  const trialDraft={...draft,fill:true,changes:{...draft.changes,CLOSECHAT_MEDIA_DOWNLOAD_PAIR:'2'}};
  const trial=await service.testEnvironment(actor,trialDraft,{bytes:12582912,requests:4});
  assert.deepEqual(trial.trial,{accepted:2,requests:4,bytes:12582912,multipart:true,mode:'relay',pair:2,source:600});
  const again=await service.testEnvironment(actor,trialDraft,{bytes:1024,requests:4});
  assert.equal(again.trial?.accepted,2);
  assert.equal(again.trial?.multipart,false);
  await expectFailure(service.testEnvironment(actor,draft,{requests:101}),400);
  await expectFailure(service.testEnvironment(reader,draft,{}),403);
  assert.equal(readFileSync(file,'utf8'),original);
  const replacementPlan = service.previewEnvironment(owner,credential);
  assert.doesNotMatch(JSON.stringify(replacementPlan),/replacement-only|omit-this-value/);
  assert.notEqual(replacementPlan.target,service.previewEnvironment(owner,{...credential,
    replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'another-value'}}).target);
  assert.ok(service.previewEnvironment(owner,restart).restart.length);
  const {target} = service.previewEnvironment(actor,draft);
  const auth = {action:'configuration.apply',target_id:target,password,totp:codeFor(secret)};
  await expectFailure(service.reauth(reader,auth),403);
  await expectFailure(service.reauth(actor,{...auth,totp:''}),401);
  const proof = await service.reauth(actor,{...auth,password:undefined});
  const body = {draft,target,action_token:proof.token};
  const request = randomUUID();
  await expectFailure(service.applyEnvironment(actor,{...body,target:randomUUID()},request),409);
  await expectFailure(service.applyEnvironment(actor,{...body,action_token:''},request),428);
  audit.backlog=501;
  await expectFailure(service.applyEnvironment(actor,body,request),503);
  audit.backlog=0;
  assert.equal(readFileSync(file,'utf8'),original);
  const published = await service.applyEnvironment(actor,body,request);
  assert.ok(published.auditRecorded);
  assert.equal(audit.events.at(-2)?.action,'configuration.prepare');
  assert.equal(audit.events.at(-1)?.metadata.version,published.version.id);
  assert.equal(audit.events.at(-1)?.requestId,request);
  await expectFailure(service.applyEnvironment(actor,body,request),409);
  assert.doesNotMatch(JSON.stringify(audit.events),/omit-this-value/);
  const back = { ...draft,revision:service.environment(reader).revision,changes:{CLOSECHAT_MEDIA_DOWNLOAD_MODE:'direct'} };
  const undo = service.previewEnvironment(actor,back);
  const next = await service.reauth(actor,{...auth,target_id:undo.target,totp:codeFor(secret,1)});
  audit.append = async () => { throw Error('outbox unavailable'); };
  await assert.rejects(service.applyEnvironment(actor,{draft:back,target:undo.target,action_token:next.token},randomUUID()),/outbox unavailable/);
  assert.equal(service.environment(reader).history.length,1);
  assert.match(readFileSync(file,'utf8'),/MODE=relay/);
});

test('live dependency results are bounded, shared and contain no native error details',async()=>{
  let count=0;
  const probe=serviceChecks({
    db:async()=>{count++;return true;},
    audit:async()=>{throw Error('omit-this-diagnostic');},
    redis:()=>new Promise<boolean>(()=>{}),
  },20);
  const [first,second]=await Promise.all([probe(),probe()]);
  assert.equal(count,1);
  assert.deepEqual(first,second);
  assert.deepEqual(first.map(row=>row.status),['pass','error','timeout']);
  assert.doesNotMatch(JSON.stringify(first),/omit-this-diagnostic/);
});

test('dashboard separates per-role media observations from aggregated connection counts',async()=>{
  const {store,audit,accountId}=await setup();
  const version=randomUUID();
  const chat={nodes:[{at:fixedNow,connections:3,rss:1024,heap:100,capacity:1,hostMemory:4096,uptime:300,
    interval:10000,cpu:12,loop:22,media:{state:'file' as const,version}}],hours:[]};
  const service=new AdminService({store,audit,kek,adminSecret,now:()=>fixedNow,chat:async()=>chat,
    overview:async include=>({accounts:1,registrations:1,active:1,invitations:0,remaining:0,grants:include?1:null})});
  const actor=await service.actorFor(accountId);
  const viewer=await service.overview({...actor,role:'viewer'});
  assert.equal(viewer.chat?.nodes[0]?.connections,3);
  assert.equal(viewer.grants,null);
  assert.doesNotMatch(JSON.stringify(viewer),new RegExp(version));
  const admin=await service.overview(actor);
  assert.equal(admin.chat?.nodes[0]?.media?.version,version);
  assert.equal(admin.grants,1);
});
