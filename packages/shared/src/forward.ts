/*
 * Builds forwarded message content for both stores: a single forwarded message keeps its text
 * and images as a clean message, while a merged forward becomes one chat-record card whose body
 * holds a bounded snapshot. Source attribution is an explicit opt-in capability; media ids are
 * reused verbatim, so forwarding never copies bytes.
 */
import {
  MAX_FORWARD_GROUP_ITEMS, MAX_FORWARD_GROUP_TEXT, MAX_FORWARD_DEPTH, forwardCardPreview, mediaSummaryLabel, mediaSummaryType, placedImages,
  type ForwardGroup, type ForwardGroupBody, type ForwardGroupItem, type ForwardSource, type ImageAttachment, type MessageContent,
} from './protocol.ts';

export interface ForwardSourceMessage {
  seq: number;
  senderAccountId: string;
  senderUsername?: string | undefined;
  senderName: string;
  senderAvatar?: string | null;
  at: number;
  content: MessageContent;
}

/** 系统行、已撤回和聊天记录卡片索引之外的普通内容才能进入选择集合。 */
export function isForwardable(content: MessageContent): boolean {
  if (content.system || content.is_recalled) return false;
  return Boolean(content.text) || placedImages(content).length > 0 || Boolean(content.forward_group);
}

const encoder = new TextEncoder();

/** 共享包不能依赖 Node 的 Buffer，两端都用同一段 UTF-8 计数。 */
function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function imageList(content: MessageContent): ImageAttachment[] {
  return placedImages(content).map(entry => entry.attachment);
}

/** 卡片与回收站都用这一份文本：图片只留类型，正文折叠空白。 */
export function forwardItemText(content: MessageContent): string {
  if (content.forward_group) return '聊天记录';
  if (imageList(content).some(image => image.lottie)) return content.text;
  const label = mediaSummaryLabel(mediaSummaryType(imageList(content)));
  return ((label ? label + ' ' : '') + content.text).replace(/\s+/g, ' ').trim();
}

export function forwardItemBody(item: Pick<ForwardGroupItem, 'text' | 'images'>): string {
  if (item.images.some(image => image.lottie)) return item.text;
  const label = mediaSummaryLabel(mediaSummaryType(item.images));
  if (!label) return item.text;
  if (item.text === label) return '';
  return item.text.startsWith(label + ' ') ? item.text.slice(label.length + 1) : item.text;
}

/**
 * 内层卡片一律按“父层深度 + 1”重算：超过可打开上限时保留可见摘要，但把 group_id 置空，
 * 服务端不会再下发它的正文，客户端据此把卡片显示为不可打开，而不是整笔拒绝转发。
 */
function nestedCard(content: MessageContent, parentDepth: number): ForwardGroup | undefined {
  const group = content.forward_group;
  if (!group) return undefined;
  const depth = parentDepth + 1;
  return {
    group_id: depth > MAX_FORWARD_DEPTH ? '' : group.group_id,
    title: group.title,
    depth,
    total: group.total,
    preview: group.preview,
  };
}

export function buildForwardSource(source: { senderAccountId: string; senderName: string;
  senderUsername?: string | undefined; senderAvatar?: string | null; conversationId: string; seq: number; at: number },
  revealSource: boolean): ForwardSource {
  return {
    display_name: source.senderName,
    conversation_id: source.conversationId,
    seq: source.seq,
    at: source.at,
    ...(source.senderUsername ? { account_username: source.senderUsername } : {}),
    ...(revealSource
      ? { account_id: source.senderAccountId }
      : { avatar: source.senderAvatar ?? null }),
    source_mode: revealSource ? 'live' : 'snapshot',
  };
}

export function buildForwardContent(source: { content: MessageContent; senderAccountId: string; senderName: string;
  senderUsername?: string | undefined; senderAvatar?: string | null; conversationId: string; seq: number; at: number }, revealSource: boolean,
  options: { includeSource?: boolean } = {}): MessageContent {
  const content: MessageContent = { text: source.content.text };
  const images = imageList(source.content);
  if (images.length) content.inline_media = placedImages(source.content).map(entry => entry);
  const forwarded = nestedCard(source.content, 0);
  if (forwarded) content.forward_group = forwarded;
  if (options.includeSource !== false) {
    content.forward_source = buildForwardSource(source, revealSource);
  }
  return content;
}

export interface GroupBuildInput {
  title: string;
  depth: number;
  sources: readonly ForwardSourceMessage[];
}

export interface GroupBuildResult {
  body: ForwardGroupBody;
  group: ForwardGroup;
}

/**
 * 合集的正文与卡片摘要来自同一份快照：条数、文本字节和深度必须全部在上限内，
 * 超限整笔失败而不是截断，否则用户会以为转发了全部内容。
 */
export function buildForwardGroup(input: GroupBuildInput): GroupBuildResult {
  if (input.depth < 1 || input.depth > MAX_FORWARD_DEPTH) throw new Error('forward_too_deep');
  if (!input.sources.length || input.sources.length > MAX_FORWARD_GROUP_ITEMS) throw new Error('invalid_forward');
  let bytes = 0;
  const items: ForwardGroupItem[] = input.sources.map(source => {
    const text = forwardItemText(source.content);
    bytes += utf8Bytes(text);
    const images = imageList(source.content);
    const nested = nestedCard(source.content, input.depth);
    return {
      name: source.senderName,
      text,
      at: source.at,
      avatar: source.senderAvatar ?? null,
      images,
      ...(images.some(image => image.lottie) ? {offsets: placedImages(source.content).map(entry => entry.offset)} : {}),
      ...(nested ? { nested } : {}),
    };
  });
  // 图片元数据也计入预算，避免整张卡片只留下无数图片引用却占满响应体积。
  bytes += items.reduce((total, item) => total + item.images.length * 64, 0);
  if (bytes > MAX_FORWARD_GROUP_TEXT) throw new Error('invalid_forward');
  return {
    body: { title: input.title, items },
    group: {
      group_id: '',
      title: input.title,
      depth: input.depth,
      total: items.length,
      preview: forwardCardPreview(items.map(item => ({ name: item.name, text: item.text }))),
    },
  };
}
