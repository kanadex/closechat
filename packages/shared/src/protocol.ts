/*
 * Defines the WebSocket envelope shared by the browser client and the push server.
 * Every server frame either answers a request_id or carries a monotonic cursor, so a
 * reconnecting client can merge without guessing what it missed.
 */
export type ChatType = 'cloud' | 'secret';
export type Presence = 'online' | 'offline' | 'unknown';

export type LoginDevice = {
  id:string; platform:string; model:string; ip:string|null; location:string|null;
  loginAt:number; lastSeen:number|null; online:'online'|'offline'|'unknown';
};
export interface DeviceCiphertext { ciphertext: string }

/** Encrypted once per sync, never an authorization to reveal any message. */
export type VisibilityMark = [conversation: string, seq: number, provider: string];
export type VisibilitySnapshot = { marks: VisibilityMark[] };

/** 摘要与回复只携带可见贴纸的静态预览引用。旧快照可能没有轮廓。 */
export type StickerCover = Pick<ImageAttachment, 'id' | 'outline'> & { offset: number; alt: string };
export interface MessageReplyHeader {
  covers?: StickerCover[];
  reply_to_msg_id: number;
  quote_text: string;
  sender_account_id: string;
  reply_media?: 'image' | 'sticker' | 'mixed';
  /** Legacy snapshots may only have a media label. Never duplicate the full attachment. */
  at?: number;
  image?: Pick<ImageAttachment, 'id' | 'width' | 'height'>;
  image_count?: number;
  /** The target is still addressable. Only its snapshot is withheld for this viewer. */
  protected_by?: string;
}

/** Allow-list link metadata so future preview fields cannot escape a protected target. */
export function maskedReply(reply: MessageReplyHeader, provider?: string): MessageReplyHeader {
  return { reply_to_msg_id: reply.reply_to_msg_id, sender_account_id: reply.sender_account_id,
    quote_text: '', ...(provider ? { protected_by: provider } : {}) };
}

/** Recall takes precedence over temporary access and over stale encrypted snapshots. */
export function projectReply<T extends MessageContent>(content: T, recalled = false, provider?: string | null): T {
  if (!content.reply_to) return content;
  if (recalled || content.reply_recalled) {
    return { ...content, reply_to: maskedReply(content.reply_to), reply_recalled: true };
  }
  return provider ? { ...content, reply_to: maskedReply(content.reply_to, provider) } : content;
}

export type SystemMessage =
  | { kind: 'recall'; target_seq: number }
  | { kind: 'friend_added' }
  | { kind: 'not_friends' };

export interface MessageContent {
  protected_by?: string;
  text: string;
  attachment?: ImageAttachment;
  inline_media?: Array<{ offset: number; attachment: ImageAttachment }>;
  reply_to?: MessageReplyHeader;
  reply_recalled?: boolean;
  is_recalled?: boolean;
  system?: SystemMessage;
  /** 可选逐条转发署名：当前默认不写入；显式启用时隐藏来源只保留纯文本快照。 */
  forward_source?: ForwardSource;
  /** 合并转发：一张聊天记录卡片，正文按需加载。 */
  forward_group?: ForwardGroup;
  /** 聊天记录快照中的发送者显示名，随同一设备密文正文下发，不作为实时账号资料。 */
  forward_sender_name?: string;
  /** 聊天记录子消息的来源账号引用：仅当原发送者允许实时来源资料时存在，前端据此读取当前资料；快照模式不写入。 */
  forward_sender_account_id?: string;
  forward_sender_account_username?: string;
  /** 聊天记录子消息的来源显示策略：实时读取当前资料，或固定使用创建时名称/头像；旧消息缺省时按是否有账号引用推断。 */
  forward_sender_source_mode?: 'live' | 'snapshot';
}

export interface ForwardSource {
  /** 可见来源时保存稳定账号引用，渲染时读取当前资料。 */
  account_id?: string;
  /** 可见来源时用于跳转资料的公开用户名；隐藏来源时不得保存。 */
  account_username?: string;
  /** 来源不可见或用户隐藏来源时的纯文本署名。 */
  display_name: string;
  /** 快照模式保存的创建时头像；实时同步模式不保存头像，按 account_username 读取当前资料。 */
  avatar?: string | null;
  /** 显示名与头像跟随当前资料，还是固定为创建时快照；旧消息缺省时按是否有账号引用推断。 */
  source_mode?: 'live' | 'snapshot';
  conversation_id: string;
  seq: number;
  at: number;
}

export interface ForwardPreviewLine {
  name: string;
  text: string;
}

export interface ForwardGroup {
  group_id: string;
  title: string;
  /** 1 表示直接转发；内层合集每嵌套一次加一，最多 MAX_FORWARD_DEPTH。 */
  depth: number;
  total: number;
  preview: ForwardPreviewLine[];
}

export interface ForwardGroupItem {
  name: string;
  text: string;
  at: number;
  images: ImageAttachment[];
  offsets?: number[];
  /** 原发送者允许实时来源资料时的账号引用；快照模式下不存在。 */
  account_id?: string;
  account_username?: string;
  source_mode?: 'live' | 'snapshot';
  /** 内层合集只给卡片摘要；打开时再请求它的正文。 */
  nested?: ForwardGroup;
}

export interface ForwardGroupBody {
  title: string;
  items: ForwardGroupItem[];
  /** 每个发送者名称对应一份创建时头像快照，按组合并一次下发而不是每条消息重复。 */
  avatars?: Record<string, string | null>;
}

/** 一页聊天记录共享的设备封包元数据：标题与发送者头像只在这里出现一次。 */
export interface ForwardGroupMeta {
  title: string;
  avatars: Record<string, string | null>;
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

/** 单次多选上限；逐条转发与合并转发共用同一个选择集合。 */
export const MAX_FORWARD_MESSAGES = 100;

// 搜索词和结果仅在设备封包内部出现。区间采用原文的 UTF-16 半开偏移
export type SearchRange = [number, number];
export type SearchPreferences = { gap: 0 | 2 | 6; order: 'relevance' | 'recent'; groups: boolean };
export const defaultSearchPreferences: SearchPreferences = { gap: 2, order: 'relevance', groups: true };
export const MAX_SEARCH_TEXT = 64;
export type SearchCommand =
  | { action: 'recent' | 'clear' | 'preferences' }
  | { action: 'remember' | 'forget'; conversation: string }
  | { action: 'configure'; preferences: SearchPreferences }
  | { action: 'query'; text: string; scope: 'all' | 'contacts' | 'records' | 'hits'; conversation?: string; cursor?: string };

export interface SearchPeer {
  id: string;
  username: string;
  nickname: string;
  usernameRanges: SearchRange[];
  nicknameRanges: SearchRange[];
  count: number;
}
export interface SearchHit {
  seq: number;
  sender: string;
  at: number;
  content: MessageContent;
  ranges: SearchRange[];
  snapshot?: { path: number[]; name: string; text: string; at: number; matches: number };
}
export interface SearchResult {
  preferences: SearchPreferences;
  contacts: SearchPeer[];
  records: SearchPeer[];
  hits: SearchHit[];
  next?: string;
  indexing?: boolean;
}
/** 一个聊天记录卡片里的消息条数上限。 */
export const MAX_FORWARD_GROUP_ITEMS = 100;
/** 卡片里所有文本快照的合计上限，超出整笔转发失败，不截断。 */
export const MAX_FORWARD_GROUP_TEXT = 256 * 1024;
/** 可打开的嵌套深度：更深的内层卡片可见但不能打开。 */
export const MAX_FORWARD_DEPTH = 3;
/** 卡片可见的预览行数；行内容按排版截断，不按字符数硬换行。 */
export const FORWARD_CARD_LINES = 4;
export const FORWARD_CARD_LINE_TEXT = 120;

/** 卡片只显示一行：折叠空白后超长部分用省略号，不切断代理对。 */
export function truncateForwardLine(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= FORWARD_CARD_LINE_TEXT) return compact;
  let cut = FORWARD_CARD_LINE_TEXT - 1;
  const code = compact.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return compact.slice(0, cut) + '…';
}

export function forwardCardPreview(items: readonly ForwardPreviewLine[]): ForwardPreviewLine[] {
  return items.slice(0, FORWARD_CARD_LINES).map(item => ({ name: item.name, text: truncateForwardLine(item.text) }));
}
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

/** 选择集合必须非空、去重、升序且不超过单次上限；越界整笔拒绝，不截断。 */
function validSelection(seqs: unknown): seqs is number[] {
  if (!Array.isArray(seqs) || !seqs.length || seqs.length > MAX_FORWARD_MESSAGES) return false;
  for (let index = 0; index < seqs.length; index += 1) {
    if (!validMessageSequence(seqs[index])) return false;
    if (index > 0 && (seqs[index] as number) <= (seqs[index - 1] as number)) return false;
  }
  return true;
}

export function mediaSummaryType(images: readonly ImageAttachment[]): MessageReplyHeader['reply_media'] {
  if (!images.length) return undefined;
  const stickers = images.filter(image => image.presentation === 'sticker').length;
  return stickers === 0 ? 'image' : stickers === images.length ? 'sticker' : 'mixed';
}

export function mediaSummaryLabel(type: MessageReplyHeader['reply_media']): string {
  if (type === 'sticker') return '[动画表情]';
  if (type === 'mixed') return '[图片][动画表情]';
  return type === 'image' ? '[图片]' : '';
}

/** Offsets address UTF-16 code units. Only the staged descriptor can supply the symbol or its span. */
export function validateStickerRanges(text: string, images: NonNullable<MessageContent['inline_media']>) {
  let end = 0;
  for (const {attachment, offset} of images) {
    const alt = attachment.lottie?.alt;
    if (offset < end || (alt && !text.startsWith(alt, offset))) throw Error('invalid_attachment');
    end = offset + (alt?.length ?? 0);
  }
}

export function replyMedia(content: MessageContent): Pick<MessageReplyHeader, 'reply_media' | 'covers' | 'image' | 'image_count'> {
  if (content.is_recalled || content.protected_by) return {};
  const images = placedImages(content);
  const media = images.filter(entry => !entry.attachment.lottie).map(entry => entry.attachment);
  const type = mediaSummaryType(media);
  const single = media.length === 1 ? media[0] : undefined;
  const covers = images.flatMap(({ offset, attachment: { id, lottie, outline } }) =>
    lottie && offset + lottie.alt.length <= 240
      ? [{ id, offset, alt: lottie.alt, ...(outline ? { outline } : {}) }]
      : []);
  return {
    ...(type ? { reply_media: type } : {}),
    ...(covers.length ? { covers } : {}),
    ...(single ? { image: { id: single.id, width: single.width, height: single.height } } : {}),
    ...(media.length > 1 ? { image_count: media.length } : {}),
  };
}

export function replySnapshot(content: MessageContent, seq: number, sender: string, at: number): MessageReplyHeader {
  const link = { reply_to_msg_id: seq, sender_account_id: sender, quote_text: '' };
  if (content.is_recalled) return link;
  if (content.protected_by) return maskedReply(link, content.protected_by);
  const quote_text = content.text.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '');
  return { ...link, at, quote_text, ...replyMedia(content) };
}

export function summaryCovers(content: MessageContent) {
  const { covers, reply_media } = replyMedia(content);
  const base = reply_media ? mediaSummaryLabel(reply_media).length + 1 : 0;
  return covers ? { covers: covers.map(item => ({ ...item, offset: item.offset + base })) } : {};
}

export function messageSummary(content: MessageContent): string {
  if (content.system?.kind === 'recall' || content.is_recalled) return '撤回了一条消息';
  if (content.system?.kind === 'friend_added') return '你们已成为好友';
  if (content.system?.kind === 'not_friends') return '请先添加对方为好友';
  if (content.forward_group) return '聊天记录';
  const prefix = mediaSummaryLabel(replyMedia(content).reply_media);
  const text = (prefix ? prefix + ' ' : '') + content.text;
  return text.trimEnd();
}

export const PROTOCOL_VERSION = 1;
export { MAX_IMAGE_UPLOAD_BYTES, MAX_GIF_AUTO_BYTES, MAX_GIF_FRAMES, MAX_GIF_PIXELS,
  imageTypes, imageSelectionError, isGif, normalizeGif } from './image-media.ts';

export interface MessageSettings {
  forward_privacy: boolean;
  desktop_sticker_direct: boolean;
  sticker_setting_available: boolean;
}

export interface ImageDownloadTicket {
  gif_tag?: string;
  content_tag?: string;
  mime?: ImageAttachment['mime'];
  source?: {conversation:string;seq:number};
  media_id: string;
  variant: 'preview' | 'original';
  key: string;
  object_key: string;
  size: number;
  sha256: string;
  direct_url: string | null;
}

export const MAX_STICKERS_PER_ACCOUNT = 100;
export const MAX_STICKER_PACKS = 100;
export type StickerIdentity = { pack: string; item: string; alt: string };
export type PackSticker = ImageAttachment & {
  lottie: StickerIdentity; name: string; group: number; outline: string;
  reaction?: { around: string; center?: string; restFrame: number };
};
export type ReactionCommand = { conversation_id: string } & (
  | { action: 'reaction.list'; seqs: number[] }
  | { action: 'reaction.set'; seq: number; previous: number; sticker: string | null }
  | { action: 'reaction.seen'; seen: [seq: number, revision: number][] }
);

export interface ReactionSnapshot {
  seq: number;
  revision: number;
  mine: number;
  seen: number;
  groups: { sticker: PackSticker; count: number; chosen: boolean; latest: number; actors?: string[] }[];
}

export interface ReactionUpdate {
  account: string;
  conversation_id: string;
  reactions: ReactionSnapshot[];
}

export function parseReaction(value: unknown): ReactionCommand | null {
  const body = value as Record<string, unknown> | null;
  if (!body || typeof body.conversation_id !== 'string'
    || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(body.conversation_id)) return null;
  const valid = (n: unknown) => validMessageSequence(n) && n !== Number.MAX_SAFE_INTEGER;
  switch (body.action) {
    case 'reaction.list':
      if (Array.isArray(body.seqs) && body.seqs.length && body.seqs.length <= 50
        && body.seqs.every(valid) && new Set(body.seqs).size === body.seqs.length) return value as ReactionCommand;
      break;
    case 'reaction.set':
      if (valid(body.seq) && (body.previous === 0 || valid(body.previous))
        && (body.sticker === null || (typeof body.sticker === 'string' && /^pack-[a-f0-9]{64}$/.test(body.sticker)))) return value as ReactionCommand;
      break;
    case 'reaction.seen':
      if (Array.isArray(body.seen) && body.seen.length && body.seen.length <= 50
        && body.seen.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(valid))
        && new Set(body.seen.map(pair => pair[0])).size === body.seen.length) return value as ReactionCommand;
  }
  return null;
}

export interface StickerPackSummary {
  id: string;
  title: string;
  version: string;
  revision: string;
  count: number;
  featured: PackSticker[];
}
export interface StickerPack {
  groups: string[];
  items: PackSticker[];
}
export interface StickerLibrary {
  installed: string[];
  archived: string[];
  large: boolean;
  dynamic: boolean;
}
export interface StickerDirectory extends StickerLibrary {
  packs: StickerPackSummary[];
}
export type StickerChange = { action: 'install' | 'archive' | 'remove'; pack: string }
  | { action: 'large' | 'dynamic'; enabled: boolean };

export interface StickerList {
  revision?: string;
  stickers: ImageAttachment[];
}

export type StickerUpdate = StickerList
  | { revision: string; unchanged: true }
  | { revision: string; base: string; order: string[]; added: StickerList['stickers'] };

export const MAX_PACK_TICKETS = 32;
export const MAX_PACK_OBJECTS = 8;
export const MAX_PACK_OBJECT_BYTES = 256 * 1024;
export type PackRequest = [id: string, variant: 'preview' | 'original'];
export type PackTicketResult = { tickets: (StickerDownloadTicket | null)[] } | { retryAfter: number };

export function parsePackRequests(value: unknown, action: 'stickers.objects' | 'stickers.tickets' = 'stickers.tickets'): PackRequest[] | null {
  const body = value as {action?:string; items?:unknown};
  if (body?.action !== action || !Array.isArray(body.items)
    || !body.items.length || body.items.length > (action === 'stickers.tickets' ? MAX_PACK_TICKETS : MAX_PACK_OBJECTS)) return null;
  if (!body.items.every(pair => Array.isArray(pair) && pair.length === 2
    && typeof pair[0] === 'string' && /^pack-[a-f0-9]{64}$/.test(pair[0])
    && (pair[1] === 'preview' || pair[1] === 'original'))) return null;
  return new Set(body.items.map(pair => pair.join('/'))).size === body.items.length ? body.items : null;
}

export interface StickerDownloadTicket {
  gif_tag?: string;
  content_tag?: string;
  mime?: ImageAttachment['mime'];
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
  // 仅由表情物化赋值。图片编码和对象摘要都不能决定展示用途。
  presentation?: 'sticker';
  lottie?: StickerIdentity;
  /** 24×24 单色透明度掩码，按行高位在前，仅随设备封包返回。 */
  outline?: string;
  width: number;
  height: number;
  bytes: number;
  mime: 'image/webp' | 'image/gif' | 'application/x-tgsticker';
}

/** Canonical avatar wire form shared by profiles, friend lists and conversation peers. */
export type AvatarData = DeviceCiphertext | null;

export type ClientFrame =
  | { type: 'auth'; request_id: string; token: string; device_id: string; protocol: number; inline_stickers?: boolean }
  | { type: 'sync.request'; request_id: string; cursors: Array<{ conversation_id: string; after_seq: number }>; bounded?: true }
  | { type: 'sync.accept'; request_id: string; token: string }
  | { type: 'stickers.tickets'; request_id: string; ciphertext: string }
  | { type: 'message.reaction'; request_id: string; ciphertext: string }
  | { type: 'message.view'; request_id: string; conversation_id: string; ciphertext: string }
  | { type: 'message.send'; request_id: string; client_msg_id: string; conversation_id: string; chat_type: ChatType; ciphertext: string }
  | { type: 'message.recall'; request_id: string; conversation_id: string; seq: number; ciphertext: string }
  | { type: 'message.forward'; request_id: string; client_msg_id: string; conversation_id: string;
      source_conversation_id: string; seqs: number[]; mode: 'single' | 'group'; include_source: boolean; ciphertext: string }
  | { type: 'message.delete'; request_id: string; conversation_id: string; seqs: number[]; ciphertext: string }
  | { type: 'message.restore'; request_id: string; conversation_id: string; seqs: number[]; ciphertext: string }
  | { type: 'sync.ack'; message_ids: string[] }
  | { type: 'message.read'; conversation_id: string; seq: number }
  | { type: 'ping'; nonce: string };

export type ServerFrame =
  | { type: 'connection.ready'; request_id: string; session_id: string; device_id: string; server_salt: string; protocol: number; pack_tickets?: boolean }
  | { type: 'sync.response'; request_id: string; messages: DeliveredMessage[]; conversations: ConversationState[]; deleted_messages?: DeletedMessageMark[];
      visibility?: DeviceCiphertext; more_pending?: true; checkpoint?: DeviceCiphertext;
      friends: FriendState[]; requests: FriendRequestState[]; presence: Record<string, Presence>; cursor: number }
  | { type: 'message.ack'; request_id: string; client_msg_id: string; server_msg_id: string; seq: number; duplicate?: boolean }
  | { type: 'stickers.tickets.result'; request_id: string; data: DeviceCiphertext }
  | { type: 'message.reaction.changed'; request_id?: string; data: DeviceCiphertext }
  | { type: 'message.recall.ack'; request_id: string }
  | { type: 'message.forward.ack'; request_id: string; seqs: number[]; duplicate?: boolean }
  | { type: 'message.delete.ack'; request_id: string; conversation_id: string; seqs: number[] }
  | { type: 'message.restore.ack'; request_id: string; conversation_id: string; seqs: number[] }
  /** 删除/恢复只属于执行账号自己的可见性变化，仅同步给同账号其他设备，绝不通知会话另一方。 */
  | { type: 'message-settings.changed' }
  | { type: 'stickers.changed'; packet: DeviceCiphertext }
  | { type:'devices.changed'; packet:DeviceCiphertext }
  | { type: 'plugins.changed'; conversation_id?: string; seqs?: number[]; plugin_id?: string; locked?: boolean }
  | { type: 'message.deleted'; conversation_id: string; seqs: number[] }
  | { type: 'message.restored'; conversation_id: string; seqs: number[] }
  | { type: 'sync.slice'; request_id: string; conversations: ConversationState[]; checkpoint: DeviceCiphertext }
  | { type: 'message.new'; message: DeliveredMessage }
  | { type: 'message.batch'; messages: DeliveredMessage[] }
  | { type: 'conversation.update'; conversation: ConversationState }
  | { type: 'presence.update'; account_id: string; status: Presence; devices: number }
  | { type: 'directory.changed'; data: DeviceCiphertext }
  | { type: 'friend.request'; request: FriendRequestState }
  | { type: 'friend.accepted'; friend: FriendState }
  | { type: 'friend.rejected'; account_id: string }
  | { type: 'friend.removed'; account_id: string }
  | { type: 'pong'; nonce: string }
  | { type: 'error'; request_id: string | null; code: ErrorCode; message: string };

export type ErrorCode =
  | 'auth_required' | 'auth_failed' | 'protocol_mismatch' | 'invalid_frame'
  | 'not_a_member' | 'not_friends' | 'secret_unsupported' | 'duplicate_conflict' | 'rate_limited'
  | 'plugin_limit' | 'invalid_reply' | 'invalid_attachment' | 'quota_exceeded' | 'recall_forbidden' | 'message_upgrade_pending' | 'server_busy' | 'internal'
  | 'reaction_unavailable' | 'reaction_changed' | 'invalid_forward' | 'forward_too_deep' | 'invalid_selection' | 'delete_forbidden';

export interface DeletedMessageMark {
  conversation_id: string;
  seq: number;
  deleted_at: number;
}

export interface DeliveredMessage {
  cache_tag?: string;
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

/** Sealed with the actual latest preview. Zero denotes an absent target. */
/** Sealed, page-sized index for the current visit. Earlier messages stay aggregated. */
export interface ReadingPage {
  first: number;
  last: number;
  before: number;
  count: number;
  reply: number;
  incoming: number[];
  replies: number[];
}

export interface UnreadNavigation {
  first: number;
  last: number;
  reply: number;
  pivot: number;
  above: number;
  above_reply: number;
}

export interface SyncCheckpoint {
  request_id: string;
  token: string;
  heads: { conversation_id: string; through: number }[];
}

/** A later summary page may cross a live message for the same conversation. */
export function mergeSummaryPage<T extends { conversation_id: string; last_seq: number }>(current: T[], page: T[]): T[] {
  const indexed = new Map(current.map(item => [item.conversation_id, item]));
  for (const item of page) {
    const previous = indexed.get(item.conversation_id);
    if (!previous || item.last_seq >= previous.last_seq) indexed.set(item.conversation_id, item);
  }
  return [...indexed.values()];
}

export function validView(value: unknown, conversation: string): value is {
  action: 'view'; conversation_id: string; pivot: number; visible: number[];
} {
  const view = value as Record<string, unknown> | null;
  return view?.action === 'view' && view.conversation_id === conversation
    && validMessageSequence(view.pivot) && view.pivot !== Number.MAX_SAFE_INTEGER
    && Array.isArray(view.visible) && view.visible.length <= 100
    && view.visible.every((seq, i, list) => validMessageSequence(seq) && seq !== Number.MAX_SAFE_INTEGER && (!i || seq > list[i - 1]));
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
        && (frame.inline_stickers === undefined || typeof frame.inline_stickers === 'boolean')
        && limit(frame.device_id, 64) && frame.protocol === PROTOCOL_VERSION ? frame as ClientFrame : null;
    case 'stickers.tickets':
    case 'message.reaction':
      return limit(frame.request_id, 64) && limit(frame.ciphertext, 8192)
        && Object.keys(frame).length === 3 ? frame as ClientFrame : null;
    case 'message.view':
      return limit(frame.request_id, 64) && limit(frame.conversation_id, 64) && limit(frame.ciphertext, 4096) ? frame as ClientFrame : null;
    case 'sync.accept':
      return limit(frame.request_id, 64) && limit(frame.token, 64) ? frame as ClientFrame : null;
    case 'sync.request':
      return (frame.bounded === undefined || frame.bounded === true) && limit(frame.request_id, 64) && Array.isArray(frame.cursors) && frame.cursors.length <= 200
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
    case 'message.forward':
      return limit(frame.request_id, 64) && limit(frame.client_msg_id, 64) && limit(frame.conversation_id, 64)
        && limit(frame.source_conversation_id, 64) && (frame.mode === 'single' || frame.mode === 'group')
        && typeof frame.include_source === 'boolean' && (frame.mode === 'single' || frame.include_source === true)
        && validSelection(frame.seqs) && limit(frame.ciphertext, 1_048_576) ? frame as ClientFrame : null;
    case 'message.delete':
      return !('scope' in frame) && limit(frame.request_id, 64) && limit(frame.conversation_id, 64)
        && validSelection(frame.seqs) && limit(frame.ciphertext, 1_048_576) ? frame as ClientFrame : null;
    case 'message.restore':
      return limit(frame.request_id, 64) && limit(frame.conversation_id, 64)
        && validSelection(frame.seqs) && limit(frame.ciphertext, 4096) ? frame as ClientFrame : null;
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
