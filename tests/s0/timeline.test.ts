/*
 * 时间线投影与窗口判据：撤回行必须落在原消息的位置，锚点缺失时退回自己的序号，
 * 以及窗口只挂载视口附近的行。夹具体积用 3650 条消息，和真实会话的规模一致。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readingShift, buildDisplayRows, rowSequence, type DisplayRow } from '../../packages/frontend/src/pages/timeline-rows.ts';
import { TimelineLayout } from '../../packages/frontend/src/pages/timeline-layout.ts';
import { timelineGapMs } from '../../packages/shared/src/time-format.ts';
import { acknowledgePending, maskTimeline, mergeTimeline, projectLocalReplies, replyPreview, windowVisibility, type TimelineMessage } from '../../packages/frontend/src/pages/chat-timeline.ts';

const DAY = 86_400_000;

test('reconnect preserves history, masks remote targets and requests only released projections', () => {
  const original = message(250, { text: 'hidden' });
  const reply = message(300, { reply_to: { reply_to_msg_id: 1, sender_account_id: 'a', quote_text:'old' } });
  const rows = [original, reply, message(301)];
  const clear = windowVisibility('a', { marks: [] });
  assert.equal(clear.mask(rows), rows);
  assert.deepEqual(rows.filter(clear.needsHistory), []);
  const policy = windowVisibility('A', {marks:[['b',301,'other'],['a',1,'third'],['a',250,'z'],['a',250,'a']]});
  const masked = policy.mask(rows);
  assert.equal(masked[0]?.text, '');
  assert.equal(masked[0]?.protected_by, 'a');
  assert.equal(masked[1]?.reply_to?.quote_text, '');
  assert.equal(masked[1]?.reply_to?.protected_by, 'third');
  assert.equal(masked[2], rows[2]);
  assert.equal(policy.mask(masked), masked);
  assert.deepEqual(masked.filter(policy.needsHistory), []);
  assert.deepEqual(masked.filter(clear.needsHistory).map(row => row.seq), [250,300]);
  assert.deepEqual(masked.filter(windowVisibility('a').needsHistory), masked);
});

test('protection masks distant quote previews while preserving links, row keys and the reply itself', () => {
  const link = { reply_to_msg_id: 2, sender_account_id: 'acc-b', quote_text: '' };
  const original = message(2, { text: 'private' });
  const reply = message(3650, { reply_to: { ...link, quote_text: 'private', reply_media: 'image' } });
  const other = message(3651);
  const changed = new Set([2]);
  const result = maskTimeline([reply, other], changed, 'third.party');
  const masked = { ...link, protected_by: 'third.party' };
  assert.deepEqual(result[0], { ...reply, reply_to: masked });
  assert.equal(result[1], other);
  assert.equal(maskTimeline(result, changed, 'third.party'), result);
  assert.deepEqual(replyPreview(link, { ...original, protected_by: 'third.party' }), masked);
  assert.equal(replyPreview(link, original).quote_text, 'private');
  assert.deepEqual(mergeTimeline(result, [reply], new Set()), [reply, other]);
  assert.equal(maskTimeline([original, reply], new Set([2, 3650]), 'third.party')[1]?.reply_to, undefined);
});

function message(seq: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage {
  return { key: 'message:' + seq, seq, own: false, from: 'acc-b', at: seq * 1000, status: 'sent', text: 'm' + seq, ...overrides };
}

test('a pending quote and its ACK show the same preview until the server supplies its own projection', () => {
  const peer = message(8, { text: '对方的消息' });
  const link = { reply_to_msg_id: 8, sender_account_id: peer.from, quote_text: '' };
  const pending = message(Number.MAX_SAFE_INTEGER, { own: true, status: 'sending', key: 'local:test', reply_to: link });
  const ack = acknowledgePending(pending, 9);
  const window = [peer, ack];
  const before = projectLocalReplies([peer], [pending])[1]!;
  const after = projectLocalReplies(window, [])[1]!;
  assert.equal(before.reply_to?.quote_text, peer.text);
  assert.deepEqual(before.reply_to, after.reply_to);
  assert.equal(after.key, before.key);
  assert.equal(after.status, 'sent');
  assert.equal(link.quote_text, '');
  assert.equal(ack.reply_to, link);
  const echo = message(9, { reply_to: { ...link, quote_text: '服务端投影' } });
  const merged = mergeTimeline(window, [echo], new Set());
  assert.equal(projectLocalReplies(merged, []), merged);
  assert.equal(merged[1]?.key, pending.key);
  assert.equal(merged[1]?.awaitingReplyProjection, undefined);
  assert.equal(merged[1]?.reply_to?.quote_text, '服务端投影');
  assert.deepEqual(mergeTimeline(merged, [ack], new Set()), merged);
  assert.deepEqual(mergeTimeline([peer, echo], [ack], new Set()), [peer, echo]);
});

test('local ACK previews respect visibility changes, recalls and unloaded targets without retaining copies', () => {
  const peer = message(1, { text: '只允许从当前窗口读取' });
  const pending = message(Number.MAX_SAFE_INTEGER, { reply_to: { reply_to_msg_id: 1, sender_account_id: peer.from, quote_text: '' } });
  const ack = acknowledgePending(pending, 2);
  const concealed = maskTimeline([peer, ack], new Set([1]), 'test.provider');
  const hidden = { ...ack.reply_to, protected_by: 'test.provider' };
  assert.deepEqual(projectLocalReplies(concealed, [pending]).slice(1).map(item => item.reply_to), [hidden, hidden]);
  assert.deepEqual(projectLocalReplies([peer, concealed[1]!], [])[1]?.reply_to, hidden);
  const recall = mergeTimeline([peer, ack], [], new Set([1]));
  for (const row of projectLocalReplies(recall, [pending]).slice(1)) {
    assert.equal(row.reply_recalled, true);
    assert.equal(row.reply_to?.quote_text, '');
  }
  assert.equal(projectLocalReplies([ack], [pending]).some(row => row.reply_to?.quote_text), false);
  assert.ok(projectLocalReplies([ack], [pending], new Set([1])).every(row => row.reply_recalled && !row.reply_to?.quote_text));
  assert.equal(projectLocalReplies([peer, maskTimeline([ack], new Set([2]))[0]!], [])[1]?.reply_to, undefined);
  assert.equal(acknowledgePending(message(2), 3).awaitingReplyProjection, undefined);
});

const carrier = (seq: number, target: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage => ({
  key: 'message:' + seq, seq, own: true, from: 'acc-a', at: seq * 1000, status: 'sent', text: '',
  system: { kind: 'recall', target_seq: target }, anchor: target, ...overrides,
});

test('a recall line replaces the message it targets and never renders at the carrier position', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: 0 }),
    message(3, { at: 0, is_recalled: true }),
    message(4, { at: 0 }),
    carrier(5, 3),
  ]);
  assert.deepEqual(rows.filter(row => row.kind !== 'divider').map(row => row.kind === 'notice' ? 'recall@' + row.seq : 'm' + row.message.seq),
    ['m1', 'm2', 'recall@3', 'm4']);
  const line = rows.find(row => row.kind === 'notice');
  assert.ok(line && line.kind === 'notice');
  assert.deepEqual(line.system, { kind: 'recall', target_seq: 3 });
  assert.equal(line.from, 'acc-b');
});

test('a non-recall system row pinned to an anchor renders after the anchor', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: 0 }),
    { key: 'message:9', seq: 9, own: false, from: 'acc-b', at: 0, status: 'sent', text: '',
      system: { kind: 'friend_added' }, anchor: 2 },
  ]);
  assert.deepEqual(rows.filter(row => row.kind !== 'divider').map(row => row.kind === 'notice' ? 'system@' + row.seq : 'm' + row.message.seq),
    ['m1', 'm2', 'system@9']);
});

test('an anchored row falls back to its own slot when the anchor is not loaded', () => {
  const rows = buildDisplayRows([
    message(6, { at: 0 }),
    { key: 'message:9', seq: 9, own: false, from: 'acc-b', at: 0, status: 'sent', text: '',
      system: { kind: 'friend_added' }, anchor: 2 },
  ]);
  assert.deepEqual(rows.filter(row => row.kind !== 'divider').map(row => row.kind === 'notice' ? 'system@' + row.seq : 'm' + row.message.seq),
    ['m6', 'system@9']);
});

const label = (row: DisplayRow): string =>
  row.kind === 'divider' ? 'divider:' + row.separator
    : row.kind === 'message' ? 'm' + row.message.seq
      : row.kind === 'notice' ? 'recall@' + row.seq : 'edge';

test('day dividers follow the slot a row occupies', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: DAY }),
    message(3, { at: DAY, is_recalled: true }),
    carrier(4, 3),
  ], { timeZone: 'UTC' });
  assert.deepEqual(rows.map(label), ['divider:day', 'm1', 'divider:day', 'm2', 'recall@3']);
});

test('a long silence inside one day opens a block, a short one does not', () => {
  const base = Date.parse('2026-12-13T08:00:00Z');
  const rows = buildDisplayRows([
    message(1, { at: base }),
    message(2, { at: base + 60_000 }),
    message(3, { at: base + 60_000 + timelineGapMs }),
    message(4, { at: base + DAY }),
  ], { timeZone: 'UTC' });
  assert.deepEqual(rows.map(label),
    ['divider:day', 'm1', 'm2', 'divider:gap', 'm3', 'divider:day', 'm4']);
});
test('an unusable instant does not turn every later row into a calendar change', () => {
  const base = Date.parse('2026-12-13T08:00:00Z');
  const rows = buildDisplayRows([
    message(1, { at: base }),
    message(2, { at: Number.NaN }),
    message(3, { at: base + 30_000 }),
    message(4, { at: base + 60_000 }),
  ], { timeZone: 'UTC' });
  assert.deepEqual(rows.map(label), ['divider:day', 'm1', 'm2', 'm3', 'm4']);
});

test('a system row never splits or duplicates the day it belongs to', () => {
  const base = Date.parse('2026-12-13T08:00:00Z');
  const rows = buildDisplayRows([
    message(1, { at: base }),
    { key: 'message:9', seq: 9, own: false, from: 'acc-b', at: base + 1_000, status: 'sent', text: '',
      system: { kind: 'friend_added' }, anchor: 1 },
  ], { timeZone: 'UTC' });
  assert.deepEqual(rows.map(label), ['divider:day', 'm1', 'recall@9']);
});

test('a merged timeline keeps the redaction and the writer identity', () => {
  const rows = mergeTimeline([message(1), message(2, { reply_to: { reply_to_msg_id: 1, quote_text: 'q', sender_account_id: 'acc-b' } })],
    [], new Set([1]));
  assert.equal(rows[0]?.is_recalled, true);
  assert.equal(rows[0]?.from, 'acc-b');
  assert.equal(rows[1]?.reply_recalled, true);
});

/*
 * 时间线投影与窗口判据：撤回行必须落在原消息的位置，锚点缺失时退回自己的序号，
 * 以及窗口只挂载视口附近的行。夹具体积用 3650 条消息，和真实会话的规模一致。
 */

test('a committed row is never duplicated by a later history delivery', () => {
  const committed = { key: 'local:client-1', seq: 42, own: true, from: 'acc-a', at: 1000, status: 'sent' as const,
    clientMsgId: 'client-1', text: 'same row' };
  const fromHistory = { key: 'message:42', seq: 42, own: true, from: 'acc-a', at: 1000, status: 'sent' as const, text: 'same row' };
  const rows = mergeTimeline([committed], [fromHistory], new Set());
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.key, 'local:client-1');
});

test('reading anchor follows the next surviving row across reflows, removals and page boundaries',()=>{
  const sizes=(...rows:[string,number][])=>rows.map(([key,height])=>({key,height,message:key!=='day'}));
  const before=sizes(['a',64],['day',30],['b',1800],['c',60],['d',52]);
  const short=sizes(['a',64],['day',30],['b',40],['c',60],['d',52]);
  assert.equal(readingShift(before,short,1910),-1760);
  const reactions=sizes(['a',100],['day',30],['b',76],['c',96],['d',52]);
  assert.equal(readingShift(short,reactions,200,100),36,'only reactions before the reader count');
  assert.equal(readingShift(reactions,short,240,136),-36,'removal keeps the same message');
  assert.equal(readingShift(short,reactions,200,0),0,'first visible reaction expands below the reader');
  assert.equal(readingShift(short,before,120),1760);
  assert.equal(readingShift(before,short,60),0);
  assert.equal(readingShift(before,sizes(['a',64],['d',52]),1900),-1890);
  assert.equal(readingShift(before,[...sizes(['older',72]),...before,...sizes(['later',77])],1300),72);
  assert.equal(readingShift(before,sizes(['other',120]),120),0);
  assert.equal(readingShift(before,[...before,...sizes(['later',77])],2400),0);
});

test('measured history preserves every pixel across distant scrolls and offscreen jumps', () => {
  const rows = buildDisplayRows(Array.from({ length: 3650 }, (_, i) => message(i + 1)), { timeZone: 'UTC' });
  const layout = new TimelineLayout(rows);
  const heights = new Map(rows.map((row, i) => [row.key, i % 13 ? 54.5 : 450.75]));
  const total = [...heights.values()].reduce((sum, height) => sum + height, 0);
  assert.equal(layout.viewport(0, 844), undefined);
  assert.ok(layout.measure(heights));
  assert.equal(layout.measuredHeight, total);
  const original = layout.extents;
  for (const top of [0, total / 2, total - 844, 3700.5]) {
    const visible = layout.viewport(top, 844)!;
    const slots = layout.slots(visible, 1827);
    assert.ok(slots.length <= 80);
    assert.ok(slots.some(row => row.kind === 'message' && row.message.seq === 1827));
    assert.ok(slots.some(row => row.kind === 'divider'));
    let offset = 0;
    for (const row of slots) {
      const height = row.kind === 'space' ? row.height : heights.get(row.key)!;
      assert.ok(height > 0);
      if (offset < top + 844 && offset + height > top) assert.notEqual(row.kind, 'space');
      offset += height;
    }
    assert.equal(offset, total);
    assert.equal(layout.viewport(top + 30, 844), undefined);
  }
  layout.measure(heights);
  assert.equal(layout.extents, original);
  layout.measure([['message:2', 94.5]]);
  assert.equal(readingShift(original, layout.extents, 1300), 40);
});

test('page joins keep measurements by key, recheck calendar boundaries and project recalls', () => {
  const rows = Array.from({length: 150}, (_, i) => message(i + 2));
  const options = { timeZone: 'UTC' };
  const body = buildDisplayRows(rows, options);
  const layout = new TimelineLayout(body);
  layout.measure(body.map(row => [row.key, 58] as const));
  const visible = layout.viewport(3000, 600)!;
  const reply = message(1, { reply_to: { reply_to_msg_id: 20, sender_account_id: 'b', quote_text: 'old' } });
  const merged = mergeTimeline(rows, [reply], new Set([20]));
  assert.equal(merged[0]!.reply_to!.quote_text, '');
  assert.ok(merged[19]!.is_recalled);
  const next = buildDisplayRows(merged, options);
  assert.equal(next.filter(row => row.kind === 'divider').length, 1);
  assert.equal(next[0]!.at, reply.at);
  const changed = new TimelineLayout(next, layout);
  assert.ok(changed.slots(visible).some(row => row.key === reply.key));
  assert.equal(changed.measure([[reply.key, 0]]), false);
  assert.equal(changed.measure([[reply.key, 98]]), true);
  assert.equal(changed.extents[2]!.height, 58);
  assert.equal(readingShift(layout.extents, changed.extents, 3000), 98);
  assert.equal(buildDisplayRows(rows.slice(0, 2), { ...options, gapMs: 500 })[2]!.kind, 'divider');
});
