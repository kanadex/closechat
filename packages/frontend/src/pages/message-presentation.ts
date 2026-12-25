/* Presentation predicates for chat message rows. Keep pure so offline tests can import them without TSX. */
import { placedImages, type MessageContent } from '@closechat/shared/protocol';

/**
 * A message renders without a bubble only when it is exactly one image with no text and no quote.
 * Multi-image, captioned, quoted, and text-only messages keep the bubble.
 */
export function isBareImageMessage(message: Pick<MessageContent, 'text' | 'attachment' | 'inline_media' | 'reply_to'>): boolean {
  const images = placedImages(message);
  return images.length === 1 && (message.text.length === 0 || images[0]?.attachment.lottie?.alt === message.text) && !message.reply_to;
}
const shortEmoji = /^(?:\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200d\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20e3){1,3}$/u;
export function isLargeEmoji(text: string) {
  return text.length <= 96 && shortEmoji.test(text);
}
type Bounds = { top: number; bottom: number };

// 以可读区域而非整屏为基准。键盘唤出的长气泡菜单没有触点，取可见段中点。
export function bubbleMenuOffset(bubble: Bounds, viewport: Bounds, pointerY?: number): number | undefined {
  const height = viewport.bottom - viewport.top;
  const start = Math.max(bubble.top, viewport.top);
  const end = Math.min(bubble.bottom, viewport.bottom);
  if (end <= start || bubble.bottom - bubble.top <= Math.min(280, height * 0.55)) return;
  const y = pointerY ?? (start + end) / 2;
  return Math.max(start, Math.min(end, y)) - bubble.top;
}
