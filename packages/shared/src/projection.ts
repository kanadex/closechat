/*
 * Builds the wire projection of conversation metadata. Plaintext summaries and avatars
 * exist only inside the server; the wire form carries them as per-device ciphertext.
 */
import type { ConversationState, DeviceCiphertext, MessagePreview, Presence } from './protocol.ts';
import type { StoredConversationState } from './chat-store.ts';

export type DeviceSealer = (deviceId: string, plaintext: Uint8Array) => Promise<string>;

const encoder = new TextEncoder();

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
        ...(preview.protected_by ? { text: '', protected_by: preview.protected_by } : { text: preview.text }),
        ...(preview.navigation ? { navigation: preview.navigation } : {}),
      })).ciphertext };
  }
  return { ...state, presence,
    peer_avatar: await projectAvatar(seal, state.peer_avatar, deviceId),
    last_message: lastMessage };
}
