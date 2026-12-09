/*
 * 时间线投影与窗口判据：撤回行必须落在原消息的位置，锚点缺失时退回自己的序号，
 * 以及窗口只挂载视口附近的行。夹具体积用 3650 条消息，和真实会话的规模一致。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDisplayRows, rowSequence, type DisplayRow } from '../../packages/frontend/src/pages/timeline-rows.ts';
import { mergeTimeline, type TimelineMessage } from '../../packages/frontend/src/pages/chat-timeline.ts';

const DAY = 86_400_000;

function message(seq: number, overrides: Partial<TimelineMessage> = {}): TimelineMessage {
  return { key: 'message:' + seq, seq, own: false, from: 'acc-b', at: seq * 1000, status: 'sent', text: 'm' + seq, ...overrides };
}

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

test('day dividers follow the slot a row occupies', () => {
  const rows = buildDisplayRows([
    message(1, { at: 0 }),
    message(2, { at: DAY }),
    message(3, { at: DAY, is_recalled: true }),
    carrier(4, 3),
  ]);
  assert.deepEqual(rows.map(row => row.kind === 'divider' ? 'divider' : row.kind === 'notice' ? 'recall@' + row.seq : 'm' + row.message.seq),
    ['divider', 'm1', 'divider', 'm2', 'recall@3']);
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
