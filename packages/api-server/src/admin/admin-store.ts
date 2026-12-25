/*
 * Persistence for the administration application: root bootstrap, administrator
 * sessions, action tokens, grants, invitations and account status.
 * This module never reads or writes conversations, messages or device key material.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AdminRole, UserStatus, DirectoryFilter, InvitationFilter, GrantFilter } from '@closechat/shared/admin';

export interface RootState {
  initialized: boolean;
  rootAccountId: string | null;
  bootstrapExpiresAt: number | null;
  bootstrapConsumed: boolean;
  rootVersion: number;
}

export interface AdminCredentialRow {
  accountId: string;
  username: string;
  status: UserStatus;
  passwordHash: string;
  mfaCiphertext: Buffer | null;
}

export interface AdminSessionRecord {
  sessionId: string;
  accountId: string;
  expiresAt: number;
  lastSeenAt: number;
}

export interface AdminUserRow {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  status: UserStatus;
  joined_at: number;
  roles: AdminRole[];
}

export interface InvitationRow {
  invitation_id: string;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
  created_by: string;
}

export interface GrantRow {
  grant_id: string;
  account_id: string;
  username: string;
  role: AdminRole;
  granted_by: string;
  granted_at: number;
  expires_at: number | null;
}

export type BootstrapOutcome =
  | { status: 'ok'; accountId: string }
  | { status: 'invalid' | 'expired' | 'already_initialized' | 'username_taken' };

const rolesOf = (value: unknown): AdminRole[] =>
  typeof value === 'string' && value.length > 0 ? (value.split(',') as AdminRole[]) : [];

/** Structural port used by the service; a test double only needs these methods. */
export type AdminStorePort = Pick<AdminStore,
  | 'readRootState' | 'redeemBootstrap' | 'findCredential' | 'activeRoles' | 'saveMfa' | 'replaceMfa'
  | 'createSession' | 'readSession' | 'touchSession' | 'revokeSession' | 'revokeAllSessions'
  | 'issueActionToken' | 'consumeActionToken' | 'consumeEnrollmentTicket'
  | 'searchUsers' | 'setUserStatus' | 'updateUserProfile' | 'listInvitations' | 'createInvitation' | 'revokeInvitation'
  | 'listGrants' | 'createGrant' | 'revokeGrant' | 'findAccountIdByUsername' | 'findUsername' | 'transferRoot'>;

export class AdminStore {
  private readonly business: Pool;

  constructor(business: Pool) {
    this.business = business;
  }

  async ensureRootRow(): Promise<void> {
    await this.business.execute(
      'INSERT IGNORE INTO admin_root_state (root_slot, mfa_required, root_version) VALUES (1, TRUE, 0)',
    );
  }

  async readRootState(): Promise<RootState> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id, UNIX_TIMESTAMP(bootstrap_expires_at) * 1000 AS bootstrap_expires_at_ms, bootstrap_consumed_at, initialized_at, root_version FROM admin_root_state WHERE root_slot = 1',
    );
    const row = (rows as Array<Record<string, unknown>>)[0];
    if (!row) return { initialized: false, rootAccountId: null, bootstrapExpiresAt: null, bootstrapConsumed: false, rootVersion: 0 };
    return {
      initialized: row.initialized_at !== null,
      rootAccountId: (row.account_id as string | null) ?? null,
      bootstrapExpiresAt: row.bootstrap_expires_at_ms === null ? null : Number(row.bootstrap_expires_at_ms),
      bootstrapConsumed: row.bootstrap_consumed_at !== null,
      rootVersion: Number(row.root_version ?? 0),
    };
  }

  /** Replaces an unused or expired bootstrap token; a consumed token is never revived. */
  async stageBootstrapToken(digest: Buffer, expiresAt: number): Promise<boolean> {
    const [result] = await this.business.execute(
      'UPDATE admin_root_state SET bootstrap_digest = ?, bootstrap_expires_at = FROM_UNIXTIME(? / 1000), bootstrap_consumed_at = NULL WHERE root_slot = 1 AND initialized_at IS NULL AND bootstrap_consumed_at IS NULL',
      [digest, expiresAt],
    );
    return (result as { affectedRows: number }).affectedRows === 1;
  }

  async redeemBootstrap(input: {
    tokenDigest: Buffer; username: string; passwordHash: string; mfaCiphertext: Buffer; now: number;
  }): Promise<BootstrapOutcome> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT bootstrap_digest, UNIX_TIMESTAMP(bootstrap_expires_at) * 1000 AS bootstrap_expires_at_ms, bootstrap_consumed_at, initialized_at FROM admin_root_state WHERE root_slot = 1 FOR UPDATE',
      );
      const row = (rows as Array<Record<string, unknown>>)[0];
      if (!row) { await connection.rollback(); return { status: 'invalid' }; }
      if (row.initialized_at !== null || row.bootstrap_consumed_at !== null) { await connection.rollback(); return { status: 'already_initialized' }; }
      const stored = row.bootstrap_digest as Buffer | null;
      if (!stored || !timingSafeEqual(Buffer.from(stored), input.tokenDigest)) { await connection.rollback(); return { status: 'invalid' }; }
      const expiresAt = row.bootstrap_expires_at_ms === null ? null : Number(row.bootstrap_expires_at_ms);
      if (expiresAt === null || expiresAt <= input.now) { await connection.rollback(); return { status: 'expired' }; }

      const accountId = randomUUID();
      await connection.execute(
        'INSERT INTO users (account_id, username, nickname, joined_at) VALUES (UUID_TO_BIN(?), ?, ?, FROM_UNIXTIME(? / 1000))',
        [accountId, input.username, input.username, input.now],
      );
      await connection.execute(
        'INSERT INTO account_credentials (account_id, password_hash) VALUES (UUID_TO_BIN(?), ?)',
        [accountId, input.passwordHash],
      );
      await connection.execute(
        'INSERT INTO admin_mfa_credentials (account_id, credential_ciphertext, key_version) VALUES (UUID_TO_BIN(?), ?, 1)',
        [accountId, input.mfaCiphertext],
      );
      await connection.execute(
        'UPDATE admin_root_state SET account_id = UUID_TO_BIN(?), bootstrap_digest = NULL, bootstrap_consumed_at = FROM_UNIXTIME(? / 1000), bootstrap_expires_at = NULL, initialized_at = FROM_UNIXTIME(? / 1000), root_version = root_version + 1 WHERE root_slot = 1',
        [accountId, input.now, input.now],
      );
      await connection.commit();
      return { status: 'ok', accountId };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        return { status: 'username_taken' };
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async findCredential(username: string): Promise<AdminCredentialRow | null> {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(u.account_id) AS account_id, u.username, u.status, c.password_hash,
              m.credential_ciphertext AS mfa_ciphertext
         FROM users u
         JOIN account_credentials c ON c.account_id = u.account_id
         LEFT JOIN admin_mfa_credentials m ON m.account_id = u.account_id
        WHERE u.username = ? LIMIT 1`,
      [username],
    );
    const row = (rows as Array<Record<string, any>>)[0];
    if (!row) return null;
    return {
      accountId: row.account_id, username: row.username, status: row.status,
      passwordHash: row.password_hash, mfaCiphertext: row.mfa_ciphertext ? Buffer.from(row.mfa_ciphertext) : null,
    };
  }

  async activeRoles(accountId: string, now: number): Promise<AdminRole[]> {
    const [rows] = await this.business.execute(
      'SELECT role FROM admin_grants WHERE account_id = UUID_TO_BIN(?) AND (expires_at IS NULL OR expires_at > FROM_UNIXTIME(? / 1000))',
      [accountId, now],
    );
    return (rows as Array<{ role: AdminRole }>).map(row => row.role);
  }

  /** Never overwrite a concurrent TOTP use, passkey removal or MFA reset. */
  async replaceMfa(accountId:string,previous:Buffer,next:Buffer):Promise<boolean>{
    const [result]=await this.business.execute(
      'UPDATE admin_mfa_credentials SET credential_ciphertext=? WHERE account_id=UUID_TO_BIN(?) AND credential_ciphertext=?',
      [next,accountId,previous]);
    return (result as {affectedRows:number}).affectedRows===1;
  }

  async saveMfa(accountId: string, ciphertext: Buffer): Promise<void> {
    await this.business.execute(
      'INSERT INTO admin_mfa_credentials (account_id, credential_ciphertext, key_version, enrolled_at) VALUES (UUID_TO_BIN(?), ?, 1, NOW(3)) ON DUPLICATE KEY UPDATE credential_ciphertext = VALUES(credential_ciphertext), key_version = VALUES(key_version), enrolled_at = NOW(3)',
      [accountId, ciphertext],
    );
  }

  /** Drops the TOTP credential so the account falls back to the enrolment gate on next sign-in. */
  async clearMfa(accountId: string): Promise<void> {
    await this.business.execute('DELETE FROM admin_mfa_credentials WHERE account_id = UUID_TO_BIN(?)', [accountId]);
  }

  /** A lost device also means every session started with it is no longer trustworthy. */
  async revokeAccountSessions(accountId: string, now: number): Promise<void> {
    await this.business.execute(
      'UPDATE admin_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [now, accountId],
    );
  }

  async createSession(input: { sessionId: string; accountId: string; tokenDigest: Buffer; expiresAt: number; now: number }): Promise<void> {
    await this.business.execute(
      'INSERT INTO admin_sessions (session_id, account_id, token_digest, created_at, last_seen_at, expires_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?, FROM_UNIXTIME(? / 1000), FROM_UNIXTIME(? / 1000), FROM_UNIXTIME(? / 1000))',
      [input.sessionId, input.accountId, input.tokenDigest, input.now, input.now, input.expiresAt],
    );
  }

  async readSession(tokenDigest: Buffer, now: number, idleMs: number): Promise<AdminSessionRecord | null> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(session_id) AS session_id, BIN_TO_UUID(account_id) AS account_id, UNIX_TIMESTAMP(expires_at) * 1000 AS expires_at_ms, UNIX_TIMESTAMP(last_seen_at) * 1000 AS last_seen_at_ms FROM admin_sessions WHERE token_digest = ? AND revoked_at IS NULL LIMIT 1',
      [tokenDigest],
    );
    const row = (rows as Array<Record<string, unknown>>)[0];
    if (!row) return null;
    const expiresAt = row.expires_at_ms === null ? null : Number(row.expires_at_ms);
    const lastSeenAt = row.last_seen_at_ms === null ? null : Number(row.last_seen_at_ms);
    if (expiresAt === null || lastSeenAt === null) return null;
    if (expiresAt <= now || lastSeenAt + idleMs <= now) return null;
    return { sessionId: String(row.session_id), accountId: String(row.account_id), expiresAt, lastSeenAt };
  }

  /**
   * Slides both timestamps: an operator who keeps working is never signed out mid-task, and
   * the window only closes after a full idle period. The guard repeats the idle check so a
   * session that lapsed between read and touch is not resurrected.
   */
  async touchSession(sessionId: string, now: number, idleMs: number, renewTo: number): Promise<void> {
    await this.business.execute(
      'UPDATE admin_sessions SET last_seen_at = FROM_UNIXTIME(? / 1000), expires_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?) AND revoked_at IS NULL AND last_seen_at + INTERVAL ? SECOND > FROM_UNIXTIME(? / 1000)',
      [now, renewTo, sessionId, Math.floor(idleMs / 1000), now],
    );
  }

  async revokeSession(sessionId: string, now: number): Promise<void> {
    await this.business.execute(
      'UPDATE admin_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [now, sessionId],
    );
  }

  async revokeAllSessions(accountId: string, now: number): Promise<void> {
    await this.business.execute(
      'UPDATE admin_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [now, accountId],
    );
  }

  async issueActionToken(input: { digest: Buffer; accountId: string; action: string; targetId: string | null; expiresAt: number }): Promise<void> {
    await this.business.execute(
      'INSERT INTO admin_action_tokens (token_digest, account_id, action, target_id, expires_at) VALUES (?, UUID_TO_BIN(?), ?, UUID_TO_BIN(?), FROM_UNIXTIME(? / 1000))',
      [input.digest, input.accountId, input.action, input.targetId, input.expiresAt],
    );
  }

  /** Consumption is a single conditional update so two concurrent requests cannot share one token. */
  async consumeActionToken(input: { digest: Buffer; accountId: string; action: string; targetId: string | null; now: number }): Promise<boolean> {
    const [result] = await this.business.execute(
      `UPDATE admin_action_tokens SET consumed_at = FROM_UNIXTIME(? / 1000)
          WHERE token_digest = ? AND account_id = UUID_TO_BIN(?) AND action = ?
            AND ((target_id IS NULL AND ? IS NULL) OR target_id = UUID_TO_BIN(?))
            AND consumed_at IS NULL AND expires_at > FROM_UNIXTIME(? / 1000)`,
      [input.now, input.digest, input.accountId, input.action, input.targetId, input.targetId, input.now],
    );
    return (result as { affectedRows: number }).affectedRows === 1;
  }

  async dropExpiredActionTokens(now: number): Promise<void> {
    await this.business.execute('DELETE FROM admin_action_tokens WHERE expires_at <= FROM_UNIXTIME(? / 1000)', [now]);
  }

  async findUsername(accountId: string): Promise<{ username: string; mfaEnrolled: boolean } | null> {
    const [rows] = await this.business.execute(
      'SELECT u.username, (m.account_id IS NOT NULL) AS mfa_enrolled FROM users u LEFT JOIN admin_mfa_credentials m ON m.account_id = u.account_id WHERE u.account_id = UUID_TO_BIN(?) LIMIT 1',
      [accountId],
    );
    const row = (rows as Array<{ username: string; mfa_enrolled: number }>)[0];
    return row ? { username: row.username, mfaEnrolled: Boolean(row.mfa_enrolled) } : null;
  }

  /** Enrollment tickets are ordinary action tokens bound to the mfa.enroll action. */
  async consumeEnrollmentTicket(digest: Buffer, now: number): Promise<{ accountId: string; username: string } | null> {
    const [result] = await this.business.execute(
      'UPDATE admin_action_tokens SET consumed_at = FROM_UNIXTIME(? / 1000) WHERE token_digest = ? AND action = ? AND consumed_at IS NULL AND expires_at > FROM_UNIXTIME(? / 1000)',
      [now, digest, 'mfa.enroll', now],
    );
    if ((result as { affectedRows: number }).affectedRows !== 1) return null;
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(t.account_id) AS account_id, u.username FROM admin_action_tokens t JOIN users u ON u.account_id = t.account_id WHERE t.token_digest = ? LIMIT 1',
      [digest],
    );
    const row = (rows as Array<{ account_id: string; username: string }>)[0];
    return row ? { accountId: row.account_id, username: row.username } : null;
  }

  async overview(includeGrants: boolean) {
    const [result] = await this.business.execute(
      `SELECT COUNT(*) AS accounts, COALESCE(SUM(status='active'),0) AS active,
          COALESCE(SUM(joined_at >= UTC_TIMESTAMP(3) - INTERVAL 24 HOUR),0) AS registrations,
          (SELECT COUNT(*) FROM invitations WHERE revoked_at IS NULL AND used_count < max_uses
            AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))) AS invitations,
          (SELECT COALESCE(SUM(max_uses-used_count),0) FROM invitations WHERE revoked_at IS NULL
            AND used_count < max_uses AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))) AS remaining,
          ${includeGrants ? '(SELECT COUNT(*) FROM admin_grants WHERE expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))' : 'NULL'} AS grants
        FROM users`);
    const row = (result as Array<Record<string, number | string>>)[0]!;
    return { accounts: Number(row.accounts), registrations: Number(row.registrations), active: Number(row.active), invitations: Number(row.invitations),
      remaining: Number(row.remaining), grants: includeGrants ? Number(row.grants) : null };
  }

  async searchUsers(input: DirectoryFilter & { at?: number; query: string; limit: number; offset: number; picker?: boolean }): Promise<{ users: AdminUserRow[]; total: number }> {
    const term = input.query.replace(/[!%_]/g, '!$&') + '%';
    const ascii = /^[a-z0-9-]{1,39}$/.test(input.query);
    const at = input.at ?? Date.now();
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (input.query) {
      clauses.push(ascii ? "(u.username LIKE ? ESCAPE '!' OR u.nickname LIKE ? ESCAPE '!')" : "u.nickname LIKE ? ESCAPE '!'");
      if (ascii) params.push(term);
      params.push(term);
    }
    if (input.status) { clauses.push('u.status = ?'); params.push(input.status); }
    if (input.role) {
      const root = 'EXISTS (SELECT 1 FROM admin_root_state r WHERE r.root_slot = 1 AND r.account_id = u.account_id)';
      clauses.push(input.role === 'root' ? root : 'NOT ' + root);
      if (input.role !== 'root') {
        const unassigned = input.role === 'none';
        clauses.push((unassigned ? 'NOT ' : '') + 'EXISTS (SELECT 1 FROM admin_grants f WHERE f.account_id = u.account_id'
          + ' AND (f.expires_at IS NULL OR f.expires_at > FROM_UNIXTIME(? / 1000))' + (unassigned ? ')' : ' AND f.role = ?)'));
        params.push(at);
        if (!unassigned) params.push(input.role);
      }
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const order = input.order === 'username' ? 'u.username ASC' : input.order === 'oldest'
      ? 'u.joined_at ASC, u.username ASC' : 'u.joined_at DESC, u.username ASC';
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(u.account_id) AS account_id, u.username, u.nickname, u.avatar_base64 AS avatar, u.status,
              UNIX_TIMESTAMP(u.joined_at) * 1000 AS joined_at,
              GROUP_CONCAT(g.role ORDER BY g.role) AS roles
         FROM users u
         LEFT JOIN admin_grants g ON g.account_id = u.account_id AND (g.expires_at IS NULL OR g.expires_at > FROM_UNIXTIME(? / 1000))
        ${where}
        GROUP BY u.account_id, u.username, u.nickname, u.status, u.joined_at
        ORDER BY (u.username = ?) DESC, ${order}, u.account_id LIMIT ? OFFSET ?`,
      [at, ...params, ascii && (!input.order || input.picker) ? input.query : '', input.limit, input.offset],
    );
    const [countRows] = await this.business.execute(
      'SELECT COUNT(*) AS total FROM users u ' + where, params,
    );
    return {
      users: (rows as Array<Record<string, any>>).map(row => ({
        account_id: row.account_id, username: row.username, nickname: row.nickname,
        avatar: row.avatar ?? null,
        status: row.status, joined_at: Number(row.joined_at), roles: rolesOf(row.roles),
      })),
      total: Number((countRows as Array<{ total: number }>)[0]?.total ?? 0),
    };
  }

  async updateUserProfile(input: { accountId: string; nickname: string; avatar: string | null }): Promise<boolean> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT account_id FROM users WHERE account_id = UUID_TO_BIN(?) FOR UPDATE', [input.accountId],
      );
      if (!(rows as Array<{ account_id: Buffer }>).length) { await connection.rollback(); return false; }
      await connection.execute(
        'UPDATE users SET nickname = ?, avatar_base64 = ?, updated_at = NOW(3) WHERE account_id = UUID_TO_BIN(?)',
        [input.nickname, input.avatar, input.accountId],
      );
      await connection.commit();
      return true;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }

  async setUserStatus(input: { accountId: string; status: UserStatus; now: number }): Promise<{ previous: UserStatus | null }> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT status FROM users WHERE account_id = UUID_TO_BIN(?) FOR UPDATE',
        [input.accountId],
      );
      const row = (rows as Array<{ status: UserStatus }>)[0];
      if (!row) { await connection.rollback(); return { previous: null }; }
      await connection.execute(
        'UPDATE users SET status = ?, updated_at = FROM_UNIXTIME(? / 1000) WHERE account_id = UUID_TO_BIN(?)',
        [input.status, input.now, input.accountId],
      );
      if (input.status !== 'active') {
        await revokeChatSessions(connection, input.accountId, input.now);
        await connection.execute(
          'UPDATE admin_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
          [input.now, input.accountId],
        );
      }
      await connection.commit();
      return { previous: row.status };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  async listInvitations(limit: number, offset: number, filter: Omit<InvitationFilter, 'mine'> & { at?: number; creator?: string | undefined } = {}):
    Promise<{ invitations: InvitationRow[]; total: number }> {
    const clauses: string[] = [];
    const params: (number | string)[] = [];
    if (filter.creator) { clauses.push('created_by = UUID_TO_BIN(?)'); params.push(filter.creator); }
    if (filter.status) {
      clauses.push(filter.status === 'revoked' ? 'revoked_at IS NOT NULL' : 'revoked_at IS NULL');
      if (filter.status !== 'revoked') {
        clauses.push(filter.status === 'expired' ? 'expires_at <= FROM_UNIXTIME(? / 1000)'
          : '(expires_at IS NULL OR expires_at > FROM_UNIXTIME(? / 1000))');
        params.push(filter.at ?? Date.now());
        if (filter.status === 'active') clauses.push('used_count < max_uses');
        if (filter.status === 'exhausted') clauses.push('used_count >= max_uses');
      }
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const order = filter.order === 'expiry' ? 'expires_at IS NULL, expires_at, ' : '';
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(invitation_id) AS invitation_id, max_uses, used_count,
              UNIX_TIMESTAMP(expires_at) * 1000 AS expires_at, UNIX_TIMESTAMP(revoked_at) * 1000 AS revoked_at,
              UNIX_TIMESTAMP(created_at) * 1000 AS created_at, BIN_TO_UUID(created_by) AS created_by
         FROM invitations ${where} ORDER BY ${order}created_at DESC, invitation_id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const [countRows] = await this.business.execute('SELECT COUNT(*) AS total FROM invitations ' + where, params);
    return {
      invitations: (rows as Array<Record<string, any>>).map(row => ({
        invitation_id: row.invitation_id, max_uses: Number(row.max_uses), used_count: Number(row.used_count),
        expires_at: row.expires_at === null ? null : Number(row.expires_at),
        revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
        created_at: Number(row.created_at), created_by: row.created_by,
      })),
      total: Number((countRows as Array<{ total: number }>)[0]?.total ?? 0),
    };
  }

  async createInvitation(input: { digest: Buffer; maxUses: number; expiresAt: number | null; createdBy: string }): Promise<string> {
    const invitationId = randomUUID();
    await this.business.execute(
      'INSERT INTO invitations (invitation_id, code_digest, max_uses, used_count, expires_at, revoked_at, created_by) VALUES (UUID_TO_BIN(?), ?, ?, 0, CASE WHEN ? IS NULL THEN NULL ELSE FROM_UNIXTIME(? / 1000) END, NULL, UUID_TO_BIN(?))',
      [invitationId, input.digest, input.maxUses, input.expiresAt, input.expiresAt, input.createdBy],
    );
    return invitationId;
  }

  async revokeInvitation(invitationId: string, now: number): Promise<InvitationRow | null> {
    const [result] = await this.business.execute(
      'UPDATE invitations SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE invitation_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [now, invitationId],
    );
    if ((result as { affectedRows: number }).affectedRows !== 1) return null;
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(invitation_id) AS invitation_id, max_uses, used_count, UNIX_TIMESTAMP(expires_at) * 1000 AS expires_at, UNIX_TIMESTAMP(revoked_at) * 1000 AS revoked_at, UNIX_TIMESTAMP(created_at) * 1000 AS created_at, BIN_TO_UUID(created_by) AS created_by FROM invitations WHERE invitation_id = UUID_TO_BIN(?)',
      [invitationId],
    );
    const row = (rows as Array<Record<string, any>>)[0];
    return row ? {
      invitation_id: row.invitation_id, max_uses: Number(row.max_uses), used_count: Number(row.used_count),
      expires_at: row.expires_at === null ? null : Number(row.expires_at),
      revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
      created_at: Number(row.created_at), created_by: row.created_by,
    } : null;
  }

  async listGrants(limit: number, offset: number, filter: GrantFilter & { at?: number } = {}):
    Promise<{ grants: GrantRow[]; total: number }> {
    const clauses: string[] = [];
    const params: (number | string)[] = [];
    if (filter.role) { clauses.push('g.role = ?'); params.push(filter.role); }
    if (filter.status) {
      clauses.push(filter.status === 'expired' ? 'g.expires_at <= FROM_UNIXTIME(? / 1000)'
        : '(g.expires_at IS NULL OR g.expires_at > FROM_UNIXTIME(? / 1000))');
      params.push(filter.at ?? Date.now());
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const order = filter.order === 'expiry' ? 'g.expires_at IS NULL, g.expires_at, ' : '';
    const source = 'FROM admin_grants g JOIN users u ON u.account_id = g.account_id ' + where;
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(g.grant_id) AS grant_id, BIN_TO_UUID(g.account_id) AS account_id, u.username, g.role,
              BIN_TO_UUID(g.granted_by) AS granted_by, UNIX_TIMESTAMP(g.granted_at) * 1000 AS granted_at,
              UNIX_TIMESTAMP(g.expires_at) * 1000 AS expires_at
         ${source} ORDER BY ${order}g.granted_at DESC, g.grant_id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const [countRows] = await this.business.execute('SELECT COUNT(*) AS total ' + source, params);
    return {
      grants: (rows as Array<Record<string, any>>).map(row => ({
        grant_id: row.grant_id, account_id: row.account_id, username: row.username, role: row.role,
        granted_by: row.granted_by, granted_at: Number(row.granted_at),
        expires_at: row.expires_at === null ? null : Number(row.expires_at),
      })),
      total: Number((countRows as Array<{ total: number }>)[0]?.total ?? 0),
    };
  }

  async createGrant(input: { accountId: string; role: AdminRole; grantedBy: string; expiresAt: number | null }): Promise<string> {
    const grantId = randomUUID();
    await this.business.execute(
      'INSERT INTO admin_grants (grant_id, account_id, role, granted_by, granted_at, expires_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?, UUID_TO_BIN(?), NOW(3), CASE WHEN ? IS NULL THEN NULL ELSE FROM_UNIXTIME(? / 1000) END)',
      [grantId, input.accountId, input.role, input.grantedBy, input.expiresAt, input.expiresAt],
    );
    return grantId;
  }

  async revokeGrant(grantId: string): Promise<{ accountId: string; role: AdminRole } | null> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id, role FROM admin_grants WHERE grant_id = UUID_TO_BIN(?)',
      [grantId],
    );
    const row = (rows as Array<{ account_id: string; role: AdminRole }>)[0];
    if (!row) return null;
    await this.business.execute('DELETE FROM admin_grants WHERE grant_id = UUID_TO_BIN(?)', [grantId]);
    return { accountId: row.account_id, role: row.role };
  }

  async findAccountIdByUsername(username: string): Promise<{ accountId: string; username: string; status: UserStatus } | null> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id, username, status FROM users WHERE username = ? LIMIT 1',
      [username],
    );
    const row = (rows as Array<{ account_id: string; username: string; status: UserStatus }>)[0];
    return row ? { accountId: row.account_id, username: row.username, status: row.status } : null;
  }

  async transferRoot(input: { fromAccountId: string; toAccountId: string; now: number }): Promise<boolean> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT BIN_TO_UUID(account_id) AS account_id FROM admin_root_state WHERE root_slot = 1 FOR UPDATE',
      );
      const row = (rows as Array<{ account_id: string | null }>)[0];
      if (!row?.account_id || row.account_id !== input.fromAccountId) { await connection.rollback(); return false; }
      const [targets] = await connection.execute(
        'SELECT status FROM users WHERE account_id = UUID_TO_BIN(?) FOR UPDATE', [input.toAccountId]);
      if ((targets as Array<{ status: string }>)[0]?.status !== 'active') { await connection.rollback(); return false; }
      await connection.execute(
        'UPDATE admin_root_state SET account_id = UUID_TO_BIN(?), root_version = root_version + 1 WHERE root_slot = 1',
        [input.toAccountId],
      );
      await connection.execute(
        'UPDATE admin_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
        [input.now, input.fromAccountId],
      );
      await connection.commit();
      return true;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }
}

async function revokeChatSessions(connection: PoolConnection, accountId: string, now: number): Promise<void> {
  await connection.execute(
    'UPDATE chat_refresh_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
    [now, accountId],
  );
}
