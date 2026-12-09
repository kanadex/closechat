import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeConversationSummary } from '../src/stores.ts';
import type { Conversation } from '../src/api.ts';

const base: Conversation = {
  conversation_id: 'c1', peer_account_id: 'p1', peer_username: 'peer', peer_nickname: 'Peer', peer_avatar: null,
  last_seq: 10, last_message_at: 1000, last_message: null, unread: 3, is_friend: true, presence: 'unknown',
};

test('a late sync snapshot never rolls unread or sequence backwards', () => {
  const snapshot = { ...base, last_seq: 9, unread: 2 };
  assert.equal(mergeConversationSummary(base, snapshot).unread, 3);
  assert.equal(mergeConversationSummary(base, snapshot).last_seq, 10);
  assert.equal(mergeConversationSummary(undefined, snapshot).last_seq, 9);
});

test('an equal sequence still accepts read state and friendship changes', () => {
  assert.equal(mergeConversationSummary(base, { ...base, unread: 0 }).unread, 0);
  assert.equal(mergeConversationSummary(base, { ...base, is_friend: false, unread: 0 }).is_friend, false);
});

test('a newer frame always wins', () => {
  assert.equal(mergeConversationSummary(base, { ...base, last_seq: 11, unread: 4 }).unread, 4);
});
