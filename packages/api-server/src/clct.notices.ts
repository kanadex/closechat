/*
 * Versioned service notices and account preferences share an optimistic revision.
 * A receipt only acknowledges its own revision. The initial preference is effective
 * even for an account that has never opened a client since the upgrade.
 */
import type { PoolConnection, Pool, RowDataPacket } from 'mysql2/promise';
import { blankDetails, personalDetails, detailScopes, initialScopes, projectDetails, effectiveDiscovery, privacySummary, privacyUpdateTitle, discoveryFields, discoveryDefaultSummary, type DirectoryCommand,
  type PrivacySettings, type PersonalOptions, type ServiceNotice, type OptionPatch } from '@closechat/shared/profile';

export function profilePrivacy(row: Record<string, any>): PrivacySettings {
  return {
    profile: row.profile_visibility, nickname: row.nickname_visibility, bio: row.bio_visibility,
    joinedAt: row.joined_at_visibility, isSearchable: Boolean(row.searchable), sharesPresence: Boolean(row.shares_presence),
  };
}

type Definition = Omit<ServiceNotice,'description' | 'setting'> & (
  {setting: NonNullable<ServiceNotice['setting']>} | {setting?: never; description: string}
);

export const notices: readonly Definition[] = [{
  id: 'discovery.fuzzy', version: 2, kind: 'privacy', setting: 'discovery',
  title: privacyUpdateTitle,
  introduction: discoveryDefaultSummary(),
}, {
  id: 'profile.details', version: 1, kind: 'privacy', setting: 'scopes',
  title: '选择个人资料的可见范围',
  note: '资料卡沿用同一范围。',
}, {
  id: 'profile.heatmap', version: 1, kind: 'privacy', setting: 'heatmap',
  title: '主页新增活动热力图',
}];

export class DirectoryError extends Error {
  status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.status = status;
  }
}

type Cipher = { seal(input: Buffer): Buffer; open(input: Buffer): Buffer };
type Receipt = Extract<DirectoryCommand, { action: 'acknowledge' | 'acknowledgePrivacy' }>;

export class AccountOptions {
  available: PersonalOptions['available'] = {discovery:false, scopes:false, heatmap:false, activity:false, notices:false, applications:false};
  private cipher: Cipher;
  private pool: Pool;
  constructor(pool: Pool, cipher: Cipher) {
    this.pool = pool;
    this.cipher = cipher;
  }

  private encode(account: string, type: string, details: unknown): Buffer {
    const data = Buffer.from(JSON.stringify({ type, account, details }));
    try { return this.cipher.seal(data); }
    finally { data.fill(0); }
  }

  private decode(account: string, type: string, sealed: Buffer): unknown {
    const data = this.cipher.open(sealed);
    try {
      const value = JSON.parse(data.toString('utf8'));
      if (value.type !== type || value.account !== account) throw Error('invalid_profile');
      return value.details;
    } finally { data.fill(0); }
  }

  private unpack(account: string, row: RowDataPacket) {
    const details = row.details
      ? personalDetails.parse(this.decode(account, 'profile.details', row.details)) : blankDetails;
    // Earlier versions explicitly promised owner-only display when collecting these fields.
    const scopes = row.detail_scopes
      ? detailScopes.parse(this.decode(account, 'profile.scopes', row.detail_scopes))
      : initialScopes(row.details ? 'self' : 'public');
    return { details, scopes };
  }

  async display(account: string, viewer: string) {
    if (!this.available.scopes) return {};
    const [rows] = await this.pool.execute<RowDataPacket[]>(`
      SELECT o.details, o.detail_scopes, u.profile_visibility, f.status AS relationship
      FROM users u JOIN profile_options o ON o.account_id=u.account_id
      LEFT JOIN friends f ON f.account_id=UUID_TO_BIN(?) AND f.friend_id=u.account_id
      WHERE u.account_id=UUID_TO_BIN(?) AND u.status='active'`, [viewer, account]);
    const row = rows[0];
    if (!row?.details) return {};
    const { details, scopes } = this.unpack(account, row);
    return projectDetails(details, scopes, row.profile_visibility,
      account === viewer ? 'self' : row.relationship === 'accepted' ? 'friend' : 'other');
  }

  async read(account: string): Promise<PersonalOptions> {
    const available = this.available;
    const preferences = available.discovery || available.scopes || available.heatmap;
    const [rows] = await this.pool.execute<RowDataPacket[]>(`
      SELECT u.profile_visibility, u.nickname_visibility, u.bio_visibility, u.joined_at_visibility, u.searchable, u.shares_presence
        ${preferences ? ',o.revision' : ''}
        ${available.discovery ? ',o.fuzzy, o.nickname_search' : ''}
        ${available.scopes ? ',o.details, o.detail_scopes' : ''}
        ${available.heatmap ? ',o.heatmap' : ''}
        ${available.notices ? ',n.notice_id, n.revision AS confirmed' : ''}
      FROM users u
      ${preferences ? 'LEFT JOIN profile_options o ON o.account_id=u.account_id' : ''}
      ${available.notices ? 'LEFT JOIN notice_receipts n ON n.account_id=u.account_id' : ''}
      WHERE u.account_id=UUID_TO_BIN(?) AND u.status='active'`, [account]);
    const first = rows[0];
    if (!first) throw new DirectoryError('not_found', 404);
    const privacy = profilePrivacy(first);
    const state = {
      ...privacy,
      revision: Number(first.revision ?? 0), available, ...this.unpack(account, first),
      ...effectiveDiscovery({
        isSearchable: privacy.isSearchable, fuzzy: available.discovery && Boolean(first.fuzzy ?? discoveryFields.fuzzy.default),
        nicknameSearch: Boolean(first.nickname_search ?? discoveryFields.nicknameSearch.default),
      }),
      heatmap: available.heatmap && Boolean(first.heatmap ?? true),
    };
    const pending = notices.filter(item => available.notices && (!item.setting || available[item.setting])
      && !rows.some(row => row.notice_id === item.id && row.confirmed === item.version))
      .map(item => ({...item, description: item.setting ? privacySummary(item.setting,state) : item.description}));
    return {...state, pending};
  }

  async save(db: PoolConnection, account: string, patch: OptionPatch) {
    const { discovery, scopes, heatmap } = this.available;
    const search = patch.fuzzy !== undefined || patch.nicknameSearch !== undefined;
    if ((search && !discovery) || ((patch.details || patch.scopes) && !scopes)
        || (patch.heatmap !== undefined && !heatmap)) throw new DirectoryError('community_pending', 503);
    if (patch.nicknameSearch && !patch.fuzzy) throw new DirectoryError('invalid_request');
    const assignments: string[] = [];
    const values: (boolean | Buffer | null | number | string)[] = [];
    if (search) {
      assignments.push('fuzzy=COALESCE(?,fuzzy)', 'nickname_search=COALESCE(?,nickname_search)');
      values.push(patch.fuzzy ?? null, patch.fuzzy === false ? false : patch.nicknameSearch ?? null);
    }
    if (patch.heatmap !== undefined) {
      assignments.push('heatmap=?');
      values.push(patch.heatmap);
    }
    if (patch.scopes) {
      assignments.push('detail_scopes=?');
      values.push(this.encode(account, 'profile.scopes', patch.scopes));
    } else if (patch.details) {
      assignments.push('detail_scopes=COALESCE(detail_scopes,IF(details IS NULL,?,NULL))');
      values.push(this.encode(account, 'profile.scopes', initialScopes()));
    }
    if (patch.details) {
      assignments.push('details=?');
      values.push(this.encode(account, 'profile.details', patch.details));
    }
    if (!assignments.length) throw new DirectoryError('invalid_request');
    await db.execute('INSERT INTO profile_options(account_id) VALUES(UUID_TO_BIN(?)) ON DUPLICATE KEY UPDATE revision=revision', [account]);
    const [result] = await db.execute(`UPDATE profile_options SET ${assignments.join(',')}, revision=revision+1
      WHERE account_id=UUID_TO_BIN(?) AND revision=?`, [...values, account, patch.revision]);
    if ((result as { affectedRows: number }).affectedRows !== 1) throw new DirectoryError('preference_changed', 409);
  }

  async acknowledge(account: string, command: Receipt) {
    const batch = command.action === 'acknowledgePrivacy';
    const items = batch ? command.items : [command];
    const seen = new Set<ServiceNotice['setting']>();
    const patch: OptionPatch = {revision: command.revision};
    let searchable: boolean | undefined;
    if (!this.available.notices) throw new DirectoryError('community_pending', 503);
    for (const item of items) {
      const notice = notices.find(n => n.id === item.id && n.version === item.version);
      if (!notice || (batch && (notice.kind !== 'privacy' || !notice.setting))
        || seen.has(notice.setting)
        || (notice.setting === 'heatmap') !== (item.enabled !== undefined)
        || (notice.setting === 'discovery') !== (item.discovery !== undefined)
        || (notice.setting === 'scopes') !== (item.scopes !== undefined)) throw new DirectoryError('notice_changed', 409);
      if (notice.setting && !this.available[notice.setting]) throw new DirectoryError('community_pending', 503);
      seen.add(notice.setting);
      if (item.discovery) {
        const choice = effectiveDiscovery(item.discovery);
        searchable = choice.isSearchable;
        patch.fuzzy = choice.fuzzy;
        patch.nicknameSearch = choice.nicknameSearch;
      }
      if (item.enabled !== undefined) patch.heatmap = item.enabled;
      if (item.scopes) patch.scopes = item.scopes;
    }
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      const [users] = await db.execute<RowDataPacket[]>(
        "SELECT account_id FROM users WHERE account_id=UUID_TO_BIN(?) AND status='active' FOR UPDATE", [account]);
      if (!users.length) throw new DirectoryError('not_found', 404);
      // The account row serializes all devices without locking gaps for first-time receipts.
      const [existing] = await db.execute<RowDataPacket[]>(
        'SELECT notice_id, revision FROM notice_receipts WHERE account_id=UUID_TO_BIN(?)', [account]);
      const pending = items.filter(item => !existing.some(row =>
        row.notice_id === item.id && row.revision === item.version));
      if (pending.length) {
        if (pending.length !== items.length) throw new DirectoryError('preference_changed', 409);
        if (searchable !== undefined) {
          await db.execute('UPDATE users SET searchable=?,updated_at=NOW(3) WHERE account_id=UUID_TO_BIN(?)',
            [searchable, account]);
        }
        if (!seen.has(undefined)) await this.save(db, account, patch);
        for (const {id, version} of pending) {
          await db.execute(`INSERT INTO notice_receipts(account_id,notice_id,revision,confirmed_at)
            VALUES(UUID_TO_BIN(?),?,?,NOW(3))`, [account, id, version]);
        }
      }
      await db.commit();
    } catch (error) {
      await db.rollback();
      throw error;
    } finally { db.release(); }
  }
}
