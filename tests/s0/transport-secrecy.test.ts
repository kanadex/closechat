/*
 * 传输保密判据：会话摘要与头像只能以设备封包出现。明文只允许存在于服务端仓储和
 * 浏览器内存，任何线上 JSON 里出现 text 或 data:image 都算回归。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectAvatar, projectMessageContent, restoreMessageContent, projectConversation } from '../../packages/shared/src/projection.ts';
import { messageContent, type StoredConversationState } from '../../packages/shared/src/chat-store.ts';
import { maskedReply, messageSummary, replyMedia, summaryCovers, type ImageAttachment } from '../../packages/shared/src/protocol.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Stands in for a device key: base64 of the JSON, so the test can peel it back open. */
const fakeSeal = async (_deviceId: string, plaintext: Uint8Array): Promise<string> => Buffer.from(plaintext).toString('base64');
const unseal = (ciphertext: string): unknown => JSON.parse(decoder.decode(Buffer.from(ciphertext, 'base64')));

function state(overrides: Partial<StoredConversationState> = {}): StoredConversationState {
  return {
    conversation_id: 'conv', peer_account_id: 'peer', peer_username: 'kanadex', peer_nickname: 'kanadex',
    peer_avatar: 'data:image/webp;base64,AAAA', last_seq: 7, last_message_at: 5,
    last_message: { seq: 7, text: '这他妈是明文', at: 5, sender_account_id: 'peer' },
    unread: 0, is_friend: true, presence: 'unknown', ...overrides,
  };
}

test('conversation projection never exposes the summary text or avatar data URL', async () => {
  const wire = await projectConversation(state(), 'offline', 'device-a', fakeSeal);
  const json = JSON.stringify(wire);
  assert.equal(json.includes('这他妈是明文'), false, 'summary text must not appear in the wire JSON');
  assert.equal(json.includes('data:image/webp'), false, 'avatar data URL must not appear in the wire JSON');
  assert.equal('text' in (wire.last_message ?? {}), false);
  assert.equal(typeof wire.last_message?.ciphertext, 'string');
  assert.equal(typeof wire.peer_avatar?.ciphertext, 'string');
  assert.deepEqual(unseal(wire.last_message!.ciphertext), { text: '这他妈是明文' });
  assert.deepEqual(unseal(wire.peer_avatar!.ciphertext), { avatar: 'data:image/webp;base64,AAAA' });
});

test('only visible sticker spans carry their own outline inside the device preview', async () => {
  const sticker: ImageAttachment = {
    id: 'cover-a', kind: 'image', mime: 'application/x-tgsticker', presentation: 'sticker',
    width: 512, height: 512, bytes: 42, lottie: { pack: 'people', item: 'eyes', alt: '👀' },
  };
  const outline = Buffer.alloc(72, 42).toString('base64');
  const content = { text: '👀👀👀', inline_media: [
    { offset: 0, attachment: { ...sticker, outline } },
    { offset: 2, attachment: { ...sticker, id: 'legacy' } },
    { offset: 6, attachment: { id: 'photo', kind: 'image' as const, mime: 'image/webp' as const, width: 48, height: 48, bytes: 120 } },
  ] };
  const reply = replyMedia(content);
  assert.deepEqual(reply.image, { id: 'photo', width: 48, height: 48 });
  assert.deepEqual(reply.covers, [
    { id: 'cover-a', offset: 0, alt: '👀', outline },
    { id: 'legacy', offset: 2, alt: '👀' },
  ]);
  const text = messageSummary(content);
  assert.equal(text, '[图片] 👀👀👀');
  const preview = { ...state().last_message!, text, ...summaryCovers(content) };
  const wire = await projectConversation(state({ last_message: preview }), 'offline', 'device-a', fakeSeal);
  assert.doesNotMatch(JSON.stringify(wire), /outline|cover-a|covers/);
  assert.deepEqual(unseal(wire.last_message!.ciphertext), { text, covers: [
    { id: 'cover-a', offset: 5, alt: '👀', outline },
    { id: 'legacy', offset: 7, alt: '👀' },
  ] });
  const hidden = await projectConversation(state({ last_message: { ...preview, protected_by: 'lock' } }), 'offline', 'device-a', fakeSeal);
  assert.deepEqual(unseal(hidden.last_message!.ciphertext), { text: '', protected_by: 'lock' });
  assert.deepEqual(summaryCovers({ ...content, is_recalled: true }), {});
  assert.deepEqual(summaryCovers({ ...content, protected_by: 'lock' }), {});
  assert.equal(maskedReply({ ...reply, quote_text: text, sender_account_id: 'peer', reply_to_msg_id: 1 }, 'lock').covers, undefined);
});

test('recall strips every preview field before sealing and after opening older device packets', () => {
  const link = { reply_to_msg_id: 7, sender_account_id: 'peer' };
  const stale = { text: 'reply', reply_recalled: true, reply_to: { ...link, at: 100, quote_text: 'private',
    image: {id:'private-image', width:4, height:8}, covers:[{id:'private-pack',offset:0,alt:'p'}],
    protected_by:'provider', future_field:'private' } };
  const redacted = { text:'reply', reply_recalled:true, reply_to:{...link, quote_text:''} };
  for (const inline of [true,false]) assert.deepEqual(projectMessageContent(stale, inline), redacted);
  assert.deepEqual(restoreMessageContent(stale), redacted);
  assert.equal(stale.reply_to.quote_text, 'private');
});

test('the same state is sealed per device and stays readable after the seal', async () => {
  const wire = await projectConversation(state(), 'online', 'device-b', fakeSeal);
  assert.equal(wire.presence, 'online');
  assert.deepEqual(unseal(wire.last_message!.ciphertext), { text: '这他妈是明文' });
  const empty = await projectConversation(state({ last_message: null, peer_avatar: null }), 'unknown', 'device-a', fakeSeal);
  assert.equal(empty.last_message, null);
  assert.equal(empty.peer_avatar, null);
  assert.equal(await projectAvatar(fakeSeal, null, 'device-a'), null);
});

test('system and recall rows still travel as sealed message bodies', () => {
  const recalled = { text: '', system: { kind: 'recall' as const, target_seq: 3 } };
  const content = messageContent({ conversation_id: 'conv', server_msg_id: 'id', seq: 4,
    sender_account_id: 'peer', sender_device_id: 'device-b', chat_type: 'cloud', body: '', content: recalled, created_at: 1 });
  assert.equal(content.system?.kind, 'recall');
  assert.equal(content.text, '');
});
