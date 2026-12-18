import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activate, selection } from '../src/client.ts';
import { activate as server, executeCommand } from '../src/server.ts';

test('selections distinguish protected rows and foreign guards',()=>{
  const manifest=JSON.parse(readFileSync(new URL('../manifest.json',import.meta.url)));
  const {protection}=activate(manifest);
  assert.deepEqual(selection({id:manifest.id,rows:[{seq:3},{seq:4,protected_by:'other'},{seq:5,protected_by:manifest.id}]}),{other:[3],locked:[5]});
  const {matchesRule}=server({matches:()=>false});
  assert.equal(matchesRule({...protection.defaultRule,keyword:'abc'},'me','other','chat','abcde'),true);
  assert.deepEqual(JSON.parse(JSON.stringify(protection)),protection);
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

test('temporary reveal returns only a label for media',()=>{
  const {revealLabel}=server({matches:()=>false});
  assert.equal(revealLabel({text:''}),'图片');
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
  await assert.rejects(executeCommand(host, 'me', { action: 'reveal', conversation: 'chat', seqs: [2], secret }), /veil_setup/);
  const setup = await executeCommand(host, 'me', { action: 'setup', secret });
  const firstRecovery = setup.recoveryCode;
  assert.equal(firstRecovery, '00000000000000000000000000000001');
  assert.deepEqual(await executeCommand(host, 'me', { action: 'status' }), { configured: true, recoveryAvailable: true, passkeys: [] });
  await assert.rejects(executeCommand(host, 'me', { action: 'reveal', conversation: 'chat', seqs: [2], secret: 'wrong-secret' }), /veil_denied/);
  await executeCommand(host, 'me', { action: 'configure', secret, revision: 1,
    rules: [{ keyword: 'secret', match: 'fuzzy', sender: 'peer', conversation: 'chat' }] });
  await assert.rejects(executeCommand(host, 'me', { action: 'configure', secret, revision: 1, rules: [] }), /plugin_stale/);
  const scanned = await executeCommand(host, 'me', { action: 'scan', secret, scope: 'all' });
  assert.equal(scanned.locked, 1);
  assert.equal(guards, 1);
  const revealed = await executeCommand(host, 'me', { action: 'reveal', conversation: 'chat', seqs: [2], secret });
  assert.deepEqual(revealed.rows, [{ seq: 2, text: 'secret' }]);
  await executeCommand(host, 'me', { action: 'release', conversation: 'chat', seqs: [2], secret });
  assert.equal(guards, 0);
  const rotated = await executeCommand(host, 'me', { action: 'rotate', secret, next: 'another-secret' });
  assert.equal((await executeCommand(host, 'me', { action: 'settings', secret: 'another-secret' })).rules.length, 1);
  assert.equal(rotated.recoveryCode, '00000000000000000000000000000002');
  await assert.rejects(executeCommand(host, 'me', { action: 'recover', recovery: firstRecovery, secret: 'third-secret' }), /veil_denied/);
  const recovered = await executeCommand(host, 'me', { action: 'recover', recovery: rotated.recoveryCode, secret: 'third-secret' });
  assert.equal(recovered.recoveryCode, '00000000000000000000000000000003');
  await assert.rejects(executeCommand(host, 'me', { action: 'settings', secret: 'another-secret' }), /veil_denied/);
  await executeCommand(host, 'me', { action: 'settings', secret: 'third-secret' });
  await assert.rejects(executeCommand(host, 'me', { action: 'newRecovery', secret: 'wrong-secret' }), /veil_denied/);
  const renewed = await executeCommand(host, 'me', { action: 'newRecovery', secret: 'third-secret' });
  assert.equal(renewed.recoveryCode, '00000000000000000000000000000004');
  await assert.rejects(executeCommand(host, 'me', { action: 'recover', recovery: recovered.recoveryCode, secret: 'fourth-secret' }), /veil_denied/);
});

test('passkey registration, unlock, removal and assertion failures stay in plugin ownership', async () => {
  let stored=null,guards=0,verified=0,registrations=0;
  const host={
    matches:()=>true,hash:async value=>'hash:'+value,verify:async (hash,value)=>hash==='hash:'+value,random:()=> 'a'.repeat(32),
    passkeyRegisterOptions:async exclude=>{registrations++;return {challenge:'reg-challenge',rp:{id:'chat.example.test',name:'CloseChat'},
      user:{id:'dQ',name:'me',displayName:'Me'},pubKeyCredParams:[{type:'public-key',alg:-7}],timeout:300000,attestation:'none',
      authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'discouraged',userVerification:'required'},
      excludeCredentials:exclude.map(id=>({type:'public-key',id}))};},
    passkeyRegisterVerify:async credential=>({id:credential.id,publicKey:'{"kty":"EC"}',createdAt:123,signCount:0}),
    passkeyAssertionOptions:async passkeys=>{if(!passkeys.length)throw Error('veil_passkey');return {challenge:'assert-challenge',rpId:'chat.example.test',
      timeout:300000,userVerification:'required',allowCredentials:passkeys.map(p=>({type:'public-key',id:p.id}))};},
    passkeyAssertionVerify:async (credential,passkeys)=>{if(!passkeys.some(p=>p.id===credential.id))throw Error('veil_passkey');verified++;},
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
  await assert.rejects(executeCommand(host,'me',{action:'passkeyUnlockStart'}),/veil_passkey/);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyRegisterStart',secret:'wrong-secret'}),/veil_denied/);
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
    credential:{id:'wrong',authenticatorData:'a',clientDataJSON:'b',signature:'c'}}),/veil_passkey/);
  await executeCommand(host,'me',{action:'passkeyRelease',conversation:'chat',seqs:[2],
    credential:{id:'pk1',authenticatorData:'a',clientDataJSON:'b',signature:'c'}});
  assert.equal(guards,0);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyRemove',secret:'wrong-secret',id:'pk1'}),/veil_denied/);
  const removed=await executeCommand(host,'me',{action:'passkeyRemove',secret,id:'pk1'});
  assert.deepEqual(removed.passkeys,[]);
  await assert.rejects(executeCommand(host,'me',{action:'passkeyUnlockStart'}),/veil_passkey/);
  assert.equal(registrations,2);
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
  assert.match(script,/host\.command\('setup'/);
  assert.match(script,/host\.command\('settings'/);
  assert.match(script,/host\.command\('configure'/);
  assert.match(script,/host\.passkey\.create/);
  assert.match(script,/host\.local\.set\('publicComputer'/);
  assert.match(script,/visibilitychange/);
  assert.match(script,/60_000/);
  assert.match(script,/@closechat\/plugin-sdk\/ui/);
});
