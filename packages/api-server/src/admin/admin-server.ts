/*
 * Boots the administration application on its own listener and origin. The process
 * checks the business and audit schemas, stages a one-time bootstrap token and keeps
 * the audit outbox draining; it never loads chat, message or handshake modules.
 */
import { adminEvents } from '@closechat/ws-server/src/admin-events.ts';
import { ADMIN_API_BASE,ADMIN_SESSION_COOKIE } from '@closechat/shared/admin';
import { cookieValue } from './admin-app.ts';
import { deviceBus,listDevices,terminateDevice } from '../devices.ts';
import { chatMonitor } from '../activity/telemetry.ts';
import { communityCommand } from '../schema-reconcile.ts';
import { activityReport } from '../activity/accounts.ts';
import { RedisPresence } from '../presence.ts';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { bootstrapFile, repositoryRoot } from '../local-paths.ts';
import { createServer } from 'node:http';
import { mysqlPool, resolveDatabaseTargets } from '../database.ts';
import { EnvironmentCommand } from '../env-command.ts';
import { installationDatabase } from './setup-database.ts';
import { fork } from 'node:child_process';
import { loadEnvironment, workspaceRoot } from '../config.ts';
import { databaseSchema } from '../schema.ts';
import { PluginRegistry, catalogBus } from '../plugins/loader.ts';
import { checkStartupSchema, planSchema, readMySqlSchema, SchemaReviewRequired } from '../schema-reconcile.ts';
import { createAdmissionRedis, AdmissionLimiter } from '../rate-limit.ts';
import { AdminStore } from './admin-store.ts';
import { AuditStore } from './audit-store.ts';
import { AdminService, serviceChecks } from './admin-service.ts';
import { createAdminApp, createInstallationApp } from './admin-app.ts';
import { unlinkSync, watchFile, unwatchFile } from 'node:fs';
import { parseEnv } from 'node:util';
import { renderEnvExample } from '../config-schema.ts';
import { readOriginList } from '../listener.ts';
import { startDevPage } from '../dev-page.ts';
import type { DevPage } from '../dev-page.ts';
import { entryLines, heading, log } from '../log.ts';
import { listenerOrigin, readListenerConfig, readRequiredEnv } from '../listener.ts';

import { ServiceDiagnostics } from '../sentry.ts';
import { ADMIN_EP as endpoints } from '@closechat/shared/admin';

let diagnostics: ServiceDiagnostics | undefined;

async function setup() {
  if (!process.send || !process.connected) throw Error('请在本机交互终端运行 clct setup');
  const [, , ,host,port,chat,chatHost] = process.argv;
  const defaults = parseEnv(renderEnvExample());
  const proposed = {CLOSECHAT_HOST:chatHost??defaults.CLOSECHAT_HOST!,CLOSECHAT_ADMIN_HOST:host!,CLOSECHAT_ADMIN_PORT:port!,CLOSECHAT_HTTP_PORT:chat!};
  const config = {...defaults,...proposed};
  const admin = readListenerConfig('admin',false,config);
  if (admin.port===readListenerConfig('chat',false,config).port) throw Error('两个端口不能相同');
  const origin = listenerOrigin(admin.host,admin.port);
  const webRoot = join(repositoryRoot,'packages/frontend/dist-admin');
  if (!existsSync(join(webRoot,'admin.html'))) throw Error('缺少管理页面，请核对发布包或运行 pnpm --filter @closechat/frontend run build:admin');
  const key = randomBytes(32).toString('base64url');
  const day = 24 * 60 * 60 * 1000;
  const expires = Date.now() + 92 * day;
  const adminPath = defaults.CLOSECHAT_ADMIN_PATH!;
  const lease = join(workspaceRoot,'.local/setup.json');
  const identity = JSON.stringify({pid:process.pid,port:admin.port,host:admin.host,chat:Number(chat),chatHost:proposed.CLOSECHAT_HOST,expires});
  const registered = ()=>{
    try { return readFileSync(lease,'utf8')===identity; } catch { return false; }
  };
  const sandbox=existsSync(join(workspaceRoot,'.local/setup-ports.json'));
  const mode=process.argv[7];
  const startup=!sandbox && (mode==='managed' || mode==='portable')?mode:'manual';
  const app = createInstallationApp({root:workspaceRoot,webRoot,adminPath,key,expires,proposed,sandbox,startup,
    ...(!sandbox && {database:installationDatabase(repositoryRoot,workspaceRoot,process.argv[1]!.endsWith('.js'))}),
    active:registered,saved:ready=>close(ready && startup==='managed')});
  const server = createServer({requestTimeout:30000,headersTimeout:15000},app.callback());
  await once(server.listen(admin.port,admin.host),'listening');
  try {
    mkdirSync(dirname(lease),{recursive:true,mode:0o700});
    writeFileSync(lease,identity,{flag:'wx',mode:0o600});
  } catch (error) {
    server.close();
    throw error;
  }
  // A single timer for 92 days exceeds Node's signed 32-bit delay.
  let timer:NodeJS.Timeout;
  let closing=false;
  function scheduleExpiry() {
    const remaining=expires-Date.now();
    if (remaining<=0) close();
    else timer=setTimeout(scheduleExpiry,Math.min(day,remaining));
  }
  scheduleExpiry();
  function close(start=false) {
    if (closing) return;
    closing=true;
    clearTimeout(timer);
    unwatchFile(lease);
    const owned=registered();
    if (owned && !start) unlinkSync(lease);
    server.close(()=>{
      if (!owned || !start || !registered()) return;
      // The installed CLI consumes this process's lease before taking over the port.
      const child=fork(join(repositoryRoot,'packages/api-server/dist/cli.js'),['--setup-complete'],{
        cwd:repositoryRoot,env:{...process.env,CLOSECHAT_ROOT:workspaceRoot},execArgv:[],
        stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,
      });
      const done=(code:number|null)=>{
        if (registered()) unlinkSync(lease);
        if (code!==0) process.exitCode=1;
      };
      child.once('error',()=>done(1));
      child.once('exit',done);
    });
    server.closeAllConnections();
  }
  watchFile(lease,{interval:750},()=>{ if (!registered()) close(); });
  process.once('SIGTERM',()=>close());
  process.once('SIGINT',()=>close());
  process.send!({pid:process.pid,url:origin+adminPath+'/',key,expires,managed:startup==='managed'},(error:Error|null)=>{ if (error) close(); });

}

async function main(): Promise<void> {
  const inherited = {...process.env};
  loadEnvironment();
  // The console may be bound to any interface; keeping it off the public internet is a
  // deployment decision (separate port, firewall, TLS proxy), not a hard rule in code.
  const development = process.env.NODE_ENV === 'development';
  const monitor = diagnostics = new ServiceDiagnostics(repositoryRoot,'admin',development,endpoints.telemetry,workspaceRoot);
  process.on('uncaughtExceptionMonitor',error => monitor.reporter.fault('unhandled',error,true));
  const { host, port: listenPort } = readListenerConfig('admin', development);

  const adminPath = readRequiredEnv('CLOSECHAT_ADMIN_PATH');
  const adminOrigins = development
    ? undefined
    : readOriginList(process.env, 'CLOSECHAT_ADMIN_URL', 'CLOSECHAT_ADMIN_ORIGINS');
  // dev:build keeps the development settings but serves the built tree.
  const serveBuilt = !development || process.env.CLOSECHAT_DEV_SERVE_BUILT === '1';
  const webRoot = serveBuilt
    ? (process.env.CLOSECHAT_ADMIN_WEB_ROOT?.trim() || join(repositoryRoot, 'packages', 'frontend', 'dist-admin'))
    : undefined;

  const targets = resolveDatabaseTargets(process.env, false, ['business', 'audit']);
  if (targets.some(target => target.client !== 'mysql')) throw new Error('管理端运行需要 MySQL 仓储');
  const business = mysqlPool(targets[0]!, 8);
  const audit = mysqlPool(targets[1]!, 4);

  const plugins = new PluginRegistry(business,undefined,()=>catalog.notify());
  const checked: string[] = [];
  let schemaVersion = '';
  try {
    for (const [role, target, pool] of [['business', targets[0]!, business], ['audit', targets[1]!, audit]] as const) {
      if (target.client !== 'mysql') throw new Error('Invalid runtime database dialect');
      const connection = await pool.getConnection();
      try {
        const [rows] = await connection.query('SELECT DATABASE() AS name, VERSION() AS version');
        const info = (rows as Array<{ name: string; version: string }>)[0];
        if (!info || info.name !== target.name) throw new Error('Unexpected database for ' + role);
        const plan = planSchema('mysql', databaseSchema[role], await readMySqlSchema(connection, target.name));
        const { pending: missing, pluginsReady } = checkStartupSchema(role, plan);
        if (role === 'business') {
          plugins.setReady(pluginsReady);
          await plugins.note('host', !pluginsReady ? '插件管理等待结构升级'
            : missing.length ? '管理插件目录已装载，日志表待同步' : '管理插件目录已装载');
        }
        checked.push(role + '=' + info.name + '@' + target.host + ':' + target.port);
        schemaVersion = info.version;
      } finally {
        connection.release();
      }
    }
  } catch (error) {
    await Promise.allSettled([business.end(), audit.end()]);
    throw error;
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
  const prefix=readRequiredEnv('CLOSECHAT_REDIS_PREFIX');
  const presence=new RedisPresence(redis,prefix);
  let events:ReturnType<typeof adminEvents>;
  const catalog=catalogBus(redis,prefix);
  const bus=deviceBus(redis,prefix,account=>events.notify(account));
  const directoryBus = deviceBus(redis,prefix,undefined,'directory.changed');
  const service = new AdminService({
    community: digest => communityCommand(business,digest),
    clearDetails: async account => {
      const [result] = await business.execute(`UPDATE profile_options SET details=NULL,revision=revision+1
        WHERE account_id=UUID_TO_BIN(?)`,[account]);
      await directoryBus.notify(account);
      return (result as {affectedRows:number}).affectedRows;
    },
    devices:{
      list:account=>listDevices(business,account,(a,d)=>presence.deviceStatus(a,d)),
      revoke:(account,id)=>terminateDevice(business,account,id),
      async changed(account){await events.notify(account);await bus.notify(account);},
    },
    plugins, store, audit: auditStore, adminSecret, kek, environment:new EnvironmentCommand(workspaceRoot,inherited,adminSecret),
    checkServices:serviceChecks({
      '业务库':async()=>{await business.query({sql:'SELECT 1',timeout:2000});return true;},
      '审计库':async()=>{await audit.query({sql:'SELECT 1',timeout:2000});return true;},
      'Redis':async()=>redis.status==='ready' && (await redis.ping())==='PONG',
    }),
    chat: chatMonitor(redis,prefix),
    engagement: activityReport(redis,prefix,business),
    overview: include => store.overview(include),
    activity: now => auditStore.activity(now),
    limiterMode: () => limiter.currentMode === 'memory' ? 'memory' : redis.status === 'ready' ? 'redis' : 'unavailable',
    limiter: { adminLogin: (address, username) => limiter.adminLogin(address, username) },
    auditBacklogLimit: 500,
  });

  await plugins.note('host', (plugins.ready ? '管理目录已载入，修订号 ' : '管理目录等待结构升级，修订号 ') + (await plugins.read()).revision);
  await store.ensureRootRow();
  const state = await store.readRootState();
  let initialToken:string | undefined;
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
      if (process.stderr.isTTY) initialToken=token;
    }
  }

  monitor.stage('database');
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
  monitor.stage('redis');
  if (limiter.currentMode === 'redis') log('redis', '← 连接正常', { address: redisHost });

  const devPage: { current?: DevPage } = {};
  const app = createAdminApp({
    diagnostics:monitor,
    service, adminPath, isProduction: !development,
    ...(webRoot ? { webRoot } : {}),
    ...(adminOrigins ? { adminOrigins } : {}) ,
    devPage: () => devPage.current,
  });
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, app.callback());
  events=adminEvents(server,ADMIN_API_BASE,async(req,account)=>{
    const origin=req.headers.origin;
    if(!origin||!(development?['http://'+req.headers.host,'https://'+req.headers.host]:adminOrigins??[]).includes(origin))throw Error();
    const session=await service.readSession(cookieValue(req.headers.cookie,ADMIN_SESSION_COOKIE),false);
    if(!session)throw Error();
    await service.authorizeDevices(await service.actorFor(session.accountId),account);
  });
  if(redis.status==='ready')await bus.start(()=>void events.notify());
  if (!serveBuilt) {
    devPage.current = await startDevPage({
      workspaceRoot:repositoryRoot,
      frontendRoot: join(repositoryRoot, 'packages', 'frontend'),
      entry: 'admin.html',
      mount: adminPath,
      configFile: join(repositoryRoot, 'packages', 'frontend', 'vite.admin.config.ts'),
      server,
      port: listenPort,
    });
  }
  await once(server.listen(listenPort, host), 'listening');
  monitor.ready();
  log('boot','管理服务已启动',{pid:process.pid,page:serveBuilt?'built':'dev'});
  if (!development || !process.argv.includes('--dev-group')) {
    console.log(entryLines({name:'admin',host,port:listenPort,path:adminPath+'/',state:'已就绪',
      ...(adminOrigins ? {publicOrigin:adminOrigins[0]!} : {})}).join('\n'));
  }
  if (initialToken) {
    console.error('\n'+heading('根管理员初始化令牌',process.stderr)+'\n  '+initialToken+'\n  60 分钟内有效，注册后失效。');
    initialToken=undefined;
  }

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
    events.close();bus.close();directoryBus.close();
    clearInterval(sweepTimer);
    await service.drainAudit().catch(() => undefined);
    await devPage.current?.close().catch(() => undefined);
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await Promise.allSettled([business.end(), audit.end()]);
    await monitor.reporter.close();
  };
  const signal = () => { void stop().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
}

(process.argv[2]==='--setup' ? setup() : main()).catch(async (error) => {
  await diagnostics?.failed(error);
  log('error', '管理端启动失败', { reason: error instanceof Error ? error.message : 'unknown error' });
  process.exitCode = error instanceof SchemaReviewRequired ? SchemaReviewRequired.exitCode : 1;
});
