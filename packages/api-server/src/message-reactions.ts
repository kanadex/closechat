/*
 * Reactions have their own revision per message. The same conversation lock orders
 * choice, recall and deletion. A cleared choice retains its revision so a delayed
 * write from another device cannot restore it.
 */
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { PackSticker, ReactionCommand, ReactionSnapshot } from '@closechat/shared/protocol';
import type { StickerPacks } from './media/sticker-packs.ts';
import { readableBy } from './plugins/loader.ts';

interface Row {
  seq: number;
  mine: number;
  actor: string | null;
  revision: number | null;
  seen_revision: number | null;
  choice: Buffer | null;
}

interface Cipher {
  seal(value: Buffer): Buffer;
  open(value: Buffer): Buffer;
}

type WriteGuard = (db: PoolConnection, account: string, conversation: string, writing: boolean) => Promise<void>;

export class MessageReactions {
  ready = true;
  private readonly pool: Pool;
  private readonly cipher: Cipher;
  private readonly guard: WriteGuard;

  constructor(pool: Pool, cipher: Cipher, guard: WriteGuard) {
    this.pool = pool;
    this.cipher = cipher;
    this.guard = guard;
  }

  private async read(db: Pool | PoolConnection, account: string, conversation: string, seqs: number[], packs: StickerPacks) {
    const [rows] = await db.execute(
      `SELECT m.seq, r.account_id=viewer.account_id AS mine, r.revision, r.seen_revision, r.choice,
         CASE WHEN (SELECT COUNT(*) FROM conversation_members cm WHERE cm.conversation_id=c.conversation_id)=2
           THEN BIN_TO_UUID(r.account_id) END AS actor
       FROM conversation_members member
       JOIN users viewer ON viewer.account_id=member.account_id AND viewer.status='active'
       JOIN conversations c ON c.conversation_id=member.conversation_id AND c.chat_type='cloud'
       JOIN messages m ON m.conversation_id=c.conversation_id
       LEFT JOIN message_reactions r ON r.conversation_id=m.conversation_id AND r.seq=m.seq
       WHERE c.conversation_id=UUID_TO_BIN(?) AND member.account_id=UUID_TO_BIN(?)
         AND m.seq IN (${seqs.map(() => '?').join(',')}) AND m.recalled_at IS NULL
         AND (m.system_kind IS NULL OR m.system_kind='friend_added')
         AND (m.audience_account_id IS NULL OR m.audience_account_id=viewer.account_id)
         AND NOT EXISTS (SELECT 1 FROM message_visibility v WHERE v.account_id=viewer.account_id
           AND v.conversation_id=m.conversation_id AND v.seq=m.seq AND v.deleted_at IS NOT NULL)`
        + readableBy(this.pool, 'viewer.account_id'), [conversation, account, ...seqs]);
    const states = new Map<number, ReactionSnapshot>();
    for (const row of rows as Row[]) {
      const seq = Number(row.seq);
      let state = states.get(seq);
      if (!state) {
        state = { seq, revision: 0, mine: 0, seen: 0, groups: [] };
        states.set(seq, state);
      }
      const revision = Number(row.revision);
      state.revision = Math.max(state.revision, revision);
      if (row.mine) {
        state.mine = revision;
        state.seen = Number(row.seen_revision);
      }
      if (!row.choice) continue;
      const saved = JSON.parse(this.cipher.open(row.choice).toString('utf8')) as PackSticker;
      const sticker = packs.sticker(saved.id) ?? saved;
      let group = state.groups.find(value => value.sticker.id === sticker.id);
      if (!group) {
        group = { sticker, count: 0, chosen: false, latest: 0 };
        state.groups.push(group);
      }
      if (row.actor) (group.actors ??= []).push(row.actor);
      group.count++;
      if (row.mine) group.chosen = true;
      else group.latest = Math.max(group.latest, revision);
    }
    for (const state of states.values()) {
      state.groups.sort((a, b) => Number(b.chosen) - Number(a.chosen) || b.latest - a.latest);
    }
    return [...states.values()];
  }

  async execute(account: string, command: ReactionCommand, packs: StickerPacks) {
    if (!this.ready || !packs.ready) throw Error('message_upgrade_pending');
    const conversation = command.conversation_id;
    if (command.action === 'reaction.list') {
      return { reactions: await this.read(this.pool, account, conversation, command.seqs, packs), changed: false };
    }
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      const seqs = command.action === 'reaction.set' ? [command.seq] : command.seen.map(pair => pair[0]);
      await this.guard(db, account, conversation, command.action === 'reaction.set');
      const current = await this.read(db, account, conversation, seqs, packs);
      let changed = false;
      if (command.action === 'reaction.set') {
        const state = current[0];
        if (!state) throw Error('reaction_unavailable');
        const selected = state.groups.find(group => group.chosen)?.sticker.id ?? null;
        if (selected !== command.sticker) {
          if (state.mine !== command.previous) throw Error('reaction_changed');
          const choice = command.sticker ? await packs.installed(db, account, command.sticker) : null;
          await db.execute(
            `INSERT INTO message_reactions (conversation_id, seq, account_id, choice, revision)
             VALUES (UUID_TO_BIN(?), ?, UUID_TO_BIN(?), ?, ?)
             ON DUPLICATE KEY UPDATE choice=VALUES(choice), revision=VALUES(revision)`,
            [conversation, state.seq, account, choice ? this.cipher.seal(Buffer.from(JSON.stringify(choice))) : null, state.revision + 1]);
          changed = true;
        }
      } else {
        // A receipt can cover only a version that was actually projected for this target.
        const seen = new Map(command.seen);
        const updates = current.filter(row => seen.get(row.seq)! > row.seen && seen.get(row.seq)! <= row.revision);
        if (updates.length) {
          updates.sort((a, b) => a.seq - b.seq);
          await db.execute(
            'INSERT INTO message_reactions (conversation_id, seq, account_id, seen_revision) VALUES '
            + updates.map(() => '(UUID_TO_BIN(?), ?, UUID_TO_BIN(?), ?)').join(',')
            + ' ON DUPLICATE KEY UPDATE seen_revision=GREATEST(seen_revision, VALUES(seen_revision))',
            updates.flatMap(row => [conversation, row.seq, account, seen.get(row.seq)!]));
          changed = true;
        }
      }
      await db.commit();
      return { reactions: changed ? await this.read(db, account, conversation, seqs, packs) : current, changed };
    } catch (error) {
      await db.rollback().catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }
}
