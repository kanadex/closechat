/*
 * 历史分页判据：首屏必须是最新一页，向上翻页以返回页的第一条为游标。
 * 夹具用内存仓储，与 MySQL 适配器保持同样的返回形状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHistoryWindow, resolveHistoryQuery, type HistoryQuery } from '../../packages/shared/src/chat-store.ts';
import { MemoryStore } from '../../packages/ws-server/src/memory-store.ts';
import { MySqlChatStore } from '../../packages/api-server/src/mysql-store.ts';
import { decodePlaintext, openMessage } from '../../packages/shared/src/crypto.ts';
type Pool = ConstructorParameters<typeof MySqlChatStore>[0];
import { mergeTimeline, resolveImagePreview, type TimelineMessage } from '../../packages/frontend/src/pages/chat-timeline.ts';

test('an initial page reads backwards from the newest message', () => {
  assert.deepEqual(resolveHistoryQuery({}), { limit: 50, order: 'descending' });
  assert.deepEqual(resolveHistoryQuery({ before_seq: '120' }), { beforeSeq: 120, limit: 50, order: 'descending' });
  assert.deepEqual(resolveHistoryQuery({ after_seq: '7' }), { afterSeq: 7, limit: 50, order: 'ascending' });
  assert.deepEqual(resolveHistoryQuery({ limit: '500' }), { limit: 50, order: 'descending' });
  assert.deepEqual(resolveHistoryQuery({ limit: '5' }), { limit: 5, order: 'descending' });
});

test('the first page contains the newest rows and never the oldest', async () => {
  const store = new MemoryStore();
  store.registerDevice('acc-a', 'dev-a');
  store.addConversation('conv-1', ['acc-a', 'acc-b']);
  for (let index = 1; index <= 120; index++) {
    await store.append({
      conversationId: 'conv-1', senderAccountId: 'acc-b', senderDeviceId: 'dev-b',
      clientMsgId: 'c-' + index, chatType: 'cloud', body: 'm' + index, now: index,
    });
  }
  const first = await store.history('conv-1', resolveHistoryQuery({}));
  assert.equal(first.length, 50);
  assert.equal(first[0]!.seq, 71);
  assert.equal(first.at(-1)!.seq, 120);

  const older = await store.history('conv-1', resolveHistoryQuery({ before_seq: String(first[0]!.seq) }));
  assert.equal(older.length, 50);
  assert.equal(older.at(-1)!.seq, 70);
  assert.equal(older[0]!.seq, 21);

  const catchUp = await store.history('conv-1', resolveHistoryQuery({ after_seq: '115' }));
  assert.deepEqual(catchUp.map(message => message.seq), [116, 117, 118, 119, 120]);
});

test('a quote on page 3 locates page 71 in two bounded queries then pages in either direction', async () => {
  const store = new MemoryStore();
  store.addConversation('conv-1', ['acc-a', 'acc-b']);
  const lastSeq = 3650;
  for (let seq = 1; seq <= lastSeq; seq++) {
    await store.append({ conversationId: 'conv-1', senderAccountId: 'acc-a', senderDeviceId: 'dev-a',
      clientMsgId: 'c-' + seq, chatType: 'cloud', body: 'message ' + seq, now: seq,
      ...(seq === 3529 ? { replySeq: 128 } : {}) });
  }
  const calls: HistoryQuery[] = [];
  const loader = { history(id: string, query: HistoryQuery) { calls.push(query); return store.history(id, query); } };
  const third = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({ before_seq: 3551 }), lastSeq);
  assert.ok(third);
  const anchor = third.messages.find(row => row.seq === 3529)?.content?.reply_to?.reply_to_msg_id;
  assert.equal(anchor, 128);
  calls.length = 0;
  const page = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({}), lastSeq, anchor);
  assert.ok(page?.hasOlder && page.hasNewer);
  assert.deepEqual(calls.map(({ beforeSeq, afterSeq, limit }) => [beforeSeq, afterSeq, limit]), [[129, undefined, 26], [undefined, 128, 26]]);
  assert.equal(page.messages.length, 50);
  assert.equal(page.messages[0]?.seq, 104);
  assert.equal(page.messages.at(-1)?.seq, 153);
  const older = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({ before_seq: 104 }), lastSeq);
  assert.equal(older?.messages.at(-1)?.seq, 103);
  const newer = await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({ after_seq: 153 }), lastSeq);
  assert.equal(newer?.messages[0]?.seq, 154);
  assert.equal(newer?.messages.at(-1)?.seq, 203);
  assert.equal(await readHistoryWindow(loader, 'conv-1', resolveHistoryQuery({}), lastSeq, 9999), null);
});

test('recall redaction wins over a stale history response and removes dependent snapshots', () => {
  const target: TimelineMessage = { seq: 2, key: 'message:2', own: true, at: 1, status: 'sent', text: 'secret' };
  const reply: TimelineMessage = { ...target, seq: 9, key: 'message:9', text: 'reply',
    reply_to: { reply_to_msg_id: 2, quote_text: 'selected quote', sender_account_id: 'acc-a',
      image: { id: 'private', width: 10, height: 20 }, covers: [{id:'private', offset:0, alt:'s'}], at: 1 } };
  const recalled = new Set([2]);
  const rows = mergeTimeline([target, reply], [], recalled);
  assert.equal(rows[0]?.text, '');
  assert.deepEqual(rows[1]?.reply_to, { reply_to_msg_id: 2, sender_account_id: 'acc-a', quote_text: '' });
  assert.deepEqual(mergeTimeline(rows, [reply], new Set())[1]?.reply_to, rows[1]?.reply_to);
  assert.equal(rows[1]?.reply_recalled, true);
  assert.equal(mergeTimeline(rows, [target], recalled)[0]?.is_recalled, true);
});

test('chat image geometry fits the visual area and clamps only extreme aspect ratios', () => {
  assert.deepEqual(resolveImagePreview(1, 1), resolveImagePreview(8192, 8192));
  assert.ok(resolveImagePreview(1, 1).width > 216);
  for (const [width, height, ratio] of [[2, 7, 2 / 7], [7, 2, 7 / 2], [3, 8, 3 / 8], [8, 3, 8 / 3], [1, 4096, 2 / 7], [4096, 1, 7 / 2]]) {
    const frame = resolveImagePreview(width!, height!);
    assert.equal(frame.ratio, ratio);
    assert.ok(frame.width <= 320 && frame.width / frame.ratio <= 390.001);
  }
});

test('overlapping history pages read each device key once and seal each row for its recipient', async () => {
  const keyMaterial = Buffer.alloc(32, 18).toString('base64url');
  const deviceKeys = new Map([['a', Buffer.alloc(256, 37)], ['b', Buffer.alloc(256, 38)]]);
  const sealed = new Map<string, Buffer>();
  let reads = 0;
  let active = 0;
  const keys = { async execute(sql: string, [id, , body]: [string, Buffer?, Buffer?]) {
    if (sql.startsWith('INSERT')) { sealed.set(id, body!); return [[]]; }
    reads++;
    assert.ok(++active <= 2, 'overlapping pages exceeded the bounded key pool');
    await Promise.resolve();
    active--;
    const key = sealed.get(id);
    return [key ? [{ sealed_key: key }] : []];
  } } as unknown as Pool;
  const business = { execute: async (sql:string) => sql.includes('FROM plugin_guards') ? [[]] : [[{ present: 1 }]] } as unknown as Pool;
  const store = new MySqlChatStore(business, keys, keyMaterial, keyMaterial);
  for (const [deviceId, authKey] of deviceKeys) await store.saveDeviceKey({ accountId: deviceId, deviceId, authKey });
  const rows = Array.from({ length: 50 }, (_, index) => ({
    conversation_id: 'conv', server_msg_id: String(index), seq: index + 1, sender_account_id: 'a',
    sender_device_id: 'a', chat_type: 'cloud' as const, body: '正文 ' + index, created_at: index,
  }));
  const [first, second] = await Promise.all([store.sealHistoryForDevice(rows, 'a'), store.sealHistoryForDevice(rows, 'b')]);
  assert.equal(reads, 2);
  assert.deepEqual(await store.sealHistoryForDevice([], 'a'), []);
  assert.equal(reads, 2);
  for (const [page, deviceId] of [[first, 'a'], [second, 'b']] as const) {
    assert.deepEqual(page.map(row => row.seq), rows.map(row => row.seq));
    assert.deepEqual(page.map(row => JSON.parse(decodePlaintext(openMessage(deviceKeys.get(deviceId)!,
      Buffer.from(row.ciphertext, 'base64'), 'server-to-client')).payload.toString()).text), rows.map(row => row.body));
  }
  await assert.rejects(store.sealHistoryForDevice(rows, 'missing'), /device_unknown/);
});
