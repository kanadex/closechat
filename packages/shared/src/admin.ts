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
  bootstrapRedeem: ADMIN_API_BASE + '/bootstrap/redeem',
  login: ADMIN_API_BASE + '/login',
  logout: ADMIN_API_BASE + '/logout',
  me: ADMIN_API_BASE + '/me',
  mfaEnroll: ADMIN_API_BASE + '/mfa/enroll',
  reauth: ADMIN_API_BASE + '/reauth',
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
  | 'users.read' | 'users.status' | 'users.devices'
  | 'invitations.read' | 'invitations.write'
  | 'audit.read' | 'plugins.write'
  | 'grants.read' | 'grants.write'
  | 'root.transfer';

/** Default-deny matrix. A permission is granted only when the actor's role appears here. */
export const permissionRoles: Record<AdminPermission, readonly AdminRole[]> = {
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
}

/** Sensitive writes require a fresh, single-use action token bound to action and target. */
export const sensitiveActions = [
  'user.device.revoke', 'user.status.change', 'user.profile.update', 'invitation.create', 'invitation.revoke',
  'plugin.schema.apply', 'grant.create', 'grant.revoke', 'root.transfer',
] as const;
export type SensitiveAction = (typeof sensitiveActions)[number];

const sensitiveActionLabels: Record<SensitiveAction, string> = {
  'user.device.revoke':'退出聊天设备', 'user.status.change': '变更账号状态', 'user.profile.update': '修改账号资料',
  'invitation.create': '创建邀请码', 'invitation.revoke': '撤销邀请码',
  'plugin.schema.apply': '同步插件数据结构',
  'grant.create': '授予管理权限', 'grant.revoke': '撤销管理权限', 'root.transfer': '转移根身份',
};

export function sensitiveActionLabel(action: SensitiveAction): string {
  return sensitiveActionLabels[action];
}

/**
 * Actions that ask only for a fresh TOTP code. Creating an invitation is routine and
 * creates no privilege; re-typing the password on every invitation is friction without a
 * matching risk. Grant, revoke, status and root changes keep password plus code.
 */
export const totpOnlyActions: readonly SensitiveAction[] = ['invitation.create', 'plugin.schema.apply'];

export function reauthNeedsPassword(action: SensitiveAction): boolean {
  return !totpOnlyActions.includes(action);
}

export const adminAuditActions = [
  'plugin.change', 'plugin.schema', 'plugin.access', 'root.bootstrap', 'admin.login', 'admin.login.denied', 'admin.logout', 'admin.mfa.enroll', 'admin.mfa.reset',
  'admin.reauth', 'admin.reauth.denied', 'user.devices.view', 'user.device.revoke', 'user.status.change', 'invitation.create', 'invitation.revoke',
  'user.profile.update', 'grant.create', 'grant.revoke', 'root.transfer', 'audit.export', 'admin.session.revoked',
] as const;
export type AdminAuditAction = (typeof adminAuditActions)[number];

const auditLabels: Record<AdminAuditAction, string> = {
  'plugin.change': '变更插件',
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

export type AuditOutcome = 'success' | 'denied' | 'failure';

/** Audit metadata is a closed vocabulary so a caller cannot smuggle message text into the audit store. */
export const auditMetadataFields = [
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
