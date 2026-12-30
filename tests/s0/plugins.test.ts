import {mappedFrames,PluginFault} from '../../packages/plugin-loader/diagnostics.ts';
import { decide, negotiate, negotiateGraph, publishCatalog, verifyResource, webProfile } from '../../packages/plugin-loader/catalog.ts';
import { pluginProfileSchema, type PublicPlugin } from '../../packages/shared/src/plugins.ts';
import { isPluginPage } from '../../packages/shared/src/endpoints.ts';
import { ActiveViews, DisplayGrants } from '../../packages/api-server/src/plugins/display.ts';
import { OperationPermits, inheritedProviders } from '../../packages/api-server/src/plugins/operations.ts';
import { SettingsSessions } from '../../packages/api-server/src/plugins/settings-session.ts';
/*
 * Exercise the same SDK output imported by the two installers, including
 * isolation and admission failures. No private keys or external services.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes,generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, signRelease } from '../../plugins/sdk/cli.mjs';
import { projectSelection } from '../../packages/plugin-loader/interaction.ts';
import { checkServerEntry, renderMotion, interact, activateClient, invokeProtection, invokePageEvent, renderPluginPage, selectProtectedRows, invoke, invokeCommand, invokeHostedCommand, invokeHostedHook, runTool, validateMessage } from '../../packages/plugin-loader/isolate.ts';
import { applyChange, storageChanges, compatibility, digest, initialRegistry, parseBundle, parsePublicBundle, pluginTableName, resolveGraph, ticketTarget } from '../../packages/plugin-loader/registry.ts';
import { PluginHost } from '../../packages/api-server/src/plugins/host.ts';
import { PluginRegistry, readableBy } from '../../packages/api-server/src/plugins/loader.ts';
import { PluginPackageStore,loadDistribution,packageDigest } from '../../packages/api-server/src/plugins/store.ts';
import { rpIdForOrigin, verifyPasskeyAssertion, verifyPasskeyRegistration } from '../../packages/api-server/src/plugins/webauthn.ts';
import { webauthnFixture } from '../../packages/api-server/tests/webauthn-fixture.ts';
import { activate as activateVeil } from '../../plugins/builtin/veil/src/server.ts';
import { characters, matchText } from '../../packages/api-server/src/search/matching.ts';
import { databaseSchema } from '../../packages/api-server/src/schema.ts';
import { isPendingPlugin, isPluginDataAction, planSchema } from '../../packages/api-server/src/schema-reconcile.ts';
import { pluginStorageBlueprint } from '../../packages/api-server/src/plugins/schema.ts';
import { can, sensitiveActions, sensitiveActionLabel } from '../../packages/shared/src/admin.ts';
import { accessCommand } from '../../packages/shared/src/plugins.ts';
import { sealSurfaceDocument } from '../../packages/plugin-loader/ui-surface.ts';
import { bundleToPackage, packZip, packageToBundle, unpackZip } from '../../packages/plugin-loader/package-file.ts';

import { messageFacts } from '../../packages/api-server/src/plugins/protection.ts';
const source = (dir:string)=>fileURLToPath(new URL('../../plugins/'+dir+'/',import.meta.url));
const {bundle:sample}=await compile(source('examples/workbench'),false);
const change={action:'install',id:sample.id,bundle:sample,revision:0,enabled:false,policy:'optional',reason:''} as const;
const builtin=loadDistribution(),veilId='closechat.veil',paletteId='closechat.palette';
const palette=builtin.find(b=>b.id===paletteId)!;
const { matchesRule } = activateVeil({ matches: (text, keyword, gap) => Boolean(matchText(text, characters(keyword), gap)) });
test('compiler and both host contexts consume a standalone plugin without the author source',async()=>{
  assert.deepEqual(parseBundle(sample),sample);
  assert.deepEqual(await activateClient(sample),{page:sample.client.page});
  assert.equal(await runTool(sample,'a\r\n🌸'),'3 个字符，2 行');
  for (const length of [499,500,501]) {
    assert.equal(await validateMessage(sample,{length,forwarded:false,images:0}),length<=500);
  }
  const renamed={...palette,id:'project.new-palette'};
  const choices=(await activateClient(renamed)).appearance!.choices;
  assert.equal(choices.length,6);
  assert.equal(choices[1]?.id,'project.new-palette/teal');
  assert.equal(choices[1]?.ramp?.[80],choices[1]?.color);
  assert.equal((await activateClient(palette)).appearance!.initial,paletteId+'/ocean');
  assert.equal(palette.readme,readFileSync(source('builtin/palette')+'README.md','utf8').replaceAll('\r\n','\n').trim());
});

test('guest code has no host bridge, no resident state and cannot stall the next invocation',async()=>{
  const guest='var CloseChatExtension={run(){globalThis.n=(globalThis.n??0)+1;return [n,typeof process,typeof fetch,typeof document,typeof require]}}';
  for (let n=0;n<2;n++) assert.deepEqual(await invoke(guest,'run',''),[1,'undefined','undefined','undefined','undefined']);
  await assert.rejects(invoke('var CloseChatExtension={run(){while(true){}}}','run',''),/plugin_execution/);
  await assert.rejects(invoke('var CloseChatExtension={run(){return "x".repeat(20000)}}','run',''),/plugin_response/);
  const broken={...sample,server:{program:'var CloseChatExtension={activate(){return "yes"}}'}};
  for (let i=0;i<3;i++) await assert.rejects(validateMessage(broken,{length:3,images:0,forwarded:false}),/plugin_response/);
  await assert.rejects(validateMessage(broken,{length:3,images:0,forwarded:false}),/plugin_suspended/);
  assert.equal(await runTool(sample,'a'),'1 个字符，1 行');
});

test('declared server commands receive account state and stay inside bounded isolated programs',async()=>{
  const program=sample.server!.program!;
  const first=await invokeCommand(program,'remember',{text:'a\r\n🌸'},null);
  assert.deepEqual(first,{output:'已记录 3 个字符，服务端累计 3',state:{total:3,next:0}});
  assert.deepEqual(await invokeCommand(program,'remember',{text:'ab'},first.state),
    {output:'已记录 2 个字符，服务端累计 5',state:{total:5,next:0}});
  await assert.rejects(invokeCommand(program,'remember',{text:'x'.repeat(8200)},null),/plugin_input/);
  await assert.rejects(invokeCommand('var CloseChatExtension={command(){while(true){}}}','remember',{},null),/plugin_execution/);
  await assert.rejects(invokeCommand('var CloseChatExtension={command(){return {output:"x".repeat(17000)}}}','remember',{},null),/plugin_response/);
  await assert.rejects(invokeCommand('var CloseChatExtension={command(){return {output:"ok",state:{pad:"x".repeat(70000)}}}}','remember',{},null),/plugin_response/);
  await assert.rejects(invokeCommand(program,'Bad Name',{},null),/plugin_invalid/);
});

test('server commands call declared host data operations across bounded replays',async()=>{
  const program=sample.server!.program!;
  const calls:{method:string;args:unknown}[]=[];
  const result=await invokeHostedCommand(program,'archive',{text:'ab'},null,async call=>{
    calls.push(call);
    assert.equal(call.method,'tables.insert');
    return {inserted:1};
  });
  assert.equal(calls.length,1);
  const inserted=(calls[0]!.args as {table:string;rows:{id:string;chars:number;total:number;recorded_at:number}[]}).rows[0]!;
  assert.equal((calls[0]!.args as {table:string}).table,'records');
  assert.equal(inserted.id,'run-1');
  assert.equal(inserted.chars,2);
  assert.equal(inserted.total,2);
  assert.ok(Number.isSafeInteger(inserted.recorded_at)&&inserted.recorded_at>0);
  assert.deepEqual(result,{output:'已保存第 1 条统计记录，累计 2',state:{total:2,next:1},
    logs:[{level:'info',message:'统计记录已保存'}]});
  const looping='var CloseChatExtension={command:function(name,input,state,host){for(var i=0;i<10;i++)host.tables.query({table:"x"});return {output:null}}}';
  await assert.rejects(invokeHostedCommand(looping,'loop',{},null,async()=>[1]),/plugin_host_limit/);
  const foreign='var CloseChatExtension={command:function(name,input,state,host){return {output:host.tables.query({table:"missing"})}}}';
  await assert.rejects(invokeHostedCommand(foreign,'call',{},null,async()=>{throw Error('plugin_invalid')}),/plugin_invalid/);
});

test('server hooks receive JSON facts and share the bounded host bridge',async()=>{
  const program='var CloseChatExtension={activate:function(){return true},beforeSend:function(facts,host){if(facts.text==="secret")return {allow:false};host.log("info","before hook");return {text:facts.text+"!"}},afterSend:function(facts,host){host.log("info","after "+facts.seq)}};';
  const facts={text:'hello',images:0,forwarded:false,conversation:crypto.randomUUID(),sender:crypto.randomUUID()};
  const blocked=await invokeHostedHook(program,'message.beforeSend',{...facts,text:'secret'},async()=>{throw Error('unexpected');});
  assert.deepEqual(blocked.result,{allow:false});
  const logged=await invokeHostedHook(program,'message.beforeSend',facts,async()=>{throw Error('unexpected');});
  assert.deepEqual(logged.result,{text:'hello!'});
  assert.deepEqual(logged.logs,[{level:'info',message:'before hook'}]);
  const after=await invokeHostedHook(program,'message.afterSend',{...facts,seq:9},async()=>{throw Error('unexpected');});
  assert.deepEqual(after.logs,[{level:'info',message:'after 9'}]);
  await assert.rejects(invokeHostedHook('var CloseChatExtension={afterSend:function(){return "bad"}}','message.afterSend',facts,async()=>null),/plugin_response/);
});

test('SDK compiler exports declared message hooks and the host invokes them',async()=>{
  const root=mkdtempSync(join(tmpdir(),'closechat-hook-plugin-'));
  try {
    writeFileSync(join(root,'package.json'),JSON.stringify({name:'hook-fixture',version:'1.0.0',private:true}));
    writeFileSync(join(root,'README.md'),'# Hook fixture\n');
    writeFileSync(join(root,'manifest.json'),JSON.stringify({id:'fixture.compiledhooks',version:'1.0.0',apiVersion:1,
      name:'钩子编译夹具',author:'Fixture',description:'验证钩子导出',readme:'# Hook fixture',
      engines:{server:'^1.0.0'},platforms:[],requires:[],optional:[],
      permissions:['message.validate.v1','message.before_send.v1','message.after_send.v1'],
      server:{hooks:['message.beforeSend','message.afterSend']}}));
    writeFileSync(join(root,'server.ts'),[
      "import type { BeforeSend, AfterSend } from '@closechat/plugin-sdk'",
      'export const activate = () => true',
      "export const beforeSend: BeforeSend = facts => ({ text: facts.text + '!' })",
      'export const afterSend: AfterSend = () => {}',
      ''].join('\n'));
    const {bundle}=await compile(root,false);
    const parsed=parseBundle(bundle);
    const facts={text:'hi',images:0,forwarded:false,conversation:crypto.randomUUID(),sender:crypto.randomUUID()};
    assert.deepEqual((await invokeHostedHook(parsed.server!.program!,'message.beforeSend',facts,async()=>null)).result,{text:'hi!'});
    assert.deepEqual((await invokeHostedHook(parsed.server!.program!,'message.afterSend',{...facts,seq:1},async()=>null)).logs,[]);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('plugin packages live in versioned store directories and prune unreferenced versions',async()=>{
  const root=mkdtempSync(join(tmpdir(),'closechat-package-store-'));
  try {
    const store=new PluginPackageStore(root);
    store.write(sample);
    assert.deepEqual(store.read(sample.id,sample.version),sample);
    const directory=join(root,'store',sample.id,sample.version);
    assert.equal(existsSync(join(directory,'closechat.plugin.ccplug')),true);
    const archive=readFileSync(join(directory,'closechat.plugin.ccplug'));
    const files=unpackZip(new Uint8Array(archive));
    for(const name of ['closechat.package.json','manifest.json','README.md','client.js','server.js']) assert.equal(files.has(name),true,name);
    assert.equal(files.has('closechat.plugin.json'),false);
    assert.equal(JSON.parse(new TextDecoder().decode(files.get('manifest.json')))?.client?.program,undefined);
    assert.deepEqual(packageToBundle(new Uint8Array(archive),true),sample);
    const tampered=new Uint8Array(archive); tampered[40]=tampered[40]!^0xff;
    assert.throws(()=>packageToBundle(tampered),/plugin_store/);
    assert.throws(()=>packZip(new Map([['../escape','x']])),/plugin_package/);
    assert.equal(readFileSync(join(directory,'README.md'),'utf8').trim(),sample.readme);
    const next={...sample,version:'1.1.0'};
    store.write(next);
    assert.deepEqual(store.read(sample.id,'1.1.0'),next);
    store.prune(sample.id,[next.version]);
    assert.equal(existsSync(directory),false);
    assert.deepEqual(store.read(sample.id,'1.1.0'),next);
    store.prune(sample.id,[]);
    assert.equal(existsSync(join(root,'store',sample.id)),false);
    assert.throws(()=>store.read('../escape','1.0.0'),/plugin_invalid/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('version gates, strict permissions, namespace, platform and graph order',()=>{
  assert.equal(compatibility(undefined),'undeclared');
  assert.equal(compatibility('>=1.0.0 <2.0.0'),'compatible');
  assert.equal(compatibility('*'),'invalid-range');
  assert.equal(compatibility('>=2.0.0 <1.0.0'),'invalid-range');
  assert.equal(compatibility('^0.1.0','0.2.0'),'incompatible');
  assert.equal(compatibility('^1.0.0','1.1.0-rc.1'),'incompatible');
  for (const input of [palette,{...sample,extra:true},{...sample,id:'closechat.evil'},
    {...sample,permissions:['settings.page.v1']},{...sample,apiVersion:2},{...sample,platforms:['ios']},
    {...sample,engines:{server:'^3.0.0'}},{...sample,server:{guard:true}},{...sample,server:{sql:'DROP TABLE'}}]) {
    assert.throws(()=>parseBundle(input));
  }
  const veil=builtin.find(bundle=>bundle.id===veilId)!;
  assert.deepEqual(veil.permissions.slice().sort(),['ui.interaction.v1','message.protect.v1','settings.page.v1','ui.chat.toolbar.v1','ui.message.menu.v1','ui.selection.menu.v1',
    'storage.sealed.v1','auth.password.v1','auth.passkey.v1','message.selection.v1','message.scan.v1','message.observe.v1','message.active.v1','message.authorize.v1','message.collection.v1',
    'events.protection.v1','ui.message.bubble.v1','ui.feedback.v1','ui.message.badge.v1','ui.surface.v1','client.conversations.v1','storage.schema.v1'].sort());
  assert.throws(()=>parseBundle({...veil,permissions:veil.permissions.filter(permission=>permission!=='ui.message.menu.v1')},true));
  assert.throws(()=>parseBundle({...veil,permissions:veil.permissions.filter(p=>p!=='message.active.v1')},true));
  const veilSettings=veil.storage!.tables!;
  assert.throws(()=>parseBundle({...veil,storage:undefined},true),/plugin_invalid/);
  assert.throws(()=>parseBundle({...veil,storage:{tables:veilSettings.map(table=>({...table,columns:table.columns.map(column=>column.name==='settings'?{...column,type:'text' as const}:column)}))}},true),/plugin_invalid/);
  assert.throws(()=>parseBundle({...veil,storage:{tables:veilSettings.map(table=>({...table,primary:['revision']}))}},true),/plugin_invalid/);
  assert.equal(veilSettings[0]?.name,'settings');
  assert.throws(()=>parseBundle({...veil,client:{...veil.client,slots:veil.client!.slots.filter(slot=>slot!=='message.badge')}},true));
  const table={name:'notes',columns:[{name:'id',type:'string',nullable:false},{name:'body',type:'text',nullable:true}],
    primary:['id'],indexes:[{name:'notes_body',columns:['body'],unique:false}]};
  const plainPermissions=sample.permissions.filter(permission=>permission!=='storage.schema.v1'&&permission!=='storage.data.v1');
  const stored={...sample,id:'demo.storage',permissions:[...plainPermissions,'storage.schema.v1'],storage:{kv:true,tables:[table]}};
  const parsedStorage=parseBundle(stored);
  assert.equal(pluginTableName('demo.storage','notes'),'plugin_demo_storage__notes');
  assert.throws(()=>parseBundle({...stored,permissions:[...sample.permissions]}));
  assert.throws(()=>parseBundle({...stored,storage:{kv:true,tables:[{...table,primary:['body']}]}}));
  assert.throws(()=>parseBundle({...stored,storage:{kv:true,tables:[{...table,columns:[...table.columns,table.columns[0]]}]}}));
  assert.throws(()=>parseBundle({...stored,storage:{tables:[table]}}));
  assert.throws(()=>parseBundle({...stored,storage:{},permissions:sample.permissions}));
  assert.throws(()=>parseBundle({...sample,server:{...sample.server,commands:[{name:'remember',label:'一'},{name:'remember',label:'二'}]}}));
  assert.throws(()=>parseBundle({...sample,server:{commands:[{name:'remember',label:'一'}]},permissions:[...sample.permissions,'server.command.v1']}));
  const blueprint=pluginStorageBlueprint([parsedStorage]);
  assert.equal(blueprint.plugins[0]?.id,'demo.storage');
  const plan=planSchema('mysql',blueprint.tables,new Map());
  assert.match(plan.actions[0]!.sql,/CREATE TABLE IF NOT EXISTS `plugin_demo_storage__notes`/);
  assert.match(plan.actions[0]!.sql,/plugin_account_id/);
  assert.match(plan.actions[0]!.sql,/PRIMARY KEY \(plugin_account_id, id\)/);
  assert.match(plan.actions[0]!.sql,/KEY notes_body \(plugin_account_id, body\)/);
  const dataStored={...stored,permissions:[...plainPermissions,'storage.schema.v1','storage.data.v1'],storage:{kv:true,data:true,tables:[table]}};
  assert.equal(parseBundle(dataStored).storage?.data,true);
  assert.throws(()=>parseBundle({...dataStored,permissions:[...plainPermissions,'storage.schema.v1']}));
  assert.throws(()=>parseBundle({...stored,storage:{kv:true,data:true}}));
  assert.throws(()=>parseBundle({...dataStored,storage:{kv:true,data:true,tables:[{...table,scope:'tenant'}]}}));
  const globalTable={...dataStored,storage:{kv:true,data:true,tables:[{...table,scope:'global'}]}};
  const globalPlan=planSchema('mysql',pluginStorageBlueprint([parseBundle(globalTable)]).tables,new Map());
  assert.doesNotMatch(globalPlan.actions[0]!.sql,/plugin_account_id/);
  assert.match(globalPlan.actions[0]!.sql,/PRIMARY KEY \(id\)/);
  assert.equal(isPluginDataAction(plan.actions[0]!),true);
  assert.equal(isPluginDataAction({table:'messages',sql:'ALTER TABLE `messages` ADD COLUMN `x` INT'}),false);
  const child={...sample,id:'demo.child',requires:[sample.id]};
  assert.deepEqual(resolveGraph([child,sample]).map(b=>b.id),[sample.id,child.id]);
  assert.throws(()=>resolveGraph([child]),/dependency/);
  assert.throws(()=>resolveGraph([child,{...sample,requires:[child.id]}]),/cycle/);
  assert.throws(()=>resolveGraph([sample,sample]),/conflict/);

  const {server:sampleServer,storage:sampleStorage,...toolBase}=sample;
  const shortcut={...toolBase,id:'demo.shortcut',permissions:['settings.page.v1','ui.shortcut.v1'] as const,
    client:{...sample.client,slots:['settings.page','message.context'],actions:undefined,forms:undefined}};
  const parsed=parseBundle(shortcut);
  assert.ok(parsed.client?.slots.includes('message.context'));
  assert.throws(()=>parseBundle({...shortcut,client:{...shortcut.client,slots:['settings.page']}}));
  assert.throws(()=>parseBundle({...shortcut,permissions:['ui.shortcut.v1']}));
  assert.throws(()=>parseBundle({...shortcut,client:{...shortcut.client,slots:['message.context']},permissions:['settings.page.v1','ui.shortcut.v1']}));
  assert.throws(()=>parseBundle({...shortcut,permissions:['ui.shortcut.v1'],client:{...shortcut.client,page:undefined,slots:['message.context']}}));
  assert.ok(!('server' in parsed));

  const actionBase={...sample,id:'demo.action',permissions:['settings.page.v1','message.validate.v1','ui.action.v1','server.command.v1'] as const,
    client:{...sample.client,slots:['settings.page','message.context'],actions:[{command:'remember',label:'记录字数',slot:'message.context'}]}};
  delete (actionBase as {storage?: unknown}).storage;
  const parsedAction=parseBundle(actionBase);
  assert.deepEqual(parsedAction.client?.actions?.[0],{command:'remember',label:'记录字数',slot:'message.context'});
  assert.throws(()=>parseBundle({...actionBase,permissions:['settings.page.v1','message.validate.v1','server.command.v1']}));
  assert.throws(()=>parseBundle({...actionBase,client:{...actionBase.client,actions:[{command:'missing',label:'无',slot:'message.context'}]}}));
  assert.throws(()=>parseBundle({...actionBase,client:{...actionBase.client,slots:['settings.page'],actions:[{command:'remember',label:'记录字数',slot:'message.context'}]}}));
  assert.throws(()=>parseBundle({...actionBase,server:{...sample.server,commands:undefined}}));

  const formBase={...sample,id:'demo.form',permissions:sample.permissions.filter(permission=>permission!=='ui.action.v1'),client:{...sample.client,page:undefined,actions:undefined,slots:['settings.page'],
    forms:[{id:'save',title:'设置',fields:[{name:'note',label:'内容',type:'textarea',required:true,maxLength:100}],action:'archive'}]}};
  assert.equal(parseBundle(formBase).client?.forms?.[0]?.action,'archive');
  assert.throws(()=>parseBundle({...formBase,client:{...formBase.client,forms:[{...formBase.client.forms[0],action:'missing'}]}}));
  assert.throws(()=>parseBundle({...formBase,client:{...formBase.client,forms:[{...formBase.client.forms[0],load:'missing'}]}}));
  assert.throws(()=>parseBundle({...formBase,client:{...formBase.client,forms:[{...formBase.client.forms[0],fields:[{name:'note',label:'内容',type:'select'}]}]}}));
  assert.throws(()=>parseBundle({...formBase,client:{...formBase.client,forms:[{...formBase.client.forms[0],fields:[{name:'note',label:'内容',type:'number',maxLength:10}]}]}}));
  assert.throws(()=>parseBundle({...formBase,client:{...formBase.client,forms:[{...formBase.client.forms[0],fields:[{name:'note',label:'内容',type:'text',options:[{value:'a',label:'A'}]}]}]}}));
  assert.throws(()=>parseBundle({...formBase,server:{...sample.server,commands:undefined}}));
  const selectForm=parseBundle({...formBase,client:{...formBase.client,forms:[{id:'choose',title:'选择',fields:[{name:'mode',label:'模式',type:'select',options:[{value:'a',label:'甲'},{value:'b',label:'乙'}]}],action:'archive'}]}});
  assert.deepEqual(selectForm.client?.forms?.[0]?.fields[0]?.options?.map(option=>option.value),['a','b']);

  const hookBase={...sample,id:'demo.hooks',permissions:[...sample.permissions,'message.before_send.v1','message.after_send.v1'],
    server:{...sample.server,hooks:['message.beforeSend','message.afterSend']}};
  const parsedHooks=parseBundle(hookBase);
  assert.deepEqual(parsedHooks.server?.hooks,['message.beforeSend','message.afterSend']);
  assert.throws(()=>parseBundle({...hookBase,permissions:sample.permissions}));
  assert.throws(()=>parseBundle({...hookBase,server:{...hookBase.server,hooks:['message.beforeSend','message.beforeSend']}}));
  assert.throws(()=>parseBundle({...hookBase,server:{...hookBase.server,program:undefined}}));
});

test('enable policy, dependency removal, monotonic revisions, approval binding and rollback',async()=>{
  const base=initialRegistry(builtin);
  const installed=applyChange(base,change,builtin);
  assert.equal(base.items.length,builtin.length);
  assert.throws(()=>applyChange(installed,change,builtin),/stale/);
  assert.throws(()=>applyChange(base,{...change,id:paletteId,action:'remove'},builtin),/conflict/);
  assert.throws(()=>applyChange(base,{...change,policy:'required'},builtin),/reason/);
  const v2={...sample,version:'1.1.0'};
  const upgraded=applyChange(installed,{...change,revision:1,bundle:v2},builtin);
  const restored=applyChange(upgraded,{...change,revision:2,action:'rollback'},builtin);
  assert.equal(restored.items.at(-1)?.bundle.version,sample.version);
  const child={...sample,id:'demo.child',requires:[sample.id]};
  const pair=applyChange(installed,{...change,revision:1,id:child.id,bundle:child},builtin);
  assert.throws(()=>applyChange(pair,{...change,action:'remove',revision:2},builtin),/dependency/);
  assert.equal(await ticketTarget(change),await ticketTarget({...change}));
  assert.notEqual(await ticketTarget(change),await ticketTarget({...change,enabled:true}));
  assert.equal(can('admin','plugins.write'),false);
  assert.equal(can('superadmin','plugins.write'),true);
  assert.equal(sensitiveActions.some(action => String(action) === 'plugin.change'), false);
  assert.equal(sensitiveActionLabel('plugin.schema.apply'),'同步插件数据结构');
});

test('capacity rejects the fifth server, allows reuse and checks exact program and object bounds',()=>{
  let state=initialRegistry([]);
  const add=(n:number)=>applyChange(state,{...change,id:'sample.app'+n,bundle:{...sample,id:'sample.app'+n},enabled:true,revision:state.revision},[]);
  for(let i=0;i<4;i++)state=add(i);
  assert.throws(()=>add(4),/plugin_capacity/);
  state=applyChange(state,{...change,id:'sample.app0',action:'remove',revision:state.revision},[]);
  assert.equal(add(4).items.length,4);
  const padded=(n:number)=>parseBundle({...sample,server:{...sample.server,program:'x'.repeat(n)}});
  assert.equal(padded(24576).server?.program?.length,24576);
  assert.throws(()=>padded(24577));
  const buckets=(n:number,bytes:number)=>parseBundle({...sample,permissions:[...sample.permissions,'storage.objects.v1'],
    storage:{...sample.storage,buckets:Array.from({length:n},(_,i)=>({name:'files'+i,quotaBytes:67108864,maxObjectBytes:bytes}))}});
  assert.equal(buckets(4,16777216).storage?.buckets?.length,4);
  assert.throws(()=>buckets(5,16777216));
  assert.throws(()=>buckets(4,16777217));
});
test('updates reject incompatible schema reinterpretation before switching packages',()=>{
  const before=parseBundle(sample);
  const after=structuredClone(before);
  const table=after.storage!.tables![0]!;
  table.columns.push({name:'new_field',type:'string',nullable:true});
  assert.deepEqual(storageChanges(before,after),[]);
  table.columns.at(-1)!.nullable=false;
  assert.ok(storageChanges(before,after).includes(table.name+'.new_field'));
  const first=applyChange(initialRegistry([]),change,[]);
  assert.throws(()=>applyChange(first,{...change,revision:1,bundle:{...after,version:'1.1.0'}},[]),/plugin_schema_review/);
  table.columns.pop();
  table.scope='global';
  assert.ok(storageChanges(before,after).includes(table.name));
  table.scope='account';
  table.columns[0]!.type='blob';
  assert.ok(storageChanges(before,after).length);
});

test('deployment pins author and repository, verifies programs and can revoke installed releases',()=>{
  const root=mkdtempSync(join(tmpdir(),'plugin-signature-'));
  try{
    const store=new PluginPackageStore(root);
    const source='https://github.com/fixture/workbench';
    const pair=generateKeyPairSync('ed25519');
    const publicKey=pair.publicKey.export({format:'pem',type:'spki'});
    const bundle=packageToBundle(bundleToPackage(signRelease(sample,source,pair.privateKey.export({format:'pem',type:'pkcs8'}))));
    assert.throws(()=>store.verifyRelease(bundle),/plugin_untrusted/);
    const trust={pins:{[sample.id]:{source,publicKey}},revoked:[] as string[]};
    const write=()=>writeFileSync(join(root,'trust.json'),JSON.stringify(trust));
    write();
    store.verifyRelease(bundle);
    assert.throws(()=>store.verifyRelease(sample),/plugin_untrusted/);
    assert.throws(()=>store.verifyRelease({...bundle,release:{...bundle.release!,source:source+'2'}}),/plugin_untrusted/);
    assert.throws(()=>store.verifyRelease({...bundle,server:{...bundle.server,program:'different'}}),/plugin_untrusted/);
    const next=generateKeyPairSync('ed25519');
    const replacement=signRelease(sample,source,next.privateKey.export({format:'pem',type:'pkcs8'}));
    assert.throws(()=>store.verifyRelease(replacement),/plugin_untrusted/);
    Object.assign(trust.pins[sample.id]!,{publicKeys:[publicKey,next.publicKey.export({format:'pem',type:'spki'})]});
    write();
    store.verifyRelease(bundle);
    store.verifyRelease(replacement);
    trust.revoked.push(bundle.release!.key);write();
    store.verifyRelease(replacement);
    assert.throws(()=>store.verifyRelease(bundle),/plugin_untrusted/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('platform handshake restricts only client resources, including graph dependants',async()=>{
  const veil=builtin.find(b=>b.id===veilId)!;
  const items:PublicPlugin[]=await Promise.all([veil,sample].map(async ({server,...bundle})=>({
    bundle,enabled:true,policy:'recommended' as const,reason:'',digest:await digest(bundle),hasServer:true,
    commands:server?.commands??[],storageReady:true,missingTables:[],pendingFields:0,
  })));
  const catalog={ready:true,revision:8,items};
  const current=await publishCatalog(catalog,webProfile);
  const first=current.items[0]!;
  assert.equal(first.negotiation?.state,'full');
  assert.ok(first.asset);
  assert.equal(first.bundle.client?.program,undefined);
  assert.equal(first.bundle.client?.surfaces?.[0]?.html,undefined);
  assert.deepEqual(await verifyResource(first,items[0]!.bundle,webProfile),items[0]!.bundle);
  await assert.rejects(verifyResource(first,{...items[0]!.bundle,version:'9.0.0'},webProfile),/plugin_digest/);
  const old={...webProfile,loader:'1.0.0'};
  const prior=await publishCatalog(catalog,old);
  assert.equal(prior.items[0]?.asset,undefined);
  assert.equal(prior.items[0]?.negotiation?.recovery,'upgrade');
  assert.ok(prior.items[1]?.asset);
  assert.deepEqual((await publishCatalog(catalog)).items.map(i=>i.bundle.id),[sample.id]);
  const oldPalette=await publishCatalog({...catalog,items:[{...items[1]!,bundle:palette,digest:await digest(palette)}]});
  const downgraded=oldPalette.items[0]!;
  assert.ok(palette.client?.journal);
  assert.equal(downgraded.bundle.client?.journal,undefined);
  assert.equal(downgraded.digest,await digest(downgraded.bundle));
  assert.deepEqual(downgraded.bundle.permissions,palette.permissions);
  const modernOnly={...palette,client:{...palette.client!,surfaces:palette.client!.surfaces!.map(s=>({...s,pages:[{id:'child',title:'子页'}]}))}};
  assert.equal((await publishCatalog({...catalog,items:[{...downgraded,bundle:modernOnly}]})).items.length,0);
  const partial=negotiate(veil,{...webProfile,slots:webProfile.slots.filter(s=>s!=='chat.toolbar')});
  assert.equal(partial.state,'partial');
  assert.ok(!partial.slots.includes('chat.toolbar'));
  assert.equal(negotiate(veil,{...webProfile,platform:'ios'}).recovery,'platform');
  assert.equal(negotiate(veil,{...webProfile,protocol:2}).state,'unknown');
  assert.equal(veil.client?.surfaces?.find(s=>s.slot==='settings.page')?.legacySettings,'veil');
  const previous=negotiate(veil,{...webProfile,features:webProfile.features.filter(f=>f!=='message.collection.v1')});
  assert.equal(previous.state,'unavailable');
  assert.deepEqual(previous.missing,['message.collection.v1']);
  assert.deepEqual(negotiate(veil,{...webProfile,features:webProfile.features.filter(f=>f!=='ui.collection.v1')}).missing,['ui.collection.v1']);
  assert.equal(negotiate(veil,{...webProfile,features:[]}).state,'unavailable');
  assert.throws(()=>pluginProfileSchema.parse({...webProfile,features:['a','a']}));
  assert.throws(()=>pluginProfileSchema.parse({...webProfile,admin:true}));
  assert.throws(()=>parseBundle({...veil,client:{...veil.client,optionalSlots:['chat.toolbar','chat.toolbar']}},true));
  items[1]!.bundle.requires=[veil.id];
  assert.equal(negotiateGraph(items,old).get(sample.id)?.recovery,'dependency');
  items[0]!.bundle.requires=[sample.id];
  assert.equal(negotiateGraph(items,webProfile).get(veil.id)?.state,'unavailable');
});
test('device decisions survive policy changes and cannot grant added permissions',async()=>{
  const item:PublicPlugin={bundle:palette,policy:'recommended',enabled:true,storageReady:true,
    reason:'',missingTables:[],pendingFields:0,commands:[],digest:await digest(palette),hasServer:false};
  const grant={permissions:palette.permissions,prompt:0,version:palette.version,enabled:false};
  assert.equal(decide(item,grant).download,false);
  assert.equal(decide({...item,policy:'required'},grant).active,true);
  assert.equal(decide({...item,policy:'forbidden'},{...grant,enabled:true}).active,false);
  assert.equal(decide({...item,distribution:{automatic:true,defaultEnabled:false,prompt:0}}).download,true);
  assert.equal(decide({...item,distribution:{automatic:true,defaultEnabled:false,prompt:0}}).active,false);
  const changed={...item,distribution:{automatic:true,defaultEnabled:true,prompt:1}};
  for(const enabled of [true,false]){
    const reminder=decide(changed,{...grant,enabled});
    assert.equal(reminder.reprompt,true);
    assert.equal(reminder.download||reminder.active,false);
    assert.equal(decide(changed,{...grant,enabled,prompt:1}).reprompt,false);
  }
  assert.equal(decide(changed,{permissions:palette.permissions,prompt:0,version:palette.version}).active,true);
  const pending=decide({...item,policy:'required'},{...grant,permissions:[],enabled:true});
  assert.deepEqual(pending.added,palette.permissions);
  assert.equal(pending.active||pending.download,false);
  const registry=applyChange({revision:0,items:[]},{...change,id:'sample.client',bundle:{...palette,id:'sample.client'},
    distribution:{automatic:false,defaultEnabled:false,prompt:2}},[]);
  assert.throws(()=>applyChange(registry,{...change,action:'configure',id:'sample.client',revision:1,
    distribution:{automatic:false,defaultEnabled:false,prompt:1}},[]),/plugin_invalid/);
});

test('public catalog excludes server executable and private version history',async()=>{
  const db={query:async(sql:string)=>[sql.includes('DATABASE()')?[{name:'test'}]
    : sql.includes('information_schema.')?[]
    : [{revision:9,catalog:[{bundle:sample,previous:sample,enabled:true,policy:'recommended',reason:''}]}]]};
  const root=mkdtempSync(join(tmpdir(),'catalog-'));
  const store=new PluginPackageStore(root);
  store.write(sample);
  const registry=new PluginRegistry(db as never,store);
  const result=await registry.publicCatalog();
  const item=result.items.find(i=>i.bundle.id===sample.id)!;
  assert.equal(item.hasServer,true);
  assert.equal(item.digest,await digest(item.bundle));
  assert.equal(item.bundle.server,undefined);
  assert.ok(!('previous' in item));
  assert.deepEqual(item.commands,sample.server?.commands);
  assert.equal(item.bundle.client?.program,sample.client.program);
  assert.equal(parsePublicBundle(item.bundle,item.commands).id,sample.id);
  assert.throws(()=>parsePublicBundle({...item.bundle,client:{...item.bundle.client,forms:[{...item.bundle.client?.forms?.[0],action:'missing'}]}},item.commands));
  assert.throws(()=>parsePublicBundle({...item.bundle,server:{program:'x'}},item.commands));
  const client=await registry.clientCatalog(webProfile);
  assert.ok('items' in client);
  const resource={id:sample.id,digest:item.digest,revision:client.revision};
  // This fixture has no storage tables, so publication must remain blocked.
  assert.equal(client.items.find(i=>i.bundle.id===sample.id)?.asset,undefined);
  await assert.rejects(registry.clientCatalog(webProfile,resource),/plugin_stale/);
  store.prune(sample.id,[]);
  rmSync(root,{recursive:true,force:true});
  await assert.rejects(registry.read(),/plugin_store_missing/);
  registry.setReady(false);
  assert.equal((await registry.publicCatalog()).items.find(i=>i.bundle.id===veilId)?.enabled,false);
  assert.equal(readableBy(db as never,'me.account_id'),'');
  registry.setReady(true);
  assert.match(readableBy(db as never,'me.account_id'),/NOT EXISTS/);
  const plan=planSchema('mysql',databaseSchema.business,new Map());
  assert.equal(plan.actions.filter(isPendingPlugin).length,5);
  assert.equal(plan.actions.filter(action=>action.table==='plugin_logs').length,1);
  assert.ok(!isPendingPlugin({table:'plugin_guards',sql:'ALTER TABLE plugin_guards DROP COLUMN seq'}));
});

test('only matching views are hidden, including quotes, without changing source messages',async()=>{
  const rule={keyword:'猫咪',sender:'peer',match:'fuzzy',conversation:'chat'} as const;
  assert.equal(matchesRule(rule,'a','b','chat','猫呀咪'),true);
  assert.equal(matchesRule(rule,'a','a','chat','猫咪'),false);
  assert.equal(matchesRule(rule,'a','b','else','猫咪'),false);
  assert.equal(matchesRule({...rule,match:'exact'},'a','b','chat','猫呀咪'),false);
  const content={text:'reply',reply_to:{reply_to_msg_id:2,sender_account_id:'b',quote_text:'secret',reply_media:'image',future_preview:'private'}};
  const row={conversation_id:'chat',seq:4,body:'reply',content};
  const project=async(id:string,seq:number)=>{
    const db={execute:async()=>[[{id,seq,plugin_id:veilId}]]};
    return (await new PluginHost(db as never,{} as never).project([row as never],'device'))[0]!;
  };
  assert.deepEqual(await project('chat',2),{text:'reply',reply_to:{reply_to_msg_id:2,sender_account_id:'b',quote_text:'',protected_by:veilId}});
  assert.deepEqual(await project('else',2),content);
  assert.deepEqual(await project('chat',4),{text:'',protected_by:veilId});
  assert.equal((await project('else',4)).text,'reply');
  const media={conversation_id:'chat',seq:5,body:'secret',content:{text:'secret',attachment:{id:'private'}}};
  const db={execute:async()=>[[{id:'chat',seq:5,plugin_id:'community.guard'}]]};
  assert.deepEqual(await new PluginHost(db as never,{} as never).project([media as never],'device'),[{text:'',protected_by:'community.guard'}]);
  const future={...media,content:{text:'caption',attachments:[{kind:'file',name:'hidden.zip',id:'private'}],other:{token:'private'}}};
  assert.deepEqual(messageFacts(future.content),{text:'caption',attachment:true,forward_group:false});
  assert.deepEqual(await new PluginHost(db as never,{} as never).project([future as never],'device'),[{text:'',protected_by:'community.guard'}]);
  const bare={conversation_id:'chat',seq:9,body:''};
  const bareDb={execute:async()=>[[{id:'chat',seq:9,plugin_id:veilId}]]};
  assert.deepEqual(await new PluginHost(bareDb as never,{} as never).project([bare as never],'device'),[{text:'',protected_by:veilId}]);
  assert.equal(content.reply_to.quote_text,'secret');
  const veilCommand=accessCommand(builtin.find(b=>b.id===veilId)!.access!);
  assert.ok(!veilCommand.safeParse({action:'reveal',seqs:[2],conversation:crypto.randomUUID(),verified:true}).success);
  assert.ok(!veilCommand.safeParse({action:'configure',rules:[],secret:'short',revision:1}).success);
  assert.ok(veilCommand.safeParse({action:'scan',secret:'longenough',scope:'all'}).success);
  assert.ok(veilCommand.safeParse({action:'scan',secret:'longenough',scope:crypto.randomUUID()}).success);
  assert.ok(!veilCommand.safeParse({action:'scan',secret:'longenough',scope:'everywhere'}).success);
  const cursor={scope:'all',revision:1,conversation:crypto.randomUUID(),seq:42,created:'2026-12-01 12:01:01.123000'};
  const scan={action:'scan',secret:'longenough',scope:'all',cursor};
  assert.ok(veilCommand.safeParse(scan).success);
  for (const seq of [0,-1,0.5,Number.MAX_SAFE_INTEGER+1])
    assert.ok(!veilCommand.safeParse({...scan,cursor:{...cursor,seq}}).success);
  const {matchesAnyRule,revealLabel}=activateVeil({matches:()=>true});
  assert.equal(matchesAnyRule([rule],'a','b','chat','猫呀咪'),true);
  assert.equal(matchesAnyRule([rule],'a','a','chat','猫呀咪'),false);
  assert.equal(revealLabel({text:'',forward_group:{}}),'聊天记录');
  assert.equal(revealLabel({text:'',attachment:true}),'附件');
});

test('collection access uses a separate challenge, scoped reads and an absolute deadline across pages',()=>{
  const bundle=builtin.find(b=>b.id===veilId)!;
  const parser=accessCommand(bundle.access!);
  const conversation=crypto.randomUUID();
  const view={action:'reveal',whole:true,conversation,seqs:[],display:true,secret:'longenough'};
  assert.ok(parser.safeParse(view).success);
  for(const invalid of [{...view,seqs:[1]},{...view,display:false},{...view,action:'release'},
    {action:'guardPage',scope:'all',secret:'longenough'},{action:'guardCount',conversation:'all'},
    {action:'guardRead',conversation,ticket:'a'.repeat(64),seqs:Array.from({length:101},(_,i)=>i+1)}])
    assert.equal(parser.safeParse(invalid).success,false);
  const nativePage={action:'guardPage',scope:'all',native:true,secret:{ticket:'a'.repeat(64)}};
  assert.ok(parser.safeParse(nativePage).success);
  assert.equal(parser.safeParse({...nativePage,content:{text:'untrusted'}}).success,false);
  const {nativeCollection,...summaryOnly}=bundle.access!;
  assert.equal(nativeCollection,true);
  assert.equal(accessCommand(summaryOnly).safeParse(nativePage).success,false);
  const {collection,...legacy}=bundle.access!;
  assert.equal(collection,true);
  assert.equal(accessCommand(legacy).safeParse(view).success,false);
  assert.equal(accessCommand(legacy).safeParse({action:'guardCount',conversation}).success,false);
  const actor={sub:'one',deviceId:'device',sessionId:'login'};
  let now=0;
  const grants=new DisplayGrants(()=>now);
  const {ticket}=grants.openWindow(actor,veilId,conversation,4,'binding',7);
  const read=()=>grants.window(actor,ticket,'binding',7,conversation);
  for(const key of Object.keys(actor))
    assert.throws(()=>grants.window({...actor,[key]:'other'},ticket,'binding',7,conversation),/plugin_expired/);
  assert.throws(()=>grants.window(actor,ticket,'other',7,conversation),/plugin_expired/);
  assert.throws(()=>grants.window(actor,ticket,'binding',8,conversation),/plugin_expired/);
  const page=(offset:number)=>Array.from({length:64},(_,i)=>({seq:offset+i+1,content:{text:'page'}}));
  for(let i=0;i<4;i++)assert.equal(read()(page(i*64)).rows.length,64);
  const inFlight=read();
  grants.close(actor,veilId,ticket,200);
  assert.equal(inFlight(page(192)).rows.length,63);
  now=59999;
  assert.equal(read()(page(0)).ttlMs,1);
  now++;
  assert.throws(()=>inFlight(page(0)),/plugin_expired/);
  assert.throws(read,/plugin_expired/);
});

test('temporary media grants bind to each selected row, provider, login and device, without sliding expiry',()=>{
  let now=0;
  const grants=new DisplayGrants(()=>now);
  const actor={sub:'account',deviceId:'device',sessionId:'session'};
  const attachment={id:'one',kind:'image',width:3,height:4,bytes:12,mime:'image/webp'} as const;
  const rows=[{seq:1,content:{text:'',attachment}},{seq:2,content:{text:'two',inline_media:[{offset:1,attachment:{...attachment,id:'two'}}]}}];
  const issue=()=>grants.open(actor,'a.b','chat',rows,7).ticket!;
  const ticket=issue();
  for(const key of Object.keys(actor))assert.equal(grants.resolve({...actor,[key]:'other'},ticket,'one'),undefined);
  assert.equal(grants.resolve(actor,ticket,'other'),undefined);
  grants.close(actor,'other',ticket);
  assert.deepEqual(grants.resolve(actor,ticket,'one'),{plugin:'a.b',conversation:'chat',seq:1,catalog:7});
  grants.close(actor,'a.b',ticket,1);
  assert.equal(grants.resolve(actor,ticket,'one'),undefined);
  now=59999;
  assert.equal(grants.resolve(actor,ticket,'two')?.seq,2);
  now++;
  assert.equal(grants.resolve(actor,ticket,'two'),undefined);
  const next=issue();
  grants.invalidate(actor.sub);
  assert.equal(grants.resolve(actor,next,'one'),undefined);
});

test('standalone bubble contributions are inert data and cannot claim foreign protected rows',async()=>{
  const declaration={id:'fixture.bubble',version:'1.0.0',apiVersion:1,name:'气泡',author:'Fixture',description:'圆角测试',
    engines:{client:'^1.0.0'},platforms:['web'],readme:'# Demo',requires:[],optional:[],permissions:['ui.message.bubble.v1']};
  const plugin=(bubble:unknown)=>parseBundle({...declaration,client:{slots:['message.bubble'],
    program:'var CloseChatExtension={activate:function(){return '+JSON.stringify({bubble})+'}};'}});
  const valid={incoming:{tone:'outline',shape:'round',badge:{icon:'star',label:'星标'}}};
  const ordinary=plugin(valid);
  assert.deepEqual((await activateClient(parsePublicBundle(ordinary,[]))).bubble,valid);
  assert.throws(()=>parseBundle({...ordinary,permissions:[]}));
  assert.throws(()=>parsePublicBundle({...ordinary,permissions:['ui.feedback.v1']},[]));
  for(const invalid of [{masked:{placeholder:'foreign'}},{revealed:{}},{incoming:{html:'<img>'}},
    {outgoing:{badge:{icon:'lock',label:'untrusted',action:'lock'}}},{incoming:{tone:'url(https://invalid)'}}])
    await assert.rejects(activateClient(plugin(invalid)),/plugin_response/);
  const provider=builtin.find(item=>item.id===veilId)!;
  const binding=await activateClient(provider);
  const bad={...binding,bubble:{...binding.bubble,feedback:{...binding.bubble?.feedback,marked:{
    duration:4000,layers:[{path:'<script>'}]}}}};
  await assert.rejects(activateClient({...provider,client:{...provider.client!,
    program:'var CloseChatExtension={activate:function(){return '+JSON.stringify(bad)+'}};'}}),/plugin_response/);
});

test('WebAuthn platform credential fixtures verify registration and assertions',()=>{
  const fixture = webauthnFixture();
  const origin = 'https://chat.example.test', rpId = 'chat.example.test';
  const challenge = randomBytes(32).toString('base64url');
  const registration = fixture.registration(challenge, origin);
  const registered = verifyPasskeyRegistration(registration,
    { challenge, origin, rpId });
  assert.equal(registered.id, registration.id);
  assert.equal(registered.rpId,rpId);
  const clientData=JSON.parse(Buffer.from(registration.clientDataJSON,'base64url').toString());
  const framed={...registration,clientDataJSON:Buffer.from(JSON.stringify({...clientData,crossOrigin:true})).toString('base64url')};
  assert.throws(()=>verifyPasskeyRegistration(framed,{challenge,origin,rpId}),/access_passkey/);
  assert.equal(rpIdForOrigin(origin), rpId);
  assert.throws(()=>verifyPasskeyRegistration(registration,
    { challenge: 'wrong-challenge', origin, rpId }), /access_passkey/);
  const assertionChallenge = randomBytes(32).toString('base64url');
  const assertion = fixture.assertion(assertionChallenge, origin, 1);
  assert.equal(verifyPasskeyAssertion(assertion, { challenge: assertionChallenge, origin, rpId }, registered), 1);
  assert.throws(()=>verifyPasskeyAssertion(assertion,{challenge:assertionChallenge,origin,rpId},
    {...registered,rpId:'different.example.test'}),/access_passkey/);
  assert.throws(()=>verifyPasskeyAssertion({ ...assertion, signature: 'AAAA' },
    { challenge: assertionChallenge, origin, rpId }, registered), /access_passkey/);
  assert.throws(()=>verifyPasskeyAssertion(assertion,
    { challenge: assertionChallenge, origin: 'https://evil.example.test', rpId }, registered), /access_passkey/);
  assert.throws(()=>verifyPasskeyAssertion(fixture.assertion(assertionChallenge, origin, 1),
    { challenge: assertionChallenge, origin, rpId }, { ...registered, signCount: 2 }),
    /access_passkey/);
});

test('passkey binds the canonical origin without rewriting loopback hosts',()=>{
  for(const host of ['127.0.0.1','127.0.0.2','localhost','dev.localhost','[::1]'])
    assert.equal(rpIdForOrigin('http://'+host+':17883'),host);
  assert.equal(rpIdForOrigin('https://192.168.1.10:17883'),'192.168.1.10');
  assert.throws(()=>rpIdForOrigin('http://localhost.example.org'),/access_passkey/);
  assert.throws(()=>rpIdForOrigin('https://user@chat.example.org'),/access_passkey/);
  assert.equal(rpIdForOrigin('https://chat.example.test'),'chat.example.test');
  assert.throws(()=>rpIdForOrigin('http://192.168.1.10:17883'),/access_passkey/);
});

test('distribution and community identities use the same isolated protection program, UI and scoped calls',async()=>{
  const shipped=builtin.find(b=>b.id===veilId)!;
  assert.equal(packageDigest(shipped),await digest((await compile(source('builtin/veil'),false,[source('../packages/frontend/node_modules')])).bundle));
  const external=parseBundle({...shipped,id:'community.locker'});
  for(const bundle of [shipped,external]){
    const {server,...published}=bundle;
    assert.equal(parsePublicBundle(published,[]).id,bundle.id);
    assert.equal((await activateClient(published)).interactions?.lifetimeMs,60000);
    assert.deepEqual(await selectProtectedRows(published,[{seq:1},{seq:2,protected_by:bundle.id},{seq:3,protected_by:'other.guard'}]),{locked:[2],other:[1]});
    const surface=published.client!.surfaces?.find(item=>item.slot==='settings.page');
    assert.ok(surface?.html,'settings surface missing');
    for (const label of ['公用电脑模式','自动上锁','data-closechat-runtime'])
      assert.ok(surface.html.includes(label), 'Missing surface marker: ' + label);
    let state:string|undefined;
    const account=crypto.randomUUID(),secret='fixture password',conversation=crypto.randomUUID();
    const calls:string[]=[];
    const run=(command:unknown)=>invokeProtection(server!.program!,{account,command,nonce:'a'.repeat(32)},async(method,args:any)=>{
      calls.push(method);
      switch(method){
        case 'load':return state?{settings:state,revision:1}:null;
        case 'hash':return 'hash:'+args;
        case 'insert':case 'update':state=args;return;
        case 'verify':return args.verifier==='hash:'+args.secret;
        case 'selection':return [{seq:1,guarded:true,content:{text:'fixture'}}];
        case 'guards':return;
        default:throw Error('unexpected call '+method);
      }
    });
    assert.deepEqual(await run({action:'status'}),{configured:false});
    assert.deepEqual(await run({action:'setup',secret}),{configured:true,recoveryAvailable:true,recoveryCode:'a'.repeat(32)});
    await run({action:'configure',secret,revision:1,rules:[{keyword:'测试',match:'fuzzy',sender:'peer',conversation}]});
    assert.equal(await invoke(server!.program!,'inspect',{settings:JSON.parse(state!),sender:'other',conversation,text:'测一试'}),true);
    await run({action:'lock',conversation,seqs:[1]});
    assert.ok(calls.includes('guards'));
    await assert.rejects(run({action:'reveal',secret:'other password',conversation,seqs:[1]}),/access_denied/);
    assert.deepEqual(await run({action:'reveal',secret,conversation,seqs:[1]}),{configured:true,preferences:{motion:true},rows:[{seq:1,text:'fixture'}]});
  }
  for(const permission of external.permissions)assert.throws(()=>parseBundle({...external,permissions:external.permissions.filter(p=>p!==permission)}));
  await assert.rejects(invokeProtection('var CloseChatExtension={protect:()=>new Promise(()=>{})}',{},async()=>{}),/plugin_response/);
  await assert.rejects(invokeProtection('var CloseChatExtension={async protect(){while(true)await 0}}',{},async()=>{}),/plugin_host_limit|plugin_execution/);
  assert.deepEqual(await invokeProtection('var CloseChatExtension={async protect(){return [typeof process,typeof require,typeof document,typeof fetch,typeof WebAssembly]}}',{},async()=>{}),
    Array(5).fill('undefined'));
});

test('pinned package files cannot be replaced, omitted, or loaded from manifest metadata alone',()=>{
  const root=mkdtempSync(join(tmpdir(),'closechat-index-'));
  try{
    const store=new PluginPackageStore(root);
    const original=builtin.find(b=>b.id===veilId)!;
    const {id,version}=original;
    writeFileSync(join(root,'index.json'),JSON.stringify([{id,version,sha256:packageDigest(original)}]));
    assert.throws(()=>loadDistribution(root),/plugin_store_missing/);
    store.write(original);
    assert.equal(loadDistribution(root)[0]?.id,id);
    store.write({...original,description:'replacement'});
    assert.throws(()=>loadDistribution(root),/plugin_digest/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('guest pages reject malformed controls, event results and selection of another provider',async()=>{
  const {server,...publicBundle}=builtin.find(b=>b.id===veilId)!;
  const program=(source:string)=>'var CloseChatExtension='+source;
  const guest=(source:string)=>({...publicBundle,client:{...publicBundle.client!,program:program(source)}});
  const input={state:{},form:{},context:{scope:null,conversations:[],local:{},passkeysSupported:true}};
  for(const control of [{type:'html',html:'<b>text</b>'},{type:'button',action:'Bad Action',label:'x'},
    {type:'input',key:'secret',label:'x'},{type:'row',controls:[]}]){
    const view=JSON.stringify({sections:[{title:'test',controls:[control]}]});
    await assert.rejects(renderPluginPage(program('{render:()=>({...'+view+'})}'),input),/plugin_response/);
  }
  const huge=JSON.stringify({sections:[{title:'test',controls:[{type:'code',text:'x'.repeat(2049)}]}]});
  await assert.rejects(renderPluginPage(program('{render:()=>({...'+huge+'})}'),input),/plugin_response/);
  const pageInput={type:'init',state:null,form:{},context:{scope:null,conversations:[],local:{},passkeysSupported:true}};
  for(const result of [{state:{},extra:1},{state:{},form:[]},{state:{},notice:{tone:'bad',text:'x'}}]){
    const value=JSON.stringify(result);
    await assert.rejects(invokePageEvent(program('{event:async()=>({...'+value+'})}'),pageInput,async()=>null),/plugin_response/);
  }
  await assert.rejects(invokePageEvent(program('{event:async()=>({state:{content:"x".repeat(66000)}})}'),pageInput,async()=>null),/plugin_response/);
  await assert.rejects(selectProtectedRows(guest('{selection:()=>({locked:[1],other:[]})}'),
    [{seq:1,protected_by:'another.provider'}]),/plugin_response/);
});

test('client surfaces compile self-contained documents, keep resources local and reject malformed declarations',async()=>{
  const root=mkdtempSync(join(tmpdir(),'closechat-surface-'));
  try {
    mkdirSync(join(root,'ui','panel'),{recursive:true});
    writeFileSync(join(root,'package.json'),JSON.stringify({name:'surface-fixture',version:'1.0.0',private:true}));
    writeFileSync(join(root,'README.md'),'# Surface fixture');
    writeFileSync(join(root,'ui','panel','index.html'),[
      '<!doctype html><html lang="zh-CN"><head>',
      '<link rel="stylesheet" href="./panel.css">',
      '</head><body>',
      '<img src="./badge.svg" alt="">',
      '<div id="root">界面</div>',
      '<script type="module" src="./panel.ts"></script>',
      '</body></html>',
    ].join('\n'));
    writeFileSync(join(root,'ui','panel','panel.css'),'body{color:var(--cc-colorNeutralForeground1,#111)}');
    writeFileSync(join(root,'ui','panel','badge.svg'),'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"></svg>');
    writeFileSync(join(root,'ui','panel','panel.ts'),'const markers="$\'$&";const root=document.getElementById("root");if(root)root.textContent="插件界面"+markers.length;');
    writeFileSync(join(root,'manifest.json'),JSON.stringify({
      id:'fixture.surface',name:'界面夹具',author:'Fixture',description:'验证隔离界面构建',version:'1.0.0',apiVersion:1,
      engines:{client:'^1.0.0'},platforms:['web'],requires:[],optional:[],
      permissions:['ui.surface.v1','settings.page.v1'],
      client:{slots:['settings.page','primary.navigation'],surfaces:[
        {id:'settings',title:'设置',slot:'settings.page',entry:'ui/panel/index.html'},
        {id:'workspace',title:'工作区',slot:'primary.navigation',entry:'ui/panel/index.html'},
      ]},
    }));
    const {bundle}=await compile(root,false);
    assert.equal(bundle.client?.program,undefined);
    assert.equal(bundle.server,undefined);
    const settings=bundle.client!.surfaces![0]!;
    assert.match(settings.html??'',/data-closechat-runtime/);
    assert.match(settings.html??'',/body\{color:var\(--cc-colorNeutralForeground1/);
    assert.match(settings.html??'',/data:image\/svg\+xml;base64,/);
    assert.match(settings.html??'',/插件界面/);
    assert.doesNotMatch(settings.html??'',/src="\.\/panel\.ts"/);
    assert.deepEqual(parseBundle(bundle),bundle);
    assert.equal(parsePublicBundle(bundle,[]).id,'fixture.surface');
    const custom={...bundle,administration:{title:'指南',manual:'安装说明'},permissions:[...bundle.permissions,'theme.tokens.v1'],
      client:{...bundle.client,tokens:{pluginAccent:'colorBrandForeground1'},surfaces:[{...settings,
        pages:[{id:'list',title:'列表'},{id:'item',title:'详情',parent:'list'}]},bundle.client!.surfaces![1]]}};
    assert.deepEqual(parseBundle(custom),custom);
    assert.throws(()=>parseBundle({...custom,permissions:bundle.permissions}),/plugin_invalid/);
    assert.throws(()=>parseBundle({...custom,client:{...custom.client,tokens:{pluginAccent:'url(https://example.org)'}}}));
    custom.client.surfaces[0].pages[0].parent='item';
    assert.throws(()=>parseBundle(custom));
    const duplicate={...settings,pages:[{id:'work',title:'工作'},{id:'work',title:'重复'}]};
    const invalid={...bundle,client:{...bundle.client,surfaces:[duplicate,bundle.client!.surfaces![1]!]}};
    assert.throws(()=>parseBundle(invalid),/plugin_invalid/);
    assert.throws(()=>parsePublicBundle(invalid,[]),/plugin_invalid/);
    const document=sealSurfaceDocument(settings.html!);
    assert.ok(document.indexOf('Content-Security-Policy')<document.indexOf('data-closechat-runtime'));
    assert.match(document,/connect-src 'none'/);
    assert.throws(()=>sealSurfaceDocument('<head><meta http-equiv="Content-Security-Policy" content="default-src *"></head>'));
    assert.throws(()=>parseBundle({...bundle,permissions:['settings.page.v1']}));
    assert.throws(()=>parseBundle({...bundle,client:{...bundle.client,slots:['settings.page']}}));
    assert.throws(()=>parseBundle({...bundle,client:{...bundle.client,surfaces:[{id:'dup',title:'一',slot:'settings.page',entry:'ui/panel/index.html',html:'<head></head>'},
      {id:'dup',title:'二',slot:'settings.page',entry:'ui/panel/index.html',html:'<head></head>'}]}}));
    assert.throws(()=>parseBundle({...bundle,client:{...bundle.client,surfaces:[{id:'missing',title:'缺失',slot:'settings.page',entry:'ui/panel/index.html'}]}}));
    assert.throws(()=>parseBundle({...bundle,permissions:['ui.surface.v1']}));
    writeFileSync(join(root,'ui','panel','index.html'),'<!doctype html><html><head></head><body><script src="https://example.test/x.js"></script></body></html>');
    await assert.rejects(compile(root,false));
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('settings access expires at idle and absolute limits, even across ticket rotation',()=>{
  let time=0;
  const sessions=new SettingsSessions(()=>time);
  const issue=()=>sessions.issue('first',3)!.ticket;
  const expired=issue();
  const live=sessions.lifetime(expired);
  assert.ok(live());
  time=60_000;
  assert.equal(live(),false);
  assert.throws(()=>sessions.consume(expired,'first',3),/plugin_expired/);
  let ticket=issue();
  for(let index=0;index<3;index++){
    time+=55_000;
    const prior=sessions.lifetime(ticket);
    assert.ok(prior());
    const entry=sessions.consume(ticket,'first',3);
    ticket=sessions.issue('first',3,entry)!.ticket;
    assert.equal(prior(),false,'a page change must retire the preceding media grant');
  }
  time+=15_000;
  assert.throws(()=>sessions.consume(ticket,'first',3),/plugin_expired/);
  const stale=issue();
  assert.throws(()=>sessions.consume(stale,'first',4),/plugin_expired/);
  assert.throws(()=>sessions.consume(stale,'first',3),/plugin_expired/);
});

test('conversation plugin links resolve only under chat and only for a conversation UUID',()=>{
  const link='/messages/11111111-1111-4111-8111-111111111111/plugins/fixture.surface';
  assert.equal(isPluginPage(link),true);
  assert.equal(isPluginPage(link,'/admin'),false);
  assert.equal(isPluginPage('/messages/search/plugins/fixture.surface'),false);
  assert.equal(isPluginPage(link+'/script.js'),false);
});

test('message permits require every provider and cannot move between requests, actors or login sessions',t=>{
  const permits=new OperationPermits();
  const actor={account:'a',login:'l',device:'d'};
  const operation={type:'message.forward' as const,conversation:crypto.randomUUID(),target:crypto.randomUUID(),
    mode:'single' as const,includeSource:true,seqs:[1,2,3]};
  const scope={...actor,operation,plugin:'fixture.alpha',version:'1.0.0',revision:1,catalog:2,
    guarded:[1,2],inherit:true,method:'password' as const};
  const owners=new Map([[scope.plugin,[1,2]],['fixture.beta',[2]]]);
  const first=permits.issue(scope);
  const second=permits.issue({...scope,plugin:'fixture.beta',guarded:[2]});
  const both=[first,second];
  assert.throws(()=>permits.consume(actor,operation,owners,[first]),/access_denied/);
  assert.throws(()=>permits.consume(actor,operation,owners,[first,first]),/access_denied/);
  for(const key of ['account','device','login'])
    assert.throws(()=>permits.consume({...actor,[key]:'other'},operation,owners,both),/access_denied/);
  for(const change of [{target:'other'},{seqs:[2]},{mode:'group' as const},{includeSource:false}])
    assert.throws(()=>permits.consume(actor,{...operation,...change},owners,both),/access_denied/);
  assert.throws(()=>permits.consume(actor,operation,new Map([[scope.plugin,[2]]]),both),/access_denied/);
  assert.equal(permits.consume(actor,operation,owners,both).size,2);
  assert.throws(()=>permits.consume(actor,operation,owners,both),/access_denied/);
  assert.deepEqual(inheritedProviders(owners,1),[scope.plugin]);
  assert.deepEqual(inheritedProviders(owners,2),[...owners.keys()]);
  assert.deepEqual(inheritedProviders(owners,3),[]);
  assert.deepEqual(inheritedProviders(owners),[...owners.keys()]);
  const recall={type:'message.recall' as const,conversation:operation.conversation,seqs:[1,2]};
  const ticket=permits.issue({...scope,operation:recall,inherit:false});
  const consume=(seq:number)=>permits.consume(actor,{...recall,seqs:[seq]},new Map([[scope.plugin,[seq]]]),[ticket]);
  assert.equal(consume(1).size,1);
  assert.throws(()=>consume(1),/access_denied/);
  assert.throws(()=>consume(3),/access_denied/);
  const expired=performance.now()+60_001;
  t.mock.method(performance,'now',()=>expired);
  assert.throws(()=>consume(2),/access_denied/);
});

test('guard manifests can drop slots, declare distinct operations and compose ordinary services',async()=>{
  const seed=builtin.find(b=>b.id===veilId)!;
  const guard=parseBundle({...seed,id:'fixture.combined',client:{...seed.client,
    optionalSlots:['selection.toolbar'],slots:seed.client!.slots.filter(s=>s!=='chat.toolbar'&&s!=='message.badge')},
    access:{...seed.access,nativeCollection:undefined,collection:undefined,table:'policy',operations:[{name:'pin',kind:'mark'},
      {name:'explain',kind:'review'},{name:'consent',kind:'authorize'},
      {name:'save',kind:'manage',fields:{choices:'json',enabled:'boolean'}}]},
    storage:{tables:[{...seed.storage!.tables![0],name:'policy'}],buckets:[{name:'clips',quotaBytes:70000}]},
    permissions:[...seed.permissions.filter(p=>p!=='message.collection.v1'&&p!=='ui.chat.toolbar.v1'&&p!=='ui.message.badge.v1'),
      'server.command.v1','storage.objects.v1','server.task.v1','http.route.v1','network.fetch.v1','server.rpc.provide.v1',
      'message.before_send.v1','message.after_send.v1','message.validate.v1'],
    server:{...seed.server,validateSend:true,commands:[{name:'count',label:'统计'}],hooks:['message.beforeSend','message.afterSend'],
      tasks:[{name:'sync',every:60,command:'count'}],network:['https://api.example.com'],
      provides:[{service:'count.v1',version:'1.0.0',command:'count'}],
      routes:[{method:'POST',path:'stats',auth:'account',command:'count'}]}});
  const {server,...published}=guard;
  assert.equal(parsePublicBundle(published,server!.commands!).id,guard.id);
  const parse=accessCommand(guard.access!);
  const pin={action:'pin',conversation:crypto.randomUUID(),seqs:[1]};
  assert.equal(parse.parse(pin).kind,'mark');
  const operation={type:'message.forward',conversation:pin.conversation,seqs:[1,3],target:crypto.randomUUID(),mode:'group',includeSource:true};
  const approve={action:'consent',operation,revision:1,secret:'fixture credential'};
  assert.equal(parse.parse(approve).kind,'authorize');
  for(const invalid of [{...approve,secret:{ticket:'a'.repeat(64)}},{...approve,display:true},
    {...approve,decision:'allow'},{...approve,operation:{...operation,type:'message.future'}},
    {...approve,operation:{...operation,includeSource:false}},{...approve,operation:{...operation,seqs:[3,1]}}])
    assert.equal(parse.safeParse(invalid).success,false);
  assert.throws(()=>parseBundle({...guard,access:{...guard.access,effects:undefined}}));
  assert.throws(()=>parseBundle({...guard,access:{...guard.access,operations:guard.access!.operations.filter(op=>op.kind!=='review')}}));
  for(const invalid of [{...pin,verified:true},{...pin,action:'lock'},{...pin,seqs:[1,1]},
    {action:'save',enabled:true,secret:'longenough'},{action:'save',enabled:1,choices:[],secret:'longenough'}])
    assert.equal(parse.safeParse(invalid).success,false);
  for(const op of [{name:'count',kind:'mark'},{name:'pin',kind:'scan'},
    {name:'sample',kind:'manage',fields:{secret:'json'}},{name:'closeDisplay',kind:'mark'}])
    assert.throws(()=>parseBundle({...guard,access:{...guard.access,operations:[...guard.access!.operations,op]}}));
  for(const p of ['message.authorize.v1','message.before_send.v1','network.fetch.v1','storage.objects.v1','ui.interaction.v1'])
    assert.throws(()=>parseBundle({...guard,permissions:guard.permissions.filter(x=>x!==p)}));
  const noToolbar=parseBundle({...seed,id:'fixture.compact',
    permissions:seed.permissions.filter(p=>p!=='ui.chat.toolbar.v1'&&p!=='ui.message.badge.v1'),client:guard.client});
  assert.ok(!(await activateClient(noToolbar)).interactions!.items.some(item=>item.slot==='chat.toolbar'));
  const menusOnly=parseBundle({...noToolbar,
    permissions:noToolbar.permissions.filter(p=>p!=='ui.feedback.v1'&&p!=='ui.message.bubble.v1'),
    client:{...noToolbar.client,motion:undefined,feedback:undefined,slots:noToolbar.client!.slots.filter(slot=>slot!=='message.bubble')}});
  const menus=await activateClient(menusOnly);
  assert.equal(menus.bubble,undefined);
  assert.ok(menus.interactions?.items.every(i=>i.slot!=='message.bubble'));
  assert.throws(()=>parseBundle({...seed,client:undefined,platforms:[],permissions:seed.permissions.filter(p=>!p.startsWith('ui.')&&p!=='settings.page.v1'&&p!=='client.conversations.v1')}));
  const headless=parseBundle({...seed,id:'fixture.headless',access:{...seed.access,nativeCollection:undefined},client:undefined,platforms:[],
    permissions:seed.permissions.filter(p=>!p.startsWith('ui.')&&p!=='settings.page.v1'&&p!=='client.conversations.v1')});
  assert.deepEqual(await activateClient(headless),{});
});

test('ordinary interaction callbacks receive bounded metadata and cannot request privileged effects',async()=>{
  const item={slot:'message.bubble',label:'摘要',id:'summarize',icon:'info',target:'normal'} as const;
  const bundle=(reply:unknown)=>parseBundle({id:'fixture.interactions',name:'摘要',version:'1.0.0',apiVersion:1,author:'Fixture',
    description:'metadata',engines:{client:'^1.0.0'},platforms:['web'],readme:'# Demo',requires:[],optional:[],
    permissions:['ui.message.bubble.v1','ui.interaction.v1'],client:{slots:['message.bubble'],interactions:true,
      program:'var CloseChatExtension={activate:function(){return '+JSON.stringify({interactions:{idle:'info',items:[item]},
        bubble:{incoming:{badge:{label:'摘要',icon:'info',action:item.id}}}})+'},interact:function(event){return '+JSON.stringify(reply)+'}};'}});
  const provider=bundle({kind:'notice',text:'完成'});
  assert.equal((await activateClient(provider)).interactions?.items[0]?.id,item.id);
  const row={seq:1,text:'private',status:'sent',own:true,attachment:{ticket:'secret'}};
  const rows=projectSelection(provider,item,[row,{...row,seq:2,forward_group:{}},{...row,seq:3,attachment:undefined}]);
  assert.deepEqual(rows.map(r=>r.kind),['attachment','record','text']);
  assert.ok(!JSON.stringify(rows).includes('private')&&!JSON.stringify(rows).includes('secret'));
  assert.throws(()=>projectSelection(provider,item,[{...row,protected_by:veilId}]));
  assert.throws(()=>projectSelection(provider,item,[{...row,is_recalled:true}]));
  assert.throws(()=>parseBundle({...provider,client:{...provider.client,text:true}}));
  const text=parseBundle({...provider,client:{...provider.client,text:true},permissions:[...provider.permissions,'message.text.v1']});
  assert.equal(projectSelection(text,item,[{...row,text:'x'.repeat(5000)}])[0]!.text?.length,4096);
  const owner=builtin.find(b=>b.id===veilId)!;
  assert.deepEqual(projectSelection(owner,{...item,target:'owned'},[{...row,protected_by:veilId}]),[{seq:1,own:true,kind:'protected'}]);
  for(const phase of ['open','confirm','result','cancel'] as const)
    assert.deepEqual(await interact(provider,item,phase,{rows}),{kind:'notice',text:'完成'});
  const dialog={kind:'dialog',title:'摘要',hint:'选择',confirm:'提交',field:'内容'};
  assert.deepEqual(await interact(bundle(dialog),item,'open',{rows}),dialog);
  for(const invalid of [{...dialog,operation:'reveal'},{kind:'settings',scoped:true},{kind:'conceal'},
    {...dialog,html:'<script>'},{...dialog,key:{start:'x',finish:'y',label:'x'}}])
    await assert.rejects(interact(bundle(invalid),item,'open',{rows}),/plugin_response/);
  await assert.rejects(interact(bundle({kind:'command',name:'count'}),item,'result',{}),/plugin_response/);
});

test('settings assertions require an unambiguous challenge pair and host-only proof fields',()=>{
  const bundle=builtin.find(b=>b.id===veilId)!;
  const access=bundle.access!;
  const operations=access.operations;
  const start=operations.find(op=>op.kind==='openChallenge')!;
  const finish=operations.find(op=>op.kind==='openKey')!;
  for(const changed of [operations.filter(op=>op!==start),operations.filter(op=>op!==finish),
    [...operations,{...finish,name:'duplicate'}],operations.map(op=>op===start?{...op,fields:{injected:'json'}}:op)]){
    assert.throws(()=>parseBundle({...bundle,access:{...access,operations:changed}}));
  }
  const parse=accessCommand(access);
  assert.equal(parse.parse({action:start.name}).kind,'openChallenge');
  for(const bad of [{action:start.name,begin:true},{action:finish.name,secret:'a test password',begin:true},
    {action:finish.name,begin:true,credential:{}},{action:start.name,authorized:true}])
    assert.equal(parse.safeParse(bad).success,false);
});

test('plugin journals accept bounded literal events, with server diagnostics private to the server',async()=>{
  const entry=builtin.find(b=>b.id===veilId)!;
  await checkServerEntry(entry);
  await assert.rejects(checkServerEntry({...entry,server:{...entry.server,program:'var CloseChatExtension={inspect(){}}'}}),/plugin_execution/);
  const {server,...visible}=entry;
  assert.ok(!JSON.stringify(visible).includes(server!.journal!.loaded!));
  assert.equal(parsePublicBundle(visible,[]).client?.journal?.loaded,entry.client?.journal?.loaded);
  for(const journal of [{loaded:'fake\\nline'},{success:{lock:'x'.repeat(81)}},{loaded:'ok',data:'unexpected'},
      {success:Object.fromEntries(Array.from({length:49},(_,i)=>['event'+i,'ok']))}]){
    assert.throws(()=>parseBundle({...entry,client:{...entry.client,journal}}));
    assert.throws(()=>parseBundle({...entry,server:{...entry.server,journal}}));
  }
});

test('feedback scenes are bounded isolated vectors, independent of host rendering',async()=>{
  const owner=builtin.find(b=>b.id===veilId)!;
  for(const [clip,ms] of Object.entries({lock:1020,unlock:940,confirm:1662,lockConfirm:1570})){
    const data=await renderMotion(owner,clip);
    assert.equal(data.duration,ms/.77);
    assert.ok(data.frames.length>=140);
    assert.equal(data.frames.at(-1)?.groups.length,1);
  }
  const valid=await renderMotion(owner,'lock');
  const malformed=(result:unknown)=>({...owner,client:{...owner.client!,
    program:'var CloseChatExtension={motion:function(){return '+JSON.stringify(result)+'}};'}});
  for(const bad of [{...valid,frames:[]},{...valid,frames:valid.frames.slice(0,2),duration:60000},
    {...valid,frames:valid.frames.slice(0,2).map(frame=>({...frame,groups:[{pose:[0,0,0,1],paths:[{d:'<script>'}]}]}))}])
    await assert.rejects(renderMotion(malformed(bad),'x'),/plugin_response/);
  await assert.rejects(renderMotion({...owner,permissions:[]},'lock'),/plugin_invalid/);
});

test('active views reject stale visits, separate heartbeat from input and revoke attached media',()=>{
  let now=0;
  const windows=new ActiveViews(()=>now),media=new DisplayGrants(()=>now);
  const owner={sub:'alice',deviceId:'one',sessionId:'auth',catalog:1,revision:2,plugin:'p.a',origin:'site',conversation:'a'};
  for(const invalid of [-1,1,3601,NaN,'0'])assert.throws(()=>windows.open(owner,invalid),/plugin_response/);
  const {ticket}=windows.open(owner,60);
  for(const key of Object.keys(owner))assert.throws(()=>windows.resume({...owner,[key]:'other'},ticket,true),/plugin_expired/);
  windows.observe('p.a','alice','a',1,2,3,'uuid');
  const visit=windows.resume(owner,ticket,false);
  assert.deepEqual([...visit.batch],[[3,'uuid']]);
  visit.finish(false);
  const attachment={id:'image',kind:'image',width:3,height:4,bytes:12,mime:'image/webp'} as const;
  const access=media.open(owner,'p.a','a',[{seq:3,content:{text:'',attachment}}],1,visit.alive).ticket!;
  for(now=10000;now<=50000;now+=10000){
    const next=windows.resume(owner,ticket,false);
    assert.equal(next.batch.size,0);
    next.finish(false);
    assert.equal(media.resolve(owner,access,'image')?.seq,3);
  }
  assert.equal(media.resolve(owner,access,'image'),undefined);
  assert.throws(()=>windows.resume(owner,ticket,false),/plugin_expired/);
  const crashed=windows.open(owner,0);
  now+=30000;
  assert.throws(()=>windows.resume(owner,crashed.ticket,false),/plugin_expired/);
  const active=windows.open(owner,30);
  now+=20000;
  windows.resume(owner,active.ticket,false).finish(true);
  now+=20000;
  const closing=windows.resume(owner,active.ticket,false);
  windows.resume(owner,active.ticket,true);
  assert.throws(()=>closing.finish(true),/plugin_expired/);
});

test('SDK maps actual isolated client and server throws, excluding source bodies and machine paths',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cc-source-'));
  try{
    const write=(name:string,data:string)=>writeFileSync(join(dir,name),data);
    write('package.json','{"version":"1.0.0"}');
    write('manifest.json',JSON.stringify({id:'example.mapping',version:'1.0.0',apiVersion:1,client:{slots:[]},server:{}}));
    write('README.md','Fixture');
    for(const side of ['client','server'])write(side+'.ts','export function activate(){\n  throw new Error("not-for-logs");\n}\n');
    const {bundle}=await compile(dir,false);
    for(const side of ['client','server'] as const){
      const entry=bundle[side];
      assert.deepEqual(Object.keys(entry.debugMap).sort(),['mappings','sources']);
      await assert.rejects(invoke(entry.program,'activate',{}),error=>{
        assert.ok(error instanceof PluginFault);
        const lines=mappedFrames(error,side==='client'?'client.js':'server.js',entry.debugMap);
        assert.ok(lines.some(frame=>frame.includes(side+'.ts:2:')),JSON.stringify(lines));
        assert.doesNotMatch(lines.join(' '),/not-for-logs|cc-source-/);
        assert.ok(mappedFrames(error,'client.js',{sources:['../../secret.ts'],mappings:'AAAA'}).every(f=>!f.includes('secret')));
        return true;
      });
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});
