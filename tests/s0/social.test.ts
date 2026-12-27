import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EP } from '../../packages/shared/src/endpoints.ts';
import { decorate, handleSocial, type SocialDeps } from '../../packages/api-server/src/social.ts';
import { activityLevel, activitySummary, transitions } from '../../packages/api-server/src/activity/persistence.ts';
import { AccountActivity } from '../../packages/api-server/src/activity/accounts.ts';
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

test('history returns a device-sealed visit index before and after the account receipt', async () => {
  const navigation = {first:10,last:99999,reply:82000,above:0,above_reply:0,pivot:0};
  const index = {first:10,last:99999,before:99998,count:60000,reply:82000,incoming:[99999],replies:[]};
  let reads = 0, acknowledged = false;
  const deps = {
    store: {
      friendsOf: async () => [],
      conversationFor: async () => ({...state,last_seq:99999,unread:acknowledged?0:60001,
        last_message:{seq:99999,text:'latest',sender_account_id:'peer',at:1,...(!acknowledged?{navigation}:{})}}),
      history: async () => [{seq:99998},{seq:99999}],
      readingPage: async (...args:unknown[]) => {
        assert.deepEqual(args,['me',state.conversation_id,10,99999,[99998,99999]]);
        reads++;
        return index;
      },
    },
    history: async () => [{seq:99998,ciphertext:'first'},{seq:99999,ciphertext:'last'}],
    presence: async () => ({}),
    sealForDevice: async (device:string,bytes:Buffer) => {
      assert.equal(device,'desktop');
      const payload = JSON.parse(bytes.toString());
      if (payload.incoming) {
        assert.deepEqual(payload,index);
        return 'visit-packet';
      }
      return 'summary-packet';
    },
  } as unknown as SocialDeps;
  const fetchPage = async (query: Record<string,string>) => {
    const ctx:any = {method:'GET',path:EP.conversations.messages(state.conversation_id),request:{},
      query,state:{requestId:'fixture'},set() {},get:()=>''};
    assert.ok(await handleSocial(ctx,deps,{sub:'me',deviceId:'desktop'}));
    return ctx;
  };
  assert.equal((await fetchPage({})).body.data.reading,undefined);
  const first = (await fetchPage({reading:'1'})).body.data;
  assert.deepEqual(first.reading,{ciphertext:'visit-packet'});
  assert.ok(!JSON.stringify(first).includes('82000'));
  acknowledged = true;
  const older = (await fetchPage({reading:'1',reading_from:'10',reading_to:'99999'})).body.data;
  assert.equal(older.conversation.unread,0);
  assert.deepEqual(older.reading,first.reading);
  assert.equal((await fetchPage({reading:'1',reading_from:'11',reading_to:'10'})).status,400);
  assert.equal(reads,2);
});

test('activity counts the first send and read once, online time changes heat only', () => {
  const zero = {text_count:0,media_count:0,read_count:0,attachments:0,added:0,removed:0};
  const send = {...zero,media_count:1,attachments:2};
  const read = {...zero,read_count:50};
  assert.deepEqual(transitions(zero,send),{active:1,senders:1,readers:0});
  assert.deepEqual(transitions(send,read),{active:0,senders:0,readers:1});
  assert.deepEqual(transitions(read,read),{active:0,senders:0,readers:0});
  assert.deepEqual(transitions(zero,{...zero,added:1}),{active:0,senders:0,readers:0});
  assert.equal(activityLevel({...zero,minutes:0}),0);
  assert.ok(activityLevel({...zero,minutes:160})>activityLevel({...zero,minutes:10}));
  assert.deepEqual(transitions(zero,zero,0,4),{active:1,senders:0,readers:0});
  assert.deepEqual(transitions(zero,send,4,1),{active:0,senders:1,readers:0});
  assert.deepEqual(transitions(zero,send,1),{active:0,senders:0,readers:0});
  assert.deepEqual(activitySummary(zero,0,4),{count:1,level:1,historical:1,partial:true});
  assert.equal(activitySummary(send,0,1).count,3);
  assert.equal(activitySummary(send,0,3).count,4);
  assert.equal(activitySummary(read,0,4).partial,false);
});

test('a persistent deployment cannot create a legacy summary on its first telemetry tick',async()=>{
  const legacy = new AccountActivity('fixture','fixture');
  legacy.usePersistentStore();
  legacy.record('fixture','send');
  const redis = { pipeline(){ assert.fail('unexpected write to the legacy namespace'); } };
  await legacy.flush(redis as unknown as Parameters<AccountActivity['flush']>[0],'writer',Date.now(),[]);
});
