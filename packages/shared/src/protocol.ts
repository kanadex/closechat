/*
 * Defines the WebSocket envelope shared by the browser client and the push server.
 * Every server frame either answers a request_id or carries a monotonic cursor, so a
 * reconnecting client can merge without guessing what it missed.
 */
export type ChatType = 'cloud' | 'secret';
export type Presence = 'online' | 'offline' | 'unknown';

export interface DeviceCiphertext { ciphertext: string }

export interface MessageReplyHeader {
  reply_to_msg_id: number;
  quote_text: string;
  sender_account_id: string;
  reply_media?: 'image';
}

export type SystemMessage =
  | { kind: 'recall'; target_seq: number }
  | { kind: 'friend_added' }
  | { kind: 'not_friends' };

export interface MessageContent {
  text: string;
  attachment?: ImageAttachment;
  inline_media?: Array<{ offset: number; attachment: ImageAttachment }>;
  reply_to?: MessageReplyHeader;
  reply_recalled?: boolean;
  is_recalled?: boolean;
  system?: SystemMessage;
}

export interface SendMessageBody {
  text: string;
  media_id?: string;
  inline_media?: MediaPlacement[];
  reply_to?: { reply_to_msg_id: number };
}

export interface MediaPlacement { media_id: string; offset: number }

export const MAX_MESSAGE_IMAGES = 6;
export const MAX_MESSAGE_TEXT = 8000;
const validMediaId = (id: unknown): id is string => typeof id === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

export function placedImages(content: MessageContent): NonNullable<MessageContent['inline_media']> {
  return content.inline_media ?? (content.attachment ? [{ offset: 0, attachment: content.attachment }] : []);
}

export function parseSendMessageBody(value: unknown): SendMessageBody | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as Partial<SendMessageBody>;
  if (typeof body.text !== 'string' || body.text.length > MAX_MESSAGE_TEXT) return null;
  if (body.media_id !== undefined && !validMediaId(body.media_id)) return null;
  let placements: MediaPlacement[] | undefined;
  if (body.inline_media !== undefined) {
    if (body.media_id || !Array.isArray(body.inline_media) || !body.inline_media.length || body.inline_media.length > MAX_MESSAGE_IMAGES) return null;
    placements = [];
    const seen = new Set<string>();
    for (const item of body.inline_media) {
      if (!item || !validMediaId(item.media_id) || seen.has(item.media_id) || !Number.isSafeInteger(item.offset)
          || item.offset < (placements.at(-1)?.offset ?? 0) || item.offset > body.text.length) return null;
      const next = body.text.charCodeAt(item.offset);
      if (next >= 0xdc00 && next <= 0xdfff) return null;
      seen.add(item.media_id);
      placements.push({ media_id: item.media_id, offset: item.offset });
    }
  }
  if (!body.text.trim() && !body.media_id && !placements) return null;
  if (body.reply_to !== undefined && (!body.reply_to || !validMessageSequence(body.reply_to.reply_to_msg_id))) return null;
  return { text: body.text, ...(body.media_id ? { media_id: body.media_id } : {}), ...(placements ? { inline_media: placements } : {}),
    ...(body.reply_to ? { reply_to: { reply_to_msg_id: body.reply_to.reply_to_msg_id } } : {}) };
}

function validMessageSequence(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0;
}

export function messageSummary(content: MessageContent): string {
  if (content.system?.kind === 'recall' || content.is_recalled) return '撤回了一条消息';
  if (content.system?.kind === 'friend_added') return '你们已成为好友';
  if (content.system?.kind === 'not_friends') return '请先添加对方为好友';
  const text = (placedImages(content).length ? '[图片] ' : '') + content.text;
  return text.trimEnd();
}

export const PROTOCOL_VERSION = 1;
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;

export interface ImageDownloadTicket {
  media_id: string;
  variant: 'preview' | 'original';
  key: string;
  object_key: string;
  size: number;
  sha256: string;
  direct_url: string | null;
}

export const MAX_STICKERS_PER_ACCOUNT = 100;

export interface StickerList {
  stickers: ImageAttachment[];
}

export interface StickerDownloadTicket {
  sticker_id: string;
  variant: 'preview' | 'original';
  key: string;
  object_key: string;
  size: number;
  sha256: string;
  direct_url: string | null;
}

type StickerUploadTarget = { size: number } & ({ url: string } | { parts: Array<{ number: number; size: number; url: string }> });

export interface StickerUploadTicket {
  sticker_id: string;
  key: string;
  key_prefix: string;
  mode: 's3' | 'local';
  uploads: Record<'original' | 'preview', StickerUploadTarget>;
}

export interface CloudPage {
  used: number;
  quota: number;
  auto: boolean;
  items: Array<{ image: ImageAttachment; conversationId: string; seq: number; time: number; sent: boolean; reclaim: number; refs: number; revision: string | null }>;
  next?: string;
}

export interface ImageAttachment {
  id: string;
  kind: 'image';
  width: number;
  height: number;
  bytes: number;
  mime: 'image/webp';
}

/** Canonical avatar wire form shared by profiles, friend lists and conversation peers. */
export type AvatarData = DeviceCiphertext | null;

export type ClientFrame =
  | { type: 'auth'; request_id: string; token: string; device_id: string; protocol: number }
  | { type: 'sync.request'; request_id: string; cursors: Array<{ conversation_id: string; after_seq: number }> }
  | { type: 'message.send'; request_id: string; client_msg_id: string; conversation_id: string; chat_type: ChatType; ciphertext: string }
  | { type: 'message.recall'; request_id: string; conversation_id: string; seq: number; ciphertext: string }
  | { type: 'sync.ack'; message_ids: string[] }
  | { type: 'message.read'; conversation_id: string; seq: number }
  | { type: 'ping'; nonce: string };

export type ServerFrame =
  | { type: 'connection.ready'; request_id: string; session_id: string; device_id: string; server_salt: string; protocol: number }
  | { type: 'sync.response'; request_id: string; messages: DeliveredMessage[]; conversations: ConversationState[];
      friends: FriendState[]; requests: FriendRequestState[]; presence: Record<string, Presence>; cursor: number }
  | { type: 'message.ack'; request_id: string; client_msg_id: string; server_msg_id: string; seq: number; duplicate?: boolean }
  | { type: 'message.recall.ack'; request_id: string }
  | { type: 'message.new'; message: DeliveredMessage }
  | { type: 'conversation.update'; conversation: ConversationState }
  | { type: 'presence.update'; account_id: string; status: Presence; devices: number }
  | { type: 'friend.request'; request: FriendRequestState }
  | { type: 'friend.accepted'; friend: FriendState }
  | { type: 'friend.rejected'; account_id: string }
  | { type: 'friend.removed'; account_id: string }
  | { type: 'pong'; nonce: string }
  | { type: 'error'; request_id: string | null; code: ErrorCode; message: string };

export type ErrorCode =
  | 'auth_required' | 'auth_failed' | 'protocol_mismatch' | 'invalid_frame'
  | 'not_a_member' | 'not_friends' | 'secret_unsupported' | 'duplicate_conflict' | 'rate_limited'
  | 'invalid_reply' | 'invalid_attachment' | 'quota_exceeded' | 'recall_forbidden' | 'message_upgrade_pending' | 'server_busy' | 'internal';

export interface DeliveredMessage {
  conversation_id: string;
  server_msg_id: string;
  client_msg_id?: string;
  seq: number;
  sender_account_id: string;
  sender_device_id: string;
  chat_type: ChatType;
  /** Sealed with the receiving device's own auth_key; never the sender's envelope. */
  ciphertext: string;
  /** System rows only: the sequence whose timeline slot this row occupies. */
  anchor_seq?: number;
  created_at: number;
}

/** Latest message preview kept in the conversation list; the server decrypts it for the list only. */
export interface MessagePreview {
  seq: number;
  ciphertext: string;
  at: number;
  sender_account_id: string;
}

export interface ConversationState {
  conversation_id: string;
  peer_account_id: string;
  peer_username: string;
  peer_nickname: string;
  peer_avatar: DeviceCiphertext | null;
  last_seq: number;
  last_message_at: number;
  last_message: MessagePreview | null;
  unread: number;
  is_friend: boolean;
  presence: Presence;
}

export interface FriendState {
  account_id: string;
  username: string;
  nickname: string;
  avatar: DeviceCiphertext | null;
  presence: Presence;
}

export interface FriendRequestState {
  account_id: string;
  username: string;
  nickname: string;
  avatar: DeviceCiphertext | null;
  requested_at: number;
}

const limit = (value: unknown, max: number): boolean => typeof value === 'string' && value.length > 0 && value.length <= max;

/** Structural validation only; authorization and crypto happen server side. */
export function parseClientFrame(input: unknown): ClientFrame | null {
  if (!input || typeof input !== 'object') return null;
  const frame = input as Record<string, unknown>;
  switch (frame.type) {
    case 'auth':
      return limit(frame.request_id, 64) && typeof frame.token === 'string' && frame.token.length <= 4096
        && limit(frame.device_id, 64) && frame.protocol === PROTOCOL_VERSION ? frame as ClientFrame : null;
    case 'sync.request':
      return limit(frame.request_id, 64) && Array.isArray(frame.cursors) && frame.cursors.length <= 200
        && frame.cursors.every((item) => item && typeof item === 'object'
          && limit((item as Record<string, unknown>).conversation_id, 64)
          && Number.isSafeInteger((item as Record<string, unknown>).after_seq)
          && ((item as Record<string, unknown>).after_seq as number) >= 0)
        ? frame as ClientFrame : null;
    case 'message.send':
      return limit(frame.request_id, 64) && limit(frame.client_msg_id, 64) && !(frame.client_msg_id as string).startsWith('~') && limit(frame.conversation_id, 64)
        && (frame.chat_type === 'cloud' || frame.chat_type === 'secret')
        && typeof frame.ciphertext === 'string' && frame.ciphertext.length > 0 && frame.ciphertext.length <= 1_048_576
        ? frame as ClientFrame : null;
    case 'message.recall':
      return limit(frame.request_id, 64) && limit(frame.conversation_id, 64) && validMessageSequence(frame.seq)
        && limit(frame.ciphertext, 1024) ? frame as ClientFrame : null;
    case 'sync.ack':
      return Array.isArray(frame.message_ids) && frame.message_ids.length > 0 && frame.message_ids.length <= 200
        && frame.message_ids.every(id => limit(id, 64)) ? frame as ClientFrame : null;
    case 'message.read':
      return limit(frame.conversation_id, 64) && Number.isSafeInteger(frame.seq) && (frame.seq as number) >= 0
        ? frame as ClientFrame : null;
    case 'ping':
      return limit(frame.nonce, 64) ? frame as ClientFrame : null;
    default:
      return null;
  }
}
