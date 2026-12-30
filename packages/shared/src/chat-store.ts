/*
 * Persistence contracts shared by the HTTP and WebSocket server packages.
 * Stored messages carry plaintext bodies; sealing for a device happens at the edge.
 */
import type { MessageHeader } from './crypto.ts';
import type { ConversationState, DeletedMessageMark, ForwardGroupBody, MessagePreview } from './protocol.ts';
import { placedImages, type ChatType, type MediaPlacement, type MessageContent, type SystemMessage } from './protocol.ts';

export type StoredConversationState = Omit<ConversationState, 'peer_avatar' | 'last_message'> & {
  peer_avatar: string | null;
  last_message: Omit<MessagePreview, 'ciphertext'> & { text: string; covers?: import('./protocol.ts').StickerCover[]; protected_by?: string; navigation?: import('./protocol.ts').UnreadNavigation } | null;
};

export interface AppendInput {
  conversationId: string;
  senderAccountId: string;
  senderDeviceId: string;
  clientMsgId: string;
  chatType: ChatType;
  body: string;
  mediaId?: string;
  inlineMedia?: MediaPlacement[];
  replySeq?: number;
  /** 转发批次幂等键；同一批次的多条消息共享它，重试时据此找回原消息。 */
  forwardBatchId?: string;
  now: number;
}

export function requestedImages(input: AppendInput): readonly MediaPlacement[] {
  return input.inlineMedia ?? (input.mediaId ? [{ media_id: input.mediaId, offset: 0 }] : []);
}

export function matchesRequestedImages(input: AppendInput, content: MessageContent): boolean {
  const requested = requestedImages(input);
  const stored = placedImages(content);
  return stored.length === requested.length && stored.every((image, index) =>
    image.attachment.id === requested[index]?.media_id && image.offset === requested[index]?.offset);
}

export interface AppendResult {
  duplicate: boolean;
  stored: StoredMessage;
}

/** A committed message before per-device sealing. */
export interface StoredMessage {
  conversation_id: string;
  server_msg_id: string;
  client_msg_id?: string;
  seq: number;
  sender_account_id: string;
  sender_device_id: string;
  chat_type: ChatType;
  body: string;
  content?: MessageContent;
  audienceAccountId?: string;
  /** System rows only: the sequence whose timeline slot they occupy. */
  anchorSeq?: number;
  created_at: number;
}

export function messageContent(message: StoredMessage): MessageContent {
  return message.content ?? { text: message.body };
}

/** Derived from the authenticated socket and the sealed action body. */
export interface OperationProof { login:string; device:string; tickets:string[] }

export type RecallInput = Pick<AppendInput, 'conversationId' | 'senderAccountId' | 'senderDeviceId' | 'now'> & { seq: number; proof?: OperationProof | undefined };

export type ForwardMode = 'single' | 'group';

export interface ForwardInput {
  proof?: OperationProof | undefined;
  /** 目标会话：转发落在接收者自己的聊天里。 */
  conversationId: string;
  sourceConversationId: string;
  senderAccountId: string;
  senderDeviceId: string;
  clientMsgId: string;
  /** 源会话内序号，升序去重；顺序固定为源时间升序。 */
  seqs: number[];
  mode: ForwardMode;
  /** 逐条转发时是否附带来源署名；关闭后按普通消息转发。合并模式固定为 true。 */
  includeSource: boolean;
  now: number;
}

export interface ForwardResult {
  /** 逐条模式按源序号升序返回新建消息；合并模式只有一条。重试时返回首次提交的消息。 */
  messages: StoredMessage[];
  duplicate: boolean;
}

export interface DeleteInput {
  proof?: OperationProof | undefined;
  conversationId: string;
  accountId: string;
  seqs: number[];
  now: number;
}

export interface RestoreInput {
  conversationId: string;
  accountId: string;
  seqs: number[];
}

export interface TrashEntry {
  message: StoredMessage;
  deletedAt: number;
}

export interface TrashCursor {
  deletedAt: number;
  conversationId: string;
  seq: number;
}

export interface TrashFilter {
  /** Only deleted messages from this conversation. */
  conversationId?: string;
  /** Inclusive lower bound on deleted_at, in milliseconds. */
  since?: number;
  /** Exclusive upper bound on deleted_at, in milliseconds. */
  until?: number;
}

export type SystemMessageInput = Omit<RecallInput, 'seq'> & {
  system: Exclude<SystemMessage, { kind: 'recall' }>;
  audienceAccountId?: string;
  operationId?: string;
  /** Places the row at an existing message instead of at the moment it was written. */
  anchorSeq?: number;
};

export interface HistoryQuery {
  viewerId?: string;
  /** Return messages strictly after this sequence; used for catch-up. */
  afterSeq?: number;
  /** Return messages strictly before this sequence; used for paging backwards. */
  beforeSeq?: number;
  limit: number;
  /** Oldest-first for catch-up, newest-first for a backward page. */
  order: 'ascending' | 'descending';
}

export interface HistoryPageParams { before_seq?: unknown; after_seq?: unknown; limit?: unknown }

const MAX_PAGE = 50;

/**
 * The first page of a conversation is its newest page, read backwards. Treating "no cursor"
 * as an ascending query returns the oldest rows instead, which hides every newer message
 * behind a cursor the UI never had.
 */
export function resolveHistoryQuery(params: HistoryPageParams): HistoryQuery {
  const limit = Number(params.limit);
  const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE) : MAX_PAGE;
  const before = Number(params.before_seq);
  const after = Number(params.after_seq);
  if (Number.isSafeInteger(before) && before >= 0) return { beforeSeq: before, limit: size, order: 'descending' };
  // A catch-up read is the only ascending case, and it always names its cursor.
  if (Number.isSafeInteger(after) && after >= 0) return { afterSeq: after, limit: size, order: 'ascending' };
  return { limit: size, order: 'descending' };
}

export interface HistoryWindow {
  messages: StoredMessage[];
  hasOlder: boolean;
  hasNewer: boolean;
}

export async function readHistoryWindow(
  store: Pick<MessageStore, 'history'>, conversationId: string, query: HistoryQuery, lastSeq: number,
  aroundSeq?: number,
): Promise<HistoryWindow | null> {
  if (aroundSeq !== undefined) {
    const olderCount = Math.ceil(query.limit / 2);
    const newerCount = query.limit - olderCount;
    const viewer = query.viewerId ? { viewerId: query.viewerId } : {};
    const [older, newer] = await Promise.all([
      store.history(conversationId, { ...viewer, beforeSeq: aroundSeq + 1, limit: olderCount + 1, order: 'descending' }),
      store.history(conversationId, { ...viewer, afterSeq: aroundSeq, limit: newerCount + 1, order: 'ascending' }),
    ]);
    if (older.at(-1)?.seq !== aroundSeq) return null;
    return { messages: [...older.slice(-olderCount), ...newer.slice(0, newerCount)], hasOlder: older.length > olderCount, hasNewer: newer.length > newerCount };
  }
  const rows = await store.history(conversationId, { ...query, limit: query.limit + 1 });
  const ascending = query.order === 'ascending';
  const messages = ascending ? rows.slice(0, query.limit) : rows.slice(-query.limit);
  return {
    messages,
    hasOlder: ascending ? (messages[0]?.seq ?? 1) > 1 : rows.length > query.limit,
    hasNewer: ascending ? rows.length > query.limit : (messages.at(-1)?.seq ?? lastSeq) < lastSeq,
  };
}

export interface MessageStore {
  projectedContent?(message: StoredMessage, device: string): Promise<MessageContent>;
  historyTag?(message: StoredMessage, device: string, value: MessageContent): string;
  participants(conversationId: string): Promise<string[]>;
  devicesOf(accountId: string): Promise<string[]>;
  /** shares_presence governs reads of the peer. owner_shares_presence governs broadcasts in the reverse direction. */
  friendsOf(accountId: string, includeAvatar?: boolean): Promise<Array<{ account_id: string; username: string; nickname: string; avatar: string | null; shares_presence: boolean; owner_shares_presence: boolean }>>;
  pendingRequests(accountId: string): Promise<Array<{ account_id: string; username: string; nickname: string; avatar: string | null; shares_presence: boolean; requested_at: number }>>;
  append(input: AppendInput): Promise<AppendResult>;
  recall(input: RecallInput): Promise<StoredMessage | null>;
  forward(input: ForwardInput): Promise<ForwardResult>;
  /** Reads one level of a chat-record snapshot for a member; deeper cards are requested separately. */
  forwardGroup(accountId: string, conversationId: string, groupId: string): Promise<ForwardGroupBody | null>;
  /** Hides messages from the acting account(s) and puts them in those accounts' message trash. */
  deleteMessages(input: DeleteInput): Promise<number[]>;
  /** Restores only the acting account's visibility; the other participant's state stays untouched. */
  restoreMessages(input: RestoreInput): Promise<number[]>;
  trash(accountId: string, limit: number, before?: TrashCursor, filter?: TrashFilter): Promise<TrashEntry[]>;
  /** Authoritative per-account deletion marks for offline sync reconciliation. */
  deletedVisibility(accountId: string): Promise<DeletedMessageMark[]>;
  /** null means the bounded snapshot would be incomplete. Never treat it as an empty snapshot. */
  protectedVisibility?(accountId: string): Promise<import('./protocol.ts').VisibilitySnapshot | null>;
  appendSystem(input: SystemMessageInput): Promise<StoredMessage | null>;
  history(conversationId: string, query: HistoryQuery): Promise<StoredMessage[]>;
  conversationFor(accountId: string, conversationId: string): Promise<StoredConversationState | null>;
  readingPage(accountId: string, conversationId: string, first: number, last: number, page: number[]): Promise<import('./protocol.ts').ReadingPage>;
  listConversations(accountId: string): Promise<StoredConversationState[]>;
  markRead(accountId: string, conversationId: string, seq: number): Promise<StoredConversationState>;
  markVisible(accountId: string, conversationId: string, pivot: number, visible: number[]): Promise<StoredConversationState | null>;
  deliveryBacklog(deviceId: string, limit: number, afterConversation?: string): Promise<import('./protocol.ts').SyncCheckpoint['heads']>;
  acceptBacklog(deviceId: string, heads: import('./protocol.ts').SyncCheckpoint['heads']): Promise<void>;
  sealHistoryForDevice?(messages: readonly StoredMessage[], deviceId: string, known: ReadonlySet<string>, inlineStickers: boolean): Promise<{ ciphertext: string; cache_tag?: string }[]>;
  confirmDelivery(deviceId: string, messageIds: readonly string[]): Promise<void>;
  drain(deviceId: string, cursor: number, limit: number): Promise<StoredMessage[]>;
  isFriend(accountId: string, conversationId: string): Promise<boolean>;
}

export interface DeviceKeyStore {
  sealForDevice(deviceId: string, plaintext: Buffer): Promise<string>;
  openFromDevice(deviceId: string, packet: Buffer): Promise<{ header: MessageHeader; payload: Buffer }>;
}
