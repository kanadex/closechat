/* The committed media rows are the ledger. Lock the sender before taking a snapshot;
 * a failed append rolls back both eviction and attachment claims. Storage I/O stays outside SQL. */
import { readableBy } from '../plugins/loader.ts';
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import type { CloudPage, ImageAttachment } from '@closechat/shared/protocol';
import type { MediaStorage } from './storage.ts';

export const CLOUD_QUOTA = 5 * 1024 ** 3;
const identity = `COALESCE(o.descriptor->>'$.digest', HEX(o.media_id))`;
const versionExpr = `SHA2(CONCAT(COUNT(*), ':', HEX(BIT_XOR(UNHEX(SHA2(o.media_id, 256))))), 256)`;
const amount = `CAST(o.descriptor->>'$.attachment.bytes' AS UNSIGNED)`;
const joined = ' FROM media_objects o JOIN messages m ON m.conversation_id=o.conversation_id AND m.seq=o.message_seq ';
const retired = 'UPDATE media_objects SET message_seq=NULL, expires_at=UTC_TIMESTAMP(3) WHERE message_seq IS NOT NULL AND ';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type Charge = { fingerprint: string; bytes: number };
type Group = Charge & { refs: number; version: string };
type DB = Pool | PoolConnection;

async function rows<T>(db: DB, sql: string, args: (string | number)[] = []) {
  const [result] = await db.execute(sql, args);
  return result as T[];
}

async function transaction<T>(pool: Pool, work: (db: PoolConnection) => Promise<T>) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const value = await work(db);
    await db.commit();
    return value;
  } catch (error) {
    await db.rollback().catch(() => undefined);
    throw error;
  } finally { db.release(); }
}

export async function lockCloud(db: PoolConnection, owner: string) {
  await db.execute('SELECT account_id FROM users WHERE account_id=UUID_TO_BIN(?) FOR UPDATE', [owner]);
}

async function policy(db: DB, owner: string, change?: boolean) {
  try {
    if (change !== undefined) {
      await db.execute(`INSERT INTO cloud_policy (owner_id, auto_release) VALUES (UUID_TO_BIN(?), ?)
        ON DUPLICATE KEY UPDATE auto_release=?`, [owner, change, change]);
      return change;
    }
    const [row] = await rows<{ enabled: number }>(db, 'SELECT auto_release AS enabled FROM cloud_policy WHERE owner_id=UUID_TO_BIN(?)', [owner]);
    return Boolean(row?.enabled);
  } catch (error) {
    if ((error as { code?: string }).code !== 'ER_NO_SUCH_TABLE') throw error;
    if (change !== undefined) throw new Error('message_upgrade_pending');
    return false;
  }
}

async function ledger(db: DB, owner: string) {
  const groups = await rows<Group>(db, `SELECT ${identity} AS fingerprint, MAX(${amount}) AS bytes, COUNT(*) AS refs, ${versionExpr} AS version
    ${joined} WHERE o.owner_id=UUID_TO_BIN(?) AND m.recalled_at IS NULL
    GROUP BY fingerprint ORDER BY MAX(m.created_at), fingerprint`, [owner]);
  return groups.map(group => ({ ...group, bytes: Number(group.bytes), refs: Number(group.refs) }));
}

export function planRelease(groups: Charge[], incoming: Charge[], auto: boolean, limit = CLOUD_QUOTA) {
  const known = new Set(groups.map(group => group.fingerprint));
  const requested = new Map(incoming.map(item => [item.fingerprint, item.bytes]));
  const used = groups.reduce((total, item) => total + item.bytes, 0);
  let growth = 0;
  for (const [key, size] of requested) if (!known.has(key)) growth += size;
  const release: string[] = [];
  if (!growth || used + growth <= limit) return { used, growth, release };
  let deficit = used + growth - limit;
  if (auto) {
    for (const group of groups) {
      if (requested.has(group.fingerprint)) continue;
      release.push(group.fingerprint);
      deficit -= group.bytes;
      if (deficit <= 0) return { used, growth, release };
    }
  }
  throw new Error('quota_exceeded');
}

export async function checkCapacity(pool: Pool, owner: string, bytes: number, digest?: string) {
  const groups = await ledger(pool, owner);
  planRelease(groups, [{ fingerprint: digest ?? '', bytes }], await policy(pool, owner));
}

export async function enforceCapacity(db: PoolConnection, owner: string, ids: string[]) {
  const incoming = await rows<Charge>(db, `SELECT ${identity} AS fingerprint, ${amount} AS bytes FROM media_objects o
    WHERE o.media_id IN (${ids.map(() => 'UUID_TO_BIN(?)').join(',')})`, ids);
  const groups = await ledger(db, owner);
  const auto = await policy(db, owner) && groups.every(group => group.fingerprint.length === 64);
  const plan = planRelease(groups, incoming.map(item => ({ ...item, bytes: Number(item.bytes) })), auto);
  for (const digest of plan.release) {
    await db.execute(retired + `owner_id=UUID_TO_BIN(?) AND descriptor->>'$.digest'=?`, [owner, digest]);
  }
}

export async function releaseMessage(db: PoolConnection, conversation: string, seq: number) {
  await db.execute(retired + 'conversation_id=UUID_TO_BIN(?) AND message_seq=?', [conversation, seq]);
}

interface FileRow {
  id: string; conversationId: string; seq: number; stamp: number; sent: number;
  image: ImageAttachment | string; fingerprint: string;
}

export async function cloudFiles(pool: Pool, owner: string, input: Record<string, unknown>): Promise<CloudPage> {
  const { scope, conversationId, since, until, cursor, remove, auto, related, revision } = input;
  const invalid = () => new Error('invalid_request');
  if (related !== undefined && (typeof related !== 'string' || !uuid.test(related) || remove !== undefined)) throw invalid();
  if (revision !== undefined && (remove === undefined || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) throw invalid();
  if (auto !== undefined && (typeof auto !== 'boolean' || remove !== undefined)) throw invalid();
  if (remove !== undefined && (typeof remove !== 'string' || !uuid.test(remove))) throw invalid();
  const filters = ['m.recalled_at IS NULL', '(m.audience_account_id IS NULL OR m.audience_account_id=u.account_id)'];
  const guard = readableBy(pool,'u.account_id');
  if (guard) filters.push(guard.slice(5));
  const args: (string | number)[] = [owner];
  if (scope === 'sent') filters.push('o.owner_id=u.account_id');
  else if (scope === 'received') filters.push('o.owner_id<>u.account_id');
  else if (scope !== undefined && scope !== 'all') throw invalid();
  if (conversationId !== undefined) {
    if (typeof conversationId !== 'string' || !uuid.test(conversationId)) throw invalid();
    filters.push('o.conversation_id=UUID_TO_BIN(?)');
    args.push(conversationId);
  }
  for (const [bound, op] of [[since, '>='], [until, '<']] as const) {
    if (bound === undefined) continue;
    if (typeof bound !== 'number' || !Number.isSafeInteger(bound) || bound < 0) throw invalid();
    filters.push(`m.created_at ${op} FROM_UNIXTIME(? / 1000)`);
    args.push(bound);
  }
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > 53) throw invalid();
    const [time, id, extra] = cursor.split(':');
    if (!time || !/^\d{1,15}$/.test(time) || !id || !uuid.test(id) || extra !== undefined) throw invalid();
    filters.push('(m.created_at, o.media_id) < (FROM_UNIXTIME(? / 1000), UUID_TO_BIN(?))');
    args.push(Number(time), id);
  }

  return transaction(pool, async db => {
    if (auto !== undefined || remove !== undefined) await lockCloud(db, owner);
    if (related !== undefined || revision !== undefined) {
      const [anchor] = await rows<Charge>(db, `SELECT ${identity} AS fingerprint, ${amount} AS bytes ${joined}
        WHERE o.media_id=UUID_TO_BIN(?) AND o.owner_id=UUID_TO_BIN(?) AND m.recalled_at IS NULL`, [related ?? remove as string, owner]);
      if (!anchor) throw new Error('not_found');
      if (revision !== undefined) {
        const [actual] = await rows<{ version: string }>(db, `SELECT ${versionExpr} AS version ${joined}
          WHERE o.owner_id=UUID_TO_BIN(?) AND m.recalled_at IS NULL AND ${identity}=?`, [owner, anchor.fingerprint]);
        if (actual?.version !== revision) throw new Error('references_changed');
        await db.execute(retired + `owner_id=UUID_TO_BIN(?) AND COALESCE(descriptor->>'$.digest', HEX(media_id))=?`, [owner, anchor.fingerprint]);
      } else {
        filters.push(`${identity}=?`, `o.owner_id=u.account_id`);
        args.push(anchor.fingerprint);
      }
    } else if (remove !== undefined) {
      const [result] = await db.execute<ResultSetHeader>(retired + 'owner_id=UUID_TO_BIN(?) AND media_id=UUID_TO_BIN(?)', [owner, remove]);
      if (!result.affectedRows) throw new Error('not_found');
    }
    const enabled = await policy(db, owner, auto);
    const groups = await ledger(db, owner);
    const counts = new Map(groups.map(group => [group.fingerprint, group]));
    const page = await rows<FileRow>(db, `SELECT BIN_TO_UUID(o.media_id) AS id, BIN_TO_UUID(o.conversation_id) AS conversationId,
      o.message_seq AS seq, UNIX_TIMESTAMP(m.created_at)*1000 AS stamp, o.owner_id=u.account_id AS sent,
      o.descriptor->'$.attachment' AS image, ${identity} AS fingerprint ${joined}
      JOIN conversation_members member ON member.conversation_id=o.conversation_id
      JOIN users u ON u.account_id=member.account_id AND u.status='active'
      WHERE u.account_id=UUID_TO_BIN(?) AND ${filters.join(' AND ')} ORDER BY m.created_at DESC, o.media_id DESC LIMIT 41`, args);
    const last = page[39];
    return {
      quota: CLOUD_QUOTA, auto: enabled, used: groups.reduce((n, group) => n + group.bytes, 0),
      ...(last && page.length > 40 ? { next: `${Number(last.stamp)}:${last.id}` } : {}),
      items: page.slice(0, 40).map(row => {
        const image: ImageAttachment = typeof row.image === 'string' ? JSON.parse(row.image) : row.image;
        const group = row.sent ? counts.get(row.fingerprint) : undefined;
        return { image, conversationId: row.conversationId, seq: Number(row.seq), time: Number(row.stamp),
          sent: Boolean(row.sent), refs: group?.refs ?? 0, revision: group?.version ?? null, reclaim: group?.refs === 1 ? image.bytes : 0 };
      }),
    };
  });
}

// A stale sweep must not delete a location that still has a staged or published alias.
export function claimExpired(pool: Pool, id: string, backend: string, prefix: string) {
  return transaction(pool, async db => {
    const refs = await rows<{ id: string; expired: number }>(db, `SELECT BIN_TO_UUID(media_id) AS id,
      message_seq IS NULL AND expires_at<=UTC_TIMESTAMP(3) AS expired FROM media_objects
      WHERE backend_id=? AND key_prefix=? ORDER BY media_id FOR UPDATE`, [backend, prefix]);
    if (!refs.find(row => row.id === id)?.expired) return false;
    if (refs.length === 1) return true;
    await db.execute('DELETE FROM media_objects WHERE media_id=UUID_TO_BIN(?)', [id]);
    return false;
  });
}

type Copy = { id: string; backend: string; prefix: string; descriptor: string | {
  digest: string; proof: string; key: string; attachment: ImageAttachment;
} };

export async function compactDuplicates(pool: Pool, storage: MediaStorage, rewrap: (from: string, to: string, key: string) => string) {
  const candidates = await rows<{ digest: string }>(pool, `SELECT descriptor->>'$.digest' AS digest FROM media_objects
    WHERE message_seq IS NOT NULL AND descriptor->'$.digest' IS NOT NULL
    GROUP BY digest HAVING COUNT(DISTINCT backend_id, key_prefix)>1 LIMIT 8`);
  for (const { digest } of candidates) {
    const [target] = await rows<Copy>(pool, `SELECT BIN_TO_UUID(media_id) AS id, backend_id AS backend, key_prefix AS prefix, descriptor
      FROM media_objects WHERE message_seq IS NOT NULL AND descriptor->>'$.digest'=?
      ORDER BY (backend_id='local') DESC, media_id DESC LIMIT 1`, [digest]);
    if (!target) continue;
    const data = typeof target.descriptor === 'string' ? JSON.parse(target.descriptor) : target.descriptor;
    if (!await storage.verifyLocation(target.backend, target.prefix, data.variants)) continue;
    await transaction(pool, async db => {
      const copies = await rows<Copy>(db, `SELECT BIN_TO_UUID(media_id) AS id, backend_id AS backend, key_prefix AS prefix, descriptor
        FROM media_objects WHERE message_seq IS NOT NULL AND descriptor->>'$.digest'=? ORDER BY media_id FOR UPDATE`, [digest]);
      const source = copies.find(row => row.id === target.id && row.backend === target.backend && row.prefix === target.prefix);
      if (!source) return;
      const unpack = (copy: Copy) => typeof copy.descriptor === 'string' ? JSON.parse(copy.descriptor) : copy.descriptor;
      const canonical = unpack(source);
      if (!canonical.key || !canonical.proof) return;
      let merged = 0;
      for (const copy of copies) {
        if (copy.backend === source.backend && copy.prefix === source.prefix) continue;
        const old = unpack(copy);
        if (old.proof !== canonical.proof || old.attachment.bytes !== canonical.attachment.bytes) continue;
        if (old.previewDigest !== canonical.previewDigest) continue;
        // Only the physical variants move. Role, identity and encrypted outline belong to each alias.
        const replacement = { ...old, variants: canonical.variants, key: rewrap(source.id, copy.id, canonical.key) };
        await db.execute(`INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at)
          SELECT UUID_TO_BIN(UUID()), conversation_id, owner_id, backend_id, key_prefix, JSON_SET(descriptor, '$.ready', false),
            UTC_TIMESTAMP(3) + INTERVAL 30 MINUTE FROM media_objects WHERE media_id=UUID_TO_BIN(?)`, [copy.id]);
        await db.execute('UPDATE media_objects SET backend_id=?, key_prefix=?, descriptor=? WHERE media_id=UUID_TO_BIN(?)',
          [source.backend, source.prefix, JSON.stringify(replacement), copy.id]);
        if (++merged >= 16) break;
      }
    });
  }
}
