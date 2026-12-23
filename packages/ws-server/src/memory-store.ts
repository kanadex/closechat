/*
 * Process-local implementation of the delivery contract, used for development and
 * for exercising the gateway without a database. Restarting it loses state by design.
 */
import { createHash, randomUUID } from 'node:crypto';
import { matchesRequestedImages, messageContent, requestedImages, type AppendInput, type AppendResult, type DeleteInput, type DeviceKeyStore, type ForwardInput, type ForwardResult, type HistoryQuery, type MessageStore, type RecallInput, type RestoreInput, type StoredMessage, type SystemMessageInput, type TrashCursor, type TrashEntry, type TrashFilter } from '@closechat/shared/chat-store';
import { messageSummary, replyMedia, type ForwardGroupBody, type ImageAttachment, type MessageContent } from '@closechat/shared/protocol';
import { buildForwardContent, buildForwardGroup, isForwardable } from '@closechat/shared/forward';
import type { StoredConversationState } from '@closechat/shared/chat-store';

interface Conversation {
  id: string;
  chatType: 'cloud';
  participants: string[];
  seq: number;
  createdAt: number;
}

const preview = (body: string): string => (body.length > 120 ? body.slice(0, 120) + '…' : body);

function entryCursor(conversationId: string, seq: number, deletedAt: number): TrashCursor {
  return { deletedAt, conversationId, seq };
}

function compareTrash(left: TrashCursor, right: TrashCursor): number {
  if (left.deletedAt !== right.deletedAt) return left.deletedAt - right.deletedAt;
  const conversation = left.conversationId.localeCompare(right.conversationId);
  return conversation !== 0 ? conversation : left.seq - right.seq;
}

export class MemoryStore implements MessageStore {
  private readonly conversations = new Map<string, Conversation>();
  private readonly messages = new Map<string, StoredMessage[]>();
  private readonly idempotency = new Map<string, StoredMessage>();
  private readonly queues = new Map<string, StoredMessage[]>();
  private readonly reads = new Map<string, number>();
  private readonly seen = new Map<string, Set<number>>();
  private readonly friendPairs = new Map<string, Set<string>>();
  private readonly devices = new Map<string, string[]>();
  private readonly conversationFriends = new Set<string>();
  private readonly uploaded = new Map<string, { conversationId: string; ownerId: string; attachment: ImageAttachment }>();
  private readonly forwardBatches = new Map<string, { signature: string; messages: StoredMessage[] }>();
  private readonly forwardGroups = new Map<string, ForwardGroupBody>();
  private readonly forwardPrivacy = new Set<string>();
  private readonly visibility = new Map<string, Map<number, number>>();

  stageImage(conversationId: string, ownerId: string, attachment: ImageAttachment): void {
    this.uploaded.set(attachment.id, { conversationId, ownerId, attachment });
  }

  registerDevice(accountId: string, deviceId: string): void {
    const list = this.devices.get(accountId) ?? [];
    if (!list.includes(deviceId)) list.push(deviceId);
    this.devices.set(accountId, list);
  }

  addConversation(id: string, participants: string[], friends = true): void {
    this.conversations.set(id, { id, chatType: 'cloud', participants, seq: 0, createdAt: Date.now() });
    if (!friends) return;
    this.conversationFriends.add(id);
    for (const account of participants) {
      const peers = this.friendPairs.get(account) ?? new Set<string>();
      for (const other of participants) if (other !== account) peers.add(other);
      this.friendPairs.set(account, peers);
    }
  }

  async participants(conversationId: string): Promise<string[]> {
    return this.conversations.get(conversationId)?.participants.slice() ?? [];
  }

  async devicesOf(accountId: string): Promise<string[]> {
    return (this.devices.get(accountId) ?? []).slice();
  }

  async friendsOf(accountId: string) {
    return [...(this.friendPairs.get(accountId) ?? [])].map(peer => ({
      account_id: peer, username: peer, nickname: peer, avatar: null, shares_presence: true, owner_shares_presence: true,
    }));
  }

  async pendingRequests() {
    return [];
  }

  async append(input: AppendInput): Promise<AppendResult> {
    const key = input.senderAccountId + ':' + input.senderDeviceId + ':' + input.clientMsgId;
    const existing = this.idempotency.get(key);
    if (existing) {
      if (existing.conversation_id !== input.conversationId || existing.body !== input.body
        || existing.content?.reply_to?.reply_to_msg_id !== input.replySeq || !matchesRequestedImages(input, messageContent(existing))) throw new Error('duplicate_conflict');
      return { stored: this.project(existing), duplicate: true };
    }
    if (!this.conversationFriends.has(input.conversationId)) throw new Error('not_friends');
    const images = requestedImages(input).map(image => {
      const staged = this.uploaded.get(image.media_id);
      if (!staged || staged.conversationId !== input.conversationId || staged.ownerId !== input.senderAccountId) throw new Error('invalid_attachment');
      return { offset: image.offset, attachment: staged.attachment };
    });
    const target = input.replySeq === undefined ? undefined : this.messages.get(input.conversationId)?.find(row => row.seq === input.replySeq);
    if (input.replySeq !== undefined && (!target || target.content?.system || this.recalled.has(target.server_msg_id))) throw new Error('invalid_reply');
    const content: MessageContent = { text: input.body };
    if (target) content.reply_to = {
      reply_to_msg_id: target.seq, quote_text: target.body.slice(0, 240), sender_account_id: target.sender_account_id,
      ...replyMedia(messageContent(target)),
    };
    if (input.inlineMedia) content.inline_media = images;
    else if (images[0]) content.attachment = images[0].attachment;
    const stored = this.insert(input, content);
    for (const image of images) this.uploaded.delete(image.attachment.id);
    return { stored, duplicate: false };
  }

  async appendSystem(input: SystemMessageInput): Promise<StoredMessage | null> {
    const id = '~' + (input.operationId ?? crypto.randomUUID());
    const key = input.senderAccountId + ':' + input.senderDeviceId + ':' + id;
    if (this.idempotency.has(key)) return null;
    return this.insert({ ...input, clientMsgId: id, chatType: 'cloud', body: '' }, { text: '', system: input.system }, input.audienceAccountId, input.anchorSeq);
  }

  private readonly recalled = new Set<string>();

 async recall(input: RecallInput): Promise<StoredMessage | null> {
    if (!(await this.participants(input.conversationId)).includes(input.senderAccountId)) throw new Error('not_a_member');
    const target = this.messages.get(input.conversationId)?.find(row => row.seq === input.seq);
    if (!target || target.sender_account_id !== input.senderAccountId || target.content?.system) throw new Error('recall_forbidden');
    if (this.recalled.has(target.server_msg_id)) return null;
    this.recalled.add(target.server_msg_id);
    return this.insert({ ...input, body: '', chatType: 'cloud', clientMsgId: 'recall:' + input.seq },
      { text: '', system: { kind: 'recall', target_seq: input.seq } }, undefined, input.seq);
 }

  async forward(input: ForwardInput): Promise<ForwardResult> {
    const source = this.conversations.get(input.sourceConversationId);
    const target = this.conversations.get(input.conversationId);
    if (!source?.participants.includes(input.senderAccountId) || !target?.participants.includes(input.senderAccountId)) throw new Error('not_a_member');
    if (input.mode !== 'single' && input.mode !== 'group') throw new Error('invalid_selection');
    if (!Array.isArray(input.seqs) || !input.seqs.length || input.seqs.length > 100
      || input.seqs.some((seq, index) => !Number.isSafeInteger(seq) || seq < 1 || (index > 0 && seq <= input.seqs[index - 1]!))) throw new Error('invalid_selection');
    const batchKey = input.senderAccountId + ':' + input.senderDeviceId + ':' + input.clientMsgId;
    const signature = JSON.stringify([input.conversationId, input.sourceConversationId, input.seqs, input.mode, input.includeSource]);
    const prior = this.forwardBatches.get(batchKey);
    if (prior) {
      if (prior.signature !== signature) throw new Error('duplicate_conflict');
      return { messages: prior.messages.map(row => this.project(row)), duplicate: true };
    }
    const rows = input.seqs.map(seq => this.messages.get(input.sourceConversationId)?.find(row => row.seq === seq));
    if (rows.some(row => !row || (row.audienceAccountId && row.audienceAccountId !== input.senderAccountId)
      || !isForwardable(messageContent(row!)) || this.recalled.has(row!.server_msg_id))) throw new Error('invalid_forward');
    const sources = rows.map(row => ({
      seq: row!.seq, senderAccountId: row!.sender_account_id, senderUsername: row!.sender_account_id,
      senderName: row!.sender_account_id, senderAvatar: null,
      at: row!.created_at, content: structuredClone(messageContent(row!)),
    }));
    const title = source.participants.join(' 与 ');
    const created: StoredMessage[] = [];
    if (input.mode === 'group') {
      const built = buildForwardGroup({ title, depth: 1, sources });
      built.body.items.forEach((item, index) => {
        const sender = sources[index];
        if (!sender) return;
        item.account_username = sender.senderUsername;
        item.source_mode = this.forwardPrivacy.has(sender.senderAccountId) ? 'snapshot' : 'live';
        if (item.source_mode === 'live') item.account_id = sender.senderAccountId;
      });
      const groupId = randomUUID();
      this.forwardGroups.set(groupId, built.body);
      const stored = this.insert({ ...input, clientMsgId: input.clientMsgId, chatType: 'cloud', body: '' },
        { text: '', forward_group: { ...built.group, group_id: groupId } });
      created.push(stored);
    } else {
      for (const [index, entry] of sources.entries()) {
        const reveal = !this.forwardPrivacy.has(entry.senderAccountId);
        const content = buildForwardContent({ ...entry, conversationId: input.sourceConversationId }, reveal,
          { includeSource: input.includeSource });
        const body = content.text;
        const derivedId = index === 0 ? input.clientMsgId : createHash('sha256').update(input.clientMsgId + ':' + index).digest('hex');
        const stored = this.insert({ ...input, clientMsgId: derivedId, chatType: 'cloud', body },
          { ...content, text: body });
        created.push(stored);
      }
    }
    this.forwardBatches.set(batchKey, { signature, messages: created });
    return { messages: created, duplicate: false };
  }

  async forwardGroup(accountId: string, conversationId: string, groupId: string): Promise<ForwardGroupBody | null> {
    if (!this.conversations.get(conversationId)?.participants.includes(accountId)) return null;
    return this.forwardGroups.get(groupId) ?? null;
  }

  /** Test/dev hook mirroring users.forward_privacy: true stores only snapshot attribution. */
  setForwardPrivacy(accountId: string, hidden: boolean): void {
    if (hidden) this.forwardPrivacy.add(accountId); else this.forwardPrivacy.delete(accountId);
  }

  private deletedFor(accountId: string, conversationId: string): Map<number, number> | undefined {
    return this.visibility.get(accountId + '|' + conversationId);
  }

  async deleteMessages(input: DeleteInput): Promise<number[]> {
    const conversation = this.conversations.get(input.conversationId);
    if (!conversation?.participants.includes(input.accountId)) throw new Error('not_a_member');
    const rows = input.seqs.map(seq => this.messages.get(input.conversationId)?.find(row => row.seq === seq));
    if (rows.some(row => !row || row.content?.system)) throw new Error('delete_forbidden');
    // 删除只能隐藏当前账号自己的聊天记录；对方的消息与回收站状态保持不变。
    const key = input.accountId + '|' + input.conversationId;
    const deleted = this.visibility.get(key) ?? new Map<number, number>();
    for (const seq of input.seqs) if (!deleted.has(seq)) deleted.set(seq, input.now);
    this.visibility.set(key, deleted);
    return input.seqs.slice();
  }

  async restoreMessages(input: RestoreInput): Promise<number[]> {
    if (!this.conversations.get(input.conversationId)?.participants.includes(input.accountId)) throw new Error('not_a_member');
    const deleted = this.deletedFor(input.accountId, input.conversationId);
    for (const seq of input.seqs) deleted?.delete(seq);
    return input.seqs.slice();
  }

  async trash(accountId: string, limit: number, before?: TrashCursor, filter?: TrashFilter): Promise<TrashEntry[]> {
    const entries: TrashEntry[] = [];
    for (const [conversationId, conversation] of this.conversations) {
      if (!conversation.participants.includes(accountId)) continue;
      if (filter?.conversationId && conversationId !== filter.conversationId) continue;
      const deleted = this.deletedFor(accountId, conversationId);
      if (!deleted) continue;
      for (const [seq, deletedAt] of deleted) {
        if (filter?.since !== undefined && deletedAt < filter.since) continue;
        if (filter?.until !== undefined && deletedAt >= filter.until) continue;
        if (before !== undefined && compareTrash(entryCursor(conversationId, seq, deletedAt), before) >= 0) continue;
        const message = this.messages.get(conversationId)?.find(row => row.seq === seq);
        if (message) entries.push({ message: this.project(message), deletedAt });
      }
    }
    return entries.sort((a, b) => compareTrash(entryCursor(b.message.conversation_id, b.message.seq, b.deletedAt), entryCursor(a.message.conversation_id, a.message.seq, a.deletedAt))).slice(0, limit);
  }

  async deletedVisibility(accountId: string): Promise<Array<{ conversation_id: string; seq: number; deleted_at: number }>> {
    const marks: Array<{ conversation_id: string; seq: number; deleted_at: number }> = [];
    for (const conversation of this.conversations.values()) {
      if (!conversation.participants.includes(accountId)) continue;
      const deleted = this.deletedFor(accountId, conversation.id);
      if (!deleted) continue;
      for (const [seq, deletedAt] of deleted) marks.push({ conversation_id: conversation.id, seq, deleted_at: deletedAt });
    }
    return marks.sort((a, b) => b.deleted_at - a.deleted_at || b.seq - a.seq);
  }

  private project(message: StoredMessage): StoredMessage {
    if (this.recalled.has(message.server_msg_id)) return { ...message, body: '', content: { text: '', is_recalled: true } };
    const content = message.content;
    const target = content?.reply_to && this.messages.get(message.conversation_id)?.find(row => row.seq === content.reply_to?.reply_to_msg_id);
    return target && this.recalled.has(target.server_msg_id) ? { ...message, content: { ...content!, reply_recalled: true } } : message;
  }

  private insert(input: AppendInput, content?: MessageContent, audienceAccountId?: string, anchorSeq?: number): StoredMessage {
    const key = input.senderAccountId + ':' + input.senderDeviceId + ':' + input.clientMsgId;
    const conversation = this.conversations.get(input.conversationId);
    if (!conversation) throw new Error('conversation_missing');
    conversation.seq += 1;
    const stored: StoredMessage = {
      conversation_id: conversation.id,
      server_msg_id: conversation.id + ':' + conversation.seq,
      client_msg_id: input.clientMsgId,
      seq: conversation.seq,
      sender_account_id: input.senderAccountId,
      sender_device_id: input.senderDeviceId,
      chat_type: 'cloud',
      body: input.body,
      ...(content ? { content } : {}),
      ...(audienceAccountId ? { audienceAccountId } : {}),
      ...(anchorSeq !== undefined ? { anchorSeq } : {}),
      created_at: input.now,
    };
    const list = this.messages.get(conversation.id) ?? [];
    list.push(stored);
    this.messages.set(conversation.id, list);
    this.idempotency.set(key, stored);
    for (const account of conversation.participants) {
      if (audienceAccountId && account !== audienceAccountId) continue;
      for (const device of this.devices.get(account) ?? []) {
        const queue = this.queues.get(device) ?? [];
        queue.push(stored);
        this.queues.set(device, queue);
      }
    }
    return stored;
  }

  async history(conversationId: string, query: HistoryQuery): Promise<StoredMessage[]> {
    const all = this.messages.get(conversationId) ?? [];
    const deleted = query.viewerId ? this.deletedFor(query.viewerId, conversationId) : undefined;
    const filtered = all.filter(message =>
      (!query.viewerId || !message.audienceAccountId || message.audienceAccountId === query.viewerId)
      && (!deleted || !deleted.has(message.seq))
      && (query.afterSeq === undefined || message.seq > query.afterSeq)
      && (query.beforeSeq === undefined || message.seq < query.beforeSeq));
    // Same shape as the SQL adapter: a backward page is the last N rows, returned oldest-first.
    if (query.order === 'descending') return filtered.slice(-query.limit).map(row => this.project(row));
    return filtered.slice(0, query.limit).map(row => this.project(row));
  }

  async conversationFor(accountId: string, conversationId: string, pivot = 0): Promise<StoredConversationState | null> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || !conversation.participants.includes(accountId)) return null;
    const peer = conversation.participants.find((id) => id !== accountId) ?? accountId;
    const deleted = this.deletedFor(accountId, conversationId);
    const visibleRows = (this.messages.get(conversationId) ?? []).filter(row =>
      (!row.audienceAccountId || row.audienceAccountId === accountId) && !deleted?.has(row.seq));
    const last = visibleRows.at(-1);
    const read = this.reads.get(accountId + '|' + conversationId) ?? 0;
    const seen = this.seen.get(accountId + '|' + conversationId);
    const unread = visibleRows.filter(m => m.seq > read && m.sender_account_id !== accountId && !m.content?.system
      && !this.recalled.has(m.server_msg_id) && !seen?.has(m.seq));
    const above = unread.filter(m => m.seq < pivot);
    const reply = (m: StoredMessage) => m.content?.reply_to?.sender_account_id === accountId;
    const navigation = { first: unread[0]?.seq ?? 0, last: unread.at(-1)?.seq ?? 0, reply: unread.findLast(reply)?.seq ?? 0,
      pivot, above: above.length, above_reply: above.findLast(reply)?.seq ?? 0 };
    return {
      conversation_id: conversationId,
      peer_account_id: peer, peer_username: peer, peer_nickname: peer, peer_avatar: null,
      last_seq: last?.seq ?? 0,
      last_message_at: last?.created_at ?? conversation.createdAt,
      last_message: last ? { seq: last.seq, text: preview(messageSummary(messageContent(this.project(last)))), at: last.created_at, sender_account_id: last.sender_account_id, navigation } : null,
      unread: unread.length,
      is_friend: await this.isFriend(accountId, conversationId),
      presence: 'unknown',
    };
  }

  async readingPage(accountId: string, conversationId: string, first: number, last: number, page: number[]) {
    if (!this.conversations.get(conversationId)?.participants.includes(accountId)) throw Error('not_a_member');
    const seen = this.seen.get(accountId + '|' + conversationId);
    const deleted = this.deletedFor(accountId, conversationId);
    const before = page[0]!;
    const eligible = (this.messages.get(conversationId) ?? []).filter(m =>
      m.seq >= first && m.seq <= last && !seen?.has(m.seq) && !deleted?.has(m.seq)
      && (!m.audienceAccountId || m.audienceAccountId === accountId) && m.sender_account_id !== accountId
      && !m.content?.system && !this.recalled.has(m.server_msg_id));
    const earlier = eligible.filter(m => m.seq < before);
    const local = eligible.filter(m => page.includes(m.seq));
    const reply = (m: StoredMessage) => m.content?.reply_to?.sender_account_id === accountId && !m.content.protected_by;
    return { first, last, before, count: earlier.length, reply: earlier.findLast(reply)?.seq ?? 0,
      incoming: local.map(m => m.seq), replies: local.filter(reply).map(m => m.seq) };
  }

  async listConversations(accountId: string): Promise<StoredConversationState[]> {
    const result: StoredConversationState[] = [];
    for (const conversation of this.conversations.values()) {
      if (!conversation.participants.includes(accountId)) continue;
      const state = await this.conversationFor(accountId, conversation.id);
      if (state) result.push(state);
    }
    return result.sort((a, b) => b.last_message_at - a.last_message_at);
  }

  async markRead(accountId: string, conversationId: string, seq: number): Promise<StoredConversationState> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || !conversation.participants.includes(accountId)) throw new Error('conversation_missing');
    const bounded = Math.min(seq, conversation.seq);
    const key = accountId + '|' + conversationId;
    const previous = this.reads.get(key) ?? 0;
    if (bounded > previous) this.reads.set(key, bounded);
    const state = await this.conversationFor(accountId, conversationId);
    if (!state) throw new Error('conversation_missing');
    return state;
  }

  async markVisible(accountId: string, conversationId: string, pivot: number, visible: number[]) {
    if (!this.conversations.get(conversationId)?.participants.includes(accountId)) return null;
    const key = accountId + '|' + conversationId;
    const seen = this.seen.get(key) ?? new Set<number>();
    const ids = new Set(visible);
    for (const row of this.messages.get(conversationId) ?? []) {
      if (ids.has(row.seq) && row.sender_account_id !== accountId && !row.content?.system &&
          !this.deletedFor(accountId, conversationId)?.has(row.seq)) seen.add(row.seq);
    }
    this.seen.set(key, seen);
    return this.conversationFor(accountId, conversationId, pivot);
  }

  async deliveryBacklog(deviceId: string, limit: number, afterConversation?: string) {
    const queue = this.queues.get(deviceId) ?? [];
    if (queue.length <= limit) return [];
    const heads = new Map<string, number>();
    for (const row of queue) heads.set(row.conversation_id, Math.max(heads.get(row.conversation_id) ?? 0, row.seq));
    return [...heads.keys()].filter(id => !afterConversation || id > afterConversation).sort().slice(0, 201)
      .map(conversation_id => ({ conversation_id, through: heads.get(conversation_id)! }));
  }

  async acceptBacklog(deviceId: string, heads: { conversation_id: string; through: number }[]) {
    const covered = new Map(heads.map(head => [head.conversation_id, head.through]));
    this.queues.set(deviceId, (this.queues.get(deviceId) ?? []).filter(row => row.seq > (covered.get(row.conversation_id) ?? 0)));
  }

  async confirmDelivery(deviceId: string, messageIds: readonly string[]): Promise<void> {
    const ids = new Set(messageIds);
    this.queues.set(deviceId, (this.queues.get(deviceId) ?? []).filter(message => !ids.has(message.server_msg_id)));
  }

  async drain(deviceId: string, cursor: number, limit: number): Promise<StoredMessage[]> {
    const queue = this.queues.get(deviceId) ?? [];
    return queue.filter((message) => message.seq > cursor).slice(0, limit).map(row => this.project(row));
  }

  async isFriend(accountId: string, conversationId: string): Promise<boolean> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) return false;
    return conversation.participants.includes(accountId) && this.conversationFriends.has(conversationId);
  }
}

export class MemoryDeviceKeys implements DeviceKeyStore {
  private readonly sealed = new Map<string, { open: (packet: Buffer) => Awaited<ReturnType<DeviceKeyStore['openFromDevice']>>; seal: (plaintext: Buffer) => Buffer }>();

  register(deviceId: string, keys: { open: (packet: Buffer) => Awaited<ReturnType<DeviceKeyStore['openFromDevice']>>; seal: (plaintext: Buffer) => Buffer }): void {
    this.sealed.set(deviceId, keys);
  }

  async sealForDevice(deviceId: string, plaintext: Buffer): Promise<string> {
    const entry = this.sealed.get(deviceId);
    if (!entry) throw new Error('device_unknown');
    return entry.seal(plaintext).toString('base64');
  }

  async openFromDevice(deviceId: string, packet: Buffer): ReturnType<DeviceKeyStore['openFromDevice']> {
    const entry = this.sealed.get(deviceId);
    if (!entry) throw new Error('device_unknown');
    return entry.open(packet);
  }
}
