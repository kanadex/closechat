import { existsSync, readFileSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import type { AdminDiagnostics } from '@closechat/shared/admin';
import { join } from 'node:path';
import type Koa from 'koa';
import { SDK_VERSION, SentryReporter, publicEndpoint, type Policy, type Timing, type Stage, type HttpArea } from '@closechat/shared/sentry';
import { readBuild } from '../../../scripts/build/revision.ts';

export function readPolicies(root:string, development:boolean, local=true, instance = root) {
  const config = JSON.parse(readFileSync(join(root,'sentry.json'),'utf8'));
  const override = join(instance,'.local','sentry.json');
  const input = local && existsSync(override) ? {...config, ...JSON.parse(readFileSync(override,'utf8'))} : config;
  for (const key of ['enabled','errors','performance','sessions']) {
    if (typeof input[key] !== 'boolean') throw Error('sentry.json 字段无效 ' + key);
  }
  const { enabled, errors, performance, sessions, tracesSampleRate, dsn, serverDsn } = input;
  if (!(typeof tracesSampleRate === 'number' && tracesSampleRate >= 0 && tracesSampleRate <= 1)) {
    throw Error('sentry.json 采样率须在 0 与 1 之间');
  }
  for (const value of [dsn,serverDsn]) {
    if (typeof value !== 'string' || (value && !publicEndpoint(value))) throw Error('sentry.json 需要公开 DSN');
  }
  const browser:Policy = {enabled,errors,performance,sessions,tracesSampleRate,
    environment:development ? 'development' : 'production',dsn:enabled ? dsn : ''};
  return {browser, server:{...browser,dsn:enabled ? serverDsn || dsn : ''}};
}

// A bounded set of service areas keeps account names, identifiers and query strings out of traces.
function httpArea(path:string):HttpArea {
  const segment = /^\/(?:admin\/)?api\/v1\/([^/]+)/.exec(path)?.[1];
  switch (segment) {
    case 'login': case 'logout': case 'mfa': case 'reauth': return 'auth';
    case 'plugin': return 'plugins';
    case 'activity': return 'overview';
    case 'auth': case 'media': case 'stickers': case 'conversations':
    case 'plugins': case 'users': case 'environment': case 'overview': return segment;
    default: return 'other';
  }
}

function httpOutcome(status:number) {
  if (status >= 500) return 'internal_error';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 429) return 'resource_exhausted';
  return status >= 400 ? 'invalid_argument' : 'ok';
}

export class ServiceDiagnostics {
  readonly version:string;
  readonly reporter: SentryReporter;
  readonly browser: Policy;
  private stages:Timing[] = [];
  private previous = 0;
  private readonly endpoint: string;

  constructor(root:string, service:'chat'|'admin', development:boolean, endpoint:string, instance = root) {
    this.endpoint = endpoint;
    let config;
    try { config = readPolicies(root,development,true,instance); }
    catch {
      console.warn('[Sentry] 遥测配置无效，请检查 sentry.json 和本机覆盖文件。');
      const disabled:Policy = {enabled:false,errors:false,performance:false,sessions:false,dsn:'',
        tracesSampleRate:0,environment:development?'development':'production'};
      config = {server:disabled,browser:disabled};
    }
    this.browser = config.browser;
    const build = readBuild(root);
    this.version = build.display;
    this.reporter = new SentryReporter(service+'-server' as 'chat-server'|'admin-server',build.release,config.server,
      undefined,{system:process.platform,runtime:'Node.js/'+process.versions.node.split('.')[0]});
    this.stage('settings');
  }

  stage(stage:Stage) {
    const end = performance.now();
    this.stages.push({stage,start:this.previous,end});
    this.previous = end;
  }

  ready() {
    this.stage('listener');
    this.reporter.trace('server.startup',0,this.previous,this.stages);
  }

  async failed(error:unknown) {
    this.reporter.fault('startup', error, true);
    this.reporter.trace('server.startup',0,performance.now(),this.stages,'internal_error');
    await this.reporter.close();
  }

  snapshot():AdminDiagnostics {
    const {policy,release,active,delivery,uid} = this.reporter;
    const {rss,heapUsed,heapTotal,external} = process.memoryUsage();
    const {enabled,errors,performance,sessions,tracesSampleRate,environment} = policy;
    return {version:this.version,release,environment,sdkVersion:SDK_VERSION,active,delivery:{...delivery},
      ...(active ? {uid} : {}),enabled,configured:!!policy.dsn,errors,performance,sessions,tracesSampleRate,
      runtime:process.version,platform:process.platform,osRelease:osRelease(),arch:process.arch,
      uptime:Math.floor(process.uptime()),memory:{rss,heapUsed,heapTotal,external},startupDurationMs:Math.round(this.previous),
      stages:this.stages.map(({stage,start,end})=>({stage,ms:Math.round(end-start)}))};
  }

  middleware: Koa.Middleware = async (ctx,next) => {
    if (ctx.method === 'GET' && ctx.path === this.endpoint) {
      ctx.set('cache-control','no-store');
      ctx.body = this.browser;
      return;
    }
    if (!ctx.path.startsWith('/api/') && !ctx.path.startsWith('/admin/api/')) return next();
    const start = performance.now();
    await next();
    this.reporter.trace('http.server',start,performance.now(),[],httpOutcome(ctx.status),undefined,
      {http:{area:httpArea(ctx.path),status:ctx.status}});
  };
}
