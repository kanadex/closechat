import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EP } from '../../packages/shared/src/endpoints.ts';
import { decorate, handleSocial, type SocialDeps } from '../../packages/api-server/src/social.ts';
import type { ConversationState } from '../../packages/shared/src/protocol.ts';

const state: ConversationState = {
  conversation_id: 'conv-1', peer_account_id: 'peer', peer_username: 'peer', peer_nickname: 'Peer',
  peer_avatar: null, last_seq: 3, last_message_at: 1000, last_message: null,
  unread: 0, is_friend: true, presence: 'online',
};

test('summary refresh reads visible peers once and clears stale presence when sharing ends', async () => {
  const requested: string[][] = [];
  const deps = {
    store: { friendsOf: async () => [{account_id:'peer',shares_presence:true},{account_id:'hidden',shares_presence:false}] },
    presence: async (ids: string[]) => {
      requested.push(ids);
      return { peer: 'offline', hidden: 'online', stranger: 'online' };
    },
  } as unknown as SocialDeps;
  const summaries = await decorate(deps, 'me', [state, {...state, presence:'unknown'},
    {...state,peer_account_id:'hidden'}, {...state,peer_account_id:'stranger'}, {...state,is_friend:false}]);
  assert.deepEqual(requested, [['peer']]);
  assert.deepEqual(summaries.map(item => item.presence), ['offline','offline','unknown','unknown','unknown']);
});

test('a Redis presence outage degrades to unknown instead of failing conversation history', async () => {
  const deps = {
    store: { friendsOf: async () => [{ account_id: 'peer', username: 'peer', nickname: 'Peer', avatar: null, shares_presence: true }] },
    presence: async () => { throw new Error('redis unavailable'); },
  } as unknown as SocialDeps;
  const [conversation] = await decorate(deps, 'me', [state]);
  assert.equal(conversation?.presence, 'unknown');
});

test('read updates retain presence and seal the summary for each receiving device', async () => {
  const pushed = new Map<string, ConversationState>();
  const deps = {
    store: {
      friendsOf: async () => [{ account_id: 'peer', shares_presence: true }],
      markRead: async () => ({ ...state, presence: 'unknown',
        last_message: { seq: 3, sender_account_id: 'peer', at: 1000, text: 'private preview' } }),
    },
    presence: async () => ({ peer: 'offline' }),
    sealForDevice: async (device: string) => 'sealed-for-' + device,
    events: {
      async toAccountDevices(account: string, project: (device: string) => Promise<{conversation: ConversationState}>) {
        assert.equal(account, 'me');
        for (const device of ['desktop', 'mobile']) pushed.set(device, (await project(device)).conversation);
      },
    },
  } as unknown as SocialDeps;
  const ctx: any = { method: 'POST', path: EP.conversations.read(state.conversation_id), request: { body: { seq: 3 } } };
  assert.ok(await handleSocial(ctx, deps, { sub: 'me', deviceId: 'desktop' }));
  assert.equal(pushed.size, 2);
  assert.deepEqual(ctx.body.data.conversation, pushed.get('desktop'));
  for (const [device, summary] of pushed) {
    assert.equal(summary.presence, 'offline');
    assert.equal(summary.last_message?.ciphertext, 'sealed-for-' + device);
    assert.ok(!JSON.stringify(summary).includes('private preview'));
  }
});
