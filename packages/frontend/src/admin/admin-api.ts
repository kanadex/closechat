/*
 * HTTP client for the administration API. The session is an HttpOnly cookie; every
 * write carries the admin request marker the server requires for same-origin checks.
 */
import type { DirectoryFilter, GrantFilter, InvitationFilter, AuditOutcome } from '@closechat/shared/admin';
import { ADMIN_API_BASE, ADMIN_EP, ADMIN_REQUEST_HEADER, type AdminActor, type ConsoleOverview, type DeploymentActivity, type ConfigDraft, type ConfigDocument, type ConfigTrial, type ConfigTest, type ConfigPlan, type ConfigSnapshot, type ConfigVersion } from '@closechat/shared/admin';

export interface AdminUserRow {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  status: 'active' | 'suspended' | 'closed';
  joined_at: number;
  roles: string[];
  is_root: boolean;
}

export type AccountChoice = Pick<AdminUserRow, 'account_id' | 'username' | 'nickname' | 'status' | 'is_root' | 'avatar' | 'roles'>;

export interface InvitationRow {
  status: NonNullable<InvitationFilter['status']>;
  invitation_id: string;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
  created_by: string;
}

export interface GrantRow {
  status: NonNullable<GrantFilter['status']>;
  grant_id: string;
  account_id: string;
  username: string;
  role: string;
  granted_by: string;
  granted_at: number;
  expires_at: number | null;
}

export interface AuditEvent {
  event_id: string;
  request_id: string;
  actor_id: string | null;
  actor_username: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  outcome: 'success' | 'denied' | 'failure';
  metadata: Record<string, string>;
  occurred_at: number;
}

export class AdminError extends Error {
  readonly code: string;

  readonly status: number;

  readonly fields: Record<string, string>;

  readonly data: unknown;

  constructor(code: string, status: number, message: string, fields: Record<string, string> = {}, data: unknown = null) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.data = data;
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  if (init.method && init.method !== 'GET') headers.set(ADMIN_REQUEST_HEADER, '1');
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  } catch {
    throw new AdminError('network', 0, '无法连接管理服务');
  }
  if (response.status === 204) return null as T;
  const payload = await response.json().catch(() => null) as
    { code?: unknown; message?: unknown; data?: unknown } | null;
  if (!response.ok) {
    throw new AdminError(
      typeof payload?.code === 'string' ? payload.code : 'request_failed',
      response.status,
      typeof payload?.message === 'string' ? payload.message : '请求失败',
      ((payload?.data as { fields?: Record<string, string> } | null)?.fields) ?? {},
      payload?.data ?? null,
    );
  }
  return (payload?.data ?? null) as T;
}

const post = <T>(path: string, body: unknown = {}) => call<T>(path, { method: 'POST', body: JSON.stringify(body) });

function listParams(limit: number, offset: number, filters: object): string {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value === 'string' && value.length) params.set(key, value);
  }
  return '?' + params.toString();
}

export const adminApi = {
  engagement: () => call<DeploymentActivity>(ADMIN_EP.engagement, { cache:'no-store' }),
  diagnostics: () => call<import('@closechat/shared/admin').AdminDiagnostics | null>(ADMIN_EP.diagnostics, {cache:'no-store'}),
  overview: () => call<ConsoleOverview>(ADMIN_EP.overview, { cache: 'no-store' }),
  schema: () => call<import('@closechat/shared/admin').CommunityPlan>(ADMIN_EP.communitySchema,{cache:'no-store'}),
  syncSchema: (digest:string,action_token:string) => post<import('@closechat/shared/admin').CommunityPlan>(
    ADMIN_EP.communitySchema,{digest,action_token}),
  clearDetails: (account:string,action_token:string) => post<null>(
    ADMIN_EP.users+'/'+encodeURIComponent(account)+'/details/clear',{action_token}),
  environment: () => call<ConfigSnapshot>(ADMIN_EP.environment, { cache: 'no-store' }),
  environmentDocument: (draft:ConfigDraft) => post<ConfigDocument>(ADMIN_EP.environmentDocument,{draft}),
  testEnvironment: (draft: ConfigDraft,trial:ConfigTrial) => post<ConfigTest>(ADMIN_EP.testEnvironment, { draft,trial }),
  previewEnvironment: (draft: ConfigDraft) => post<ConfigPlan>(ADMIN_EP.previewEnvironment, { draft }),
  applyEnvironment: (draft: ConfigDraft, target: string, action_token: string) =>
    post<{ version: ConfigVersion; auditRecorded: boolean }>(ADMIN_EP.environment, { draft, target, action_token }),
  accounts: (query: string, offset: number) => call<{ users: AccountChoice[]; total: number }>(
    ADMIN_EP.users + '?picker=1&query=' + encodeURIComponent(query) + '&limit=8&offset=' + offset),
  plugins: () => call<import('@closechat/shared/plugins').Registry & {ready:boolean}>(ADMIN_EP.plugins,{cache:'no-store'}),
  pluginSchema: (id:string) => call<import('@closechat/shared/plugins').PluginSchemaStatus>(ADMIN_EP.pluginSchema+'?plugin_id='+encodeURIComponent(id),{cache:'no-store'}),
  applyPluginSchema: (plugin_id:string,digest:string,action_token:string) =>
    post<import('@closechat/shared/plugins').PluginSchemaStatus>(ADMIN_EP.pluginSchema,{plugin_id,digest,action_token}),
  pluginLogs: () => call<{ready:boolean;events:import('@closechat/shared/plugins').PluginLog[]}>(ADMIN_EP.pluginLogs,{cache:'no-store'}),
  changePlugin: (change: import('@closechat/shared/plugins').Change, reviewed_digest?:string) =>
    post<import('@closechat/shared/plugins').Registry>(ADMIN_EP.plugins,{change,reviewed_digest}),
  bootstrapState: (signal?:AbortSignal) =>
    call<{ initialized: boolean; bootstrapAvailable: boolean; rootPresent: boolean; time: number; setup?:boolean }>(
      ADMIN_EP.bootstrapState,signal?{signal,cache:'no-store'}:{}),
  setupFields: (key:string) => post<import('@closechat/shared/admin').InstallationFields>(ADMIN_EP.setup,{key}),
  setupPreview: (key:string,draft:ConfigDraft) => post<ConfigPlan>(ADMIN_EP.setup,{key,draft}),
  setupTest: (key:string,draft:ConfigDraft) => post<ConfigTest>(ADMIN_EP.setup,{key,draft,action:'test'}),
  setupDocument: (key:string,draft:ConfigDraft) =>
    post<{document:string}>(ADMIN_EP.setup,{key,draft,action:'document'}),
  setupEdit: (key:string,draft:ConfigDraft,text:string) =>
    post<{changes:ConfigDraft['changes']}>(ADMIN_EP.setup,{key,draft,action:'document',text}),
  setupPlan: (key:string,draft:ConfigDraft,target:string) =>
    post<import('@closechat/shared/admin').InstallationPlan>(ADMIN_EP.setup,{key,draft,target,action:'plan'}),
  setupApply: (key:string,draft:ConfigDraft,target:string,digest?:string,startServices=false) =>
    post<{saved:boolean}>(ADMIN_EP.setup,{key,draft,target,...(digest && {action:'sync',digest,confirm:true,startServices})}),
  setupSkip: (key:string) => post<{saved:false}>(ADMIN_EP.setup,{key,action:'skip',confirm:true}),
  bootstrap: (input: { token: string; username: string; password: string; mfa_secret: string; mfa_code: string }) =>
    post<{ account_id: string; username: string; otpauth: string }>(ADMIN_EP.bootstrapRedeem, input),
  login: (input: { username: string; password: string; totp?: string }) =>
    call<{ actor: AdminActor; expires_at: number } | { ticket: string }>(ADMIN_EP.login, { method: 'POST', body: JSON.stringify(input) }),
  enroll: (input: { ticket: string; secret: string; code: string }) =>
    post<{ actor: AdminActor; expires_at: number }>(ADMIN_EP.mfaEnroll, input),
  logout: () => post<null>(ADMIN_EP.logout),
  me: () => call<{ actor: AdminActor; expires_in_ms: number }>(ADMIN_EP.me),
  reauth: (input: { password?: string; totp: string; action: string; target_id: string | null }) =>
    post<{ token: string; expires_at: number; action: string }>(ADMIN_EP.reauth, input),
  users: (query: string, limit = 20, offset = 0, filter: DirectoryFilter = {}) =>
    call<{ users: AdminUserRow[]; total: number }>(ADMIN_EP.users + listParams(limit, offset, { ...filter, query })),
  devices:(account:string)=>call<{devices:import('@closechat/shared/protocol').LoginDevice[]}>(ADMIN_EP.userDevices(account),{cache:'no-store'}),
  revokeDevice:(account:string,login:string,token:string)=>post(ADMIN_EP.userDevices(account),{login,action_token:token}),
  setUserStatus: (accountId: string, status: string, actionToken: string) =>
    post<null>(ADMIN_EP.userStatus(accountId), { status, action_token: actionToken }),
  updateUserProfile: (accountId: string, input: { nickname: string; avatar: string | null; action_token: string }) =>
    call<null>(ADMIN_EP.userProfile(accountId), { method: 'PATCH', body: JSON.stringify(input) }),
  invitations: (limit = 20, offset = 0, filter: InvitationFilter = {}) =>
    call<{ invitations: InvitationRow[]; total: number }>(ADMIN_EP.invitations + listParams(limit, offset, filter)),
  createInvitation: (input: { max_uses: number; lifetime_hours: number; action_token: string }) =>
    post<{ invitation_id: string; code: string; max_uses: number; expires_at: number }>(ADMIN_EP.invitations, input),
  revokeInvitation: (invitationId: string, actionToken: string) =>
    post<null>(ADMIN_EP.invitationRevoke(invitationId), { action_token: actionToken }),
  grants: (limit = 20, offset = 0, filter: GrantFilter = {}) =>
    call<{ grants: GrantRow[]; total: number; root_account_id: string | null }>(ADMIN_EP.grants + listParams(limit, offset, filter)),
  createGrant: (input: { username: string; role: string; expires_in_days: number; action_token: string }) =>
    post<{ grant_id: string }>(ADMIN_EP.grants, input),
  revokeGrant: (grantId: string, actionToken: string) =>
    post<null>(ADMIN_EP.grantRevoke(grantId), { action_token: actionToken }),
  audit: (input: { outcome?: AuditOutcome | undefined; limit?: number; offset?: number; actor_id?: string; action?: string; from?: number; to?: number }) => {
    const params = new URLSearchParams({ limit: String(input.limit ?? 30), offset: String(input.offset ?? 0) });
    if (input.outcome) params.set('outcome', input.outcome);
    if (input.actor_id) params.set('actor_id', input.actor_id);
    if (input.action) params.set('action', input.action);
    if (input.from !== undefined) params.set('from', String(input.from));
    if (input.to !== undefined) params.set('to', String(input.to));
    return call<{ events: AuditEvent[]; total: number }>(ADMIN_EP.audit + '?' + params.toString());
  },
  auditExportUrl: (sinceHours: number) => ADMIN_EP.auditExport + '?since_hours=' + sinceHours,
  transferRoot: (input: { target_username: string; confirmation: string; action_token: string }) =>
    post<null>(ADMIN_EP.rootTransfer, input),
};

export { ADMIN_API_BASE };
