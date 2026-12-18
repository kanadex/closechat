import assert from 'node:assert/strict';
import { claimExpired, cloudFiles } from '../src/media/cloud.ts';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createPool } from 'mysql2/promise';
import { runSchemaCommand } from '../src/schema-cli.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatApi } from '../src/http.ts';
import { EP } from '@closechat/shared/endpoints';
import { createAdmissionRedis, AdmissionLimiter } from '../src/rate-limit.ts';
import { createCredentialVerifier, registerAccount } from '../src/registration.ts';
import { ChatImages } from '../src/media/images.ts';
import { LocalMediaStore, MediaStorage, S3MediaStore, multipartThreshold } from '../src/media/storage.ts';
import { ChatSessions } from '../src/session.ts';
import { AuditStore } from '../src/admin/audit-store.ts';
import { PluginRegistry } from '../src/plugins/loader.ts';
import { PluginPackageStore,loadDistribution } from '../src/plugins/store.ts';
import { applyPluginStorage, planPluginStorage } from '../src/plugins/schema.ts';
import { parseBundle, type Bundle } from '../../plugin-loader/registry.ts';
import { MySqlChatStore } from '../src/mysql-store.ts';
import { openConversation } from '../src/social.ts';
import { readHistoryWindow, resolveHistoryQuery } from '@closechat/shared/chat-store';
import { openMessage } from '@closechat/shared/crypto';
import { decodePlaintext } from '@closechat/shared/crypto';
import type { ImageAttachment, ImageDownloadTicket } from '@closechat/shared/protocol';
import sharp from 'sharp';
import { verifyChatBrowser } from './chat.browser-fixture.ts';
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
  const pools = targets.map(([url]) => createPool({
    host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), database: url.pathname.slice(1), connectionLimit: 8,
    waitForConnections: true, queueLimit: 16, multipleStatements: false, timezone: 'Z',
    // 夹具固定在回环上，MySQL 8 的 caching_sha2_password 需要取公钥才能完成无 TLS 认证。
    allowPublicKeyRetrieval: true,
  }));
  const redisAddress = process.env.CLOSECHAT_TEST_REDIS_URL!;
  if (!/^redis:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/15$/.test(redisAddress)) throw new Error('Redis fixture must use loopback database 15');
  const redis = createAdmissionRedis(redisAddress);
  t.after(() => redis.disconnect());
  await redis.connect();
  const limiter = new AdmissionLimiter(redis, Buffer.alloc(32, 21).toString('base64url'), 'schema-test:' + randomUUID() + ':');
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
    await apply();
    assert.match(await apply(), /applied=0 /);
    const business = pools[0]!;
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
    assert.equal(await (await createCredentialVerifier(business))(winner.username, 'incorrect password'), null);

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
      const store = new MySqlChatStore(business, pools[1]!, key, key,packageStore);
      const sessions = new ChatSessions(key, Buffer.alloc(32, 34).toString('base64url'));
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

      const downloadKey = randomBytes(256);
      await store.saveDeviceKey({ accountId: peer, deviceId: credentials.get(peer)!.deviceId, authKey: downloadKey });
      const localStore = new LocalMediaStore(join(cwd, 'media-root'));
      const makeImages = (router: MediaStorage, mode?: 'direct' | 'relay') => new ChatImages(business, store, router, limiter, key, mode);
      let active = makeImages(new MediaStorage(localStore));
      const mediaServer = createChatApi({ pool: business, registrationLimiter: limiter,
        authenticate: async ctx => {
          const claims = sessions.verifyAccess(ctx.get('authorization').slice(7));
          return claims && await store.isSessionActive(claims.sessionId, claims.sub, claims.deviceId) ? claims : null;
        },
        media: (ctx, claims, path) => active.handle(ctx, claims, path),
      }).listen(0, '127.0.0.1');
      mediaTest.after(() => new Promise<void>(resolve => mediaServer.close(() => resolve())));
      await once(mediaServer, 'listening');
      const endpoint = mediaServer.address();
      assert.ok(endpoint && typeof endpoint === 'object');
      const request = (path: string, accountId?: string, body?: Buffer) => fetch('http://127.0.0.1:' + endpoint.port + path, {
        headers: { ...(accountId ? { authorization: 'Bearer ' + credentials.get(accountId)!.token } : {}), ...(body ? { 'content-type': 'application/octet-stream' } : {}) },
        signal: AbortSignal.timeout(10_000), ...(body ? { method: 'POST', body: new Uint8Array(body) } : {}),
      });
      async function downloadTicket(id: string, variant: 'preview' | 'original'): Promise<ImageDownloadTicket> {
        const response = await request(EP.media.download(id, variant), peer);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const { data } = await response.json() as { data: { ciphertext: string } };
        return JSON.parse(decodePlaintext(openMessage(downloadKey, Buffer.from(data.ciphertext, 'base64'), 'server-to-client')).payload.toString()) as ImageDownloadTicket;
      }
      async function decodeImage(response: Response, ticket: ImageDownloadTicket): Promise<Buffer> {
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
      const uploadPath = EP.media.upload(conversationId);
      const source = await sharp({ create: { width: 800, height: 100, channels: 3, background: '#112233' } }).png().toBuffer();
      assert.equal((await request(uploadPath, undefined, source)).status, 401);
      assert.equal((await request(uploadPath, outsider, source)).status, 404);
      assert.equal((await request(uploadPath, owner, Buffer.from('<svg/>'))).status, 422);
      const upload = async (background?: string) => {
        const input = background ? await sharp({ create: { width: 800, height: 100, channels: 3, background } }).png().toBuffer() : source;
        const response = await request(uploadPath, owner, input);
        assert.equal(response.status, 201);
        const data = (await response.json() as { data: ImageAttachment }).data;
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
      const asPeer = async (bytes: Buffer) => {
        const response = await request(uploadPath, peer, bytes);
        assert.equal(response.status, 201);
        return (await response.json() as { data: ImageAttachment }).data;
      };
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
        active = makeImages(firstRouter);
        // Lossless noise exercises multipart independently of the browser encoder's compression ratio.
        const width = 2000;
        const height = 1650;
        const large = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).webp({ lossless: true }).toBuffer();
        const small = await sharp(source).resize({ width: 512 }).webp().toBuffer();
        const originalSize = large.length + 29;
        assert.ok(originalSize > multipartThreshold && originalSize <= 10 * 1024 * 1024 + 29, 'fixture ciphertext length ' + originalSize);
        const postJson = (path: string, body: unknown) => fetch('http://127.0.0.1:' + endpoint.port + path, {
          method: 'POST', headers: { authorization: 'Bearer ' + credentials.get(owner)!.token, 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
        });
        const init = await postJson(EP.media.uploadInit(conversationId), { width, height, multipart: true,
          variants: { original: { size: originalSize }, preview: { size: small.length + 29 } } });
        assert.equal(init.status, 201);
        const ticket = (await init.json() as { data: ImageUploadTicket }).data;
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
        const completed = (await complete.json() as { data: ImageAttachment }).data;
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
        active = makeImages(new MediaStorage(localStore, next, [first]));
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

      const quote = await store.append({ conversationId, senderAccountId: peer, senderDeviceId: credentials.get(peer)!.deviceId,
        clientMsgId: 'reply', chatType: 'cloud', body: 'Received', replySeq: localMessage.stored.seq, now: Date.now() });
      await assert.rejects(store.recall({ conversationId, senderAccountId: peer, senderDeviceId: credentials.get(peer)!.deviceId,
        seq: localMessage.stored.seq, now: Date.now() }), /recall_forbidden/);
      const recall = { conversationId, senderAccountId: owner, senderDeviceId: credentials.get(owner)!.deviceId,
        seq: localMessage.stored.seq, now: Date.now() };
      const recalled = await Promise.all([store.recall(recall), store.recall(recall)]);
      assert.equal(recalled.filter(Boolean).length, 1);
      assert.equal((await request(preview, peer)).status, 404);
      assert.equal((await request(original, peer)).status, 404);
      assert.equal((await request(EP.media.download(localImage.id, 'preview'), peer)).status, 404);
      const page = await readHistoryWindow(store, conversationId, { ...resolveHistoryQuery({}), viewerId: peer }, recalled.find(Boolean)!.seq, quote.stored.seq);
      assert.ok(page?.messages.find(row => row.seq === quote.stored.seq)?.content?.reply_recalled);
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
        const uploadResponse = await request(EP.media.upload(sourceConv), fwdA, source);
        assert.equal(uploadResponse.status, 201);
        const srcImage = (await uploadResponse.json() as { data: ImageAttachment }).data;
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
        await forwardTest.test('an installed guard runs from disk, keeps locks after denied requests and stops on removal',async()=>{
          const admin=new PluginRegistry(business,packageStore);
          const audit=new AuditStore(business,pools[2]!);
          const id='fixture.guard';
          const guard=parseBundle({...loadDistribution().find(b=>b.server?.guard)!,id});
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
            await request({action:'lock',...target});
            assert.equal((await store.projectedContent(srcMessage.stored,device)).protected_by,id);
            await assert.rejects(request({action:'release',...target,secret:randomUUID()}),/veil_denied/);
            assert.equal((await store.projectedContent(srcMessage.stored,device)).protected_by,id);
            assert.equal((await request({action:'reveal',secret,...target})).rows?.[0]?.text,'转发源图片');
            await request({action:'release',...target,secret});
          } finally {
            await admin.change({id,revision:install.revision,action:'remove',enabled:false,policy,reason:''},fwdA,audit);
          }
          await assert.rejects(request({action:'status'}),/plugin_disabled/);
        });
        await forwardTest.test('viewer protection, keyword rules, revalidation, replay rejection and media accounting', async () => {
          const plugins=store.plugins;
          const device=credentials.get(fwdA)!.deviceId;
          const other=credentials.get(fwdB)!.deviceId;
          const actor={senderAccountId:fwdA,senderDeviceId:device,now:Date.now()};
          const command=(input:unknown,origin='')=>plugins.command(fwdA,device,input,origin,'closechat.veil');
          const secret=randomUUID();
          const veilBundle=(await plugins.read()).items.find(item=>item.bundle.id==='closechat.veil')!.bundle;
          const veilPlan=await planPluginStorage(business,[veilBundle]);
          await applyPluginStorage(business,[veilBundle],veilPlan.digest);
          const original = {conversation:sourceConv,seqs:[srcMessage.stored.seq]};
          assert.equal((await command({action:'status'})).configured,false);
          await assert.rejects(command({action:'lock',...original}),/veil_setup/);
          const setupResult = await command({action:'setup',secret});
          assert.match(setupResult.recoveryCode ?? '', /^[a-f0-9]{32}$/);
          assert.equal((await command({action:'status'})).recoveryAvailable, true);
          const budget=await cloudFiles(business,fwdA,{scope:'sent'});
          assert.ok(budget.items.some(i=>i.image.id===srcImage.id));
          await command({action:'lock',...original});
          const after=await cloudFiles(business,fwdA,{scope:'sent'});
          assert.equal(after.used,budget.used);
          assert.ok(!after.items.some(i=>i.image.id===srcImage.id));
          assert.deepEqual(await store.projectedContent(srcMessage.stored,device),{text:'消息已上锁',protected_by:'closechat.veil'});
          assert.equal((await store.projectedContent(srcMessage.stored,other)).text,'转发源图片');
          await assert.rejects(command({...original,action:'reveal',secret:randomUUID()}),/veil_denied/);
          await assert.rejects(command({...original,action:'release',secret:randomUUID()}),/veil_denied/);
          await assert.rejects(store.forward({...actor,sourceConversationId:sourceConv,conversationId:targetConv,mode:'single',
            includeSource:false,clientMsgId:'blocked-copy',seqs:original.seqs}),/invalid_forward/);
          const rules=[{keyword:'墨迹',sender:'self',conversation:sourceConv,match:'fuzzy'}];
          await command({action:'configure',secret,rules,revision:1});
          await assert.rejects(command({action:'configure',secret,rules:[],revision:1}),/plugin_stale/);
          const sent=await store.append({...actor,conversationId:sourceConv,clientMsgId:'protected-auto',chatType:'cloud',body:'墨与迹'});
          const target={conversation:sourceConv,seqs:[sent.stored.seq]};
          const hits={action:'query' as const,scope:'hits' as const,conversation:sourceConv,text:'墨与迹'};
          assert.equal((await store.search.run(fwdA,hits)).hits.length,0);
          assert.equal((await store.search.run(fwdB,hits)).hits[0]?.seq,sent.stored.seq);
          assert.equal((await store.conversationFor(fwdA,sourceConv))?.last_message?.text,'消息已上锁');
          assert.deepEqual((await command({...target,action:'reveal',secret})).rows,[{seq:sent.stored.seq,text:'墨与迹'}]);
          assert.equal((await store.projectedContent(sent.stored,device)).text,'消息已上锁');
          await command({...target,action:'release',secret});
          await command({...original,action:'release',secret});
          assert.equal((await store.search.run(fwdA,hits)).hits[0]?.seq,sent.stored.seq);
          await assert.rejects(command({action:'scan',secret:randomUUID(),scope:'all'}),/veil_denied/);
          const scan=await command({action:'scan',secret,scope:'all'});
          assert.ok((scan.scanned ?? 0) >= 1);
          assert.ok((scan.locked ?? 0) >= 1);
          assert.ok(scan.changes?.some((change:{conversation:string;seqs:number[]}) => change.conversation===sourceConv && change.seqs.includes(sent.stored.seq)));
          assert.equal((await store.projectedContent(sent.stored,device)).text,'消息已上锁');
          const repeat=await command({action:'scan',secret,scope:sourceConv});
          assert.equal(repeat.locked,0,'an already guarded message is not counted twice');
          assert.ok((await plugins.recentLogs()).some(entry => entry.source==='closechat.veil' && entry.message.includes('历史消息扫描完成')));
          await command({...target,action:'release',secret});
          const packet=randomUUID();
          assert.equal(await limiter.pluginCommand('127.0.0.1',fwdA,packet),true);
          assert.equal(await limiter.pluginCommand('127.0.0.1',fwdA,packet),false);
          const origin='https://chat.example.test';
          const passkey=webauthnFixture();
          await command({action:'lock',conversation:sourceConv,seqs:[sent.stored.seq]});
          const passkeyStart=await command({action:'passkeyRegisterStart',secret},origin);
          assert.equal(passkeyStart.passkeyRegistration!.rp.id,'chat.example.test');
          const registeredPasskey=await command({action:'passkeyRegisterFinish',
            credential:passkey.registration(passkeyStart.passkeyRegistration!.challenge,origin)},origin);
          assert.equal(registeredPasskey.passkeys?.length,1);
          assert.equal((await command({action:'status'})).passkeys?.length,1);
          const passkeyUnlock=await command({action:'passkeyUnlockStart'},origin);
          const passkeyReveal=await command({action:'passkeyReveal',conversation:sourceConv,seqs:[sent.stored.seq],
            credential:passkey.assertion(passkeyUnlock.passkeyAssertion!.challenge,origin,1)},origin);
          assert.deepEqual(passkeyReveal.rows,[{seq:sent.stored.seq,text:'墨与迹'}]);
          assert.equal((await command({action:'status'})).passkeys?.[0]?.signCount,1);
          await assert.rejects(command({action:'passkeyReveal',conversation:sourceConv,seqs:[sent.stored.seq],
            credential:passkey.assertion(passkeyUnlock.passkeyAssertion!.challenge,origin,1)},origin),/veil_passkey/);
          const passkeyReleaseStart=await command({action:'passkeyUnlockStart'},origin);
          await command({action:'passkeyRelease',conversation:sourceConv,seqs:[sent.stored.seq],
            credential:passkey.assertion(passkeyReleaseStart.passkeyAssertion!.challenge,origin,2)},origin);
          assert.equal((await store.projectedContent(sent.stored,device)).text,'墨与迹');
          const recovered = await command({action:'recover',recovery:setupResult.recoveryCode,secret:'replacement-veil-secret'});
          assert.match(recovered.recoveryCode ?? '', /^[a-f0-9]{32}$/);
          assert.notEqual(recovered.recoveryCode,setupResult.recoveryCode);
          await assert.rejects(command({action:'settings',secret}),/veil_denied/);
          assert.equal((await command({action:'settings',secret:'replacement-veil-secret'})).rules?.length,1);
          await assert.rejects(command({action:'recover',recovery:setupResult.recoveryCode,secret:'another-veil-secret'}),/veil_denied/);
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
            assert.ok((await store.plugins.recentLogs()).some(entry => entry.source === hookId && entry.message === '消息发送后钩子运行失败'));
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
        // The media phase spends the same two accounts' upload budget. Start the browser phase
        // with an empty window so fixture setup traffic cannot throttle the scenario. The
        // namespace is random per run, so this never touches counters of another run.
        const spent = await redis.keys('*{mediaUpload}:*');
        if (spent.length) await redis.del(...spent);
        const formAdmin = new PluginRegistry(business,packageStore);
        const formAudit = new AuditStore(business, pools[2]!);
        const formProgram = 'var CloseChatExtension={activate:function(){return true},command:function(name,input,state,host){'
          + 'if(name==="load")return {output:{text:"预填文字",count:2,enabled:true,mode:"b"}};'
          + 'if(name==="save"){host.log("info","form saved");return {output:"已保存 "+input.values.text+" 模式 "+input.values.mode+" 启用 "+input.values.enabled+" 数量 "+input.values.count}}'
          + 'throw Error("bad")}};';
        const formBundle = parseBundle({ id:'fixture.formui', version:'1.0.0', apiVersion:1, name:'插件表单', author:'Fixture',
          description:'声明式设置表单夹具', readme:'# 插件表单\n\n使用宿主渲染的设置表单。',
          engines:{client:'^1.0.0',server:'^1.0.0'}, platforms:['web'], requires:[], optional:[],
          permissions:['settings.page.v1','message.validate.v1','server.command.v1'],
          server:{program:formProgram,commands:[{name:'load',label:'读取'},{name:'save',label:'保存',mutates:true}]},
          client:{program:'var CloseChatExtension={activate:function(){return {}}};',slots:['settings.page'],
            forms:[{id:'settings',title:'表单设置',description:'填写后保存。',action:'save',load:'load',submitLabel:'保存表单',fields:[
              {name:'text',label:'文字',type:'text',required:true,maxLength:80},{name:'count',label:'数量',type:'number'},
              {name:'enabled',label:'启用',type:'boolean'},{name:'mode',label:'模式',type:'select',options:[{value:'a',label:'甲'},{value:'b',label:'乙'}]}]}]} });
        const installedForm = await formAdmin.change({ id:'fixture.formui', revision:(await formAdmin.read()).revision, action:'install',
          bundle:formBundle, enabled:true, policy:'recommended', reason:'' }, owner, formAudit);
        try {
          assert.ok((await store.plugins.publicCatalog()).items.some(item => item.bundle.id === 'fixture.formui'));
          await mediaTest.test('browser keeps geometry stable and locates a quote across 68 pages', { timeout: 180_000 }, browserTest =>
            verifyChatBrowser(browserTest, { pool: business, store, sessions, limiter, media: active, conversationId, image: source,
              users: [{ name: winner.username, id: owner, deviceId: credentials.get(owner)!.deviceId },
                { name: 'peer-' + suffix, id: peer, deviceId: credentials.get(peer)!.deviceId }],
            }));
        } finally {
          await formAdmin.change({ id:'fixture.formui', revision:installedForm.revision, action:'remove', enabled:false, policy:'recommended', reason:'' }, owner, formAudit);
        }
      }
    });
    redis.disconnect();
    assert.equal((await send()).status, 503);
  } finally {
    await Promise.all(pools.map(pool => pool.end()));
  }
});
