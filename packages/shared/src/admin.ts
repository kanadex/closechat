/*
 * Administration contract shared by the admin server and the admin client: fixed API
 * paths, role matrix, audit vocabulary and password policy. Nothing here touches chat
 * data; the admin application never receives message bodies or key material.
 */

export const ADMIN_API_BASE = '/admin/api/v1';
export const ADMIN_SESSION_COOKIE = 'closechat_admin_session';
/** Custom header required on every state-changing request; browsers cannot send it cross-origin without preflight. */
export const ADMIN_REQUEST_HEADER = 'x-closechat-admin-request';
export const ADMIN_ACTION_TOKEN_HEADER = 'x-closechat-action-token';

export const ADMIN_EP = {
  bootstrapState: ADMIN_API_BASE + '/bootstrap/state',
  setup: ADMIN_API_BASE + '/bootstrap/setup',
  bootstrapRedeem: ADMIN_API_BASE + '/bootstrap/redeem',
  login: ADMIN_API_BASE + '/login',
  logout: ADMIN_API_BASE + '/logout',
  me: ADMIN_API_BASE + '/me',
  mfaEnroll: ADMIN_API_BASE + '/mfa/enroll',
  reauth: ADMIN_API_BASE + '/reauth',
  telemetry: ADMIN_API_BASE + '/telemetry',
  diagnostics: ADMIN_API_BASE + '/diagnostics',
  overview: ADMIN_API_BASE + '/overview',
  engagement: ADMIN_API_BASE + '/activity',
  environment: ADMIN_API_BASE + '/environment',
  communitySchema: ADMIN_API_BASE + '/environment/schema',
  environmentDocument: ADMIN_API_BASE + '/environment/document',
  testEnvironment: ADMIN_API_BASE + '/environment/test',
  previewEnvironment: ADMIN_API_BASE + '/environment/preview',
  users: ADMIN_API_BASE + '/users',
  userDevices:(id:string)=>ADMIN_API_BASE+'/users/'+encodeURIComponent(id)+'/devices',
  userStatus: (accountId: string) => ADMIN_API_BASE + '/users/' + encodeURIComponent(accountId) + '/status',
  userProfile: (accountId: string) => ADMIN_API_BASE + '/users/' + encodeURIComponent(accountId) + '/profile',
  invitations: ADMIN_API_BASE + '/invitations',
  invitationRevoke: (invitationId: string) => ADMIN_API_BASE + '/invitations/' + encodeURIComponent(invitationId) + '/revoke',
  grants: ADMIN_API_BASE + '/grants',
  grantRevoke: (grantId: string) => ADMIN_API_BASE + '/grants/' + encodeURIComponent(grantId) + '/revoke',
  plugins: ADMIN_API_BASE + '/plugins',
  pluginSchema: ADMIN_API_BASE + '/plugins/schema',
  pluginLogs: ADMIN_API_BASE + '/plugins/logs',
  audit: ADMIN_API_BASE + '/audit',
  auditExport: ADMIN_API_BASE + '/audit/export',
  rootTransfer: ADMIN_API_BASE + '/root/transfer',
} as const;

export type AdminRole = 'viewer' | 'moderator' | 'admin' | 'superadmin';
export const adminRoles: readonly AdminRole[] = ['viewer', 'moderator', 'admin', 'superadmin'];

const roleRank: Record<AdminRole, number> = { viewer: 1, moderator: 2, admin: 3, superadmin: 4 };

export type AdminPermission =
  | 'configuration.read' | 'configuration.write' | 'configuration.restart' | 'configuration.credentials'
  | 'users.read' | 'users.status' | 'users.devices'
  | 'invitations.read' | 'invitations.write'
  | 'audit.read' | 'plugins.write'
  | 'grants.read' | 'grants.write'
  | 'root.transfer';

/** Default-deny matrix. A permission is granted only when the actor's role appears here. */
export const permissionRoles: Record<AdminPermission, readonly AdminRole[]> = {
  'configuration.read': ['admin', 'superadmin'],
  'configuration.write': ['superadmin'],
  'configuration.restart': [],
  'configuration.credentials': [],
  'users.read': ['viewer', 'moderator', 'admin', 'superadmin'],
  'users.devices':['admin','superadmin'],
  'users.status': ['moderator', 'admin', 'superadmin'],
  'invitations.read': ['viewer', 'moderator', 'admin', 'superadmin'],
  'invitations.write': ['admin', 'superadmin'],
  'plugins.write': ['superadmin'],
  'audit.read': ['viewer', 'moderator', 'admin', 'superadmin'],
  'grants.read': ['admin', 'superadmin'],
  'grants.write': ['superadmin'],
  // The root slot is the only holder of this permission.
  'root.transfer': [],
};

export function strongestRole(roles: readonly AdminRole[]): AdminRole | null {
  let best: AdminRole | null = null;
  for (const role of roles) if (adminRoles.includes(role) && (best === null || roleRank[role] > roleRank[best])) best = role;
  return best;
}

export function isAdminRole(value: unknown): value is AdminRole {
  return typeof value === 'string' && (adminRoles as readonly string[]).includes(value);
}

export function roleRankOf(role: AdminRole): number {
  return roleRank[role];
}

export function can(role: AdminRole | null, permission: AdminPermission): boolean {
  return role !== null && permissionRoles[permission].includes(role);
}

export interface AdminActor {
  account_id: string;
  username: string;
  role: AdminRole | null;
  is_root: boolean;
  mfa_enrolled: boolean;
  reauth_method: ReauthMethod;
}

/** Only structure metadata and generated statements cross the management boundary. */
export interface CommunityPlan {
  digest: string;
  target: string;
  checkedAt: number;
  tables: {
    name: string;
    exists: boolean;
    columns: { name: string; definition: string; actual: string | null; required: boolean | null }[];
    constraints: readonly string[];
  }[];
  actions: { table: string; sql: string }[];
  blockers: string[];
  applied: number;
}

/** Sensitive writes require a fresh, single-use action token bound to action and target. */
export const sensitiveActions = [
  'community.sync', 'user.details.clear',
  'configuration.apply',
  'user.device.revoke', 'user.status.change', 'user.profile.update', 'invitation.create', 'invitation.revoke',
  'plugin.schema.apply', 'grant.create', 'grant.revoke', 'root.transfer',
] as const;
export type SensitiveAction = (typeof sensitiveActions)[number];

const sensitiveActionLabels: Record<SensitiveAction, string> = {
  'community.sync': '同步业务扩展表', 'user.details.clear': '清除私密资料',
  'configuration.apply': '应用环境配置',
  'user.device.revoke':'退出聊天设备', 'user.status.change': '变更账号状态', 'user.profile.update': '修改账号资料',
  'invitation.create': '创建邀请码', 'invitation.revoke': '撤销邀请码',
  'plugin.schema.apply': '同步插件数据结构',
  'grant.create': '授予管理权限', 'grant.revoke': '撤销管理权限', 'root.transfer': '转移根身份',
};

export function sensitiveActionLabel(action: SensitiveAction): string {
  return sensitiveActionLabels[action];
}

export type ReauthMethod = 'totp' | 'password_totp';

export const adminAuditActions = [
  'configuration.prepare', 'configuration.apply',
  'community.sync', 'community.review', 'user.details.clear',
  'plugin.change', 'plugin.schema', 'plugin.access', 'root.bootstrap', 'admin.login', 'admin.login.denied', 'admin.logout', 'admin.mfa.enroll', 'admin.mfa.reset',
  'admin.reauth', 'admin.reauth.denied', 'user.devices.view', 'user.device.revoke', 'user.status.change', 'invitation.create', 'invitation.revoke',
  'user.profile.update', 'grant.create', 'grant.revoke', 'root.transfer', 'audit.export', 'admin.session.revoked',
] as const;
export type AdminAuditAction = (typeof adminAuditActions)[number];

const auditLabels: Record<AdminAuditAction, string> = {
  'configuration.prepare': '核准配置变更',
  'configuration.apply': '应用环境配置',
  'plugin.change': '变更插件',
  'community.sync': '同步业务扩展表', 'community.review': '核准业务表变更', 'user.details.clear': '清除私密资料',
  'plugin.schema': '同步插件数据结构',
  'plugin.access': '访问受保护消息',
  'root.bootstrap': '根管理员初始化',
  'admin.login': '管理员登录',
  'admin.login.denied': '管理员登录被拒',
  'admin.logout': '管理员退出',
  'admin.mfa.enroll': '绑定二次验证',
  'admin.mfa.reset': '重置二次验证（本机断链恢复）',
  'user.devices.view':'查看登录设备', 'admin.reauth': '敏感操作再认证',
  'admin.reauth.denied': '再认证被拒',
  'user.device.revoke':'退出聊天设备', 'user.status.change': '变更账号状态',
  'user.profile.update': '修改账号资料',
  'invitation.create': '创建邀请码',
  'invitation.revoke': '撤销邀请码',
  'grant.create': '授予管理权限',
  'grant.revoke': '撤销管理权限',
  'root.transfer': '转移根身份',
  'audit.export': '导出审计',
  'admin.session.revoked': '管理会话失效',
};

export function auditActionLabel(action: string): string {
  return (auditLabels as Record<string, string>)[action] ?? action;
}

export function isAdminAuditAction(value: unknown): value is AdminAuditAction {
  return typeof value === 'string' && (adminAuditActions as readonly string[]).includes(value);
}

export const auditOutcomes = ['success', 'denied', 'failure'] as const;
export type AuditOutcome = (typeof auditOutcomes)[number];

/** Audit metadata is a closed vocabulary so a caller cannot smuggle message text into the audit store. */
export const auditMetadataFields = [
  'keys', 'version',
  'plugin','operation','revision','from','to','policy','enabled','device','count','digest','applied','tables','columns',
  'username', 'role', 'previous_role', 'status', 'previous_status', 'grant_id', 'invitation_id',
  'target_account_id', 'max_uses', 'expires_at', 'used_count', 'reason', 'ticket_action', 'client', 'nickname', 'avatar_changed',
] as const;

export function sanitizeAuditMetadata(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  for (const key of auditMetadataFields) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)) out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value);
    else if (typeof value === 'boolean') out[key] = value ? 'true' : 'false';
  }
  return out;
}

export const adminPasswordMinLength = 16;
export const adminPasswordMaxLength = 256;

/** Returns stable issue codes instead of prose so the client can localize each field. */
export function adminPasswordIssues(password: unknown): string[] {
  if (typeof password !== 'string') return ['password_required'];
  const issues: string[] = [];
  if (password.length < adminPasswordMinLength) issues.push('password_too_short');
  if (password.length > adminPasswordMaxLength) issues.push('password_too_long');
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(password)).length;
  if (classes < 3) issues.push('password_too_simple');
  return issues;
}

export const invitationLimits = { maxUsesMax: 100, lifetimeHoursMax: 24 * 365 } as const;

export const adminRolesForDisplay: Record<AdminRole, string> = {
  viewer: '只读',
  moderator: '内容管理员',
  admin: '管理员',
  superadmin: '超级管理员',
};

export const userStatuses = ['active', 'suspended', 'closed'] as const;
export type UserStatus = (typeof userStatuses)[number];

export const directoryRoles = ['root', ...adminRoles, 'none'] as const;
export const directoryOrders = ['newest', 'oldest', 'username'] as const;
export const invitationStates = ['active', 'exhausted', 'expired', 'revoked'] as const;
export const grantStates = ['valid', 'expired'] as const;
export const recordOrders = ['newest', 'expiry'] as const;

export interface DirectoryFilter {
  status?: UserStatus | undefined;
  role?: (typeof directoryRoles)[number] | undefined;
  order?: (typeof directoryOrders)[number] | undefined;
}
export interface InvitationFilter {
  status?: (typeof invitationStates)[number] | undefined;
  order?: (typeof recordOrders)[number] | undefined;
  mine?: '1' | undefined;
}
export interface GrantFilter {
  status?: (typeof grantStates)[number] | undefined;
  order?: (typeof recordOrders)[number] | undefined;
  role?: AdminRole | undefined;
}

export function invitationState(row: { revoked_at: number | null; expires_at: number | null; used_count: number; max_uses: number }, at: number) {
  if (row.revoked_at !== null) return 'revoked';
  if (row.expires_at !== null && row.expires_at <= at) return 'expired';
  return row.used_count >= row.max_uses ? 'exhausted' : 'active';
}

export function grantState(row: { expires_at: number | null }, at: number) {
  return row.expires_at !== null && row.expires_at <= at ? 'expired' : 'valid';
}

export const userStatusLabels: Record<UserStatus, string> = {
  active: '正常',
  suspended: '已停用',
  closed: '已注销',
};

// Advisory overlap is the longest contiguous match divided by password length.
export function hasPasswordUsernameOverlap(password: string, username: string): boolean {
  if (!password || password.length > adminPasswordMaxLength) return false;
  const identity = username.trim().toLowerCase();
  if (identity.length < 3 || identity.length > 39) return false;
  const value = password.toLowerCase();
  const length = Math.ceil(Math.min(password.length, identity.length) * 0.3);
  for (let i = 0; i + length <= identity.length; i++) {
    if (value.includes(identity.slice(i, i + length))) return true;
  }
  return false;
}

export interface ProcessSample {
  at: number;
  uptime: number;
  rss: number;
  heap: number;
  hostMemory: number;
  capacity: number;
  cpu: number | null;
  loop: number | null;
  interval: number;
}
export interface MediaObservation {
  version: string | null;
  state: 'idle' | 'file' | 'override' | 'retained';
}
export interface ChatSample extends ProcessSample {
  instance?: string;
  media?: MediaObservation;
  sentry?: {active:boolean; accepted:number; failed:number; dropped:number};
  connections: number;
}
export interface MessageHour {
  invalid?: true;
  start: number;
  text: number;
  media: number;
  minutes: number;
}
export interface ChatTelemetry {
  partialNodes?: true;
  nodes: ChatSample[];
  hours: MessageHour[];
}
/** One deployment calendar day. Missing observations are explicit gaps, never quiet days. */
export interface ActivityDay {
  start: number;
  minutes: number;
  incomplete: boolean;
  sampleIssue?: 'clock' | 'coverage';
  invalid?: true;
  historical?: true;
  /** Identifiable accounts before merging a legacy aggregate with unknown overlap. */
  confirmedActive?: number;
  active: number;
  senders: number;
  readers: number;
  text: number;
  media: number;
  inbound: number;
  outbound: number;
  extra?: { attachments: number; reads: number; added: number; removed: number; minutes: number; estimate: number | null };
}
/** A minimum is never a rounded estimate. A broken index cannot prove a distinct count. */
export type ActivityLimit =
  | { reason: 'history'; confirmed: number; minimum: number }
  | { reason: 'index' | 'day'; minimum: number };

export interface DeploymentActivity {
  flushes?: { at: number; events: number; duration: number }[];
  timeZone: string;
  observedAt: number;
  lastSample: number | null;
  stale?: true;
  days: ActivityDay[];
  weekly: number | null;
  monthly: number | null;
  limits?: Partial<Record<'weekly' | 'monthly', ActivityLimit>>;
}

export interface AdminDiagnostics {
  version:string;
  release:string;
  environment:string;
  runtime:string;
  platform:string;
  osRelease:string;
  arch:string;
  uptime:number;
  memory:{rss:number;heapUsed:number;heapTotal:number;external:number};
  startupDurationMs:number;
  stages:{stage:string;ms:number}[];
  sdkVersion:string;
  enabled:boolean;
  configured:boolean;
  active:boolean;
  uid?:string;
  errors:boolean;
  performance:boolean;
  sessions:boolean;
  tracesSampleRate:number;
  delivery:{accepted:number;failed:number;dropped:number;lastEvent:string;lastResult:string;lastAttemptAt:number};
}

export interface ConsoleOverview {
  management: ProcessSample;
  chat: ChatTelemetry | null;
  observedAt: number;
  accounts: number;
  registrations: number;
  active: number;
  invitations: number;
  remaining: number;
  grants: number | null;
  plugins: { enabled: number; installed: number } | null;
  pending: number;
  backlogLimit: number;
  uptime: number;
  memory: number;
  limiter: 'redis' | 'memory' | 'unavailable';
  activity: { start: number; total: number; denied: number; failed: number }[] | null;
}

export type FieldControl =
  | { kind: 'select'; options: { value: string; label: string }[] }
  | { kind: 'switch' }
  | { kind: 'integer'; min: number; max: number }
  | { kind: 'text'; format: 'address' | 'path' | 'url' | 'list' | 'directory' | 'plain'; max: number }
  | { kind: 'password' }
  | { kind: 'readonly' };

export interface ConfigField {
  key: string;
  title: string;
  group: string;
  description: string;
  policy: 'runtime' | 'bootstrap' | 'secret';
  control: FieldControl;
  state: 'present' | 'commented' | 'missing' | 'empty';
  source: 'file' | 'default' | 'external';
  value: string | null;
  fallback: string | null;
  /** Only set for the shipped Redis connection. Never serialize its URL. */
  defaultConnection?: true;
  module: string;
  line: number | null;
  editable: boolean;
}

export interface ConfigChange { key: string; before: string; after: string; module: string }

export interface ConfigVersion {
  lines:number;
  id: string;
  at: number;
  author: string;
  changes: ConfigChange[];
  added: string[];
  replaced: string[];
  restart: string[];
}

export interface ConfigSnapshot {
  revision: string;
  fields: ConfigField[];
  document: string;
  history: ConfigVersion[];
  incompleteHistory: boolean;
  canFill: boolean;
}

export interface ConfigDraft {
  revision: string;
  changes: Record<string,string>;
  replacements?: Record<string,string>;
  document?: string;
  fill: boolean;
}

export interface InstallationFields {
  sandbox: boolean;
  startup?: 'managed' | 'portable' | 'manual';
  rehearsal?: boolean;
  revision: string;
  fields: ConfigField[];
  proposed: Record<string,string>;
}
export interface InstallationPlan {
  digest: string;
  checkedAt:number;
  tables:Partial<Record<'business'|'keys'|'audit',CommunityPlan['tables']>>;
  plans: {
    role: 'business' | 'keys' | 'audit';
    name: string;
    actions: {table:string; sql:string}[];
    blockers: string[];
  }[];
}
export interface ConfigTrial { bytes:number; requests:number }
export interface ConfigTest {
  trial?: ConfigTrial & {accepted:number; mode:string; multipart:boolean; pair:number; source:number};
  services?: {label:string;status:'pass'|'error'|'timeout';latency:number;at:number}[];
  checks: { label:string; keys:string[]; status:'pass'|'warning'|'error'; info:string }[];
  fields: Record<string,string>;
  valid:boolean;
}
export interface ConfigLine { kind:'add'|'remove'; line:number; text:string }
export interface ConfigDocument {
  document:string;
  changes:Record<string,string>;
  added:string[];
  commentsUpdated:boolean;
  diff:ConfigLine[];
  report:ConfigTest;
}
export interface ConfigPlan extends Pick<ConfigVersion, 'changes'|'added'|'replaced'|'restart'> {
  target:string;
  diff:ConfigLine[];
  commentsUpdated:boolean;
}

export function controlIssue(control: FieldControl, value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return '请检查配置值';
  switch (control.kind) {
    case 'select': return control.options.some(option => option.value === value) ? undefined : '请选择列出的选项';
    case 'switch': return value === '1' || value === '0' ? undefined : '开关只允许 1 或 0';
    case 'integer': return /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))
      && Number(value) >= control.min && Number(value) <= control.max ? undefined : '请输入 ' + control.min + ' 至 ' + control.max + ' 的整数';
    case 'password': return value.trim() && value.length <= 4096 ? undefined : '请输入新的凭据，最多 4096 个字符';
    case 'text':
      if (value.length > control.max || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value))
        return '最多 '+control.max+' 个字符，不能含控制符或首尾空格';
      if (control.format === 'path' && !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(value)) return '请输入以 / 开头的路径';
      if (control.format === 'url' && value) {
        try {
          const parsed = new URL(value);
          if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw Error();
        } catch { return '请填写不含凭据、查询参数和片段的 HTTP 或 HTTPS 地址'; }
      }
      return undefined;
    case 'readonly': return '请由部署者在服务器上维护';
  }
}
