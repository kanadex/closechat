/*
 * Process-local implementation of the delivery contract, used for development and
 * for exercising the gateway without a database. Restarting it loses state by design.
 */
import { matchesRequestedImages, messageContent, requestedImages, type AppendInput, type AppendResult, type DeviceKeyStore, type HistoryQuery, type MessageStore, type RecallInput, type StoredMessage, type SystemMessageInput } from '@closechat/shared/chat-store';
import { messageSummary, placedImages, type ImageAttachment, type MessageContent } from '@closechat/shared/protocol';
import type { StoredConversationState } from '@closechat/shared/chat-store';

interface Conversation {
  id: string;
  chatType: 'cloud';
  participants: string[];
  seq: number;
  createdAt: number;
}

const preview = (body: string): string => (body.length > 120 ? body.slice(0, 120) + '…' : body);

export class MemoryStore implements MessageStore {
  private readonly conversations = new Map<string, Conversation>();
  private readonly messages = new Map<string, StoredMessage[]>();
  private readonly idempotency = new Map<string, StoredMessage>();
  private readonly queues = new Map<string, StoredMessage[]>();
  private readonly reads = new Map<string, number>();
  private readonly friendPairs = new Map<string, Set<string>>();
  private readonly devices = new Map<string, string[]>();
  private readonly conversationFriends = new Set<string>();
  private readonly uploaded = new Map<string, { conversationId: string; ownerId: string; attachment: ImageAttachment }>();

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
      account_id: peer, username: peer, nickname: peer, avatar: null, shares_presence: true,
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
      ...(placedImages(messageContent(target)).length ? { reply_media: 'image' } : {}),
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
    const filtered = all.filter(message =>
      (!query.viewerId || !message.audienceAccountId || message.audienceAccountId === query.viewerId)
      && (query.afterSeq === undefined || message.seq > query.afterSeq)
      && (query.beforeSeq === undefined || message.seq < query.beforeSeq));
    // Same shape as the SQL adapter: a backward page is the last N rows, returned oldest-first.
    if (query.order === 'descending') return filtered.slice(-query.limit).map(row => this.project(row));
    return filtered.slice(0, query.limit).map(row => this.project(row));
  }

  async conversationFor(accountId: string, conversationId: string): Promise<StoredConversationState | null> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || !conversation.participants.includes(accountId)) return null;
    const peer = conversation.participants.find((id) => id !== accountId) ?? accountId;
    const last = this.messages.get(conversationId)?.findLast(row => !row.audienceAccountId || row.audienceAccountId === accountId);
    const read = this.reads.get(accountId + '|' + conversationId) ?? 0;
    return {
      conversation_id: conversationId,
      peer_account_id: peer, peer_username: peer, peer_nickname: peer, peer_avatar: null,
      last_seq: last?.seq ?? 0,
      last_message_at: last?.created_at ?? conversation.createdAt,
      last_message: last ? { seq: last.seq, text: preview(messageSummary(messageContent(this.project(last)))), at: last.created_at, sender_account_id: last.sender_account_id } : null,
      unread: (this.messages.get(conversationId) ?? []).filter((m) => m.seq > read && m.sender_account_id !== accountId && !m.content?.system && !this.recalled.has(m.server_msg_id)).length,
      is_friend: await this.isFriend(accountId, conversationId),
      presence: 'unknown',
    };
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
