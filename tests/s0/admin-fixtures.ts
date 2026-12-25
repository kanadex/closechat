/*
 * In-memory administration ports for tests. They implement the same structural
 * contract the MySQL store exposes, so the service and HTTP layers run unmodified
 * without touching a real database.
 */
import { randomUUID } from 'node:crypto';
import { grantState, invitationState, type DirectoryFilter, type GrantFilter, type InvitationFilter,
  type AdminRole, type AuditOutcome, type UserStatus } from '../../packages/shared/src/admin.ts';
import type {
  AdminCredentialRow, AdminSessionRecord, AdminStorePort, AdminUserRow, BootstrapOutcome, GrantRow,
  InvitationRow, RootState,
} from '../../packages/api-server/src/admin/admin-store.ts';
import type { AuditAppendInput, AuditEventRow, AuditStorePort } from '../../packages/api-server/src/admin/audit-store.ts';

interface Account { accountId: string; username: string; nickname: string; avatar: string | null; status: UserStatus; passwordHash: string; mfaCiphertext: Buffer | null; joinedAt: number }

export class FakeAdminStore implements AdminStorePort {
  root: RootState = { initialized: false, rootAccountId: null, bootstrapExpiresAt: null, bootstrapConsumed: false, rootVersion: 0 };

  bootstrapDigest: Buffer | null = null;

  readonly accounts = new Map<string, Account>();

  readonly grants = new Map<string, { accountId: string; role: AdminRole; grantedBy: string; grantedAt: number; expiresAt: number | null }>();

  readonly sessions = new Map<string, { accountId: string; digest: string; openedAt: number; lastSeen: number; expiresAt: number; revoked: boolean }>();

  readonly actionTokens = new Map<string, { accountId: string; action: string; targetId: string | null; expiresAt: number; consumed: boolean }>();

  readonly invitations = new Map<string, InvitationRow>();

  addAccount(input: { username: string; passwordHash: string; status?: UserStatus; mfaCiphertext?: Buffer | null }): string {
    const accountId = randomUUID();
    this.accounts.set(accountId, {
      accountId, username: input.username, nickname: input.username, avatar: null, status: input.status ?? 'active',
      passwordHash: input.passwordHash, mfaCiphertext: input.mfaCiphertext ?? null, joinedAt: 1_700_000_000_000,
    });
    return accountId;
  }

  async ensureRootRow(): Promise<void> { /* The fake starts with a singleton state object. */ }

  async readRootState(): Promise<RootState> { return { ...this.root }; }

  async stageBootstrapToken(digest: Buffer, expiresAt: number): Promise<boolean> {
    this.bootstrapDigest = Buffer.from(digest);
    this.root = { ...this.root, bootstrapExpiresAt: expiresAt, bootstrapConsumed: false };
    return true;
  }

  async redeemBootstrap(input: { tokenDigest: Buffer; username: string; passwordHash: string; mfaCiphertext: Buffer; now: number }): Promise<BootstrapOutcome> {
    if (this.root.initialized) return { status: 'already_initialized' };
    if (!this.bootstrapDigest || !this.bootstrapDigest.equals(input.tokenDigest)) return { status: 'invalid' };
    if (!this.root.bootstrapExpiresAt || this.root.bootstrapExpiresAt <= input.now) return { status: 'expired' };
    if ([...this.accounts.values()].some(account => account.username === input.username)) return { status: 'username_taken' };
    const accountId = this.addAccount({ username: input.username, passwordHash: input.passwordHash, mfaCiphertext: input.mfaCiphertext });
    this.root = { initialized: true, rootAccountId: accountId, bootstrapExpiresAt: null, bootstrapConsumed: true, rootVersion: 1 };
    return { status: 'ok', accountId };
  }

  async findCredential(username: string): Promise<AdminCredentialRow | null> {
    const account = [...this.accounts.values()].find(entry => entry.username === username);
    return account ? {
      accountId: account.accountId, username: account.username, status: account.status,
      passwordHash: account.passwordHash, mfaCiphertext: account.mfaCiphertext,
    } : null;
  }

  async activeRoles(accountId: string, now: number): Promise<AdminRole[]> {
    return [...this.grants.values()]
      .filter(grant => grant.accountId === accountId && (grant.expiresAt === null || grant.expiresAt > now))
      .map(grant => grant.role);
  }

  async replaceMfa(accountId:string,previous:Buffer,next:Buffer){
    if(!this.accounts.get(accountId)?.mfaCiphertext?.equals(previous))return false;
    await this.saveMfa(accountId,next);
    return true;
  }

  async saveMfa(accountId: string, ciphertext: Buffer): Promise<void> {
    const account = this.accounts.get(accountId);
    if (account) account.mfaCiphertext = Buffer.from(ciphertext);
  }

  async createSession(input: { sessionId: string; accountId: string; tokenDigest: Buffer; expiresAt: number; now: number }): Promise<void> {
    this.sessions.set(input.sessionId, {
      accountId: input.accountId, digest: input.tokenDigest.toString('hex'),
      openedAt: input.now, lastSeen: input.now, expiresAt: input.expiresAt, revoked: false,
    });
  }

  async readSession(tokenDigest: Buffer, now: number, idleMs: number): Promise<AdminSessionRecord | null> {
    const digest = tokenDigest.toString('hex');
    for (const [sessionId, session] of this.sessions) {
      if (session.digest !== digest || session.revoked) continue;
      if (session.expiresAt <= now || session.lastSeen + idleMs <= now) return null;
      return { sessionId, accountId: session.accountId, expiresAt: session.expiresAt, lastSeenAt: session.lastSeen };
    }
    return null;
  }

  async touchSession(sessionId: string, now: number, _idleMs?: number, renewTo?: number): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.revoked) return;
    session.lastSeen = now;
    if (typeof renewTo === 'number') session.expiresAt = renewTo;
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) session.revoked = true;
  }

  async revokeAllSessions(accountId: string): Promise<void> {
    for (const session of this.sessions.values()) if (session.accountId === accountId) session.revoked = true;
  }

  async issueActionToken(input: { digest: Buffer; accountId: string; action: string; targetId: string | null; expiresAt: number }): Promise<void> {
    this.actionTokens.set(input.digest.toString('hex'), {
      accountId: input.accountId, action: input.action, targetId: input.targetId, expiresAt: input.expiresAt, consumed: false,
    });
  }

  async consumeActionToken(input: { digest: Buffer; accountId: string; action: string; targetId: string | null; now: number }): Promise<boolean> {
    const token = this.actionTokens.get(input.digest.toString('hex'));
    if (!token || token.consumed) return false;
    if (token.accountId !== input.accountId || token.action !== input.action || token.targetId !== input.targetId) return false;
    if (token.expiresAt <= input.now) return false;
    token.consumed = true;
    return true;
  }

  async consumeEnrollmentTicket(digest: Buffer, now: number): Promise<{ accountId: string; username: string } | null> {
    const token = this.actionTokens.get(digest.toString('hex'));
    if (!token || token.consumed || token.action !== 'mfa.enroll' || token.expiresAt <= now) return null;
    token.consumed = true;
    const account = this.accounts.get(token.accountId);
    return account ? { accountId: account.accountId, username: account.username } : null;
  }

  async searchUsers(input: DirectoryFilter & { at?: number; query: string; limit: number; offset: number }): Promise<{ users: AdminUserRow[]; total: number }> {
    const roles = (id:string) => [...this.grants.values()].filter(g=>g.accountId===id && (g.expiresAt===null || g.expiresAt>(input.at??Date.now()))).map(g=>g.role);
    const matching = [...this.accounts.values()]
      .filter(account => !input.status || account.status === input.status)
      .filter(({accountId:id}) => !input.role || (this.root.rootAccountId===id ? input.role==='root' :
        input.role==='none' ? !roles(id).length : input.role!=='root' && roles(id).includes(input.role)))
      .filter(account => input.query.length === 0 || account.username.startsWith(input.query) || account.nickname.toLowerCase().startsWith(input.query))
      .sort((a, b) => (input.order==='username'?0:(input.order==='oldest'?1:-1)*(a.joinedAt-b.joinedAt)) || a.username.localeCompare(b.username));
    const users = matching.slice(input.offset, input.offset + input.limit).map(account => ({
      account_id: account.accountId, username: account.username, nickname: account.nickname,
      avatar: account.avatar,
      status: account.status, joined_at: account.joinedAt,
      roles: roles(account.accountId),
    }));
    return { users, total: matching.length };
  }

  async updateUserProfile(input: { accountId: string; nickname: string; avatar: string | null }): Promise<boolean> {
    const account = this.accounts.get(input.accountId);
    if (!account) return false;
    account.nickname = input.nickname;
    account.avatar = input.avatar;
    return true;
  }

  async setUserStatus(input: { accountId: string; status: UserStatus }): Promise<{ previous: UserStatus | null }> {
    const account = this.accounts.get(input.accountId);
    if (!account) return { previous: null };
    const previous = account.status;
    account.status = input.status;
    if (input.status !== 'active') await this.revokeAllSessions(input.accountId);
    return { previous };
  }

  async listInvitations(limit:number,offset:number,filter:InvitationFilter & {creator?:string|undefined;at?:number}={}): Promise<{invitations:InvitationRow[];total:number}> {
    const all = [...this.invitations.values()]
      .filter(row=>(!filter.creator || row.created_by===filter.creator) && (!filter.status || invitationState(row,filter.at??Date.now())===filter.status))
      .sort((a,b)=>(filter.order==='expiry' ? (a.expires_at??Infinity)-(b.expires_at??Infinity):0) || b.created_at-a.created_at);
    return { invitations: all.slice(offset, offset + limit), total: all.length };
  }

  async createInvitation(input: { digest: Buffer; maxUses: number; expiresAt: number | null; createdBy: string }): Promise<string> {
    const invitationId = randomUUID();
    this.invitations.set(invitationId, {
      invitation_id: invitationId, max_uses: input.maxUses, used_count: 0,
      expires_at: input.expiresAt, revoked_at: null, created_at: Date.now(), created_by: input.createdBy,
    });
    return invitationId;
  }

  async revokeInvitation(invitationId: string): Promise<InvitationRow | null> {
    const invitation = this.invitations.get(invitationId);
    if (!invitation || invitation.revoked_at !== null) return null;
    invitation.revoked_at = Date.now();
    return { ...invitation };
  }

  async listGrants(limit: number, offset: number, filter:GrantFilter & {at?:number}={}): Promise<{ grants: GrantRow[]; total: number }> {
    const all: GrantRow[] = [...this.grants.entries()].map(([grantId, grant]) => ({
      grant_id: grantId,
      account_id: grant.accountId,
      username: this.accounts.get(grant.accountId)?.username ?? '',
      role: grant.role, granted_by: grant.grantedBy, granted_at: grant.grantedAt, expires_at: grant.expiresAt,
    })).filter(row=>(!filter.role || row.role===filter.role) && (!filter.status || grantState(row,filter.at??Date.now())===filter.status))
      .sort((a,b)=>(filter.order==='expiry' ? (a.expires_at??Infinity)-(b.expires_at??Infinity):0) || b.granted_at-a.granted_at);
    return { grants: all.slice(offset, offset + limit), total: all.length };
  }

  async createGrant(input: { accountId: string; role: AdminRole; grantedBy: string; expiresAt: number | null }): Promise<string> {
    if ([...this.grants.values()].some(grant => grant.accountId === input.accountId && grant.role === input.role)) {
      const error = new Error('duplicate grant') as Error & { code: string };
      error.code = 'ER_DUP_ENTRY';
      throw error;
    }
    const grantId = randomUUID();
    this.grants.set(grantId, { ...input, grantedAt: Date.now() });
    return grantId;
  }

  async revokeGrant(grantId: string): Promise<{ accountId: string; role: AdminRole } | null> {
    const grant = this.grants.get(grantId);
    if (!grant) return null;
    this.grants.delete(grantId);
    return { accountId: grant.accountId, role: grant.role };
  }

  async findAccountIdByUsername(username: string): Promise<{ accountId: string; username: string; status: UserStatus } | null> {
    const account = [...this.accounts.values()].find(entry => entry.username === username);
    return account ? { accountId: account.accountId, username: account.username, status: account.status } : null;
  }

  async findUsername(accountId: string): Promise<{ username: string; mfaEnrolled: boolean } | null> {
    const account = this.accounts.get(accountId);
    return account ? { username: account.username, mfaEnrolled: account.mfaCiphertext !== null } : null;
  }

  async transferRoot(input: { fromAccountId: string; toAccountId: string }): Promise<boolean> {
    if (this.root.rootAccountId !== input.fromAccountId) return false;
    this.root = { ...this.root, rootAccountId: input.toAccountId, rootVersion: this.root.rootVersion + 1 };
    return true;
  }
}

export class FakeAuditStore implements AuditStorePort {
  readonly events: AuditAppendInput[] = [];

  backlog = 0;

  async append(input: AuditAppendInput): Promise<string> {
    this.events.push(input);
    return randomUUID();
  }

  async pendingCount(): Promise<number> { return this.backlog; }

  async deliverPending(): Promise<{ delivered: number; remaining: number }> {
    return { delivered: 0, remaining: this.backlog };
  }

  async list(input: { limit:number;offset:number;outcome?:AuditOutcome|undefined;actorId?:string|null;action?:string|null;from?:number|null;to?:number|null }): Promise<{ events: AuditEventRow[]; total: number }> {
    const matching = this.events.filter(event=>(!input.actorId || event.actorId===input.actorId) && (!input.action || event.action===input.action)
      && (!input.outcome || input.outcome===event.outcome) && (input.from==null || event.occurredAt>=input.from) && (input.to==null || event.occurredAt<input.to));
    const rows = matching.slice(input.offset, input.offset + input.limit).map((event, index): AuditEventRow => ({
      event_id: 'e' + index, request_id: event.requestId, actor_id: event.actorId, actor_username: null,
      action: event.action, target_type: event.targetType, target_id: event.targetId,
      outcome: event.outcome as AuditOutcome, metadata: event.metadata, occurred_at: event.occurredAt,
    }));
    return { events: rows, total: matching.length };
  }

  async exportSince(sinceMs: number, limit: number): Promise<AuditEventRow[]> {
    return (await this.list({ limit, offset: 0 })).events.filter(event => event.occurred_at >= sinceMs);
  }
}
