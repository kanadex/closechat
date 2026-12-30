import { Directory, liveRequest } from './directory.ts';
import { AccountOptions } from './clct.notices.ts';
import { recordDelta } from './activity/persistence.ts';
/*
 * MySQL adapters for the push server contract and chat session bookkeeping.
 * Message bodies are sealed with AES-256-GCM before insert; device auth keys live in a
 * separate key database and are sealed with the deployment KEK. Conversation summaries
 * are decrypted server side because this service is semi-end-to-end by design.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { currentDeviceLogin } from './devices.ts';
import { PluginHost } from './plugins/host.ts';
import { MessageReactions } from './message-reactions.ts';
import { readableBy } from './plugins/loader.ts';
import { CloudSearch } from './search/cloud-search.ts';
import { lockCloud, enforceCapacity, releaseMessage } from './media/cloud.ts';
import { projectMessageContent } from '@closechat/shared/projection';
import { promotePacks } from './media/sticker-packs.ts';
import { validateStickerRanges, summaryCovers, forwardCardPreview, messageSummary, placedImages, projectReply, replySnapshot, MAX_FORWARD_DEPTH, MAX_FORWARD_GROUP_ITEMS, MAX_FORWARD_GROUP_TEXT, MAX_FORWARD_MESSAGES, type ForwardGroup, type ForwardGroupBody, type ForwardGroupItem, type ImageAttachment, type MessageContent } from '@closechat/shared/protocol';
import type { StoredConversationState } from '@closechat/shared/chat-store';
import { matchesRequestedImages, messageContent, requestedImages, type AppendInput, type AppendResult, type DeleteInput, type DeviceKeyStore, type ForwardInput, type ForwardResult, type HistoryQuery, type MessageStore, type RecallInput, type RestoreInput, type StoredMessage, type SystemMessageInput, type TrashCursor, type TrashEntry, type TrashFilter } from '@closechat/shared/chat-store';
import { inheritedProviders, OperationDenied } from './plugins/operations.ts';
import { buildForwardContent, buildForwardSource, forwardItemText, isForwardable } from '@closechat/shared/forward';
import { deriveMediaKey, messageAttachment, sealMediaOutline, imageId, openVariant, sealVariant, type Descriptor } from './media/images.ts';
import type { SessionPorts } from './session.ts';
import { decodePlaintext, encodePlaintext, openMessage, sealMessage } from '@closechat/shared/crypto';

const GCM_TAG = 16;
const PREVIEW_LIMIT = 120;
const MAX_LISTED_CONVERSATIONS = 200;

interface StoredGroupItem {
  name: string;
  text: string;
  at: number;
  images: ImageAttachment[];
  offsets?: number[];
  /** 原发送者允许实时来源资料时的账号引用；快照模式不保存。 */
  accountId?: string;
  accountUsername?: string;
  sourceMode?: 'live' | 'snapshot';
  nested?: StoredGroupNode;
}

interface StoredGroupNode {
  title: string;
  items: StoredGroupItem[];
  /** 发送者头像快照按节点去重保存，避免每条消息重复内嵌同一头像。 */
  avatars?: Record<string, string | null>;
}

function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function open(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length <= 12 + GCM_TAG) throw new Error('invalid_sealed_body');
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(12, 12 + GCM_TAG);
  const ciphertext = sealed.subarray(12 + GCM_TAG);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const messageColumns = `BIN_TO_UUID(m.conversation_id) AS conversation_id, m.seq, BIN_TO_UUID(m.message_id) AS message_id,
  m.client_msg_id, BIN_TO_UUID(m.sender_account_id) AS sender_account_id, BIN_TO_UUID(m.sender_device_id) AS sender_device_id,
  m.chat_type, m.body_ciphertext, UNIX_TIMESTAMP(m.created_at) * 1000 AS created_at_ms`;

const extensionColumns = `m.content_format, m.system_kind, m.recalled_at, BIN_TO_UUID(m.audience_account_id) AS audience_account_id,
  (SELECT replied.recalled_at FROM messages replied WHERE replied.conversation_id = m.conversation_id AND replied.seq = m.reply_seq) AS reply_recalled_at`;

/** A rotated refresh token stays usable this long, so concurrent pages cannot log each other out. */
const refreshGraceMs = 60_000;

export class MySqlChatStore implements MessageStore, DeviceKeyStore, SessionPorts {
  private readonly bodyKey: Buffer;

  private readonly kek: Buffer;

  private readonly mediaKey: Buffer;

  private readonly business: Pool;

  private readonly keys: Pool;

  readonly plugins: PluginHost;

  readonly search: CloudSearch;

  private extensionReady = true;
  seenReady = true;

  private anchorReady = true;

  setMessageExtensionReady(ready: boolean): void {
    this.extensionReady = ready;
  }

  setMessageAnchorReady(ready: boolean): void {
    this.anchorReady = ready;
  }

  private get selectedMessageColumns(): string {
    if (!this.extensionReady) return messageColumns;
    return messageColumns + ', ' + extensionColumns + (this.anchorReady ? ', m.anchor_seq' : '');
  }

  readonly reactions: MessageReactions;
  readonly directory: Directory;
  readonly options: AccountOptions;

  constructor(business: Pool, keys: Pool, messageKey: string, kekKey: string, packageStore?: import('./plugins/store.ts').PluginPackageStore, objectStorage?: import('./media/storage.ts').MediaStorage) {
    this.business = business;
    this.keys = keys;
    this.bodyKey = Buffer.from(messageKey, 'base64url');
    const cipher = {
      seal: (data: Buffer) => seal(this.bodyKey, data), open: (data: Buffer) => open(this.bodyKey, data),
    };
    this.reactions = new MessageReactions(business, cipher, async (db, account, conversationId, writing) => {
      await this.lockConversation(db, { conversationId, senderAccountId: account });
      if (writing && !await this.hasAcceptedPeer(db, account, conversationId, true)) throw Error('not_friends');
    });
    this.options = new AccountOptions(business, cipher);
    this.directory = new Directory(business, this.bodyKey, cipher, () => this.options.available.applications);
    this.mediaKey = deriveMediaKey(messageKey);
    this.kek = Buffer.from(kekKey, 'base64url');
    this.plugins = new PluginHost(business, {
      seal: data => seal(this.bodyKey,data), open: data => open(this.bodyKey,data), content: row => this.readContent(row),
    },packageStore,objectStorage);
    this.search = new CloudSearch(business, this.bodyKey, {
      seal: data => seal(this.bodyKey, data), open: data => open(this.bodyKey, data),
      content: row => this.readContent(row),
    });
    if (this.bodyKey.length !== 32 || this.kek.length !== 32) {
      throw new Error('Message key and KEK must each decode to 32 bytes');
    }
  }

  async participants(conversationId: string): Promise<string[]> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(account_id) AS account_id FROM conversation_members WHERE conversation_id = UUID_TO_BIN(?)',
      [conversationId],
    );
    return (rows as Array<{ account_id: string }>).map((row) => row.account_id);
  }

  async devicesOf(accountId: string): Promise<string[]> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(device_id) AS device_id FROM devices WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [accountId],
    );
    return (rows as Array<{ device_id: string }>).map((row) => row.device_id);
  }

  async friendsOf(accountId: string, includeAvatar = false) {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(u.account_id) AS account_id, u.username, IF(u.nickname_visibility='self','',u.nickname) AS nickname, ${includeAvatar ? 'u.avatar_base64' : 'NULL'} AS avatar_base64, u.shares_presence,
              me.shares_presence AS owner_shares_presence
         FROM friends f JOIN users u ON u.account_id = f.friend_id
         JOIN users me ON me.account_id = f.account_id
        WHERE f.account_id = UUID_TO_BIN(?) AND f.status = 'accepted' AND u.status = 'active'
        ORDER BY u.username`,
      [accountId],
    );
    return (rows as Array<Record<string, any>>).map(row => ({
      account_id: row.account_id, username: row.username, nickname: row.nickname,
      avatar: (row.avatar_base64 as string | null) ?? null, shares_presence: Boolean(row.shares_presence),
      owner_shares_presence: Boolean(row.owner_shares_presence),
    }));
  }

  async pendingRequests(accountId: string) {
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(u.account_id) AS account_id, u.username, u.nickname, u.avatar_base64, u.shares_presence,
              UNIX_TIMESTAMP(f.updated_at) * 1000 AS requested_at
         FROM friends f JOIN users u ON u.account_id = f.account_id
        WHERE f.friend_id = UUID_TO_BIN(?) AND f.requested_by = f.account_id AND ${liveRequest} AND u.status = 'active'
        ORDER BY f.updated_at DESC`,
      [accountId],
    );
    return (rows as Array<Record<string, any>>).map(row => ({
      account_id: row.account_id, username: row.username, nickname: row.nickname,
      avatar: (row.avatar_base64 as string | null) ?? null, shares_presence: Boolean(row.shares_presence),
      requested_at: Number(row.requested_at),
    }));
  }

  async append(input: AppendInput): Promise<AppendResult> {
    const images = requestedImages(input);
    if (input.chatType === 'secret') throw new Error('secret_unsupported');
    if (!this.extensionReady && (input.replySeq !== undefined || images.length)) throw new Error('message_upgrade_pending');
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      if (images.length) await lockCloud(connection, input.senderAccountId);
      await this.lockConversation(connection, input);
      const existing = await this.findByClientId(connection, input.senderDeviceId, input.clientMsgId);
      if (existing) {
        const previous = this.readContent(existing);
        if (existing.conversation_id !== input.conversationId || existing.sender_account_id !== input.senderAccountId
          || previous.text !== input.body || !matchesRequestedImages(input, previous) || previous.reply_to?.reply_to_msg_id !== input.replySeq) {
          throw new Error('duplicate_conflict');
        }
        await connection.commit();
        return { duplicate: true, stored: this.mapStored(existing) };
      }
      if (!await this.hasAcceptedPeer(connection, input.senderAccountId, input.conversationId, true)) throw new Error('not_friends');
      const content: MessageContent = { text: input.body };
      if (input.replySeq !== undefined) {
        const target = await this.findBySequence(connection, input.conversationId, input.replySeq);
        // The sender supplies only a sequence. Keep the canonical snapshot encrypted
        // at rest and apply each recipient's visibility rules when sealing delivery.
        if (!target || target.system_kind || target.recalled_at) throw new Error('invalid_reply');
        const original = this.readContent(target);
        content.reply_to = replySnapshot(original, input.replySeq, target.sender_account_id, Number(target.created_at_ms));
      }
      const placed: NonNullable<MessageContent['inline_media']> = [];
      for (const image of [...images].sort((left, right) => left.media_id.localeCompare(right.media_id))) {
        const [rows] = await connection.execute(
          'SELECT descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) AND conversation_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) AND message_seq IS NULL AND expires_at > UTC_TIMESTAMP(3) AND (JSON_EXTRACT(descriptor, \'$.ready\') IS NULL OR JSON_EXTRACT(descriptor, \'$.ready\') = TRUE) FOR UPDATE',
          [image.media_id, input.conversationId, input.senderAccountId],
        );
        const media = (rows as Array<{ descriptor: Descriptor | string }>)[0];
        if (!media) throw new Error('invalid_attachment');
        const descriptor = typeof media.descriptor === 'string' ? JSON.parse(media.descriptor) as Descriptor : media.descriptor;
        placed[images.indexOf(image)] = { offset: image.offset, attachment: messageAttachment(this.mediaKey,descriptor) };
      }
      validateStickerRanges(input.body, placed);
      if (images.length) await enforceCapacity(connection, input.senderAccountId, images.map(image => image.media_id));
      if (input.inlineMedia) content.inline_media = placed;
      else if (placed[0]) content.attachment = placed[0].attachment;
      const stored = await this.insertMessage(connection, input, content);
      for (const image of images) {
        await connection.execute('UPDATE media_objects SET message_seq = ? WHERE media_id = UUID_TO_BIN(?)', [stored.seq, image.media_id]);
      }
      const promoted = await promotePacks(connection, input.senderAccountId,
        placed.flatMap(entry => entry.attachment.lottie ? [entry.attachment.lottie.pack] : []));
      if (this.options.available.activity) await recordDelta(connection, input.senderAccountId, input.now,
        { text_count: images.length ? 0 : 1, media_count: images.length ? 1 : 0, attachments: images.length });
      await connection.commit();
      if (promoted) void this.onPacksChanged?.(input.senderAccountId);
      this.observeActivity(input.senderAccountId, 'send');
      return { duplicate: false, stored };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string } | null)?.code === 'ER_DUP_ENTRY') throw new Error('duplicate_conflict');
      throw error;
    } finally {
      connection.release();
    }
  }

  get hasMessageExtension(): boolean { return this.extensionReady; }

  async appendSystem(input: SystemMessageInput, transaction?: PoolConnection): Promise<StoredMessage | null> {
    if (!this.extensionReady) return null;
    const connection = transaction ?? await this.business.getConnection();
    try {
      if (!transaction) await connection.beginTransaction();
      await this.lockConversation(connection, input);
      const clientMsgId = input.operationId ? '~' + createHash('sha256').update(JSON.stringify([input.conversationId, input.system.kind, input.operationId])).digest('hex').slice(0, 48) : '~' + randomUUID();
      const existing = await this.findByClientId(connection, input.senderDeviceId, clientMsgId);
      const stored = existing ? null : await this.insertMessage(connection, { ...input, clientMsgId, chatType: 'cloud', body: '' },
        { text: '', system: input.system }, input.audienceAccountId, input.anchorSeq);
      if (!transaction) await connection.commit();
      return stored;
    } catch (error) {
      if (!transaction) await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      if (!transaction) connection.release();
    }
  }

  async recall(input: RecallInput): Promise<StoredMessage | null> {
    if (!this.extensionReady) throw new Error('message_upgrade_pending');
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      await this.lockConversation(connection, input);
      const target = await this.findBySequence(connection, input.conversationId, input.seq);
      if (!target || target.sender_account_id !== input.senderAccountId || target.system_kind) throw new Error('recall_forbidden');
      if (target.recalled_at) {
        await connection.commit();
        return null;
      }
      if(input.proof && input.proof.device!==input.senderDeviceId)throw Error('recall_forbidden');
      await this.plugins.authorizeOperation(connection,input.senderAccountId,
        {type:'message.recall',conversation:input.conversationId,seqs:[input.seq]},input.proof,'recall_forbidden');
      await connection.execute('UPDATE messages SET recalled_at = UTC_TIMESTAMP(3) WHERE conversation_id = UUID_TO_BIN(?) AND seq = ?',
        [input.conversationId, input.seq]);
      if (this.search.ready) await connection.execute(
        'DELETE FROM search_terms WHERE conversation_id=UUID_TO_BIN(?) AND seq=?', [input.conversationId, input.seq]);
      if (this.reactions.ready) await connection.execute(
        'DELETE FROM message_reactions WHERE conversation_id=UUID_TO_BIN(?) AND seq=?', [input.conversationId, input.seq]);
      await releaseMessage(connection, input.conversationId, input.seq);
      // 撤回提示不落在时间线末尾：锚点指向被撤回的那一行，显示位置与原来的气泡相同。
      const system = await this.insertMessage(connection, { ...input, clientMsgId: randomUUID(), chatType: 'cloud', body: '' },
        { text: '', system: { kind: 'recall', target_seq: input.seq } }, undefined, input.seq);
      await connection.commit();
      return system;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if(error instanceof OperationDenied)await error.record(connection);
      throw error;
    } finally {
      connection.release();
    }
  }

  private toForwardGroupBody(root: string, path: number[], node: StoredGroupNode, depth: number): ForwardGroupBody {
    return {
      title: node.title,
      items: node.items.map((item, index) => {
        const nested = item.nested;
        const childDepth = depth + 1;
        return {
          name: item.name, text: item.text, at: item.at, images: item.images, ...(item.offsets ? { offsets:item.offsets } : {}),
          ...(item.accountId ? { account_id: item.accountId } : {}),
          ...(item.accountUsername ? { account_username: item.accountUsername } : {}),
          ...(item.sourceMode ? { source_mode: item.sourceMode } : {}),
          ...(nested ? {
            nested: {
              group_id: childDepth <= MAX_FORWARD_DEPTH ? root + ':' + [...path, index].join(':') : '',
              title: nested.title, depth: childDepth, total: nested.items.length,
              preview: forwardCardPreview(nested.items.map(entry => ({ name: entry.name, text: entry.text }))),
            },
          } : {}),
        };
      }),
      ...(node.avatars ? { avatars: { ...node.avatars } } : {}),
    };
  }

  async forwardGroup(accountId: string, conversationId: string, groupId: string): Promise<ForwardGroupBody | null> {
    const parsed = this.parseForwardGroupId(groupId);
    if (!parsed) return null;
    const depth = parsed.path.length + 1;
    if (depth > MAX_FORWARD_DEPTH) return null;
    const [rows] = await this.business.execute(
      "SELECT fg.body_ciphertext FROM forward_groups fg JOIN messages m ON m.conversation_id = fg.conversation_id AND m.seq = fg.seq JOIN conversation_members member ON member.conversation_id = fg.conversation_id JOIN users viewer ON viewer.account_id = member.account_id WHERE fg.group_id = UUID_TO_BIN(?) AND fg.conversation_id = UUID_TO_BIN(?) AND member.account_id = UUID_TO_BIN(?) AND viewer.status = 'active' AND m.recalled_at IS NULL AND (m.audience_account_id IS NULL OR m.audience_account_id = viewer.account_id) AND NOT EXISTS (SELECT 1 FROM message_visibility mv WHERE mv.account_id = member.account_id AND mv.conversation_id = fg.conversation_id AND mv.seq = fg.seq AND mv.deleted_at IS NOT NULL)" + readableBy(this.business,'member.account_id') + " LIMIT 1",
      [parsed.root, conversationId, accountId],
    );
    const row = (rows as Array<{ body_ciphertext: Buffer }>)[0];
    if (!row) return null;
    const tree = JSON.parse(open(this.bodyKey, row.body_ciphertext).toString('utf8')) as StoredGroupNode;
    let node = tree;
    for (const index of parsed.path) {
      const item = node.items[index];
      if (!item?.nested) return null;
      node = item.nested;
    }
    return this.toForwardGroupBody(parsed.root, parsed.path, node, depth);
  }

  private newForwardMedia() {
    return { bySource: new Map<string, ImageAttachment>(), byDigest: new Map<string, ImageAttachment>(), created: [] as string[] };
  }

  async deleteMessages(input: DeleteInput): Promise<number[]> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [conversationRows] = await connection.execute(
        "SELECT c.chat_type FROM conversations c JOIN conversation_members me ON me.conversation_id = c.conversation_id WHERE c.conversation_id = UUID_TO_BIN(?) AND me.account_id = UUID_TO_BIN(?) FOR UPDATE",
        [input.conversationId, input.accountId],
      );
      const conversation = (conversationRows as Array<{ chat_type: string }>)[0];
      if (!conversation) throw new Error('not_a_member');
      if (conversation.chat_type !== 'cloud') throw new Error('secret_unsupported');
      const [messageRows] = await connection.execute(
        'SELECT seq, system_kind FROM messages WHERE conversation_id = UUID_TO_BIN(?) AND seq IN (' + input.seqs.map(() => '?').join(',') + ')',
        [input.conversationId, ...input.seqs],
      );
      const found = new Map((messageRows as Array<{ seq: number; system_kind: string | null }>).map(row => [Number(row.seq), row.system_kind]));
      if (input.seqs.some(seq => !found.has(seq) || found.get(seq))) throw new Error('delete_forbidden');
      await this.plugins.authorizeOperation(connection,input.accountId,
        {type:'message.delete',conversation:input.conversationId,seqs:input.seqs},input.proof,'delete_forbidden');
      // 删除只能影响发起账号自己的可见性，永远不能替会话另一方隐藏消息。
      for (const seq of input.seqs) {
        await connection.execute(
          'INSERT INTO message_visibility (account_id, conversation_id, seq, deleted_at, deleted_by, updated_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?, FROM_UNIXTIME(? / 1000), UUID_TO_BIN(?), UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE deleted_at = COALESCE(deleted_at, VALUES(deleted_at)), deleted_by = COALESCE(deleted_by, VALUES(deleted_by)), updated_at = UTC_TIMESTAMP(3)',
          [input.accountId, input.conversationId, seq, input.now, input.accountId],
        );
      }
      await connection.commit();
      return input.seqs.slice();
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if(error instanceof OperationDenied)await error.record(connection);
      throw error;
    } finally {
      connection.release();
    }
  }

  async restoreMessages(input: RestoreInput): Promise<number[]> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [memberRows] = await connection.execute(
        'SELECT 1 FROM conversation_members WHERE conversation_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?) FOR UPDATE',
        [input.conversationId, input.accountId],
      );
      if (!(memberRows as unknown[]).length) throw new Error('not_a_member');
      await connection.execute(
        'UPDATE message_visibility SET deleted_at = NULL, deleted_by = NULL, updated_at = UTC_TIMESTAMP(3) WHERE account_id = UUID_TO_BIN(?) AND conversation_id = UUID_TO_BIN(?) AND seq IN ('
        + input.seqs.map(() => '?').join(',') + ') AND deleted_at IS NOT NULL',
        [input.accountId, input.conversationId, ...input.seqs],
      );
      await connection.commit();
      return input.seqs.slice();
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  async trash(accountId: string, limit: number, before?: TrashCursor, filter?: TrashFilter): Promise<TrashEntry[]> {
    const size = Math.min(Math.max(limit, 1), 101);
    const args: Array<string | number> = [accountId];
    let cursorSql = '';
    if (filter?.conversationId) {
      cursorSql += ' AND mv.conversation_id = UUID_TO_BIN(?)';
      args.push(filter.conversationId);
    }
    if (filter?.since !== undefined) {
      cursorSql += ' AND mv.deleted_at >= FROM_UNIXTIME(? / 1000)';
      args.push(filter.since);
    }
    if (filter?.until !== undefined) {
      cursorSql += ' AND mv.deleted_at < FROM_UNIXTIME(? / 1000)';
      args.push(filter.until);
    }
    if (before) {
      cursorSql = ' AND (mv.deleted_at < FROM_UNIXTIME(? / 1000) OR (mv.deleted_at = FROM_UNIXTIME(? / 1000) AND (mv.conversation_id < UUID_TO_BIN(?) OR (mv.conversation_id = UUID_TO_BIN(?) AND mv.seq < ?))))';
      args.push(before.deletedAt, before.deletedAt, before.conversationId, before.conversationId, before.seq);
    }
    args.push(size);
    const [rows] = await this.business.execute(
      'SELECT ' + this.selectedMessageColumns + ', UNIX_TIMESTAMP(mv.deleted_at) * 1000 AS deleted_at_ms FROM message_visibility mv JOIN messages m ON m.conversation_id = mv.conversation_id AND m.seq = mv.seq WHERE mv.account_id = UUID_TO_BIN(?) AND mv.deleted_at IS NOT NULL' + cursorSql + ' ORDER BY mv.deleted_at DESC, mv.conversation_id DESC, mv.seq DESC LIMIT ?',
      args,
    );
    return (rows as Record<string, any>[]).map(row => ({ message: this.mapStored(row), deletedAt: Number(row.deleted_at_ms) }));
  }

  async protectedVisibility(accountId: string): Promise<import('@closechat/shared/protocol').VisibilitySnapshot | null> {
    if (!this.plugins.ready) return { marks: [] };
    // Bound both the index scan and the encrypted WS packet. A truncated list
    // could falsely clear guards, so large accounts revalidate their open window.
    const limit = 2048;
    const [records] = await this.business.execute(
      `SELECT BIN_TO_UUID(g.conversation_id) id, g.seq, g.plugin_id
         FROM plugin_guards g JOIN conversation_members member
           ON member.account_id=g.account_id AND member.conversation_id=g.conversation_id
        WHERE g.account_id=UUID_TO_BIN(?) LIMIT ${limit + 1}`, [accountId]);
    const rows = records as Array<{id:string; seq:number|string; plugin_id:string}>;
    if (rows.length > limit) return null;
    return { marks: rows.map(row => [row.id.toLowerCase(), Number(row.seq), row.plugin_id]) };
  }

  async deletedVisibility(accountId: string): Promise<Array<{ conversation_id: string; seq: number; deleted_at: number }>> {
    const [rows] = await this.business.execute(
      'SELECT BIN_TO_UUID(mv.conversation_id) AS conversation_id, mv.seq, UNIX_TIMESTAMP(mv.deleted_at) * 1000 AS deleted_at FROM message_visibility mv JOIN conversation_members member ON member.conversation_id = mv.conversation_id AND member.account_id = mv.account_id WHERE mv.account_id = UUID_TO_BIN(?) AND mv.deleted_at IS NOT NULL ORDER BY mv.deleted_at DESC, mv.conversation_id DESC, mv.seq DESC',
      [accountId],
    );
    return (rows as Array<{ conversation_id: string; seq: number; deleted_at: number }>).map(row => ({
      conversation_id: row.conversation_id, seq: Number(row.seq), deleted_at: Number(row.deleted_at),
    }));
  }

  private parseForwardGroupId(groupId: string): { root: string; path: number[] } | null {
    const parts = groupId.split(':');
    const root = parts[0] ?? '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(root)) return null;
    const path: number[] = [];
    for (const part of parts.slice(1)) {
      if (!/^[0-9]+$/.test(part)) return null;
      const index = Number(part);
      if (!Number.isSafeInteger(index) || index < 0) return null;
      path.push(index);
    }
    return { root, path };
  }

  private async loadForwardNode(connection: PoolConnection, conversationId: string, groupId: string): Promise<StoredGroupNode | null> {
    const parsed = this.parseForwardGroupId(groupId);
    if (!parsed) return null;
    const [rows] = await connection.execute(
      "SELECT body_ciphertext FROM forward_groups WHERE group_id = UUID_TO_BIN(?) AND conversation_id = UUID_TO_BIN(?) LIMIT 1",
      [parsed.root, conversationId],
    );
    const row = (rows as Array<{ body_ciphertext: Buffer }>)[0];
    if (!row) return null;
    let node = JSON.parse(open(this.bodyKey, row.body_ciphertext).toString('utf8')) as StoredGroupNode;
    for (const index of parsed.path) {
      const item = node.items[index];
      if (!item?.nested) return null;
      node = item.nested;
    }
    return node;
  }

  private async aliasForwardImage(
    connection: PoolConnection,
    input: ForwardInput,
    sourceConversationId: string,
    sourceMediaId: string,
    cache: ReturnType<MySqlChatStore['newForwardMedia']>,
  ): Promise<ImageAttachment> {
    const known = cache.bySource.get(sourceMediaId);
    if (known) return known;
    const [rows] = await connection.execute(
      "SELECT backend_id, key_prefix, descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) AND conversation_id = UUID_TO_BIN(?) AND message_seq IS NOT NULL AND (descriptor->>'$.ready' IS NULL OR descriptor->>'$.ready' = 'true')",
      [sourceMediaId, sourceConversationId],
    );
    const row = (rows as Array<{ backend_id: string; key_prefix: string; descriptor: Descriptor | string }>)[0];
    if (!row) throw new Error('invalid_attachment');
    const descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) as Descriptor : row.descriptor;
    if (!descriptor.key) throw new Error('invalid_attachment');
    // 物理密文可共享，转发别名还携带本次附件的展示用途。
    const digestKey = descriptor.digest ? JSON.stringify([descriptor.digest, descriptor.previewDigest, descriptor.attachment.presentation, descriptor.attachment.lottie]) : '';
    if (digestKey && cache.byDigest.has(digestKey)) {
      const reused = cache.byDigest.get(digestKey)!;
      cache.bySource.set(sourceMediaId, reused);
      return reused;
    }
    const aliasId = imageId(input.now);
    const fileKey = openVariant(this.mediaKey, 'media-key/' + sourceMediaId, Buffer.from(descriptor.key, 'base64'));
    let sealedKey: string;
    try { sealedKey = sealVariant(this.mediaKey, 'media-key/' + aliasId, fileKey).toString('base64'); }
    finally { fileKey.fill(0); }
    const attachment = { ...messageAttachment(this.mediaKey, descriptor), id: aliasId };
    const next: Descriptor = { ...descriptor, attachment: { ...descriptor.attachment, id:aliasId }, key: sealedKey };
    if (attachment.outline) next.sealedOutline = sealMediaOutline(this.mediaKey, aliasId, attachment.outline);
    await connection.execute(
      'INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)',
      [aliasId, input.conversationId, input.senderAccountId, row.backend_id, row.key_prefix, JSON.stringify(next)],
    );
    cache.bySource.set(sourceMediaId, attachment);
    if (digestKey) cache.byDigest.set(digestKey, attachment);
    cache.created.push(aliasId);
    return attachment;
  }

  private async cloneForwardNode(
    node: StoredGroupNode,
    depth: number,
    sourceConversationId: string,
    input: ForwardInput,
    connection: PoolConnection,
    media: ReturnType<MySqlChatStore['newForwardMedia']>,
    budget: { bytes: number },
  ): Promise<StoredGroupNode> {
    if (node.items.length > MAX_FORWARD_GROUP_ITEMS) throw new Error('invalid_forward');
    const items: StoredGroupItem[] = [];
    for (const item of node.items) {
      budget.bytes += Buffer.byteLength(item.text, 'utf8');
      if (budget.bytes > MAX_FORWARD_GROUP_TEXT) throw new Error('invalid_forward');
      const next: StoredGroupItem = {
        name: item.name, text: item.text, at: item.at, images: [], ...(item.offsets ? { offsets:item.offsets } : {}),
        ...(item.accountId ? { accountId: item.accountId } : {}),
        ...(item.accountUsername ? { accountUsername: item.accountUsername } : {}),
        ...(item.sourceMode ? { sourceMode: item.sourceMode } : {}),
      };
      if (depth <= MAX_FORWARD_DEPTH) {
        for (const image of item.images) {
          next.images.push(await this.aliasForwardImage(connection, input, sourceConversationId, image.id, media));
        }
      }
      if (item.nested) next.nested = await this.cloneForwardNode(item.nested, depth + 1, sourceConversationId, input, connection, media, budget);
      items.push(next);
    }
    return { title: node.title, items, ...(node.avatars ? { avatars: { ...node.avatars } } : {}) };
  }

  private forwardCard(groupId: string, title: string, depth: number, items: ReadonlyArray<{ name: string; text: string }>): ForwardGroup {
    return { group_id: groupId, title, depth, total: items.length, preview: forwardCardPreview(items) };
  }

  async forward(input: ForwardInput): Promise<ForwardResult> {
    if (!this.extensionReady) throw new Error('message_upgrade_pending');
    if (input.mode !== 'single' && input.mode !== 'group') throw new Error('invalid_selection');
    if (!Array.isArray(input.seqs) || !input.seqs.length || input.seqs.length > MAX_FORWARD_MESSAGES
      || input.seqs.some((seq, index) => !Number.isSafeInteger(seq) || seq < 1 || (index > 0 && seq <= input.seqs[index - 1]!))) {
      throw new Error('invalid_selection');
    }
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      await lockCloud(connection, input.senderAccountId);
      const conversationIds = [...new Set([input.conversationId, input.sourceConversationId])].sort();
      for (const conversationId of conversationIds) {
        await this.lockConversation(connection, { conversationId, senderAccountId: input.senderAccountId });
      }
      if (!await this.hasAcceptedPeer(connection, input.senderAccountId, input.conversationId, true)) throw new Error('not_friends');
      const batchKey = createHash('sha256').update(JSON.stringify([
        input.senderDeviceId, input.clientMsgId, input.conversationId, input.sourceConversationId, input.seqs, input.mode, input.includeSource,
      ])).digest('hex');
      const [existingRows] = await connection.execute(
        'SELECT ' + this.selectedMessageColumns + ' FROM messages m WHERE m.sender_device_id = UUID_TO_BIN(?) AND m.forward_batch_id = ? ORDER BY m.seq',
        [input.senderDeviceId, batchKey],
      );
      const previous = (existingRows as Record<string, any>[]).map(row => this.mapStored(row));
      if (previous.length) {
        await connection.commit();
        return { messages: previous, duplicate: true };
      }
      if(input.proof && input.proof.device!==input.senderDeviceId)throw Error('invalid_forward');
      const inherited=await this.plugins.authorizeOperation(connection,input.senderAccountId,{
        type:'message.forward',conversation:input.sourceConversationId,seqs:input.seqs,
        target:input.conversationId,mode:input.mode,includeSource:input.includeSource,
      },input.proof,'invalid_forward');
      const [sourceRows] = await connection.execute(
        'SELECT ' + this.selectedMessageColumns + ' FROM messages m WHERE m.conversation_id = UUID_TO_BIN(?) AND m.seq IN ('
        + input.seqs.map(() => '?').join(',') + ') AND NOT EXISTS (SELECT 1 FROM message_visibility mv '
        + 'WHERE mv.conversation_id=m.conversation_id AND mv.seq=m.seq AND mv.account_id=UUID_TO_BIN(?) AND mv.deleted_at IS NOT NULL FOR SHARE) FOR SHARE',
        [input.sourceConversationId, ...input.seqs, input.senderAccountId],
      );
      const bySeq = new Map((sourceRows as Record<string, any>[]).map(row => [Number(row.seq), row]));
      const ordered = input.seqs.map(seq => bySeq.get(seq));
      for (const row of ordered) {
        if (!row || row.system_kind || row.recalled_at
          || (row.audience_account_id && row.audience_account_id !== input.senderAccountId)
          || !isForwardable(this.readContent(row))) throw new Error('invalid_forward');
      }
      const senderIds = [...new Set(ordered.map(row => row!.sender_account_id as string))];
      const [userRows] = await connection.execute(
        'SELECT BIN_TO_UUID(account_id) AS id, username, nickname, avatar_base64, forward_privacy FROM users WHERE account_id IN ('
        + senderIds.map(() => 'UUID_TO_BIN(?)').join(',') + ')',
        senderIds,
      );
      const userRecords = userRows as Array<{ id: string; username: string; nickname: string; avatar_base64: string | null; forward_privacy: number }>;
      const names = new Map(userRecords
        .map(user => [user.id, user.nickname || user.username]));
      const usernames = new Map(userRecords.map(user => [user.id, user.username]));
      const avatars = new Map(userRecords.map(user => [user.id,
        user.avatar_base64 && user.avatar_base64.length <= 48 * 1024 ? user.avatar_base64 : null]));
      // 来源资料策略属于被转发消息的发送者本人，而不是发起这次转发的账号。
      const forwardPrivacy = new Map(userRecords.map(user => [user.id, Boolean(user.forward_privacy)]));
      // 标题展示记录里出现的会话参与者，而不是接收这条记录的会话对象。
      const [memberRows] = await connection.execute(
        'SELECT u.username, u.nickname FROM conversation_members cm JOIN users u ON u.account_id = cm.account_id WHERE cm.conversation_id = UUID_TO_BIN(?) ORDER BY (cm.account_id = UUID_TO_BIN(?)) ASC, u.username ASC',
        [input.sourceConversationId, input.senderAccountId],
      );
      const participantNames = [...new Set((memberRows as Array<{ username: string; nickname: string }>)
        .map(row => row.nickname || row.username).filter(Boolean))];
      const title = participantNames.length ? participantNames.join(' 与 ') : '聊天记录';
      const makeSource = (row: Record<string, any>) => ({
        seq: Number(row.seq), senderAccountId: row.sender_account_id as string,
        senderUsername: usernames.get(row.sender_account_id),
        senderName: names.get(row.sender_account_id) ?? row.sender_account_id,
        senderAvatar: avatars.get(row.sender_account_id) ?? null,
        at: Number(row.created_at_ms), content: this.readContent(row),
      });
      const pending: Array<{ content: MessageContent; group?: { id: string; node: StoredGroupNode }; media: ReturnType<MySqlChatStore['newForwardMedia']> }> = [];
      if (input.mode === 'group') {
        const media = this.newForwardMedia();
        const budget = { bytes: 0 };
        const items: StoredGroupItem[] = [];
        const avatarBySender: Record<string, string | null> = {};
        for (const row of ordered) {
          const source = makeSource(row!);
          if (!(source.senderName in avatarBySender)) avatarBySender[source.senderName] = source.senderAvatar ?? null;
          const item: StoredGroupItem = { name: source.senderName, text: '', at: source.at, images: [] };
          if (source.senderUsername) item.accountUsername = source.senderUsername;
          item.sourceMode = forwardPrivacy.get(source.senderAccountId) === false ? 'live' : 'snapshot';
          if (item.sourceMode === 'live') {
            item.accountId = source.senderAccountId;
          }
          if (source.content.forward_group) {
            const node = await this.loadForwardNode(connection, input.sourceConversationId, source.content.forward_group.group_id);
            if (!node) throw new Error('invalid_forward');
            item.text = '聊天记录';
            item.nested = await this.cloneForwardNode(node, 2, input.sourceConversationId, input, connection, media, budget);
          } else {
            item.text = forwardItemText(source.content);
            const placements = placedImages(source.content);
            if (placements.some(entry => entry.attachment.lottie)) item.offsets = placements.map(entry => entry.offset);
            for (const entry of placements) {
              item.images.push(await this.aliasForwardImage(connection, input, input.sourceConversationId, entry.attachment.id, media));
            }
          }
          budget.bytes += Buffer.byteLength(item.text, 'utf8');
          if (budget.bytes > MAX_FORWARD_GROUP_TEXT) throw new Error('invalid_forward');
          items.push(item);
        }
        if (items.length > MAX_FORWARD_GROUP_ITEMS) throw new Error('invalid_forward');
        const rootId = randomUUID();
        const card = this.forwardCard(rootId, title, 1, items.map(item => ({ name: item.name, text: item.text })));
        pending.push({ content: { text: '', forward_group: card }, group: { id: rootId, node: { title, items, avatars: avatarBySender } }, media });
      } else {
        for (const row of ordered) {
          const source = makeSource(row!);
          const media = this.newForwardMedia();
          const reveal = forwardPrivacy.get(source.senderAccountId) === false;
          if (source.content.forward_group) {
            const node = await this.loadForwardNode(connection, input.sourceConversationId, source.content.forward_group.group_id);
            if (!node) throw new Error('invalid_forward');
            const budget = { bytes: 0 };
            const cloned = await this.cloneForwardNode(node, 1, input.sourceConversationId, input, connection, media, budget);
            const rootId = randomUUID();
            const card = this.forwardCard(rootId, cloned.title, 1, cloned.items.map(item => ({ name: item.name, text: item.text })));
            const content: MessageContent = {
              text: '', forward_group: card,
              ...(input.includeSource
                ? { forward_source: buildForwardSource({ ...source, conversationId: input.sourceConversationId }, reveal) }
                : {}),
            };
            pending.push({ content, group: { id: rootId, node: cloned }, media });
          } else {
            const content = buildForwardContent({ ...source, conversationId: input.sourceConversationId }, reveal,
              { includeSource: input.includeSource });
            if (content.inline_media) {
              const mapped: NonNullable<MessageContent['inline_media']> = [];
              for (const entry of content.inline_media) {
                mapped.push({ offset: entry.offset, attachment: await this.aliasForwardImage(connection, input, input.sourceConversationId, entry.attachment.id, media) });
              }
              content.inline_media = mapped;
            }
            pending.push({ content, media });
          }
        }
      }
      const mediaIds = [...new Set(pending.flatMap(item => item.media.created))];
      if (mediaIds.length) await enforceCapacity(connection, input.senderAccountId, mediaIds);
      const created: StoredMessage[] = [];
      for (const [index, item] of pending.entries()) {
        const clientMsgId = index === 0 ? input.clientMsgId : createHash('sha256').update(input.clientMsgId + ':' + index).digest('hex');
        const stored = await this.insertMessage(connection, {
          conversationId: input.conversationId, senderAccountId: input.senderAccountId,
          senderDeviceId: input.senderDeviceId, clientMsgId, chatType: 'cloud',
          body: item.content.text, forwardBatchId: batchKey, now: input.now,
        }, item.content, undefined, undefined, inheritedProviders(inherited,input.mode==='group'?undefined:input.seqs[index]));
        for (const mediaId of item.media.created) {
          await connection.execute(
            'UPDATE media_objects SET message_seq = ? WHERE media_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) AND message_seq IS NULL',
            [stored.seq, mediaId, input.senderAccountId],
          );
        }
        if (item.group) {
          await this.search.index(connection, input.conversationId, stored.seq, '', item.group.node);
          const body = seal(this.bodyKey, Buffer.from(JSON.stringify(item.group.node), 'utf8'));
          await connection.execute(
            'INSERT INTO forward_groups (group_id, conversation_id, seq, owner_id, body_ciphertext, key_version, created_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?, UUID_TO_BIN(?), ?, 1, FROM_UNIXTIME(? / 1000))',
            [item.group.id, input.conversationId, stored.seq, input.senderAccountId, body, input.now],
          );
        }
        created.push(stored);
      }
      if (this.options.available.activity) {
        const mediaCount = pending.filter(item => item.media.created.length > 0).length;
        await recordDelta(connection, input.senderAccountId, input.now, {
          text_count: created.length - mediaCount, media_count: mediaCount, attachments: mediaIds.length,
        });
      }
      await connection.commit();
      if (created.length) this.observeActivity(input.senderAccountId, 'send');
      return { messages: created, duplicate: false };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if(error instanceof OperationDenied)await error.record(connection);
      if ((error as { code?: string } | null)?.code === 'ER_DUP_ENTRY') throw new Error('duplicate_conflict');
      throw error;
    } finally {
      connection.release();
    }
  }

  private async lockConversation(connection: PoolConnection, input: Pick<AppendInput, 'conversationId' | 'senderAccountId'>): Promise<void> {
    const [rows] = await connection.execute(
      'SELECT c.chat_type FROM conversations c JOIN conversation_members m ON m.conversation_id = c.conversation_id WHERE c.conversation_id = UUID_TO_BIN(?) AND m.account_id = UUID_TO_BIN(?) FOR UPDATE',
      [input.conversationId, input.senderAccountId],
    );
    const row = (rows as Array<{ chat_type: string }>)[0];
    if (!row) throw new Error('not_a_member');
    if (row.chat_type !== 'cloud') throw new Error('secret_unsupported');
  }

  private async findBySequence(executor: Pick<Pool, 'execute'>, conversationId: string, seq: number) {
    const [rows] = await executor.execute(
      `SELECT ${this.selectedMessageColumns} FROM messages m WHERE m.conversation_id = UUID_TO_BIN(?) AND m.seq = ?`,
      [conversationId, seq],
    );
    return (rows as Record<string, any>[])[0];
  }

  private async insertMessage(connection: PoolConnection, input: AppendInput, content: MessageContent, audienceAccountId?: string, anchorSeq?: number, inherited?: readonly string[]): Promise<StoredMessage> {
    const [seqRows] = await connection.execute(
      'UPDATE conversations SET seq = LAST_INSERT_ID(seq + 1) WHERE conversation_id = UUID_TO_BIN(?)', [input.conversationId],
    );
    if ((seqRows as { affectedRows: number }).affectedRows !== 1) throw new Error('conversation_missing');
    const [nextRows] = await connection.query('SELECT LAST_INSERT_ID() AS next_seq');
    const seq = Number((nextRows as Array<{ next_seq: number }>)[0]!.next_seq);
    const messageId = randomUUID();
    if (!content.system && input.chatType === 'cloud') {
      content = await this.plugins.beforeSend(connection, input.conversationId, input.senderAccountId, content);
    }
    const rich = Boolean(placedImages(content).length || content.reply_to || content.system || content.forward_group || content.forward_source);
    const body = seal(this.bodyKey, Buffer.from(rich ? JSON.stringify(content) : content.text, 'utf8'));
    // 锚点列可以晚于其他扩展列补齐：缺列时只让系统消息退回自己的序号，不让整条发送失败。
    const anchored = rich && anchorSeq !== undefined && this.anchorReady;
    const extraColumns: string[] = [];
    const extraValues: string[] = [];
    const extraParams: Array<string | number | null> = [];
    if (rich) {
      extraColumns.push('content_format', 'system_kind', 'reply_seq', 'audience_account_id');
      extraValues.push('1', '?', '?', 'UUID_TO_BIN(?)');
      extraParams.push(content.system?.kind ?? null, content.reply_to?.reply_to_msg_id ?? null, audienceAccountId ?? null);
    }
    if (anchored) {
      extraColumns.push('anchor_seq');
      extraValues.push('?');
      extraParams.push(anchorSeq);
    }
    if (this.search.ready) {
      extraColumns.push('search_indexed');
      extraValues.push('TRUE');
    }
    if (input.forwardBatchId) {
      extraColumns.push('forward_batch_id');
      extraValues.push('?');
      extraParams.push(input.forwardBatchId);
    }
    await connection.execute(
      'INSERT INTO messages (conversation_id, seq, message_id, sender_account_id, sender_device_id, client_msg_id, chat_type, body_ciphertext, key_version, created_at'
        + extraColumns.map(column => ', ' + column).join('') + ') VALUES (UUID_TO_BIN(?), ?, UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, 1, FROM_UNIXTIME(? / 1000)'
        + extraValues.map(value => ', ' + value).join('') + ')',
      [input.conversationId, seq, messageId, input.senderAccountId, input.senderDeviceId, input.clientMsgId, input.chatType,
        body, input.now, ...extraParams],
    );
    await this.plugins.onInsert(connection,input.conversationId,seq,input.senderAccountId,content,messageId,inherited);
    if (!content.system && !content.forward_group && input.chatType === 'cloud') {
      await this.search.index(connection, input.conversationId, seq, content.text);
    }
    await connection.execute(
      'INSERT INTO message_deliveries (device_id, conversation_id, seq) SELECT d.device_id, m.conversation_id, ? FROM conversation_members m JOIN devices d ON d.account_id = m.account_id WHERE m.conversation_id = UUID_TO_BIN(?) AND d.revoked_at IS NULL AND (? IS NULL OR m.account_id = UUID_TO_BIN(?))',
      [seq, input.conversationId, audienceAccountId ?? null, audienceAccountId ?? null],
    );
    return {
      conversation_id: input.conversationId, server_msg_id: messageId, seq,
      sender_account_id: input.senderAccountId, sender_device_id: input.senderDeviceId,
      chat_type: input.chatType, body: content.text, content, created_at: input.now,
      ...(audienceAccountId ? { audienceAccountId } : {}),
      ...(anchored ? { anchorSeq } : {}),
    };
  }

  private async findByClientId(executor: Pick<Pool, 'execute'>, deviceId: string, clientMsgId: string) {
    const [rows] = await executor.execute(
      `SELECT ${this.selectedMessageColumns} FROM messages m WHERE m.sender_device_id = UUID_TO_BIN(?) AND m.client_msg_id = ? LIMIT 1`,
      [deviceId, clientMsgId],
    );
    return (rows as Record<string, any>[])[0];
  }

  private readContent(row: Record<string, any>): MessageContent {
    const text = open(this.bodyKey, Buffer.from(row.body_ciphertext)).toString('utf8');
    return Number(row.content_format) === 1 ? JSON.parse(text) as MessageContent : { text };
  }

  private mapStored(row: Record<string, any>): StoredMessage {
    const content = row.recalled_at ? { text: '', is_recalled: true }
      : projectReply(this.readContent(row), Boolean(row.reply_recalled_at));
    return {
      conversation_id: row.conversation_id, server_msg_id: row.message_id, client_msg_id: row.client_msg_id, seq: Number(row.seq),
      sender_account_id: row.sender_account_id, sender_device_id: row.sender_device_id,
      chat_type: row.chat_type, body: content.text, content,
      ...(row.audience_account_id ? { audienceAccountId: row.audience_account_id } : {}),
      ...(row.anchor_seq === null || row.anchor_seq === undefined ? {} : { anchorSeq: Number(row.anchor_seq) }),
      created_at: Number(row.created_at_ms),
    };
  }

  async history(conversationId: string, query: HistoryQuery): Promise<StoredMessage[]> {
    const limit = Math.min(Math.max(query.limit, 1), 500);
    const viewer = this.extensionReady && query.viewerId;
    const visibility = viewer
      ? " AND (m.audience_account_id IS NULL OR m.audience_account_id = UUID_TO_BIN(?)) AND NOT EXISTS (SELECT 1 FROM message_visibility mv WHERE mv.account_id = UUID_TO_BIN(?) AND mv.conversation_id = m.conversation_id AND mv.seq = m.seq AND mv.deleted_at IS NOT NULL)"
      : '';
    if (query.order === 'descending') {
      const before = query.beforeSeq;
      const after = query.afterSeq;
      const [rows] = await this.business.execute(
        `SELECT ${this.selectedMessageColumns} FROM messages m WHERE m.conversation_id = UUID_TO_BIN(?)`
          + (before === undefined ? '' : ' AND m.seq < ?') + (after === undefined ? '' : ' AND m.seq > ?')
          + visibility + ' ORDER BY m.seq DESC LIMIT ?',
        [conversationId, ...(before === undefined ? [] : [before]), ...(after === undefined ? [] : [after]),
          ...(viewer ? [viewer, viewer] : []), limit],
      );
      return (rows as Record<string, any>[]).map((row) => this.mapStored(row)).reverse();
    }
    const [rows] = await this.business.execute(
      `SELECT ${this.selectedMessageColumns} FROM messages m
        WHERE m.conversation_id = UUID_TO_BIN(?) AND m.seq > ?${visibility}
        ORDER BY m.seq ASC LIMIT ?`,
      [conversationId, query.afterSeq ?? 0, ...(viewer ? [viewer, viewer] : []), limit],
    );
    return (rows as Record<string, any>[]).map((row) => this.mapStored(row));
  }

  private readFilters() {
    const deletedFilter = ' AND NOT EXISTS (SELECT 1 FROM message_visibility mv WHERE mv.account_id = me.account_id AND mv.conversation_id = msg.conversation_id AND mv.seq = msg.seq AND mv.deleted_at IS NOT NULL)';
    const visible = (this.extensionReady ? ' AND (msg.audience_account_id IS NULL OR msg.audience_account_id = me.account_id)' : '') + deletedFilter;
    const navigation = this.extensionReady && this.seenReady;
    const reply = navigation ? `msg.reply_seq IS NOT NULL
      AND EXISTS (SELECT 1 FROM messages src WHERE src.conversation_id=msg.conversation_id
        AND src.seq=msg.reply_seq AND src.sender_account_id=me.account_id)
      ${this.plugins.ready ? 'AND NOT EXISTS (SELECT 1 FROM plugin_guards g WHERE g.account_id=me.account_id AND g.conversation_id=msg.conversation_id AND g.seq=msg.seq)' : ''}` : 'FALSE';
    return { visible, reply };
  }

  async readingPage(accountId: string, conversationId: string, first: number, last: number, page: number[]) {
    const before = page[0]!;
    const { visible, reply } = this.readFilters();
    // Group the prefix into one row. Only server-selected history positions get individual entries.
    const [rows] = await this.business.execute(
      `SELECT IF(msg.seq < ?, 0, msg.seq) AS position_id, COUNT(*) AS total,
              MAX(IF(${reply}, msg.seq, 0)) AS latest_reply
         FROM conversation_members me JOIN messages msg ON msg.conversation_id=me.conversation_id
        WHERE me.account_id=UUID_TO_BIN(?) AND me.conversation_id=UUID_TO_BIN(?)
          AND msg.seq BETWEEN ? AND ? AND msg.sender_account_id<>me.account_id
          AND (msg.seq < ? OR msg.seq IN (${page.map(() => '?').join(',')}))
          ${this.extensionReady ? 'AND msg.system_kind IS NULL AND msg.recalled_at IS NULL' : ''}${visible}
          ${this.seenReady ? 'AND NOT EXISTS (SELECT 1 FROM message_seen s WHERE s.account_id=me.account_id AND s.conversation_id=msg.conversation_id AND s.seq=msg.seq)' : ''}
        GROUP BY position_id ORDER BY position_id`,
      [before, accountId, conversationId, first, last, before, ...page]);
    const result = { first, last, before, count: 0, reply: 0, incoming: [] as number[], replies: [] as number[] };
    for (const row of rows as {position_id:number;total:number;latest_reply:number}[]) {
      const seq = Number(row.position_id);
      if (!seq) {
        result.count = Number(row.total);
        result.reply = Number(row.latest_reply);
      } else {
        result.incoming.push(seq);
        if (Number(row.latest_reply)) result.replies.push(seq);
      }
    }
    return result;
  }

  async conversationFor(accountId: string, conversationId: string, pivot = 0): Promise<StoredConversationState | null> {
    const { visible, reply } = this.readFilters();
    const last = (expression: string) => '(SELECT ' + expression + ' FROM messages msg WHERE msg.conversation_id = c.conversation_id' + visible + ' ORDER BY msg.seq DESC LIMIT 1)';
    const currentSeq = this.extensionReady ? 'COALESCE(' + last('msg.seq') + ', 0)' : 'c.seq';
    const navigation = this.extensionReady && this.seenReady;
    const stats = navigation ? `JSON_OBJECT('total',COUNT(*),'first',COALESCE(MIN(msg.seq),0),'last',COALESCE(MAX(msg.seq),0),
      'reply',MAX(IF(${reply},msg.seq,0)), 'above',COUNT(IF(msg.seq < ?,1,NULL)),
      'above_reply',MAX(IF(msg.seq < ? AND ${reply},msg.seq,0)))` : 'COUNT(*)';
    const [rows] = await this.business.execute(
      `SELECT ${currentSeq} AS seq, BIN_TO_UUID(p.account_id) AS peer_id, p.username, p.nickname, p.avatar_base64, p.shares_presence,
              f.status AS friend_status,
              (SELECT ${stats} FROM messages msg
               WHERE msg.conversation_id = c.conversation_id AND msg.sender_account_id <> me.account_id
                 ${this.extensionReady ? 'AND msg.system_kind IS NULL AND msg.recalled_at IS NULL' : ''}${visible}
                 AND msg.seq > COALESCE(r.last_seq, 0)
                 ${navigation ? 'AND NOT EXISTS (SELECT 1 FROM message_seen s WHERE s.account_id=me.account_id AND s.conversation_id=msg.conversation_id AND s.seq=msg.seq)' : ''}) AS unread,
              ${last('UNIX_TIMESTAMP(msg.created_at) * 1000')} AS last_at,
              ${last('msg.body_ciphertext')} AS last_body,
              ${this.extensionReady ? `${last('msg.content_format')} AS last_format, ${last('msg.recalled_at')} AS last_recalled,` : ''}
              ${last('BIN_TO_UUID(msg.sender_account_id)')} AS last_sender
         FROM conversations c
         JOIN conversation_members me ON me.conversation_id = c.conversation_id AND me.account_id = UUID_TO_BIN(?)
         LEFT JOIN conversation_reads r ON r.conversation_id = me.conversation_id AND r.account_id = me.account_id
         JOIN conversation_members pm ON pm.conversation_id = c.conversation_id AND pm.account_id <> UUID_TO_BIN(?)
         JOIN users p ON p.account_id = pm.account_id
         LEFT JOIN friends f ON f.account_id = UUID_TO_BIN(?) AND f.friend_id = p.account_id
        WHERE c.conversation_id = UUID_TO_BIN(?) LIMIT 1`,
      [...(navigation ? [pivot, pivot] : []), accountId, accountId, accountId, conversationId],
    );
    const row = (rows as Record<string, any>[])[0];
    if (!row?.peer_id) return null;
    const counts = navigation ? (typeof row.unread === 'string' ? JSON.parse(row.unread) : row.unread) : undefined;
    let preview = null as StoredConversationState['last_message'];
    const protectedLast = row.last_recalled ? undefined
      : await this.plugins.guardOwner(this.business,accountId,conversationId,[Number(row.seq)]);
    if (row.last_body) {
      try {
        const original = !row.last_recalled && !protectedLast
          ? this.readContent({ body_ciphertext: row.last_body, content_format: row.last_format }) : undefined;
        const text = row.last_recalled ? messageSummary({ text: '', is_recalled: true })
          : original ? messageSummary(original) : '';
        preview = {
          ...(original ? summaryCovers(original) : {}),
          ...(protectedLast ? { protected_by: protectedLast } : {}),
          ...(counts ? { navigation: { pivot, first: Number(counts.first), last: Number(counts.last),
            reply: Number(counts.reply), above: Number(counts.above), above_reply: Number(counts.above_reply) } } : {}),
          seq: Number(row.seq), text: text.length > PREVIEW_LIMIT ? text.slice(0, PREVIEW_LIMIT) + '…' : text,
          at: Number(row.last_at ?? 0), sender_account_id: row.last_sender,
        };
      } catch {
        preview = null;
      }
    }
    return {
      conversation_id: conversationId, peer_account_id: row.peer_id,
      peer_username: row.username, peer_nickname: row.nickname || row.username,
      peer_avatar: row.avatar_base64 ?? null,
      last_seq: Number(row.seq), last_message_at: Number(row.last_at ?? 0), last_message: preview,
      unread: Number(counts?.total ?? row.unread ?? 0), is_friend: row.friend_status === 'accepted', presence: 'unknown',
    };
  }

  async listConversations(accountId: string): Promise<StoredConversationState[]> {
    const { visible } = this.readFilters();
    const [rows] = await this.business.execute(
      `SELECT BIN_TO_UUID(me.conversation_id) AS conversation_id
         FROM conversation_members me JOIN conversations c ON c.conversation_id = me.conversation_id
        WHERE me.account_id = UUID_TO_BIN(?)
        ORDER BY COALESCE((SELECT msg.created_at FROM messages msg
          WHERE msg.conversation_id=me.conversation_id${visible} ORDER BY msg.seq DESC LIMIT 1),
          c.created_at) DESC, me.conversation_id LIMIT ` + MAX_LISTED_CONVERSATIONS,
      [accountId],
    );
    const out: StoredConversationState[] = [];
    for (const row of rows as Array<{ conversation_id: string }>) {
      const state = await this.conversationFor(accountId, row.conversation_id);
      if (state) out.push(state);
    }
    return out.sort((a, b) => b.last_message_at - a.last_message_at);
  }

  async markRead(accountId: string, conversationId: string, seq: number): Promise<StoredConversationState> {
    // A read cursor can never pass the conversation's own sequence. Without the clamp a
    // client that reports a synthetic sequence (Number.MAX_SAFE_INTEGER for an optimistic
    // row) poisons the cursor and every later message counts as already read.
    await this.business.execute(
      'INSERT INTO conversation_reads (account_id, conversation_id, last_seq) SELECT UUID_TO_BIN(?), UUID_TO_BIN(?), LEAST(?, c.seq) FROM conversations c JOIN conversation_members m ON m.conversation_id = c.conversation_id AND m.account_id = UUID_TO_BIN(?) WHERE c.conversation_id = UUID_TO_BIN(?) ON DUPLICATE KEY UPDATE last_seq = GREATEST(last_seq, VALUES(last_seq))',
      [accountId, conversationId, seq, accountId, conversationId],
    );
    if (this.seenReady) await this.business.execute(
      'DELETE FROM message_seen WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) AND seq<=?',
      [accountId, conversationId, seq],
    );
    const state = await this.conversationFor(accountId, conversationId);
    if (!state) throw new Error('conversation_missing');
    return state;
  }

  /** Repairs cursors written before the clamp existed; returns the number of rows fixed. */
  async repairReadCursors(): Promise<number> {
    const [result] = await this.business.execute(
      'UPDATE conversation_reads r JOIN conversations c ON c.conversation_id = r.conversation_id SET r.last_seq = c.seq WHERE r.last_seq > c.seq',
    );
    return (result as { affectedRows?: number }).affectedRows ?? 0;
  }

  onActivity?: (account: string, event: 'send' | 'read') => void;
  private observeActivity(account: string, event: 'send' | 'read') {
    try { this.onActivity?.(account,event); }
    catch { /* A committed action must never be reported as failed by an observer. */ }
  }

  /** Serialize readers on the account cursor. Only a contiguous prefix can replace individual receipts. */
  async markVisible(accountId: string, conversationId: string, pivot: number, visible: number[]) {
    if (!this.seenReady || !this.extensionReady) return null;
    if (!visible.length) return this.conversationFor(accountId, conversationId, pivot);
    const connection = await this.business.getConnection();
    const pair = [accountId, conversationId];
    try {
      await connection.beginTransaction();
      const [members] = await connection.execute(
        'SELECT 1 FROM conversation_members WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) FOR UPDATE', pair);
      if (!(members as unknown[]).length) { await connection.rollback(); return null; }
      const [cursors] = await connection.execute(
        'SELECT last_seq FROM conversation_reads WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) FOR UPDATE', pair);
      const floor = Number((cursors as {last_seq:number}[])[0]?.last_seq ?? 0);
      const ids = visible.filter(seq => seq > floor);
      let newlySeen = 0;
      if (ids.length) {
        const incoming = `m.conversation_id=UUID_TO_BIN(?) AND m.seq>? AND m.sender_account_id<>UUID_TO_BIN(?)
          AND m.system_kind IS NULL AND m.recalled_at IS NULL AND (m.audience_account_id IS NULL OR m.audience_account_id=UUID_TO_BIN(?))`;
        const params = [conversationId, floor, accountId, accountId];
        const [receipt] = await connection.execute(`INSERT INTO message_seen(account_id,conversation_id,seq)
          SELECT UUID_TO_BIN(?),m.conversation_id,m.seq FROM messages m
          LEFT JOIN message_seen seen_before ON seen_before.conversation_id=m.conversation_id AND seen_before.seq=m.seq
            AND seen_before.account_id=UUID_TO_BIN(?)
          WHERE seen_before.seq IS NULL AND ${incoming}
            AND m.seq IN (${ids.map(() => '?').join(',')})
            AND NOT EXISTS (SELECT 1 FROM message_visibility v WHERE v.account_id=UUID_TO_BIN(?)
              AND v.conversation_id=m.conversation_id AND v.seq=m.seq AND v.deleted_at IS NOT NULL)
          ON DUPLICATE KEY UPDATE seq=message_seen.seq`, [accountId, accountId, ...params, ...ids, accountId]);
        newlySeen = (receipt as {affectedRows:number}).affectedRows;
        const [gaps] = await connection.execute(`SELECT m.seq FROM messages m WHERE ${incoming}
          AND NOT EXISTS (SELECT 1 FROM message_seen s WHERE s.account_id=UUID_TO_BIN(?) AND s.conversation_id=m.conversation_id AND s.seq=m.seq)
          ORDER BY m.seq LIMIT 1`, [...params, accountId]);
        const gap = (gaps as {seq:number}[])[0];
        const [ends] = await connection.execute(`SELECT MAX(seq) AS last_seq FROM message_seen
          WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?)${gap ? ' AND seq<?' : ''}`,
          gap ? [...pair, gap.seq] : pair);
        const end = Number((ends as {last_seq:number}[])[0]?.last_seq);
        if (end > floor) {
          await connection.execute(`INSERT INTO conversation_reads(account_id,conversation_id,last_seq) VALUES(UUID_TO_BIN(?),UUID_TO_BIN(?),?)
            ON DUPLICATE KEY UPDATE last_seq=GREATEST(last_seq,VALUES(last_seq))`, [...pair, end]);
          await connection.execute('DELETE FROM message_seen WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) AND seq<=?', [...pair, end]);
        }
      }
      if (this.options.available.activity && newlySeen) await recordDelta(connection, accountId, Date.now(), { read_count: newlySeen }, conversationId);
      await connection.commit();
      if (newlySeen) this.observeActivity(accountId, 'read');
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
    return this.conversationFor(accountId, conversationId, pivot);
  }

  async deliveryBacklog(deviceId: string, limit: number, afterConversation?: string) {
    if (!afterConversation) {
      const [probe] = await this.business.execute(
        'SELECT 1 FROM message_deliveries WHERE device_id=UUID_TO_BIN(?) AND delivered_at IS NULL LIMIT 1 OFFSET ?',
        [deviceId, limit]);
      if (!(probe as unknown[]).length) return [];
    }
    const [rows] = await this.business.execute(`SELECT BIN_TO_UUID(conversation_id) AS conversation_id, MAX(seq) AS bound
      FROM message_deliveries d WHERE device_id=UUID_TO_BIN(?) AND delivered_at IS NULL
      ${afterConversation ? 'AND d.conversation_id > UUID_TO_BIN(?)' : ''}
      GROUP BY d.conversation_id ORDER BY d.conversation_id LIMIT 201`, afterConversation ? [deviceId, afterConversation] : [deviceId]);
    return (rows as {conversation_id:string; bound:number}[]).map(row => ({conversation_id:row.conversation_id, through:Number(row.bound)}));
  }

  async acceptBacklog(deviceId: string, heads: { conversation_id: string; through: number }[]) {
    for (const {conversation_id, through} of heads) {
      for (;;) {
        const [result] = await this.business.execute(`DELETE FROM message_deliveries
          WHERE device_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) AND seq<=? AND delivered_at IS NULL LIMIT 1000`,
          [deviceId, conversation_id, through]);
        if ((result as {affectedRows:number}).affectedRows < 1000) break;
      }
    }
  }

  async confirmDelivery(deviceId: string, messageIds: readonly string[]): Promise<void> {
    if (messageIds.length === 0) return;
    const placeholders = messageIds.map(() => 'UUID_TO_BIN(?)').join(', ');
    await this.business.execute(
      'DELETE d FROM message_deliveries d JOIN messages m ON m.conversation_id = d.conversation_id AND m.seq = d.seq WHERE d.device_id = UUID_TO_BIN(?) AND m.message_id IN (' + placeholders + ')',
      [deviceId, ...messageIds],
    );
  }

  async drain(deviceId: string, cursor: number, limit: number): Promise<StoredMessage[]> {
    const [rows] = await this.business.execute(
      `SELECT ${this.selectedMessageColumns} FROM message_deliveries d
         JOIN messages m ON m.conversation_id = d.conversation_id AND m.seq = d.seq
        WHERE d.device_id = UUID_TO_BIN(?) AND d.delivered_at IS NULL AND m.seq > ?
        ORDER BY m.seq ASC LIMIT ?`,
      [deviceId, cursor, limit],
    );
    return (rows as Record<string, any>[]).map((row) => this.mapStored(row));
  }

  async isFriend(accountId: string, conversationId: string): Promise<boolean> {
    return this.hasAcceptedPeer(this.business, accountId, conversationId);
  }

  private async hasAcceptedPeer(connection: Pick<Pool, 'execute'>, accountId: string, conversationId: string, lock = false): Promise<boolean> {
    const [rows] = await connection.execute(
      "SELECT 1 FROM conversation_members me JOIN conversations c ON c.conversation_id = me.conversation_id " +
      "JOIN conversation_members peer ON peer.conversation_id = me.conversation_id AND peer.account_id <> me.account_id " +
      "JOIN friends f ON f.account_id = me.account_id AND f.friend_id = peer.account_id " +
      "WHERE me.conversation_id = UUID_TO_BIN(?) AND me.account_id = UUID_TO_BIN(?) AND c.chat_type = 'cloud' AND f.status = 'accepted' LIMIT 1" +
      (lock ? ' FOR SHARE OF f' : ''), [conversationId, accountId],
    );
    return (rows as unknown[]).length !== 0;
  }

  async sealForDevice(deviceId: string, plaintext: Buffer): Promise<string> {
    const key = await this.deviceKey(deviceId);
    try { return this.sealWithDeviceKey(key, plaintext); }
    finally { key.fill(0); }
  }

  async projectedContent(message: StoredMessage, device: string) {
    return (await this.plugins.project([message],device))[0]!;
  }

  // 只对当前设备最终可见的投影求版本，不公开正文摘要。锁定、撤回及引用变化都必须换版本。
  historyTag(message: StoredMessage, device: string, value: ReturnType<typeof messageContent>) {
    return createHmac('sha256', this.bodyKey).update(JSON.stringify(['closechat.history.v1', device,
      message.conversation_id, message.seq, message.server_msg_id, message.sender_account_id,
      message.created_at, message.anchorSeq, value])).digest('base64url');
  }

  async sealHistoryForDevice(messages: readonly StoredMessage[], deviceId: string, known: ReadonlySet<string> | undefined, inlineStickers: boolean) {
    if (!messages.length) return [];
    const key = await this.deviceKey(deviceId);
    try {
      const values = await this.plugins.project(messages,deviceId);
      return messages.map((message,index) => {
        const value = projectMessageContent(values[index]!, inlineStickers);
        const tag = known && this.historyTag(message, deviceId, value);
        return {
          seq: message.seq, sender: message.sender_account_id, at: message.created_at,
          ...(message.anchorSeq === undefined ? {} : { anchor_seq: message.anchorSeq }),
          ...(tag ? {cache_tag:tag} : {}),
          ciphertext: tag && known?.has(tag) ? '' : this.sealWithDeviceKey(key, Buffer.from(JSON.stringify(value), 'utf8')),
        };
      });
    } finally { key.fill(0); }
  }

  private sealWithDeviceKey(key: Buffer, plaintext: Buffer): string {
    const timestamp = Math.floor(Date.now() / 1000);
    const header = { salt: 0n, sessionId: 0n, msgId: BigInt(timestamp) << 32n, seqNo: 0, timestamp };
    return sealMessage(key, encodePlaintext(header, plaintext), 'server-to-client').toString('base64');
  }

  async openFromDevice(deviceId: string, packet: Buffer): ReturnType<DeviceKeyStore['openFromDevice']> {
    const key = await this.deviceKey(deviceId);
    try { return decodePlaintext(openMessage(key, packet, 'client-to-server')); }
    finally { key.fill(0); }
  }

  private async deviceKey(deviceId: string): Promise<Buffer> {
    const [rows] = await this.keys.execute(
      'SELECT sealed_key FROM device_auth_keys WHERE device_id = UUID_TO_BIN(?) AND retired_at IS NULL ORDER BY key_version DESC LIMIT 1',
      [deviceId],
    );
    const row = (rows as Array<{ sealed_key: Buffer }>)[0];
    if (!row) throw new Error('device_unknown');
    return open(this.kek, row.sealed_key);
  }

  async isSessionActive(sessionId: string, accountId: string, deviceId: string): Promise<boolean> {
    const [rows] = await this.business.execute(
      'SELECT 1 AS active FROM chat_refresh_sessions s JOIN users u ON u.account_id = s.account_id JOIN devices d ON d.account_id = s.account_id AND d.device_id = s.device_id WHERE s.session_id = UUID_TO_BIN(?) AND s.account_id = UUID_TO_BIN(?) AND s.device_id = UUID_TO_BIN(?) AND s.revoked_at IS NULL AND s.expires_at > NOW(3) AND d.revoked_at IS NULL AND u.status = \'active\' AND '+currentDeviceLogin+' LIMIT 1',
      [sessionId, accountId, deviceId],
    );
    return (rows as unknown[]).length === 1;
  }

  async hasActiveAuthKey(deviceId: string): Promise<boolean> {
    const [rows] = await this.keys.execute(
      'SELECT 1 AS active FROM device_auth_keys WHERE device_id = UUID_TO_BIN(?) AND retired_at IS NULL LIMIT 1',
      [deviceId],
    );
    return (rows as unknown[]).length === 1;
  }

  /** Binds a login device, keeping the 10 newest active devices per account. */
  async ensureDevice(accountId: string, deviceId: string, label: string): Promise<boolean> {
    const conn = await this.business.getConnection();
    let retiredDevice: string | null = null;
    try {
      // The existing user row serializes device limits for this account. Locking the
      // empty index gap for a new UUID would deadlock unrelated first-time logins.
      // SET TRANSACTION applies only to the next transaction on this pooled connection.
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await conn.beginTransaction();
      const [users] = await conn.execute('SELECT 1 AS present FROM users WHERE account_id = UUID_TO_BIN(?) FOR UPDATE', [accountId]);
      if (!(users as unknown[]).length) { await conn.rollback(); return false; }
      const [existing] = await conn.execute(
        'SELECT account_id = UUID_TO_BIN(?) AS mine, revoked_at IS NOT NULL AS revoked FROM devices WHERE device_id = UUID_TO_BIN(?) FOR UPDATE',
        [accountId, deviceId],
      );
      const row = (existing as Array<{ mine: number | string; revoked: number | string }>)[0];
      if (row && !Number(row.mine)) { await conn.rollback(); return false; }
      if (row && !Number(row.revoked)) { await conn.commit(); return true; }
      const [countRows] = await conn.execute(
        'SELECT COUNT(*) AS total FROM devices WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
        [accountId],
      );
      if (Number((countRows as Array<{ total: number }>)[0]?.total ?? 0) >= 10) {
        const [idle] = await conn.execute(
          'SELECT BIN_TO_UUID(d.device_id) AS device_id FROM devices d ' +
          'WHERE d.account_id = UUID_TO_BIN(?) AND d.revoked_at IS NULL AND d.device_id <> UUID_TO_BIN(?) ' +
          'AND NOT EXISTS (SELECT 1 FROM chat_refresh_sessions s WHERE s.account_id = d.account_id AND s.device_id = d.device_id ' +
          'AND s.revoked_at IS NULL AND s.expires_at > NOW(3) AND ' + currentDeviceLogin + ') ' +
          'ORDER BY d.created_at ASC, d.device_id ASC LIMIT 1 FOR UPDATE',
          [accountId, deviceId],
        );
        let victim = (idle as Array<{ device_id: string }>)[0];
        if (!victim) {
          const [oldest] = await conn.execute(
            'SELECT BIN_TO_UUID(device_id) AS device_id FROM devices WHERE account_id = UUID_TO_BIN(?) AND revoked_at IS NULL ' +
            'AND device_id <> UUID_TO_BIN(?) ORDER BY created_at ASC, device_id ASC LIMIT 1 FOR UPDATE',
            [accountId, deviceId],
          );
          victim = (oldest as Array<{ device_id: string }>)[0];
        }
        if (!victim) throw new Error('device_limit_reached');
        await conn.execute(
          'UPDATE devices SET revoked_at = UTC_TIMESTAMP(3) WHERE account_id = UUID_TO_BIN(?) AND device_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
          [accountId, victim.device_id],
        );
        await conn.execute(
          'UPDATE chat_refresh_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE account_id = UUID_TO_BIN(?) AND device_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
          [accountId, victim.device_id],
        );
        retiredDevice = victim.device_id;
      }
      if (row) {
        await conn.execute(
          'UPDATE devices SET revoked_at = NULL, label = ?, created_at = UTC_TIMESTAMP(3) WHERE account_id = UUID_TO_BIN(?) AND device_id = UUID_TO_BIN(?)',
          [label.slice(0, 128), accountId, deviceId],
        );
      } else {
        await conn.execute(
          'INSERT INTO devices (device_id, account_id, label) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?)',
          [deviceId, accountId, label.slice(0, 128)],
        );
      }
      await conn.commit();
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally { conn.release(); }
    // Key material is a separate database: retire after the device row is committed; the
    // revoked device is already excluded from sessions and delivery even if this cleanup lags.
    if (retiredDevice) {
      await this.keys.execute(
        'UPDATE device_auth_keys SET retired_at = UTC_TIMESTAMP(3) WHERE device_id = UUID_TO_BIN(?) AND retired_at IS NULL',
        [retiredDevice],
      ).catch(() => undefined);
    }
    return true;
  }

  async saveDeviceKey(input: { accountId: string; deviceId: string; authKey: Buffer }): Promise<{ authKeyId: string }> {
    const authKeyId = createHash('sha256').update(input.authKey).digest().subarray(0, 8);
    const [owned] = await this.business.execute(
      'SELECT 1 AS present FROM devices WHERE device_id = UUID_TO_BIN(?) AND account_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [input.deviceId, input.accountId],
    );
    if (!(owned as unknown[]).length) throw new Error('device_unknown');
    await this.keys.execute(
      'INSERT INTO device_auth_keys (device_id, key_version, auth_key_id, sealed_key) VALUES (UUID_TO_BIN(?), 1, ?, ?) ON DUPLICATE KEY UPDATE auth_key_id = VALUES(auth_key_id), sealed_key = VALUES(sealed_key), retired_at = NULL',
      [input.deviceId, authKeyId, seal(this.kek, input.authKey)],
    );
    return { authKeyId: authKeyId.toString('hex') };
  }

  onPacksChanged?: (account: string) => Promise<void>;
  onReplay?:(account:string)=>Promise<void>;
  async createSession(input: Parameters<SessionPorts['createSession']>[0]): Promise<void> {
    const db=await this.business.getConnection();
    try {
      // Keep the user/device locks through revocation and insertion. An empty
      // refresh history must not gap-lock the next account's first session.
      await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await db.beginTransaction();
      const args=[input.accountId,input.deviceId];
      const [users]=await db.execute("SELECT 1 FROM users WHERE account_id=UUID_TO_BIN(?) AND status='active' FOR UPDATE",[input.accountId]);
      const [devices]=await db.execute('SELECT 1 FROM devices WHERE account_id=UUID_TO_BIN(?) AND device_id=UUID_TO_BIN(?) AND revoked_at IS NULL FOR UPDATE',args);
      if(!(users as unknown[]).length||!(devices as unknown[]).length)throw Error('device_unavailable');
      if(input.label)await db.execute('UPDATE devices SET label=? WHERE account_id=UUID_TO_BIN(?) AND device_id=UUID_TO_BIN(?)',[input.label,...args]);
      await db.execute('UPDATE chat_refresh_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE account_id=UUID_TO_BIN(?) AND device_id=UUID_TO_BIN(?) AND revoked_at IS NULL',args);
      await db.execute(
        `INSERT INTO chat_refresh_sessions (session_id,account_id,device_id,refresh_digest,expires_at,created_at,login_ip)
         SELECT UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),UNHEX(?),FROM_UNIXTIME(? / 1000),
           GREATEST(UTC_TIMESTAMP(3),COALESCE(MAX(created_at)+INTERVAL 1000 MICROSECOND,UTC_TIMESTAMP(3))),?
         FROM chat_refresh_sessions WHERE account_id=UUID_TO_BIN(?) AND device_id=UUID_TO_BIN(?)`,
        [input.sessionId,...args,input.refreshDigest,input.expiresAt,input.loginIp??null,...args]);
      await db.commit();
    }catch(error){await db.rollback();throw error;}
    finally{db.release();}
  }

  async rotateSession(input: { sessionId: string; presentedDigest: string; nextDigest: string; rotatedAt: number }): ReturnType<SessionPorts['rotateSession']> {
    const connection = await this.business.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT BIN_TO_UUID(s.account_id) AS account_id, BIN_TO_UUID(s.device_id) AS device_id, u.username, s.refresh_digest, s.revoked_at, UNIX_TIMESTAMP(s.expires_at) * 1000 AS expires_at_ms FROM chat_refresh_sessions s JOIN users u ON u.account_id = s.account_id JOIN devices d ON d.account_id=s.account_id AND d.device_id=s.device_id WHERE s.session_id = UUID_TO_BIN(?) AND d.revoked_at IS NULL AND u.status=\'active\' AND '+currentDeviceLogin+' FOR UPDATE',
        [input.sessionId],
      );
      const row = (rows as Record<string, any>[])[0];
      if (!row || row.revoked_at || !row.expires_at_ms || Number(row.expires_at_ms) <= input.rotatedAt) {
        await connection.rollback();
        return { status: 'missing' };
      }
      const stored = Buffer.from(row.refresh_digest as Buffer);
      const presented = Buffer.from(input.presentedDigest, 'hex');
      if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) {
        const [consumed] = await connection.execute(
          'SELECT UNIX_TIMESTAMP(consumed_at) * 1000 AS consumed_at_ms FROM chat_refresh_consumed WHERE session_id = UUID_TO_BIN(?) AND refresh_digest = ?',
          [input.sessionId, presented],
        );
        const consumedRows = consumed as Array<{ consumed_at_ms: number }>;
        if (!consumedRows.length) {
          await connection.rollback();
          return { status: 'missing' };
        }
        // Only the direct successor of the consumed token can be returned.
        const consumedAt = Number(consumedRows[0]!.consumed_at_ms);
        if (input.rotatedAt - consumedAt > refreshGraceMs) {
          await connection.execute('UPDATE chat_refresh_sessions SET revoked_at = NOW(3) WHERE session_id = UUID_TO_BIN(?)', [input.sessionId]);
          await connection.commit();
          return { status: 'reused',accountId:row.account_id };
        }
        if (!timingSafeEqual(stored,Buffer.from(input.nextDigest,'hex'))) {
          await connection.rollback();
          return {status:'missing'};
        }
        await connection.commit();
        return { status: 'rotated', accountId: row.account_id, deviceId: row.device_id, username: row.username };
      }
      await connection.execute(
        'INSERT INTO chat_refresh_consumed (session_id, refresh_digest, consumed_at) VALUES (UUID_TO_BIN(?), ?, FROM_UNIXTIME(? / 1000))',
        [input.sessionId, stored, input.rotatedAt],
      );
      await connection.execute(
        'UPDATE chat_refresh_sessions SET refresh_digest = UNHEX(?), rotated_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?)',
        [input.nextDigest, input.rotatedAt, input.sessionId],
      );
      await connection.commit();
      return { status: 'rotated', accountId: row.account_id, deviceId: row.device_id, username: row.username };
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  async revokeSession(sessionId: string, at: number): Promise<void> {
    await this.business.execute(
      'UPDATE chat_refresh_sessions SET revoked_at = FROM_UNIXTIME(? / 1000) WHERE session_id = UUID_TO_BIN(?) AND revoked_at IS NULL',
      [at, sessionId],
    );
  }
}
