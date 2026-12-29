import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FORWARD_CARD_LINES, FORWARD_CARD_LINE_TEXT, MAX_FORWARD_DEPTH, MAX_FORWARD_GROUP_ITEMS, MAX_FORWARD_MESSAGES,
  PROTOCOL_VERSION, forwardCardPreview, messageSummary, maskedReply, parseSendMessageBody, replyMedia, parseClientFrame, truncateForwardLine,
} from '../../packages/shared/src/protocol.ts';
import { buildForwardContent, buildForwardGroup, forwardItemBody, forwardItemText, isForwardable } from '../../packages/shared/src/forward.ts';
import { MemoryStore } from '../../packages/ws-server/src/memory-store.ts';
import { handleSocial, type SocialDeps } from '../../packages/api-server/src/social.ts';
import { EP } from '../../packages/shared/src/endpoints.ts';

const image = { id: '11111111-1111-7111-8111-111111111111', kind: 'image' as const, width: 4, height: 4, bytes: 64, mime: 'image/webp' as const };

test('presentation follows sticker materialization independently of MIME, deduplication and forwarding', () => {
  const sticker = { ...image, presentation: 'sticker' as const };
  const gif = { ...image, mime: 'image/gif' as const };
  for (const attachment of [image, gif]) {
    assert.equal(messageSummary({ text: '', attachment }), '[图片]');
    const content = { text: '收到', attachment: { ...attachment, presentation: 'sticker' as const } };
    assert.equal(messageSummary(content), '[动画表情] 收到');
    assert.deepEqual(replyMedia(content), { reply_media: 'sticker', image: { id: image.id, width: 4, height: 4 } });
    const source = { content, seq: 2, senderName: 'A', senderAccountId: 'acc-a', at: 42, conversationId: 'c' };
    assert.equal(messageSummary(buildForwardContent(source, false)), '[动画表情] 收到');
    const record = buildForwardGroup({ title: '聊天', depth: 1, sources: [source] }).body.items[0]!;
    assert.equal(record.images[0]?.presentation, 'sticker');
    assert.equal(record.text, '[动画表情] 收到');
    assert.equal(forwardItemBody(record), '收到');
  }
  const both = { text: '', inline_media: [{ offset: 0, attachment: gif }, { offset: 0, attachment: sticker }] };
  assert.equal(messageSummary(both), '[图片][动画表情]');
  assert.deepEqual(replyMedia(both), { reply_media: 'mixed', image_count: 2 });
  assert.equal(forwardItemBody({ text: forwardItemText(both), images: [gif, sticker] }), '');
  assert.equal(forwardItemBody({ text: '[图片]', images: [gif] }), '');
  assert.equal(forwardItemBody({ text: '[动画表情] 本文', images: [] }), '[动画表情] 本文');
  assert.equal(maskedReply({ reply_to_msg_id: 2, quote_text: '', sender_account_id: 'acc-a', ...replyMedia(both) }, 'plugin').reply_media, undefined);
  assert.deepEqual(parseSendMessageBody({ text: '', media_id: image.id, presentation: 'sticker' }),
    { text: '', media_id: image.id });
});

test('a card line keeps one line of text and never splits a surrogate pair', () => {
  const long = '字'.repeat(FORWARD_CARD_LINE_TEXT + 20);
  const cut = truncateForwardLine(long);
  assert.equal(cut.length, FORWARD_CARD_LINE_TEXT);
  assert.ok(cut.endsWith('…'));
  assert.equal(truncateForwardLine('  a\n\tb  '), 'a b');
  const pairs = '😀'.repeat(FORWARD_CARD_LINE_TEXT);
  const emojiCut = truncateForwardLine(pairs);
  assert.ok(emojiCut.endsWith('…'));
  assert.equal(emojiCut.slice(0, -1).length % 2, 0);
  assert.ok(!/[\uD800-\uDBFF]$/.test(emojiCut.slice(0, -1)));
});

test('a card preview never exceeds the visible line budget', () => {
  const lines = Array.from({ length: 9 }, (_, index) => ({ name: 'Lin', text: 'line ' + index }));
  const preview = forwardCardPreview(lines);
  assert.equal(preview.length, FORWARD_CARD_LINES);
  assert.deepEqual(preview.map(line => line.text), ['line 0', 'line 1', 'line 2', 'line 3']);
});

test('summaries name the card instead of leaking its body', () => {
  assert.equal(messageSummary({ text: '', forward_group: { group_id: 'g', title: '与 Lin 的聊天', depth: 1, total: 3, preview: [] } }), '聊天记录');
  assert.equal(messageSummary({ text: '原文', forward_source: { display_name: 'Lin', conversation_id: 'c', seq: 2, at: 1 } }), '原文');
  assert.equal(forwardItemText({ text: '图', inline_media: [{ offset: 1, attachment: image }] }), '[图片] 图');
  assert.equal(isForwardable({ text: '', system: { kind: 'friend_added' } }), false);
  assert.equal(isForwardable({ text: '', is_recalled: true }), false);
  assert.equal(isForwardable({ text: '', forward_group: { group_id: 'g', title: 't', depth: 1, total: 1, preview: [] } }), true);
});

test('a forwarded message defaults to live source attribution and can fall back to a name/avatar snapshot', () => {
  const source = { content: { text: '看图', inline_media: [{ offset: 2, attachment: image }] }, senderAccountId: 'acc-a',
    senderUsername: 'lin', senderName: 'Lin', senderAvatar: 'data:image/png;base64,avatar', conversationId: 'conv-1', seq: 7, at: 1000 };
  const revealed = buildForwardContent(source, true);
  assert.equal(revealed.forward_source?.account_id, 'acc-a');
  assert.equal(revealed.forward_source?.account_username, 'lin');
  assert.equal(revealed.forward_source?.source_mode, 'live');
  assert.equal(revealed.forward_source?.avatar, undefined, 'live source reads the current profile instead of storing an avatar snapshot');
  assert.equal(revealed.inline_media?.[0]?.attachment.id, image.id);
  const hidden = buildForwardContent(source, false);
  assert.equal(hidden.forward_source?.account_id, undefined);
  assert.equal(hidden.forward_source?.account_username, 'lin', 'snapshot keeps the stable username for homepage navigation');
  assert.equal(hidden.forward_source?.display_name, 'Lin');
  assert.equal(hidden.forward_source?.avatar, 'data:image/png;base64,avatar');
  assert.equal(hidden.forward_source?.source_mode, 'snapshot');
  assert.equal(hidden.forward_source?.seq, 7);
  const clean = buildForwardContent(source, true, { includeSource: false });
  assert.equal(clean.forward_source, undefined);
});

test('a merged forward is bounded and clamps the nested card at the depth limit', () => {
  const inner = { text: '', forward_group: { group_id: 'g-inner', title: '与 Lin 的聊天', depth: 1, total: 1, preview: [] } };
  const source = [
    { seq: 1, senderAccountId: 'acc-a', senderName: 'Lin', at: 1, content: { text: '第一层' } },
    { seq: 2, senderAccountId: 'acc-a', senderName: 'Lin', at: 2, content: inner },
  ];
  const openable = buildForwardGroup({ title: '与 Lin 的聊天', depth: MAX_FORWARD_DEPTH - 1, sources: source });
  assert.equal(openable.body.items[1]?.nested?.depth, MAX_FORWARD_DEPTH);
  assert.equal(openable.body.items[1]?.nested?.group_id, 'g-inner');
  const clamped = buildForwardGroup({ title: '与 Lin 的聊天', depth: MAX_FORWARD_DEPTH, sources: source });
  assert.equal(clamped.body.items[1]?.nested?.depth, MAX_FORWARD_DEPTH + 1);
  assert.equal(clamped.body.items[1]?.nested?.group_id, '', 'a card past the open depth stays visible but cannot be opened');
  assert.equal(clamped.body.items[0]?.nested, undefined);

  assert.throws(() => buildForwardGroup({ title: 't', depth: 1, sources: Array.from({ length: MAX_FORWARD_GROUP_ITEMS + 1 },
    (_, index) => ({ seq: index + 1, senderAccountId: 'acc-a', senderName: 'Lin', at: index, content: { text: 'x' } })) }),
  /invalid_forward/);
  assert.throws(() => buildForwardGroup({ title: 't', depth: MAX_FORWARD_DEPTH + 1, sources: [
    { seq: 1, senderAccountId: 'acc-a', senderName: 'Lin', at: 1, content: { text: 'x' } }] }), /forward_too_deep/);
  assert.throws(() => buildForwardGroup({ title: 't', depth: 1, sources: [
    { seq: 1, senderAccountId: 'acc-a', senderName: 'Lin', at: 1, content: { text: 'a'.repeat(300_000) } }] }), /invalid_forward/);
});

test('forward frames require an ascending bounded selection and an explicit attribution choice', () => {
  const base = { type: 'message.forward', request_id: 'r', client_msg_id: 'c', conversation_id: 't',
    source_conversation_id: 's', mode: 'group', include_source: true, ciphertext: 'AAAA' };
  assert.ok(parseClientFrame({ ...base, seqs: [1, 2] }));
  assert.equal(parseClientFrame({ ...base, seqs: [] }), null);
  assert.equal(parseClientFrame({ ...base, seqs: [2, 1] }), null);
  assert.equal(parseClientFrame({ ...base, seqs: [1, 1] }), null);
  assert.equal(parseClientFrame({ ...base, seqs: Array.from({ length: MAX_FORWARD_MESSAGES + 1 }, (_, index) => index + 1) }), null);
  assert.equal(parseClientFrame({ ...base, mode: 'both', seqs: [1] }), null);
  assert.ok(parseClientFrame({ ...base, mode: 'single', include_source: false, seqs: [1] }));
  assert.equal(parseClientFrame({ ...base, include_source: false, seqs: [1] }), null, 'merged records always include source attribution');
  assert.equal(parseClientFrame({ ...base, include_source: 'yes', seqs: [1] }), null);
  assert.ok(parseClientFrame({ type: 'message.delete', request_id: 'r', conversation_id: 'c', seqs: [3], ciphertext: 'AA' }));
  assert.equal(parseClientFrame({ type: 'message.delete', request_id: 'r', conversation_id: 'c', seqs: [3], scope: 'both', ciphertext: 'AA' }), null);
  assert.equal(parseClientFrame({ type: 'message.delete', request_id: 'r', conversation_id: 'c', seqs: [3], scope: 'me', ciphertext: 'AA' }), null);
  assert.ok(parseClientFrame({ type: 'message.restore', request_id: 'r', conversation_id: 'c', seqs: [3], ciphertext: 'AA' }));
  assert.ok(parseClientFrame({ type: 'auth', request_id: 'r', token: 't', device_id: 'd', protocol: PROTOCOL_VERSION }));
});

test('the chat-record detail route seals one level for members and refuses outsiders', async () => {
  const conversationId = '11111111-1111-7111-8111-111111111111';
  const store = new MemoryStore();
  store.addConversation(conversationId, ['alice', 'bob']);
  for (const [index, body] of ['one', 'two'].entries()) {
    await store.append({ conversationId, senderAccountId: 'alice', senderDeviceId: 'dev-a', clientMsgId: 'm' + index,
      chatType: 'cloud', body, now: 1000 + index });
  }
  const forwarded = await store.forward({
    conversationId, sourceConversationId: conversationId, senderAccountId: 'alice', senderDeviceId: 'dev-a',
    clientMsgId: 'forward-1', seqs: [1, 2], mode: 'group', includeSource: true, now: 2000,
  });
  const groupId = forwarded.messages[0]?.content?.forward_group?.group_id;
  assert.ok(groupId);
  const deps = {
    store,
    sealForDevice: async (_deviceId: string, plaintext: Buffer) => plaintext.toString('base64'),
    presence: async () => ({ alice: 'offline' }),
  } as unknown as SocialDeps;
  const ctx: any = { path: EP.conversations.messages(conversationId), method: 'GET', query: { forward_group: groupId! },
    request: { body: {} }, state: { requestId: 'r1' } };
  assert.equal(await handleSocial(ctx, deps, { sub: 'bob', deviceId: 'dev-b' }), true);
  assert.equal(ctx.body.code, 0);
  assert.equal(ctx.body.data.messages.length, 2);
  assert.equal(ctx.body.data.conversation.presence, 'offline');
  const decoded = ctx.body.data.messages.map((message: { ciphertext: string }) =>
    JSON.parse(Buffer.from(message.ciphertext, 'base64').toString('utf8')));
  assert.deepEqual(decoded.map((item: { text: string }) => item.text), ['one', 'two']);
  assert.deepEqual(decoded.map((item: { forward_sender_name: string }) => item.forward_sender_name), ['alice', 'alice']);
  const meta = JSON.parse(Buffer.from(ctx.body.data.forward_meta, 'base64').toString('utf8'));
  assert.deepEqual(meta, { title: 'alice 与 bob', avatars: {} });
  assert.equal(JSON.stringify(ctx.body.data.messages).includes('two'), false, 'snapshot plaintext must stay inside the device packet');
  const denied: any = { path: EP.conversations.messages(conversationId), method: 'GET', query: { forward_group: groupId! },
    request: { body: {} }, state: { requestId: 'r2' } };
  assert.equal(await handleSocial(denied, deps, { sub: 'charlie', deviceId: 'dev-c' }), true);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'not_a_member');
});

test('the message trash route seals bodies and pages with a stable cursor', async () => {
  const conversationId = '11111111-1111-7111-8111-111111111111';
  const conversationId2 = '22222222-2222-7222-8222-222222222222';
  const store = new MemoryStore();
  store.addConversation(conversationId, ['alice', 'bob']);
  store.addConversation(conversationId2, ['alice', 'bob']);
  for (const [index, body] of ['one', 'two'].entries()) {
    await store.append({ conversationId, senderAccountId: 'alice', senderDeviceId: 'dev-a', clientMsgId: 't' + index,
      chatType: 'cloud', body, now: 1000 + index });
  }
  await store.deleteMessages({ conversationId, accountId: 'bob', seqs: [1], now: 5000 });
  await store.deleteMessages({ conversationId, accountId: 'bob', seqs: [2], now: 6000 });
  const deps = {
    store,
    history: async (messages: any[], deviceId: string) => messages.map(message => ({
      seq: message.seq, sender: message.sender_account_id, at: message.created_at,
      ciphertext: Buffer.from(JSON.stringify({ deviceId, content: message.content ?? { text: message.body } })).toString('base64'),
    })),
  } as unknown as SocialDeps;
  const request = (query: Record<string, string>) => {
    const ctx: any = { path: EP.messageTrash, method: 'GET', query, request: { body: {} }, state: { requestId: 'trash' } };
    return handleSocial(ctx, deps, { sub: 'bob', deviceId: 'dev-b' }).then(() => ctx);
  };
  const first = await request({ limit: '1' });
  assert.equal(first.body.code, 0);
  assert.equal(first.body.data.items.length, 1);
  assert.equal(first.body.data.items[0].seq, 2);
  assert.equal(first.body.data.items[0].deleted_at, 6000);
  assert.equal(typeof first.body.data.next_before, 'string');
  const second = await request({ limit: '1', before: first.body.data.next_before });
  assert.equal(second.body.data.items.length, 1);
  assert.equal(second.body.data.items[0].seq, 1);
  assert.equal(second.body.data.next_before, null);
  await store.append({ conversationId: conversationId2, senderAccountId: 'alice', senderDeviceId: 'dev-a', clientMsgId: 't2',
    chatType: 'cloud', body: 'other', now: 3000 });
  await store.deleteMessages({ conversationId: conversationId2, accountId: 'bob', seqs: [1], now: 7000 });
  const scoped = await request({ conversation_id: conversationId2 });
  assert.deepEqual(scoped.body.data.items.map((item: { seq: number }) => item.seq), [1]);
  assert.equal(scoped.body.data.items[0].conversation_id, conversationId2);
  const since = await request({ since: '6500' });
  assert.deepEqual(since.body.data.items.map((item: { seq: number }) => item.seq), [1]);
  assert.equal(since.body.data.items[0].conversation_id, conversationId2);
  const until = await request({ until: '6500' });
  assert.deepEqual(until.body.data.items.map((item: { seq: number; conversation_id: string }) => [item.conversation_id, item.seq]),
    [[conversationId, 2], [conversationId, 1]]);
  assert.equal(JSON.stringify(first.body.data).includes('two'), false, 'message body must stay inside the sealed ciphertext');
  const invalid = await request({ before: 'not-a-cursor' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'invalid_request');
  assert.equal((await request({ conversation_id: 'nope' })).status, 400);
  assert.equal((await request({ since: 'nope' })).status, 400);
  assert.equal((await request({ since: '7000', until: '7000' })).status, 400);
});

test('message settings store and validate the forward source privacy flag', async () => {
  let stored = 0, direct = 0;
  const events: unknown[] = [];
  const pool = {
    execute: async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT forward_privacy')) {
        assert.equal(params[0], 'alice');
        return [[{ forward_privacy: stored, desktop_sticker_direct: direct }], []];
      }
      if (sql.startsWith('UPDATE users SET desktop_sticker_direct')) {
        assert.equal(params[1], 'alice');
        direct = Number(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith('UPDATE users SET forward_privacy')) { stored = Number(params[0]); return [{ affectedRows: 1 }, []]; }
      throw new Error('unexpected SQL');
    },
  };
  const deps = { pool, events: { toAccount(id: string, frame: unknown) { events.push([id, frame]); } } } as unknown as SocialDeps;
  const call = async (method: 'GET' | 'PUT', body: Record<string, unknown> = {}) => {
    const ctx: any = { path: EP.messageSettings, method, query: {}, request: { body }, state: { requestId: 'settings' } };
    await handleSocial(ctx, deps, { sub: 'alice', deviceId: 'dev-a' });
    return ctx;
  };
  assert.equal((await call('GET')).body.data.forward_privacy, false);
  assert.equal((await call('GET')).body.data.desktop_sticker_direct, false);
  const updated = await call('PUT', { forward_privacy: true });
  assert.equal(updated.body.code, 0);
  assert.equal(updated.body.data.forward_privacy, true);
  assert.equal(stored, 1);
  assert.equal((await call('GET')).body.data.forward_privacy, true);
  const saved = await call('PUT', { desktop_sticker_direct: true });
  assert.deepEqual(saved.body.data, { forward_privacy: true, desktop_sticker_direct: true, sticker_setting_available: true });
  assert.deepEqual((await call('GET')).body.data, saved.body.data);
  for (const patch of [{ desktop_sticker_direct: 'true' }, { desktop_sticker_direct: false, forward_privacy: false }, { admin: true }, {}])
    assert.equal((await call('PUT', patch)).status, 400);
  deps.stickerSettingAvailable = false;
  assert.deepEqual((await call('GET')).body.data, { forward_privacy: true, desktop_sticker_direct: false, sticker_setting_available: false });
  assert.equal((await call('PUT', { desktop_sticker_direct: false })).status, 409);
  assert.equal(direct, 1);
  assert.deepEqual(events, Array(2).fill(['alice', { type: 'message-settings.changed' }]));
  const invalid = await call('PUT', { forward_privacy: 'yes' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'invalid_request');
});
