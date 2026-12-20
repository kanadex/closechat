/*
 * 只在当前账号可见的云聊中检索。发送事务负责新消息倒排，旧数据在读取前
 * 分批补齐。命中按父消息去重，返回一个设备的投影，不保存查询词或结果集。
 */
import { readableBy, replyGuard } from '../plugins/loader.ts';
import { createHmac } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { defaultSearchPreferences, maskedReply, type MessageContent, type SearchCommand, type SearchHit,
  type SearchPeer, type SearchPreferences, type SearchResult } from '@closechat/shared/protocol';
import { characters, indexTerms, matchSnapshot, matchText, overflowTerm, queryTerms, type SnapshotTree } from './matching.ts';

type State = { preferences: SearchPreferences; recent: string[] };
type Rank = { score: number; at: number; id: string };
type Peer = RowDataPacket & { id: string; username: string; nickname: string; accepted: number };
type Candidate = RowDataPacket & { id: string; seq: number; body_ciphertext: Buffer; content_format: number;
  snapshot: Buffer | null; sender: string; at_ms: number; reply_guard: string | null; reply_recalled: number | null };
type Query = Extract<SearchCommand, { action: 'query' }>;
type Codec = {
  seal: (data: Buffer) => Buffer;
  open: (data: Buffer) => Buffer;
  content: (row: Candidate) => MessageContent;
};
export class SearchRequestError extends Error {}

const pageSize = 24;
const batchSize = 48;
const visible = `
  JOIN conversation_members me ON me.conversation_id = m.conversation_id AND me.account_id = UUID_TO_BIN(?)
  JOIN users viewer ON viewer.account_id = me.account_id AND viewer.status = 'active'
  JOIN conversations c ON c.conversation_id = me.conversation_id AND c.chat_type = 'cloud'
  LEFT JOIN message_visibility mv ON mv.account_id = me.account_id AND mv.conversation_id = m.conversation_id AND mv.seq = m.seq
  LEFT JOIN forward_groups fg ON fg.conversation_id = m.conversation_id AND fg.seq = m.seq`;
const readable = `m.chat_type = 'cloud' AND m.system_kind IS NULL AND m.recalled_at IS NULL
  AND (m.audience_account_id IS NULL OR m.audience_account_id = me.account_id) AND mv.deleted_at IS NULL`;
const columns = `BIN_TO_UUID(m.conversation_id) id, m.seq, m.body_ciphertext, m.content_format,
  fg.body_ciphertext snapshot, BIN_TO_UUID(m.sender_account_id) sender, UNIX_TIMESTAMP(m.created_at) * 1000 at_ms,
  (SELECT r.recalled_at IS NOT NULL FROM messages r WHERE r.conversation_id=m.conversation_id AND r.seq=m.reply_seq) reply_recalled`;

function compare(a: Rank, b: Rank) {
  return b.score - a.score || b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function peerView(peer: Peer): SearchPeer {
  return { id: peer.id, nickname: peer.accepted && peer.nickname || peer.username, username: peer.username,
    usernameRanges: [], nicknameRanges: [], count: 0 };
}

export class CloudSearch {
  readonly pool: Pool;
  private readonly key: Buffer;
  private readonly codec: Codec;
  ready = true;

  constructor(pool: Pool, key: Buffer, codec: Codec) {
    this.pool = pool;
    this.key = createHmac('sha256', key).update('closechat/search/v1').digest();
    this.codec = codec;
  }

  async index(connection: PoolConnection, id: string, seq: number, text: string, tree?: SnapshotTree) {
    if (!this.ready) return;
    const terms = indexTerms(this.key, text, tree);
    if (!terms.length) return;
    await connection.query('INSERT INTO search_terms (conversation_id, term_digest, seq) VALUES '
      + terms.map(() => '(UUID_TO_BIN(?), ?, ?)').join(','), terms.flatMap(term => [id, term, seq]));
  }

  private tree(row: Candidate): SnapshotTree | undefined {
    return row.snapshot ? JSON.parse(this.codec.open(row.snapshot).toString('utf8')) as SnapshotTree : undefined;
  }

  // 锁内复查标记和撤回状态，避免并发设备重复补写摘要
  private async backfill(account: string, cancelled: () => boolean) {
    for (let batch = 0; batch < 8; batch++) {
      if (cancelled()) throw new Error('search_cancelled');
      const [rows] = await this.pool.execute<Candidate[]>(`SELECT ${columns} FROM messages m ${visible}
        WHERE m.search_indexed = FALSE AND ${readable} ORDER BY m.conversation_id, m.seq LIMIT ${batchSize}`, [account]);
      if (!rows.length) return true;
      const conn = await this.pool.getConnection();
      try {
        await conn.beginTransaction();
        const ids = rows.map(row => [row.id, row.seq]).flat();
        const keys = rows.map(() => '(UUID_TO_BIN(?), ?)').join(',');
        const [locked] = await conn.query<RowDataPacket[]>(`SELECT BIN_TO_UUID(conversation_id) id, seq FROM messages
          WHERE (conversation_id, seq) IN (${keys}) AND search_indexed=FALSE AND recalled_at IS NULL
          ORDER BY conversation_id, seq FOR UPDATE`, ids);
        const current = new Set(locked.map(row => row.id + ':' + row.seq));
        const terms: Array<[Buffer, Buffer, number]> = [];
        for (const row of rows) {
          if (!current.has(row.id + ':' + row.seq)) continue;
          const id = Buffer.from(row.id.replaceAll('-', ''), 'hex');
          for (const term of indexTerms(this.key, this.codec.content(row).text, this.tree(row))) terms.push([id, term, row.seq]);
        }
        for (let i = 0; i < terms.length; i += 1000) {
          await conn.query('INSERT INTO search_terms (conversation_id, term_digest, seq) VALUES ?', [terms.slice(i, i + 1000)]);
        }
        await conn.query(`UPDATE messages SET search_indexed=TRUE WHERE (conversation_id, seq) IN (${keys}) AND recalled_at IS NULL`, ids);
        await conn.commit();
      } catch (error) {
        await conn.rollback();
        throw error;
      } finally { conn.release(); }
      if (rows.length < batchSize) return true;
    }
    return false;
  }

  private async state(account: string, command: SearchCommand, peers: Map<string, Peer>): Promise<State> {
    const writing = ['remember', 'forget', 'clear', 'configure'].includes(command.action);
    const conn = await this.pool.getConnection();
    try {
      if (writing) {
        await conn.beginTransaction();
        // 即使首次写入还没有状态行，同账号的修改也必须依次读到前次结果
        await conn.execute('SELECT account_id FROM users WHERE account_id = UUID_TO_BIN(?) FOR UPDATE', [account]);
      }
      const [rows] = await conn.execute<RowDataPacket[]>('SELECT state_ciphertext FROM search_accounts WHERE account_id = UUID_TO_BIN(?)', [account]);
      const state: State = rows[0] ? JSON.parse(this.codec.open(rows[0].state_ciphertext).toString('utf8'))
        : { recent: [], preferences: defaultSearchPreferences };
      if (!writing) return state;
      if (command.action === 'configure') state.preferences = command.preferences;
      if (command.action === 'clear') state.recent = [];
      if (command.action === 'remember' || command.action === 'forget') {
        state.recent = state.recent.filter(id => id !== command.conversation);
        if (command.action === 'remember') {
          if (!peers.has(command.conversation)) throw new SearchRequestError();
          state.recent = [command.conversation, ...state.recent].slice(0, 12);
        }
      }
      const data = this.codec.seal(Buffer.from(JSON.stringify(state)));
      await conn.execute('INSERT INTO search_accounts(account_id, state_ciphertext) VALUES (UUID_TO_BIN(?), ?) ON DUPLICATE KEY UPDATE state_ciphertext=?', [account, data, data]);
      await conn.commit();
      return state;
    } catch (error) {
      if (writing) await conn.rollback();
      throw error;
    } finally { conn.release(); }
  }

  private async peers(account: string) {
    const [rows] = await this.pool.execute<Peer[]>(`SELECT BIN_TO_UUID(me.conversation_id) id, u.username, u.nickname,
      (f.status='accepted' AND u.status='active') accepted
      FROM conversation_members me JOIN conversations c ON c.conversation_id=me.conversation_id AND c.chat_type='cloud'
      JOIN conversation_members other ON other.conversation_id=me.conversation_id AND other.account_id<>me.account_id
      JOIN users u ON u.account_id=other.account_id
      LEFT JOIN friends f ON f.account_id=me.account_id AND f.friend_id=u.account_id
      WHERE me.account_id=UUID_TO_BIN(?)`, [account]);
    return new Map(rows.map(peer => [peer.id, peer]));
  }

  private async *candidates(account: string, query: Query, letters: string[], groups: boolean, cancelled: () => boolean) {
    // 最多六个索引探针，剩余字符和重复次数由正文复核
    const terms = queryTerms(this.key, letters).slice(0, 6);
    const checks = terms.slice(1).map(() => `EXISTS (SELECT 1 FROM search_terms x WHERE x.conversation_id=t.conversation_id AND x.term_digest=? AND x.seq=t.seq)`);
    let last: Candidate | undefined;
    while (true) {
      if (cancelled()) throw new Error('search_cancelled');
      const sql = `SELECT ${columns}, ${replyGuard('me.account_id', this.pool)} reply_guard FROM search_terms t
        JOIN messages m ON m.conversation_id=t.conversation_id AND m.seq=t.seq ${visible}
        WHERE ${readable}${readableBy(this.pool,'me.account_id')} AND t.term_digest IN (?, ?)
        ${checks.length ? 'AND (t.term_digest=? OR (' + checks.join(' AND ') + '))' : ''}
        ${groups ? '' : 'AND fg.seq IS NULL'}
        ${query.conversation ? 'AND t.conversation_id=UUID_TO_BIN(?)' : ''}
        ${last ? 'AND (t.conversation_id > UUID_TO_BIN(?) OR (t.conversation_id=UUID_TO_BIN(?) AND t.seq>?))' : ''}
        ORDER BY t.conversation_id, t.seq LIMIT ${batchSize}`;
      const [rows] = await this.pool.execute<Candidate[]>(sql, [account, terms[0]!, overflowTerm,
        ...(checks.length ? [overflowTerm, ...terms.slice(1)] : []), ...(query.conversation ? [query.conversation] : []),
        ...(last ? [last.id, last.id, last.seq] : [])]);
      for (const row of rows) yield row;
      if (rows.length < batchSize) return;
      last = rows.at(-1);
    }
  }

  async run(account: string, command: SearchCommand, cancelled = () => false): Promise<SearchResult> {
    if (!this.ready) throw new Error('search_upgrade_pending');
    const peers = command.action === 'preferences' || command.action === 'configure' ? new Map<string, Peer>() : await this.peers(account);
    const { preferences, recent } = await this.state(account, command, peers);
    const result: SearchResult = { preferences, contacts: [], records: [], hits: [] };
    if (command.action !== 'query') {
      result.contacts = recent.flatMap(id => peers.has(id) ? [peerView(peers.get(id)!)] : []);
      return result;
    }
    const { text, scope, cursor, conversation } = command;
    const letters = characters(text.trim());
    const signature = createHmac('sha256', this.key).update(JSON.stringify([account, scope, conversation, text, preferences])).digest('hex');
    let after: Rank | undefined;
    if (cursor) {
      try {
        const data = JSON.parse(this.codec.open(Buffer.from(cursor, 'base64url')).toString('utf8'));
        if (data.signature !== signature) throw new SearchRequestError();
        after = data.rank;
      } catch { throw new SearchRequestError(); }
    }
    const limit = scope === 'all' ? 3 : pageSize;
    function take<T>(entries: { rank: Rank; value: T }[]): T[] {
      const ordered = entries.filter(e => !after || compare(e.rank, after) > 0).sort((a, b) => compare(a.rank, b.rank));
      if (scope !== 'all' && ordered.length > limit) {
        result.next = seal(Buffer.from(JSON.stringify({ signature, rank: ordered[limit - 1]!.rank }))).toString('base64url');
      }
      return ordered.slice(0, limit).map(e => e.value);
    }
    const seal = this.codec.seal;
    if (scope === 'all' || scope === 'contacts') {
      const contacts = [];
      for (const peer of peers.values()) {
        if (!peer.accepted) continue;
        const user = matchText(peer.username, letters, preferences.gap);
        const nick = matchText(peer.nickname || '', letters, preferences.gap);
        if (!user && !nick) continue;
        contacts.push({ rank: { score: Math.max(user?.score ?? 0, nick?.score ?? 0), at: 0, id: peer.id },
          value: { ...peerView(peer), usernameRanges: user?.ranges ?? [], nicknameRanges: nick?.ranges ?? [] } });
      }
      result.contacts = take(contacts);
      if (scope === 'contacts') return result;
    }
    if (conversation && !peers.has(conversation)) return result;
    if (!await this.backfill(account, cancelled)) return { ...result, indexing: true };
    const records = new Map<string, { rank: Rank; value: SearchPeer }>();
    const hits: { rank: Rank; value: SearchHit }[] = [];
    for await (const row of this.candidates(account, command, letters, preferences.groups, cancelled)) {
      const peer = peers.get(row.id);
      if (!peer) continue;
      const content = this.codec.content(row);
      if (row.reply_guard && content.reply_to) content.reply_to = maskedReply(content.reply_to, row.reply_guard);
      if (row.reply_recalled && content.reply_to) content.reply_recalled = true;
      const tree = this.tree(row);
      const nested = tree && matchSnapshot(tree, letters, preferences.gap);
      const match = nested ?? matchText(content.text, letters, preferences.gap);
      if (!match) continue;
      const at = Number(row.at_ms), seq = Number(row.seq);
      const rank = { score: preferences.order === 'recent' ? 0 : match.score, at, id: row.id };
      const record = records.get(row.id) ?? { rank, value: peerView(peer) };
      record.value.count++;
      if (compare(rank, record.rank) < 0) record.rank = rank;
      records.set(row.id, record);
      if (scope !== 'hits') continue;
      // 同一会话按序号倒排取页，页面内恢复时间线顺序
      const position = { score: 0, at: seq, id: row.id };
      if (after && compare(position, after) <= 0) continue;
      hits.push({ rank: position, value: { seq, sender: row.sender, content, at, ranges: match.ranges,
        ...(nested ? { snapshot: nested.snapshot } : {}) } });
      if (hits.length > limit + 1) hits.shift();
    }
    if (scope === 'hits') {
      result.hits = take(hits).reverse();
      result.records = Array.from(records.values(), entry => entry.value);
    } else result.records = take([...records.values()]);
    return result;
  }
}
