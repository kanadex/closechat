import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EP } from '../../packages/shared/src/endpoints.ts';
import { decorate, handleSocial, type SocialDeps } from '../../packages/api-server/src/social.ts';
import { nextFriendship } from '../../packages/api-server/src/social.ts';
import { ageOn, friendCommand, verificationLimit, directoryCommand, personalDetails, projectDetails, effectiveDiscovery, discoveryDefaultSummary, privacySummary, initialScopes, detailScopes, optionPatch } from '../../packages/shared/src/profile.ts';
import { activityLevel, activityPeriod, earlierActivity, activitySummary, readCalendar, transitions } from '../../packages/api-server/src/activity/persistence.ts';
import { AccountActivity } from '../../packages/api-server/src/activity/accounts.ts';
import type { ConversationState } from '../../packages/shared/src/protocol.ts';

test('friend request accepts an optional bounded verification without additional fields', () => {
  const target = {username:'example'};
  assert.deepEqual(friendCommand.parse(target),target);
  assert.equal(friendCommand.parse({...target,verification:'  \n '}).verification,'');
  assert.equal(friendCommand.parse({...target,verification:'  你好  '}).verification,'你好');
  assert(!friendCommand.safeParse({...target,verification:'a'.repeat(verificationLimit+1)}).success);
  assert(!friendCommand.safeParse({...target,verification:123}).success);
  assert(!friendCommand.safeParse({...target,sender:'other'}).success);
});

test('privacy updates bind independent selections to one preference revision', () => {
  const update = {action:'acknowledgePrivacy',revision:4,items:[
    {id:'profile.details',version:1,scopes:initialScopes()},
    {id:'profile.heatmap',version:1,enabled:false},
  ]};
  assert.ok(directoryCommand.safeParse(update).success);
  for (const items of [[], [{id:'profile.details',version:0}], [{...update.items[0],revision:5}],
    [{id:'discovery.fuzzy',version:2,discovery:{isSearchable:true,fuzzy:false,nicknameSearch:true}}]]) {
    assert.ok(!directoryCommand.safeParse({...update,items}).success);
  }
});


test('discovery controls, saved scope and automatic notice summaries agree', () => {
  assert.equal(discoveryDefaultSummary(),'陌生人搜索新增了模糊匹配和昵称搜索，默认开启。');
  const state = {isSearchable:true,fuzzy:true,nicknameSearch:true,heatmap:true,scopes:initialScopes()};
  for (const isSearchable of [false,true]) for (const fuzzy of [false,true]) for (const nicknameSearch of [false,true]) {
    const choice = {isSearchable,fuzzy,nicknameSearch};
    const normalized = effectiveDiscovery(choice);
    const request = {action:'acknowledge',id:'discovery.fuzzy',version:2,revision:0,discovery:choice};
    assert.equal(directoryCommand.safeParse(request).success,
      choice.fuzzy===normalized.fuzzy && choice.nicknameSearch===normalized.nicknameSearch);
    const summary = privacySummary('discovery',{...state,...choice});
    assert.match(summary,!isSearchable ? /不会重新开启/ : !fuzzy ? /完整/ : nicknameSearch ? /用户名或昵称/ : /用户名的一部分/);
    assert.equal(summary.includes('昵称'),normalized.nicknameSearch);
  }
  assert.equal(privacySummary('discovery',{...state,isSearchable:false},state),'陌生人无法通过搜索找到你。');
  assert.match(privacySummary('heatmap',{...state,heatmap:false}),/仅自己/);
  const scopes = {...state.scopes,age:'self' as const,region:'friends' as const};
  const summary = privacySummary('scopes',{...state,scopes});
  assert.match(summary,/年龄仅自己可见/);
  assert.match(summary,/地区仅好友可见/);
});

test('personal fields are independently projected before device sealing', () => {
  const details = {birthday:'2000-02-29',gender:'female' as const,region:'星河'};
  const all = initialScopes();
  const hidden = initialScopes('self');
  const day = '2024-02-28';
  const expected = {gender:'female',age:23,monthDay:'02-29',zodiac:'双鱼座',region:'星河'};
  assert.deepEqual(projectDetails(details,all,'public','other',day),expected);
  assert.deepEqual(projectDetails(details,hidden,'self','self',day),expected);
  assert.deepEqual(projectDetails(details,all,'friends','other',day),{});
  assert.deepEqual(projectDetails(details,all,'self','friend',day),{});
  for (const key of Object.keys(all) as (keyof typeof all)[]) {
    const scopes = {...hidden,[key]:'friends' as const};
    const field = key === 'birthday' ? 'monthDay' : key;
    assert.deepEqual(projectDetails(details,scopes,'public','friend',day),{[field]:expected[field]});
    assert.deepEqual(projectDetails(details,scopes,'public','other',day),{});
  }
  assert.deepEqual(projectDetails({...details,birthday:''},all,'public','friend',day),{gender:'female',region:'星河'});
  assert.equal(projectDetails({...details,birthday:'2000-12-22'},all,'public','other',day).zodiac,'摩羯座');
  assert.equal(detailScopes.safeParse({...all,gender:'everyone'}).success,false);
  assert.equal(optionPatch.safeParse({revision:1,scopes:{age:'public'}}).success,false);
  assert.equal(directoryCommand.safeParse({action:'acknowledge',id:'profile.details',version:1,revision:0,scopes:hidden}).success,true);
});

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

test('friend actions have a single direction and repeated outgoing requests remain pending', () => {
  const table = {
    none: ['pending_out',null,null,null,null],
    pending_in: ['accepted','accepted','none',null,null],
    pending_out: ['pending_out',null,null,'none',null],
    accepted: [null,null,null,null,'none'],
  } as const;
  for (const state of Object.keys(table) as (keyof typeof table)[]) {
    (['request','accept','reject','cancel','remove'] as const).forEach((action,index) => {
      const expected = table[state][index];
      if (expected) assert.equal(nextFriendship(state, action),expected);
      else assert.throws(() => nextFriendship(state, action));
    });
  }
});

test('calendar dates, command shapes and privacy receipt revisions are validated', () => {
  const data = {gender:'other',birthday:'2000-02-29',region:'地区'};
  assert.equal(personalDetails.safeParse(data).success,true);
  for (const birthday of ['2100-02-29','2001-02-29','3000-01-01','2001-04-31','2000-01-01Z']) {
    assert.equal(personalDetails.safeParse({...data,birthday}).success,false);
  }
  assert.equal(ageOn(data.birthday,'2024-02-28'),23);
  assert.equal(ageOn(data.birthday,'2024-02-29'),24);
  assert.equal(directoryCommand.safeParse({action:'summary',account:'other'}).success,false);
  assert.equal(directoryCommand.safeParse({action:'acknowledge',id:'x',version:0,revision:1}).success,false);
  assert.equal(directoryCommand.safeParse({action:'avatar',scope:'people',text:'x',username:'x',tag:'bad'}).success,false);
});

test('activity windows preserve inclusive selections and page across years', () => {
  const command = {action:'activity',username:'example',year:2024};
  for (const window of ['recent','current','year',{month:'2024-02'},{from:'2024-12-10',to:'2025-01-10'},
    {from:'2024-01-01',to:'2024-12-31'},{from:'2024-01-01',to:'2026-12-31'}]) {
    assert.ok(directoryCommand.safeParse({...command,window}).success);
  }
  for (const window of [{month:'2024-00'},{month:'2024-13'},{month:'2024-01',viewer:'other'},
    {from:'2024-02-30',to:'2024-03-01'},{from:'2024-03-01',to:'2024-02-29'},
    {from:'1899-12-31',to:'2024-12-30'}]) {
    assert.ok(!directoryCommand.safeParse({...command,window}).success);
  }
  const today = '2025-01-12';
  assert.equal(activityPeriod(2025,today,undefined,'current')!.to,today);
  const day=activityPeriod(2024,today,undefined,{from:'2024-12-27',to:'2024-12-27'})!;
  assert.deepEqual(earlierActivity(day,null),{previous:{month:'2024-11'}});
  const emptyJanuary=activityPeriod(2024,today,undefined,{month:'2024-01'})!;
  assert.deepEqual(earlierActivity(emptyJanuary,null),{previous:{month:'2023-12'}});
  assert.deepEqual(earlierActivity(activityPeriod(1900,today,undefined,{month:'1900-01'})!,null),{});
  assert.deepEqual(earlierActivity(day,+new Date(2019,5,2)),
    {previous:{month:'2024-11'},previousActiveMonth:'2019-06'});
  assert.deepEqual(earlierActivity(day,+new Date(2024,10,4)),{previous:{month:'2024-11'}});
  assert.equal(activityPeriod(2024,today,undefined,'year')!.month,'2024-12');
  assert.equal(activityPeriod(2024,today,undefined,{month:'2024-02'})!.starts.length,29);
  assert.equal(activityPeriod(2024,today,undefined,{month:'2024-03'})!.starts.length,31);
  assert.equal(activityPeriod(2024,today,undefined,{from:'2024-12-10',to:'2025-01-09'})!.starts.length,31);
  assert.equal(activityPeriod(2024,today,undefined,{from:'2024-12-10',to:'2025-01-10'})!.starts.length,32);
  for (const [from,to] of [['2024-01-01','2024-12-31'],['2023-12-10','2024-12-09']] as const) {
    const full = activityPeriod(Number(from.slice(0,4)),today,undefined,{from,to})!;
    assert.equal(full.starts.length,366);
    assert.equal(full.from,from);
    assert.equal(full.to,to);
    assert.equal(new Set(full.starts).size,366);
  }
  const years = activityPeriod(2023,today,undefined,{from:'2023-12-30',to:today})!;
  assert.equal(years.from,'2025-01-01');
  const next = earlierActivity(years,null);
  assert.deepEqual(next,{rangeStart:'2023-12-30',previous:{from:'2023-12-30',to:'2024-12-31'}});
  const leap = activityPeriod(2023,today,undefined,next.previous)!;
  assert.equal(leap.starts.length,366);
  assert.equal(leap.end,years.start);
  const tail = activityPeriod(2023,today,undefined,earlierActivity(leap,null).previous)!;
  assert.equal(tail.end,leap.start);
  assert.equal(tail.starts.length,2);
  assert.deepEqual(earlierActivity(tail,+new Date(2023,10,1)),{previous:{month:'2023-11'}});
  const mixed = activityPeriod(2023,today,undefined,{from:'2023-12-30',to:'2025-01-13'})!;
  assert.equal(mixed.to,'2025-01-13');
  assert.equal(mixed.starts.length,12);
  assert.equal(mixed.end,+new Date(2025,0,13));
  assert.deepEqual(earlierActivity(mixed,null),next);
  const future = activityPeriod(2025,today,undefined,{month:'2025-02'})!;
  assert.equal(future.to,'2025-02-28');
  assert.deepEqual(future.starts,[]);
  assert.deepEqual(earlierActivity(future,null),{previous:{month:'2025-01'}});
  assert.throws(()=>activityPeriod(2025,today,undefined,{from:'2025-01-01',to:'2026-01-01'}),/invalid_request/);
  assert.throws(()=>activityPeriod(2026,today),/invalid_request/);
  assert.throws(()=>activityPeriod(2025,today,'2025-01-01','year'),/invalid_request/);
  assert.throws(()=>activityPeriod(2025,today,'2025-01-13'),/invalid_request/);
  assert.throws(()=>activityPeriod(2025,today,'2024-12-31'),/invalid_request/);
});

test('rolling calendar and future selections bound every read in the same authorized snapshot',async t=>{
  t.mock.method(Date,'now',()=>+new Date(2027,0,1,12));
  const calls: string[] = [];
  let enabled = true;
  let allowed = true;
  const db = {
    async query() { calls.length=0; },
    async execute(sql: string,params: unknown[]) {
      if (sql.includes('profile_options')) {
        calls.push('access');
        return [allowed ? [{enabled}] : []];
      }
      if (sql.includes('MIN(day_ms)')) {
        calls.push('history');
        assert.equal(params[2],+new Date(2027,0,2));
        assert.ok(Number(params.at(-1))<=+new Date(2027,0,2));
        return [[{start:+new Date(2026,11,31),earlier:null}]];
      }
      if (sql.includes('FROM activity_daily')) {
        calls.push('days');
        const [from,to]=params.slice(-2).map(Number);
        assert.equal(to,+new Date(2027,0,2));
        assert.ok(from===+new Date(2025,11,29) || from===+new Date(2027,0,1));
        return [[+new Date(2026,11,31),+new Date(2027,0,1)].filter(day=>day>=from!)
          .map(day_ms=>({day_ms,text_count:2,media_count:0,attachments:0,read_count:0,added:0,removed:0,
            minutes:0,legacy_flags:0}))];
      }
      assert.match(sql,/WITH eligible/);
      calls.push('conversations');
      assert.deepEqual(params.slice(4,6),[+new Date(2027,0,1),+new Date(2027,0,2)]);
      return [[]];
    },
    async rollback() {}, release() {},
  };
  const pool = {getConnection:async()=>db} as unknown as Parameters<typeof readCalendar>[0];
  const recent = await readCalendar(pool,'viewer','owner',2026,undefined,'recent');
  assert.equal(recent.year,2027);
  assert.equal(recent.recentFrom,'2025-12-29');
  assert.deepEqual(recent.days.map(day=>day.date),['2026-12-31','2027-01-01']);
  assert.equal(recent.detail?.month,'2027-01');
  assert.equal(recent.detail?.privateCount,2);
  assert.deepEqual(calls,['access','history','days','conversations']);
  const annual = await readCalendar(pool,'viewer','owner',2027,undefined,'year');
  assert.equal(annual.recentFrom,undefined);
  assert.deepEqual(annual.days.map(day=>day.date),['2027-01-01']);
  const future = ()=>readCalendar(pool,'viewer','owner',2027,undefined,{from:'2027-03-02',to:'2027-03-02'});
  const empty = await future();
  assert.deepEqual(calls,['access','history']);
  assert.deepEqual(empty.days,[]);
  assert.deepEqual(empty.detail,{date:'2027-03-02',endDate:'2027-03-02',private:false,privateCount:0,
    conversations:[],previous:{month:'2027-02'}});
  enabled=false;
  assert.deepEqual(await future(),{year:2027,firstYear:2027,today:'2027-01-01',hidden:true,days:[]});
  assert.deepEqual(calls,['access']);
  allowed=false;
  await assert.rejects(future(),/not_found/);
  assert.deepEqual(calls,['access']);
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
  assert.deepEqual(activitySummary({...zero,text_count:60,attachments:27},0,0),
    {count:87,level:4,historical:0,partial:false});
  assert.equal(activityLevel({...zero,text_count:4,minutes:0}),2);
  assert.equal(activityLevel({...zero,minutes:30}),1);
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
