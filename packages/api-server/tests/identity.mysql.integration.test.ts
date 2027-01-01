import assert from 'node:assert/strict';
import { claimExpired, cloudFiles } from '../src/media/cloud.ts';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { calendarDay, localDayStart } from '@closechat/shared/time-format';
import { createPool } from 'mysql2/promise';
import { runSchemaCommand } from '../src/schema-cli.ts';
import { communityCapabilities, communityCommand, readMySqlSchema } from '../src/schema-reconcile.ts';
import { drainActivity, mergeSketch, recordDelta, readCalendar, recoverActivity, recoverMessageActivity } from '../src/activity/persistence.ts';
import { AccountActivity, persistentReport } from '../src/activity/accounts.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import {webProfile} from '../../plugin-loader/catalog.ts';
import { packageToBundle } from '../../plugin-loader/package-file.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatApi } from '../src/http.ts';
import { EP } from '@closechat/shared/endpoints';
import { initialScopes, type DetailScopes } from '@closechat/shared/profile';
import { createAdmissionRedis, AdmissionLimiter } from '../src/rate-limit.ts';
import { createCredentialVerifier, registerAccount } from '../src/registration.ts';
import { ChatStickers } from '../src/media/stickers.ts';
import { ChatImages, fingerprint } from '../src/media/images.ts';
import { StickerPacks } from '../src/media/sticker-packs.ts';
import { LocalMediaStore, MediaStorage, S3MediaStore, multipartThreshold } from '../src/media/storage.ts';
import { ChatSessions } from '../src/session.ts';
import { AuditStore } from '../src/admin/audit-store.ts';
import { AdminStore } from '../src/admin/admin-store.ts';
import { PluginRegistry } from '../src/plugins/loader.ts';
import { PluginPackageStore,loadDistribution,packageDigest } from '../src/plugins/store.ts';
import { applyPluginStorage, planPluginStorage } from '../src/plugins/schema.ts';
import { digest as pluginDigest, parseBundle, type Bundle } from '../../plugin-loader/registry.ts';
import { MySqlChatStore } from '../src/mysql-store.ts';
import { openConversation } from '../src/social.ts';
import { readHistoryWindow, resolveHistoryQuery } from '@closechat/shared/chat-store';
import { openMessage } from '@closechat/shared/crypto';
import { decodePlaintext } from '@closechat/shared/crypto';
import type { ImageAttachment, ImageDownloadTicket, StickerDirectory, StickerDownloadTicket, StickerPack } from '@closechat/shared/protocol';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import {listDevices,terminateDevice,deviceBus,loginEvents,loginProxies} from '../src/devices.ts';
import { verifyChatBrowser } from './chat.browser-fixture.ts';
import { catalogBus } from '../src/plugins/loader.ts';
import { chatMonitor, ChatReporter } from '../src/activity/telemetry.ts';
import { RedisPresence } from '../src/presence.ts';
import { webauthnFixture } from './webauthn-fixture.ts';
import type { ImageUploadTicket } from '../../frontend/src/api.ts';
import { encryptImageVariant, uploadImageVariants } from '../../frontend/src/image-upload.ts';

const urls = {
  business: process.env.CLOSECHAT_TEST_DATABASE_URL,
  keys: process.env.CLOSECHAT_TEST_KEY_DATABASE_URL,
  audit: process.env.CLOSECHAT_TEST_AUDIT_DATABASE_URL,
};

function fixtureUrl(value: string | undefined, name: string): URL {
  if (!value) throw new Error('Missing isolated test database URL');
  const url = new URL(value);
  if (url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' + name || !url.username || !url.password) {
    throw new Error('Integration tests only accept the isolated loopback database ' + name);
  }
  return url;
}

test('schema source is replayable and supports registration transactions', async (t) => {
  // 缺夹具时直接失败并给出补齐方式：静默跳过会让本地与 CI 出现两种“通过”。
  const missing = [
    ['CLOSECHAT_TEST_DATABASE_URL', urls.business],
    ['CLOSECHAT_TEST_KEY_DATABASE_URL', urls.keys],
    ['CLOSECHAT_TEST_AUDIT_DATABASE_URL', urls.audit],
    ['CLOSECHAT_TEST_REDIS_URL', process.env.CLOSECHAT_TEST_REDIS_URL],
  ].filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) {
    throw new Error('集成夹具缺少 ' + missing.join('、') + '；本机用 pnpm run test:local 自动准备，或按 docs/operations/03 手工提供');
  }
  const targets = [
    [fixtureUrl(urls.business, 'closechat_test'), 'CLOSECHAT_DB'],
    [fixtureUrl(urls.keys, 'closechat_keys_test'), 'CLOSECHAT_KEY_DB'],
    [fixtureUrl(urls.audit, 'closechat_audit_test'), 'CLOSECHAT_AUDIT_DB'],
  ] as const;
  const fixturePool = (url: URL, connectionLimit = 8) => createPool({
    host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: url.pathname.slice(1), connectionLimit,
    waitForConnections: true, queueLimit: 16, multipleStatements: false, timezone: 'Z',
    // 夹具固定在回环上，MySQL 8 的 caching_sha2_password 需要取公钥才能完成无 TLS 认证。
    allowPublicKeyRetrieval: true,
  });
  const pools = targets.map(([url]) => fixturePool(url));
  const redisAddress = process.env.CLOSECHAT_TEST_REDIS_URL!;
  if (!/^redis:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/15$/.test(redisAddress)) throw new Error('Redis fixture must use loopback database 15');
  const redis = createAdmissionRedis(redisAddress);
  t.after(() => redis.disconnect());
  await redis.connect();
  const fixtureLimiter = () => new AdmissionLimiter(redis, Buffer.alloc(32, 21).toString('base64url'), 'schema-test:' + randomUUID() + ':');
  const limiter = fixtureLimiter();
  try {
    const cwd = await mkdtemp(join(tmpdir(), 'closechat-mysql-schema-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = {};
    for (const [url, prefix] of targets) {
      env[prefix + '_CLIENT'] = 'mysql';
      env[prefix + '_MYSQL_HOST'] = url.hostname;
      env[prefix + '_MYSQL_PORT'] = url.port || '3306';
      env[prefix + '_MYSQL_DATABASE'] = url.pathname.slice(1);
      env[prefix + '_MYSQL_SCHEMA_USER'] = decodeURIComponent(url.username);
      env[prefix + '_MYSQL_SCHEMA_PASSWORD'] = decodeURIComponent(url.password);
    }
    const run = async (args: string[]) => {
      const output: string[] = [];
      await runSchemaCommand(args, cwd, env, message => output.push(message));
      return output.join('\n');
    };
    const apply = async () => {
      const digest = /sha256=([a-f0-9]{64})/.exec(await run(['plan']))?.[1];
      assert.ok(digest);
      return run(['sync', '--digest=' + digest]);
    };
    await t.test('reviewed business extensions converge before the main installer runs', async () => {
      const plan = await communityCommand(pools[0]!);
      assert.deepEqual(plan.blockers,[]);
      if (plan.actions.length) {
        await assert.rejects(communityCommand(pools[0]!,'stale'),/schema_changed/);
        assert.equal((await communityCommand(pools[0]!,plan.digest)).applied,plan.actions.length);
        await assert.rejects(communityCommand(pools[0]!,plan.digest),/schema_changed/);
      }
      assert.deepEqual((await communityCommand(pools[0]!)).actions,[]);
    });
    await apply();
    assert.match(await apply(), /applied=0 /);
    const business = pools[0]!;
    const adminPlan = await communityCommand(business);
    assert.ok(adminPlan.tables.some(row=>row.name==='message_reactions' && row.exists));
    assert.ok(!adminPlan.tables.some(row=>row.name==='messages'));
    assert.deepEqual(adminPlan.actions,[]);
    const code = 'schema-' + randomUUID();
    const digest = createHash('sha256').update(code).digest();
    await business.execute('INSERT INTO invitations (invitation_id, code_digest, max_uses, used_count, expires_at, revoked_at, created_by) VALUES (UUID_TO_BIN(?), ?, 1, 0, NULL, NULL, UUID_TO_BIN(?))', [randomUUID(), digest, randomUUID()]);
    assert.match(await apply(), /applied=0 /);
    const suffix = randomUUID().slice(0, 8);
    const results = await Promise.all(['first-' + suffix, 'second-' + suffix].map(username => registerAccount(business, {
      username, password: 'correct horse battery staple', confirmation: 'correct horse battery staple', invitationCode: code,
    })));
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.filter(result => !result.ok && result.code === 'invalid_invitation').length, 1);
    const [[usage]] = await business.query('SELECT used_count FROM invitations WHERE code_digest = ?', [digest]) as [[{ used_count: number }], unknown];
    assert.equal(usage?.used_count, 1);
    const winner = results.find(result => result.ok);
    assert.ok(winner?.ok);
    assert.deepEqual(await (await createCredentialVerifier(business))(winner.username, 'correct horse battery staple'), { accountId: winner.accountId, username: winner.username });
    await t.test('console aggregates and actor filtering use the isolated business and audit stores', async () => {
      const admin = new AdminStore(business);
      const audit = new AuditStore(business,pools[2]!);
      const counts = await admin.overview(false);
      assert.ok(counts.accounts >= 1 && counts.active >= 1);
      assert.equal(counts.grants,null);
      assert.ok(Number.isInteger((await admin.overview(true)).grants));
      const selected = await admin.searchUsers({query:winner.username,limit:8,offset:0,picker:true});
      assert.equal(selected.users[0]?.account_id,winner.accountId);
      assert.equal((await admin.searchUsers({query:'不存在_多字节%',limit:8,offset:0,picker:true})).total,0);
      const now = Date.now();
      const requestId = randomUUID();
      await audit.append({requestId,actorId:winner.accountId,action:'configuration.apply',targetType:'configuration',
        targetId:randomUUID(),outcome:'denied',metadata:{},occurredAt:now});
      await audit.deliverPending(100);
      const series = await audit.activity(now+1);
      assert.equal(series.length,168);
      assert.ok(series.some(hour=>hour.denied>0));
      const page = await audit.list({limit:10,offset:0,actorId:winner.accountId,action:'configuration.apply'});
      assert.ok(page.events.some(event=>event.request_id===requestId));
      assert.equal((await audit.list({actorId:winner.accountId,outcome:'success',limit:5,offset:0,action:'configuration.apply'})).total,0);
      const id=await admin.createGrant({accountId:winner.accountId,role:'viewer',grantedBy:winner.accountId,expiresAt:now+1000});
      try {
        const query={query:winner.username,status:'active',role:'viewer',limit:5,offset:0,order:'username'} as const;
        assert.equal((await admin.searchUsers({...query,at:now})).total,1);
        assert.equal((await admin.searchUsers({...query,at:now+1000})).total,0);
        assert.equal((await admin.searchUsers({...query,role:'none',at:now+1000})).total,1);
        const expired=await admin.listGrants(100,0,{at:now+1000,role:'viewer',status:'expired',order:'expiry'});
        assert.ok(expired.grants.some(row=>row.grant_id===id));
      } finally { await admin.revokeGrant(id); }
      const invite=await admin.createInvitation({createdBy:winner.accountId,maxUses:1,expiresAt:now+1,digest:randomBytes(32)});
      const filter={creator:winner.accountId,order:'expiry'} as const;
      assert.equal((await admin.listInvitations(1,0,{...filter,at:now,status:'active'})).invitations[0]?.invitation_id,invite);
      assert.equal((await admin.listInvitations(1,0,{...filter,at:now+1,status:'active'})).total,0);
      assert.equal((await admin.listInvitations(1,0,{...filter,at:now+1,status:'expired'})).total,1);
      await admin.revokeInvitation(invite,now+2);
      assert.equal((await admin.listInvitations(1,0,{...filter,at:now+3,status:'expired'})).total,0);
      assert.equal((await admin.listInvitations(1,0,{...filter,at:now+3,status:'revoked'})).total,1);
    });
    await t.test('chat telemetry merges processes, counts retries once, and preserves gaps after exit',async()=>{
      const prefix='metrics-test:'+randomUUID();
      const start=Math.floor(Date.now()/3600000)*3600000;
      const hour={start,text:3,media:2,inbound:400,outbound:920};
      const first=new ChatReporter(redis,prefix,()=>({connections:2,hours:[hour]}));
      const second=new ChatReporter(redis,prefix,()=>({connections:1,hours:[{start,text:1,media:0,inbound:25,outbound:200}]}));
      const read=()=>chatMonitor(redis,prefix)(Date.now());
      try {
        await first.publish();
        await first.publish();
        await second.publish();
        hour.media++;
        await first.publish();
        const data=await read();
        assert.equal(data?.nodes.reduce((sum,node)=>sum+node.connections,0),3);
        assert.equal(data?.hours.length,168);
        const current=data!.hours.find(h=>h.start===start)!;
        assert.equal(current.text,4);
        assert.equal(current.media,3);
        assert.ok(current.minutes<=2);
        assert.equal(data!.hours[0]!.minutes,0);
        assert.ok(await redis.ttl(prefix+':telemetry:v1:hour:'+start)>0);
        await first.close();
        await second.close();
        assert.equal((await read())?.nodes.length,0);
      } finally {
        await first.close();
        await second.close();
        await redis.del(prefix+':telemetry:v1:hour:'+start,prefix+':telemetry:v1:live');
      }
    });
    assert.equal(await (await createCredentialVerifier(business))(winner.username, 'incorrect password'), null);

    if(process.argv.includes('--plugin-matrix')){
      const script=new URL('./plugin-matrix.mjs',import.meta.url);
      const {matrix}=await import(script.href);
      await matrix({business,keys:pools[1],audit:new AuditStore(business,pools[2]!),winner,limiter,cwd});
      return;
    }

    // Independent namespaces, identical per-account limits and one common packet budget.
    const subject=randomUUID();
    for(const passkey of [false,true]){
      for(let i=0;i<8;i++)assert.equal(await limiter.pluginOperation('127.0.0.7',subject,passkey),true);
      assert.equal(await limiter.pluginOperation('127.0.0.7',subject,passkey),false);
    }
    const server = createChatApi({ pool: business, registrationLimiter: limiter }).listen(0, '127.0.0.1');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const httpCode = 'http-' + randomUUID();
    await business.execute('INSERT INTO invitations (invitation_id, code_digest, max_uses, created_by) VALUES (UUID_TO_BIN(?), ?, 1, UUID_TO_BIN(?))', [randomUUID(), createHash('sha256').update(httpCode).digest(), randomUUID()]);
    const send = async () => {
      const response = await fetch('http://127.0.0.1:' + address.port + EP.auth.register, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ username: 'http-' + suffix, password: 'correct horse battery staple', confirmation: 'correct horse battery staple', invitationCode: httpCode }),
      });
      await response.arrayBuffer();
      return response;
    };
    assert.equal((await send()).status, 201);
    for (let count = 0; count < 4; count++) assert.equal((await send()).status, 400);
    assert.equal((await send()).status, 429);
    await t.test('private media survives local to S3 and bucket rotation, then recall revokes HTTP reads', async (mediaTest) => {
      const peer = randomUUID();
      const outsider = randomUUID();
      const owner = winner.accountId;
      await business.execute('INSERT INTO users (account_id, username, nickname, joined_at) VALUES (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3)), (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3))',
        [peer, 'peer-' + suffix, 'Peer', outsider, 'other-' + suffix, 'Other']);
      await business.execute("INSERT INTO friends (account_id, friend_id, status, requested_by) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), 'accepted', UUID_TO_BIN(?)), (UUID_TO_BIN(?), UUID_TO_BIN(?), 'accepted', UUID_TO_BIN(?))",
        [owner, peer, owner, peer, owner, owner]);
      const conversationId = await openConversation(business, owner, peer);
      const key = Buffer.alloc(32, 33).toString('base64url');
      const pluginStoreDirectory=join(cwd,'plugins');
      const packageStore=new PluginPackageStore(pluginStoreDirectory);
      const store = new MySqlChatStore(business, pools[1]!, key, key,packageStore,new MediaStorage(new LocalMediaStore(join(cwd,'bucket-root'))));
      const snapshot = await readMySqlSchema(business, 'closechat_test');
      const full = communityCapabilities(snapshot);
      assert.deepEqual(full, {discovery:true, scopes:true, heatmap:true, notices:true, activity:true, applications:true});
      store.options.available = full;
      await mediaTest.test('friend verification stays encrypted, expires after 30 days and survives acceptance',async () => {
        const db = await business.getConnection();
        const list = async (viewer: string) =>
          (await store.directory.page(viewer,{scope:'requests',text:'other-'+suffix},true,async()=>({}))).items;
        const note = '这段验证信息只有双方可见';
        try {
          await db.execute(`INSERT INTO friends(account_id,friend_id,requested_by,status,updated_at)
            VALUES(UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'pending',NOW(3)-INTERVAL 30 DAY)`,[owner,outsider,owner]);
          await store.directory.replaceApplication(db,owner,outsider,note);
          const [data] = await db.execute('SELECT verification FROM friend_applications WHERE sender_id=UUID_TO_BIN(?)',[owner]);
          assert.equal((data as {verification:Buffer}[])[0]!.verification.includes(note),false);
          assert.equal(await store.directory.incoming(outsider),0);
          assert.equal((await store.pendingRequests(outsider)).length,0);
          assert.deepEqual((await list(owner))[0]?.request,{outgoing:true,expired:true,verification:note});
          assert.equal((await list(peer)).length,0);
          await db.execute('UPDATE friends SET updated_at=NOW(3) WHERE friend_id=UUID_TO_BIN(?)',[outsider]);
          await store.directory.replaceApplication(db,owner,outsider,'再申请一次');
          const active = await list(owner);
          assert.equal(active.length,1);
          assert.equal(active[0]?.relationship,'pending_out');
          const summary = await store.directory.requestSummary(outsider);
          assert.equal(summary.incoming,1);
          assert.ok(summary.expiresInMs && summary.expiresInMs>29*86400000 && summary.expiresInMs<=30*86400000);
          await db.execute(`UPDATE friends SET status='accepted',updated_at=NOW(3) WHERE friend_id=UUID_TO_BIN(?)`,[outsider]);
          const accepted = (await list(owner))[0]!;
          assert.equal(accepted.requested_at,active[0]!.requested_at);
          assert.equal(accepted.relationship,'friend');
          assert.equal(accepted.request?.verification,'再申请一次');
          assert.equal(await store.directory.incoming(outsider),0);
          store.options.available={...full,applications:false};
          await assert.rejects(store.directory.replaceApplication(db,owner,outsider,'尚未同步'),/community_pending/);
          assert.equal((await list(owner))[0]?.request?.verification,'');
        } finally {
          store.options.available=full;
          await store.directory.replaceApplication(db,owner,outsider);
          await db.execute('DELETE FROM friends WHERE friend_id=UUID_TO_BIN(?)',[outsider]);
          db.release();
        }
      });
      await mediaTest.test('contact pagination, encrypted preferences and discovery scopes',async () => {
        const prefix = 'list-'+suffix+'-';
        const ids = Array.from({length:1001},() => randomUUID());
        const db = await business.getConnection();
        try {
          snapshot.get('activity_daily')!.columns.delete('legacy_flags');
          snapshot.get('profile_options')!.columns.delete('detail_scopes');
          const partial = communityCapabilities(snapshot);
          assert.deepEqual(partial,{...full,activity:false,scopes:false});
          snapshot.delete('notice_receipts');
          assert.deepEqual(communityCapabilities(snapshot),{...partial,notices:false});
          snapshot.get('profile_options')!.columns.delete('nickname_search');
          const limited = communityCapabilities(snapshot);
          assert.deepEqual(limited,{...partial,notices:false,discovery:false});
          await db.query('INSERT INTO users(account_id,username,nickname,joined_at,profile_visibility) VALUES ?',[
            ids.map((id,i) => [Buffer.from(id.replaceAll('-',''),'hex'),prefix+String(i).padStart(4,'0'),'星河'+i,new Date(),'public'])]);
          await db.query('INSERT INTO friends(account_id,friend_id,status,requested_by) VALUES ?',[
            ids.map(id => [owner,id,'accepted',owner].map(value => value==='accepted'?value:Buffer.from(value.replaceAll('-',''),'hex')))]);
          const visited: string[] = [];
          let cursor: string|undefined;
          do {
            const page = await store.directory.page(owner,{scope:'contacts',text:prefix,cursor},true, async () => ({}));
            assert.equal(page.total,ids.length);
            assert.ok(page.items.length>0 && page.items.length<=40);
            visited.push(...page.items.map(row => row.account_id));
            cursor = page.next ?? undefined;
          } while (cursor && visited.length<=ids.length);
          assert.deepEqual(visited,ids);
          const target = ids[0]!;
          const search = async (viewer:string) => (await store.directory.page(viewer,{scope:'people',text:'星河0'},true,async () => ({}))).items;
          assert.equal((await search(outsider))[0]?.nickname,'');
          const details = {birthday:'2000-02-29',gender:'female' as const,region:'private-region'};
          await store.options.save(db,target,{revision:0,details,nicknameSearch:false});
          assert.equal((await search(outsider)).length,0);
          assert.equal((await search(owner))[0]?.account_id,target);
          assert.deepEqual((await store.options.read(target)).details,details);
          const [sealed] = await db.execute('SELECT details FROM profile_options WHERE account_id=UUID_TO_BIN(?)',[target]);
          assert.equal((sealed as {details:Buffer}[])[0]!.details.includes(details.region),false);
          await assert.rejects(store.options.save(db,target,{revision:0,fuzzy:true}),/preference_changed/);
          const match = async (viewer:string,text:string) => (await store.directory.page(viewer,
            {scope:'people',text}, store.options.available.discovery, async()=>({}))).items.some(item=>item.account_id===target);
          const name = prefix+'0000';
          const fragment = name.slice(1);
          assert.ok(await match(outsider,fragment));
          store.options.available = partial;
          const ack = {action:'acknowledge' as const,id:'discovery.fuzzy',version:2,revision:1,
            discovery:{isSearchable:true,fuzzy:false,nicknameSearch:false}};
          await assert.rejects(store.options.acknowledge(target,{...ack,version:1}),/notice_changed/);
          assert.ok(!(await store.options.read(target)).pending.some(item=>item.setting==='scopes'));
          await Promise.all([store.options.acknowledge(target,ack),store.options.acknowledge(target,ack)]);
          assert.equal((await store.options.read(target)).revision,2);
          assert.equal(await match(outsider,fragment),false);
          assert.equal(await match(outsider,name.toUpperCase()),true);
          assert.equal(await match(outsider,'星河0'),false);
          assert.equal(await match(owner,'星河0'),true);
          store.options.available = full;
          const options = await store.options.read(target);
          assert.equal(options.profile,'public');
          assert.equal(options.isSearchable,true);
          assert.equal(options.heatmap,true);
          assert.deepEqual(options.pending.map(item=>item.id),['profile.details','profile.heatmap']);
          await store.options.acknowledge(target,{action:'acknowledge',id:'profile.heatmap',version:1,revision:2,enabled:false});
          assert.equal((await store.options.read(target)).heatmap,false);
          assert.equal((await store.options.read(target)).fuzzy,false);
          assert.deepEqual(options.scopes,initialScopes());
          const visible = await store.options.display(target, outsider);
          assert.equal(visible.monthDay,'02-29');
          assert.equal(visible.region,details.region);
          assert.equal(visible.zodiac,'双鱼座');
          assert.equal(JSON.stringify(visible).includes('2000'),false);
          const scopes: DetailScopes = { ...initialScopes('self'), birthday:'friends', zodiac:'public' };
          const receipt = {action:'acknowledge' as const,id:'profile.details',version:1,revision:3,scopes};
          await assert.rejects(store.options.acknowledge(target,{...receipt,enabled:true}),/notice_changed/);
          await assert.rejects(store.options.acknowledge(target,{...receipt,revision:2}),/preference_changed/);
          assert.equal((await store.options.read(target)).pending.length,1);
          await store.options.acknowledge(target,receipt);
          await store.options.acknowledge(target,{...receipt,scopes:initialScopes()});
          assert.equal((await store.options.read(target)).pending.length,0);
          assert.deepEqual((await store.options.read(target)).scopes,scopes);
          assert.deepEqual(await store.options.display(target,outsider),{zodiac:'双鱼座'});
          assert.deepEqual(await store.options.display(target,owner),{monthDay:'02-29',zodiac:'双鱼座'});
          assert.equal((await store.options.display(target,target)).region,details.region);
          await db.execute("UPDATE users SET profile_visibility='self' WHERE account_id=UUID_TO_BIN(?)",[target]);
          assert.deepEqual(await store.options.display(target,owner),{});
          await db.execute("UPDATE users SET profile_visibility='public' WHERE account_id=UUID_TO_BIN(?)",[target]);
          await db.execute('UPDATE profile_options SET detail_scopes=NULL WHERE account_id=UUID_TO_BIN(?)',[target]);
          assert.deepEqual((await store.options.read(target)).scopes,initialScopes('self'));
          assert.deepEqual(await store.options.display(target,owner),{});
          await store.options.save(db,target,{revision:4,details});
          assert.deepEqual(await store.options.display(target,outsider),{});
          await store.options.save(db,target,{revision:5,fuzzy:true,nicknameSearch:true});
          assert.ok(await match(outsider,'星河0'));
          store.options.available = limited;
          assert.equal(await match(outsider,'星河0'),false);
          assert.equal(await match(outsider,fragment),false);
          assert.equal(await match(outsider,name),true);
          assert.equal((await store.options.read(target)).fuzzy,false);
          await assert.rejects(store.options.save(db,target,{revision:6,fuzzy:true}),/community_pending/);
          await db.execute('UPDATE users SET searchable=0 WHERE account_id=UUID_TO_BIN(?)',[target]);
          assert.equal(await match(outsider,name),false);
          assert.equal(await match(owner,fragment),true);
          store.options.available = full;
          assert.equal(await match(outsider,name),false);
          assert.equal(await match(outsider,'星河0'),false);
          assert.equal((await store.options.read(target)).nicknameSearch,false);

          // Search v1 and the heatmap were acknowledged on another device. The details notice is still outstanding.
          const returning = ids[1]!;
          await db.execute(`INSERT INTO notice_receipts(account_id,notice_id,revision,confirmed_at)
            VALUES(UUID_TO_BIN(?),'discovery.fuzzy',1,NOW(3)),(UUID_TO_BIN(?),'profile.heatmap',1,NOW(3))`,
          [returning,returning]);
          await store.options.save(db,returning,{revision:0,scopes:initialScopes('friends')});
          const outstanding = async () => (await store.options.read(returning)).pending.map(n => [n.id,n.version]);
          assert.deepEqual(await outstanding(),[['discovery.fuzzy',2],['profile.details',1]]);
          const searchItem = {id:ack.id,version:ack.version,discovery:ack.discovery};
          const detailItem = {id:receipt.id,version:receipt.version,scopes};
          const update = {action:'acknowledgePrivacy' as const,revision:1,items:[searchItem,detailItem]};
          await assert.rejects(store.options.acknowledge(returning,{...update,items:[searchItem,searchItem]}),/notice_changed/);
          await assert.rejects(store.options.acknowledge(returning,{...update,revision:0}),/preference_changed/);
          assert.deepEqual(await outstanding(),[['discovery.fuzzy',2],['profile.details',1]]);
          assert.equal((await store.options.read(returning)).fuzzy,true);
          await store.options.acknowledge(returning,ack);
          await assert.rejects(store.options.acknowledge(returning,update),/preference_changed/);
          assert.deepEqual(await outstanding(),[['profile.details',1]]);
          store.options.available = partial;
          assert.deepEqual(await outstanding(),[]);
          store.options.available = full;
          assert.deepEqual(await outstanding(),[['profile.details',1]]);
          assert.deepEqual((await store.options.read(returning)).scopes,initialScopes('friends'));
          const [receipts] = await db.execute(`SELECT notice_id FROM notice_receipts
            WHERE account_id=UUID_TO_BIN(?) AND notice_id='profile.details'`,[returning]);
          assert.deepEqual(receipts,[]);
          await store.options.acknowledge(returning,{...update,items:[detailItem],revision:2});
          assert.deepEqual(await outstanding(),[]);

          const fresh = ids[2]!;
          const combined = {...update, revision:0, items:[searchItem,detailItem,{id:'profile.heatmap',version:1,enabled:false}]};
          await Promise.all([store.options.acknowledge(fresh,combined),store.options.acknowledge(fresh,combined)]);
          const saved = await store.options.read(fresh);
          assert.equal(saved.revision,1);
          assert.equal(saved.heatmap,false);
          assert.equal(saved.fuzzy,false);
          assert.deepEqual(saved.scopes,scopes);
          assert.deepEqual(saved.pending,[]);
        } finally {
          store.options.available = full;
          await db.execute('DELETE FROM notice_receipts WHERE account_id IN (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?))',ids.slice(0,3));
          await db.execute('DELETE FROM profile_options WHERE account_id IN (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?))',ids.slice(0,3));
          await db.execute('DELETE f FROM friends f JOIN users u ON f.friend_id=u.account_id WHERE u.username LIKE ?',[prefix+'%']);
          await db.execute('DELETE FROM users WHERE username LIKE ?',[prefix+'%']);
          db.release();
        }
      });
      await mediaTest.test('durable activity survives independent hot caches, retries and rollback',async () => {
        const db = await business.getConnection();
        const now = Date.now();
        const writer = randomUUID();
        const sample = {hours:[{start:now,inbound:2,outbound:7}],accounts:[owner,peer]};
        const day = new Date(now).setHours(0,0,0,0);
        const year = new Date(now).getFullYear();
        await drainActivity(business,writer,now);
        const base = (await persistentReport(business))?.days.at(-1);
        try {
          await db.beginTransaction();
          await recordDelta(db,owner,now,{text_count:900});
          await db.rollback();
          await recordDelta(db,owner,now,{text_count:2});
          const first = await drainActivity(business,writer,now,sample);
          assert.equal(first?.count,1);
          await mergeSketch(business,redis,randomUUID(),key,day,first!.sketch.get(day)!);
          await recordDelta(db,owner,now,{read_count:3});
          await recordDelta(db,peer,now,{media_count:1,attachments:2});
          const second = await drainActivity(business,writer,now,sample);
          assert.equal(second?.count,2);
          await mergeSketch(business,redis,randomUUID(),key,day,second!.sketch.get(day)!);
          assert.equal((await drainActivity(business,writer,now,sample))?.count,0);
          const today = (await persistentReport(business))!.days.at(-1)!;
          assert.equal(today.active,(base?.active??0)+2);
          assert.equal(today.text,(base?.text??0)+2);
          assert.equal(today.inbound,(base?.inbound??0)+2);
          assert.equal(today.extra?.minutes,(base?.extra?.minutes??0)+2);
          assert.equal(today.extra?.reads,(base?.extra?.reads??0)+3);
          assert.ok(today.extra?.estimate);
          const date = (await readCalendar(business,owner,owner,year)).days.at(-1)!.date;
          const own = await readCalendar(business,owner,owner,year,date);
          await business.execute("UPDATE users SET profile_visibility='public' WHERE account_id=UUID_TO_BIN(?)",[owner]);
          const hidden = await readCalendar(business,outsider,owner,year,date);
          await business.execute("UPDATE users SET profile_visibility='friends' WHERE account_id=UUID_TO_BIN(?)",[owner]);
          assert.equal(own.detail?.own?.messages,2);
          assert.equal(hidden.detail?.private,true);
          assert.deepEqual(hidden.detail?.conversations,[]);
          assert.equal(hidden.detail?.own,undefined);
        } finally { db.release(); }
      });
      await mediaTest.test('rolling activity counts accounts across days even with a send recovery marker',async()=>{
        const now=Date.now();
        const writer=randomUUID();
        const db=await business.getConnection();
        try {
          const before=(await persistentReport(business))!;
          const accounts=Array.from({length:16},()=>randomUUID());
          for (const [i,id] of accounts.entries()) {
            await recordDelta(db,id,localDayStart(now,i<8?-5:-6),{text_count:1});
            if (i<4) await recordDelta(db,id,localDayStart(now,-6),{read_count:1});
          }
          await drainActivity(business,writer,now+60_000,{accounts:[],hours:[]});
          await db.execute(`INSERT INTO activity_history(zone,day_ms,source_id,incomplete,completed)
            VALUES(?,?,UUID_TO_BIN(?),TRUE,TRUE)`,[before.timeZone,localDayStart(now,-6),'00000000-0000-0000-0000-000000000000']);
          const report=(await persistentReport(business))!;
          assert.equal(report.days.at(-1)?.sampleIssue,undefined);
          assert.ok(report.lastSample && report.lastSample<=report.observedAt+5000);
          assert.equal(report.days.at(-7)?.active,12);
          assert.equal(report.days.at(-6)?.active,8);
          assert.equal(report.days.at(-7)?.historical,true);
          assert.equal(report.weekly,before.weekly!+16);
          assert.equal(report.monthly,before.monthly!+16);
          assert.ok(accounts.every(id=>!JSON.stringify(report).includes(id)));
        } finally { db.release(); }
      });
      await mediaTest.test('legacy activity and calendar details respect current message access and heatmap privacy',async () => {
        const now = Date.now();
        const at = now-3*86400000;
        const prefix = randomUUID();
        const older = new AccountActivity(key,prefix);
        const target = randomUUID(), viewer = randomUUID(), hidden = randomUUID();
        const alias = 'activity-'+suffix;
        for (const [i,id] of [target,viewer,hidden].entries()) {
          await business.execute(`INSERT INTO users(account_id,username,nickname,profile_visibility,joined_at)
            VALUES(UUID_TO_BIN(?),?,'Fixture','public',FROM_UNIXTIME(?/1000))`,[id,alias+i,at-10000]);
        }
        const shared = await openConversation(business,target,viewer);
        const other = await openConversation(business,target,hidden);
        const device = randomUUID();
        const insert = async (id: string, seq: number, audience: string|null, recalled=false) => {
          await business.execute(`INSERT INTO messages(conversation_id,seq,message_id,sender_account_id,sender_device_id,
            client_msg_id,body_ciphertext,key_version,created_at,audience_account_id,recalled_at)
            VALUES(UUID_TO_BIN(?),?,UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,X'01',1,FROM_UNIXTIME(?/1000),
              UUID_TO_BIN(?),IF(?,NOW(3),NULL))`,[id,seq,randomUUID(),target,device,randomUUID(),at,audience,recalled]);
        };
        await insert(shared,1,null);
        await insert(shared,2,target);
        await insert(shared,3,null,true);
        await insert(other,1,null);
        older.record(target,'send',at);
        older.record(viewer,'read',at);
        await older.flush(redis,'fixture',at,[{start:at,text:4,media:0,inbound:44,outbound:52}]);
        const restore = () => recoverActivity(business,redis,new AccountActivity(key,prefix),now,()=>false,()=>{});
        const previous=(await persistentReport(business))!.weekly!;
        await restore();
        await restore();
        const restored = (await persistentReport(business))!;
        const report = restored.days.find(day=>day.start<=at && at-day.start<86400000)!;
        assert.deepEqual(restored.limits?.weekly,{reason:'history',confirmed:previous+2,minimum:previous+2});
        assert.equal(report.confirmedActive,2);
        assert.equal(report.historical,true);
        assert.equal(report.active,2);
        assert.equal(report.text,4);
        assert.equal(report.inbound,44);
        const year = new Date(at).getFullYear();
        const own = (await readCalendar(business,target,target,year)).days.at(-1)!;
        assert.equal(own.count,4);
        const date = own.date;
        const minimal = (await readCalendar(business,viewer,viewer,year)).days.at(-1)!;
        assert.equal(minimal.partial,true);
        assert.equal(minimal.count,1);
        const calendar = () => readCalendar(business,viewer,target,year,date);
        const visible = (await calendar()).detail!;
        assert.equal(visible.privateCount,3);
        assert.equal(visible.conversations.length,1);
        assert.equal(visible.conversations[0]?.id,shared);
        assert.equal(visible.conversations[0]?.messages,1);
        const recipient = {kind:'direct',counterpart:'viewer'};
        assert.deepEqual(visible.conversations[0]?.target,recipient);
        assert.equal(JSON.stringify(visible).includes(alias),false);
        assert.equal(JSON.stringify(visible).includes('Fixture'),false);
        assert.equal(JSON.stringify(visible).includes(other),false);
        assert.equal(JSON.stringify(visible).includes(alias+'2'),false);
        // An old day without a Redis aggregate can have a full timeline and no daily row.
        const missingAt = localDayStart(at,-1) + 3600000;
        const missingYear = new Date(missingAt).getFullYear();
        const missingDate = calendarDay(missingAt);
        const snapshot = () => readCalendar(business,viewer,target,missingYear,missingDate);
        const messages = Array.from({length:60}, (_,i)=>i+10);
        await business.execute(`INSERT INTO messages(conversation_id,seq,message_id,sender_account_id,sender_device_id,
          client_msg_id,body_ciphertext,key_version,created_at) VALUES
          ${messages.map(() => "(UUID_TO_BIN(?),?,UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,X'01',1,FROM_UNIXTIME(?/1000))").join(',')}`,
        messages.flatMap(seq=>[shared,seq,randomUUID(),target,device,randomUUID(),missingAt]));
        const attachments = messages.slice(0,27);
        await business.execute(`INSERT INTO media_objects(media_id,conversation_id,owner_id,message_seq,backend_id,
          key_prefix,descriptor,expires_at) VALUES
          ${attachments.map(() => "(UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),?,'fixture','activity',JSON_OBJECT(),NOW(3))").join(',')}`,
        attachments.flatMap(seq=>[randomUUID(),shared,target,seq]));
        const before = await snapshot();
        assert.equal(before.days.find(item=>item.date===missingDate),undefined);
        assert.equal(before.detail?.conversations[0]?.messages,60);
        assert.equal(before.detail?.conversations[0]?.attachments,27);
        const period = () => readCalendar(business,viewer,target,missingYear,undefined,{from:missingDate,to:date});
        assert.equal((await period()).detail?.privateCount,3,'an unmerged day cannot offset another day');
        const queue = await business.getConnection();
        try {
          await recordDelta(queue,target,missingAt,{text_count:1,media_count:1,attachments:1});
        } finally { queue.release(); }
        await Promise.all([recoverMessageActivity(business,()=>false),recoverMessageActivity(business,()=>false)]);
        await drainActivity(business,randomUUID(),now);
        await recoverMessageActivity(business,()=>false);
        await restore();
        const recovered = await snapshot();
        assert.deepEqual(recovered.days.find(item=>item.date===missingDate),
          {date:missingDate,count:87,level:4,partial:true});
        assert.equal(recovered.detail?.privateCount,0);
        assert.equal(recovered.detail?.own,undefined);
        const totals = (await readCalendar(business,target,target,missingYear,missingDate)).detail!.own!;
        assert.equal(totals.messages,60);
        assert.equal(totals.attachments,27);
        assert.equal(totals.minutes,0);
        assert.equal(totals.reads,0);
        assert.equal((await readCalendar(business,target,target,year,date)).days.find(item=>item.date===date)?.count,4);
        const pair = await period();
        assert.equal(pair.days.length,2);
        assert.equal(pair.detail?.conversations.length,1);
        assert.equal(pair.detail?.conversations[0]?.messages,61);
        assert.equal(pair.detail?.conversations[0]?.attachments,27);
        assert.equal(pair.detail?.privateCount,3);
        assert.equal(pair.detail?.own,undefined);
        assert.deepEqual(pair.detail?.conversations[0]?.target,recipient);
        const month = date.slice(0,7);
        const monthly = () => readCalendar(business,viewer,target,year,undefined,{month});
        assert.equal((await monthly()).detail?.conversations[0]?.messages,missingDate.startsWith(month) ? 61 : 1);
        const overview = await readCalendar(business,viewer,target,year,undefined,'current');
        assert.equal(overview.detail?.month,overview.today.slice(0,7));
        assert.equal(overview.detail?.endDate,overview.today);
        assert.deepEqual(overview.days,(await readCalendar(business,viewer,target,overview.year)).days);
        const recent = () => readCalendar(business,viewer,target,year,undefined,'recent');
        const rolling = await recent();
        assert.equal(rolling.recentFrom,calendarDay(localDayStart(now,-364-(new Date(now).getDay()+6)%7)));
        assert.deepEqual(rolling.days.filter(day=>day.date===missingDate || day.date===date),pair.days);
        assert.deepEqual(rolling.detail,overview.detail);
        await business.execute('DELETE FROM media_objects WHERE conversation_id=UUID_TO_BIN(?)',[shared]);
        const db = await business.getConnection();
        try {
          await recordDelta(db,target,at,{read_count:4},shared);
          await recordDelta(db,target,at,{removed:1},other);
          const old = new Date(year-4,11,20).getTime();
          await recordDelta(db,target,old,{read_count:2},shared);
          await drainActivity(business,randomUUID(),now);
          const jan = await readCalendar(business,viewer,target,year-1,undefined,{month:(year-1)+'-01'});
          assert.equal(jan.days.length,0);
          assert.deepEqual(jan.detail?.conversations,[]);
          assert.deepEqual(jan.detail?.previous,{month:(year-2)+'-12'});
          assert.equal(jan.detail?.previousActiveMonth,(year-4)+'-12');
          const earliest = await readCalendar(business,viewer,target,year-4,undefined,'year');
          assert.equal(earliest.detail?.privateCount,2);
          const november = {month:(year-4)+'-11'};
          assert.deepEqual(earliest.detail?.previous,november);
          const empty = await readCalendar(business,viewer,target,year-4,undefined,november);
          assert.equal(empty.detail?.privateCount,0);
          assert.deepEqual(empty.detail?.conversations,[]);
          assert.deepEqual(empty.detail?.previous,{month:(year-4)+'-10'});
          assert.equal(empty.detail?.previousActiveMonth,undefined);
          const lastDay = (year-4)+'-12-27';
          const selected = await readCalendar(business,viewer,target,year-4,undefined,{from:lastDay,to:lastDay});
          assert.deepEqual(selected.detail?.previous,november);
          const rest = await readCalendar(business,viewer,target,year-4,undefined,{month:(year-4)+'-12'});
          assert.equal(rest.detail?.privateCount,2);
          assert.deepEqual(rest.detail?.previous,november);
          const yearStart = (year-4)+'-01-01';
          const annual = await readCalendar(business,viewer,target,year-4,undefined,{from:yearStart,to:(year-4)+'-12-31'});
          assert.equal(annual.detail?.privateCount,2);
          assert.equal(annual.detail?.date,yearStart);
          const cross = await readCalendar(business,viewer,target,year-4,undefined,
            {from:(year-4)+'-12-01',to:(year-3)+'-11-30'});
          assert.equal(cross.detail?.privateCount,2);
          const multiple = await readCalendar(business,viewer,target,year-4,undefined,{from:yearStart,to:date});
          assert.equal(multiple.detail?.rangeStart,yearStart);
          assert.equal(multiple.detail?.date,year+'-01-01');
          assert.deepEqual(multiple.detail?.previous,{from:yearStart,to:(year-1)+'-12-31'});
          assert.equal(multiple.detail?.conversations[0]?.messages,missingYear===year?61:1);
          const self = await readCalendar(business,target,target,missingYear,undefined,{from:missingDate,to:date});
          assert.equal(self.detail?.own?.messages,64);
          assert.equal(self.detail?.own?.reads,4);
          assert.equal(self.detail?.conversations.find(row=>row.id===shared)?.reads,4);
          const ownDay = (await readCalendar(business,target,target,year,date)).detail!;
          const direct = ownDay.conversations.find(row=>row.id===shared)!;
          assert.deepEqual(direct.target,{kind:'direct',counterpart:{accountId:viewer,username:alias+'1'}});
          assert.equal(direct.reads,4);
          const removed = ownDay.conversations.find(row=>row.id===other)!;
          assert.deepEqual(removed.target,{kind:'direct',counterpart:{accountId:hidden,username:alias+'2'}});
          assert.equal(removed.removed,1);
          assert.equal((await calendar()).detail?.conversations[0]?.reads,0);
          await db.execute('INSERT INTO conversation_members(conversation_id,account_id) VALUES(UUID_TO_BIN(?),UUID_TO_BIN(?))',
            [shared,hidden]);
          assert.deepEqual((await calendar()).detail?.conversations,[]);
          await db.execute('DELETE FROM conversation_members WHERE conversation_id=UUID_TO_BIN(?) AND account_id=UUID_TO_BIN(?)',
            [shared,hidden]);
          await db.execute(`INSERT INTO plugin_guards(account_id,conversation_id,seq,plugin_id)
            VALUES(UUID_TO_BIN(?),UUID_TO_BIN(?),1,'fixture.calendar')`,[viewer,shared]);
          assert.deepEqual((await calendar()).detail?.conversations,[]);
          assert.equal((await monthly()).detail?.conversations[0]?.messages ?? 0,missingDate.startsWith(month) ? 60 : 0);
          await db.execute("DELETE FROM plugin_guards WHERE account_id=UUID_TO_BIN(?) AND plugin_id='fixture.calendar'",[viewer]);
          assert.equal((await calendar()).detail?.conversations.length,1);
          await db.execute(`INSERT INTO message_visibility(account_id,conversation_id,seq,deleted_at)
            VALUES(UUID_TO_BIN(?),UUID_TO_BIN(?),1,NOW(3))`,[viewer,shared]);
          assert.deepEqual((await calendar()).detail?.conversations,[]);
          await db.execute('DELETE FROM message_visibility WHERE account_id=UUID_TO_BIN(?)',[viewer]);
          await db.execute('DELETE FROM conversation_members WHERE account_id=UUID_TO_BIN(?)',[viewer]);
          assert.deepEqual((await calendar()).detail?.conversations,[]);
          await store.options.save(db,target,{revision:0,heatmap:false});
          const closed = await calendar();
          assert.equal(closed.hidden,true);
          assert.deepEqual(closed.days,[]);
          assert.equal(closed.detail,undefined);
          assert.equal((await monthly()).detail,undefined);
          assert.equal((await period()).hidden,true);
          assert.deepEqual(await recent(),{year:overview.year,today:overview.today,firstYear:overview.year,hidden:true,days:[]});
          assert.equal((await readCalendar(business,target,target,year,date)).detail?.own?.messages,4);
          await db.execute("UPDATE users SET profile_visibility='self' WHERE account_id=UUID_TO_BIN(?)",[target]);
          await assert.rejects(calendar(),/not_found/);
        } finally { db.release(); }
      });
      const sessions = new ChatSessions(key, Buffer.alloc(32, 34).toString('base64url'));
      await mediaTest.test('concurrent first logins in the same index gap keep independent sessions', async () => {
        // Adjacent fresh keys force unrelated devices into the same empty index
        // range. Exercise the binding and first-session transactions separately.
        const accounts = [randomUUID(), randomUUID()].map(id => 'ffffffff' + id.slice(8));
        for (const account of accounts) {
          await business.execute('INSERT INTO users (account_id, username, nickname, joined_at) VALUES (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3))',
            [account, 'concurrent-' + account.slice(-12), 'Concurrent login']);
        }
        for (let index = 0; index < 4; index++) {
          const devices = accounts.map(() => 'fffffff' + index + randomUUID().slice(8));
          const bound = await Promise.all(accounts.map((id, i) => store.ensureDevice(id, devices[i]!, 'web')));
          assert.deepEqual(bound, [true, true]);
          const started = await Promise.all(accounts.map((id, i) => sessions.start(store, id, devices[i]!)));
          for (const [i, session] of started.entries()) assert.ok(await store.isSessionActive(session.sessionId, accounts[i]!, devices[i]!));
        }
        const device = randomUUID();
        assert.ok(await store.ensureDevice(accounts[0]!, device, 'web'));
        const sameDevice = await Promise.all([sessions.start(store, accounts[0]!, device), sessions.start(store, accounts[0]!, device)]);
        const active = await Promise.all(sameDevice.map(s => store.isSessionActive(s.sessionId, accounts[0]!, device)));
        assert.equal(active.filter(Boolean).length, 1);
      });
      const credentials = new Map<string, { deviceId: string; token: string }>();
      for (const accountId of [owner, peer, outsider]) {
        const deviceId = randomUUID();
        assert.ok(await store.ensureDevice(accountId, deviceId, 'fixture'));
        const session = await sessions.start(store, accountId, deviceId);
        credentials.set(accountId, { deviceId, token: session.accessToken });
      }
      const limitAccount = randomUUID();
      await business.execute('INSERT INTO users (account_id, username, nickname, joined_at) VALUES (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3))',
        [limitAccount, 'devlim-' + suffix, 'Device limit']);
      const oldestDevice = randomUUID();
      assert.ok(await store.ensureDevice(limitAccount, oldestDevice, 'web'));
      for (let index = 0; index < 9; index++) assert.ok(await store.ensureDevice(limitAccount, randomUUID(), 'web'));
      const newestDevice = randomUUID();
      assert.ok(await store.ensureDevice(limitAccount, newestDevice, 'web'), 'the eleventh device evicts the oldest instead of blocking login');
      const [limitRows] = await business.query('SELECT BIN_TO_UUID(device_id) AS id, revoked_at FROM devices WHERE account_id = UUID_TO_BIN(?)', [limitAccount]) as [Array<{ id: string; revoked_at: unknown }>, unknown];
      assert.equal(limitRows.filter(row => row.revoked_at === null).length, 10);
      assert.notEqual(limitRows.find(row => row.id === oldestDevice)?.revoked_at, null);
      assert.equal(limitRows.find(row => row.id === newestDevice)?.revoked_at, null);
      assert.ok(await store.ensureDevice(limitAccount, oldestDevice, 'web'), 'an evicted device can sign in again and replace the next oldest');
      const [reactivated] = await business.query('SELECT revoked_at FROM devices WHERE account_id = UUID_TO_BIN(?) AND device_id = UUID_TO_BIN(?)', [limitAccount, oldestDevice]) as [Array<{ revoked_at: unknown }>, unknown];
      assert.equal(reactivated[0]?.revoked_at, null);

      await mediaTest.test('device epochs, default activity order and expiry agree in UTC, +08 and -05',async()=>{
        // A dedicated single connection keeps SET SESSION out of the shared pool.
        const db=fixturePool(targets[0][0],1);
        try{
          const local=new MySqlChatStore(db,pools[1]!,key,key,packageStore);
          const events=loginEvents(db,local,async()=>{});
          const request={socket:{remoteAddress:'127.0.0.1'},headers:{}};
          for(const zone of ['+08:00','-05:00','+00:00']){
            await db.query('SET SESSION time_zone = ?', [zone]);
            const account=randomUUID(),device=randomUUID(),other=randomUUID();
            await db.execute("INSERT INTO users (account_id,username,nickname,joined_at) VALUES (UUID_TO_BIN(?),?,'Time',NOW(3))",
              [account,'zone-'+randomUUID().slice(0,12)]);
            await local.ensureDevice(account,device,'web');
            await local.ensureDevice(account,other,'web');
            const read=()=>listDevices(db,account,async()=>'offline');
            const now=Date.now();
            const issued=now-90_123;
            const older=await sessions.start(local,account,device,issued);
            const recent=await sessions.start(local,account,other,now-10_000);
            // Simulate the legacy wall-clock creation time alongside UTC observations.
            await db.execute('UPDATE chat_refresh_sessions SET created_at=FROM_UNIXTIME(? / 1000) WHERE session_id=UUID_TO_BIN(?)',[issued,older.sessionId]);
            assert.deepEqual((await read()).map(r=>[r.loginAt,r.lastSeen]),[[now-10_000,null],[issued,null]],zone);
            assert.ok(await events.opened(older.sessionId,account,device,request));
            let rows=await read();
            assert.equal(rows[0]!.id,older.sessionId,'activity precedes a newer login without observations');
            assert.ok(Math.abs(rows[0]!.lastSeen!-Date.now())<10_000,zone);
            assert.ok(await events.opened(recent.sessionId,account,other,request));
            await db.query('SELECT SLEEP(0.01)');
            assert.ok(await events.touch(older.sessionId));
            assert.ok(await sessions.refresh(local,older.sessionId,older.refreshToken));
            rows=await read();
            assert.equal(rows[0]!.loginAt,issued,zone);
            assert.ok(rows[0]!.lastSeen!>rows[1]!.lastSeen!);
            assert.ok(Math.abs(rows[0]!.lastSeen!-Date.now())<10_000,zone);
            const replacement=await sessions.start(local,account,device);
            assert.equal(await local.isSessionActive(older.sessionId,account,device),false);
            assert.equal((await read()).find(r=>r.id===replacement.sessionId)?.lastSeen,null);
            // Both sides of expiry must agree with refresh, even just off UTC midnight.
            for(const minutes of [30,-30]){
              const login=await sessions.start(local,account,device,Date.now()-30*86400000+minutes*60000);
              const valid=minutes>0;
              assert.equal(await local.isSessionActive(login.sessionId,account,device),valid,zone);
              assert.equal((await read()).some(r=>r.id===login.sessionId),valid);
              assert.equal(await events.opened(login.sessionId,account,device,request),valid);
              assert.equal(await events.touch(login.sessionId),valid);
              assert.equal(!!await sessions.refresh(local,login.sessionId,login.refreshToken),valid);
              assert.equal(await terminateDevice(db,account,login.sessionId,recent.sessionId),valid);
            }
          }
        }finally{await db.end();}
      });

      await mediaTest.test('one rotation successor, scoped logout, replay and cross-process invalidation',async()=>{
        const now=Date.now();
        const one=await sessions.start(store,limitAccount,oldestDevice,now,{label:'Android|Pixel',loginIp:'::1'});
        const two=await sessions.start(store,limitAccount,newestDevice,now);
        const rotations=await Promise.all([0,1,2].map(offset=>sessions.refresh(store,one.sessionId,one.refreshToken,now+10+offset)));
        assert.ok(rotations.every(r=>r&&r.refreshToken===rotations[0]!.refreshToken));
        const rows=await listDevices(business,limitAccount,async(_,id)=>id===oldestDevice?'online':'offline');
        const android=rows.find(row=>row.id===one.sessionId)!;
        assert.equal(android.model,'Pixel');
        assert.equal(android.location,'本机');
        assert.equal(android.online,'online');
        assert.equal(await terminateDevice(business,owner,two.sessionId,one.sessionId),false);
        assert.equal(await terminateDevice(business,limitAccount,two.sessionId,two.sessionId),false);
        assert.ok(await terminateDevice(business,limitAccount,two.sessionId,one.sessionId));
        assert.equal(await sessions.refresh(store,two.sessionId,two.refreshToken),null);
        const next=await sessions.refresh(store,one.sessionId,rotations[0]!.refreshToken,now+80);
        assert.ok(next);
        assert.equal(await sessions.refresh(store,one.sessionId,one.refreshToken,now+100),null);
        assert.ok(await store.isSessionActive(one.sessionId,limitAccount,oldestDevice));
        assert.equal(await sessions.refresh(store,one.sessionId,one.refreshToken,now+61000),null);
        assert.equal(await store.isSessionActive(one.sessionId,limitAccount,oldestDevice),false);
        const channel=randomUUID();
        const sender=deviceBus(redis,channel);
        let ready!:()=>void,delivered!:(account:string)=>void;
        const subscribed=new Promise<void>(resolve=>{ready=resolve;});
        const event=new Promise<string>(resolve=>{delivered=resolve;});
        const listener=deviceBus(redis,channel,async account=>delivered(account));
        try{
          await listener.start(ready);
          await subscribed;
          await sender.notify(limitAccount);
          assert.equal(await event,limitAccount);
        }finally{listener.close();sender.close();}
      });
      await mediaTest.test('17 legacy logins resolve to ten devices and a superseded credential never revives',async()=>{
        const [devices]=await business.execute('SELECT BIN_TO_UUID(device_id) id FROM devices WHERE account_id=UUID_TO_BIN(?) AND revoked_at IS NULL',[limitAccount]);
        const ids=(devices as {id:string}[]).map(d=>d.id);
        assert.equal(ids.length,10);
        const active=[];
        for(const id of ids)active.push(await sessions.start(store,limitAccount,id));
        const stale=[];
        for(let i=0;i<7;i++){
          const id=randomUUID(),token=randomBytes(32).toString('base64url');
          await business.execute(`INSERT INTO chat_refresh_sessions
            (account_id,device_id,session_id,refresh_digest,created_at,expires_at)
            VALUES(UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),UNHEX(?),UTC_TIMESTAMP(3)-INTERVAL 1 DAY,UTC_TIMESTAMP(3)+INTERVAL 1 DAY)`,
            [limitAccount,ids[i]!,id,sessions.digestRefresh(token)]);
          stale.push({id,token});
        }
        const read=()=>listDevices(business,limitAccount,async()=>'offline');
        const rows=await read();
        assert.equal(rows.length,10);
        assert.deepEqual(new Set(rows.map(r=>r.id)),new Set(active.map(r=>r.sessionId)));
        assert.ok(rows.every(r=>r.lastSeen===null));
        const old=stale[0]!;
        assert.equal(await store.isSessionActive(old.id,limitAccount,ids[0]!),false);
        assert.equal(await sessions.refresh(store,old.id,old.token),null);
        assert.equal(await terminateDevice(business,limitAccount,active[1]!.sessionId,old.id),false);
        assert.ok(await terminateDevice(business,limitAccount,active[0]!.sessionId,active[1]!.sessionId));
        assert.equal((await read()).length,9);
        assert.equal(await store.isSessionActive(old.id,limitAccount,ids[0]!),false);
        assert.equal(await sessions.refresh(store,old.id,old.token),null);
        const events=loginEvents(business,store,async()=>{},loginProxies('127.0.0.1','2606:4700::/32'));
        const upgrade=(ip:string,ua:string)=>({socket:{remoteAddress:'127.0.0.1'},headers:{'x-real-ip':ip,'user-agent':ua}});
        const current=active[1]!.sessionId;
        assert.equal(await events.opened(stale[1]!.id,limitAccount,ids[1]!,upgrade('::1','Windows')),false);
        assert.ok(await events.opened(current,limitAccount,ids[1]!,upgrade('10.2.3.4','Windows NT 10.0')));
        const first=(await read()).find(r=>r.id===current)!;
        assert.equal(first.ip,'10.2.3.4');
        assert.equal(first.platform,'Windows');
        assert.ok(first.lastSeen);
        assert.ok(await events.opened(current,limitAccount,ids[1]!,upgrade('2400:3200::1','Linux; Android 15; Pixel 9 Build/A')));
        const next=(await read()).find(r=>r.id===current)!;
        assert.equal(next.ip,'2400:3200::1');
        assert.equal(next.platform,'Android');
        assert.equal(next.model,'Pixel 9');
        assert.ok(next.location);
        assert.ok(next.lastSeen!>=first.lastSeen);
        assert.equal(next.loginAt,first.loginAt);
        assert.ok(await events.opened(current,limitAccount,ids[1]!,{
          socket:{remoteAddress:'2606:4700::1'},headers:{'cf-connecting-ip':'2001:4860:4860::8888','x-real-ip':'127.0.0.1'}}));
        assert.equal((await read()).find(r=>r.id===current)?.ip,'2001:4860:4860::8888');
        const sharedProxy=loginEvents(business,store,async()=>{},loginProxies('','','127.0.0.1'));
        const forwarded=(value:string)=>({socket:{remoteAddress:'::ffff:127.0.0.1'},headers:{
          'x-forwarded-for':value,'x-real-ip':'127.0.0.1','cf-connecting-ip':'1.1.1.1'}});
        for(const ip of ['2400:3200::1','2001:4860:4860::8888']){
          assert.ok(await sharedProxy.opened(current,limitAccount,ids[1]!,forwarded('8.8.8.8, '+ip)));
          assert.equal((await read()).find(r=>r.id===current)?.ip,ip);
        }
        await assert.rejects(sharedProxy.opened(current,limitAccount,ids[1]!,forwarded('8.8.8.8, ')),/device_address_unavailable/);
        assert.equal((await read()).find(r=>r.id===current)?.ip,'2001:4860:4860::8888');
        const [remaining]=await business.execute('SELECT 1 FROM chat_refresh_sessions WHERE session_id=UUID_TO_BIN(?) AND revoked_at IS NULL',[stale[1]!.id]);
        assert.deepEqual(remaining,[]);
        // The eleventh binding must select the logged-out slot even if a legacy
        // credential for the same device has a future expiration.
        assert.ok(await store.ensureDevice(limitAccount,randomUUID(),'web'));
        assert.equal((await read()).length,9);
        assert.ok(await store.isSessionActive(current,limitAccount,ids[1]!));
      });
      const downloadKey = randomBytes(256);
      await store.saveDeviceKey({ accountId: peer, deviceId: credentials.get(peer)!.deviceId, authKey: downloadKey });
      const deviceKeys = new Map<string, Buffer>([[peer, downloadKey]]);
      const localStore = new LocalMediaStore(join(cwd, 'media-root'));
      // 本地存储与桶测试是两个独立负载。直传、中继和轮换共享同一个桶场景的限流窗口。
      const localBudget = fixtureLimiter();
      const bucketBudget = fixtureLimiter();
      const makeImages = (router: MediaStorage, mode?: 'direct' | 'relay') =>
        new ChatImages(business, store, router, bucketBudget, key, mode);
      let router = new MediaStorage(localStore);
      let active = new ChatImages(business, store, router, localBudget, key);
      let stickers: ChatStickers | undefined;
      const mediaServer = createChatApi({ pool: business, registrationLimiter: limiter,
        authenticate: async ctx => {
          const claims = sessions.verifyAccess(ctx.get('authorization').slice(7));
          return claims && await store.isSessionActive(claims.sessionId, claims.sub, claims.deviceId) ? claims : null;
        },
        media: (ctx, claims, path) => active.handle(ctx, claims, path),
        stickers: (ctx, claims, path) => stickers?.handle(ctx, claims, path) ?? Promise.resolve(false),
      }).listen(0, '127.0.0.1');
      mediaTest.after(() => new Promise<void>(resolve => mediaServer.close(() => resolve())));
      await once(mediaServer, 'listening');
      const endpoint = mediaServer.address();
      assert.ok(endpoint && typeof endpoint === 'object');
      const request = (path: string, accountId?: string, body?: Buffer, display?:string) => fetch('http://127.0.0.1:' + endpoint.port + path, {
        headers: { ...(display?{'x-closechat-display':display}:{}), ...(accountId ? { authorization: 'Bearer ' + credentials.get(accountId)!.token } : {}), ...(body ? { 'content-type': 'application/octet-stream' } : {}) },
        signal: AbortSignal.timeout(10_000), ...(body ? { method: 'POST', body: new Uint8Array(body) } : {}),
      });
      async function downloadTicket(id: string, variant: 'preview' | 'original'): Promise<ImageDownloadTicket> {
        const response = await request(EP.media.download(id, variant), peer);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const { data } = await response.json() as { data: { ciphertext: string } };
        return JSON.parse(decodePlaintext(openMessage(downloadKey, Buffer.from(data.ciphertext, 'base64'), 'server-to-client')).payload.toString()) as ImageDownloadTicket;
      }
      async function decodeImage(response: Response, ticket: ImageDownloadTicket | StickerDownloadTicket): Promise<Buffer> {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'application/octet-stream');
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(bytes.length, ticket.size);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), ticket.sha256);
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(ticket.key, 'base64'), bytes.subarray(1, 13));
        decipher.setAAD(Buffer.concat([bytes.subarray(0, 1), Buffer.from(ticket.object_key)]));
        decipher.setAuthTag(bytes.subarray(13, 29));
        return Buffer.concat([decipher.update(bytes.subarray(29)), decipher.final()]);
      }
      const mediaBase = 'http://127.0.0.1:' + endpoint.port;
      async function openUpload<T>(response: Response, account = owner): Promise<T> {
        const { data } = await response.json() as { data: { ciphertext: string } };
        assert.deepEqual(Object.keys(data), ['ciphertext'], 'only sealed device projections may leave upload endpoints');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return JSON.parse(decodePlaintext(openMessage(deviceKeys.get(account)!, Buffer.from(data.ciphertext, 'base64'),
          'server-to-client')).payload.toString()) as T;
      }
      async function uploadFixture(input: Buffer, account = owner, conversation = conversationId, gif = false) {
        if (!deviceKeys.has(account)) {
          const authKey = randomBytes(256);
          await store.saveDeviceKey({ accountId: account, deviceId: credentials.get(account)!.deviceId, authKey });
          deviceKeys.set(account, authKey);
        }
        const base = mediaBase;
        const authorization = 'Bearer ' + credentials.get(account)!.token;
        const post = (path: string, body: unknown) => fetch(base + path, {
          method: 'POST', headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
        });
        const original = gif ? input : await sharp(input).webp({ quality: 87 }).toBuffer();
        const { width, height } = await sharp(original).metadata();
        const preview = await sharp(input).resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 76 }).toBuffer();
        const init = await post(EP.media.uploadInit(conversation), {
          width, height, mime: gif ? 'image/gif' : 'image/webp', ...fingerprint(original),
          variants: { original: { size: original.length + 29 }, preview: { size: preview.length + 29 } },
        });
        assert.equal(init.status, 201);
        const ticket = await openUpload<ImageUploadTicket | { attachment: ImageAttachment }>(init, account);
        if ('attachment' in ticket) return ticket.attachment;
        const sha256: Record<string, string> = {};
        for (const variant of ['original', 'preview'] as const) {
          const bytes = variant === 'original' ? original : preview;
          const { envelope, sha256: hash } = await encryptImageVariant(ticket.key, ticket.key_prefix + '/' + variant + '.enc',
            Uint8Array.from(bytes).buffer);
          const target: ImageUploadTicket['uploads']['original'] = ticket.uploads[variant];
          assert.ok('url' in target);
          const direct: boolean = ticket.mode === 's3';
          const url: URL = new URL(target.url, base);
          assert.equal(url.origin, direct ? process.env.CLOSECHAT_TEST_S3_ENDPOINT : base);
          const result = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream',
            ...(!direct ? { authorization } : {}) }, body: envelope, redirect: 'error', signal: AbortSignal.timeout(15_000) });
          assert.ok(result.ok, 'ciphertext PUT status ' + result.status);
          sha256[variant] = hash;
        }
        const completed = await post(EP.media.uploadComplete(ticket.media_id), { sha256 });
        assert.equal(completed.status, 200);
        return openUpload<ImageAttachment>(completed, account);
      }
      const uploadPath = EP.media.upload(conversationId);
      const source = await sharp({ create: { width: 800, height: 100, channels: 3, background: '#112233' } }).png().toBuffer();
      assert.equal((await request(uploadPath, undefined, source)).status, 401);
      assert.equal((await request(uploadPath, outsider, source)).status, 404);
      assert.equal((await request(uploadPath, owner, Buffer.from('<svg/>'))).status, 415);
      const upload = async (background?: string) => {
        const input = background ? await sharp({ create: { width: 800, height: 100, channels: 3, background } }).png().toBuffer() : source;
        const data = await uploadFixture(input);
        assert.deepEqual([data.width, data.height], [800, 100]);
        assert.equal((await request(EP.media.object(data.id, 'preview'), peer)).status, 404);
        return data;
      };
      const sendMedia = (attachment: ImageAttachment, suffix: string, body: string) => store.append({
        conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId,
        clientMsgId: 'image-' + suffix, chatType: 'cloud', now: Date.now(), body, mediaId: attachment.id,
      });
      const localImage = await upload();
      const localMessage = await sendMedia(localImage, 'local', 'image in local storage');
      const preview = EP.media.object(localImage.id, 'preview');
      const original = EP.media.object(localImage.id, 'original');
      assert.equal((await request(preview, outsider)).status, 404);
      const image = await request(preview, peer);
      assert.equal(image.headers.get('cache-control'), 'no-store');
      const localTicket = await downloadTicket(localImage.id, 'preview');
      assert.equal(localTicket.direct_url, null);
      assert.equal(localTicket.source?.conversation.toLowerCase(),conversationId.toLowerCase());
      assert.equal(localTicket.source?.seq,localMessage.stored.seq);
      assert.equal((await sharp(await decodeImage(image, localTicket)).metadata()).width, 512);
      assert.equal((await sharp(await decodeImage(await request(original, peer), await downloadTicket(localImage.id, 'original'))).metadata()).width, 800);
      assert.equal((await request(EP.media.download(localImage.id, 'preview'), outsider)).status, 404);
      await business.execute("UPDATE users SET status = 'suspended' WHERE account_id = UUID_TO_BIN(?)", [peer]);
      try {
        assert.equal((await request(EP.media.download(localImage.id, 'preview'), peer)).status, 401);
        assert.equal((await request(preview, peer)).status, 401);
      } finally { await business.execute("UPDATE users SET status = 'active' WHERE account_id = UUID_TO_BIN(?)", [peer]); }
      await assert.rejects(sendMedia(localImage, 'reuse', ''), /invalid_attachment/);
      const [[location]] = await business.query('SELECT backend_id, key_prefix FROM media_objects WHERE media_id = UUID_TO_BIN(?)', [localImage.id]) as [[{ backend_id: string; key_prefix: string }], unknown];
      assert.equal(location?.backend_id, 'local');
      const stored = await localStore.get(location!.key_prefix + '/original.enc', localImage.bytes + 29);
      assert.equal(stored?.[0], 1);
      assert.equal(stored?.includes(Buffer.from('RIFF')), false);

      const copy = await upload();
      await sendMedia(copy, 'duplicate-bytes', '');
      assert.notEqual(copy.id, localImage.id);
      const sentFiles = await cloudFiles(business, owner, { scope: 'sent' });
      assert.equal(sentFiles.used, localImage.bytes);
      assert.equal(sentFiles.items.length, 2);
      assert.ok(sentFiles.items.every(item => item.reclaim === 0));
      const received = await cloudFiles(business, peer, { scope: 'received', conversationId });
      assert.equal(received.used, 0);
      assert.equal(received.items.length, 2);
      await assert.rejects(cloudFiles(business, peer, { remove: copy.id }), /not_found/);
      const remaining = await cloudFiles(business, owner, { remove: copy.id });
      assert.equal(remaining.items[0]?.reclaim, localImage.bytes);
      assert.equal((await request(preview, peer)).status, 200);
      assert.equal((await request(EP.media.object(copy.id, 'preview'), peer)).status, 404);
      const sendPeer = (id: string) => store.append({ conversationId, senderAccountId: peer,
        senderDeviceId: credentials.get(peer)!.deviceId, clientMsgId: 'peer-' + id, chatType: 'cloud', body: '', mediaId: id, now: Date.now() });
      const asPeer = (bytes: Buffer) => uploadFixture(bytes, peer);
      const sharedImage = await asPeer(source);
      await sendPeer(sharedImage.id);
      const [sharedLocations] = await business.execute(`SELECT backend_id, key_prefix FROM media_objects
        WHERE media_id IN (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?))`, [localImage.id, copy.id, sharedImage.id]);
      assert.deepEqual(sharedLocations, [location, location, location]);
      assert.equal(await claimExpired(business, copy.id, location!.backend_id, location!.key_prefix), false);
      assert.equal(await claimExpired(business, localImage.id, location!.backend_id, location!.key_prefix), false);
      assert.equal((await cloudFiles(business, peer, {})).used, localImage.bytes);
      const other = await asPeer(await sharp({ create: { width: 220, height: 220, channels: 3, background: '#224466' } }).png().toBuffer());
      // Simulate a full historical ledger without writing a multi-gigabyte fixture.
      await business.execute(`UPDATE media_objects SET descriptor=JSON_SET(descriptor,'$.attachment.bytes',5368709120)
        WHERE media_id=UUID_TO_BIN(?)`, [sharedImage.id]);
      await assert.rejects(sendPeer(other.id), /quota_exceeded/);
      assert.equal((await cloudFiles(business, peer, { auto: true })).used, 5368709120);
      await sendPeer(other.id);
      assert.equal((await cloudFiles(business, peer, { auto: false })).used, other.bytes);
      assert.equal((await request(EP.media.object(sharedImage.id, 'preview'), peer)).status, 404);
      assert.equal(await claimExpired(business, sharedImage.id, location!.backend_id, location!.key_prefix), false);
      const [survivors] = await business.execute('SELECT BIN_TO_UUID(media_id) AS id FROM media_objects WHERE backend_id=? AND key_prefix=?',
        [location!.backend_id, location!.key_prefix]);
      assert.deepEqual(survivors, [{ id: localImage.id }]);
      assert.equal((await request(preview, peer)).status, 200);

      const repeated = await upload('#b16582');
      await sendMedia(repeated, 'group-first', '');
      const beforeGroup = await cloudFiles(business, owner, { related: repeated.id });
      const another = await upload('#b16582');
      await sendMedia(another, 'group-second', '');
      await assert.rejects(cloudFiles(business, owner, { remove: repeated.id, revision: beforeGroup.items[0]!.revision }), /references_changed/);
      const relatedFiles = await cloudFiles(business, owner, { related: repeated.id });
      assert.equal(relatedFiles.items.length, 2);
      assert.ok(relatedFiles.items.every(item => item.refs === 2 && item.reclaim === 0));
      await assert.rejects(cloudFiles(business, peer, { related: repeated.id }), /not_found/);
      const [[physical]] = await business.query('SELECT key_prefix FROM media_objects WHERE media_id=UUID_TO_BIN(?)', [repeated.id]) as [[{ key_prefix: string }], unknown];
      const afterGroup = await cloudFiles(business, owner, { remove: repeated.id, revision: relatedFiles.items[0]!.revision });
      assert.equal(relatedFiles.used - afterGroup.used, repeated.bytes);
      for (const suffix of ['/original.enc', '/preview.enc']) assert.ok(await localStore.get(physical.key_prefix + suffix, 1000000));
      await active.cleanExpired();
      for (const suffix of ['/original.enc', '/preview.enc']) assert.equal(await localStore.get(physical.key_prefix + suffix, 1000000), null);
      const legacy = await upload('#773322');
      await sendMedia(legacy, 'legacy', 'legacy image');
      const [[legacyRow]] = await business.query('SELECT key_prefix FROM media_objects WHERE media_id = UUID_TO_BIN(?)', [legacy.id]) as [[{ key_prefix: string }], unknown];
      const legacyKey = Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64url'), '', 'closechat/media/v1', 32));
      const oldVariants: Record<string, { size: number; sha256: string }> = {};
      for (const variant of ['preview', 'original'] as const) {
        const path = EP.media.object(legacy.id, variant);
        const plain = await decodeImage(await request(path, peer), await downloadTicket(legacy.id, variant));
        const object = legacyRow!.key_prefix + '/' + variant + '.enc';
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', legacyKey, iv);
        cipher.setAAD(Buffer.concat([Buffer.from([1]), Buffer.from(object)]));
        const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
        const bytes = Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), encrypted]);
        await localStore.delete(object);
        await localStore.put(object, bytes);
        oldVariants[variant] = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
      await business.execute('UPDATE media_objects SET descriptor = ? WHERE media_id = UUID_TO_BIN(?)',
        [JSON.stringify({ attachment: legacy, variants: oldVariants }), legacy.id]);
      assert.equal((await request(EP.media.download(legacy.id, 'preview'), peer)).status, 409);
      assert.equal((await request(EP.media.object(legacy.id, 'preview'), peer)).status, 409);
      assert.equal(await active.rekeyLegacy(legacy.id), true);
      assert.equal(await active.rekeyLegacy(legacy.id), false);
      const upgraded = await downloadTicket(legacy.id, 'preview');
      assert.notEqual(upgraded.key, legacyKey.toString('base64'));
      assert.equal((await sharp(await decodeImage(await request(EP.media.object(legacy.id, 'preview'), peer), upgraded)).metadata()).width, 512);

      const inline = [await upload(), await upload()];
      const ordered = inline.map((attachment, index) => ({ media_id: attachment.id, offset: index + 1 }));
      const appendInline = { conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId,
        clientMsgId: 'image-inline', chatType: 'cloud' as const, now: Date.now(), body: '前中后', inlineMedia: ordered };
      await assert.rejects(store.append({ ...appendInline, inlineMedia: [ordered[0]!, { media_id: localImage.id, offset: 2 }] }), /invalid_attachment/);
      const multi = await store.append(appendInline);
      const history = await store.history(conversationId, { limit: 1, order: 'descending', viewerId: peer });
      assert.equal(history[0]?.seq, multi.stored.seq);
      assert.deepEqual(history[0]?.content?.inline_media, inline.map((attachment, index) => ({ offset: index + 1, attachment })));
      await store.recall({ conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId, seq: multi.stored.seq, now: Date.now() });
      for (const attachment of inline) assert.equal((await request(EP.media.object(attachment.id, 'preview'), peer)).status, 404);

      async function gifRoundTrip(label: string, value: number) {
        const width = 48, height = 24;
        const pixels = Buffer.concat([Buffer.alloc(width * height * 3, value), Buffer.alloc(width * height * 3, 230)]);
        const gif = await sharp(pixels, { raw: { width, height: height * 2, pageHeight: height, channels: 3 } })
          .gif({ delay: [80, 160], loop: 0 }).toBuffer();
        const attachment = await uploadFixture(gif, owner, conversationId, true);
        assert.equal(attachment.mime, 'image/gif');
        const before = (await cloudFiles(business, owner, {})).used;
        const message = await sendMedia(attachment, 'gif-' + label, 'two frames');
        assert.equal((await cloudFiles(business, owner, {})).used - before, gif.length);
        const ticket = await downloadTicket(attachment.id, 'original');
        assert.equal(ticket.mime, 'image/gif');
        assert.equal(!!ticket.direct_url, label === 'bucket');
        const original = await decodeImage(await request(EP.media.object(attachment.id, 'original'), peer), ticket);
        assert.deepEqual(original, gif);
        const meta = await sharp(original, { animated: true }).metadata();
        assert.equal(meta.pages, 2);
        assert.deepEqual(meta.delay, [80, 160]);
        const poster = await downloadTicket(attachment.id, 'preview');
        assert.equal(poster.mime, 'image/webp');
        assert.equal((await sharp(await decodeImage(await request(EP.media.object(attachment.id, 'preview'), peer), poster)).metadata()).format, 'webp');
        await store.recall({ conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId,
          seq: message.stored.seq, now: Date.now() });
        assert.equal((await request(EP.media.download(attachment.id, 'original'), peer)).status, 404);
      }
      await gifRoundTrip('local', 12);
      await mediaTest.test('upload admission enforces the pair budget independently of the storage scenario', async () => {
        const isolated = fixtureLimiter();
        const previous = active;
        active = new ChatImages(business, store, router, isolated, key);
        try {
          for (let index = 0; index < 12; index++) {
            assert.equal((await request(uploadPath, owner, Buffer.from('<svg/>'))).status, 415);
          }
          const denied = await request(uploadPath, owner, Buffer.from('<svg/>'));
          assert.equal(denied.status, 429);
          assert.equal((await denied.json() as { code: string }).code, 'rate_limited');
          assert.ok(Number(denied.headers.get('retry-after')) > 0);
          assert.equal((await request(uploadPath, peer, Buffer.from('<svg/>'))).status, 415);
        } finally {
          active = previous;
        }
      });
      const postJson = (path: string, body: unknown, account = owner) => fetch('http://127.0.0.1:' + endpoint.port + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + credentials.get(account)!.token, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
      });
      async function repeatedMedia(image: ImageAttachment, backend: LocalMediaStore | S3MediaStore,
        storage: MediaStorage, background?: string) {
        const previous = active;
        await mediaTest.test('repeated image and sticker sends keep separate IDs at ' + backend.id, async repeat => {
          const budget = fixtureLimiter();
          active = new ChatImages(business, store, storage, budget, key);
          stickers = new ChatStickers(business, store, storage, budget, key);
          const collected = await postJson(EP.stickers.collect, { media_id:image.id });
          assert.equal(collected.status, 201);
          const sticker = await openUpload<ImageAttachment>(collected);
          try {
            const reads = repeat.mock.method(backend, 'get');
            const writes = repeat.mock.method(backend, 'put');
            const signedWrites = backend instanceof S3MediaStore ? repeat.mock.method(backend, 'presignPut') : undefined;
            const materialize = async () => {
              const result = await postJson(EP.stickers.materialize(sticker.id), { conversation_id:conversationId });
              assert.equal(result.status, 201);
              const image = await openUpload<ImageAttachment>(result);
              assert.equal(image.presentation, 'sticker');
              return image;
            };
            const images = await Promise.all([upload(background), materialize(), upload(background), materialize()]);
            assert.equal(new Set([image.id, ...images.map(image=>image.id)]).size, 5);
            assert.equal(reads.mock.callCount(), backend instanceof S3MediaStore ? 2 : 8);
            assert.equal(writes.mock.callCount(), 0);
            assert.equal(signedWrites?.mock.callCount() ?? 0, 0);
            const ids = [image.id, ...images.map(item=>item.id)];
            const [locations] = await business.query(`SELECT backend_id,key_prefix,COUNT(*) AS total FROM media_objects
              WHERE media_id IN (${ids.map(()=>'UUID_TO_BIN(?)').join(',')}) GROUP BY backend_id,key_prefix`, ids);
            const groups = locations as Array<{backend_id:string;total:number}>;
            assert.equal(groups.length, 1);
            assert.equal(groups[0]!.backend_id, backend.id);
            assert.equal(Number(groups[0]!.total), ids.length);
          } finally {
            const removed = await fetch(mediaBase + EP.stickers.remove(sticker.id), {
              method:'DELETE', headers:{authorization:'Bearer ' + credentials.get(owner)!.token}, signal:AbortSignal.timeout(15_000),
            });
            assert.equal(removed.status, 200);
            await stickers.close();
            stickers = undefined;
            active = previous;
          }
        });
      }
      await repeatedMedia(localImage, localStore, router);
      await mediaTest.test('account library survives physical cloud cleanup and rematerializes on send', async () => {
        stickers = new ChatStickers(business, store, router, fixtureLimiter(), key);
        const headers = {authorization:'Bearer ' + credentials.get(owner)!.token};
        const list = async (revision = '') => {
          const response = await fetch(mediaBase + EP.stickers.list, {headers:{...headers,'x-closechat-stickers':revision}});
          assert.equal(response.status, 200);
          const {data} = await response.json() as {data:{packet:string}};
          assert.deepEqual(Object.keys(data), ['packet']);
          return JSON.parse(decodePlaintext(openMessage(deviceKeys.get(owner)!, Buffer.from(data.packet,'base64'),
            'server-to-client')).payload.toString()) as import('@closechat/shared/protocol').StickerUpdate;
        };
        try {
          const initial = await list();
          assert.ok('stickers' in initial && initial.revision);
          const source = await upload('#8344b2');
          await sendMedia(source, 'library-source', '');
          const before = await cloudFiles(business, owner, {related:source.id});
          const item = await openUpload<ImageAttachment>(await postJson(EP.stickers.collect, {media_id:source.id}));
          const added = await list(initial.revision);
          assert.ok('added' in added && added.base === initial.revision);
          assert.deepEqual(added.added.map(entry=>entry.id), [item.id]);
          assert.equal((await cloudFiles(business,owner,{})).used, before.used);
          const freed = await cloudFiles(business, owner, {remove:source.id,revision:before.items[0]!.revision});
          assert.equal(before.used - freed.used, source.bytes);
          await active.cleanExpired();
          assert.deepEqual(await list(added.revision), {revision:added.revision, unchanged:true});
          const sent = await openUpload<ImageAttachment>(await postJson(EP.stickers.materialize(item.id), {conversation_id:conversationId}));
          assert.notEqual(sent.id, source.id);
          await sendMedia(sent, 'library-restored', '');
          assert.equal((await cloudFiles(business,owner,{})).used, before.used);
          assert.equal((await fetch(mediaBase + EP.stickers.remove(item.id), {method:'DELETE',headers})).status, 200);
          const removed = await list(added.revision);
          assert.ok('order' in removed && !removed.order.includes(item.id) && !removed.added.length);
          assert.equal((await request(EP.media.download(sent.id,'original'), peer)).status, 200);
        } finally {
          await stickers.close();
          stickers = undefined;
        }
      });
      await mediaTest.test('installed animations use device tickets and survive library removal as deduplicated media', async () => {
        stickers = new ChatStickers(business, store, router, fixtureLimiter(), key);
        try {
          const before = (await cloudFiles(business,owner,{})).used;
          const initial = await openUpload<StickerDirectory>(await request(EP.stickers.packs, owner));
          assert.deepEqual(initial.installed,[]);
          const pack = initial.packs.find(p => p.id === 'smileys-people')!;
          const detail = await openUpload<StickerPack>(await request(EP.stickers.pack(pack.revision), owner));
          assert.equal(detail.items.length,215);
          assert.equal(detail.groups.length,8);
          const item = pack.featured[0]!;
          assert.ok(detail.items.some(i => i.id === item.id && i.outline.length === 96));
          const ticket = await openUpload<StickerDownloadTicket>(await request(EP.stickers.download(item.id,'original'),owner));
          assert.equal(ticket.direct_url,null);
          const tgs = await decodeImage(await request(EP.stickers.object(item.id,'original'),owner),ticket);
          assert.equal(JSON.parse(gunzipSync(tgs).toString()).w,512);
          const send = () => postJson(EP.stickers.materialize(item.id),{conversation_id:conversationId});
          assert.equal((await send()).status,404);
          const change = async (action:string) => openUpload<StickerDirectory>(await postJson(EP.stickers.packs,{action,pack:pack.id}));
          assert.deepEqual((await change('install')).installed,[pack.id]);
          assert.equal((await cloudFiles(business,owner,{})).used,before);
          const media = await openUpload<ImageAttachment>(await send());
          assert.deepEqual(media.lottie,item.lottie);
          await assert.rejects(sendMedia(media,'wrong-alt','wrong'),/invalid_attachment/);
          await sendMedia(media,'animation',item.lottie.alt);
          const history = await store.history(conversationId, { limit: 1, order: 'descending', viewerId: peer });
          const device = credentials.get(peer)!.deviceId;
          const decode = (row: {ciphertext:string}) => JSON.parse(decodePlaintext(openMessage(downloadKey,
            Buffer.from(row.ciphertext,'base64'),'server-to-client')).payload.toString());
          const [classic] = await store.sealHistoryForDevice(history,device,new Set(),false);
          const [rich] = await store.sealHistoryForDevice(history,device,new Set([classic!.cache_tag!]),true);
          assert.notEqual(classic!.cache_tag,rich!.cache_tag);
          assert.equal(decode(classic!).text,'');
          assert.equal(decode(classic!).attachment.id,media.id);
          assert.equal(decode(classic!).attachment.lottie,undefined);
          assert.equal(decode(rich!).text,item.lottie.alt);
          assert.deepEqual(decode(rich!).attachment.lottie,item.lottie);
          assert.equal(decode(rich!).attachment.outline,item.outline);
          const summary = (await store.conversationFor(peer, conversationId))!.last_message;
          assert.deepEqual(summary?.covers, [{ id: media.id, offset: 0, alt: item.lottie.alt, outline: item.outline }]);
          const seq = history[0]!.seq;
          const packStore = stickers.packs;
          const set = (account:string, sticker:string | null, previous=0) => store.reactions.execute(account,{
            action:'reaction.set',conversation_id:conversationId,seq,previous,sticker,
          },packStore);
          const list = async (account:string) => (await store.reactions.execute(account,{
            action:'reaction.list',conversation_id:conversationId,seqs:[seq],
          },packStore)).reactions;
          const seen = async (version:number) => (await store.reactions.execute(peer,{
            action:'reaction.seen',conversation_id:conversationId,seen:[[seq,version]],
          },packStore)).reactions[0]!.seen;
          const originalMessage = async () => (await business.execute(
            'SELECT body_ciphertext, created_at, search_indexed FROM messages WHERE conversation_id=UUID_TO_BIN(?) AND seq=?',
            [conversationId,seq]))[0];
          const beforeReaction = await originalMessage();
          const around = item.reaction!.around;
          const effect = await openUpload<StickerDownloadTicket>(await request(EP.stickers.download(around,'original'),owner));
          assert.equal(effect.mime,'application/x-tgsticker');
          const bytes = await decodeImage(await request(EP.stickers.object(around,'original'),owner),effect);
          assert.equal('pack-'+createHash('sha256').update(bytes).digest('hex'),around);
          assert.equal((await request(EP.stickers.download(around,'preview'),owner)).status,404);
          assert.equal((await postJson(EP.stickers.materialize(around),{conversation_id:conversationId})).status,404);
          await assert.rejects(set(outsider,item.id),/not_a_member/);
          await assert.rejects(set(peer,item.id),/reaction_unavailable/);
          await assert.rejects(set(owner,around),/reaction_unavailable/);
          const concurrent = await Promise.all([set(owner,item.id),set(owner,item.id)]);
          assert.equal(concurrent.filter(result=>result.changed).length,1);
          assert.equal((await list(owner))[0]!.groups[0]!.chosen,true);
          const [sealed] = await business.execute(
            'SELECT choice FROM message_reactions WHERE conversation_id=UUID_TO_BIN(?) AND seq=?',[conversationId,seq]);
          assert.equal((sealed as {choice:Buffer}[])[0]!.choice.includes(item.id),false);
          assert.deepEqual(await list(outsider),[]);
          const state = (await list(peer))[0]!;
          assert.equal(state.groups[0]!.chosen,false);
          assert.equal(state.groups[0]!.latest,1);
          assert.deepEqual(state.groups[0]!.actors,[owner]);
          assert.equal(await seen(Number.MAX_SAFE_INTEGER),0);
          assert.equal(await seen(1),1);
          assert.equal((await set(owner,null,1)).reactions[0]!.groups.length,0);
          await assert.rejects(set(owner,item.id,1),/reaction_changed/);
          assert.equal((await set(owner,item.id,2)).reactions[0]!.mine,3);
          assert.equal(await seen(1),1);
          assert.equal((await list(peer))[0]!.groups[0]!.latest,3);
          const hidden = {conversationId,accountId:peer,seqs:[seq]};
          await store.deleteMessages({...hidden,now:Date.now()});
          assert.deepEqual(await list(peer),[]);
          await store.restoreMessages(hidden);
          assert.equal((await list(peer))[0]!.groups[0]!.count,1);
          assert.deepEqual(await originalMessage(),beforeReaction);
          assert.deepEqual((await store.conversationFor(peer,conversationId))!.last_message,summary);
          const copy = await openUpload<ImageAttachment>(await send());
          assert.notEqual(copy.id,media.id);
          assert.deepEqual(copy.lottie,item.lottie);
          await sendMedia(copy,'animation-copy',item.lottie.alt);
          const [locations] = await business.execute(
            "SELECT key_prefix, descriptor->>'$.previewDigest' AS cover FROM media_objects WHERE media_id IN (UUID_TO_BIN(?),UUID_TO_BIN(?))",
            [media.id,copy.id]);
          const pair = locations as { key_prefix:string; cover:string }[];
          assert.equal(pair.length,2);
          assert.equal(pair[0]!.key_prefix,pair[1]!.key_prefix);
          const coverTicket = await openUpload<StickerDownloadTicket>(await request(EP.stickers.download(item.id,'preview'),owner));
          const cover = await decodeImage(await request(EP.stickers.object(item.id,'preview'),owner),coverTicket);
          assert.equal(pair[0]!.cover,createHash('sha256').update(cover).digest('hex'));
          assert.equal(pair[1]!.cover,pair[0]!.cover);
          assert.equal((await cloudFiles(business,owner,{})).used,before+tgs.length);
          assert.deepEqual((await change('archive')).archived,[pack.id]);
          assert.equal((await send()).status,404);
          assert.deepEqual((await change('remove')).archived,[]);
          const sent = await downloadTicket(media.id,'original');
          assert.deepEqual(await decodeImage(await request(EP.media.object(media.id,'original'),peer),sent),tgs);
          assert.equal((await list(peer))[0]!.groups[0]!.sticker.id,item.id);
          await store.recall({conversationId,senderAccountId:owner,senderDeviceId:credentials.get(owner)!.deviceId,seq,now:Date.now()});
          assert.deepEqual(await list(peer),[]);
          const [remaining] = await business.execute(
            'SELECT seq FROM message_reactions WHERE conversation_id=UUID_TO_BIN(?) AND seq=?',[conversationId,seq]);
          assert.deepEqual(remaining,[]);
          assert.equal((await request(EP.media.download(media.id,'original'),outsider)).status,404);
        } finally {
          await stickers.close();
          stickers = undefined;
        }
      });
      const testS3 = process.env.CLOSECHAT_TEST_S3_ENDPOINT;
      if (process.env.CI) assert.equal(testS3, 'http://127.0.0.1:9000');
      if (testS3) {
        assert.equal(testS3, 'http://127.0.0.1:9000');
        const fixtureS3 = { endpoint: testS3, baseUrl: '', accessUrl: '', region: 'us-east-1', forcePathStyle: true,
          accessKeyId: 'closechat-ci', secretAccessKey: 'closechat-fixture-only' };
        const first = new S3MediaStore({ ...fixtureS3, bucket: 'closechat-ci-primary' });
        const next = new S3MediaStore({ ...fixtureS3, bucket: 'closechat-ci-rotation' });
        const firstRouter = new MediaStorage(localStore, first);
        await firstRouter.start();
        mediaTest.after(() => firstRouter.close());
        await mediaTest.test('archive origin publishes encrypted tracks to MinIO and repairs a missing object', async () => {
          const key = randomBytes(32);
          const packs = new StickerPacks(business,firstRouter,key);
          const item = (await packs.list(owner)).packs.find(pack => pack.id === 'smileys-people')!.featured[0]!;
          const track = item.reaction!.around;
          const requests = await Promise.all(Array.from({length:12},()=>packs.download(track,'original')));
          const firstRead = requests[0]!;
          assert.ok(requests.every(result=>result.backend_id===first.id && result.info.sha256===firstRead.info.sha256));
          const object = firstRead.key_prefix+'/original.enc';
          try {
            const signed = await first.presignGet(object);
            assert.equal(new URL(signed).origin,testS3);
            const response = await fetch(signed);
            assert.equal(response.status,200);
            const ciphertext = Buffer.from(await response.arrayBuffer());
            assert.equal(createHash('sha256').update(ciphertext).digest('hex'),firstRead.info.sha256);
            assert.notEqual('pack-'+firstRead.info.sha256,track);
            assert.equal(await localStore.get(object,ciphertext.length),null);
            await first.delete(object);
            assert.equal(await first.get(object,ciphertext.length),null);
            const repaired = await packs.download(track,'original','read');
            assert.equal(repaired.backend_id,first.id);
            assert.deepEqual(await first.get(object,ciphertext.length),ciphertext);
          } finally {
            await first.delete(object);
            await packs.close();
            key.fill(0);
          }
        });
        active = makeImages(firstRouter);
        await gifRoundTrip('bucket', 50);
        // Lossless noise exercises multipart independently of the browser encoder's compression ratio.
        const width = 2000;
        const height = 1650;
        const large = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).webp({ lossless: true }).toBuffer();
        const small = await sharp(source).resize({ width: 512 }).webp().toBuffer();
        const originalSize = large.length + 29;
        assert.ok(originalSize > multipartThreshold && originalSize <= 10 * 1024 * 1024 + 29, 'fixture ciphertext length ' + originalSize);
        const init = await postJson(EP.media.uploadInit(conversationId), { width, height, multipart: true,
          variants: { original: { size: originalSize }, preview: { size: small.length + 29 } } });
        assert.equal(init.status, 201);
        const ticket = await openUpload<ImageUploadTicket>(init);
        assert.equal(ticket.mode, 's3');
        assert.ok('parts' in ticket.uploads.original && 'url' in ticket.uploads.preview);
        assert.deepEqual(ticket.uploads.original.parts.map(part => part.size), [5 * 1024 * 1024, originalSize - 5 * 1024 * 1024]);
        for (const url of [...ticket.uploads.original.parts.map(part => part.url), ticket.uploads.preview.url]) {
          assert.equal(new URL(url).origin, testS3);
        }
        const [largeSealed, smallSealed] = await Promise.all([
          encryptImageVariant(ticket.key, ticket.key_prefix + '/original.enc', Uint8Array.from(large).buffer),
          encryptImageVariant(ticket.key, ticket.key_prefix + '/preview.enc', Uint8Array.from(small).buffer),
        ]);
        await uploadImageVariants(ticket, { original: largeSealed.envelope, preview: smallSealed.envelope });
        const complete = await postJson(EP.media.uploadComplete(ticket.media_id), {
          sha256: { original: largeSealed.sha256, preview: smallSealed.sha256 },
        });
        assert.equal(complete.status, 200);
        const completed = await openUpload<ImageAttachment>(complete);
        assert.equal(completed.id, ticket.media_id);
        await sendMedia(completed, 'multipart', 'large direct image');
        const peerPreview = await request(EP.media.object(ticket.media_id, 'preview'), peer);
        assert.equal(peerPreview.status, 200);
        const directTicket = await downloadTicket(ticket.media_id, 'preview');
        assert.ok(directTicket.direct_url);
        const signed = new URL(directTicket.direct_url);
        assert.equal(signed.origin, testS3);
        assert.equal(signed.searchParams.get('X-Amz-Expires'), '60');
        assert.deepEqual(await decodeImage(await fetch(signed), directTicket), small);
        assert.deepEqual(await decodeImage(peerPreview, directTicket), small);
        active = makeImages(firstRouter, 'relay');
        const forcedRelay = await downloadTicket(ticket.media_id, 'preview');
        assert.equal(forcedRelay.direct_url, null);
        assert.deepEqual(await decodeImage(await request(EP.media.object(ticket.media_id, 'preview'), peer), forcedRelay), small);
        active = makeImages(firstRouter);
        await store.recall({ conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId,
          seq: (await store.conversationFor(owner, conversationId))!.last_seq, now: Date.now() });
        assert.equal((await request(EP.media.download(ticket.media_id, 'preview'), peer)).status, 404);
        assert.equal((await request(EP.media.object(ticket.media_id, 'preview'), peer)).status, 404);

        const abandonedKey = ticket.key_prefix + '/abandoned.enc';
        const abandoned = await first.startMultipart(abandonedKey, originalSize);
        try {
          await assert.rejects(first.completeMultipart(abandonedKey, originalSize, abandoned.uploadId), /media_multipart_parts_invalid/);
        } finally {
          await first.abortMultipart(abandonedKey, abandoned.uploadId);
        }
        await first.abortMultipart(abandonedKey, abandoned.uploadId);
        assert.equal(await first.get(abandonedKey, originalSize), null);

        const s3Image = await upload('#225588');
        await sendMedia(s3Image, 'primary', '');
        await repeatedMedia(s3Image, first, firstRouter, '#225588');
        router = new MediaStorage(localStore, next, [first]);
        active = makeImages(router);
        const rotatedImage = await upload('#889933');
        await sendMedia(rotatedImage, 'rotation', 'new bucket');
        for (const [attachment, backend] of [[s3Image, first], [rotatedImage, next]] as const) {
          const [[target]] = await business.query('SELECT backend_id, key_prefix FROM media_objects WHERE media_id = UUID_TO_BIN(?)', [attachment.id]) as [[{ backend_id: string; key_prefix: string }], unknown];
          assert.equal(target?.backend_id, backend.id);
          assert.equal((await request(EP.media.object(attachment.id, 'preview'), peer)).status, 200);
          assert.equal((await backend.get(target!.key_prefix + '/original.enc', attachment.bytes + 29))?.[0], 1);
        }
        assert.equal((await request(preview, peer)).status, 200);
      }

      const observed: [string,string][]=[];
      store.onActivity=(account,event)=>observed.push([account,event]);
      const quote = await store.append({ conversationId, senderAccountId: peer, senderDeviceId: credentials.get(peer)!.deviceId,
        clientMsgId: 'reply', chatType: 'cloud', body: 'Received', replySeq: localMessage.stored.seq, now: Date.now() });
      const { id, width, height } = localImage;
      assert.deepEqual(quote.stored.content?.reply_to?.image, { id, width, height });
      assert.equal(quote.stored.content?.reply_to?.at, localMessage.stored.created_at);
      const afterReply = await store.append({ conversationId, senderAccountId: peer, senderDeviceId: credentials.get(peer)!.deviceId,
        clientMsgId: 'after-reply', chatType: 'cloud', body: 'Newest', now: Date.now() });
      const reader = credentials.get(owner)!.deviceId;
      const queued = await store.deliveryBacklog(reader, 1);
      assert.ok(queued.some(head => head.conversation_id === conversationId && head.through === afterReply.stored.seq));
      const remainder = await store.deliveryBacklog(reader, 0, conversationId);
      assert.deepEqual(remainder, queued.filter(head => head.conversation_id > conversationId));
      const markers = await store.readingPage(owner, conversationId, quote.stored.seq, afterReply.stored.seq,
        [quote.stored.seq, afterReply.stored.seq]);
      assert.deepEqual(markers.incoming, [quote.stored.seq, afterReply.stored.seq]);
      assert.deepEqual(markers.replies, [quote.stored.seq]);
      const earlier = await store.readingPage(owner, conversationId, quote.stored.seq, afterReply.stored.seq, [afterReply.stored.seq]);
      assert.equal(earlier.count, 1);
      assert.equal(earlier.reply, quote.stored.seq);
      const newest = await store.markVisible(owner, conversationId, afterReply.stored.seq, [afterReply.stored.seq]);
      assert.equal(newest?.last_message?.text, 'Newest');
      assert.equal(newest?.last_message?.navigation?.above_reply, quote.stored.seq);
      const duplicateReceipt = await store.markVisible(owner, conversationId, afterReply.stored.seq, [afterReply.stored.seq]);
      assert.equal(duplicateReceipt?.unread, newest?.unread);
      const seen = await store.markVisible(owner, conversationId, quote.stored.seq, [quote.stored.seq]);
      assert.equal(seen?.unread, newest!.unread - 1);
      assert.notEqual(seen?.last_message?.navigation?.reply, quote.stored.seq);
      assert.deepEqual(observed,[[peer,'send'],[peer,'send'],[owner,'read'],[owner,'read']]);
      delete store.onActivity;
      await assert.rejects(store.recall({ conversationId, senderAccountId: peer, senderDeviceId: credentials.get(peer)!.deviceId,
        seq: localMessage.stored.seq, now: Date.now() }), /recall_forbidden/);
      const recall = { conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId,
        seq: localMessage.stored.seq, now: Date.now() };
      const recalled = await Promise.all([store.recall(recall), store.recall(recall)]);
      assert.equal(recalled.filter(Boolean).length, 1);
      await store.acceptBacklog(reader, queued.filter(head => head.conversation_id === conversationId));
      const pending = await store.drain(reader, 0, 200);
      assert.ok(pending.some(row => row.conversation_id === conversationId && row.seq === recalled.find(Boolean)!.seq));
      assert.ok(!pending.some(row => row.conversation_id === conversationId && row.seq <= afterReply.stored.seq));
      assert.equal((await request(preview, peer)).status, 404);
      assert.equal((await request(original, peer)).status, 404);
      assert.equal((await request(EP.media.download(localImage.id, 'preview'), peer)).status, 404);
      const page = await readHistoryWindow(store, conversationId, { ...resolveHistoryQuery({}), viewerId: peer }, recalled.find(Boolean)!.seq, quote.stored.seq);
      assert.ok(page?.messages.find(row => row.seq === quote.stored.seq)?.content?.reply_recalled);
      assert.deepEqual(page?.messages.find(row => row.seq === quote.stored.seq)?.content?.reply_to,
        { reply_to_msg_id: localMessage.stored.seq, sender_account_id: localMessage.stored.sender_account_id, quote_text: '' });
      assert.equal(page?.messages.find(row => row.seq === localMessage.stored.seq)?.content?.attachment, undefined);
      // A synthetic read cursor used to poison the account: every later message counted as read.
      await store.markRead(owner, conversationId, Number.MAX_SAFE_INTEGER);
      const poisoned = await store.conversationFor(owner, conversationId);
      assert.equal(poisoned?.unread, 0);
      const afterPoison = await store.append({ conversationId, senderAccountId: peer, senderDeviceId: credentials.get(peer)!.deviceId,
        clientMsgId: 'poison-check', chatType: 'cloud', body: 'after poison', now: Date.now() });
      assert.ok(afterPoison.stored.seq > (poisoned?.last_seq ?? 0));
      const healed = await store.conversationFor(owner, conversationId);
      assert.ok((healed?.unread ?? 0) >= 1, 'a clamped read cursor still leaves later messages unread');
      assert.equal(await store.repairReadCursors(), 0);

      const privateMessage = await store.appendSystem({ conversationId, senderAccountId: owner,
        senderDeviceId: credentials.get(owner)!.deviceId, now: Date.now(), system: { kind: 'not_friends' }, audienceAccountId: owner });
      assert.ok(privateMessage);
      assert.equal((await store.history(conversationId, { ...resolveHistoryQuery({}), viewerId: peer })).some(row => row.seq === privateMessage.seq), false);
      assert.equal((await store.drain(credentials.get(peer)!.deviceId, 0, 30)).some(row => row.seq === privateMessage.seq), false);
      assert.equal((await store.conversationFor(peer, conversationId))?.last_seq, privateMessage.seq - 1);
      await mediaTest.test('forwarding reuses media, charges the forwarder, survives source deletion and keeps per-account trash', async forwardTest => {
        const fwdA = randomUUID(); const fwdB = randomUUID(); const fwdC = randomUUID();
        await business.execute('INSERT INTO users (account_id, username, nickname, joined_at) VALUES (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3)), (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3)), (UUID_TO_BIN(?), ?, ?, UTC_TIMESTAMP(3))',
          [fwdA, 'fwd-a-' + suffix, 'Fwd A', fwdB, 'fwd-b-' + suffix, 'Fwd B', fwdC, 'fwd-c-' + suffix, 'Fwd C']);
        await business.execute("INSERT INTO friends (account_id, friend_id, status, requested_by) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), 'accepted', UUID_TO_BIN(?)), (UUID_TO_BIN(?), UUID_TO_BIN(?), 'accepted', UUID_TO_BIN(?)), (UUID_TO_BIN(?), UUID_TO_BIN(?), 'accepted', UUID_TO_BIN(?)), (UUID_TO_BIN(?), UUID_TO_BIN(?), 'accepted', UUID_TO_BIN(?))",
          [fwdA, fwdB, fwdA, fwdB, fwdA, fwdA, fwdA, fwdC, fwdA, fwdC, fwdA, fwdA]);
        const snapshotAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=';
        await business.execute('UPDATE users SET avatar_base64 = ? WHERE account_id = UUID_TO_BIN(?)', [snapshotAvatar, fwdA]);
        const sourceConv = await openConversation(business, fwdA, fwdB);
        const targetConv = await openConversation(business, fwdA, fwdC);
        for (const account of [fwdA, fwdB, fwdC]) {
          const deviceId = randomUUID();
          assert.ok(await store.ensureDevice(account, deviceId, 'fixture'));
          const session = await sessions.start(store, account, deviceId);
          credentials.set(account, { deviceId, token: session.accessToken });
        }
        const srcImage = await uploadFixture(source, fwdA, sourceConv);
        const srcMessage = await store.append({ conversationId: sourceConv, senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId,
          clientMsgId: 'fwd-source', chatType: 'cloud', body: '转发源图片', mediaId: srcImage.id, now: Date.now() });
        const before = await cloudFiles(business, fwdA, { scope: 'sent' });
        const forwarded = await store.forward({ conversationId: targetConv, sourceConversationId: sourceConv,
          senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, clientMsgId: 'fwd-group',
          seqs: [srcMessage.stored.seq], mode: 'group', includeSource: true, now: Date.now() });
        assert.equal(forwarded.messages.length, 1);
        const groupId = forwarded.messages[0]?.content?.forward_group?.group_id;
        assert.ok(groupId);
        const body = await store.forwardGroup(fwdA, targetConv, groupId!);
        assert.equal(body?.items[0]?.text, '[图片] 转发源图片');
        assert.ok(body?.items[0]?.images[0]?.id);
        assert.equal(body?.items[0]?.account_id, fwdA, 'live merged record items keep the original sender reference');
        assert.equal(body?.items[0]?.account_username, 'fwd-a-' + suffix);
        assert.equal(body?.items[0]?.source_mode, 'live');
        assert.equal(body?.avatars?.['Fwd A'], snapshotAvatar, 'chat record keeps one sender avatar snapshot per group');
        assert.equal('avatar' in (body?.items[0] ?? {}), false, 'message items do not repeat avatar bytes');
        assert.ok(body?.title.includes('Fwd A') && body?.title.includes('Fwd B'), 'chat record title names its participants');
        assert.equal((await store.forwardGroup(fwdC, targetConv, groupId!))?.items.length, 1);
        assert.equal(await store.forwardGroup(fwdB, targetConv, groupId!), null);
        const [[sourceRow]] = await business.query('SELECT backend_id, key_prefix FROM media_objects WHERE media_id = UUID_TO_BIN(?)', [srcImage.id]) as [[{ backend_id: string; key_prefix: string }], unknown];
        const [[aliasRow]] = await business.query('SELECT backend_id, key_prefix FROM media_objects WHERE media_id = UUID_TO_BIN(?)', [body!.items[0]!.images[0]!.id]) as [[{ backend_id: string; key_prefix: string }], unknown];
        assert.deepEqual(aliasRow, sourceRow, 'forward reuses the physical media location');
        const after = await cloudFiles(business, fwdA, { scope: 'sent' });
        assert.equal(after.used, before.used, 'forwarding the same content does not double-charge quota');
        await business.execute('UPDATE users SET avatar_base64 = ? WHERE account_id = UUID_TO_BIN(?)', [snapshotAvatar, fwdB]);
        const privacySource = await store.append({ conversationId: sourceConv, senderAccountId: fwdB, senderDeviceId: credentials.get(fwdB)!.deviceId,
          clientMsgId: 'privacy-source', chatType: 'cloud', body: '隐私来源测试', now: Date.now() });
        // 被转发消息的发送者是 fwdB，发起转发的是 fwdA。转发者自己的快照设置不得覆盖来源发送者的实时策略。
        await business.execute('UPDATE users SET forward_privacy = 1 WHERE account_id = UUID_TO_BIN(?)', [fwdA]);
        await business.execute('UPDATE users SET forward_privacy = 0 WHERE account_id = UUID_TO_BIN(?)', [fwdB]);
        const liveOtherForward = await store.forward({ conversationId: targetConv, sourceConversationId: sourceConv,
          senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, clientMsgId: 'fwd-single-other-live',
          seqs: [privacySource.stored.seq], mode: 'single', includeSource: true, now: Date.now() });
        const liveOtherSource = liveOtherForward.messages[0]?.content?.forward_source;
        assert.ok(liveOtherSource, 'another user forwarding my message still carries source attribution');
        assert.equal(liveOtherSource.account_id, fwdB, 'live attribution belongs to the original sender, not the forwarder');
        assert.equal(liveOtherSource.account_username, 'fwd-b-' + suffix);
        assert.equal(liveOtherSource.source_mode, 'live');
        assert.equal(liveOtherSource.display_name, 'Fwd B');
        assert.equal(liveOtherSource.avatar, undefined, 'trusted live source reads the current profile instead of freezing an avatar');
        const liveOtherGroup = await store.forward({ conversationId: targetConv, sourceConversationId: sourceConv,
          senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, clientMsgId: 'fwd-group-other-live',
          seqs: [privacySource.stored.seq], mode: 'group', includeSource: true, now: Date.now() });
        const liveOtherGroupId = liveOtherGroup.messages[0]?.content?.forward_group?.group_id;
        assert.ok(liveOtherGroupId);
        const liveOtherGroupBody = await store.forwardGroup(fwdA, targetConv, liveOtherGroupId!);
        assert.equal(liveOtherGroupBody?.items[0]?.account_id, fwdB, 'live merged record follows the original sender live setting');
        assert.equal(liveOtherGroupBody?.items[0]?.account_username, 'fwd-b-' + suffix);
        assert.equal(liveOtherGroupBody?.items[0]?.source_mode, 'live');
        // 来源发送者选择快照后，即使转发者保持实时，也必须只保存不可链接的名称和头像快照。
        await business.execute('UPDATE users SET forward_privacy = 1 WHERE account_id = UUID_TO_BIN(?)', [fwdB]);
        await business.execute('UPDATE users SET forward_privacy = 0 WHERE account_id = UUID_TO_BIN(?)', [fwdA]);
        const hiddenForward = await store.forward({ conversationId: targetConv, sourceConversationId: sourceConv,
          senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, clientMsgId: 'fwd-single-other-snapshot',
          seqs: [privacySource.stored.seq], mode: 'single', includeSource: true, now: Date.now() });
        const hiddenSource = hiddenForward.messages[0]?.content?.forward_source;
        assert.ok(hiddenSource, 'snapshot mode still carries source attribution');
        assert.equal(hiddenSource.account_id, undefined);
        assert.equal(hiddenSource.account_username, 'fwd-b-' + suffix, 'snapshot keeps the stable username for homepage navigation');
        assert.equal(hiddenSource.source_mode, 'snapshot');
        assert.equal(hiddenSource.display_name, 'Fwd B');
        assert.equal(hiddenSource.avatar, snapshotAvatar, 'source user snapshot freezes the sender avatar');
        const snapshotGroupForward = await store.forward({ conversationId: targetConv, sourceConversationId: sourceConv,
          senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, clientMsgId: 'fwd-group-other-snapshot',
          seqs: [privacySource.stored.seq], mode: 'group', includeSource: true, now: Date.now() });
        const snapshotGroupId = snapshotGroupForward.messages[0]?.content?.forward_group?.group_id;
        assert.ok(snapshotGroupId);
        const snapshotGroupBody = await store.forwardGroup(fwdA, targetConv, snapshotGroupId!);
        assert.equal(snapshotGroupBody?.items[0]?.account_id, undefined, 'snapshot merged record does not link the source account');
        assert.equal(snapshotGroupBody?.items[0]?.account_username, 'fwd-b-' + suffix);
        assert.equal(snapshotGroupBody?.items[0]?.source_mode, 'snapshot');
        assert.equal(snapshotGroupBody?.items[0]?.name, 'Fwd B');
        assert.equal(snapshotGroupBody?.avatars?.['Fwd B'], snapshotAvatar);
        const unsignedForward = await store.forward({ conversationId: targetConv, sourceConversationId: sourceConv,
          senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, clientMsgId: 'fwd-single-unsigned',
          seqs: [privacySource.stored.seq], mode: 'single', includeSource: false, now: Date.now() });
        assert.equal(unsignedForward.messages[0]?.content?.forward_source, undefined, 'single forwarding without attribution is a normal message');
        await business.execute('UPDATE users SET forward_privacy = 0 WHERE account_id = UUID_TO_BIN(?)', [fwdB]);
        await forwardTest.test('search indexes batches and nested snapshots under the visible destination', async () => {
          const actor = { senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId, now: Date.now() };
          const recent = async (account: string) => (await store.search.run(account, { action: 'recent' })).contacts.map(c => c.id);
          await store.search.run(fwdA, { action: 'remember', conversation: sourceConv });
          await Promise.all([sourceConv, targetConv].map(conversation => store.search.run(fwdA, { action: 'remember', conversation })));
          assert.deepEqual(new Set(await recent(fwdA)), new Set([sourceConv, targetConv]));
          assert.deepEqual(await recent(fwdB), []);
          await assert.rejects(store.search.run(fwdC, { action: 'remember', conversation: sourceConv }));
          await store.search.run(fwdA, { action: 'forget', conversation: targetConv });
          assert.deepEqual(await recent(fwdA), [sourceConv]);
          await store.search.run(fwdA, { action: 'clear' });
          assert.deepEqual(await recent(fwdA), []);
          const targetUsername = 'fwd-b-' + suffix;
          assert.equal((await store.search.run(fwdC, { action: 'query', scope: 'contacts', text: targetUsername })).contacts.length, 0);
          assert.equal((await store.search.run(fwdA, { action: 'query', scope: 'contacts', text: targetUsername })).contacts[0]?.id, sourceConv);
          const seqs: number[] = [];
          for (let i = 0; i < 26; i++) {
            const sent = await store.append({ ...actor, conversationId: sourceConv, clientMsgId: 'search-' + i,
              chatType: 'cloud', body: i === 0 ? '我喜欢你' : '我很喜欢你' + i });
            seqs.push(sent.stored.seq);
          }
          const batch = { ...actor, sourceConversationId: sourceConv, conversationId: targetConv, seqs,
            mode: 'single' as const, includeSource: false, clientMsgId: 'search-batch' };
          const items = await store.forward(batch);
          assert.equal(items.messages.length, 26);
          assert.equal((await store.forward(batch)).duplicate, true);
          const merged = await store.forward({ ...batch, mode: 'group', includeSource: true, clientMsgId: 'search-merged' });
          const nested = await store.forward({ ...batch, mode: 'group', includeSource: true,
            sourceConversationId: targetConv, seqs: [merged.messages[0]!.seq], clientMsgId: 'search-nested' });
          const hits = { action: 'query' as const, scope: 'hits' as const, text: '我欢你', conversation: targetConv };
          // 模拟升级前已存在的快照，两端在同一时刻请求回填
          const groupSeq = nested.messages[0]!.seq;
          await business.execute('DELETE FROM search_terms WHERE conversation_id=UUID_TO_BIN(?) AND seq=?', [targetConv, groupSeq]);
          await business.execute('UPDATE messages SET search_indexed=FALSE WHERE conversation_id=UUID_TO_BIN(?) AND seq=?', [targetConv, groupSeq]);
          const [page, peerPage] = await Promise.all([store.search.run(fwdC, hits), store.search.run(fwdA, hits)]);
          assert.equal(peerPage.records[0]?.count, 28);
          assert.equal(page.records[0]?.count, 28);
          assert.equal(page.hits.length, 24);
          assert.deepEqual(page.hits.at(-1)?.snapshot?.path, [0, 0]);
          assert.equal(page.hits.at(-1)?.snapshot?.matches, 26);
          assert.ok(page.next);
          const older = await store.search.run(fwdC, { ...hits, cursor: page.next });
          assert.equal(older.hits.length, 4);
          assert.equal(new Set([...page.hits, ...older.hits].map(row => row.seq)).size, 28);
          await assert.rejects(store.search.run(fwdA, { ...hits, cursor: page.next }));
          assert.deepEqual((await store.search.run(fwdB, hits)).hits, []);
          await store.search.run(fwdC, { action: 'configure', preferences: { gap: 0, groups: false, order: 'recent' } });
          assert.deepEqual((await store.search.run(fwdC, hits)).hits, []);
          await store.search.run(fwdC, { action: 'configure', preferences: { gap: 2, groups: false, order: 'recent' } });
          assert.equal((await store.search.run(fwdC, hits)).records[0]?.count, 26);
          await store.search.run(fwdC, { action: 'configure', preferences: { gap: 2, groups: true, order: 'relevance' } });
          const hidden = { conversationId: targetConv, accountId: fwdA, seqs: [nested.messages[0]!.seq] };
          await store.deleteMessages({ ...hidden, now: Date.now() });
          assert.equal((await store.search.run(fwdA, hits)).records[0]?.count, 27);
          assert.equal((await store.search.run(fwdC, hits)).records[0]?.count, 28);
          await store.restoreMessages(hidden);
          assert.equal((await store.search.run(fwdA, hits)).records[0]?.count, 28);
          await store.recall({ ...actor, conversationId: sourceConv, seq: seqs[0]! });
          assert.equal((await store.search.run(fwdA, hits)).records[0]?.count, 28);
          await store.recall({ ...actor, conversationId: targetConv, seq: hidden.seqs[0]! });
          assert.equal((await store.search.run(fwdA, hits)).records[0]?.count, 27);
          assert.equal((await store.search.run(fwdA, { ...hits, conversation: sourceConv })).records[0]?.count, 25);
          const long = Array.from({ length: 520 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
          const overflow = await store.append({ ...actor, conversationId: sourceConv, clientMsgId: 'search-overflow',
            chatType: 'cloud', body: long + '溢出末尾' });
          const tail = await store.search.run(fwdB, { ...hits, conversation: sourceConv, text: '溢末尾' });
          assert.deepEqual(tail.hits.map(item => item.seq), [overflow.stored.seq]);
          assert.deepEqual(tail.hits[0]?.ranges, [[520, 521], [522, 524]]);
        });
        await forwardTest.test('registry commit, public projection and rejection of a stale manager', async () => {
          const admin = new PluginRegistry(business,packageStore);
          const audit = new AuditStore(business, pools[2]!);
          const pending = await audit.pendingCount();
          const { revision } = await admin.read();
          const id = 'fixture.limits';
          const limit = { id, name:'发送边界', version:'1.0.0', apiVersion:1 as const, author:'Fixture',
            description:'限制长度', readme:'# 限制长度', engines:{server:'^1.0.0'}, platforms:[],
            requires:[], optional:[], permissions:['message.limit.v1' as const], server:{maxLength:1} };
          const install = { id, revision, enabled:true, policy:'optional' as const, reason:'', action:'install' as const, bundle:limit };
          const next = await admin.change(install, fwdA, audit);
          assert.ok((await admin.recentLogs()).some(entry => entry.source === id), 'plugin change is visible in the shared log');
          try {
            const client = await store.plugins.publicCatalog();
            assert.equal(client.revision, revision+1);
            const entry = client.items.find(item => item.bundle.id===id);
            assert.equal(entry?.hasServer, true);
            assert.equal(entry?.bundle.server, undefined);
            await assert.rejects(admin.change(install, fwdA, audit), /plugin_stale/);
            await assert.rejects(store.append({senderAccountId:fwdA,senderDeviceId:credentials.get(fwdA)!.deviceId,
              conversationId:sourceConv,clientMsgId:'plugin-rejected',chatType:'cloud',body:'拒绝',now:Date.now()}),/plugin_limit/);
            assert.equal((await admin.read()).revision,next.revision);
          } finally {
            await admin.change({id,revision:next.revision,action:'remove',enabled:false,policy:'optional',reason:''},fwdA,audit);
          }
          assert.ok(!(await store.plugins.publicCatalog()).items.some(item => item.bundle.id===id));
          assert.equal(await audit.pendingCount(),pending+2);
        });
        await forwardTest.test('blank SDK project installs from archive, upgrades, rolls back and recovers account data',async()=>{
          const admin=new PluginRegistry(business,packageStore);
          const audit=new AuditStore(business,pools[2]!);
          const dir=await mkdtemp(join(tmpdir(),'dispatch-'));
          const root=join(import.meta.dirname,'../../..');
          const id='paper.delivery',device=credentials.get(fwdA)!.deviceId,login=randomUUID(),secret=randomUUID();
          const change=async(action:'install'|'rollback'|'remove',bundle?:Bundle)=>admin.change({
            id,revision:(await admin.read()).revision,action,...(bundle?{bundle}:{}),enabled:action!=='remove',policy:'optional',reason:'',
          },fwdA,audit);
          const build=()=>{
            execFileSync(process.execPath,[join(root,'plugins/sdk/cli.mjs')],{cwd:dir});
            return packageToBundle(readFileSync(join(dir,'dist/closechat.plugin.ccplug')));
          };
          const run=(action:string,input:object={},actor=device)=>store.plugins.command(fwdA,actor,{action,...input},'',id,login);
          try{
            execFileSync(process.execPath,[join(root,'scripts/build/plugins.mjs'),'--create',dir,id],{cwd:root});
            const original=build();
            await change('install',original);
            const plan=await planPluginStorage(business,[original]);
            await applyPluginStorage(business,[original],plan.digest);
            await run('enlist',{secret,tag:'收件'});
            const grant=(await run('review',{secret,begin:true})).grant!;
            await run('assign',{secret:{ticket:grant.ticket},tag:'待阅'});
            await assert.rejects(run('assign',{secret:{ticket:grant.ticket},tag:'失效'}),/plugin_expired/);
            const mail=await store.append({conversationId:sourceConv,senderAccountId:fwdB,senderDeviceId:credentials.get(fwdB)!.deviceId,
              clientMsgId:'dispatch-mail',chatType:'cloud',body:'[待阅] 来信',now:Date.now()});
            const target={secret,conversation:sourceConv,seqs:[mail.stored.seq]};
            assert.equal((await store.projectedContent(mail.stored,device)).protected_by,id);
            await assert.rejects(run('readMail',target,randomUUID()),/access_denied/);
            assert.equal((await store.plugins.command(fwdB,credentials.get(fwdB)!.deviceId,{action:'exists'},'',id)).ready,false);
            for(const name of ['manifest.json','package.json']){
              const path=join(dir,name);
              const source=JSON.parse(readFileSync(path,'utf8'));
              writeFileSync(path,JSON.stringify({...source,version:'1.1.0'}));
            }
            const file=join(dir,'src/server.ts');
            writeFileSync(file,readFileSync(file,'utf8').replace('return {ready:!!row}',"return {ready:row?'assigned':false}"));
            const upgraded=build();
            // A short write may leave an orphan archive but must never
            // advance the live registry. Re-read the previous version and data.
            const persist=packageStore.write;
            try{
              packageStore.write=function(bundle){
                if(bundle.id===id&&bundle.version===upgraded.version)throw Error('plugin_store');
                persist.call(this,bundle);
              };
              const revision=(await admin.read()).revision;
              await assert.rejects(change('install',upgraded),/plugin_store/);
              assert.equal((await admin.read()).revision,revision);
              assert.equal((await run('exists')).ready,true);
            }finally{packageStore.write=persist;}
            await change('install',upgraded);
            assert.equal((await run('exists')).ready,'assigned');
            await assert.rejects(change('install',original),/plugin_conflict/);
            await change('rollback');
            assert.equal((await run('exists')).ready,true);
            await change('remove');
            await assert.rejects(run('exists'),/plugin_disabled/);
            assert.equal((await store.projectedContent(mail.stored,device)).protected_by,id);
            await change('install',original);
            assert.equal((await run('review',{secret})).tag,'待阅');
            assert.equal((await run('readMail',target)).rows?.[0]?.text,'[待阅] 来信');
            await run('acceptMail',target);
            assert.equal((await store.projectedContent(mail.stored,device)).text,'[待阅] 来信');
          }finally{
            if((await admin.read()).items.some(item=>item.bundle.id===id))await change('remove');
            await rm(dir,{recursive:true,force:true});
          }
        });
        await forwardTest.test('an installed guard runs from disk, keeps locks after denied requests and stops on removal',async()=>{
          const admin=new PluginRegistry(business,packageStore);
          const audit=new AuditStore(business,pools[2]!);
          const id='fixture.guard';
          const seed=loadDistribution().find(b=>b.server?.guard)!;
          // Reuse a real provider under another identity with a different API, tables and ordinary entrypoints.
          const program=seed.server!.program!+`
            var provider=CloseChatExtension;
            CloseChatExtension={beforeSend:function(facts){return {allow:facts.text!=="stop"}},inspect:provider.inspect,activeView:provider.activeView,protect:function(input,call){
              if(input.command.action==="pin")input.command.action="lock";
              return provider.protect(input,call);
            },command:function(name,input,state,host){
              if(name==="read")return {output:host.tables.query({table:input.table})};
              if(name==="files")return {output:host.objects.request({op:"pending",bucket:"files"})};
              if(name==="route")return {output:{status:200,body:"ok",contentType:"text/plain"}};
              return {output:input.task};
            }};`;
          const guard=parseBundle({...seed,id,access:{...seed.access,table:'vault',
              operations:seed.access!.operations.map(op=>op.kind==='mark'?{...op,name:'pin'}:op)},
            storage:{data:true,tables:[{...seed.storage!.tables![0],name:'vault'},
              {name:'notes',primary:['id'],columns:[{name:'id',type:'integer',nullable:false}]}],
              buckets:[{name:'files',quotaBytes:70000}]},
            permissions:[...seed.permissions,'storage.data.v1','storage.objects.v1','server.command.v1',
              'server.task.v1','http.route.v1','server.rpc.provide.v1','network.fetch.v1','message.before_send.v1'],
            server:{guard:true,program,hooks:['message.beforeSend'],commands:['read','files','route','tick'].map(name=>({name,label:name})),
              routes:[{method:'GET',path:'ping',auth:'account',command:'route'}],
              provides:[{service:'notes.v1',version:'1.0.0',command:'read'}],
              network:['https://api.example.com'],tasks:[{name:'refresh',every:600,command:'tick'}]}});
          const policy='recommended' as const;
          const install=await admin.change({action:'install',id,bundle:guard,revision:(await admin.read()).revision,enabled:true,policy,reason:''},fwdA,audit);
          const guardPlan=await planPluginStorage(business,[guard]);
          await applyPluginStorage(business,[guard],guardPlan.digest);
          const device=credentials.get(fwdA)!.deviceId,secret=randomUUID();
          const request=(input:unknown)=>store.plugins.command(fwdA,device,input,'',id);
          const target={conversation:sourceConv,seqs:[srcMessage.stored.seq]};
          try {
            const [rows]=await business.query('SELECT catalog FROM plugin_registry WHERE slot=1');
            assert.ok(!JSON.stringify(rows).includes('CloseChatExtension'));
            assert.equal((await request({action:'setup',secret})).configured,true);
            const plain=(name:string,input:object={})=>store.plugins.runCommand(fwdA,device,id,name,input);
            assert.deepEqual(await plain('read',{table:'notes'}),[]);
            await assert.rejects(plain('read',{table:'vault'}),/plugin_invalid/);
            assert.equal(await plain('files'),null);
            assert.equal(await store.plugins.runTask(id,'refresh',Date.now()),'refresh');
            const route=await store.plugins.serveRoute(id,'GET','ping',{query:{},body:null},{account:fwdA,device},async()=>true);
            assert.equal(route?.body,'ok');
            const connection=await business.getConnection();
            try{
              await assert.rejects(store.plugins.beforeSend(connection,sourceConv,fwdA,{text:'stop'}),/plugin_limit/);
            }finally{connection.release();}
            const consumer=parseBundle({id:'fixture.reader',version:'1.0.0',apiVersion:1,name:'读取测试',author:'Fixture',
              description:'调用组合服务',readme:'# Reader',engines:{server:'^1.0.0'},platforms:[],requires:[id],optional:[],
              permissions:['message.validate.v1','server.command.v1','server.rpc.v1'],
              server:{uses:[{plugin:id,service:'notes.v1',version:'^1.0.0'}],
                program:'var CloseChatExtension={command:function(name,input,state,host){return {output:input.table==="services"?host.rpc.discover():host.rpc.call("fixture.guard","notes.v1",input)}}};',
                commands:[{name:'list',label:'读取'}]}});
            const installed=await admin.change({id:consumer.id,revision:install.revision,action:'install',bundle:consumer,
              enabled:true,policy:'optional',reason:''},fwdA,audit);
            const rpc=(table:string)=>store.plugins.runCommand(fwdA,device,consumer.id,'list',{table});
            try{
              assert.deepEqual(await rpc('services'),[{plugin:id,service:'notes.v1',version:'1.0.0'}]);
              assert.deepEqual(await rpc('notes'),[]);
              await assert.rejects(rpc('vault'),/plugin_invalid/);
              const traces=await store.plugins.recentLogs();
              for(const label of ['rpc:fixture.reader:notes.v1','task:refresh','http:GET:ping','command:read'])
                assert.ok(traces.some(e=>e.source===id&&e.message.includes(label)&&e.message.includes(' ms · #')),label);
              assert.ok(traces.some(e=>e.source===consumer.id&&e.level==='warning'&&e.message.includes('command:list')));
              assert.equal(traces.filter(e=>e.source===id&&e.message.includes('rpc:fixture.reader:notes.v1')).length,1);
            }finally{
              await admin.change({id:consumer.id,revision:installed.revision,action:'remove',enabled:false,policy,reason:''},fwdA,audit);
            }
            await assert.rejects(request({action:'lock',...target}),/plugin_invalid/);
            await request({action:'pin',...target});
            assert.equal((await store.projectedContent(srcMessage.stored,device)).protected_by,id);
            await assert.rejects(request({action:'release',...target,secret:randomUUID()}),/access_denied/);
            assert.equal((await store.projectedContent(srcMessage.stored,device)).protected_by,id);
            assert.equal((await request({action:'reveal',secret,...target})).rows?.[0]?.text,'转发源图片');
            await request({action:'release',...target,secret});
            await admin.change({id,revision:(await admin.read()).revision,action:'configure',
              enabled:true,policy:'forbidden',reason:'fixture policy'},fwdA,audit);
            await assert.rejects(request({action:'status'}),/plugin_disabled/);
            await assert.rejects(plain('files'),/plugin_disabled/);
            await assert.rejects(store.plugins.runTask(id,'refresh',Date.now()),/plugin_disabled/);
            assert.equal(await store.plugins.serveRoute(id,'GET','ping',{query:{},body:null},{account:fwdA,device},async()=>true),null);
            const blocked=await business.getConnection();
            try{await store.plugins.beforeSend(blocked,sourceConv,fwdA,{text:'stop'});}
            finally{blocked.release();}
          } finally {
            await admin.change({id,revision:(await admin.read()).revision,action:'remove',enabled:false,policy,reason:''},fwdA,audit);
          }
          await assert.rejects(request({action:'status'}),/plugin_disabled/);
        });
        await forwardTest.test('viewer protection, keyword rules, revalidation, replay rejection and media accounting', async guardTest => {
          const plugins=store.plugins;
          const device=credentials.get(fwdA)!.deviceId;
          const other=credentials.get(fwdB)!.deviceId;
          const actor={senderAccountId:fwdA,senderDeviceId:device,now:Date.now()};
          const command=(input:unknown,origin='')=>plugins.command(fwdA,device,input,origin,'closechat.veil') as
            Promise<import('@closechat/shared/plugins').AccessResult & import('../../../plugins/builtin/veil/src/protocol.ts').VeilResult>;
          const secret=randomUUID();
          const veilBundle=(await plugins.read()).items.find(item=>item.bundle.id==='closechat.veil')!.bundle;
          const veilPlan=await planPluginStorage(business,[veilBundle]);
          await applyPluginStorage(business,[veilBundle],veilPlan.digest);
          await plugins.reportServerEntries();
          const lifecycle=async()=>(await plugins.recentLogs()).filter(e=>e.source===veilBundle.id);
          const loads=(await lifecycle()).filter(e=>e.message.includes('服务端加载成功'));
          assert.ok(loads.length>0);
          assert.match(loads.at(-1)!.message,/QuickJS · \d+ ms .*访问操作/);
          assert.ok((await lifecycle()).some(e=>e.message===veilBundle.server!.journal!.loaded));
          await plugins.reportServerEntries();
          assert.equal((await lifecycle()).filter(e=>e.message.includes('服务端加载成功')).length,loads.length);
          const original = {conversation:sourceConv,seqs:[srcMessage.stored.seq]};
          assert.equal((await command({action:'status'})).configured,false);
          await assert.rejects(command({action:'lock',...original}),/access_unconfigured/);
          assert.ok(!(await lifecycle()).some(e=>e.message==='手动保护已提交'));
          const setupResult = await command({action:'setup',secret});
          assert.match(setupResult.recoveryCode ?? '', /^[a-f0-9]{32}$/);
          assert.equal((await command({action:'status'})).recoveryAvailable, true);
          const budget=await cloudFiles(business,fwdA,{scope:'sent'});
          assert.ok(budget.items.some(i=>i.image.id===srcImage.id));
          await command({action:'lock',...original});
          const events=await lifecycle();
          assert.ok(events.some(e=>e.message==='手动保护已提交'));
          const denied=events.find(e=>e.level==='warning'&&e.message.includes('访问 lock · 未完成 · access_unconfigured'));
          const success=events.find(e=>e.message.includes('访问 lock · 完成'));
          for(const [event,outcome] of [[denied,'denied'],[success,'success']] as const){
            const ref=event?.message.match(/#([a-f0-9-]{12})$/)?.[1];
            assert.ok(ref);
            const [found]=await business.execute("SELECT 1 FROM audit_outbox WHERE action='plugin.access' AND outcome=? AND BIN_TO_UUID(request_id) LIKE ?",[outcome,ref+'%']);
            assert.equal((found as unknown[]).length,1);
          }
          assert.ok(!JSON.stringify(events).includes(secret)&&!JSON.stringify(events).includes(setupResult.recoveryCode!));
          for(const variant of ['original','preview'] as const){
            assert.equal((await request(EP.media.download(srcImage.id,variant),fwdA)).status,404);
            assert.equal((await request(EP.media.object(srcImage.id,variant),fwdA)).status,404);
            assert.equal((await request(EP.media.object(srcImage.id,variant),fwdB)).status,200);
          }
          const loginId=sessions.verifyAccess(credentials.get(fwdA)!.token)!.sessionId;
          const view=(input:unknown)=>plugins.command(fwdA,device,input,'','closechat.veil',loginId);
          const deviceKey=randomBytes(256);
          await store.saveDeviceKey({accountId:fwdA,deviceId:device,authKey:deviceKey});
          await assert.rejects(view({...original,action:'reveal',secret:randomUUID(),display:true}),/access_denied/);
          const opened=await view({...original,action:'reveal',secret,display:true});
          assert.deepEqual(opened.display?.rows,[{seq:srcMessage.stored.seq,content:srcMessage.stored.content}]);
          const access=opened.display?.ticket;
          assert.ok(access && !opened.rows);
          for(const variant of ['original','preview'] as const){
            const path=EP.media.download(srcImage.id,variant);
            assert.equal((await request(path,fwdA,undefined,'0'.repeat(64))).status,404);
            assert.equal((await request(path,fwdB,undefined,access)).status,404);
            const response=await request(path,fwdA,undefined,access);
            assert.equal(response.status,200);
            const {data}=await response.json() as {data:{ciphertext:string}};
            const ticket=JSON.parse(decodePlaintext(openMessage(deviceKey,Buffer.from(data.ciphertext,'base64'),'server-to-client')).payload.toString());
            const bytes=await decodeImage(await request(EP.media.object(srcImage.id,variant),fwdA,undefined,access),ticket);
            assert.equal((await sharp(bytes).metadata()).format,'webp');
          }
          await view({action:'closeDisplay',ticket:access});
          assert.ok((await lifecycle()).some(e=>e.message.includes('访问 closeDisplay · 完成')));
          for(const path of [EP.media.download(srcImage.id,'preview'),EP.media.object(srcImage.id,'original')])
            assert.equal((await request(path,fwdA,undefined,access)).status,404);
          const after=await cloudFiles(business,fwdA,{scope:'sent'});
          assert.equal(after.used,budget.used);
          assert.ok(!after.items.some(i=>i.image.id===srcImage.id));
          const index=await plugins.clientCatalog(webProfile);
          assert.ok('items' in index);
          const entry=index.items.find(i=>i.bundle.id===veilBundle.id)!;
          assert.ok(entry.asset);
          assert.equal(entry.bundle.client?.program,undefined);
          const ref={id:veilBundle.id,revision:index.revision,digest:entry.asset};
          const reduced={...webProfile,features:webProfile.features.filter(f=>f!=='ui.interaction.v1')};
          const fallback=await plugins.clientCatalog(reduced);
          assert.ok('items' in fallback);
          assert.equal(fallback.items.find(i=>i.bundle.id===veilBundle.id)?.asset,undefined);
          assert.ok(fallback.items.some(i=>i.bundle.id!==veilBundle.id&&i.asset));
          await assert.rejects(plugins.clientCatalog(reduced,ref),/plugin_stale/);
          await assert.rejects(plugins.clientCatalog(webProfile,{...ref,revision:index.revision+1}),/plugin_stale/);
          const restoredClient=await plugins.clientCatalog(webProfile,ref);
          assert.ok('client' in restoredClient&&restoredClient.client?.program&&!restoredClient.server);
          assert.deepEqual(await store.projectedContent(srcMessage.stored,device),{text:'',protected_by:'closechat.veil'});
          assert.equal((await store.projectedContent(srcMessage.stored,other)).text,'转发源图片');
          await assert.rejects(command({...original,action:'reveal',secret:randomUUID()}),/access_denied/);
          await assert.rejects(command({...original,action:'release',secret:randomUUID()}),/access_denied/);
          await assert.rejects(store.forward({...actor,sourceConversationId:sourceConv,conversationId:targetConv,mode:'single',
            includeSource:false,clientMsgId:'blocked-copy',seqs:original.seqs}),/invalid_forward/);
          const rules=[{keyword:'墨迹',sender:'self',conversation:sourceConv,match:'fuzzy'}];
          const start={action:'activeView',phase:'open',conversation:sourceConv};
          assert.equal((await view(start)).activeView,undefined);
          await command({action:'configure',secret,rules,revision:1,timing:{[sourceConv]:'60'}});
          const second=randomUUID();
          assert.ok(await store.ensureDevice(fwdA,second,'second'));
          const secondary=(input:unknown)=>plugins.command(fwdA,second,input,'','closechat.veil','second-login');
          const primary=(await view(start)).activeView!;
          const peerVisit=(await secondary(start)).activeView!;
          assert.equal(primary.idleMs,60000);
          assert.equal((await view({...start,conversation:targetConv})).activeView,undefined);
          const pulse={...start,phase:'pulse',ticket:primary.ticket,activity:false};
          await assert.rejects(secondary(pulse),/plugin_expired/);
          await assert.rejects(view({...pulse,seqs:[srcMessage.stored.seq]}),/plugin_invalid/);
          assert.equal((await view(pulse)).display,undefined);
          await assert.rejects(command({action:'configure',secret,rules:[],revision:1}),/plugin_stale/);
          const sent=await store.append({...actor,conversationId:sourceConv,clientMsgId:'protected-auto',chatType:'cloud',body:'墨与迹'});
          const projection=await view(pulse);
          assert.deepEqual(projection.display?.rows,[{seq:sent.stored.seq,content:{text:'墨与迹'}}]);
          assert.equal((await view(pulse)).display,undefined);
          await view({...start,phase:'close',ticket:primary.ticket});
          await assert.rejects(view(pulse),/plugin_expired/);
          assert.equal((await secondary({...pulse,ticket:peerVisit.ticket})).display?.rows[0]?.content.text,'墨与迹');
          const reopened=(await view(start)).activeView!;
          assert.equal((await view({...pulse,ticket:reopened.ticket})).display,undefined);
          const inspection=(await lifecycle()).find(e=>e.message.startsWith('message.inspect · 命中 '));
          assert.ok(inspection&&!inspection.message.includes('墨与迹'));
          const target={conversation:sourceConv,seqs:[sent.stored.seq]};
          {
            const countGuards={action:'guardCount',conversation:sourceConv};
            assert.equal((await view(countGuards)).total,2);
            const whole={action:'reveal',whole:true,display:true,conversation:sourceConv,seqs:[],secret};
            await assert.rejects(view({...whole,secret:randomUUID()}),/access_denied/);
            const windowGrant=(await view(whole)).display!;
            assert.ok(windowGrant.ticket);
            assert.deepEqual(windowGrant.rows,[]);
            const part={action:'guardRead',ticket:windowGrant.ticket,...target};
            await assert.rejects(secondary(part),/plugin_expired/);
            await assert.rejects(view({...part,conversation:targetConv}),/plugin_expired/);
            assert.equal((await view(part)).display?.rows[0]?.content.text,'墨与迹');
            const earlier={...part,seqs:[srcMessage.stored.seq]};
            assert.deepEqual((await view(earlier)).display?.rows[0]?.content,srcMessage.stored.content);
            await view({action:'closeDisplay',ticket:windowGrant.ticket,seq:sent.stored.seq});
            assert.deepEqual((await view(part)).display?.rows,[]);
            assert.equal((await view(earlier)).display?.rows.length,1);
            await view({action:'closeDisplay',ticket:windowGrant.ticket});
            await assert.rejects(view(earlier),/plugin_expired/);
            const settingsGrant=(await view({action:'settings',begin:true,secret})).grant!;
            const list={action:'guardPage',scope:sourceConv,secret:{ticket:settingsGrant.ticket}};
            const first=await view(list);
            assert.equal(first.collection?.items.length,2);
            assert.ok(first.collection?.items.some(item=>item.kind==='attachment'&&item.own));
            assert.ok(first.collection?.items.some(item=>item.preview==='墨与迹'&&item.sentAt>0));
            assert.ok(!JSON.stringify(first.collection).includes(srcImage.id));
            await assert.rejects(view(list),/plugin_expired/);
            const all=await view({...list,scope:'all',secret:{ticket:first.grant!.ticket}});
            assert.ok(all.collection!.items.length>=2);
            const native=await view({...list,native:true,secret:{ticket:all.grant!.ticket}});
            assert.equal(native.collection,undefined);
            const bubble=native.collectionView!.items.find(item=>item.seq===srcMessage.stored.seq)!;
            assert.deepEqual(bubble.content,srcMessage.stored.content);
            assert.ok(bubble.ticket);
            const path=EP.media.download(srcImage.id,'preview');
            assert.equal((await request(path,fwdA,undefined,bubble.ticket)).status,200);
            assert.equal((await request(path,fwdB,undefined,bubble.ticket)).status,404);
            await view({action:'closeSettings',secret:{ticket:native.grant!.ticket}});
            assert.equal((await request(path,fwdA,undefined,bubble.ticket)).status,404);
          }
          const hits={action:'query' as const,scope:'hits' as const,conversation:sourceConv,text:'墨与迹'};
          assert.equal((await store.search.run(fwdA,hits)).hits.length,0);
          assert.equal((await store.search.run(fwdB,hits)).hits[0]?.seq,sent.stored.seq);
          const guardedPreview=(await store.conversationFor(fwdA,sourceConv))?.last_message;
          assert.equal(guardedPreview?.text,'');
          assert.equal(guardedPreview?.protected_by,'closechat.veil');
          assert.deepEqual((await command({...target,action:'reveal',secret})).rows,[{seq:sent.stored.seq,text:'墨与迹'}]);
          assert.equal((await store.projectedContent(sent.stored,device)).text,'');
          const quoting = await store.append({...actor, conversationId:sourceConv, clientMsgId:'reply-while-guarded',
            chatType:'cloud', body:'引用关系验证', replySeq:sent.stored.seq });
          const link = { reply_to_msg_id:sent.stored.seq, sender_account_id:sent.stored.sender_account_id };
          const withheld = { ...link, quote_text:'', protected_by:'closechat.veil' };
          const guarded = (id:string) => store.protectedVisibility(id).then(snapshot =>
            snapshot?.marks.some(([conversation,seq,owner]) => conversation === sourceConv.toLowerCase()
              && seq === sent.stored.seq && owner === 'closechat.veil'));
          assert.equal(await guarded(fwdA), true);
          assert.equal(await guarded(fwdB), false);
          const readable = { ...link, at:sent.stored.created_at, quote_text:'墨与迹' };
          const searchReply = async () => (await store.search.run(fwdA, {...hits,text:'引用关系验证'})).hits[0]?.content.reply_to;
          assert.deepEqual((await store.projectedContent(quoting.stored,device)).reply_to,withheld);
          assert.deepEqual((await store.projectedContent(quoting.stored,other)).reply_to,readable);
          assert.deepEqual(await searchReply(),withheld);
          await command({...target,action:'release',secret});
          assert.deepEqual(await searchReply(),readable);
          await assert.rejects(view({...pulse,ticket:reopened.ticket}),/plugin_expired/);
          await command({...original,action:'release',secret});
          assert.equal((await store.search.run(fwdA,hits)).hits[0]?.seq,sent.stored.seq);
          await assert.rejects(command({action:'scan',secret:randomUUID(),scope:'all'}),/access_denied/);
          const scan=await command({action:'scan',secret,scope:'all'});
          assert.ok((scan.scanned ?? 0) >= 1);
          assert.ok((scan.locked ?? 0) >= 1);
          assert.ok(scan.changes?.some((change:{conversation:string;seqs:number[]}) => change.conversation===sourceConv && change.seqs.includes(sent.stored.seq)));
          assert.deepEqual(await searchReply(),withheld);
          assert.equal((await store.projectedContent(sent.stored,device)).text,'');
          const repeat=await command({action:'scan',secret,scope:sourceConv});
          assert.equal(repeat.locked,0,'an already guarded message is not counted twice');
          assert.ok((await plugins.recentLogs()).some(entry => entry.source==='closechat.veil' && entry.message.includes('手动保护已提交')));
          await command({...target,action:'release',secret});
          const packet=randomUUID();
          assert.equal(await limiter.pluginCommand('127.0.0.1',fwdA,packet),true);
          assert.equal(await limiter.pluginCommand('127.0.0.1',fwdA,packet),false);
          const budgetAccount=randomUUID();
          for(let i=0;i<40;i++)assert.ok(await limiter.pluginTraffic('127.0.0.1',budgetAccount,true));
          assert.equal(await limiter.pluginTraffic('127.0.0.1',budgetAccount,true),false);
          for(let i=0;i<40;i++)assert.ok(await limiter.pluginTraffic('127.0.0.1',budgetAccount,'collection'));
          assert.equal(await limiter.pluginTraffic('127.0.0.1',budgetAccount,'collection'),false);
          assert.ok(await limiter.pluginTraffic('127.0.0.1',budgetAccount,false));
          const origin='https://chat.example.test';
          const passkey=webauthnFixture();
          await command({action:'lock',conversation:sourceConv,seqs:[sent.stored.seq]});
          const passkeyStart=await command({action:'passkeyRegisterStart',secret},origin);
          assert.deepEqual(passkeyStart.passkeyRegistration!.authenticatorSelection,{residentKey:'preferred',userVerification:'required'});
          assert.equal(passkeyStart.passkeyRegistration!.rp.id,'chat.example.test');
          const registeredPasskey=await command({action:'passkeyRegisterFinish',
            credential:passkey.registration(passkeyStart.passkeyRegistration!.challenge,origin)},origin);
          assert.equal(registeredPasskey.passkeys?.length,1);
          assert.equal((await command({action:'status'})).passkeys?.length,1);
          const fromSite=await command({action:'status'},origin);
          assert.equal(fromSite.passkeys?.[0]?.currentSite,true);
          assert.equal((await command({action:'status'},'https://else.example.test')).passkeys?.[0]?.currentSite,false);
          const wholeKey=(input:unknown)=>plugins.command(fwdA,device,input,origin,'closechat.veil',loginId);
          const startWhole=await wholeKey({action:'passkeyUnlockStart',whole:true,conversation:sourceConv});
          const proofWhole={action:'passkeyReveal',whole:true,conversation:sourceConv,seqs:[],display:true,
            credential:passkey.assertion(startWhole.passkeyAssertion!.challenge,origin,1)};
          await assert.rejects(wholeKey({action:'passkeyReveal',conversation:sourceConv,seqs:[sent.stored.seq],display:true,credential:proofWhole.credential}),/access_passkey/);
          await assert.rejects(wholeKey({...proofWhole,credential:{...proofWhole.credential,userHandle:'wrong'}}),/access_passkey/);
          const passkeyUnlock=await command({action:'passkeyUnlockStart'},origin);
          const passkeyReveal=await command({action:'passkeyReveal',conversation:sourceConv,seqs:[sent.stored.seq],
            credential:passkey.assertion(passkeyUnlock.passkeyAssertion!.challenge,origin,1)},origin);
          assert.deepEqual(passkeyReveal.rows,[{seq:sent.stored.seq,text:'墨与迹'}]);
          assert.equal((await command({action:'status'})).passkeys?.[0]?.signCount,1);
          await assert.rejects(command({action:'passkeyReveal',conversation:sourceConv,seqs:[sent.stored.seq],
            credential:passkey.assertion(passkeyUnlock.passkeyAssertion!.challenge,origin,1)},origin),/access_passkey/);
          const passkeyReleaseStart=await command({action:'passkeyUnlockStart'},origin);
          await command({action:'passkeyRelease',conversation:sourceConv,seqs:[sent.stored.seq],
            credential:passkey.assertion(passkeyReleaseStart.passkeyAssertion!.challenge,origin,2)},origin);
          assert.equal((await store.projectedContent(sent.stored,device)).text,'墨与迹');
          assert.deepEqual((await store.projectedContent(quoting.stored,device)).reply_to,readable);
          const keySession=randomUUID();
          const authenticate=(input:unknown,session=keySession)=>plugins.command(fwdA,device,input,origin,'closechat.veil',session);
          const chatOnly=await authenticate({action:'passkeyUnlockStart'});
          const settingsProof=(challenge:string)=>({action:'settingsKeyFinish',begin:true,
            credential:passkey.assertion(challenge,origin,3)});
          await assert.rejects(authenticate(settingsProof(chatOnly.passkeyAssertion!.challenge)),/access_passkey/);
          const keyStart=await authenticate({action:'settingsKeyStart'});
          const proofKey=settingsProof(keyStart.passkeyAssertion!.challenge);
          await assert.rejects(authenticate(proofKey,randomUUID()),/access_passkey/);
          await assert.rejects(authenticate({...proofKey,action:'passkeyReveal',begin:undefined,...target}),/plugin_invalid|access_passkey/);
          const entered=await authenticate(proofKey);
          assert.ok(entered.grant&&!entered.display);
          await assert.rejects(authenticate(proofKey),/access_passkey/);
          const continueKey={action:'settings',secret:{ticket:entered.grant.ticket}};
          const continued=await authenticate(continueKey);
          assert.ok(continued.grant&&continued.grant.ticket!==entered.grant.ticket);
          await assert.rejects(authenticate(continueKey),/plugin_expired/);
          await authenticate({action:'closeSettings',secret:{ticket:continued.grant.ticket}});
          const cleanup=await lifecycle();
          assert.ok(cleanup.some(e=>e.message.includes('访问 closeSettings · 完成')));
          assert.ok(!cleanup.some(e=>e.message.includes('访问  ·')||e.message.includes(continued.grant!.ticket)));
          await guardTest.test('operation authorization is independent of display, scoped to each source and recipient',async()=>{
            const create=(id:string)=>store.append({...actor,conversationId:sourceConv,clientMsgId:id,chatType:'cloud',body:id});
            const source=await create('action-private'), normal=await create('action-normal');
            const seqs=[source.stored.seq,normal.stored.seq];
            await command({action:'lock',conversation:sourceConv,seqs:[source.stored.seq]});
            const operation={type:'message.forward',conversation:sourceConv,target:targetConv,seqs,mode:'single',includeSource:false};
            const review=async(operation:unknown)=>(await wholeKey({action:'reviewAction',operation})).review!;
            const plan=await review(operation);
            assert.deepEqual(plan.providers,[veilBundle.id]);
            assert.ok(plan.prompt.passkey && !JSON.stringify(plan).includes('action-private'));
            const request={operation,revision:plan.revision};
            await assert.rejects(wholeKey({...request,action:'approveAction',secret:{ticket:entered.grant!.ticket}}),/plugin_invalid/);
            const start=await wholeKey({...request,action:'actionKeyStart'});
            const finish={...request,action:'actionKeyFinish',credential:passkey.assertion(start.passkeyAssertion!.challenge,origin,4)};
            await assert.rejects(wholeKey({...finish,operation:{...operation,includeSource:true}}),/access_passkey/);
            const prove=async(input:unknown)=>{
              const result=await wholeKey(input);
              assert.deepEqual(Object.keys(result),['permit']);
              return {tickets:[result.permit!],device,login:loginId};
            };
            const authorize=async(operation:unknown,extra={})=>prove({action:'approveAction',secret,operation,
              revision:(await review(operation)).revision,...extra});
            const proof=await prove(finish);
            await assert.rejects(wholeKey(finish),/plugin_stale|access_passkey/);
            const forward={...actor,sourceConversationId:sourceConv,conversationId:targetConv,mode:'single' as const,
              includeSource:false,clientMsgId:'action-copy',seqs,proof};
            for(const change of [{conversationId:sourceConv},{proof:{...proof,login:randomUUID()}},
              {includeSource:true},{seqs:[source.stored.seq]}])
              await assert.rejects(store.forward({...forward,...change}),/invalid_forward/);
            const copied=await store.forward(forward);
            assert.equal((await store.forward(forward)).duplicate,true);
            await assert.rejects(store.forward({...forward,clientMsgId:'reused-proof'}),/invalid_forward/);
            const hidden={text:'',protected_by:veilBundle.id};
            const peer=credentials.get(fwdC)!.deviceId;
            assert.deepEqual(await store.projectedContent(copied.messages[0]!,device),hidden);
            assert.equal((await store.projectedContent(copied.messages[1]!,device)).text,'action-normal');
            assert.equal((await store.projectedContent(copied.messages[0]!,peer)).text,'action-private');
            assert.deepEqual(await store.projectedContent(source.stored,device),hidden);
            const merged={...operation,mode:'group',includeSource:true};
            await assert.rejects(authorize(merged,{choice:false}),/access_denied/);
            const group=await store.forward({...forward,mode:'group',includeSource:true,clientMsgId:'action-group',
              proof:await authorize(merged,{choice:true})});
            assert.deepEqual(await store.projectedContent(group.messages[0]!,device),hidden);
            const card=await store.projectedContent(group.messages[0]!,peer);
            assert.ok(card.forward_group);
            assert.ok(!await store.forwardGroup(fwdA,targetConv,card.forward_group.group_id));
            const stale=await authorize(operation);
            const changePolicy=async(forwardPolicy:string)=>{
              const revision=(await review(operation)).revision;
              await command({action:'configure',secret,rules,revision,forwardPolicy});
              const settings=await command({action:'settings',secret});
              assert.equal(settings.forwardPolicy,forwardPolicy);
              assert.deepEqual(settings.rules,rules);
            };
            await changePolicy('crossScopeOnly');
            await assert.rejects(store.forward({...forward,clientMsgId:'superseded',proof:stale}),/invalid_forward/);
            assert.equal((await review(operation)).prompt.blocked,true);
            await assert.rejects(authorize(operation),/access_denied/);
            await changePolicy('never');
            await assert.rejects(authorize(operation),/access_denied/);
            const shared=await store.forward({...forward,clientMsgId:'confirmed-copy',
              proof:await authorize(operation,{confirmed:true})});
            assert.equal((await store.projectedContent(shared.messages[0]!,device)).text,'action-private');
            assert.deepEqual(await store.projectedContent(source.stored,device),hidden);
            await changePolicy('always');
            const [outcomes]=await business.execute(
              "SELECT DISTINCT outcome FROM audit_outbox WHERE actor_id=UUID_TO_BIN(?) AND action='plugin.access' AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.operation'))='message.forward'",[fwdA]);
            assert.deepEqual((outcomes as {outcome:string}[]).map(row=>row.outcome).sort(),['denied','success']);
            const own={accountId:fwdA,conversationId:sourceConv,seqs,now:Date.now()};
            await assert.rejects(store.deleteMessages(own),/delete_forbidden/);
            const remove=await authorize({type:'message.delete',conversation:sourceConv,seqs});
            const recall={...actor,conversationId:sourceConv,seq:source.stored.seq};
            await assert.rejects(store.recall(recall),/recall_forbidden/);
            await assert.rejects(store.recall({...recall,proof:remove}),/recall_forbidden/);
            assert.deepEqual(await store.deleteMessages({...own,proof:remove}),seqs);
            await store.restoreMessages(own);
            assert.deepEqual(await store.projectedContent(source.stored,device),hidden);
            const withdraw=await authorize({type:'message.recall',conversation:sourceConv,seqs});
            for(const seq of seqs)assert.ok(await store.recall({...recall,seq,proof:withdraw}));
          });
          const policy=await command({action:'devicePolicy',secret,restricted:true});
          assert.equal(policy.restricted,true);
          assert.deepEqual(policy.passkeys,[]);
          await assert.rejects(command({action:'passkeyRegisterStart',secret},origin),/access_passkey/);
          await assert.rejects(command({action:'passkeyUnlockStart'},origin),/access_passkey/);
          assert.equal((await command({action:'status'})).restricted,true);
          await command({action:'devicePolicy',secret,restricted:false});
          assert.equal((await command({action:'status'})).restricted,false);
          const recovered = await command({action:'recover',recovery:setupResult.recoveryCode,secret:'replacement-veil-secret'});
          assert.match(recovered.recoveryCode ?? '', /^[a-f0-9]{32}$/);
          assert.notEqual(recovered.recoveryCode,setupResult.recoveryCode);
          await assert.rejects(command({action:'settings',secret}),/access_denied/);
          assert.equal((await command({action:'settings',secret:'replacement-veil-secret'})).rules?.length,1);
          await assert.rejects(command({action:'recover',recovery:setupResult.recoveryCode,secret:'another-veil-secret'}),/access_denied/);
          const login=randomUUID();
          const scopedCommand=(input:unknown,session=login,deviceId=device)=>plugins.command(fwdA,deviceId,input,origin,'closechat.veil',session);
          const begin={action:'settings',begin:true,secret:'replacement-veil-secret'};
          await assert.rejects(scopedCommand({...begin,secret:'wrong-settings-secret'}),/access_denied/);
          const granted=await scopedCommand(begin);
          assert.ok(granted.grant && granted.grant.ttlMs<=60_000);
          const proof={ticket:granted.grant.ticket};
          const read={action:'settings',secret:proof};
          await assert.rejects(scopedCommand(read,randomUUID()),/plugin_expired/);
          await assert.rejects(scopedCommand(read,login,randomUUID()),/plugin_expired/);
          for (const action of ['reveal','release'])await assert.rejects(scopedCommand({...target,action,secret:proof}),/plugin_invalid/);
          const competing=await Promise.allSettled([scopedCommand(read),scopedCommand(read)]);
          assert.equal(competing.filter(item=>item.status==='fulfilled').length,1);
          const once=competing.find(item=>item.status==='fulfilled');
          assert.ok(once?.value.grant && once.value.grant.ticket!==proof.ticket);
          await assert.rejects(scopedCommand(read),/plugin_expired/);
          const saved=await scopedCommand({action:'configure',revision:once.value.revision,rules,secret:{ticket:once.value.grant.ticket}});
          assert.ok(saved.grant);
          const closing={action:'closeSettings',secret:{ticket:saved.grant.ticket}};
          await scopedCommand(closing);
          await assert.rejects(scopedCommand(closing),/plugin_expired/);
          const invalidate=await scopedCommand(begin);
          await command({action:'newRecovery',secret:begin.secret});
          await assert.rejects(scopedCommand({action:'settings',secret:{ticket:invalidate.grant!.ticket}}),/plugin_expired/);
          // The first thousand rows are tied on time and none match. The older match must stay reachable.
          const sample=await store.append({...actor,conversationId:sourceConv,clientMsgId:'scan-base',chatType:'cloud',body:'无匹配'});
          const seqs=Array.from({length:1001},(_,index)=>sample.stored.seq+index+1);
          await business.execute(`INSERT INTO messages (conversation_id,seq,message_id,sender_account_id,sender_device_id,
            client_msg_id,chat_type,body_ciphertext,content_format,key_version,created_at)
            SELECT m.conversation_id,p.seq,UUID_TO_BIN(UUID()),m.sender_account_id,m.sender_device_id,
            CONCAT('scan-',p.seq),'cloud',m.body_ciphertext,m.content_format,m.key_version,UTC_TIMESTAMP(3)
            FROM messages m JOIN JSON_TABLE(?, '$[*]' COLUMNS(seq BIGINT PATH '$')) p ON TRUE
            WHERE m.conversation_id=UUID_TO_BIN(?) AND m.seq=?`,[JSON.stringify(seqs),sourceConv,sample.stored.seq]);
          await business.execute('UPDATE conversations SET seq=? WHERE conversation_id=UUID_TO_BIN(?)',[seqs.at(-1)!,sourceConv]);
          const historyRequest={action:'scan',secret:'replacement-veil-secret',scope:sourceConv};
          const first=await command(historyRequest);
          assert.equal(first.scanned,1000);
          assert.equal(first.locked,0);
          assert.ok(first.cursor);
          await assert.rejects(command({...historyRequest,cursor:first.cursor,scope:'all'}),/plugin_stale/);
          const tail=await command({...historyRequest,cursor:first.cursor});
          assert.equal(tail.limited,false);
          assert.equal(tail.cursor,undefined);
          assert.ok(tail.changes?.some(change=>change.seqs.includes(sent.stored.seq)));
          await command({action:'newRecovery',secret:historyRequest.secret});
          await assert.rejects(command({...historyRequest,cursor:first.cursor}),/plugin_stale/);
          // Same timestamp, more than one selection and five collection pages.
          const chunk=seqs.slice(0,121);
          const beforeCount=(await view({action:'guardCount',conversation:sourceConv})).total!;
          for(let i=0;i<chunk.length;i+=100)await command({action:'lock',conversation:sourceConv,seqs:chunk.slice(i,i+100)});
          assert.equal((await view({action:'guardCount',conversation:sourceConv})).total,beforeCount+chunk.length);
          const window=(await view({action:'reveal',conversation:sourceConv,whole:true,seqs:[],secret:historyRequest.secret,display:true})).display!;
          for(let i=0;i<chunk.length;i+=64){
            const batch=chunk.slice(i,i+64);
            const result=await view({action:'guardRead',ticket:window.ticket,conversation:sourceConv,seqs:batch});
            assert.deepEqual(result.display?.rows.map(item=>item.seq),batch);
          }
          await view({action:'closeDisplay',ticket:window.ticket});
          let grant=(await view(begin)).grant!;
          const seen:number[]=[];
          let afterCursor:import('@closechat/shared/plugins').GuardPage['cursor'];
          do{
            const next=await view({action:'guardPage',secret:{ticket:grant.ticket},scope:sourceConv,cursor:afterCursor});
            grant=next.grant!;
            assert.ok(next.collection&&next.collection.items.length<=20);
            seen.push(...next.collection.items.map(row=>row.seq));
            afterCursor=next.collection.cursor;
            assert.ok(seen.length<=beforeCount+chunk.length);
          }while(afterCursor);
          assert.deepEqual(seen.filter(id=>chunk.includes(id)),chunk.slice().reverse());
          assert.equal(new Set(seen).size,beforeCount+chunk.length);
          await view({action:'closeSettings',secret:{ticket:grant.ticket}});
          for(let i=0;i<chunk.length;i+=100)await command({action:'release',conversation:sourceConv,seqs:chunk.slice(i,i+100),secret:historyRequest.secret});
          // Restore this fixture's small history window before the peer visibility assertions below.
          await business.execute("DELETE FROM messages WHERE conversation_id=UUID_TO_BIN(?) AND seq>? AND client_msg_id LIKE 'scan-%'",
            [sourceConv,sample.stored.seq]);
          await business.execute('UPDATE conversations SET seq=? WHERE conversation_id=UUID_TO_BIN(?)',[sample.stored.seq,sourceConv]);
          await guardTest.test('inline animation stays behind the message guard including quoted covers and media access',async()=>{
            const accountKey = randomBytes(256);
            await store.saveDeviceKey({accountId:fwdB,deviceId:other,authKey:accountKey});
            deviceKeys.set(fwdB,accountKey);
            stickers = new ChatStickers(business,store,router,fixtureLimiter(),key);
            try {
              const installed = await openUpload<StickerDirectory>(await postJson(EP.stickers.packs,
                {action:'install',pack:'smileys-people'},fwdB),fwdB);
              const item = installed.packs.find(p=>p.id==='smileys-people')!.featured[1]!;
              const animation = await openUpload<ImageAttachment>(await postJson(EP.stickers.materialize(item.id),
                {conversation_id:sourceConv},fwdB),fwdB);
              const send = {conversationId:sourceConv,senderAccountId:fwdB,senderDeviceId:other,chatType:'cloud' as const,now:Date.now()};
              const message = await store.append({...send,body:'你好'+item.lottie.alt+'世界',clientMsgId:'pack-guard',
                inlineMedia:[{offset:2,media_id:animation.id}]});
              const seq = message.stored.seq;
              const covers = [{id:animation.id,offset:2,alt:item.lottie.alt,outline:item.outline}];
              assert.deepEqual((await store.conversationFor(fwdB,sourceConv))?.last_message?.covers,covers);
              const quote = await store.append({...send,body:'引用',clientMsgId:'pack-quote',replySeq:seq});
              assert.deepEqual((await store.projectedContent(quote.stored,other)).reply_to?.covers,covers);
              const session = sessions.verifyAccess(credentials.get(fwdB)!.token)!.sessionId;
              const execute = (input:unknown)=>plugins.command(fwdB,other,input,'','closechat.veil',session);
              const secret = randomUUID();
              await execute({action:'setup',secret});
              const target = {conversation:sourceConv,seqs:[seq]};
              await execute({...target,action:'lock'});
              assert.deepEqual(await store.projectedContent(message.stored,other),{text:'',protected_by:'closechat.veil'});
              assert.deepEqual((await store.projectedContent(quote.stored,other)).reply_to,{
                reply_to_msg_id:seq,sender_account_id:fwdB,quote_text:'',protected_by:'closechat.veil'});
              const preview = EP.media.download(animation.id,'preview');
              assert.equal((await request(preview,fwdB)).status,404);
              const shown = await execute({...target,action:'reveal',secret,display:true});
              assert.deepEqual(shown.display?.rows,[{seq,content:message.stored.content}]);
              const ticket = shown.display!.ticket;
              for (const variant of ['original','preview'] as const) {
                const t = await openUpload<ImageDownloadTicket>(await request(EP.media.download(animation.id,variant),fwdB,undefined,ticket),fwdB);
                const bytes = await decodeImage(await request(EP.media.object(animation.id,variant),fwdB,undefined,ticket),t);
                if (variant === 'original') assert.equal(JSON.parse(gunzipSync(bytes).toString()).fr,60);
                else assert.equal((await sharp(bytes).metadata()).format,'webp');
              }
              await execute({action:'closeDisplay',ticket});
              assert.equal((await request(preview,fwdB,undefined,ticket)).status,404);
              await execute({...target,action:'release',secret});
              assert.deepEqual((await store.projectedContent(quote.stored,other)).reply_to?.covers,covers);
            } finally {
              await stickers.close();
              stickers = undefined;
            }
          });
        });
        await forwardTest.test('private object bucket stages writes, checks account, mutation, quota and rollback',async()=>{
          const admin=new PluginRegistry(business,packageStore);
          const audit=new AuditStore(business,pools[2]!);
          const id='fixture.objects';
          const program='var CloseChatExtension={command:function(name,input,state,host){var output=host.objects.request(input);if(name==="fail")throw Error("fixture");return {output:output}}};';
          const bundle=parseBundle({id,name:'对象夹具',author:'Fixture',description:'对象桶',version:'1.0.0',apiVersion:1,
            readme:'# Bucket',engines:{server:'^1.0.0'},platforms:[],requires:[],optional:[],
            permissions:['message.validate.v1','server.command.v1','storage.schema.v1','storage.objects.v1','server.rpc.provide.v1'],
            server:{program,provides:[{service:'objects.v1',version:'1.0.0',command:'write'}],commands:['read','write','fail'].map(name=>({name,label:name,mutates:name!=='read'}))},
            storage:{buckets:[{name:'files',quotaBytes:70000,maxObjectBytes:70000}]}});
          const installed=await admin.change({id,revision:(await admin.read()).revision,action:'install',bundle,enabled:true,
            policy:'optional',reason:''},fwdA,audit);
          const run=(input:object,command='read',account=fwdA)=>store.plugins.runCommand(account,credentials.get(account)!.deviceId,
            id,command,{bucket:'files',...input}) as Promise<any>;
          try{
            await assert.rejects(run({op:'list'}),/plugin_storage_missing/);
            const plan=await planPluginStorage(business,[bundle]);
            assert.ok(plan.plan.actions.some(action=>action.table.endsWith('__cc_buckets')));
            await applyPluginStorage(business,[bundle],plan.digest);
            const write={op:'write',key:'a',data:Buffer.alloc(5000,3).toString('base64'),offset:0,final:false};
            await assert.rejects(run(write),/plugin_invalid/);
            await assert.rejects(run({...write,key:'../x'},'write'),/plugin_input/);
            await assert.rejects(run({...write,bucket:'private'},'write'),/plugin_invalid/);
            const discarded=await run(write,'write');
            assert.deepEqual(await run({op:'pending'}),{key:write.key,...discarded});
            assert.equal(await run({op:'abort',upload:discarded.upload},'write'),true);
            assert.equal(await run({op:'pending'}),null);
            let part=await run(write,'write');
            await assert.rejects(run(write,'write'),/plugin_stale/);
            for(let i=1;i<13;i++)part=await run({...write,...part},'write');
            assert.deepEqual(await run({op:'list'}),[]);
            await assert.rejects(run({...write,...part,upload:randomUUID()},'write'),/plugin_stale/);
            const info=await run({...write,...part,final:true},'write');
            assert.equal(info.size,70000);
            const consumer=parseBundle({id:'fixture.consumer',version:'1.0.0',apiVersion:1,name:'消费方',author:'Fixture',
              description:'桶服务测试',readme:'# Consumer',engines:{server:'^1.0.0'},platforms:[],requires:[id],optional:[],
              permissions:['message.validate.v1','server.command.v1','server.rpc.v1'],
              server:{uses:[{plugin:id,service:'objects.v1',version:'^1.0.0'}],
                program:'var CloseChatExtension={command:function(name,input,state,host){var output=host.rpc.call("fixture.objects","objects.v1",input);if(name==="fail")throw Error("fixture");return {output:output}}};',
                commands:['read','write','fail'].map(name=>({name,label:name,mutates:name!=='read'}))}});
            const service=await admin.change({id:consumer.id,revision:installed.revision,action:'install',bundle:consumer,
              enabled:true,policy:'optional',reason:''},fwdA,audit);
            const rpc=(input:object,command='read')=>store.plugins.runCommand(fwdA,credentials.get(fwdA)!.deviceId,consumer.id,command,
              {bucket:'files',...input}) as Promise<any>;
            try{
              assert.deepEqual(await rpc({op:'list'}),[]);
              await assert.rejects(rpc({...write,final:true}),/plugin_invalid/);
              await assert.rejects(rpc({...write,final:true},'fail'),/plugin_execution/);
              assert.deepEqual(await rpc({op:'list'}),[]);
              const other=await rpc({...write,final:true},'write');
              assert.deepEqual(await rpc({op:'list'}),[other]);
              assert.deepEqual(await run({op:'list'}),[info]);
              await rpc({op:'delete',key:'a',version:other.version},'write');
            }finally{
              await admin.change({id:consumer.id,revision:service.revision,action:'remove',enabled:false,policy:'optional',reason:''},fwdA,audit);
            }
            assert.deepEqual(await run({op:'list'},'read',fwdB),[]);
            const read={op:'read',key:'a',offset:65536,version:info.version};
            const cross=await run({...read,offset:62000});
            assert.equal(cross.done,true);
            assert.deepEqual(Buffer.from(cross.data,'base64'),Buffer.alloc(8000,3));
            await assert.rejects(run(read,'read',fwdB),/plugin_stale/);
            assert.deepEqual(Buffer.from((await run(read)).data,'base64'),Buffer.alloc(4464,3));
            await assert.rejects(run({...write,key:'b',final:true},'write'),/plugin_limit/);
            await assert.rejects(run({...write,final:true},'fail'),/plugin_execution/);
            assert.deepEqual(await run({op:'list'}),[info]);
            assert.equal(await run({op:'delete',key:'a',version:info.version},'write'),true);
            await assert.rejects(run(read),/plugin_stale/);
          }finally{
            await admin.change({id,revision:(await admin.read()).revision,action:'remove',enabled:false,policy:'optional',reason:''},fwdA,audit);
          }
        });
        await forwardTest.test('generic server command stores isolated account state and declared storage schema applies additively', async () => {
          const admin = new PluginRegistry(business,packageStore);
          const audit = new AuditStore(business, pools[2]!);
          const current = await admin.read();
          const id = 'fixture.state';
          const program = 'var CloseChatExtension={activate:function(){return true},command:function(name,input,state){if(name!=="bump")throw Error("bad");var total=(state&&typeof state.total==="number"?state.total:0)+1;return {output:{total:total,text:input&&typeof input.text==="string"?input.text:""},state:{total:total}}}};';
          const bundle: Bundle = parseBundle({ id, name:'状态夹具', author:'Fixture', description:'按账号保存命令状态', version:'1.0.0',
            apiVersion:1, readme:'# 状态夹具', engines:{server:'^1.0.0'}, platforms:[], requires:[], optional:[],
            permissions:['message.validate.v1','server.command.v1','storage.kv.v1'],
            server:{program,commands:[{name:'bump',label:'累加',mutates:true}]}, storage:{kv:true} });
          const installed = await admin.change({ id, revision:current.revision, action:'install', bundle, enabled:true,
            policy:'optional', reason:'' }, fwdA, audit);
          const packageDirectory = join(pluginStoreDirectory, 'store', id, bundle.version);
          try {
            const [catalogRows] = await business.query('SELECT catalog FROM plugin_registry WHERE slot=1');
            const rawCatalog = (catalogRows as Array<{ catalog: unknown }>)[0]!.catalog;
            const saved = (typeof rawCatalog === 'string' ? JSON.parse(rawCatalog) : rawCatalog) as Array<{ bundle: { id: string; server?: { program?: string } } }>;
            assert.equal(saved.find(item => item.bundle.id === id)?.bundle.server?.program, undefined);
            assert.ok(existsSync(join(packageDirectory, 'closechat.plugin.ccplug')));
            assert.deepEqual(packageStore.read(id, bundle.version), bundle);
            const deviceA = credentials.get(fwdA)!.deviceId;
            const deviceB = credentials.get(fwdB)!.deviceId;
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, id, 'bump', {text:'a'}), {total:1,text:'a'});
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, id, 'bump', {text:'b'}), {total:2,text:'b'});
            assert.deepEqual(await store.plugins.runCommand(fwdB, deviceB, id, 'bump', {}), {total:1,text:''});
            await assert.rejects(store.plugins.runCommand(fwdA, deviceA, id, 'bump', {text:'x'.repeat(9000)}), /plugin_input/);
            await assert.rejects(store.plugins.runCommand(fwdA, deviceA, id, 'other', {}), /plugin_invalid/);
            const [stored] = await business.query('SELECT BIN_TO_UUID(account_id) account_id, bytes, revision FROM plugin_storage WHERE plugin_id=?', [id]);
            const stateRows = stored as Array<{account_id:string;bytes:number;revision:number}>;
            assert.equal(stateRows.length, 2);
            assert.deepEqual(stateRows.find(row => row.account_id === fwdA), {account_id:fwdA,bytes:11,revision:2});
            assert.deepEqual(stateRows.find(row => row.account_id === fwdB), {account_id:fwdB,bytes:11,revision:1});
          } finally {
            await admin.change({ id, revision:installed.revision, action:'remove', enabled:false, policy:'optional', reason:'' }, fwdA, audit);
          }
          assert.equal(existsSync(packageDirectory), false);

          const tableId = 'fixture.commandtables';
          const tableProgram = 'var CloseChatExtension={activate:function(){return true},command:function(name,input,state,host){'
            + 'if(name==="add"){var r=host.tables.insert({table:"notes",rows:[{id:input.id,body:input.body}]});host.log("info","note added");return {output:r}}'
            + 'if(name==="list")return {output:host.tables.query({table:"notes"})};'
            + 'if(name==="replace")return {output:host.tables.update({table:"notes",where:[{column:"id",op:"eq",value:input.id}],values:{body:input.body}})};'
            + 'if(name==="remove")return {output:host.tables.delete({table:"notes",where:[{column:"id",op:"eq",value:input.id}]})};'
            + 'if(name==="sneak")return {output:host.tables.insert({table:"notes",rows:[{id:"x",body:"x"}]})};'
            + 'if(name==="evil")return {output:host.tables.query({table:"passwords"})};'
            + 'throw Error("unknown_command")}};';
          const tableBundle: Bundle = parseBundle({ id:tableId, name:'数据表夹具', author:'Fixture', description:'使用声明式插件数据表',
            version:'1.0.0', apiVersion:1, readme:'# 数据表夹具', engines:{server:'^1.0.0'}, platforms:[], requires:[], optional:[],
            permissions:['message.validate.v1','server.command.v1','storage.schema.v1','storage.data.v1'],
            server:{program:tableProgram,commands:[
              {name:'add',label:'添加',mutates:true},{name:'list',label:'列出'},{name:'replace',label:'修改',mutates:true},
              {name:'remove',label:'删除',mutates:true},{name:'sneak',label:'越权写入'},{name:'evil',label:'越权读取'}]},
            storage:{data:true,tables:[{name:'notes',columns:[{name:'id',type:'string',nullable:false},{name:'body',type:'text',nullable:true}],
              primary:['id']}]} });
          const beforeTable = await admin.read();
          const installedTable = await admin.change({ id:tableId, revision:beforeTable.revision, action:'install', bundle:tableBundle,
            enabled:true, policy:'optional', reason:'' }, fwdA, audit);
          try {
            const deviceA = credentials.get(fwdA)!.deviceId;
            const deviceB = credentials.get(fwdB)!.deviceId;
            await assert.rejects(store.plugins.runCommand(fwdA, deviceA, tableId, 'list', {}), /plugin_storage_missing/);
            const allBundles = (await admin.read()).items.map(item => item.bundle);
            const tablePlan = await planPluginStorage(business, allBundles);
            assert.ok(tablePlan.plan.actions.some(action => action.table === 'plugin_fixture_commandtables__notes'));
            const tablePlanSql = tablePlan.plan.actions.find(action => action.table === 'plugin_fixture_commandtables__notes')!.sql;
            assert.match(tablePlanSql, /PRIMARY KEY \(plugin_account_id, id\)/);
            await applyPluginStorage(business, allBundles, tablePlan.digest);
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, tableId, 'add', {id:'one',body:'第一条'}), {inserted:1});
            assert.deepEqual(await store.plugins.runCommand(fwdB, deviceB, tableId, 'add', {id:'one',body:'另一账号'}), {inserted:1});
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, tableId, 'list', {}), [{id:'one',body:'第一条'}]);
            assert.deepEqual(await store.plugins.runCommand(fwdB, deviceB, tableId, 'list', {}), [{id:'one',body:'另一账号'}]);
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, tableId, 'replace', {id:'one',body:'已修改'}), {updated:1});
            assert.deepEqual(await store.plugins.runCommand(fwdB, deviceB, tableId, 'list', {}), [{id:'one',body:'另一账号'}]);
            await assert.rejects(store.plugins.runCommand(fwdA, deviceA, tableId, 'add', {id:'one',body:'冲突'}), /plugin_duplicate/);
            await assert.rejects(store.plugins.runCommand(fwdA, deviceA, tableId, 'sneak', {}), /plugin_invalid/);
            await assert.rejects(store.plugins.runCommand(fwdA, deviceA, tableId, 'evil', {}), /plugin_invalid/);
            assert.ok((await store.plugins.recentLogs()).some(entry => entry.source === tableId && entry.message === 'note added'));
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, tableId, 'remove', {id:'one'}), {deleted:1});
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, tableId, 'list', {}), []);
          } finally {
            await admin.change({ id:tableId, revision:installedTable.revision, action:'remove', enabled:false, policy:'optional', reason:'' }, fwdA, audit);
          }

          const hookId = 'fixture.hooks';
          const hookProgram = 'var CloseChatExtension={activate:function(){return true},'
            + 'beforeSend:function(facts,host){if(facts.text.indexOf("拦截")>=0)return {allow:false};host.log("info","before hook");return {text:facts.text+"（钩子）"}}, '
            + 'afterSend:function(facts,host){host.log("info","after hook "+facts.seq);if(facts.text.indexOf("坏观察")>=0)throw new Error("observer")}};';
          const hookBundle: Bundle = parseBundle({ id:hookId, name:'钩子夹具', author:'Fixture', description:'消息发送前后钩子',
            version:'1.0.0', apiVersion:1, readme:'# 钩子夹具', engines:{server:'^1.0.0'}, platforms:[], requires:[], optional:[],
            permissions:['message.validate.v1','message.before_send.v1','message.after_send.v1'],
            server:{program:hookProgram,hooks:['message.beforeSend','message.afterSend']} });
          const beforeHooks = await admin.read();
          const installedHooks = await admin.change({ id:hookId, revision:beforeHooks.revision, action:'install', bundle:hookBundle,
            enabled:true, policy:'optional', reason:'' }, fwdA, audit);
          try {
            const appended = await store.append({ senderAccountId:fwdA, senderDeviceId:credentials.get(fwdA)!.deviceId,
              conversationId:sourceConv, clientMsgId:'hook-rewrite', chatType:'cloud', body:'原消息', now:Date.now() });
            assert.equal(appended.stored.content?.text,'原消息（钩子）');
            assert.ok((await store.plugins.recentLogs()).some(entry => entry.source === hookId && entry.message === 'after hook ' + appended.stored.seq));
            const seqBefore = (await store.conversationFor(fwdA, sourceConv))?.last_seq;
            await assert.rejects(store.append({ senderAccountId:fwdA, senderDeviceId:credentials.get(fwdA)!.deviceId,
              conversationId:sourceConv, clientMsgId:'hook-block', chatType:'cloud', body:'需要拦截', now:Date.now() }), /plugin_limit/);
            assert.equal((await store.conversationFor(fwdA, sourceConv))?.last_seq, seqBefore);
            const observed = await store.append({ senderAccountId:fwdA, senderDeviceId:credentials.get(fwdA)!.deviceId,
              conversationId:sourceConv, clientMsgId:'hook-observer', chatType:'cloud', body:'坏观察', now:Date.now() });
            assert.equal(observed.stored.content?.text,'坏观察（钩子）');
            const observedLogs=(await store.plugins.recentLogs()).filter(entry=>entry.source===hookId);
            const failure=observedLogs.find(entry=>entry.level==='error'&&/^消息发送后钩子运行失败 · #[a-f0-9-]{12}$/.test(entry.message));
            assert.ok(failure);
            const traceId=failure.message.slice(-13);
            assert.ok(observedLogs.some(entry=>entry.level==='error'&&entry.message.startsWith(traceId+' · v1.0.0 · 1 at afterSend (server.js:1:')));
            assert.ok(!observedLogs.some(entry=>entry.message.includes('坏观察')||entry.message.includes('observer')));
            assert.ok(!observedLogs.some(entry=>entry.message==='after hook '+observed.stored.seq));
          } finally {
            await admin.change({ id:hookId, revision:installedHooks.revision, action:'remove', enabled:false, policy:'optional', reason:'' }, fwdA, audit);
          }

          const schemaId = 'fixture.notes';
          const schemaBundle: Bundle = parseBundle({ id:schemaId, name:'结构夹具', author:'Fixture', description:'声明插件数据表',
            version:'1.0.0', apiVersion:1, readme:'# 结构夹具', engines:{server:'^1.0.0'}, platforms:[], requires:[], optional:[],
            permissions:['message.limit.v1','storage.schema.v1'], server:{maxLength:4096},
            storage:{tables:[{name:'notes',columns:[{name:'id',type:'string',nullable:false},{name:'body',type:'text',nullable:true}],primary:['id']}]} });
          const beforeSchema = await admin.read();
          const installedSchema = await admin.change({ id:schemaId, revision:beforeSchema.revision, action:'install', bundle:schemaBundle,
            enabled:true, policy:'optional', reason:'' }, fwdA, audit);
          try {
            const bundles = (await admin.read()).items.map(item => item.bundle);
            const planned = await planPluginStorage(business, bundles);
            assert.ok(planned.plan.actions.some(action => action.table === 'plugin_fixture_notes__notes'));
            const applied = await applyPluginStorage(business, bundles, planned.digest);
            assert.ok(applied.applied >= 1);
            const verified = await planPluginStorage(business, bundles);
            assert.equal(verified.plan.actions.length, 0);
            assert.equal(verified.plan.blockers.length, 0);
            const [migrated] = await business.query('SELECT digest FROM plugin_migrations WHERE plugin_id=?', [schemaId]);
            assert.equal((migrated as unknown[]).length, 1);
            await assert.rejects(applyPluginStorage(business, bundles, planned.digest), /plugin_schema_stale/);
          } finally {
            await admin.change({ id:schemaId, revision:installedSchema.revision, action:'remove', enabled:false, policy:'optional', reason:'' }, fwdA, audit);
          }
        });
        await forwardTest.test('server plugins serve declared HTTP routes and scheduled tasks with global tables', async () => {
          const extAdmin = new PluginRegistry(business, packageStore);
          const extAudit = new AuditStore(business, pools[2]!);
          const id = 'fixture.extensions';
          const program = 'var CloseChatExtension={activate:function(){return true},command:function(name,input,state,host){'
            + 'if(name==="echo")return {output:{status:200,body:{method:input.method,path:input.path,query:input.query,body:input.body}}};'
            + 'if(name==="tick")return {output:host.tables.insert({table:"events",rows:[{id:"task-1",at:input.scheduledAt}]})};'
            + 'if(name==="list")return {output:host.tables.query({table:"events"})};'
            + 'throw Error("bad")}};';
          const bundle: Bundle = parseBundle({ id, name:'服务端扩展夹具', author:'Fixture', description:'声明 HTTP 路由、定时任务与全局表',
            version:'1.0.0', apiVersion:1, readme:'# 服务端扩展夹具', engines:{server:'^1.0.0'}, platforms:[], requires:[], optional:[],
            permissions:['message.validate.v1','server.command.v1','http.route.v1','http.public.v1','server.task.v1','storage.schema.v1','storage.data.v1'],
            server:{ program, commands:[{name:'echo',label:'回显'},{name:'tick',label:'周期写入',mutates:true},{name:'list',label:'列出'}],
              routes:[{method:'POST',path:'hooks/echo',auth:'public',command:'echo'},
                {method:'GET',path:'me/status',auth:'account',command:'echo'}],
              tasks:[{name:'tick',every:60,command:'tick'}] },
            storage:{ data:true, tables:[{name:'events',scope:'global',columns:[{name:'id',type:'string',nullable:false},{name:'at',type:'timestamp',nullable:false}],primary:['id']}] } });
          const installed = await extAdmin.change({ id, revision:(await extAdmin.read()).revision, action:'install', bundle, enabled:true,
            policy:'optional', reason:'' }, fwdA, extAudit);
          try {
            const bundles = (await extAdmin.read()).items.map(item => item.bundle);
            const plan = await planPluginStorage(business, bundles);
            await applyPluginStorage(business, bundles, plan.digest);
            const routed = await store.plugins.serveRoute(id, 'POST', 'hooks/echo', { query:{x:'1'}, body:{hello:'world'} }, null, async () => true);
            assert.deepEqual(routed, { status:200, contentType:'application/json', body:{ method:'POST', path:'hooks/echo', query:{x:'1'}, body:{hello:'world'} } });
            await assert.rejects(store.plugins.serveRoute(id, 'GET', 'me/status', { query:{}, body:null }, null, async () => true), /auth_required/);
            const deviceA = credentials.get(fwdA)!.deviceId;
            const accountRoute = await store.plugins.serveRoute(id, 'GET', 'me/status', { query:{}, body:null },
              { account:fwdA, device:deviceA }, async () => true);
            assert.equal((accountRoute?.body as { method?: string } | undefined)?.method, 'GET');
            await assert.rejects(store.plugins.serveRoute(id, 'POST', 'hooks/echo', { query:{}, body:{} }, null, async () => false), /rate_limited/);
            assert.equal(await store.plugins.serveRoute(id, 'GET', 'missing', { query:{}, body:null }, null, async () => true), null);
            const controller=new AbortController();
            controller.abort();
            await assert.rejects(store.plugins.runTask(id,'tick',123456,controller.signal),/plugin_disabled/);
            const locker=await business.getConnection();
            const lock='cc.task.'+(await pluginDigest([id,'tick'])).slice(0,48);
            try{
              await locker.execute('SELECT GET_LOCK(?,0)',[lock]);
              await assert.rejects(store.plugins.runTask(id,'tick',123456),/plugin_task_busy/);
            }finally{
              await locker.execute('SELECT RELEASE_LOCK(?)',[lock]);
              locker.release();
            }
            await store.plugins.runTask(id, 'tick', 123456);
            assert.deepEqual(await store.plugins.runCommand(fwdA, deviceA, id, 'list', {}), [{ id:'task-1', at:123456 }]);
            const [auditRows] = await business.query("SELECT BIN_TO_UUID(actor_id) actor, metadata FROM audit_outbox WHERE action='plugin.access'");
            assert.ok((auditRows as Array<{actor:string|null;metadata:unknown}>).some(row => row.actor === null
              && (typeof row.metadata === 'string' ? row.metadata : JSON.stringify(row.metadata)).includes('task:tick')));
          } finally {
            await extAdmin.change({ id, revision:installed.revision, action:'remove', enabled:false, policy:'optional', reason:'' }, fwdA, extAudit);
          }
        });
        const deletedAt = Date.now();
        await store.deleteMessages({ conversationId: sourceConv, accountId: fwdA, seqs: [srcMessage.stored.seq], now: deletedAt });
        assert.equal((await store.history(sourceConv, { ...resolveHistoryQuery({}), viewerId: fwdA })).some(row => row.seq === srcMessage.stored.seq), false);
        assert.ok((await store.history(sourceConv, { ...resolveHistoryQuery({}), viewerId: fwdB })).some(row => row.seq === srcMessage.stored.seq), 'deleting for myself never hides the peer history');
        assert.ok(await store.forwardGroup(fwdA, targetConv, groupId!), 'source deletion must not remove the forwarded snapshot or its media');
        assert.equal((await cloudFiles(business, fwdA, { scope: 'sent' })).used, before.used, 'deleted source does not release quota while the forwarded reference remains');
        assert.ok((await store.trash(fwdA, 20)).some(entry => entry.message.seq === srcMessage.stored.seq));
        const filterTarget = await store.append({ conversationId: targetConv, senderAccountId: fwdA, senderDeviceId: credentials.get(fwdA)!.deviceId,
          clientMsgId: 'trash-filter-target', chatType: 'cloud', body: '回收站筛选测试', now: Date.now() });
        await store.deleteMessages({ conversationId: targetConv, accountId: fwdA, seqs: [filterTarget.stored.seq], now: deletedAt + 1000 });
        assert.deepEqual((await store.trash(fwdA, 20, undefined, { conversationId: sourceConv })).map(entry => entry.message.seq), [srcMessage.stored.seq]);
        assert.equal((await store.trash(fwdA, 20, undefined, { since: deletedAt + 500 })).some(entry => entry.message.seq === filterTarget.stored.seq), true);
        assert.equal((await store.trash(fwdA, 20, undefined, { since: deletedAt + 500 })).some(entry => entry.message.seq === srcMessage.stored.seq), false);
        assert.equal((await store.trash(fwdA, 20, undefined, { until: deletedAt + 500 })).some(entry => entry.message.seq === filterTarget.stored.seq), false);
        assert.equal((await store.trash(fwdB, 20)).some(entry => entry.message.seq === srcMessage.stored.seq), false, 'peer trash is not populated by my delete');
        await store.restoreMessages({ conversationId: sourceConv, accountId: fwdB, seqs: [srcMessage.stored.seq] });
        assert.equal((await store.history(sourceConv, { ...resolveHistoryQuery({}), viewerId: fwdA })).some(row => row.seq === srcMessage.stored.seq), false, 'peer restore cannot change my visibility');
        await store.restoreMessages({ conversationId: sourceConv, accountId: fwdA, seqs: [srcMessage.stored.seq] });
        assert.ok((await store.history(sourceConv, { ...resolveHistoryQuery({}), viewerId: fwdA })).some(row => row.seq === srcMessage.stored.seq));
      });
      if (process.env.CLOSECHAT_TEST_BROWSER === '1') {
        // Only the mobile peer opts in. The opposite direction must stay private.
        await business.execute('UPDATE users SET shares_presence=(account_id=UUID_TO_BIN(?)) WHERE account_id IN (UUID_TO_BIN(?), UUID_TO_BIN(?))', [peer, owner, peer]);
        const browserBudget = fixtureLimiter();
        const catalog=catalogBus(redis,'browser:'+randomUUID()+':');
        const formAdmin = new PluginRegistry(business,packageStore,catalog.notify);
        const formAudit = new AuditStore(business, pools[2]!);
        const formProgram = 'var CloseChatExtension={activate:function(){return true},command:function(name,input,state,host){'
          + 'if(name==="load"&&input.secret){function crashServer(data){throw Error(data.secret)}crashServer(input)}'
          + 'if(name==="load")return {output:{text:"预填文字",count:2,enabled:true,mode:"b"}};'
          + 'if(name==="save"){host.log("info","form saved");return {output:"已保存 "+input.values.text+" 模式 "+input.values.mode+" 启用 "+input.values.enabled+" 数量 "+input.values.count}}'
          + 'throw Error("bad")}};';
        const formBundle = parseBundle({ id:'fixture.formui', version:'1.0.0', apiVersion:1, name:'插件表单', author:'Fixture',
          description:'声明式设置表单夹具', readme:'# 插件表单\n\n使用宿主渲染的设置表单。',
          engines:{client:'^1.0.0',server:'^1.0.0'}, platforms:['web'], requires:[], optional:[],
          permissions:['settings.page.v1','message.validate.v1','server.command.v1'],
          server:{program:formProgram,commands:[{name:'load',label:'读取'},{name:'save',label:'保存',mutates:true}]},
          client:{program:'var CloseChatExtension={activate:function(){return {page:"双端工具"}},run:function crashDual(input){throw Error(input)}};',page:'双端工具',slots:['settings.page'],
            forms:[{id:'settings',title:'表单设置',description:'填写后保存。',action:'save',load:'load',submitLabel:'保存表单',fields:[
              {name:'text',label:'文字',type:'text',required:true,maxLength:80},{name:'count',label:'数量',type:'number'},
              {name:'enabled',label:'启用',type:'boolean'},{name:'mode',label:'模式',type:'select',options:[{value:'a',label:'甲'},{value:'b',label:'乙'}]}]}]} });
        await formAdmin.change({ id:'fixture.formui', revision:(await formAdmin.read()).revision, action:'install',
          bundle:formBundle, enabled:true, policy:'recommended', reason:'' }, owner, formAudit);
        const hostedId='fixture.hosted';
        const publishHosted=async(upgrade:boolean)=>{
          const client=parseBundle({id:hostedId,version:upgrade?'1.1.0':'1.0.0',apiVersion:1,name:'托管界面',author:'Fixture',
            description:'验证按需分发与增权审批',readme:'# 客户端',engines:{client:'^1.0.0'},platforms:['web'],requires:[],optional:[],
            permissions:upgrade?['settings.page.v1','ui.shortcut.v1']:['settings.page.v1'],
            client:{slots:upgrade?['settings.page','chat.toolbar']:['settings.page'],page:'测试页面',
              program:'var CloseChatExtension={activate:function(){return {page:"测试页面"}},run:function(){return ""}};'}});
          await formAdmin.change({id:hostedId,revision:(await formAdmin.read()).revision,action:'install',bundle:client,
            policy:'optional',reason:'',enabled:true,distribution:{automatic:false,defaultEnabled:false,prompt:0}},owner,formAudit,randomUUID(),{digest:packageDigest(client)});
        };
        try {
          await publishHosted(false);
          const pendingRegistry=await formAdmin.read();
          const upgradeCheck={id:hostedId,revision:pendingRegistry.revision,action:'install' as const,
            bundle:{...pendingRegistry.items.find(i=>i.bundle.id===hostedId)!.bundle,version:'1.0.1'},
            policy:'optional' as const,reason:'',enabled:true};
          await assert.rejects(formAdmin.change(upgradeCheck,owner,formAudit,randomUUID(),{digest:undefined}),/plugin_review/);
          await assert.rejects(formAdmin.change(upgradeCheck,owner,formAudit,randomUUID(),{digest:'0'.repeat(64)}),/plugin_review/);
          assert.equal((await formAdmin.read()).revision,pendingRegistry.revision);
          const traceSecret=randomUUID();
          await assert.rejects(store.plugins.runCommand(owner,credentials.get(owner)!.deviceId,'fixture.formui','load',{secret:traceSecret}));
          const [records]=await business.query("SELECT message FROM plugin_logs WHERE source='fixture.formui'");
          assert.match(JSON.stringify(records),/at crashServer \(server\.js:1:/);
          assert.ok(!JSON.stringify(records).includes(traceSecret));
          assert.ok((await store.plugins.publicCatalog()).items.some(item => item.bundle.id === 'fixture.formui'));
          await mediaTest.test('browser keeps geometry stable and locates a quote across 68 pages', { timeout: 360_000 }, browserTest =>
            verifyChatBrowser(browserTest, { catalog, presence: new RedisPresence(redis, 'browser:' + randomUUID() + ':'), upgradeHosted:async(reprompt=false)=>{
                if(!reprompt)return publishHosted(true);
                await formAdmin.change({id:hostedId,revision:(await formAdmin.read()).revision,action:'configure',
                  policy:'recommended',reason:'',enabled:true,distribution:{automatic:true,defaultEnabled:true,prompt:1}},owner,formAudit);
              },pool: business, store, sessions, limiter: browserBudget, conversationId, image: source,
              media: new ChatImages(business, store, router, browserBudget, key),
              stickers: new ChatStickers(business, store, router, browserBudget, key),
              users: [{ name: winner.username, id: owner, deviceId: credentials.get(owner)!.deviceId },
                { name: 'peer-' + suffix, id: peer, deviceId: credentials.get(peer)!.deviceId },
                { name: 'other-' + suffix, id: outsider, deviceId: credentials.get(outsider)!.deviceId }],
            }));
        } finally {
          const snapshot=await formAdmin.read();
          if(snapshot.items.some(i=>i.bundle.id===hostedId))await formAdmin.change({id:hostedId,revision:snapshot.revision,action:'remove',
            enabled:false,policy:'optional',reason:''},owner,formAudit);
          await formAdmin.change({ id:'fixture.formui', revision:(await formAdmin.read()).revision, action:'remove', enabled:false, policy:'recommended', reason:'' }, owner, formAudit);
        }
      }
    });
    redis.disconnect();
    assert.equal((await send()).status, 503);
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
  }
});
