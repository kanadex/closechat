import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOutbox, nextSendable, stickerPart, type OutboxView, type QueueCandidate } from '../../packages/frontend/src/outbox.ts';
import type { ChatSocket } from '../../packages/frontend/src/socket.ts';

const entry = (id: string, conversationId: string, at: number, extra: Partial<QueueCandidate> = {}): QueueCandidate =>
  ({ id, conversationId, at, ready: true, due: 0, ...extra });

test('one conversation never sends a later row before an earlier one', () => {
  const items = [entry('c3', 'chat-a', 3), entry('c1', 'chat-a', 1), entry('c2', 'chat-a', 2)];
  assert.equal(nextSendable(items, new Set(), 10)?.id, 'c1');
  assert.equal(nextSendable(items, new Set(['chat-a']), 10), undefined);
});

test('a slow upload in one conversation does not block another conversation', () => {
  const items = [entry('media', 'chat-a', 1, { ready: false }), entry('text', 'chat-b', 2)];
  assert.equal(nextSendable(items, new Set(), 10)?.id, 'text');
});

test('failed and backoff entries stay out of the queue until they are due again', () => {
  const items = [entry('failed', 'chat-a', 1, { failed: 'invalid_attachment' }),
    entry('waiting', 'chat-b', 2, { due: 5000 }), entry('ready', 'chat-c', 3)];
  assert.equal(nextSendable(items, new Set(), 1000)?.id, 'ready');
  assert.equal(nextSendable(items, new Set(), 6000)?.id, 'waiting');
});

test('equal timestamps fall back to the stable local id so order is deterministic', () => {
  const items = [entry('b', 'chat-a', 7), entry('a', 'chat-a', 7)];
  assert.equal(nextSendable(items, new Set(), 10)?.id, 'a');
});

test('a queued reply retains its target without duplicating the quoted text or media hint', async t => {
  const queue = createOutbox('reply-account', () => {}, () => undefined);
  t.after(() => queue.close());
  const reply = { reply_to_msg_id: 9, sender_account_id: 'peer', quote_text: 'original private caption', reply_media: 'image' as const };
  await queue.enqueue('reply-id', 'chat', { text: 'my reply', reply, images: [] });
  assert.deepEqual(queue.snapshot()[0]?.content, {
    text: 'my reply', reply_to: { reply_to_msg_id: 9, sender_account_id: 'peer', quote_text: '' },
  });
  assert.equal(reply.quote_text, 'original private caption');
});

test('mixed drafts preserve UTF-16 offsets and keep sticker references out of public snapshots', async t => {
  const queue = createOutbox('mixed-account', () => {}, () => undefined);
  t.after(() => queue.close());
  const secret = 'fixture-private-sticker-id';
  await queue.enqueue('mixed', 'chat', { text: '😸ok', images: [
    { name: '表情', data: new TextEncoder().encode(secret).buffer, width: 8, height: 4, offset: 2, sticker: true },
    { name: 'image.gif', data: new Uint8Array([5, 8]).buffer, width: 1, height: 1, offset: 4 },
  ] });
  assert.equal(JSON.stringify(queue.snapshot()).includes(secret), false);
  const [first, second] = await queue.bytes('mixed');
  assert.ok(first?.sticker);
  assert.equal(new TextDecoder().decode(first.data), secret);
  assert.equal(first.offset, 2);
  assert.equal(second?.sticker, undefined);
  assert.equal(second?.offset, 4);
});

test('a suspended upload owner loses its lease after takeover and the draft survives', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const queue = createOutbox('test-account', () => {}, () => undefined);
  t.after(() => queue.close());
  await queue.enqueue('message', 'chat', { text: 'draft', images: [
    { name: 'image.png', data: new Uint8Array([5, 8]).buffer, width: 1, height: 1, offset: 0 },
  ] });
  assert.equal(queue.claim('message', 'tab-a'), true);
  now += 14000;
  queue.renewClaim('message');
  now += 2000;
  assert.equal(queue.claim('message', 'tab-b'), false);
  now += 14000;
  assert.equal(queue.claim('message', 'tab-b'), true);
  assert.equal(queue.holds('message', 'tab-a'), false);
  assert.equal(queue.holds('message', 'tab-b'), true);
  assert.equal(queue.snapshot()[0]?.content.text, 'draft');
  assert.equal(queue.snapshot()[0]?.status, 'uploading');
  queue.releaseClaim('message');
  assert.equal(queue.claim('message', 'tab-c'), true);
});

test('direct sticker sends queue before materialization and only send the resulting media id', async t => {
  const sent: Array<{ conversationId: string; body: unknown; clientMsgId: string }> = [];
  let published: OutboxView[] = [];
  const socket = { hasSynced: true, sendMessage(conversationId: string, body: unknown, clientMsgId: string) {
    sent.push({ conversationId, body, clientMsgId });
    return clientMsgId;
  } } as unknown as ChatSocket;
  const queue = createOutbox('sticker-account', items => { published = items; }, () => socket);
  t.after(() => queue.close());
  const part = stickerPart({ id: 'private-sticker', kind: 'image', width: 120, height: 90, bytes: 50, mime: 'image/webp' }, 0);
  await queue.enqueue('sticker-entry', 'chat', { text: '', images: [part] });
  assert.equal(published[0]?.status, 'uploading');
  assert.equal(published[0]?.content.inline_media?.[0]?.attachment.presentation, 'sticker');
  assert.equal(JSON.stringify(published).includes('private-sticker'), false);
  assert.equal(sent.length, 0);
  const [pending] = await queue.bytes('sticker-entry');
  assert.ok(pending?.sticker);
  assert.equal(new TextDecoder().decode(pending.data), 'private-sticker');
  await queue.markUploaded('sticker-entry', 0, {
    id: 'media-1', kind: 'image', presentation: 'sticker', width: 120, height: 90, bytes: 50, mime: 'image/webp',
  });
  assert.equal(published[0]?.status, 'sending');
  assert.deepEqual(await queue.bytes('sticker-entry'), []);
  assert.deepEqual(published[0]?.files, [{ name: '表情', size: part.data.byteLength, progress: 1, uploaded: true }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.conversationId, 'chat');
  assert.deepEqual(sent[0]?.body, { text: '', media_id: 'media-1' });
});
