import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextSendable, type QueueCandidate } from '../../packages/frontend/src/outbox.ts';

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
