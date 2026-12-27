/*
 * Contact, request and discovery pages share one visibility predicate, including
 * avatar fetches. Keyset cursors are scoped to the account and the exact filter.
 */
import { createHmac } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { discoveryFields, requestDays } from '@closechat/shared/profile';
import type { DirectoryEntry, DirectoryCommand, DirectoryPage, DirectoryScope, Presence } from '@closechat/shared/profile';
import { DirectoryError } from './clct.notices.ts';

export const directoryPageSize = 40;
export const liveRequest = `(f.status='pending' AND f.updated_at>NOW(3)-INTERVAL ${requestDays} DAY)`;
type Cipher = { seal(data: Buffer): Buffer; open(data: Buffer): Buffer };
type Cursor = [number, number, string, string];
type Query = { scope: DirectoryScope; text: string; cursor?: string | undefined };

export class Directory {
  private pool: Pool;
  private key: Buffer;
  private cipher: Cipher;
  private hasApplications: () => boolean;

  constructor(pool: Pool, key: Buffer, cipher: Cipher, hasApplications: () => boolean) {
    this.cipher = cipher;
    this.hasApplications = hasApplications;
    this.pool = pool;
    this.key = createHmac('sha256', key).update('closechat.directory.v1').digest();
  }

  private cursor(viewer: string, query: Query, point: Cursor) {
    const data = Buffer.from(JSON.stringify(point)).toString('base64url');
    const signature = createHmac('sha256', this.key)
      .update(JSON.stringify([viewer, query.scope, query.text, data])).digest('base64url');
    return data + '.' + signature;
  }

  private position(viewer: string, query: Query): Cursor | undefined {
    if (query.cursor === undefined) return;
    try {
      const value = JSON.parse(Buffer.from(query.cursor.split('.')[0]!, 'base64url').toString());
      if (this.cursor(viewer, query, value) === query.cursor) return value;
    } catch { /* Invalid cursor, including a different deployment key */ }
    throw new DirectoryError('invalid_search');
  }

  async requestSummary(viewer: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT
        SUM(f.friend_id=v.id) AS incoming,
        TIMESTAMPDIFF(MICROSECOND,NOW(3),MIN(f.updated_at)+INTERVAL ${requestDays} DAY) AS remaining
      FROM friends f CROSS JOIN (SELECT UUID_TO_BIN(?) id) v
      JOIN users u ON u.account_id=IF(f.account_id=v.id,f.friend_id,f.account_id) AND u.status='active'
      WHERE (f.friend_id=v.id OR f.account_id=v.id) AND f.requested_by=f.account_id AND ${liveRequest}`, [viewer]);
    const row = rows[0]!;
    return { incoming: Number(row.incoming ?? 0),
      ...(row.remaining == null ? {} : {expiresInMs: Math.ceil(Number(row.remaining)/1000)}) };
  }

  async incoming(viewer: string) {
    return (await this.requestSummary(viewer)).incoming;
  }

  // Called inside the same transaction as both relationship rows. A new direction supersedes the old one.
  async replaceApplication(db: PoolConnection, sender: string, recipient: string, verification?: string) {
    if (!this.hasApplications()) {
      if (verification) throw new DirectoryError('community_pending',503);
      return;
    }
    await db.execute(`DELETE FROM friend_applications WHERE
      (sender_id=UUID_TO_BIN(?) AND recipient_id=UUID_TO_BIN(?)) OR
      (sender_id=UUID_TO_BIN(?) AND recipient_id=UUID_TO_BIN(?))`,[sender,recipient,recipient,sender]);
    if (verification === undefined) return;
    let sealed: Buffer | null = null;
    if (verification) {
      const bytes = Buffer.from(JSON.stringify({type:'friend.request',sender,recipient,verification}));
      try { sealed = this.cipher.seal(bytes); }
      finally { bytes.fill(0); }
    }
    await db.execute(`INSERT INTO friend_applications(sender_id,recipient_id,requested_at,verification)
      SELECT account_id,friend_id,updated_at,? FROM friends WHERE account_id=UUID_TO_BIN(?) AND friend_id=UUID_TO_BIN(?)`,
      [sealed,sender,recipient]);
  }

  private verification(row: RowDataPacket, viewer: string): string {
    if (!row.verification) return '';
    const bytes = this.cipher.open(row.verification);
    try {
      const value = JSON.parse(bytes.toString('utf8'));
      if (value.type !== 'friend.request' || value.sender !== (row.outgoing ? viewer : row.id) ||
          value.recipient !== (row.outgoing ? row.id : viewer) || typeof value.verification !== 'string') {
        throw Error('invalid_application');
      }
      return value.verification;
    } finally { bytes.fill(0); }
  }

  private candidates(viewer: string, query: Query, ready: boolean, join = '') {
    const { scope, text } = query;
    const people = scope === 'people';
    const requests = scope === 'requests';
    if (people && !text) throw new DirectoryError('invalid_search');
    const visible = "(u.account_id=v.id OR (f.status='accepted' AND u.nickname_visibility<>'self') OR u.nickname_visibility='public')";
    const partial = "LOCATE(LOWER(v.term),LOWER(CONVERT(u.username USING utf8mb4)))>0";
    const nickname = "LOCATE(LOWER(v.term),LOWER(u.nickname))>0";
    const match = partial + ' OR ' + nickname;
    const exact = 'LOWER(CONVERT(u.username USING utf8mb4))=LOWER(v.term)';
    const fuzzy = Number(discoveryFields.fuzzy.default);
    const byNickname = Number(discoveryFields.nicknameSearch.default);
    const extended = ready
      ? ` OR (COALESCE(o.fuzzy,${fuzzy})=1 AND (${partial} OR (COALESCE(o.nickname_search,${byNickname})=1 AND ${nickname})))`
      : '';
    const filter = people
      ? `((f.status='accepted' AND (${match})) OR (u.searchable=1 AND (${exact}${extended})))`
      : `${requests ? "f.status IN ('pending','accepted')" : "f.status='accepted'"} AND (${match})`;
    // Read the sender's row as the authority for pre-upgrade one-sided requests.
    const graph = requests
      ? "JOIN friends f ON f.requested_by=f.account_id AND ((f.friend_id=v.id AND f.account_id=u.account_id) OR (f.account_id=v.id AND f.friend_id=u.account_id))"
      : (people ? 'LEFT ' : '') + 'JOIN friends f ON f.account_id=v.id AND f.friend_id=u.account_id';
    const rank = requests ? `CASE WHEN ${liveRequest} THEN f.requested_by=v.id ELSE 2 END`
      : people ? 'NOT (' + exact + ')' : "LEFT(u.username,1) BETWEEN '0' AND '9'";
    const source = `FROM users u CROSS JOIN (SELECT UUID_TO_BIN(?) id, CONVERT(? USING utf8mb4) term) v
      ${graph} ${people && ready ? 'LEFT JOIN profile_options o ON o.account_id=u.account_id' : ''}
      ${join} WHERE u.status='active' AND ${filter}`;
    return { source, rank, visible, params: [viewer, text] };
  }

  async avatar(viewer: string, command: Extract<DirectoryCommand, { action: 'avatar' }>, ready: boolean) {
    const { source, params } = this.candidates(viewer, command, ready);
    const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT u.avatar_base64 ${source}
      AND u.username=? AND SHA2(u.avatar_base64,256)=? LIMIT 1`, [...params, command.username, command.tag]);
    if (!rows.length) throw new DirectoryError('not_found', 404);
    return { avatar: rows[0]!.avatar_base64 as string };
  }

  async page(viewer: string, query: Query, ready: boolean,
    presence: (ids: string[]) => Promise<Record<string, Presence>>): Promise<DirectoryPage> {
    const after = this.position(viewer, query);
    const requests = query.scope === 'requests';
    const extended = requests && this.hasApplications();
    const join = extended ? `LEFT JOIN friend_applications r ON r.sender_id=f.account_id AND r.recipient_id=f.friend_id
      AND (f.status='accepted' OR r.requested_at=f.updated_at)` : '';
    const at = extended ? 'COALESCE(r.requested_at,f.updated_at)' : 'f.updated_at';
    const time = requests ? `-CAST(UNIX_TIMESTAMP(${at})*1000 AS SIGNED)` : '0';
    const { source, params, rank, visible } = this.candidates(viewer, query, ready, join);
    const [rows] = await this.pool.execute<RowDataPacket[]>(`
      SELECT listing.*, SHA2(a.avatar_base64,256) AS tag FROM (
        SELECT * FROM (
          SELECT BIN_TO_UUID(u.account_id) AS id, u.username, IF(${visible},u.nickname,'') AS nickname,
            u.shares_presence, ${rank} AS priority, ${time} AS stamp, LOWER(u.username) AS name_key,
            ${requests ? 'f.requested_by=v.id AS outgoing,' : ''}
            ${extended ? 'r.verification,' : ''}
            CASE WHEN u.account_id=v.id THEN 'self' WHEN f.status='accepted' THEN 'friend'
              WHEN ${liveRequest} THEN IF(f.requested_by=v.id,'pending_out','pending_in')
              ELSE 'available' END AS relationship,
            COUNT(*) OVER() AS total
          ${source}
        ) candidates
        ${after ? 'WHERE (priority,stamp,name_key,id) > (?,?,?,?)' : ''}
        ORDER BY priority,stamp,name_key,id LIMIT ${directoryPageSize + 1}
      ) listing JOIN users a ON a.account_id=UUID_TO_BIN(listing.id)
      ORDER BY priority,stamp,name_key,id`, [...params, ...(after ?? [])]);
    const page = rows.slice(0, directoryPageSize);
    const peers = page.filter(r => r.relationship === 'friend' && r.shares_presence).map(r => String(r.id));
    const statuses: Record<string, Presence> = peers.length ? await presence(peers).catch(() => ({})) : {};
    const items = page.map((row): DirectoryEntry => ({
      account_id: row.id, username: row.username, nickname: row.nickname, tag: row.tag,
      relationship: row.relationship, requested_at: -Number(row.stamp),
      ...(requests ? {request: {outgoing: Boolean(row.outgoing), expired: row.relationship === 'available',
        verification: this.verification(row,viewer)}} : {}),
      presence: statuses[row.id] ?? 'unknown',
    }));
    const last = page.at(-1);
    return { items, total: Number(last?.total ?? 0), next: last && rows.length > page.length
      ? this.cursor(viewer, query, [Number(last.priority), Number(last.stamp), last.name_key, last.id]) : null };
  }
}
