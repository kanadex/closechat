/*
 * Builds the wire projection of conversation metadata. Plaintext summaries and avatars
 * exist only inside the server; the wire form carries them as per-device ciphertext.
 */
import { placedImages, projectReply, validateStickerRanges, type ConversationState, type DeviceCiphertext, type MessageContent, type MessagePreview, type Presence, type StickerIdentity } from './protocol.ts';
import type { StoredConversationState } from './chat-store.ts';

export type DeviceSealer = (deviceId: string, plaintext: Uint8Array) => Promise<string>;

const encoder = new TextEncoder();

// An older renderer inserts every attachment at a zero-width position. Consume only the
// tagged spans in its display copy, after access checks and before versioning and sealing.
type DisplayMessage = MessageContent & { sticker_spans?: Array<StickerIdentity | null> };

export function projectMessageContent(content: MessageContent, inlineStickers: boolean): DisplayMessage {
  content = projectReply(content);
  if (inlineStickers || (!content.attachment?.lottie && !content.inline_media?.some(row => row.attachment.lottie))) return content;
  const images = placedImages(content);
  validateStickerRanges(content.text, images);
  let cursor = 0;
  let text = '';
  const adjusted = images.map(({ offset, attachment }) => {
    text += content.text.slice(cursor, offset);
    const { lottie, ...image } = attachment;
    cursor = offset + (lottie?.alt.length ?? 0);
    return { offset: text.length, attachment: image };
  });
  text += content.text.slice(cursor);
  const sticker_spans = images.map(({ attachment }) => attachment.lottie ?? null);
  return content.inline_media
    ? { ...content, text, sticker_spans, inline_media: adjusted }
    : { ...content, text, sticker_spans, attachment: adjusted[0]!.attachment };
}

// A page can be newer than the SharedWorker that negotiated its socket. Restore
// explicit spans by placement index only. Never infer identity from the text.
export function restoreMessageContent(value: DisplayMessage): MessageContent {
  value = projectReply(value);
  if (!value.sticker_spans) return value;
  const { sticker_spans, ...content } = value;
  const images = placedImages(content);
  if (images.length !== sticker_spans.length || !images.length) throw Error('invalid_attachment');
  let text = '';
  let cursor = 0;
  const restored = images.map(({ offset, attachment }, index) => {
    if (offset < cursor || offset > content.text.length) throw Error('invalid_attachment');
    text += content.text.slice(cursor,offset);
    cursor = offset;
    const lottie = sticker_spans[index];
    const position = text.length;
    if (lottie) text += lottie.alt;
    return { offset: position, attachment: lottie ? { ...attachment, lottie } : attachment };
  });
  text += content.text.slice(cursor);
  return content.inline_media
    ? { ...content, text, inline_media: restored }
    : { ...content, text, attachment: restored[0]!.attachment };
}

export async function sealValue(seal: DeviceSealer, deviceId: string, value: unknown): Promise<DeviceCiphertext> {
  return { ciphertext: await seal(deviceId, encoder.encode(JSON.stringify(value))) };
}

export async function projectAvatar(seal: DeviceSealer, avatar: string | null, deviceId: string): Promise<DeviceCiphertext | null> {
  return avatar === null ? null : sealValue(seal, deviceId, { avatar });
}

/** Presence is decoration; the preview and avatar are the only sealed payloads. */
export async function projectConversation(
  state: StoredConversationState, presence: Presence, deviceId: string, seal: DeviceSealer,
): Promise<ConversationState> {
  const preview = state.last_message;
  let lastMessage: MessagePreview | null = null;
  if (preview) {
    lastMessage = { seq: preview.seq, at: preview.at, sender_account_id: preview.sender_account_id,
      ciphertext: (await sealValue(seal, deviceId, {
        ...(preview.protected_by ? { text: '', protected_by: preview.protected_by } : { text: preview.text, ...(preview.covers ? { covers: preview.covers } : {}) }),
        ...(preview.navigation ? { navigation: preview.navigation } : {}),
      })).ciphertext };
  }
  return { ...state, presence,
    peer_avatar: await projectAvatar(seal, state.peer_avatar, deviceId),
    last_message: lastMessage };
}
