import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationsStore, mergeConversationPage, mergeConversationSummary, upsertConversation } from '../src/stores.ts';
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
  assert.equal(mergeConversationSummary(base, snapshot, new Set([8])).last_seq, 10);
  assert.equal(mergeConversationSummary(base, snapshot, new Set([10])).last_seq, 9);
});

test('an equal sequence still accepts read state and friendship changes', () => {
  assert.equal(mergeConversationSummary(base, { ...base, unread: 0 }).unread, 0);
  assert.equal(mergeConversationSummary(base, { ...base, is_friend: false, unread: 0 }).is_friend, false);
});

test('a newer frame always wins', () => {
  assert.equal(mergeConversationSummary(base, { ...base, last_seq: 11, unread: 4 }).unread, 4);
});

test('HTTP list arriving after WS ready updates the tail without dropping live-only conversations', () => {
  const initial = conversationsStore.get();
  try {
    conversationsStore.set({phase:'loading', conversations:[base], error:''});
    const other = {...base,conversation_id:'c2',last_message_at:2000};
    upsertConversation(other);
    assert.equal(conversationsStore.get().phase, 'ready');
    const recent = {...base,last_message_at:3000,last_seq:49,unread:39};
    mergeConversationPage([recent]);
    assert.deepEqual(conversationsStore.get().conversations, [recent,other]);
    upsertConversation({...recent,unread:0});
    mergeConversationPage([recent,base]);
    assert.equal(conversationsStore.get().conversations[0]?.unread,0);
    upsertConversation({...recent,last_seq:50,unread:1});
    assert.equal(conversationsStore.get().conversations[0]?.unread,1);
  } finally {
    conversationsStore.set(initial);
  }
});

test('a stale count cannot restore the reply flag or undo a protected projection', () => {
  const last = {seq:10,at:1000,text:'',sender_account_id:'p1'};
  const previous = {...base,unread:0,last_message:last};
  const navigation = {first:8,last:10,pivot:0,reply:9,above:0,above_reply:0};
  const merged = mergeConversationSummary(previous,{...base,last_message:{...last,protected_by:'fixture',navigation}});
  assert.equal(merged.unread,0);
  assert.equal(merged.last_message?.navigation,undefined);
  assert.equal(merged.last_message?.protected_by,'fixture');
});
