import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeOutboxItem, pendingAttachmentCount, toQueueGroups } from '../../packages/frontend/src/queue-model.ts';
import type { OutboxView } from '../../packages/frontend/src/outbox.ts';

const view = (over: Partial<OutboxView> = {}): OutboxView => ({
  id: 'm1', conversationId: 'c1', at: 1, stage: 'upload',
  content: { text: '' }, status: 'uploading',
  files: [
    { name: 'a.webp', size: 2048, progress: 0.5, uploaded: false },
    { name: 'b.webp', size: 1024, progress: 1, uploaded: true },
  ],
  ...over,
});

const label = (id: string) => id === 'c1' ? '林夏' : '会话';

test('one message is one group even inside the same conversation', () => {
  const groups = toQueueGroups([
    view({ id: 'm1', at: 1 }),
    view({ id: 'm2', at: 2, files: [{ name: 'c.webp', size: 10, progress: 0, uploaded: false }] }),
  ], label);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(g => g.id), ['m2', 'm1'], 'newest message first');
  assert.equal(groups[0]?.label, '林夏');
});

test('attachments keep their names and average into the group progress', () => {
  const [group] = toQueueGroups([view()], label);
  assert.deepEqual(group?.files.map(f => f.name), ['a.webp', 'b.webp']);
  assert.equal(group?.files[0]?.progress, 0.5);
  assert.equal(group?.files[1]?.progress, 1);
  assert.equal(group?.progress, 0.75);
});

test('the newest message is listed first regardless of array order', () => {
  const groups = toQueueGroups([view({ id: 'early', at: 1 }), view({ id: 'late', at: 9 })], label);
  assert.deepEqual(groups.map(g => g.id), ['late', 'early']);
});

test('equal timestamps fall back to a stable id order', () => {
  const groups = toQueueGroups([view({ id: 'a', at: 5 }), view({ id: 'b', at: 5 })], label);
  assert.deepEqual(groups.map(g => g.id), ['b', 'a']);
});

test('failed groups keep the stage that failed', () => {
  const [group] = toQueueGroups([view({ status: 'failed', stage: 'upload', error: 'image_upload_failed' })], label);
  assert.equal(group?.status, 'failed');
  assert.equal(group?.stage, 'upload');
});

test('the badge counts attachments that still need work', () => {
  assert.equal(pendingAttachmentCount([view()]), 1);
  assert.equal(pendingAttachmentCount([view({ status: 'failed', stage: 'send', files: [
    { name: 'a.webp', size: 1, progress: 1, uploaded: true }] })]), 1, 'a failed message still needs the user');
  assert.equal(pendingAttachmentCount([view({ status: 'sending', files: [
    { name: 'a.webp', size: 1, progress: 1, uploaded: true }] })]), 0);
});

test('an empty queue produces no groups and no badge', () => {
  assert.deepEqual(toQueueGroups([], label), []);
  assert.equal(pendingAttachmentCount([]), 0);
});

test('a snapshot from an older worker is normalised instead of crashing the page', () => {
  const legacy = { id: 'm1', conversationId: 'c1', at: 1, status: 'uploading', stage: 'upload',
    content: { text: '' }, uploads: [0.5, 1] } as never;
  const item = normalizeOutboxItem(legacy);
  assert.deepEqual(item.files.map(file => file.uploaded), [false, true]);
  assert.equal(item.files[0]?.name, '附件 1');
  assert.equal(pendingAttachmentCount([item]), 1);
});
