/* Presentation predicates for chat message rows. Keep pure so offline tests can import them without TSX. */
import { placedImages, type MessageContent } from '@closechat/shared/protocol';

/**
 * A message renders without a bubble only when it is exactly one image with no text and no quote.
 * Multi-image, captioned, quoted, and text-only messages keep the bubble.
 */
export function isBareImageMessage(message: Pick<MessageContent, 'text' | 'attachment' | 'inline_media' | 'reply_to'>): boolean {
  return placedImages(message).length === 1 && message.text.length === 0 && !message.reply_to;
}
