/*
 * Koa application for the administration console: fixed API paths, strict same-origin
 * writes, HttpOnly session cookie and a single error envelope. The console is served
 * from its own origin; the chat ingress never mounts these routes.
 */
import { isPluginPage } from '@closechat/shared/endpoints';
import Koa from 'koa';
import { bodyParser } from '@koa/bodyparser';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EnvironmentCommand, EnvironmentError } from '../env-command.ts';
import { EnvironmentDocument } from '../env-document.ts';
import { renderEnvExample } from '../config-schema.ts';
import { canonicalIp, originFor } from '../listener.ts';
import type { ConfigDraft, InstallationFields, InstallationPlan } from '@closechat/shared/admin';
import type { installationDatabase } from './setup-database.ts';
import send from 'koa-send';
import { adminRoles, auditOutcomes, directoryOrders, directoryRoles, grantStates, invitationStates, recordOrders, userStatuses } from '@closechat/shared/admin';
import { ADMIN_ACTION_TOKEN_HEADER, ADMIN_API_BASE, ADMIN_EP, ADMIN_REQUEST_HEADER, ADMIN_SESSION_COOKIE } from '@closechat/shared/admin';
import { AdminError, type AdminService } from './admin-service.ts';
import type { AdminSessionRecord } from './admin-store.ts';
import type { DevPage } from '../dev-page.ts';

export interface AdminAppDependencies {
  diagnostics?: import('../sentry.ts').ServiceDiagnostics;
  service: AdminService;
  adminPath: string;
  webRoot?: string;
  adminOrigins?: readonly string[];
  /** Development only: serves the console UI and its hot reload socket on this listener. */
  devPage?: () => DevPage | undefined;
  isProduction: boolean;
}

interface RouteContext {
  params: Record<string, string>;
  body: Record<string, unknown>;
  session: AdminSessionRecord | null;
  ctx: Koa.Context;
}

type Handler = (input: RouteContext) => Promise<void>;
type Route = { method: string; pattern: RegExp; keys: string[]; handler: Handler; session: boolean };

function option<const T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  const choice = allowed.find(item => item === value);
  if (!choice) throw new AdminError('invalid_filter', 400, '筛选条件无效');
  return choice;
}

const limitOf = (value: unknown, fallback: number, max: number): number => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
};
const offsetOf = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

export function cookieValue(header: string | undefined, name: string): string {
  if (!header) return '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return '';
}

function sessionCookie(token: string, maxAgeSeconds: number, isProduction: boolean, path: string): string {
  const parts = [ADMIN_SESSION_COOKIE + '=' + encodeURIComponent(token), 'Path=' + path, 'HttpOnly', 'SameSite=Strict', 'Max-Age=' + maxAgeSeconds];
  if (isProduction) parts.push('Secure');
  return parts.join('; ');
}

function compile(pattern: string): RegExp {
  return new RegExp('^' + pattern.replace(/:[A-Za-z]+/g, '([^/]+)') + '$');
}

export function createAdminApp(dependencies: AdminAppDependencies): Koa {
  const { service, adminPath, isProduction } = dependencies;
  const routes: Route[] = [];
  const route = (method: string, path: string, handler: Handler, session = true) => {
    const keys = [...path.matchAll(/:([A-Za-z]+)/g)].map(match => match[1]!);
    routes.push({ method, pattern: compile(path), keys, handler, session });
  };

  const wrap = (handler: (input: RouteContext) => Promise<unknown>): Handler => async (input) => {
    const data = await handler(input);
    input.ctx.status = 200;
    input.ctx.body = { code: 0, message: 'ok', data: data ?? null };
  };

  route('GET', ADMIN_EP.bootstrapState, wrap(async () => ({ ...(await service.bootstrapState()), time: Date.now() })), false);
  route('POST', ADMIN_EP.bootstrapRedeem, wrap(async ({ body }) => service.bootstrap({
    token: body.token, username: body.username, password: body.password,
    mfa_secret: body.mfa_secret, mfa_code: body.mfa_code,
  })), false);

  route('POST', ADMIN_EP.login, async ({ ctx, body }) => {
    const result = await service.login({
      username: body.username, password: body.password, totp: body.totp, ip: ctx.request.ip,
    });
    if ('status' in result) {
      ctx.status = 428;
      ctx.body = { code: 'mfa_enrollment_required', message: '需要先绑定二次验证', data: { ticket: result.ticket, server_time: Date.now() } };
      return;
    }
    ctx.set('set-cookie', sessionCookie(result.token, Math.floor(service.sessionTtlMs / 1000), isProduction, adminPath));
    ctx.body = { code: 0, message: '登录成功', data: { actor: result.actor, expires_at: result.expiresAt } };
  }, false);

  route('POST', ADMIN_EP.mfaEnroll, async ({ ctx, body }) => {
    const result = await service.enrollMfa({ ticket: body.ticket, secret: body.secret, code: body.code, ip: ctx.request.ip });
    ctx.set('set-cookie', sessionCookie(result.token, Math.floor(service.sessionTtlMs / 1000), isProduction, adminPath));
    ctx.body = { code: 0, message: '二次验证已绑定', data: { actor: result.actor, expires_at: result.expiresAt } };
  }, false);

  route('POST', ADMIN_EP.logout, async ({ ctx, session }) => {
    if (session) {
      const actor = await service.actorFor(session.accountId).catch(() => null);
      await service.revokeSession(session);
      if (actor) await service.recordLogout(actor.account_id);
    }
    ctx.set('set-cookie', sessionCookie('', 0, isProduction, adminPath));
    ctx.body = { code: 0, message: '已退出', data: null };
  });

  route('GET', ADMIN_EP.me, wrap(async ({ session }) => {
    const actor = await service.actorFor(session!.accountId);
    return { actor, expires_in_ms: Math.max(0, session!.expiresAt - Date.now()) };
  }));

  route('GET', ADMIN_EP.engagement, wrap(async ({ session }) =>
    service.engagement(await service.actorFor(session!.accountId))));
  route('GET', ADMIN_EP.diagnostics, wrap(async ({session}) => {
    await service.actorFor(session!.accountId);
    return dependencies.diagnostics?.snapshot() ?? null;
  }));
  route('GET', ADMIN_EP.overview, wrap(async ({ session }) =>
    service.overview(await service.actorFor(session!.accountId))));
  route('GET', ADMIN_EP.environment, wrap(async ({ session }) =>
    service.environment(await service.actorFor(session!.accountId))));
  route('POST', ADMIN_EP.environmentDocument, wrap(async ({ session, body }) =>
    service.environmentDocument(await service.actorFor(session!.accountId), body.draft)));
  route('POST', ADMIN_EP.testEnvironment, wrap(async ({ session, body }) =>
    service.testEnvironment(await service.actorFor(session!.accountId), body.draft, body.trial)));
  route('POST', ADMIN_EP.previewEnvironment, wrap(async ({ session, body }) =>
    service.previewEnvironment(await service.actorFor(session!.accountId), body.draft)));
  route('POST', ADMIN_EP.environment, wrap(async ({ session, body, ctx }) =>
    service.applyEnvironment(await service.actorFor(session!.accountId), body, ctx.state.requestId)));

  route('POST', ADMIN_EP.reauth, wrap(async ({ session, body }) => {
    const actor = await service.actorFor(session!.accountId);
    return service.reauth(actor, { password: body.password, totp: body.totp, action: body.action, target_id: body.target_id });
  }));

  route('GET', ADMIN_EP.pluginLogs, wrap(async ({ session }) =>
    service.pluginLogs(await service.actorFor(session!.accountId))));

  for (const method of ['GET','POST']) {
    route(method, ADMIN_EP.plugins, wrap(async ({ session, body }) =>
      service.plugins(await service.actorFor(session!.accountId), method === 'POST' ? body : undefined)));
  }

  for (const method of ['GET','POST']) {
    route(method, ADMIN_EP.communitySchema, wrap(async ({ session, body, ctx }) => {
      ctx.set('cache-control','no-store');
      return service.communitySchema(await service.actorFor(session!.accountId),method==='POST'?body:undefined);
    }));
    route(method, ADMIN_EP.pluginSchema, wrap(async ({ ctx,session, body }) =>
      service.pluginSchema(await service.actorFor(session!.accountId),method==='POST'?body.plugin_id:ctx.query.plugin_id,
        method === 'POST' ? body : undefined)));
  }

  route('GET', ADMIN_EP.users, wrap(async ({ session, ctx }) => {
    const actor = await service.actorFor(session!.accountId);
    const query = typeof ctx.query.query === 'string' ? ctx.query.query.trim().toLowerCase() : '';
    if (query.length > 48 || /[\x00-\x1F]/.test(query)) throw new AdminError('invalid_query', 400, '请输入用户名或昵称开头');
    return service.listUsers(actor, {
      picker: ctx.query.picker === '1',
      status: option(ctx.query.status, userStatuses), role: option(ctx.query.role, directoryRoles),
      order: option(ctx.query.order, directoryOrders),
      query, limit: ctx.query.picker === '1' ? limitOf(ctx.query.limit, 8, 8) : limitOf(ctx.query.limit, 20, 100), offset: offsetOf(ctx.query.offset),
    });
  }));

  route('POST', ADMIN_EP.users + '/:id/details/clear', wrap(async ({ session, body, params }) => {
    await service.clearDetails(await service.actorFor(session!.accountId),params.id!,String(body.action_token ?? ''));
    return null;
  }));

  route('PATCH', ADMIN_EP.users + '/:id/profile', wrap(async ({ session, body, params }) => {
    const actor = await service.actorFor(session!.accountId);
    await service.updateUserProfile(actor, {
      accountId: params.id!, nickname: body.nickname, avatar: body.avatar, actionToken: String(body.action_token ?? ''),
    });
    return null;
  }));

  for(const method of ['GET','POST']){
    route(method,ADMIN_EP.users+'/:id/devices',wrap(async({session,body,params,ctx})=>{
      ctx.set('cache-control','no-store');
      const actor=await service.actorFor(session!.accountId);
      return method==='GET'?service.userDevices(actor,params.id!):
        service.userDevices(actor,params.id!,String(body.login??''),String(body.action_token??''));
    }));
  }

  route('POST', ADMIN_EP.users + '/:id/status', wrap(async ({ session, body, params }) => {
    const actor = await service.actorFor(session!.accountId);
    await service.setUserStatus(actor, {
      accountId: params.id!, status: body.status, actionToken: String(body.action_token ?? ''),
    });
    return null;
  }));

  route('GET', ADMIN_EP.invitations, wrap(async ({ session, ctx }) => {
    const actor = await service.actorFor(session!.accountId);
    return service.listInvitations(actor, {
      status: option(ctx.query.status, invitationStates), mine: option(ctx.query.mine, ['1']),
      order: option(ctx.query.order, recordOrders), limit: limitOf(ctx.query.limit, 20, 100), offset: offsetOf(ctx.query.offset) });
  }));

  route('POST', ADMIN_EP.invitations, wrap(async ({ session, body }) => {
    const actor = await service.actorFor(session!.accountId);
    return service.createInvitation(actor, {
      maxUses: body.max_uses, lifetimeHours: body.lifetime_hours, actionToken: String(body.action_token ?? ''),
    });
  }));

  route('POST', ADMIN_EP.invitations + '/:id/revoke', wrap(async ({ session, body, params }) => {
    const actor = await service.actorFor(session!.accountId);
    await service.revokeInvitation(actor, { invitationId: params.id!, actionToken: String(body.action_token ?? '') });
    return null;
  }));

  route('GET', ADMIN_EP.grants, wrap(async ({ session, ctx }) => {
    const actor = await service.actorFor(session!.accountId);
    return service.listGrants(actor, {
      status: option(ctx.query.status, grantStates), role: option(ctx.query.role, adminRoles),
      order: option(ctx.query.order, recordOrders), limit: limitOf(ctx.query.limit, 20, 100), offset: offsetOf(ctx.query.offset) });
  }));

  route('POST', ADMIN_EP.grants, wrap(async ({ session, body }) => {
    const actor = await service.actorFor(session!.accountId);
    return service.createGrant(actor, {
      username: body.username, role: body.role, expiresInDays: body.expires_in_days,
      actionToken: String(body.action_token ?? ''),
    });
  }));

  route('POST', ADMIN_EP.grants + '/:id/revoke', wrap(async ({ session, body, params }) => {
    const actor = await service.actorFor(session!.accountId);
    await service.revokeGrant(actor, { grantId: params.id!, actionToken: String(body.action_token ?? '') });
    return null;
  }));

  route('GET', ADMIN_EP.audit, wrap(async ({ session, ctx }) => {
    const actor = await service.actorFor(session!.accountId);
    const action = typeof ctx.query.action === 'string' && ctx.query.action.length <= 96 ? ctx.query.action : null;
    const parseTime = (value: unknown) => {
      if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return null;
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    };
    const from = parseTime(ctx.query.from);
    const to = parseTime(ctx.query.to);
    if (ctx.query.from !== undefined && from === null || ctx.query.to !== undefined && to === null || from !== null && to !== null && from >= to) {
      throw new AdminError('invalid_date_range', 400, '审计时间范围无效');
    }
    const actorId = ctx.query.actor_id;
    if (actorId !== undefined && (typeof actorId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(actorId)))
      throw new AdminError('invalid_actor', 400, '请选择有效的操作者');
    return service.listAudit(actor, { outcome: option(ctx.query.outcome, auditOutcomes),
      actorId: actorId ?? null, limit: limitOf(ctx.query.limit, 30, 200), offset: offsetOf(ctx.query.offset), action, from, to });
  }));

  route('GET', ADMIN_EP.auditExport, async ({ ctx, session }) => {
    const actor = await service.actorFor(session!.accountId);
    const hours = limitOf(ctx.query.since_hours, 168, 24 * 365);
    const result = await service.exportAudit(actor, { sinceHours: hours });
    ctx.status = 200;
    ctx.type = 'application/x-ndjson';
    ctx.set('content-disposition', 'attachment; filename="closechat-audit.ndjson"');
    ctx.body = result.lines.join('\n') + (result.lines.length ? '\n' : '');
  });

  route('POST', ADMIN_EP.rootTransfer, wrap(async ({ session, body }) => {
    const actor = await service.actorFor(session!.accountId);
    await service.transferRoot(actor, {
      targetUsername: body.target_username, confirmation: body.confirmation, actionToken: String(body.action_token ?? ''),
    });
    return null;
  }));

  return administrationHttp(dependencies,routes);
}

// This process never constructs a business service, reads prior credentials or issues a session.
export function createInstallationApp(options:{
  root:string; webRoot:string; adminPath:string; key:string; expires:number;
  proposed:Record<string,string>; sandbox?:boolean; saved:(ready:boolean)=>void; active?:()=>boolean;
  startup?: InstallationFields['startup'];
  database?:ReturnType<typeof installationDatabase>;
  rehearsal?:{initial:string; validate:(values:NodeJS.ProcessEnv)=>void};
}) {
  const {root,webRoot,adminPath,proposed} = options;
  const command = new EnvironmentCommand(root,{});
  const original = options.rehearsal?.initial ?? renderEnvExample();
  const pristine = () => readFileSync(join(root,'.env'),'utf8')===original;
  if (!pristine()) throw Error('首次配置仅适用于未编辑的新实例');
  const {revision,fields} = command.snapshot(true);
  // Only the schema's form controls are available here. The runtime mode and
  // development overrides belong to the launcher, never to the setup request.
  const visible = fields.filter(field=>field.editable && field.key!=='NODE_ENV' && !field.key.startsWith('CLOSECHAT_DEV_'))
    .map(field=>proposed[field.key] ? {...field,fallback:proposed[field.key]!} : field);
  const editor = new EnvironmentDocument(original,visible,false);
  let used = false;
  let preview = '';
  let reviewed:InstallationPlan | undefined;
  let busy = false;
  const active=()=>!used && Date.now()<options.expires && options.active?.()!==false && pristine();
  const completed=(response:import('node:http').ServerResponse,ready:boolean)=>{
    used=true;
    // Once committed, release the listener even if the browser disconnects before finish.
    const finish=()=>{
      response.off('finish',finish).off('close',finish);
      options.saved(ready);
    };
    if (response.destroyed) finish();
    else response.once('finish',finish).once('close',finish);
  };
  const setup:Handler = async ({ctx,body}) => {
    if (ctx.get('origin')!=='http://'+ctx.host || typeof body.key!=='string' || !/^[\w-]{43}$/.test(body.key) ||
        !timingSafeEqual(Buffer.from(body.key),Buffer.from(options.key)))
      throw new AdminError('setup_denied',403,'请核对安装终端中的配置密钥');
    if (busy) throw new AdminError('setup_busy',409,'正在检查或同步数据库，请稍后再试');
    if (!active())
      throw new AdminError('setup_expired',409,'本次配置已结束，请运行 clct status 核对状态');
    if (body.action==='skip' && body.confirm===true) {
      ctx.body={code:0,data:{saved:false}};
      completed(ctx.res,false);
      return;
    }
    if (!Object.hasOwn(body,'draft')) {
      ctx.body = {code:0,data:{revision,fields:visible,proposed,sandbox:!!options.sandbox,startup:options.startup,
        rehearsal:!!options.rehearsal}};
      return;
    }
    const input = body.draft as ConfigDraft;
    if (!input || input.revision!==revision || input.document!==undefined || input.fill!==false ||
      !input.changes || typeof input.changes!=='object' || Array.isArray(input.changes) ||
      [...Object.keys(input.changes),...Object.keys(input.replacements??{})].some(key=>!visible.some(field=>field.key===key)))
      throw new AdminError('setup_invalid',400,'请只修改首次配置中的字段');
    const draft = {...input,changes:{...input.changes,NODE_ENV:'production'}};
    try {
      if (!Object.hasOwn(body,'target')) {
        if (body.action==='test') {
          ctx.body={code:0,data:command.test(draft,true)};
          return;
        }
        if (body.action==='document') {
          // The setup editor can only round-trip public form fields. The
          // installer never accepts a file or protected lines for publication.
          command.test(draft,true);
          if (body.text===undefined) {
            ctx.body={code:0,data:{document:editor.render(editor.text,input.changes)}};
          } else {
            if (typeof body.text!=='string') throw new EnvironmentError('configuration_format');
            const {values}=editor.restore(body.text);
            const changes=Object.fromEntries(visible
              .filter(field=>field.policy!=='secret' && field.value!==null && values[field.key]!==field.value)
              .map(field=>[field.key,values[field.key]]));
            ctx.body={code:0,data:{changes}};
          }
          return;
        }
        if (body.action!==undefined) throw new AdminError('setup_invalid',400,'请先预览配置');
        const plan = command.preview(draft,true);
        options.rehearsal?.validate(command.installationValues(draft,plan.target));
        preview = plan.target;
        reviewed=undefined;
        ctx.body = {code:0,data:plan};
        return;
      }
      if (!preview || body.target!==preview) throw new EnvironmentError('configuration_stale');
      const values=command.installationValues(draft,preview);
      options.rehearsal?.validate(values);
      if (body.action!==undefined) {
        const database=options.database;
        if (!database || options.sandbox || (body.action!=='plan' && body.action!=='sync'))
          throw new AdminError('setup_invalid',400,'当前配置不支持数据库同步');
        busy=true;
        try {
          if (body.action==='plan') {
            reviewed=undefined;
            const result=await database.plan(values);
            if (!active()) throw new EnvironmentError('configuration_stale');
            reviewed=result;
            ctx.body={code:0,data:result};
            return;
          }
          if (!reviewed || !/^[0-9a-f]{64}$/.test(reviewed.digest) || body.digest!==reviewed.digest ||
              body.confirm!==true || (body.startServices===true)!==(options.startup==='managed') ||
              reviewed.plans.some(item=>item.blockers.length))
            throw new AdminError('setup_stale',409,'请重新检查并确认数据库同步计划');
          const plan=reviewed;
          reviewed=undefined;
          if (plan.plans.some(item=>item.actions.length)) await database.apply(values,plan.digest);
          else if ((await database.plan(values)).digest!==plan.digest)
            throw new AdminError('setup_stale',409,'数据库结构已变更，请重新检查');
          if (!active()) throw new EnvironmentError('configuration_stale');
        } catch (error) {
          if (error instanceof AdminError || error instanceof EnvironmentError) throw error;
          throw new AdminError('setup_database',409,body.action==='plan'
            ? '无法读取数据库结构。请核对库名、连接和账号权限。'
            : '同步未完成。已执行的变更会保留，请重新检查数据库。');
        } finally { busy=false; }
      }
      command.apply(draft,preview,'cli',true);
      // Listener preferences only cover the interval before the first save.
      if (!options.sandbox && !options.rehearsal) {
        try { rmSync(join(root,'.local/setup-listeners.json'),{force:true}); }
        catch { /* The committed environment takes precedence. */ }
      }
      ctx.body = {code:0,data:{saved:true}};
      completed(ctx.res,body.action==='sync');
    } catch (error) {
      if (!(error instanceof EnvironmentError)) throw error;
      throw new AdminError(error.message,400,'请核对配置并重新预览',error.fields);
    }
  };
  return administrationHttp({adminPath,webRoot,isProduction:true},[
    {method:'GET',pattern:compile(ADMIN_EP.bootstrapState),keys:[],session:false,handler:async ({ctx})=>{
      ctx.body = {code:0,data:{setup:true,time:Date.now()}};
    }},
    {method:'POST',pattern:compile(ADMIN_EP.setup),keys:[],session:false,handler:setup},
  ]);
}

function administrationHttp(dependencies:Omit<AdminAppDependencies,'service'> & {service?:AdminService},routes:Route[]) {
  const {service,adminPath,webRoot,adminOrigins,devPage,isProduction} = dependencies;
  const app = new Koa();
  app.proxy = false;
  if (dependencies.diagnostics) app.use(dependencies.diagnostics.middleware);
  app.use(async (ctx, next) => {
    ctx.state.requestId = randomUUID();
    ctx.set('x-request-id', ctx.state.requestId);
    ctx.set('cache-control', 'no-store');
    ctx.set('x-content-type-options', 'nosniff');
    ctx.set('referrer-policy', 'no-referrer');
    if (!service) {
      ctx.set('content-security-policy',"default-src 'self'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'");
      // Each accepted socket knows exactly which local IP the browser reached.
      // A wildcard listener must not make arbitrary Host headers trustworthy.
      const {localAddress,localPort}=ctx.req.socket;
      const ip=canonicalIp(localAddress??'');
      if (!ip || !localPort || 'http://'+ctx.host!==originFor(ip,localPort)) { ctx.status=403; return; }
    }
    try {
      await next();
    } catch (error) {
      if (error instanceof AdminError) {
        ctx.status = error.status;
        ctx.body = {
          code: error.code, message: error.message,
          data: (error.fields || error.details) ? { ...(error.fields ? { fields: error.fields } : {}), ...error.details } : null,
          request_id: ctx.state.requestId,
        };
        return;
      }
      if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' && error.status < 500) {
        ctx.status = error.status;
        ctx.body = { code: 'invalid_request', message: '请求格式不正确', data: null, request_id: ctx.state.requestId };
        return;
      }
      dependencies.diagnostics?.reporter.fault('http',error);
      console.error(new Date().toISOString() + ' [admin] request failed · request_id=' + ctx.state.requestId);
      ctx.status = 503;
      ctx.body = { code: 'service_unavailable', message: '管理服务暂时不可用', data: null, request_id: ctx.state.requestId };
    }
  });

  const parseConfig = bodyParser({ enableTypes:['json'], jsonLimit:'2304kb', jsonStrict:true, encoding:'utf-8' });
  const parseProfile = bodyParser({ enableTypes:['json'], jsonLimit:'700kb', jsonStrict:true, encoding:'utf-8' });
  const parsePlugin = bodyParser({ enableTypes:['json'], jsonLimit:'2mb', jsonStrict:true, encoding:'utf-8' });
  const parseJson = bodyParser({ enableTypes: ['json'], jsonLimit: '32kb', jsonStrict: true, encoding: 'utf-8' });

  app.use(async (ctx) => {
    if (ctx.method === 'GET' && ctx.path === '/health/live') {
      ctx.body = { code: 0, message: 'ok', data: { status: 'live', service: service?'admin':'setup', pid: process.pid } };
      return;
    }
    if (ctx.path.startsWith(ADMIN_EP.bootstrapState.split('/bootstrap')[0]!)) {
      if (ctx.method !== 'GET' && ctx.get(ADMIN_REQUEST_HEADER) !== '1') {
        ctx.status = 403;
        ctx.body = { code: 'request_header_required', message: '缺少管理请求标记', data: null, request_id: ctx.state.requestId };
        return;
      }
      if (ctx.method !== 'GET') {
        const origin = ctx.get('origin');
        const host = ctx.get('host');
        // Production accepts only configured origins; the Host fallback exists for the
        // development page, where the bind address is not what the browser used.
        const allowed = new Set([...(adminOrigins ?? []),
          ...(devPage ? [host ? 'http://' + host : '', host ? 'https://' + host : ''] : [])].filter(Boolean) as string[]);
        if (origin && (service?!allowed.has(origin):origin!=='http://'+host)) {
          ctx.status = 403;
          ctx.body = { code: 'origin_rejected', message: '来源不被接受', data: null, request_id: ctx.state.requestId };
          return;
        }
        if (!ctx.is('application/json')) {
          ctx.status = 415;
          ctx.body = { code: 'unsupported_media_type', message: '需要 application/json', data: null, request_id: ctx.state.requestId };
          return;
        }
        const profile = ctx.method === 'PATCH' && ctx.path.startsWith(ADMIN_EP.users + '/') && ctx.path.endsWith('/profile');
        const config = [ADMIN_EP.environment, ADMIN_EP.environmentDocument, ADMIN_EP.testEnvironment, ADMIN_EP.previewEnvironment].some(path=>ctx.path === path);
        await (ctx.path === ADMIN_EP.plugins ? parsePlugin : profile ? parseProfile : config ? parseConfig : parseJson)(ctx, async () => {});
      }
      const match = routes.find(entry => entry.method === ctx.method && entry.pattern.test(ctx.path));
      if (!match) {
        ctx.status = 404;
        ctx.body = { code: 'not_found', message: '接口不存在', data: null, request_id: ctx.state.requestId };
        return;
      }
      const params: Record<string, string> = {};
      const values = match.pattern.exec(ctx.path) ?? [];
      match.keys.forEach((key, index) => { params[key] = decodeURIComponent(values[index + 1] ?? ''); });
      let session: AdminSessionRecord | null = null;
      if (match.session) {
        if (!service) throw new AdminError('admin_session_required',401,'管理服务尚未启动');
        const token = cookieValue(ctx.get('cookie'), ADMIN_SESSION_COOKIE);
        session = await service.readSession(token);
        if (!session) {
          ctx.status = 401;
          ctx.body = { code: 'admin_session_required', message: '管理会话已失效，请重新登录', data: null, request_id: ctx.state.requestId };
          return;
        }
        // The row slides on every request; the cookie must slide with it or the browser
        // drops a session the server still considers active.
        ctx.set('set-cookie', sessionCookie(token, Math.floor(service.sessionTtlMs / 1000), isProduction, adminPath));
      }
      const body = (ctx.request.body ?? {}) as Record<string, unknown>;
      await match.handler({ ctx, params, body, session });
      return;
    }
    if (devPage && (ctx.method === 'GET' || ctx.method === 'HEAD') && !ctx.path.startsWith(ADMIN_API_BASE)) {
      const page = devPage();
      if (page) {
        ctx.respond = false;
        const handled = await new Promise<boolean>((done) => {
          let settled = false;
          const finish = (value: boolean) => { if (!settled) { settled = true; done(value); } };
          ctx.res.once('finish', () => finish(true));
          ctx.res.once('close', () => finish(true));
          page.handler(ctx.req, ctx.res, () => finish(false));
        });
        if (handled) return;
        ctx.respond = true;
      }
    }
    if (webRoot && (ctx.method === 'GET' || ctx.method === 'HEAD') && (ctx.path === '/' || ctx.path === adminPath || ctx.path.startsWith(adminPath + '/'))) {
      if (ctx.path === '/') { ctx.redirect(adminPath + '/'); return; }
      const relative = ctx.path.slice(adminPath.length).replace(/^\//, '');
      if (relative === '' || relative === 'index.html') {
        await send(ctx, 'admin.html', { root: webRoot });
        return;
      }
      if (relative.includes('.') && !isPluginPage(ctx.path, adminPath)) {
        await send(ctx, relative, { root: webRoot });
        return;
      }
      await send(ctx, 'admin.html', { root: webRoot });
      return;
    }
    if ((ctx.method === 'GET' || ctx.method === 'HEAD') && webRoot && ctx.path.startsWith('/assets/')) {
      await send(ctx, ctx.path.slice(1), { root: webRoot });
      return;
    }
    ctx.status = 404;
    ctx.body = { code: 'not_found', message: 'Not found', data: null, request_id: ctx.state.requestId };
  });
  return app;
}
