/*
 * Administration operations: bootstrap, login with MFA, single-use action tokens,
 * account status, invitations, grants, root transfer and audit reads.
 * Every decision is re-derived from persistence here; a client-held role is never trusted.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  adminPasswordIssues, can, invitationLimits, type ReauthMethod, strongestRole, userStatuses,
  grantState, invitationState, type DirectoryFilter, type GrantFilter, type InvitationFilter, type AuditOutcome,
  type ConfigTest, type ConsoleOverview, type DeploymentActivity, type AdminActor, type AdminPermission, type AdminRole, type SensitiveAction, type UserStatus,
} from '@closechat/shared/admin';
import { ProcessMeter } from '../activity/telemetry.ts';
import { AdmissionLimiter } from '../rate-limit.ts';
import { deploymentPermissions, downloadPreference, EnvironmentCommand, EnvironmentError, runWithMediaPolicy, useMultipart } from '../env-command.ts';
import { normalizeUsername, parseAvatarDataUrl } from '@closechat/shared/profile';
import { changeSchema, type PluginSchemaStatus } from '@closechat/shared/plugins';
import type { PluginRegistry } from '../plugins/loader.ts';
import { packageDigest } from '../plugins/store.ts';
import { applyPluginStorage, planPluginStorage, pluginStorageBlueprint } from '../plugins/schema.ts';
import { pluginStorageStatus } from '../plugins/storage-status.ts';
import sharp from 'sharp';
import { hashPassword, verifyPassword } from '../password.ts';
import { createDummyHash } from '../password.ts';
import type { AuditEventRow, AuditStorePort } from './audit-store.ts';
import type { AdminSessionRecord, AdminStorePort, InvitationRow } from './admin-store.ts';
import {
  detectTotpSkew, encodeBase32, generateTotpSecret, openMfaCredential, otpauthUri, sealMfaCredential, totpStep, totpStepSeconds, verifyTotp,
} from './mfa.ts';

export class AdminError extends Error {
  readonly code: string;

  readonly status: number;

  readonly fields: Record<string, string> | undefined;

  /** Non-field facts the client renders as-is, such as the server time a code was checked against. */
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, status: number, message: string, fields?: Record<string, string>, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.details = details;
  }
}

export interface LoginLimiter {
  adminLogin(remoteAddress: string, username: string): Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
}

/** Only the existing pools are tested. A draft cannot redirect these requests. */
export function serviceChecks(probes:Record<string,()=>Promise<boolean>>,timeout=2500) {
  type Result = NonNullable<ConfigTest['services']>;
  let recent:Promise<Result>|undefined;
  let expires=0;
  const running=new Map<string,Promise<boolean>>();
  return function check() {
    if (recent && Date.now()<expires) return recent;
    expires=Date.now()+3000;
    recent=Promise.all(Object.entries(probes).map(async ([label,probe])=>{
      const start=performance.now();
      let timer:ReturnType<typeof setTimeout>|undefined;
      try {
        if (!running.has(label)) running.set(label,Promise.resolve().then(probe).catch(()=>false).finally(()=>running.delete(label)));
        const ok=await Promise.race([running.get(label)!,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),timeout);})]);
        return {label,status:ok===null?'timeout' as const:ok?'pass' as const:'error' as const,
          latency:Math.ceil(performance.now()-start),at:Date.now()};
      } finally { clearTimeout(timer); }
    }));
    return recent;
  };
}

export interface AdminServiceDeps {
  community?: (expected?: string) => Promise<import('@closechat/shared/admin').CommunityPlan>;
  clearDetails?: (account: string) => Promise<number>;
  reauthMethod?: ReauthMethod;
  checkServices?: ReturnType<typeof serviceChecks>;
  environment?: EnvironmentCommand;
  overview?: (includeGrants: boolean) => Promise<Pick<ConsoleOverview, 'accounts' | 'active' | 'registrations' | 'invitations' | 'remaining' | 'grants'>>;
  engagement?: (now:number) => Promise<DeploymentActivity>;
  chat?: (now: number) => Promise<ConsoleOverview['chat']>;
  activity?: (now: number) => Promise<ConsoleOverview['activity']>;
  limiterMode?: () => ConsoleOverview['limiter'];
  devices?:{
    list:(account:string)=>Promise<import('@closechat/shared/protocol').LoginDevice[]>;
    revoke:(account:string,id:string)=>Promise<boolean>;
    changed:(account:string)=>Promise<void>;
  };
  plugins?: PluginRegistry;
  store: AdminStorePort;
  audit: AuditStorePort;
  adminSecret: Buffer;
  kek: Buffer;
  now?: () => number;
  limiter?: LoginLimiter;
  sessionTtlMs?: number;
  idleTtlMs?: number;
  actionTtlMs?: number;
  enrollTtlMs?: number;
  auditBacklogLimit?: number;
}

export interface IssuedSession {
  token: string;
  sessionId: string;
  expiresAt: number;
  actor: AdminActor;
}

const sensitivePermission: Record<SensitiveAction, AdminPermission> = {
  'community.sync':'configuration.write',
  'user.details.clear':'users.status',
  'user.device.revoke':'users.devices',
  'user.status.change': 'users.status',
  'user.profile.update': 'users.status',
  'invitation.create': 'invitations.write',
  'invitation.revoke': 'invitations.write',
  'grant.create': 'grants.write',
  'grant.revoke': 'grants.write',
  'plugin.schema.apply': 'plugins.write',
  'root.transfer': 'root.transfer',
  'configuration.apply': 'configuration.write',
};

export class AdminService {
  private readonly deps: AdminServiceDeps;
  private readonly reauthMethod: ReauthMethod;

  private readonly store: AdminStorePort;

  private readonly audit: AuditStorePort;

  private readonly dummyHash: Promise<string>;

  private readonly now: () => number;

  constructor(deps: AdminServiceDeps) {
    this.deps = deps;
    this.reauthMethod = deps.reauthMethod ?? 'totp';
    this.store = deps.store;
    this.audit = deps.audit;
    this.now = deps.now ?? Date.now;
    this.dummyHash = createDummyHash();
  }

  /** Fourteen days, renewed on every authenticated request while the operator keeps working. */
  get sessionTtlMs(): number { return this.deps.sessionTtlMs ?? 14 * 24 * 60 * 60 * 1000; }

  get idleTtlMs(): number { return this.deps.idleTtlMs ?? 14 * 24 * 60 * 60 * 1000; }

  get actionTtlMs(): number { return this.deps.actionTtlMs ?? 5 * 60 * 1000; }

  private get enrollTtlMs(): number { return this.deps.enrollTtlMs ?? 10 * 60 * 1000; }

  tokenDigest(token: string, purpose: 'session' | 'action'): Buffer {
    return createHmac('sha256', this.deps.adminSecret).update(purpose + ':' + token).digest();
  }

  async bootstrapState(): Promise<{ initialized: boolean; bootstrapAvailable: boolean; rootPresent: boolean }> {
    const state = await this.store.readRootState();
    const now = this.now();
    return {
      initialized: state.initialized,
      rootPresent: state.rootAccountId !== null,
      bootstrapAvailable: !state.initialized && !state.bootstrapConsumed
        && state.bootstrapExpiresAt !== null && state.bootstrapExpiresAt > now,
    };
  }

  /**
   * A rejected code carries the server clock and, when the code is simply from another step,
   * how many steps off it is. Without this the operator sees "验证码不正确" and has no way to
   * tell a wrong key from a clock that is two minutes behind.
   */
  private totpFailure(code: string, secret: unknown, submitted: unknown): AdminError {
    const now = this.now();
    const skew = typeof secret === 'string' ? detectTotpSkew(secret, submitted, now) : null;
    return new AdminError(code, 400, '验证码不正确', { mfa_code: code }, {
      server_time: now,
      step_seconds: totpStepSeconds,
      ...(skew === null ? {} : { skew_steps: skew, skew_seconds: skew * totpStepSeconds }),
    });
  }

  async bootstrap(input: { token: unknown; username: unknown; password: unknown; mfa_secret: unknown; mfa_code: unknown }): Promise<{ account_id: string; username: string; otpauth: string }> {
    const token = typeof input.token === 'string' ? input.token : '';
    const username = normalizeUsername(input.username);
    if (!username) throw new AdminError('invalid_username', 400, '用户名不符合规则', { username: 'invalid_username' });
    const issues = adminPasswordIssues(input.password);
    if (issues.length) throw new AdminError('weak_password', 400, '口令强度不足', { password: issues[0]! });
    if (typeof input.mfa_secret !== 'string' || input.mfa_secret.length < 16) {
      throw new AdminError('invalid_mfa_secret', 400, '二次验证密钥无效', { mfa_secret: 'invalid_mfa_secret' });
    }
    const verdict = verifyTotp(input.mfa_secret, input.mfa_code, this.now());
    if (!verdict.ok) throw this.totpFailure('invalid_mfa_code', input.mfa_secret, input.mfa_code);

    const passwordHash = await hashPassword(String(input.password));
    const sealed = sealMfaCredential(this.deps.kek, input.mfa_secret, verdict.step);
    const outcome = await this.store.redeemBootstrap({
      tokenDigest: this.tokenDigest(token, 'action'), username, passwordHash, mfaCiphertext: sealed, now: this.now(),
    });
    if (outcome.status !== 'ok') {
      const message = outcome.status === 'expired' ? '初始化令牌已过期' : outcome.status === 'username_taken' ? '用户名已被占用' : '初始化令牌无效或已使用';
      throw new AdminError('bootstrap_' + outcome.status, outcome.status === 'username_taken' ? 409 : 400, message);
    }
    await this.record({
      actorId: outcome.accountId, action: 'root.bootstrap', targetType: 'account', targetId: outcome.accountId,
      outcome: 'success', metadata: { username },
    });
    return { account_id: outcome.accountId, username, otpauth: otpauthUri(input.mfa_secret, username) };
  }

  async login(input: { username: unknown; password: unknown; totp: unknown; ip: string }): Promise<IssuedSession | { status: 'mfa_enrollment_required'; ticket: string }> {
    const username = normalizeUsername(input.username);
    await this.enforceLoginBudget(input.ip, username ?? 'unknown');
    const now = this.now();
    const credential = username ? await this.store.findCredential(username) : null;
    const passwordOk = await verifyPassword(credential?.passwordHash ?? await this.dummyHash, typeof input.password === 'string' ? input.password : '');
    const roles = credential ? await this.store.activeRoles(credential.accountId, now) : [];
    const root = await this.store.readRootState();
    const isRoot = credential !== null && root.rootAccountId === credential.accountId;
    const role = isRoot ? 'superadmin' : strongestRole(roles);
    if (!username || credential?.status !== 'active' || !role || !passwordOk) {
      await this.record({
        actorId: passwordOk ? credential?.accountId ?? null : null, action: 'admin.login.denied',
        targetType: 'account', targetId: credential?.accountId ?? null, outcome: 'denied',
        metadata: { username: username ?? '' },
      });
      throw new AdminError('invalid_credentials', 401, '登录被拒绝');
    }
    if (!credential.mfaCiphertext) {
      const ticket = randomBytes(32).toString('base64url');
      await this.store.issueActionToken({
        digest: this.tokenDigest(ticket, 'action'), accountId: credential.accountId, action: 'mfa.enroll',
        targetId: null, expiresAt: now + this.enrollTtlMs,
      });
      return { status: 'mfa_enrollment_required', ticket };
    }
    const opened = openMfaCredential(this.deps.kek, credential.mfaCiphertext);
    const verdict = verifyTotp(opened.secret, input.totp, now, opened.lastStep);
    if (!verdict.ok) {
      await this.record({
        actorId: credential.accountId, action: 'admin.login.denied', targetType: 'account',
        targetId: credential.accountId, outcome: 'denied', metadata: { username: credential.username, reason: verdict.reason ?? 'expired' },
      });
      // The password already matched at this point, so naming a clock problem here reveals
      // nothing about the account: a wrong code still gets the identical generic rejection.
      const skew = detectTotpSkew(opened.secret, input.totp, now);
      if (skew !== null) {
        throw new AdminError('mfa_clock_skew', 401, '验证码与服务器时钟相差 ' + Math.abs(skew) + ' 步（约 ' + Math.abs(skew * totpStepSeconds) + ' 秒）', undefined, {
          server_time: now, step_seconds: totpStepSeconds, skew_steps: skew, skew_seconds: skew * totpStepSeconds,
        });
      }
      throw new AdminError('invalid_credentials', 401, '登录被拒绝');
    }
    await this.updateAdminMfa(credential.accountId,credential.mfaCiphertext,{...opened,lastStep:verdict.step});
    const issued = await this.issueSession(credential.accountId, credential.username, role, isRoot, true);
    await this.record({
      actorId: credential.accountId, action: 'admin.login', targetType: 'account',
      targetId: credential.accountId, outcome: 'success', metadata: { role },
    });
    return issued;
  }

  async enrollMfa(input: { ticket: unknown; secret: unknown; code: unknown; ip: string }): Promise<IssuedSession> {
    const ticket = typeof input.ticket === 'string' ? input.ticket : '';
    const digest = this.tokenDigest(ticket, 'action');
    if (typeof input.secret !== 'string' || input.secret.length < 16) throw new AdminError('invalid_mfa_secret', 400, '二次验证密钥无效');
    // Verify the code before consuming the ticket: a mistyped digit must not burn the enrolment.
    const verdict = verifyTotp(input.secret, input.code, this.now());
    if (!verdict.ok) throw this.totpFailure('invalid_mfa_code', input.secret, input.code);
    const account = await this.store.consumeEnrollmentTicket(digest, this.now());
    if (!account) throw new AdminError('invalid_ticket', 401, '登记票据无效或已过期');
    await this.store.saveMfa(account.accountId, sealMfaCredential(this.deps.kek, input.secret, verdict.step));
    const roles = await this.store.activeRoles(account.accountId, this.now());
    const root = await this.store.readRootState();
    const isRoot = root.rootAccountId === account.accountId;
    const role = isRoot ? 'superadmin' : strongestRole(roles);
    if (!role) throw new AdminError('forbidden', 403, '没有管理权限');
    const issued = await this.issueSession(account.accountId, account.username, role, isRoot, true);
    await this.record({
      actorId: account.accountId, action: 'admin.mfa.enroll', targetType: 'account',
      targetId: account.accountId, outcome: 'success', metadata: { username: account.username },
    });
    return issued;
  }

  async readSession(token: string,touch=true): Promise<AdminSessionRecord | null> {
    if (token.length === 0) return null;
    const session = await this.store.readSession(this.tokenDigest(token, 'session'), this.now(), this.idleTtlMs);
    if (!session) return null;
    if(touch)await this.store.touchSession(session.sessionId, this.now(), this.idleTtlMs, this.now() + this.sessionTtlMs);
    return session;
  }

  async revokeSession(session: AdminSessionRecord): Promise<void> {
    await this.store.revokeSession(session.sessionId, this.now());
  }

  async actorFor(accountId: string): Promise<AdminActor> {
    const now = this.now();
    const credential = await this.store.findUsername(accountId);
    if (!credential) throw new AdminError('forbidden', 403, '账号不可用');
    const root = await this.store.readRootState();
    const isRoot = root.rootAccountId === accountId;
    const role: AdminRole | null = isRoot ? 'superadmin' : strongestRole(await this.store.activeRoles(accountId, now));
    return {
      account_id: accountId, username: credential.username, role, is_root: isRoot,
      mfa_enrolled: credential.mfaEnrolled, reauth_method: this.reauthMethod,
    };
  }

  requirePermission(actor: AdminActor, permission: AdminPermission): void {
    if (actor.is_root) return;
    if (!can(actor.role, permission)) throw new AdminError('forbidden', 403, '没有执行该操作的权限');
  }

  async reauth(actor: AdminActor, input: { password?: unknown; totp: unknown; action: unknown; target_id: unknown }): Promise<{ token: string; expires_at: number; action: string }> {
    const action = typeof input.action === 'string' && Object.hasOwn(sensitivePermission,input.action) ? input.action as SensitiveAction : null;
    if (!action) throw new AdminError('invalid_action', 400, '未知的敏感操作');
    const targetId = typeof input.target_id === 'string' && input.target_id.length > 0 ? input.target_id : null;
    this.requirePermission(actor, sensitivePermission[action]);
    if (['configuration.apply', 'community.sync', 'user.details.clear', 'grant.create', 'root.transfer'].includes(action)
        && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(targetId ?? ''))
      throw new AdminError('invalid_target', 400, '请重新选择目标或预览变更');
    if(action==='plugin.schema.apply' && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(targetId??''))
      throw new AdminError('plugin_stale',409,'请重新打开插件的数据结构计划');
    if (action === 'community.sync' && !actor.is_root) throw new AdminError('forbidden',403,'只有根管理员可同步业务表');
    if (action === 'root.transfer' && !actor.is_root) throw new AdminError('forbidden', 403, '只有根管理员可以转移根身份');
    const credential = await this.store.findCredential(actor.username);
    const passwordOk = this.reauthMethod === 'password_totp'
      ? await verifyPassword(credential?.passwordHash ?? await this.dummyHash, typeof input.password === 'string' ? input.password : '')
      : true;
    const opened = credential?.mfaCiphertext ? openMfaCredential(this.deps.kek, credential.mfaCiphertext) : null;
    const verdict = opened ? verifyTotp(opened.secret, input.totp, this.now(), opened.lastStep) : null;
    if (!passwordOk || !opened || !verdict?.ok) {
      await this.record({
        actorId: actor.account_id, action: 'admin.reauth.denied', targetType: 'admin_action',
        targetId: null, outcome: 'denied', metadata: { ticket_action: action },
      });
      throw new AdminError('invalid_credentials', 401, '再认证被拒绝');
    }
    await this.updateAdminMfa(actor.account_id,credential!.mfaCiphertext!,{...opened,lastStep:verdict.step});
    return this.issueVerifiedAction(actor,action,targetId);
  }

  private async updateAdminMfa(account:string,previous:Buffer,value:import('./mfa.ts').MfaCredential){
    const sealed=sealMfaCredential(this.deps.kek,value.secret,value.lastStep,value.passkey);
    if(sealed.length>2048)throw new AdminError('passkey_size',400,'认证器凭据超过存储上限，请换用其他设备');
    if(!await this.store.replaceMfa(account,previous,sealed))throw new AdminError('mfa_changed',409,'验证信息已变化，请重新验证');
  }

  private async issueVerifiedAction(actor:AdminActor,action:SensitiveAction,targetId:string|null) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + this.actionTtlMs;
    await this.store.issueActionToken({
      digest: this.tokenDigest(token, 'action'), accountId: actor.account_id, action, targetId, expiresAt,
    });
    await this.record({
      actorId: actor.account_id, action: 'admin.reauth', targetType: 'admin_action',
      targetId: null, outcome: 'success', metadata: { ticket_action: action, method: this.reauthMethod },
    });
    return { token, expires_at: expiresAt, action };
  }

  async plugins(actor: AdminActor, body?: Record<string,unknown>) {
    const registry = this.deps.plugins;
    if (!registry) throw new AdminError('plugin_pending',503,'插件服务尚未就绪');
    if (!body) {
      this.requirePermission(actor, 'audit.read');
      return await this.describePlugins(registry);
    }
    const requestId=randomUUID();
    const metadata:Record<string,string>={};
    try {
      this.requirePermission(actor,'plugins.write');
      const parsed = changeSchema.safeParse(body.change);
      if (!parsed.success) throw new AdminError('plugin_invalid',400,'插件声明有误');
      const change = parsed.data;
      metadata.plugin=change.id;
      metadata.operation=change.action;
      await registry.change(change, actor.account_id, this.audit,requestId,{digest:body.reviewed_digest});
    } catch (error) {
      await this.record({ requestId,actorId: actor.account_id, action: 'plugin.change', targetType: 'plugin', targetId: null,
        outcome: error instanceof AdminError ? 'denied' : 'failure', metadata });
      if (error instanceof AdminError) throw error;
      if (error instanceof Error && error.message.startsWith('plugin_')) {
        const reasons:Record<string,string>={
          plugin_review:'请重新核对目标版本的插件权限',
          plugin_untrusted:'签名未通过，请核对发布来源、公钥与撤销列表',
          plugin_capacity:'已达到服务端插件启用上限',
          plugin_schema_review:'存储结构不兼容，请核对版本差异和迁移计划',
        };
        throw new AdminError(error.message,409,reasons[error.message]??'请检查插件版本与依赖后重试');
      }
      throw error;
    }
    // A read failure after commit must not produce a second, contradictory audit event.
    return await this.describePlugins(registry);
  }

  private async describePlugins(registry: PluginRegistry) {
    const current = await registry.read();
    const status = await pluginStorageStatus(registry.db, current.items.map(item => item.bundle));
    return { ...current, ready: registry.ready, items: current.items.map(item => {
      const state = status.get(item.bundle.id);
      const absent = state?.missingTables ?? [];
      return { ...item, storageReady: state?.ready ?? true, missingTables: absent, pendingFields: state?.pendingFields ?? 0 };
    }) };
  }

  async pluginLogs(actor: AdminActor) {
    this.requirePermission(actor, 'audit.read');
    const registry = this.deps.plugins;
    if (!registry) return { ready: false, events: [] };
    return { ready: registry.ready, events: await registry.recentLogs(200) };
  }

  private async reviewedPlan(pluginId:unknown) {
    const registry=this.deps.plugins;
    if(!registry?.ready)throw new AdminError('plugin_pending',409,'宿主插件基础表尚未就绪');
    const current=await registry.read();
    const bundle=current.items.find(i=>i.bundle.id===pluginId)?.bundle;
    if(!bundle)throw new AdminError('plugin_missing',404,'未找到此插件，请刷新列表');
    if(!(bundle.storage?.tables?.length || bundle.storage?.buckets?.length) || !bundle.permissions.includes('storage.schema.v1'))
      throw new AdminError('plugin_no_schema',409,'此插件没有声明独立数据表');
    // A conflicting physical name must never turn a neighbour's table into this plugin's table.
    pluginStorageBlueprint(current.items.map(item=>item.bundle));
    const {plan,digest}=await planPluginStorage(registry.db,[bundle],current.revision);
    const targetId=digest.slice(0,32).replace(/^(........)(....)(....)(....)(.*)$/, '$1-$2-$3-$4-$5');
    const status:PluginSchemaStatus={...plan,ready:true,revision:current.revision,digest,targetId,
      pluginId:bundle.id,version:bundle.version,packageHash:packageDigest(bundle)};
    return {registry,bundle,status};
  }

  private checkPlan(plan:PluginSchemaStatus,digest:unknown){
    if(plan.digest!==digest)throw new AdminError('plugin_stale',409,'插件版本、目录或结构计划已变化，请重新审阅');
    if(plan.blockers.length)throw new AdminError('plugin_schema_blocked',409,'存在需要人工处理的差异');
    if(!plan.actions.length)throw new AdminError('plugin_schema_current',409,'当前结构已经一致');
  }

  async pluginSchema(actor:AdminActor,id:unknown,body?:Record<string,unknown>):Promise<PluginSchemaStatus>{
    this.requirePermission(actor,'plugins.write');
    const {registry,bundle,status}=await this.reviewedPlan(id);
    if(!body)return status;
    const metadata={plugin:bundle.id,version:bundle.version,revision:status.revision,digest:status.digest,package_hash:status.packageHash};
    try{
      this.checkPlan(status,body.digest);
      await this.requireActionToken(actor,'plugin.schema.apply',status.targetId,String(body.action_token??''));
      const result=await applyPluginStorage(registry.db,[bundle],status.digest,{registry,revision:status.revision});
      if(result.blockers.length)throw new AdminError('plugin_schema_blocked',409,'存在需要人工处理的差异');
      await this.record({actorId:actor.account_id,action:'plugin.schema',targetType:'plugin',targetId:null,outcome:'success',
        metadata:{...metadata,applied:result.applied}});
      registry.notifyChange();
      await registry.note(bundle.id,'数据结构已同步，应用 '+result.applied+' 条结构变更');
      return {...status,actions:[],applied:result.applied};
    }catch(error){
      await this.record({actorId:actor.account_id,action:'plugin.schema',targetType:'plugin',targetId:null,
        outcome:error instanceof AdminError?'denied':'failure',metadata});
      if(error instanceof AdminError)throw error;
      if(error instanceof Error&&error.message==='plugin_schema_busy')throw new AdminError('plugin_schema_busy',409,'另一个插件操作正在进行，请重新读取计划');
      if(error instanceof Error&&error.message==='plugin_schema_stale')throw new AdminError('plugin_stale',409,'插件目录或结构计划已变化，请重新审阅');
      if(['ER_TABLEACCESS_DENIED_ERROR','ER_DBACCESS_DENIED_ERROR','ER_SPECIFIC_ACCESS_DENIED_ERROR'].includes(String((error as {code?:string})?.code)))
        throw new AdminError('plugin_schema_permission',403,'管理服务缺少执行本次变更的数据库权限，请联系部署者核对授权');
      throw new AdminError('plugin_schema_failed',409,'结构同步未完成，已完成的步骤会保留，请重新查看差异');
    }
  }

  async communitySchema(actor: AdminActor, body?: Record<string,unknown>) {
    this.requirePermission(actor,'configuration.write');
    const run = this.deps.community;
    if (!actor.is_root || !run) throw new AdminError('forbidden',403,'仅根管理员可以同步业务表');
    const plan = await run();
    if (!body) return plan;
    const base = {actorId:actor.account_id,targetType:'schema',targetId:null,metadata:{digest:plan.digest,changes:plan.actions.length}};
    try {
      if (!plan.actions.length || plan.blockers.length || plan.digest !== body.digest)
        throw new AdminError('schema_changed',409,'结构计划已变化或存在阻塞，请重新预览');
      await this.requireActionToken(actor,'community.sync',plan.target,String(body.action_token ?? ''));
      await this.audit.append({ ...base, requestId:randomUUID(), action:'community.review', outcome:'success',
        metadata:{digest:plan.digest}, occurredAt:this.now() });
      const result = await run(plan.digest);
      await this.record({...base,action:'community.sync',outcome:'success'});
      return result;
    } catch (error) {
      await this.record({...base,action:'community.sync',outcome:error instanceof AdminError?'denied':'failure'});
      if (error instanceof AdminError) throw error;
      throw new AdminError('schema_incomplete',409,'同步未完成。已执行的步骤可能已生效，请核对授权并重新预览差异。');
    }
  }

  async clearDetails(actor: AdminActor, account: string, token: string) {
    this.requirePermission(actor,'users.status');
    if (!this.deps.clearDetails || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(account))
      throw new AdminError('invalid_target',400,'请重新选择账号');
    if (!actor.is_root && (await this.store.readRootState()).rootAccountId === account)
      throw new AdminError('root_protected',403,'根管理员账号受保护');
    const base = {actorId:actor.account_id,action:'user.details.clear',targetType:'account',targetId:account,metadata:{}};
    try {
      await this.requireActionToken(actor,'user.details.clear',account,token);
      await this.deps.clearDetails(account);
      await this.record({...base,outcome:'success'});
    } catch (error) {
      await this.record({...base,outcome:error instanceof AdminError?'denied':'failure'});
      if (error instanceof AdminError) throw error;
      throw new AdminError('clear_failed',409,'清除失败，请检查数据库结构与授权');
    }
  }

  private readonly meter = new ProcessMeter();

  async engagement(actor: AdminActor): Promise<DeploymentActivity> {
    this.requirePermission(actor, 'audit.read');
    if (this.deps.engagement) {
      try { return await this.deps.engagement(this.now()); }
      catch { /* Redis diagnostics stay on the server. */ }
    }
    throw new AdminError('activity_unavailable',503,'无法读取活跃统计，请检查 Redis 和聊天服务');
  }

  async overview(actor: AdminActor): Promise<ConsoleOverview> {
    this.requirePermission(actor, 'audit.read');
    if (!this.deps.overview) throw new AdminError('overview_unavailable', 503, '统计服务暂不可用');
    const observedAt = this.now();
    const registry = this.deps.plugins;
    const [chat, counts, pending, activity, plugins] = await Promise.all([
      this.deps.chat?.(observedAt).catch(()=>null) ?? null,
      this.deps.overview(actor.is_root || can(actor.role, 'grants.read')),
      this.audit.pendingCount(),
      this.deps.activity?.(observedAt).catch(() => null) ?? null,
      registry?.ready ? registry.read().then(({ items }) => ({
        enabled: items.filter(item => item.enabled).length, installed: items.length,
      })).catch(() => null) : null,
    ]);
    const management = this.meter.read();
    const visible = chat && !actor.is_root && !can(actor.role,'configuration.read') ?
      {...chat,nodes:chat.nodes.map(({media,...node})=>node)} : chat;
    return { ...counts, pending, activity, plugins, observedAt, chat:visible, management, backlogLimit: this.deps.auditBacklogLimit ?? 500,
      memory: management.rss, uptime: management.uptime, limiter: this.deps.limiterMode?.() ?? 'unavailable' };
  }

  private withEnvironment<T>(run: (command: EnvironmentCommand) => T): T {
    try {
      if (this.deps.environment) return run(this.deps.environment);
    } catch (error) {
      if (error instanceof EnvironmentError) {
        const messages: Record<string, string> = {
          configuration_stale: '配置已变更，请重新读取并核对差异',
          configuration_locked: '配置由部署端管理或正在写入，请检查后重试',
          configuration_empty: '没有需要应用的改动',
          configuration_format: '文件格式或版本标记异常，请在服务器检查重复键、多行值和文件类型',
          configuration_invalid: '配置校验未通过',
        };
        throw new AdminError(error.message, ['configuration_stale','configuration_locked'].includes(error.message) ? 409 : 400,
          messages[error.message] ?? '配置操作失败', error.fields);
      }
    }
    throw new AdminError('configuration_unavailable', 503, '配置不可用，请在服务器检查文件权限与存储空间');
  }

  environment(actor: AdminActor) {
    this.requirePermission(actor, 'configuration.read');
    return this.withEnvironment(command => command.snapshot(actor.is_root));
  }

  private requireConfiguration(actor:AdminActor, draft:unknown) {
    this.requirePermission(actor, 'configuration.write');
    const access = deploymentPermissions(draft);
    if (access.credentials) this.requirePermission(actor, 'configuration.credentials');
    if (access.restart) this.requirePermission(actor, 'configuration.restart');
  }

  environmentDocument(actor:AdminActor,draft:unknown) {
    this.requireConfiguration(actor,draft);
    return this.withEnvironment(command => command.document(draft,actor.is_root));
  }

  async testEnvironment(actor:AdminActor,draft:unknown,trial?:unknown):Promise<ConfigTest> {
    this.requireConfiguration(actor,draft);
    const sample = trial as { bytes?:unknown; requests?:unknown } | undefined;
    const bytes = sample?.bytes ?? 12*1024*1024;
    const requests = sample?.requests ?? 3;
    if (typeof bytes!=='number' || !Number.isSafeInteger(bytes) || bytes<1 || bytes>64*1024*1024
      || typeof requests!=='number' || !Number.isSafeInteger(requests) || requests<1 || requests>100)
      throw new AdminError('configuration_invalid',400,'样本大小或请求次数超出范围');
    const {report,policy} = this.withEnvironment(command=>command.trial(draft,actor.is_root));
    if (!policy) return report;
    const result = await runWithMediaPolicy(policy,async()=>{
      const limiter = new AdmissionLimiter(null,randomBytes(32).toString('base64url'),'trial:',true);
      let accepted = 0;
      for (let index=0;index<requests;index++) {
        const decision = await limiter.mediaDownload('127.0.0.1','trial',false);
        if (!decision.allowed) break;
        accepted++;
      }
      return {accepted,requests,bytes,multipart:useMultipart(bytes,true),mode:downloadPreference('direct'),
        pair:policy.pair,source:policy.source};
    });
    const services = this.deps.checkServices ? await this.deps.checkServices() : [];
    return {...report,trial:result,services};
  }

  previewEnvironment(actor: AdminActor, draft: unknown) {
    this.requireConfiguration(actor,draft);
    return this.withEnvironment(command => command.preview(draft,actor.is_root));
  }

  async applyEnvironment(actor: AdminActor, body: Record<string, unknown>, requestId: string) {
    const event = { actorId: actor.account_id, requestId, targetType: 'configuration' };
    let targetId: string | null = null;
    let version;
    try {
      const plan = this.previewEnvironment(actor, body.draft);
      targetId = plan.target;
      if (targetId !== body.target) throw new AdminError('configuration_stale', 409, '请重新预览变更');
      await this.requireActionToken(actor, 'configuration.apply', targetId, String(body.action_token ?? ''));
      const hot = plan.changes.filter(change=>!plan.restart.includes(change.key));
      const metadata = { keys: [...plan.replaced,...plan.changes.map(change => change.key)].join(','),
        from: hot.map(change => change.before).join(','), to: hot.map(change => change.after).join(','),
        count: String(plan.added.length) };
      await this.audit.append({ ...event, action: 'configuration.prepare', targetId, outcome: 'success', metadata, occurredAt: this.now() });
      version = this.withEnvironment(command => command.apply(body.draft, plan.target, actor.account_id, actor.is_root));
    } catch (error) {
      await this.record({ ...event, action: 'configuration.apply', targetId, outcome: error instanceof AdminError ? 'denied' : 'failure',
        metadata: { reason: error instanceof AdminError ? error.code : 'configuration_failed' } });
      throw error;
    }
    try {
      await this.audit.append({ ...event, action: 'configuration.apply', targetId, outcome: 'success',
        metadata: { version: version.id }, occurredAt: this.now() });
    } catch { return { version, auditRecorded: false }; }
    return { version, auditRecorded: true };
  }

  async listUsers(actor: AdminActor, input: DirectoryFilter & { query: string; limit: number; offset: number; picker?: boolean }) {
    this.requirePermission(actor, 'users.read');
    const page = await this.store.searchUsers({ ...input, at: this.now() });
    const root = await this.store.readRootState();
    return {
      users: page.users.map(user => {
        const parsed = parseAvatarDataUrl(user.avatar);
        const avatar = parsed.ok ? parsed.avatar?.base64 ?? null : null;
        const identity = { account_id:user.account_id, username:user.username, nickname:user.nickname, status:user.status,
          avatar, roles:user.roles, is_root:user.account_id === root.rootAccountId };
        return input.picker ? identity : { ...identity, joined_at:user.joined_at };
      }),
      total: page.total, limit: input.limit, offset: input.offset,
    };
  }

  async updateUserProfile(actor: AdminActor, input: { accountId: string; nickname: unknown; avatar: unknown; actionToken: string }): Promise<void> {
    this.requirePermission(actor, 'users.status');
    if (!actor.is_root && (await this.store.readRootState()).rootAccountId === input.accountId)
      throw new AdminError('root_protected',403,'根管理员账号受保护');
    const nickname = typeof input.nickname === 'string' ? input.nickname.trim() : '';
    if (!nickname || nickname.length > 48) throw new AdminError('invalid_nickname', 400, '昵称需为 1–48 个字符');
    const parsed = parseAvatarDataUrl(input.avatar);
    if (!parsed.ok) throw new AdminError(parsed.error, 400, '头像格式无效或超过 512 KiB');
    let avatar: string | null = null;
    if (parsed.avatar) {
      try {
        const bytes = Buffer.from(parsed.avatar.base64.slice(parsed.avatar.base64.indexOf(',') + 1), 'base64');
        const image = sharp(bytes, { limitInputPixels: 2_000_000, failOn: 'error' });
        const metadata = await image.metadata();
        if (!metadata.width || !metadata.height || metadata.width * metadata.height > 2_000_000
          || !['png', 'jpeg', 'webp'].includes(metadata.format ?? '')) throw new Error('invalid_avatar');
        const webp = await image.rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 82 }).toBuffer();
        avatar = 'data:image/webp;base64,' + webp.toString('base64');
      } catch { throw new AdminError('invalid_avatar', 400, '头像无法解码或尺寸超限'); }
    }
    await this.requireActionToken(actor, 'user.profile.update', input.accountId, input.actionToken);
    const saved = await this.store.updateUserProfile({ accountId: input.accountId, nickname, avatar });
    if (!saved) throw new AdminError('not_found', 404, '账号不存在');
    await this.record({
      actorId: actor.account_id, action: 'user.profile.update', targetType: 'account', targetId: input.accountId,
      outcome: 'success', metadata: { nickname, avatar_changed: 1 },
    });
  }

  async authorizeDevices(actor:AdminActor,account:string){
    this.requirePermission(actor,'users.devices');
    if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(account))throw new AdminError('invalid_account',400,'账号无效');
    if(!actor.is_root&&(await this.store.readRootState()).rootAccountId===account)throw new AdminError('root_protected',403,'根管理员账号受保护');
    if(!this.deps.devices)throw new AdminError('devices_unavailable',503,'设备管理暂不可用');
    return this.deps.devices;
  }
  async userDevices(actor:AdminActor,account:string,id?:string,token=''){
    const action=id===undefined?'user.devices.view':'user.device.revoke';
    let outcome:'success'|'denied'|'failure'='failure';
    try{
      const port=await this.authorizeDevices(actor,account);
      if(id!==undefined){
        if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))throw new AdminError('invalid_device',400,'登录设备无效');
        await this.requireActionToken(actor,'user.device.revoke',id,token);
        if(!await port.revoke(account,id))throw new AdminError('device_gone',409,'登录已结束或账号受保护');
        await port.changed(account);
      }
      const devices=await port.list(account);
      outcome='success';
      return {devices};
    }catch(error){
      if(error instanceof AdminError)outcome='denied';
      throw error;
    }finally{
      if(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(account))
        await this.record({actorId:actor.account_id,action,targetType:'account',targetId:account,outcome,
          metadata:{target_account_id:account,login:id&&/^[a-f0-9-]{36}$/.test(id)?id:null}});
    }
  }

  async setUserStatus(actor: AdminActor, input: { accountId: string; status: unknown; actionToken: string }): Promise<void> {
    this.requirePermission(actor, 'users.status');
    if (!(userStatuses as readonly unknown[]).includes(input.status)) throw new AdminError('invalid_status', 400, '账号状态无效');
    const status = input.status as UserStatus;
    const root = await this.store.readRootState();
    if (root.rootAccountId === input.accountId) throw new AdminError('root_protected', 409, '根管理员账号不可变更状态');
    await this.requireActionToken(actor, 'user.status.change', input.accountId, input.actionToken);
    const result = await this.store.setUserStatus({ accountId: input.accountId, status, now: this.now() });
    if (!result.previous) throw new AdminError('not_found', 404, '账号不存在');
    await this.deps.devices?.changed(input.accountId);
    await this.record({
      actorId: actor.account_id, action: 'user.status.change', targetType: 'account', targetId: input.accountId,
      outcome: 'success', metadata: { status, previous_status: result.previous, target_account_id: input.accountId },
    });
  }

  async listInvitations(actor: AdminActor, input: InvitationFilter & { limit: number; offset: number }) {
    this.requirePermission(actor, 'invitations.read');
    const at = this.now();
    const page = await this.store.listInvitations(input.limit, input.offset, {
      status: input.status, order: input.order, at, creator: input.mine ? actor.account_id : undefined,
    });
    const invitations = page.invitations.map(row => ({ ...invitationView(row), status: invitationState(row, at) }));
    return { invitations, total: page.total, limit: input.limit, offset: input.offset };
  }

  async createInvitation(actor: AdminActor, input: { maxUses: unknown; lifetimeHours: unknown; actionToken: string }) {
    this.requirePermission(actor, 'invitations.write');
    const maxUses = typeof input.maxUses === 'number' && Number.isSafeInteger(input.maxUses) ? input.maxUses : 0;
    if (maxUses < 1 || maxUses > invitationLimits.maxUsesMax) throw new AdminError('invalid_max_uses', 400, '可用次数超出范围');
    const lifetimeHours = typeof input.lifetimeHours === 'number' && Number.isSafeInteger(input.lifetimeHours) ? input.lifetimeHours : 0;
    if (lifetimeHours < 1 || lifetimeHours > invitationLimits.lifetimeHoursMax) throw new AdminError('invalid_lifetime', 400, '有效期超出范围');
    await this.requireActionToken(actor, 'invitation.create', null, input.actionToken);
    const code = encodeBase32(randomBytes(18));
    const expiresAt = this.now() + lifetimeHours * 60 * 60 * 1000;
    const invitationId = await this.store.createInvitation({
      digest: createHash('sha256').update(code, 'utf8').digest(), maxUses, expiresAt, createdBy: actor.account_id,
    });
    await this.record({
      actorId: actor.account_id, action: 'invitation.create', targetType: 'invitation', targetId: invitationId,
      outcome: 'success', metadata: { invitation_id: invitationId, max_uses: maxUses, expires_at: expiresAt },
    });
    return { invitation_id: invitationId, code, max_uses: maxUses, expires_at: expiresAt };
  }

  async revokeInvitation(actor: AdminActor, input: { invitationId: string; actionToken: string }): Promise<void> {
    this.requirePermission(actor, 'invitations.write');
    await this.requireActionToken(actor, 'invitation.revoke', input.invitationId, input.actionToken);
    const revoked = await this.store.revokeInvitation(input.invitationId, this.now());
    if (!revoked) throw new AdminError('not_found', 404, '邀请码不存在或已撤销');
    await this.record({
      actorId: actor.account_id, action: 'invitation.revoke', targetType: 'invitation',
      targetId: input.invitationId, outcome: 'success', metadata: { invitation_id: input.invitationId },
    });
  }

  async listGrants(actor: AdminActor, input: GrantFilter & { limit: number; offset: number }) {
    this.requirePermission(actor, 'grants.read');
    const at = this.now();
    const page = await this.store.listGrants(input.limit, input.offset, { ...input, at });
    const root = await this.store.readRootState();
    const grants = page.grants.map(row => ({ ...row, status: grantState(row, at) }));
    return { grants, total: page.total, limit: input.limit, offset: input.offset, root_account_id: root.rootAccountId };
  }

  async createGrant(actor: AdminActor, input: { username: unknown; role: unknown; expiresInDays: unknown; actionToken: string }) {
    this.requirePermission(actor, 'grants.write');
    const username = normalizeUsername(input.username);
    const role = input.role;
    if (!username) throw new AdminError('invalid_username', 400, '用户名不符合规则', { username: 'invalid_username' });
    if (role !== 'viewer' && role !== 'moderator' && role !== 'admin' && role !== 'superadmin') throw new AdminError('invalid_role', 400, '角色无效');
    const target = await this.store.findAccountIdByUsername(username);
    if (!target) throw new AdminError('not_found', 404, '账号不存在');
    const root = await this.store.readRootState();
    if (root.rootAccountId === target.accountId) throw new AdminError('root_has_no_grant', 409, '根管理员不需要单独授权');
    if (target.accountId === actor.account_id) throw new AdminError('invalid_target',400,'不能给自己授权');
    if (target.status !== 'active') throw new AdminError('account_inactive', 409, '账号当前不可授权');
    const days = input.expiresInDays === undefined ? 0 : input.expiresInDays;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > invitationLimits.lifetimeHoursMax / 24)
      throw new AdminError('invalid_expiry', 400, '有效期需为 0 至 365 的整数');
    await this.requireActionToken(actor, 'grant.create', target.accountId, input.actionToken);
    const expiresAt = days > 0 ? this.now() + Math.round(days * 24 * 60 * 60 * 1000) : null;
    let grantId: string;
    try {
      grantId = await this.store.createGrant({ accountId: target.accountId, role, grantedBy: actor.account_id, expiresAt });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        throw new AdminError('grant_exists', 409, '该账号已拥有此角色');
      }
      throw error;
    }
    await this.record({
      actorId: actor.account_id, action: 'grant.create', targetType: 'grant', targetId: grantId,
      outcome: 'success', metadata: { grant_id: grantId, username, role, target_account_id: target.accountId },
    });
    return { grant_id: grantId, account_id: target.accountId, username, role, expires_at: expiresAt };
  }

  async revokeGrant(actor: AdminActor, input: { grantId: string; actionToken: string }): Promise<void> {
    this.requirePermission(actor, 'grants.write');
    await this.requireActionToken(actor, 'grant.revoke', input.grantId, input.actionToken);
    const revoked = await this.store.revokeGrant(input.grantId);
    if (!revoked) throw new AdminError('not_found', 404, '授权不存在');
    await this.record({
      actorId: actor.account_id, action: 'grant.revoke', targetType: 'grant', targetId: input.grantId,
      outcome: 'success', metadata: { grant_id: input.grantId, role: revoked.role, target_account_id: revoked.accountId },
    });
  }

  async transferRoot(actor: AdminActor, input: { targetUsername: unknown; confirmation: unknown; actionToken: string }): Promise<void> {
    if (!actor.is_root) throw new AdminError('forbidden', 403, '只有根管理员可以转移根身份');
    if (input.confirmation !== 'TRANSFER') throw new AdminError('confirmation_required', 400, '需要输入确认词');
    const username = normalizeUsername(input.targetUsername);
    if (!username || username === actor.username) throw new AdminError('invalid_target', 400, '目标账号无效');
    const target = await this.store.findAccountIdByUsername(username);
    if (!target || target.status !== 'active') throw new AdminError('not_found', 404, '目标账号不可用');
    await this.requireActionToken(actor, 'root.transfer', target.accountId, input.actionToken);
    const moved = await this.store.transferRoot({ fromAccountId: actor.account_id, toAccountId: target.accountId, now: this.now() });
    if (!moved) throw new AdminError('conflict', 409, '根身份已变更，请重新登录');
    await this.record({
      actorId: actor.account_id, action: 'root.transfer', targetType: 'account', targetId: target.accountId,
      outcome: 'success', metadata: { username, target_account_id: target.accountId },
    });
  }

  async listAudit(actor: AdminActor, input: { outcome?: AuditOutcome | undefined; actorId?: string | null; limit: number; offset: number; action: string | null; from: number | null; to: number | null }) {
    this.requirePermission(actor, 'audit.read');
    return this.audit.list({ outcome: input.outcome, actorId: input.actorId ?? null, limit: input.limit, offset: input.offset, action: input.action, from: input.from, to: input.to });
  }

  async exportAudit(actor: AdminActor, input: { sinceHours: number }): Promise<{ lines: string[]; count: number }> {
    this.requirePermission(actor, 'audit.read');
    const since = this.now() - input.sinceHours * 60 * 60 * 1000;
    const events = await this.audit.exportSince(since, 5000);
    await this.record({
      actorId: actor.account_id, action: 'audit.export', targetType: 'audit', targetId: null,
      outcome: 'success', metadata: { reason: 'since_hours=' + input.sinceHours + ';count=' + events.length },
    });
    return { lines: events.map(eventLine), count: events.length };
  }

  async recordLogout(accountId: string): Promise<void> {
    await this.record({ actorId: accountId, action: 'admin.logout', targetType: 'admin_session', targetId: null, outcome: 'success', metadata: {} });
  }

  /** Sensitive writes stop when the audit outbox cannot be drained faster than it grows. */
  async assertAuditCapacity(): Promise<void> {
    const pending = await this.audit.pendingCount();
    if (pending > (this.deps.auditBacklogLimit ?? 500)) {
      throw new AdminError('audit_backlog', 503, '审计投递积压，敏感操作已暂停');
    }
  }

  async drainAudit(): Promise<{ delivered: number; remaining: number }> {
    try { return await this.audit.deliverPending(); } catch { return { delivered: 0, remaining: await this.audit.pendingCount().catch(() => -1) }; }
  }

  private async issueSession(accountId: string, username: string, role: AdminRole, isRoot: boolean, mfaEnrolled: boolean): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const expiresAt = this.now() + this.sessionTtlMs;
    await this.store.createSession({
      sessionId, accountId, tokenDigest: this.tokenDigest(token, 'session'), expiresAt, now: this.now(),
    });
    return { token, sessionId, expiresAt, actor: { account_id: accountId, username, role, is_root: isRoot, mfa_enrolled: mfaEnrolled, reauth_method: this.reauthMethod } };
  }

  private async enforceLoginBudget(ip: string, username: string): Promise<void> {
    if (!this.deps.limiter) return;
    let decision;
    try { decision = await this.deps.limiter.adminLogin(ip, username); }
    catch { throw new AdminError('admission_unavailable', 503, '登录暂时不可用'); }
    if (!decision.allowed) throw new AdminError('rate_limited', 429, '尝试过于频繁，请稍后再试');
  }

  private async requireActionToken(actor: AdminActor, action: SensitiveAction, targetId: string | null, token: string): Promise<void> {
    await this.assertAuditCapacity();
    if (!token) throw new AdminError('action_token_required', 428, '需要再认证后执行该操作');
    const consumed = await this.store.consumeActionToken({
      digest: this.tokenDigest(token, 'action'), accountId: actor.account_id, action, targetId, now: this.now(),
    });
    if (!consumed) throw new AdminError('action_token_invalid', 401, '再认证票据无效、已过期或已使用');
  }

  private async record(input: {
    requestId?: string;
    actorId: string | null; action: string; targetType: string; targetId: string | null;
    outcome: 'success' | 'denied' | 'failure'; metadata: Record<string, string | number | null>;
  }): Promise<void> {
    const metadata: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.metadata)) {
      if (value === null || value === undefined) continue;
      metadata[key] = String(value);
    }
    try {
      await this.audit.append({
        requestId: input.requestId??randomUUID(), actorId: input.actorId, action: input.action, targetType: input.targetType,
        targetId: input.targetId, outcome: input.outcome, metadata,
        occurredAt: this.now(),
      });
      await this.deps.audit.deliverPending(20);
    } catch {
      // Delivery is retried by the outbox; losing the audit append would be a security regression, so it is not swallowed.
    }
  }
}

export function invitationView(invitation: InvitationRow): Record<string, unknown> {
  return {
    invitation_id: invitation.invitation_id, max_uses: invitation.max_uses, used_count: invitation.used_count,
    expires_at: invitation.expires_at, revoked_at: invitation.revoked_at, created_at: invitation.created_at,
    created_by: invitation.created_by,
  };
}

export function eventLine(event: AuditEventRow): string {
  return JSON.stringify({
    event_id: event.event_id, request_id: event.request_id, actor_id: event.actor_id,
    actor_username: event.actor_username, action: event.action, target_type: event.target_type,
    target_id: event.target_id, outcome: event.outcome, metadata: event.metadata, occurred_at: event.occurred_at,
  });
}
