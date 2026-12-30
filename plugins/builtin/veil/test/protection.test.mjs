import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bubble, motion, poseAt } from '../src/client/bubble.ts';
import { defaultRule, validate } from '../src/protocol.ts';
import { activate, selection, interact } from '../src/client.ts';
import { authorize } from '../src/server/operations.ts';
import { activate as server, executeCommand, inspect, activeView } from '../src/server.ts';

test('operation policy never opens a message, accepts a settings ticket or weakens a merged copy silently', async()=>{
  const state={owner:'me',verifier:'stored',rules:[]};
  const host={
    load:async()=>({revision:7,settings:state}), decode:(_,value)=>value,
    verify:async(hash,secret)=>hash==='stored'&&secret==='correct password',
  };
  const ask=command=>authorize(host,'me','device',command,[3]);
  const operation={type:'message.forward',conversation:'one',seqs:[1,3],mode:'single',target:'two',includeSource:true};
  const approve={action:'approveAction',secret:'correct password',operation,revision:7};
  const review=async op=>(await ask({action:'reviewAction',operation:op})).prompt;
  const inherited=await review(operation);
  assert.match(inherited.hint,/目标会话中的副本也会继续上锁。$/);
  assert.equal(inherited.settingsLink,'更改');
  for(const type of ['message.delete','message.recall'])
    assert.equal((await review({type,conversation:'one',seqs:[3]})).settingsLink,undefined);
  assert.equal((await review({...operation,mode:'group'})).settingsLink,undefined);
  assert.deepEqual(await ask(approve),{decision:'inherit'});
  await assert.rejects(ask({...approve,secret:{ticket:'settings'}}),/access_denied/);
  await assert.rejects(ask({...approve,revision:6}),/plugin_stale/);
  state.forwardPolicy='crossScopeOnly';
  assert.equal((await review(operation)).settingsLink,undefined);
  assert.equal((await review({...operation,target:'one'})).settingsLink,'更改');
  await assert.rejects(ask(approve),/access_denied/);
  assert.deepEqual(await ask({...approve,operation:{...operation,target:'one'}}),{decision:'inherit'});
  state.forwardPolicy='never';
  assert.equal((await review(operation)).settingsLink,undefined);
  await assert.rejects(ask(approve),/access_denied/);
  assert.deepEqual(await ask({...approve,confirmed:true}),{decision:'allow'});
  operation.mode='group';
  assert.equal((await ask({action:'reviewAction',operation})).prompt.choice.initial,true);
  await assert.rejects(ask(approve),/plugin_invalid/);
  await assert.rejects(ask({...approve,choice:false}),/access_denied/);
  assert.deepEqual(await ask({...approve,choice:false,confirmed:true}),{decision:'allow'});
  assert.deepEqual(await ask({...approve,choice:true}),{decision:'inherit'});
  for(const type of ['message.delete','message.recall'])
    assert.deepEqual(await ask({...approve,operation:{type,conversation:'one',seqs:[3]}}),{decision:'allow'});
  await assert.rejects(ask({...approve,operation:{type:'message.future'}}),/access_denied/);
  state.passkeys=[{id:'key'}];state.restrictedDevices=['device'];
  await assert.rejects(ask({...approve,action:'actionKeyStart',choice:true}),/access_passkey/);
});

test('view and operation prompts agree about registration, site, key limits and restrictions',async()=>{
  const local={id:'id',deviceRef:'self',rpId:'chat.example'};
  for(const [keys,restricted,use,add] of [
    [[],false,false,true], [[local],false,true,false],
    [[{...local,deviceRef:'other'}],false,true,true],
    [[{...local,rpId:'other.example'}],false,false,true],
    [Array(16).fill({...local,deviceRef:'other'}),false,true,false],
    [[local],true,false,false], [[],true,false,false],
  ]){
    const state={passkeys:keys,restrictedDevices:restricted?['self']:[]};
    const host={load:async()=>({settings:state,revision:1}),decode:(_,data)=>data};
    const status=await executeCommand(host,'me',{action:'status'},'self',false,'chat.example');
    const context={rows:[{seq:3}],status,local:{},scopedSettings:true,passkeysSupported:true};
    const view=interact({id:'reveal',phase:'open',context});
    assert.equal(!!view.key,use);
    assert.equal(view.shortcutPage==='register',add);
    for(const type of ['message.delete','message.recall','message.forward']){
      const operation={type,conversation:'a',seqs:[3],mode:'group',target:'b'};
      const {prompt}=await authorize(host,'me','self',{action:'reviewAction',operation},[3],'chat.example');
      assert.equal(prompt.passkey,use);
      assert.equal(!!prompt.passkeySetup,add);
      if(add)assert.deepEqual(prompt.passkeySetup,{label:view.shortcut,page:view.shortcutPage});
      assert.doesNotMatch(JSON.stringify(prompt),/·|chat\.example|deviceRef/);
    }
  }
});

test('selections distinguish protected rows and foreign guards',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../manifest.json',import.meta.url)));
  const {interactions:protection}=activate(manifest);
  assert.deepEqual(selection({id:manifest.id,rows:[{seq:3},{seq:4,protected_by:'other'},{seq:5,protected_by:manifest.id}]}),{other:[3],locked:[5]});
  const {matchesRule}=server({matches:()=>false});
  assert.equal(matchesRule({...defaultRule,keyword:'abc'},'me','other','chat','abcde'),true);
  assert.deepEqual(JSON.parse(JSON.stringify(protection)),protection);
  const {bubble}=activate(manifest);
  assert.equal(bubble.incoming,undefined);
  assert.equal(bubble.outgoing,undefined);
  for(const style of [bubble.masked,bubble.revealed]){
    assert.equal(style.badge.align,'bottom');
    assert.equal(style.badge.hover,undefined);
  }
  assert.deepEqual(protection.items.filter(i=>i.slot==='message.bubble').map(i=>i.target),['owned','visible']);
  assert.ok(protection.items.some(i=>i.slot==='message.context'&&i.id==='lock'));
});

test('rule matching respects conversation, sender and match mode',()=>{
  const {matchesRule,matchesAnyRule}=server({matches:(text,keyword,gap)=>text.length<=keyword.length+gap && Array.from(keyword).every(char=>text.includes(char))});
  const base={keyword:'猫咪',match:'fuzzy',sender:'peer',conversation:'chat'};
  assert.equal(matchesRule(base,'me','peer','chat','猫呀咪'),true);
  assert.equal(matchesRule(base,'me','me','chat','猫呀咪'),false);
  assert.equal(matchesRule(base,'me','peer','other','猫呀咪'),false);
  assert.equal(matchesRule({...base,match:'exact'},'me','peer','chat','猫呀咪'),false);
  assert.equal(matchesRule({...base,keyword:'猫咪',match:'exact'},'me','peer','chat','有猫咪'),true);
  assert.equal(matchesRule({...base,sender:'11111111-1111-4111-8111-111111111111'},'me','11111111-1111-4111-8111-111111111111','chat','猫咪'),true);
  assert.equal(matchesAnyRule([],'me','peer','chat','猫咪'),false);
  assert.equal(matchesAnyRule([base],'me','peer','chat','猫呀咪'),true);
  assert.equal(matchesAnyRule([base],'me','peer','chat',''),false);
});

test('legacy text summaries and attachment rules are independent of display grants',()=>{
  const {revealLabel}=server({matches:()=>false});
  assert.equal(revealLabel({text:'',attachment:true}),'附件');
  const rule={match:'exact',keyword:'',sender:'peer',conversation:'chat',kind:'attachment'};
  const input={settings:{owner:'me',rules:[rule]},sender:'other',conversation:'chat',text:''};
  assert.ok(inspect({...input,attachment:true}));
  assert.ok(inspect({...input,attachment:true,text:'caption'}));
  assert.ok(!inspect({...input,attachment:true,sender:'me'}));
  assert.ok(!inspect({...input,attachment:true,conversation:'else'}));
  assert.ok(!inspect({...input,forward_group:true}));
  rule.kind='record';
  assert.ok(inspect({...input,forward_group:true}));
  rule.kind='any';
  assert.ok(inspect(input));
  assert.equal(revealLabel({text:'',forward_group:{}}),'聊天记录');
  assert.equal(revealLabel({text:'正文'}),'正文');
});

test('command state machine owns setup, verifier, rules, scan, lock and reveal', async () => {
  let stored = null;
  let guards = 0;
  let codes = 0;
  const host = {
    matches: () => true,
    hash: async value => 'hash:' + value,
    verify: async (hash, value) => hash === 'hash:' + value,
    random: () => String(++codes).padStart(32,'0'),
    load: async () => stored,
    decode: (owner, data) => JSON.parse(Buffer.from(data).toString('utf8')),
    encode: (owner, settings) => Buffer.from(JSON.stringify(settings)),
    insert: async (owner, data) => { stored = { settings: Buffer.from(data), revision: 1 }; },
    update: async (owner, data) => { stored = { settings: Buffer.from(data), revision: stored.revision + 1 }; },
    scan: async () => [{ conversation_id: 'chat', seq: 2, sender: 'peer', content: { text: 'secret' } }],
    select: async (owner, conversation, seqs) => seqs.map(seq => ({ seq, guarded: true, content: { text: 'secret' } })),
    addGuard: async () => { guards++; },
    removeGuard: async () => { guards--; },
  };
  const secret = 'correct-horse';
  assert.deepEqual(await executeCommand(host, 'me', { action: 'status' }), { configured: false });
  await assert.rejects(executeCommand(host, 'me', { action: 'reveal', conversation: 'chat', seqs: [2], secret }), /access_unconfigured/);
  const setup = await executeCommand(host, 'me', { action: 'setup', secret });
  const firstRecovery = setup.recoveryCode;
  assert.equal(firstRecovery, '00000000000000000000000000000001');
  assert.deepEqual(await executeCommand(host, 'me', { action: 'status' }), { configured: true, preferences:{motion:true}, recoveryAvailable: true, passkeys: [] });
  await assert.rejects(executeCommand(host, 'me', { action: 'reveal', conversation: 'chat', seqs: [2], secret: 'wrong-secret' }), /access_denied/);
  await executeCommand(host, 'me', { action: 'configure', secret, revision: 1,
    rules: [{ keyword: 'secret', match: 'fuzzy', sender: 'peer', conversation: 'chat' }] });
  await assert.rejects(executeCommand(host, 'me', { action: 'configure', secret, revision: 1, rules: [] }), /plugin_stale/);
  assert.deepEqual((await executeCommand(host,'me',{action:'settings',secret})).preferences,{motion:true});
  const changed=await executeCommand(host,'me',{action:'configure',secret,revision:2,
    rules:(await executeCommand(host,'me',{action:'settings',secret})).rules,preferences:{motion:false}});
  assert.equal(changed.preferences.motion,false);
  await assert.rejects(executeCommand(host,'me',{action:'configure',secret,revision:2,rules:[],preferences:{motion:true}}),/plugin_stale/);
  assert.equal((await executeCommand(host,'me',{action:'settings',secret})).preferences.motion,false);
  const scanned = await executeCommand(host, 'me', { action: 'scan', secret, scope: 'all' });
  assert.equal(scanned.locked, 1);
  assert.equal(guards, 1);
  const revealed = await executeCommand(host, 'me', { action: 'reveal', conversation: 'chat', seqs: [2], secret });
  assert.equal(revealed.preferences.motion,false);
  assert.deepEqual(revealed.rows, [{ seq: 2, text: 'secret' }]);
  await executeCommand(host, 'me', { action: 'release', conversation: 'chat', seqs: [2], secret });
  assert.equal(guards, 0);
  await executeCommand(host,'me',{action:'configure',secret,revision:3,
    rules:[{kind:'attachment',keyword:'',match:'exact',sender:'peer',conversation:'chat'}]});
  const mediaScan=await executeCommand({...host,scan:async()=>[
    {conversation_id:'chat',seq:3,sender:'peer',content:{text:'',attachment:true}},
    {conversation_id:'chat',seq:4,sender:'peer',content:{text:'caption',attachment:true}},
    {conversation_id:'chat',seq:5,sender:'peer',content:{text:'',forward_group:true}},
  ]},'me',{action:'scan',secret,scope:'all'});
  assert.deepEqual(mediaScan.changes,[{conversation:'chat',seqs:[3,4]}]);
  const rotated = await executeCommand(host, 'me', { action: 'rotate', secret, next: 'another-secret' });
  assert.equal((await executeCommand(host, 'me', { action: 'settings', secret: 'another-secret' })).rules.length, 1);
  assert.equal(rotated.recoveryCode, '00000000000000000000000000000002');
  await assert.rejects(executeCommand(host, 'me', { action: 'recover', recovery: firstRecovery, secret: 'third-secret' }), /access_denied/);
  const recovered = await executeCommand(host, 'me', { action: 'recover', recovery: rotated.recoveryCode, secret: 'third-secret' });
  assert.equal(recovered.recoveryCode, '00000000000000000000000000000003');
  await assert.rejects(executeCommand(host, 'me', { action: 'settings', secret: 'another-secret' }), /access_denied/);
  await executeCommand(host, 'me', { action: 'settings', secret: 'third-secret' });
  await assert.rejects(executeCommand(host, 'me', { action: 'newRecovery', secret: 'wrong-secret' }), /access_denied/);
  const renewed = await executeCommand(host, 'me', { action: 'newRecovery', secret: 'third-secret' });
  assert.equal(renewed.recoveryCode, '00000000000000000000000000000004');
  await assert.rejects(executeCommand(host, 'me', { action: 'recover', recovery: recovered.recoveryCode, secret: 'fourth-secret' }), /access_denied/);
});

test('passkey registration, unlock, removal and assertion failures stay in plugin ownership', async () => {
  let stored=null,guards=0,verified=0,registrations=0;
  const host={
    matches:()=>true,hash:async value=>'hash:'+value,verify:async (hash,value)=>hash==='hash:'+value,random:()=> 'a'.repeat(32),
    passkeyRegisterOptions:async exclude=>{registrations++;return {challenge:'reg-challenge',rp:{id:'chat.example.test',name:'CloseChat'},
      user:{id:'dQ',name:'me',displayName:'Me'},pubKeyCredParams:[{type:'public-key',alg:-7}],timeout:300000,attestation:'none',
      authenticatorSelection:{residentKey:'preferred',userVerification:'required'},
      excludeCredentials:exclude.map(id=>({type:'public-key',id}))};},
    passkeyRegisterVerify:async credential=>({id:credential.id,publicKey:'{"kty":"EC"}',createdAt:123,signCount:0}),
    passkeyAssertionOptions:async passkeys=>{if(!passkeys.length)throw Error('access_passkey');return {challenge:'assert-challenge',rpId:'chat.example.test',
      timeout:300000,userVerification:'required',allowCredentials:passkeys.map(p=>({type:'public-key',id:p.id}))};},
    passkeyAssertionVerify:async (credential,passkeys)=>{if(!passkeys.some(p=>p.id===credential.id))throw Error('access_passkey');verified++;},
    load:async()=>stored,decode:(owner,data)=>JSON.parse(Buffer.from(data).toString('utf8')),
    encode:(owner,settings)=>Buffer.from(JSON.stringify(settings)),
    insert:async(owner,data)=>{stored={settings:Buffer.from(data),revision:1};},
    update:async(owner,data)=>{stored={settings:Buffer.from(data),revision:stored.revision+1};},
    scan:async()=>[],select:async(owner,conversation,seqs)=>seqs.map(seq=>({seq,guarded:true,content:{text:'secret'}})),
    addGuard:async()=>{guards++;},removeGuard:async()=>{guards--;},
  };
  const secret='correct-horse';
  await executeCommand(host,'me',{action:'setup',secret});
  assert.deepEqual((await executeCommand(host,'me',{action:'status'})).passkeys,[]);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyUnlockStart'}),/access_passkey/);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyRegisterStart',secret:'wrong-secret'}),/access_denied/);
  const start=await executeCommand(host,'me',{action:'passkeyRegisterStart',secret});
  assert.equal(start.passkeyRegistration.challenge,'reg-challenge');
  const registered=await executeCommand(host,'me',{action:'passkeyRegisterFinish',credential:{id:'pk1',clientDataJSON:'x',attestationObject:'y'}});
  assert.deepEqual(registered.passkeys.map(p=>p.id),['pk1']);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyRegisterFinish',credential:{id:'pk1',clientDataJSON:'x',attestationObject:'y'}}),/plugin_conflict/);
  const second=await executeCommand(host,'me',{action:'passkeyRegisterStart',secret});
  assert.deepEqual(second.passkeyRegistration.excludeCredentials,[{type:'public-key',id:'pk1'}]);
  const unlock=await executeCommand(host,'me',{action:'passkeyUnlockStart'});
  assert.deepEqual(unlock.passkeyAssertion.allowCredentials,[{type:'public-key',id:'pk1'}]);
  await executeCommand(host,'me',{action:'lock',conversation:'chat',seqs:[2]});
  const revealed=await executeCommand(host,'me',{action:'passkeyReveal',conversation:'chat',seqs:[2],
    credential:{id:'pk1',authenticatorData:'a',clientDataJSON:'b',signature:'c'}});
  assert.deepEqual(revealed.rows,[{seq:2,text:'secret'}]);
  assert.equal(verified,1);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyRelease',conversation:'chat',seqs:[2],
    credential:{id:'wrong',authenticatorData:'a',clientDataJSON:'b',signature:'c'}}),/access_passkey/);
  await executeCommand(host,'me',{action:'passkeyRelease',conversation:'chat',seqs:[2],
    credential:{id:'pk1',authenticatorData:'a',clientDataJSON:'b',signature:'c'}});
  assert.equal(guards,0);
  const settingsStart=await executeCommand(host,'me',{action:'settingsKeyStart'});
  assert.ok(settingsStart.passkeyAssertion);
  const opened=await executeCommand(host,'me',{action:'settingsKeyFinish',credential:{id:'pk1'}});
  assert.equal(opened.revision,stored.revision);
  assert.deepEqual(opened.rules,[]);
  assert.equal(verified,3);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyRemove',secret:'wrong-secret',id:'pk1'}),/access_denied/);
  const removed=await executeCommand(host,'me',{action:'passkeyRemove',secret,id:'pk1'});
  assert.deepEqual(removed.passkeys,[]);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyUnlockStart'}),/access_passkey/);
  assert.equal(registrations,2);
  const onDevice = (device,action,fields={}) => executeCommand(host,'me',{action,...fields},device);
  for (const id of ['personal','shared']) {
    await onDevice(id,'passkeyRegisterFinish',{credential:{id}});
  }
  await assert.rejects(onDevice('shared','devicePolicy',{secret:'wrong-secret',restricted:true}),/access_denied/);
  const restricted=await onDevice('shared','devicePolicy',{secret,restricted:true});
  assert.deepEqual(restricted.passkeys.map(item=>item.id),['personal']);
  assert.equal((await onDevice('shared','status')).restricted,true);
  assert.equal((await onDevice('personal','status')).restricted,false);
  assert.equal((await onDevice('personal','status')).passkeys[0].currentDevice,true);
  for(const action of ['passkeyRegisterStart','passkeyRegisterFinish','settingsKeyStart','settingsKeyFinish','passkeyUnlockStart','passkeyReveal','passkeyRelease']){
    await assert.rejects(onDevice('shared',action,{secret}),/access_passkey/);
  }
  await onDevice('personal','passkeyUnlockStart');
  await onDevice('shared','devicePolicy',{secret,restricted:false});
  assert.equal((await onDevice('shared','status')).restricted,false);
  await onDevice('personal','recover',{recovery:'a'.repeat(32),secret:'changed-secret'});
  assert.deepEqual((await onDevice('personal','status')).passkeys,[]);
});

test('settings page is a plugin-owned isolated surface with command and passkey flows',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../manifest.json',import.meta.url)));
  const html=readFileSync(new URL('../ui/settings/index.html',import.meta.url),'utf8');
  const script=readFileSync(new URL('../ui/settings/main.tsx',import.meta.url),'utf8');
  assert.equal(manifest.name,'消息锁');
  assert.equal(manifest.client.view,undefined);
  assert.deepEqual(manifest.client.surfaces.map(surface=>({slot:surface.slot,entry:surface.entry})),[{slot:'settings.page',entry:'ui/settings/index.html'}]);
  assert.ok(manifest.permissions.includes('ui.surface.v1'));
  assert.ok(!manifest.permissions.includes('ui.view.v1'));
  assert.match(html,/main\.tsx/);
  const includes = part => assert.ok(script.includes(part), 'Missing UI contract: ' + part);
  for (const method of ['setup','recover','status']) includes("host.command('" + method + "'");
  for (const api of ['unlock','run','lock','onLock']) includes('host.settings.' + api);
  for (const method of ['configure','scan','rotate','newRecovery',
    'devicePolicy','passkeyRegisterStart','passkeyRegisterFinish','passkeyRemove']) includes("call('" + method + "'");
  for (const part of ['host.passkey.create', "host.local.set('publicComputer'", 'visibilitychange',
    '60_000', '@closechat/plugin-sdk/ui', 'host.onContext', 'host.openPage', 'host.pickConversation', 'host.back']) includes(part);
  assert.deepEqual(manifest.client.surfaces[0].pages.map(page => page.id),
    ['device','register','remove','rules','scan','password','recover','reissue','locked','keys']);
});

test('rule validation and chat verification belong to the package',()=>{
  const configure={action:'configure',revision:2,secret:'test-password',rules:[{...defaultRule,keyword:' word '}]};
  validate(configure);
  assert.equal(configure.rules[0].keyword,'word');
  for(const rule of [defaultRule,{...defaultRule,kind:'attachment',keyword:'text'},{...defaultRule,kind:'invalid'},
    {...defaultRule,kind:'record',untrusted:true}])assert.throws(()=>validate({...configure,rules:[rule]}),/plugin_invalid/);
  assert.throws(()=>validate({...configure,preferences:{unknown:true}}),/plugin_invalid/);
  const event={id:'reveal',phase:'open',slot:'message.bubble',context:{local:{},rows:[{seq:1}],passkeysSupported:true,status:{passkeys:[{}]}}};
  assert.equal(interact(event).key.finish,'passkeyReveal');
  assert.equal(interact({...event,id:'release'}).key.finish,'passkeyRelease');
  const chat={...event,slot:'chat.toolbar',context:{...event.context,rows:[],scopedSettings:true,
    status:{configured:true,passkeys:[{currentDevice:false,currentSite:true}]}}};
  assert.equal(interact(chat).title,'临时解锁本会话');
  assert.equal(interact(chat).key.finish,'passkeyReveal');
  assert.equal(interact(chat).shortcutPage,'register');
  const foreignSite={...chat,context:{...chat.context,status:{configured:true,passkeys:[{currentSite:false,currentDevice:true}]}}};
  assert.equal(interact(foreignSite).key,undefined);
  assert.equal(interact(foreignSite).shortcutPage,'register');
  assert.deepEqual(interact({...chat,id:'locked'}),{kind:'settings',scoped:true,page:'locked'});
  event.context.local.publicComputer=true;
  assert.equal(interact(chat).shortcutPage,undefined);
  assert.equal(interact(event).key,undefined);
  assert.equal(interact(event).blur,true);
  assert.equal(interact({...event,id:'scope'}).scoped,true);
});

test('four motion clips preserve source timing, pivot impact and delayed handoff',()=>{
  for(const [clip,duration] of Object.entries({lock:1020,unlock:940,confirm:1662,lockConfirm:1570})){
    const scene=motion(clip);
    assert.equal(scene.duration,duration/.77);
    assert.deepEqual(scene.frames[0],poseAt(clip,0));
    assert.deepEqual(scene.frames.at(-1),poseAt(clip,duration));
    assert.ok(JSON.stringify(scene).length<262144);
  }
  assert.deepEqual(poseAt('lock',446).groups[0].pose.map(n=>n+0),[420,266,0,1]);
  assert.deepEqual(poseAt('unlock',940).groups[0].pose.map(n=>n+0),[353,303,0,1]);
  assert.equal(poseAt('lockConfirm',230+482).groups.length,2);
  assert.equal(poseAt('lockConfirm',230+609).groups.length,2);
  assert.equal(poseAt('lockConfirm',230+610).groups.length,1);
  assert.deepEqual(poseAt('lockConfirm',1570).groups[0].pose,[420,274,0,1]);
});

test('removing protection retracts the check before opening, temporary viewing starts immediately',()=>{
  assert.equal(bubble.feedback.released.clip,'confirm');
  assert.equal(bubble.feedback.displayed.clip,'unlock');
  const removal=ms=>poseAt('confirm',ms);
  assert.deepEqual(removal(0),poseAt('lockConfirm',1570));
  assert.equal(removal(410).groups.length,1);
  assert.deepEqual(removal(570).groups[0].pose,[414,250,3.4,.54]);
  assert.ok(Math.abs(removal(640).groups[0].pose[3]-.60)<.01);
  assert.equal(removal(722).groups.length,1);
  assert.deepEqual(removal(722).groups[0].paths,poseAt('unlock',0).groups[0].paths);
  const card=frame=>frame.groups.find(group=>group.paths[0].outline);
  for(let ms=0;ms<=722;ms+=2){
    const t=1020-ms+320*Math.max(0,1-ms/72)**2;
    const actual=card(removal(ms)),expected=card(poseAt('lockConfirm',t+230));
    assert.deepEqual(actual?.paths,expected?.paths);
    if(expected)assert.ok(expected.pose.every((n,i)=>Math.abs(n-actual.pose[i])<1e-9), 'card pose at '+ms);
  }
  for(let ms=877;ms<=1662;ms+=5){
    // Compare the serialized frames consumed by the host (including zero rotation).
    assert.equal(JSON.stringify(removal(ms)),JSON.stringify(poseAt('unlock',ms-722)));
  }
});

test('timing applies to active rule scopes only, with immediate and restricted overrides',()=>{
  const conversation='11111111-1111-4111-8111-111111111111';
  const rules=[{...defaultRule,keyword:'abc'}];
  const query=(timing,more={})=>activeView({conversation,settings:{rules,timing,...more},deviceRef:'device'});
  assert.equal(query(undefined),false);
  assert.equal(query({all:'leave'}),0);
  assert.equal(query({all:'leave',[conversation]:'now'}),false);
  assert.equal(query({all:'60',[conversation]:'300'}),300);
  assert.equal(query({all:'900'},{restrictedDevices:['device']}),false);
  assert.equal(query({all:'leave'},{rules:[]}),false);
  for(const timing of [null,[],{all:'never'},{other:'60'},{all:60}]){
    assert.throws(()=>validate({action:'configure',revision:1,rules,timing}),/plugin_invalid/);
  }
});
