/*
 * Boots the administration application on its own listener and origin. The process
 * checks the business and audit schemas, stages a one-time bootstrap token and keeps
 * the audit outbox draining; it never loads chat, message or handshake modules.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { bootstrapFile, secretsFile } from '../local-paths.ts';
import { createServer } from 'node:http';
import { mysqlPool, resolveDatabaseTargets } from '../database.ts';
import { loadEnvironment, workspaceRoot } from '../config.ts';
import { databaseSchema } from '../schema.ts';
import { PluginRegistry } from '../plugins/loader.ts';
import { isPendingPlugin, isPendingChatMessageExtension, isPluginDataAction, planSchema, pluginLogTable, pluginTableNames } from '../schema-reconcile.ts';
import { readMySqlSchema } from '../schema-reconcile.ts';
import { createAdmissionRedis, AdmissionLimiter } from '../rate-limit.ts';
import { AdminStore } from './admin-store.ts';
import { AuditStore } from './audit-store.ts';
import { AdminService } from './admin-service.ts';
import { createAdminApp } from './admin-app.ts';
import { readOriginList } from '../listener.ts';
import { startDevPage } from '../dev-page.ts';
import type { DevPage } from '../dev-page.ts';
import { log } from '../log.ts';
import { hostForUrl, readListenerConfig, readRequiredEnv } from '../listener.ts';

async function main(): Promise<void> {
  loadEnvironment();
  // The console may be bound to any interface; keeping it off the public internet is a
  // deployment decision (separate port, firewall, TLS proxy), not a hard rule in code.
  const development = process.env.NODE_ENV === 'development';
  const { host, port: listenPort } = readListenerConfig('admin', development);

  const adminPath = readRequiredEnv('CLOSECHAT_ADMIN_PATH');
  const adminOrigins = development
    ? undefined
    : readOriginList(process.env, 'CLOSECHAT_ADMIN_URL', 'CLOSECHAT_ADMIN_ORIGINS');
  if (adminOrigins && !adminOrigins[0]!.startsWith('https://')) throw new Error('Production admin URL requires HTTPS');
  // dev:build keeps the development settings but serves the built tree.
  const serveBuilt = !development || process.env.CLOSECHAT_DEV_SERVE_BUILT === '1';
  const webRoot = serveBuilt
    ? (process.env.CLOSECHAT_ADMIN_WEB_ROOT?.trim() || join(workspaceRoot, 'packages', 'frontend', 'dist-admin'))
    : undefined;

  const targets = resolveDatabaseTargets(process.env, false, ['business', 'audit']);
  if (targets.some(target => target.client !== 'mysql')) throw new Error('管理端运行需要 MySQL 仓储');
  const business = mysqlPool(targets[0]!, 8);
  const audit = mysqlPool(targets[1]!, 4);

  const plugins = new PluginRegistry(business);
  const checked: string[] = [];
  let schemaVersion = '';
  for (const [role, target, pool] of [['business', targets[0]!, business], ['audit', targets[1]!, audit]] as const) {
    if (target.client !== 'mysql') throw new Error('Invalid runtime database dialect');
    const connection = await pool.getConnection();
    try {
      const [rows] = await connection.query('SELECT DATABASE() AS name, VERSION() AS version');
      const info = (rows as Array<{ name: string; version: string }>)[0];
      if (!info || info.name !== target.name) throw new Error('Unexpected database for ' + role);
      const plan = planSchema('mysql', databaseSchema[role], await readMySqlSchema(connection, target.name));
      if (role === 'business') {
        const missing = plan.actions.filter(isPendingPlugin);
        const missingCore = missing.filter(action => action.table !== pluginLogTable);
        if (missingCore.length && missingCore.length !== pluginTableNames.length) throw Error('Incomplete plugin schema, run pnpm db:plan');
        plugins.setReady(!missingCore.length);
        await plugins.note('host', missingCore.length ? '插件管理等待结构升级'
          : missing.length ? '管理插件目录已装载，日志表待同步' : '管理插件目录已装载');
      }
      if (plan.actions.some(action => !isPendingChatMessageExtension(action) && !isPluginDataAction(action)) || plan.blockers.length) {
        throw new Error('Database schema requires review: ' + role + ' · run pnpm db:plan');
      }
      checked.push(role + '=' + info.name + '@' + target.host + ':' + target.port);
      schemaVersion = info.version;
    } finally {
      connection.release();
    }
  }
  log('db', '← 管理端所需结构一致', { target: checked.join(' · '), version: schemaVersion });

  const adminSecret = Buffer.from(readRequiredEnv('CLOSECHAT_ADMIN_SECRET'), 'base64url');
  if (adminSecret.length !== 32 || adminSecret.toString('base64url') !== readRequiredEnv('CLOSECHAT_ADMIN_SECRET')) {
    throw new Error('CLOSECHAT_ADMIN_SECRET must encode exactly 32 bytes in base64url');
  }
  const kek = Buffer.from(readRequiredEnv('CLOSECHAT_KEK_KEY'), 'base64url');
  if (kek.length !== 32) throw new Error('CLOSECHAT_KEK_KEY must decode to 32 bytes');

  const redisUrl = readRequiredEnv('CLOSECHAT_REDIS_URL');
  const redisHost = new URL(redisUrl).host;
  const redis = createAdmissionRedis(redisUrl);
  let redisJudged = false;
  redis.on('error', () => { if (redisJudged) log('warn', 'Redis 连接中断，登录限速按不可用处理'); });
  const limiter = new AdmissionLimiter(redis, readRequiredEnv('CLOSECHAT_RATE_LIMIT_HMAC_KEY'), readRequiredEnv('CLOSECHAT_REDIS_PREFIX'));
  const store = new AdminStore(business);
  const auditStore = new AuditStore(business, audit);
  const service = new AdminService({
    plugins, store, audit: auditStore, adminSecret, kek,
    limiter: { adminLogin: (address, username) => limiter.adminLogin(address, username) },
    auditBacklogLimit: 500,
  });

  await plugins.note('host', (plugins.ready ? '管理目录已载入，修订号 ' : '管理目录等待结构升级，修订号 ') + (await plugins.read()).revision);
  await store.ensureRootRow();
  const state = await store.readRootState();
  if (!state.initialized) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 60 * 60 * 1000;
    const staged = await store.stageBootstrapToken(service.tokenDigest(token, 'action'), expiresAt);
    if (staged) {
      const file = bootstrapFile;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'CloseChat 管理端初始化令牌（一次性，60 分钟内有效）\n' + token + '\n过期时间：' + new Date(expiresAt).toISOString() + '\n', { mode: 0o600 });
      chmodSync(file, 0o600);
      log('admin', '已生成一次性初始化令牌', { expires: new Date(expiresAt).toISOString(), file });
      console.log('  bootstrap-token: ' + token);
    }
  }

  await redis.connect().then(() => redis.ping()).catch(() => {
    // 管理端登录限速退回进程内预算，其余能力不依赖 Redis。
    redis.disconnect();
    limiter.degrade();
    log('warn', 'Redis 不可用，已降级', {
      address: redisHost,
      scope: '登录限速退回本进程',
      hint: process.platform === 'win32' ? 'redis-server.exe --port 6379' : 'redis-server --port 6379',
    });
  });
  redisJudged = true;
  if (limiter.currentMode === 'redis') log('redis', '← 连接正常', { address: redisHost });

  const devPage: { current?: DevPage } = {};
  const app = createAdminApp({
    service, adminPath, isProduction: !development,
    ...(webRoot ? { webRoot } : {}),
    ...(adminOrigins ? { adminOrigins } : {}) ,
    devPage: () => devPage.current,
  });
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, app.callback());
  if (!serveBuilt) {
    devPage.current = await startDevPage({
      workspaceRoot,
      frontendRoot: join(workspaceRoot, 'packages', 'frontend'),
      entry: 'admin.html',
      mount: adminPath,
      configFile: join(workspaceRoot, 'packages', 'frontend', 'vite.admin.config.ts'),
      server,
      port: listenPort,
    });
  }
  await once(server.listen(listenPort, host), 'listening');
  log('boot', '管理 ↑', {
    address: hostForUrl(host) + ':' + listenPort, pid: process.pid, path: adminPath,
    page: serveBuilt ? 'built' : 'dev',
    ...(development || !adminOrigins ? {} : { public: adminOrigins[0] }),
  });


  const drainTimer = setInterval(() => { void service.drainAudit(); }, 5000);
  const sweepTimer = setInterval(() => {
    void store.dropExpiredActionTokens(Date.now()).catch(() => undefined);
  }, 60_000);
  drainTimer.unref?.();
  sweepTimer.unref?.();
  void service.drainAudit();

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(drainTimer);
    clearInterval(sweepTimer);
    await service.drainAudit().catch(() => undefined);
    await devPage.current?.close().catch(() => undefined);
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await Promise.allSettled([business.end(), audit.end()]);
  };
  const signal = () => { void stop().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
}

main().catch((error) => {
  log('error', '管理端启动失败', { reason: error instanceof Error ? error.message : 'unknown error' });
  process.exitCode = 1;
});
