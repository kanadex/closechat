/*
 * Boots one chat process: versioned HTTP, live WebSocket delivery and the static
 * client share a single listener. Administration runs as a separate entry point.
 */
import { readFileSync } from 'node:fs';
import { secretsFile, signingKeyFile } from './local-paths.ts';
import { once } from 'node:events';
import { ChatImages } from './media/images.ts';
import { ChatStickers } from './media/stickers.ts';
import { createMediaStorage } from './media/storage.ts';
import { mysqlPool, resolveDatabaseTargets } from './database.ts';
import { loadEnvironment } from './config.ts';
import { mediaRuntime, runtimeOverrides } from './env-command.ts';
import { API_BASE_PATH, EP } from '@closechat/shared/endpoints';
import { projectAvatar as projectAvatarWire } from '@closechat/shared/projection';
import { databaseSchema } from './schema.ts';
import { activityWorker } from './activity/persistence.ts';
import { communityCapabilities, isPendingCommunity, reactionsReady } from './schema-reconcile.ts';
import { readMySqlSchema, checkStartupSchema, SchemaReviewRequired, isPendingPlugin, isPendingSearch, isPendingSeen, isPendingPacks, isPendingReactions,
  isPluginDataAction, isDeferredCloudAction, isDeferredMessageColumn, isDeferredStickerSetting, planSchema } from './schema-reconcile.ts';
import { deviceBus, loginEvents,loginProxies } from './devices.ts';
import { ChatReporter } from './activity/telemetry.ts';
import { AccountActivity } from './activity/accounts.ts';
import { ChatGateway } from '@closechat/ws-server/src/gateway.ts';
import { AdmissionLimiter, createAdmissionRedis } from './rate-limit.ts';
import { createChatIngress } from './http.ts';
import { catalogBus } from './plugins/loader.ts';
import { handlePluginRoute } from './plugins/http.ts';
import { startPluginScheduler } from './plugins/scheduler.ts';
import { ChatSessions } from './session.ts';
import { MySqlChatStore } from './mysql-store.ts';
import { DeviceHandshake, loadServerKeys } from './handshake.ts';
import { handleProfileRead, handleSocial, type SocialDeps } from './social.ts';
import { RedisPresence } from './presence.ts';
import { createCredentialVerifier } from './registration.ts';
import { startDevPage } from './dev-page.ts';
import type { DevPage } from './dev-page.ts';
import { workspaceRoot } from './config.ts';
import { repositoryRoot } from './local-paths.ts';
import { entryLines, log } from './log.ts';
import { join } from 'node:path';
import { originFor, readListenerConfig, readOriginList, readRequiredEnv } from './listener.ts';

import { ServiceDiagnostics } from './sentry.ts';
import { EP as endpoints } from '@closechat/shared/endpoints';

let diagnostics: ServiceDiagnostics | undefined;

async function main(): Promise<void> {
  const inherited = runtimeOverrides(process.env);
  loadEnvironment();
  // Any interface may be bound: a self-hosted install often listens on 0.0.0.0 behind its own
  // proxy. What is not optional is TLS in front of it, which the public URL rule enforces.
  const development = process.env.NODE_ENV === 'development';
  const monitor = diagnostics = new ServiceDiagnostics(repositoryRoot,'chat',development,endpoints.telemetry,workspaceRoot);
  process.on('uncaughtExceptionMonitor',error => monitor.reporter.fault('unhandled',error,true));
  const { host, port: listenPort } = readListenerConfig('chat', development);
  // dev:build keeps the development settings but serves the built tree, for a production-like check.
  const serveBuilt = !development || process.env.CLOSECHAT_DEV_SERVE_BUILT === '1';

  const wsPath = readRequiredEnv('CLOSECHAT_WS_PATH');
  const adminPath = readRequiredEnv('CLOSECHAT_ADMIN_PATH');
  const origins = development
    ? [originFor(host, listenPort)]
    : readOriginList(process.env, 'CLOSECHAT_PUBLIC_URL', 'CLOSECHAT_PUBLIC_ORIGINS');
  if (!development && !origins[0]!.startsWith('https://')) throw new Error('Production public URL requires HTTPS');

  const targets = resolveDatabaseTargets(process.env, false, ['business', 'keys']);
  if (targets.some(target => target.client !== 'mysql')) throw new Error('聊天运行时需要 MySQL 仓储');
  const business = mysqlPool(targets[0]!);
  const keys = mysqlPool(targets[1]!);
  const mediaStorage = createMediaStorage(process.env);
  const store = new MySqlChatStore(business, keys, readRequiredEnv('CLOSECHAT_MESSAGE_KEY'), readRequiredEnv('CLOSECHAT_KEK_KEY'), undefined, mediaStorage);
  const sessions = new ChatSessions(readRequiredEnv('CLOSECHAT_JWT_SIGNING_KEY'), readRequiredEnv('CLOSECHAT_JWT_REFRESH_KEY'));
  const redisUrl = readRequiredEnv('CLOSECHAT_REDIS_URL');
  const redisHost = new URL(redisUrl).host;
  const redis = createAdmissionRedis(redisUrl);
  // Failure events are noise before the probe has finished; the probe decides how the process starts.
  let redisJudged = false;
  redis.on('error', () => { if (redisJudged) log('warn', 'Redis 连接中断，限速与在线状态按不可用处理'); });
  const limiter = new AdmissionLimiter(redis, readRequiredEnv('CLOSECHAT_RATE_LIMIT_HMAC_KEY'), readRequiredEnv('CLOSECHAT_REDIS_PREFIX'));
  const presence = new RedisPresence(redis, readRequiredEnv('CLOSECHAT_REDIS_PREFIX'));
  const verifyCredentials = await createCredentialVerifier(business);
  const handshake = new DeviceHandshake(loadServerKeys(readFileSync(signingKeyFile(process.env.CLOSECHAT_RSA_KEY_FILE), 'utf8')), store);
  const runMedia = mediaRuntime(workspaceRoot, inherited, process.env,
    () => log('warn', '读取媒体策略失败，保留上一次有效配置，请检查 .env'));
  const mediaKey = readRequiredEnv('CLOSECHAT_MESSAGE_KEY');
  const media = new ChatImages(business, store, mediaStorage, limiter, mediaKey);
  const stickers = new ChatStickers(business, store, mediaStorage, limiter, mediaKey);
  const trustedLoginProxies=loginProxies(
    process.env.CLOSECHAT_LOGIN_PROXY_IPS,
    process.env.CLOSECHAT_LOGIN_CLOUDFLARE_PROXIES,
    process.env.CLOSECHAT_LOGIN_XFF_PROXIES,
  );
  const gateway:ChatGateway = new ChatGateway({
    diagnostics:monitor.reporter,
    logins:loginEvents(business,store,account=>bus.notify(account),trustedLoginProxies),
    store, keys: store, presence,
    packTickets: (address,owner,device,items) => stickers.packTickets(address,owner,device,items),
    reactions: (owner, command) => store.reactions.execute(owner, command, stickers.packs),
    notifyReactions: account => reactionBus.notify(account),
    auth: {
      async resolve(token, deviceId) {
        const claims = sessions.verifyAccess(token);
        if (!claims || claims.deviceId !== deviceId) return null;
        if (!(await store.isSessionActive(claims.sessionId, claims.sub, deviceId))) return null;
        if (!(await store.hasActiveAuthKey(deviceId))) return null;
        return { accountId: claims.sub,login:claims.sessionId };
      },
    },
  });
  const sealBytes = (deviceId: string, plaintext: Uint8Array) => store.sealForDevice(deviceId, Buffer.from(plaintext));
  const activity = new AccountActivity(readRequiredEnv('CLOSECHAT_RATE_LIMIT_HMAC_KEY'),readRequiredEnv('CLOSECHAT_REDIS_PREFIX'));
  let lastProbe = 0;
  const worker = activityWorker(business,redis,readRequiredEnv('CLOSECHAT_REDIS_PREFIX'),mediaKey,async () => {
    const previous = store.options.available;
    const hadReactions = store.reactions.ready;
    if ((hadReactions && Object.values(previous).every(Boolean)) || Date.now()-lastProbe<5000) return previous.activity;
    lastProbe = Date.now();
    const db = await business.getConnection();
    try {
      const target = targets[0]!;
      if (target.client !== 'mysql') return false;
      const snapshot = await readMySqlSchema(db,target.name);
      store.options.available = communityCapabilities(snapshot);
      if (!hadReactions) store.reactions.ready = reactionsReady(snapshot);
    } finally { db.release(); }
    if (!hadReactions && store.reactions.ready) await gateway.refreshReactions();
    const next = store.options.available;
    if (Object.keys(previous).some(key => previous[key as keyof typeof previous] !== next[key as keyof typeof next])) {
      await gateway.refreshDirectory();
    }
    return next.activity;
  }, () => ({ accounts: gateway.onlineAccounts(), hours: gateway.trafficSnapshot().hours }),
  message => log('activity',message),activity);
  store.onActivity = (account,event) => { activity.record(account,event); worker.wake(); };
  const reporter = new ChatReporter(redis, readRequiredEnv('CLOSECHAT_REDIS_PREFIX'), () => ({
    ...gateway.trafficSnapshot(), media:runMedia.observation(), sentry:monitor.reporter.counters(),
  }),activity);
  const catalog=catalogBus(redis,readRequiredEnv('CLOSECHAT_REDIS_PREFIX'));
  const bus=deviceBus(redis,readRequiredEnv('CLOSECHAT_REDIS_PREFIX'),account=>gateway.refreshDevices(account));
  const reactionBus = deviceBus(redis, readRequiredEnv('CLOSECHAT_REDIS_PREFIX'),
    account => gateway.refreshReactions(account), 'message.reaction.changed');
  const stickerBus = deviceBus(redis, readRequiredEnv('CLOSECHAT_REDIS_PREFIX'), account => gateway.refreshStickers(account), 'stickers.changed');
  const directoryBus = deviceBus(redis, readRequiredEnv('CLOSECHAT_REDIS_PREFIX'), account => gateway.refreshDirectory(account), 'directory.changed');
  const stickersChanged = async (account: string) => {
    await Promise.all([gateway.refreshStickers(account), stickerBus.notify(account)]);
  };
  const deviceChange=async(account:string)=>{await gateway.refreshDevices(account);await bus.notify(account);};
  store.onReplay=deviceChange;
  store.onPacksChanged = account => stickersChanged(account).catch(() => log('sticker', '贴纸排序通知失败'));
  const social: SocialDeps = {
    directoryChange: async account => {
      worker.wake();
      await Promise.all([gateway.refreshDirectory(account),directoryBus.notify(account)]);
    },
    deviceChange,deviceStatus:(account,device)=>gateway.deviceStatus(account,device),
      pool: business,
      store,
      passkeyOrigins:development?undefined:origins,
      pluginOperationLimit: (address,account,passkey) => limiter.pluginOperation(address,account,passkey),
      pluginTraffic: (address,account,presence) => limiter.pluginTraffic(address,account,presence),
      pluginLimit: (address,account,packet) => limiter.pluginCommand(address,account,packet),
      searchLimit: (address, account) => limiter.search(address, account),
      lookupLimit: (address, username) => limiter.lookup(address, username),
      renameLimit: (accountId, consume) => limiter.usernameChange(accountId, consume),
      presence: accountIds => presence.statusOfMany(accountIds),
      presenceChanged: account => gateway.broadcastPresence(account),
      events: {
        toAccount: (accountId, frame) => gateway.emit(accountId, frame),
        toAccountDevices: (accountId, project) => gateway.emitForDevices(accountId, project),
        publishMessage: message => gateway.publishCommitted(message).catch(() => { log('ws', '系统消息已入队，等待设备同步'); }),
      },
      sealForDevice: (deviceId, plaintext) => store.sealForDevice(deviceId, plaintext),
      projectAvatar: (avatar, deviceId) => projectAvatarWire(sealBytes, avatar, deviceId),
      history: (messages, deviceId, known, inlineStickers) => store.sealHistoryForDevice(messages, deviceId, known, inlineStickers),
    };
  let mediaReady = false;
  let anchorReady = false;
  const ingress = createChatIngress({
    diagnostics:monitor,
    pool: business, deviceChange,loginLimit:(ip,name)=>limiter.chatLogin(ip,name),registrationLimiter: limiter, sessions, sessionPorts: store,
    verifyCredentials,
    ensureDevice: (accountId, deviceId, label) => store.ensureDevice(accountId, deviceId, label),
    handshake,
    social: (ctx, claims) => handleSocial(ctx, social, claims),
    pluginRoute: (ctx, claims) => handlePluginRoute(store.plugins, ctx, claims,
      (address, subject) => limiter.pluginRoute(address, subject)),
    media: (ctx, claims, path) => {
      if (mediaReady) return runMedia(() => media.handle(ctx, claims, path));
      ctx.status = 503;
      ctx.body = { code: 'message_upgrade_pending', message: 'Media schema upgrade pending', data: null, request_id: ctx.state.requestId };
      return Promise.resolve(true);
    },
    stickers: (ctx, claims, path) => {
      if (mediaReady) return runMedia(() => stickers.handle(ctx, claims, path, stickersChanged));
      ctx.status = 503;
      ctx.body = { code: 'message_upgrade_pending', message: 'Sticker schema upgrade pending', data: null, request_id: ctx.state.requestId };
      return Promise.resolve(true);
    },
    profileRead: (ctx, viewer, username) => handleProfileRead(ctx, social, viewer, username),
    authenticate: async (ctx) => {
      const header = ctx.get('authorization') ?? '';
      const claims = sessions.verifyAccess(header.startsWith('Bearer ') ? header.slice(7) : '');
      if (!claims || !(await store.isSessionActive(claims.sessionId, claims.sub, claims.deviceId))) return null;
      return claims;
    },
    loginProxies:trustedLoginProxies,
    wsPath, adminPath, secureCookies: !development,
    // The client is part of this workspace; a packaged install can still point elsewhere.
    ...(serveBuilt ? { webRoot: process.env.CLOSECHAT_WEB_ROOT?.trim() || join(repositoryRoot, 'packages', 'frontend', 'dist') } : {}),
    devPage: () => devPage.current,
  }, origins, gateway.handleUpgrade);

  // Development serves the client from this listener: one port for page, API, WebSocket and
  // hot reload, exactly like production. The built tree is used only for dev:build.
  const devPage: { current?: DevPage } = {};

  let changes: ReturnType<typeof setInterval> | undefined;
  let pluginScheduler: ReturnType<typeof startPluginScheduler> | undefined;
  let ready = false;
  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      const listener = ingress.listening ? new Promise<void>(resolve => ingress.close(() => resolve())) : Promise.resolve();
      clearInterval(changes);
      pluginScheduler?.stop();
      catalog.close();
      bus.close();
      reactionBus.close();
      stickerBus.close();
      directoryBus.close();
      await worker.close();
      await reporter.close();
      if (ready) await monitor.reporter.close();
      redis.disconnect();
      await devPage.current?.close().catch(() => undefined);
      await gateway.close();
      await stickers.close();
      await media.close();
      await listener;
      await Promise.allSettled([business.end(), keys.end()]);
    })();
    return stopping;
  }
  const signal = () => { void stop().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);

  try {
    const checked: string[] = [];
    let schemaVersion = '';
    for (const [role, target, pool] of [['business', targets[0]!, business], ['keys', targets[1]!, keys]] as const) {
      if (target.client !== 'mysql') throw new Error('Invalid runtime database dialect');
      const connection = await pool.getConnection();
      try {
        const [rows] = await connection.query('SELECT DATABASE() AS name, VERSION() AS version');
        const info = (rows as Array<{ name: string; version: string }>)[0];
        if (!info || info.name !== target.name) throw new Error('Unexpected database for ' + role);
        const snapshot = await readMySqlSchema(connection, target.name);
        const plan = planSchema('mysql', databaseSchema[role], snapshot);
        const { pending: missing, pluginsReady } = checkStartupSchema(role, plan);
        if (role === 'business') {
          store.plugins.setReady(pluginsReady);
          await store.plugins.note('host', (!pluginsReady ? '聊天插件等待结构升级，请审阅 pnpm run db:plan，修订号 '
            : missing.length ? '聊天插件已载入，日志表待同步，修订号 ' : '聊天插件已载入，修订号 ')
            + (await store.plugins.read(connection)).revision);
          social.stickerSettingAvailable = !plan.actions.some(isDeferredStickerSetting);
          store.reactions.ready = reactionsReady(snapshot);
          if (!store.reactions.ready) log('db', '消息回应等待结构同步，请审阅 pnpm run db:plan');
          store.seenReady = !plan.actions.some(isPendingSeen);
          if (!store.seenReady) log('db', '逐条已读与回复定位待升级，请审阅 pnpm run db:plan');
          stickers.packs.ready = !plan.actions.some(isPendingPacks);
          if (!stickers.packs.ready) log('db', '贴纸包等待结构同步，请审阅 pnpm run db:plan');
          store.options.available = communityCapabilities(snapshot);
          mediaReady = plan.actions.every(action => isPendingCommunity(action) || isPendingPacks(action) || isPendingReactions(action) || isPendingSeen(action) || isDeferredStickerSetting(action) || isPendingPlugin(action) || isDeferredMessageColumn(action) || isDeferredCloudAction(action) || isPendingSearch(action) || isPluginDataAction(action));
          store.search.ready = mediaReady && !plan.actions.some(isPendingSearch);
          if (!store.search.ready) log('db', '搜索待升级，请审阅 pnpm run db:plan');
          anchorReady = mediaReady && !plan.actions.some(isDeferredMessageColumn);
          store.setMessageExtensionReady(mediaReady);
          store.setMessageAnchorReady(anchorReady);
        }
        checked.push(role + '=' + info.name + '@' + target.host + ':' + target.port);
        schemaVersion = info.version;
      } finally {
        connection.release();
      }
    }
    log('db', mediaReady ? (anchorReady ? '← 结构一致' : '← 媒体可用，系统消息位置待 db:sync') : '旧版消息结构可用，新增功能待 pnpm db:plan 与 db:sync',
      { target: checked.join(' · '), version: schemaVersion });
    // Never run the historical cursor repair against a rejected schema.
    const repairedReads = await store.repairReadCursors().catch(() => 0);
    if (repairedReads) log('db', '已修正越界的已读位', { rows: repairedReads });
    monitor.stage('database');
    await redis.connect().then(() => redis.ping()).catch(async () => {
      // 除了注册准入必须失败关闭，其余 Redis 用途都有明确降级：限速退回进程内计数，在线状态显示未知。
      redis.disconnect();
      limiter.degrade();
      log('warn', 'Redis 不可用，已降级', {
        address: redisHost,
        scope: '限速退回本进程 · 在线状态未知', limit: '注册暂时返回 503',
        hint: process.platform === 'win32' ? 'redis-server.exe --port 6379' : 'redis-server --port 6379',
      });
    });
    redisJudged = true;
    monitor.stage('redis');
    if(redis.status==='ready')await bus.start(()=>gateway.recoverDevices());
    if (redis.status === 'ready') await reactionBus.start(() => { void gateway.refreshReactions(); });
    if (redis.status === 'ready') await stickerBus.start(() => { void gateway.refreshStickers(); });
    if (redis.status === 'ready') await directoryBus.start(() => { void gateway.refreshDirectory(); });
    if (mediaReady) {
      await media.start();
      await stickers.start(async () => {
        await Promise.all([gateway.refreshStickers(),gateway.refreshReactions()]);
      });
    }
    if (limiter.currentMode === 'redis') log('redis', '← 连接正常', { address: redisHost });
    if (stopping) return;
    monitor.stage('media');
    if (store.plugins.ready) {
      let revision = await store.plugins.reportServerEntries();
      let trust=store.plugins.store.trustRevision();
      let running = false, failed = false;
      let again=false,invalidated=false;
      const reconcile = async () => {
        if(stopping)return;
        if(running){again=true;return;}
        running = true;
        const force=invalidated;
        invalidated=false;
        try {
          const [rows] = await store.plugins.db.query('SELECT revision FROM plugin_registry WHERE slot=1');
          const next = Number((rows as {revision:number}[])[0]?.revision ?? 0);
          const changed=store.plugins.store.trustRevision();
          if (force||next !== revision||changed!==trust) {
            revision = await store.plugins.reportServerEntries();
            trust=changed;
            gateway.notifyCatalogChange();
            await store.plugins.note('host', '插件策略已刷新，修订号 ' + revision);
          }
          if(failed)await store.plugins.note('host','插件目录读取恢复');
          failed=false;
        } catch {
          invalidated ||= force;
          if(!failed)await store.plugins.note('host','插件目录刷新失败，等待重试','error');
          failed=true;
        }
        finally {
          running=false;
          if(again){again=false;queueMicrotask(()=>void reconcile());}
        }
      };
      if(redis.status==='ready')await catalog.start(()=>{invalidated=true;void reconcile();}).catch(()=>log('warn','插件目录订阅暂不可用'));
      // Reconcile CLI edits, local trust files and missed invalidations after an outage.
      changes = setInterval(reconcile,5000);
      changes.unref();
      pluginScheduler = startPluginScheduler(store.plugins);
      pluginScheduler.start();
    }
    // Starting the dependency scanner earlier races shutdown on a rejected schema.
    if (!serveBuilt) {
      const page = await startDevPage({
        workspaceRoot:repositoryRoot,
        frontendRoot: join(repositoryRoot, 'packages', 'frontend'),
        entry: 'index.html',
        configFile: join(repositoryRoot, 'packages', 'frontend', 'vite.config.ts'),
        server: ingress,
        port: listenPort,
      });
      if (stopping) { await page.close(); return; }
      devPage.current = page;
    }
    if (stopping) return;
    monitor.stage('plugins');
    if (store.options.available.activity) activity.usePersistentStore();
    await once(ingress.listen(listenPort, host), 'listening');
    ready = true;
    monitor.ready();
    worker.wake();
    reporter.start(() => log('warn', '聊天运行指标暂时无法上报'));
    log('boot','聊天服务已启动',{pid:process.pid,page:serveBuilt?'built':'dev'});
    log('boot','聊天接口',{api:API_BASE_PATH,ws:wsPath,origins:origins.join(',')});
    log('boot','握手公钥指纹',{fingerprint:handshake.fingerprintHex()});
    if (!development || !process.argv.includes('--dev-group')) {
      console.log(entryLines({name:'chat',host,port:listenPort,path:'/',state:'已就绪',
        ...(development ? {} : {publicOrigin:origins[0]!})}).join('\n'));
    }

  } catch (error) {
    await stop();
    throw error;
  }
}

main().catch(async (error) => {
  await diagnostics?.failed(error);
  log('error', 'startup failed', { reason: error instanceof Error ? error.message : 'unknown error' });
  process.exitCode = error instanceof SchemaReviewRequired ? SchemaReviewRequired.exitCode : 1;
});
