/*
 * Exercise the same SDK output imported by the two installers, including
 * isolation and admission failures. No private keys or external services.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from '../../plugins/sdk/cli.mjs';
import { activateClient, invokeProtection, invokePageEvent, renderPluginPage, selectProtectedRows, invoke, invokeCommand, invokeHostedCommand, invokeHostedHook, runTool, validateMessage } from '../../packages/plugin-loader/isolate.ts';
import { applyChange, compatibility, digest, initialRegistry, parseBundle, parsePublicBundle, pluginTableName, resolveGraph, ticketTarget } from '../../packages/plugin-loader/registry.ts';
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
import { can, reauthNeedsPassword, sensitiveActionLabel } from '../../packages/shared/src/admin.ts';
import { veilCommand } from '../../packages/shared/src/plugins.ts';
import { sealSurfaceDocument } from '../../packages/plugin-loader/ui-surface.ts';
import { bundleToPackage, packZip, packageToBundle, unpackZip } from '../../packages/plugin-loader/package-file.ts';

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
  assert.deepEqual(veil.permissions.slice().sort(),['message.protect.v1','settings.page.v1','ui.chat.toolbar.v1','ui.message.menu.v1','ui.selection.menu.v1',
    'storage.sealed.v1','auth.password.v1','auth.passkey.v1','message.selection.v1','message.scan.v1','message.observe.v1',
    'events.protection.v1','ui.message.badge.v1','ui.surface.v1','client.conversations.v1','storage.schema.v1'].sort());
  assert.throws(()=>parseBundle({...veil,permissions:veil.permissions.filter(permission=>permission!=='ui.message.menu.v1')},true));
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
  assert.equal(reauthNeedsPassword('plugin.change'),true);
  assert.equal(sensitiveActionLabel('plugin.schema.apply'),'同步插件数据结构');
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
  const content={text:'reply',reply_to:{reply_to_msg_id:2,sender_account_id:'b',quote_text:'secret'}};
  const row={conversation_id:'chat',seq:4,body:'reply',content};
  const project=async(id:string,seq:number)=>{
    const db={execute:async()=>[[{id,seq,plugin_id:veilId}]]};
    return (await new PluginHost(db as never,{} as never).project([row as never],'device'))[0]!;
  };
  assert.deepEqual(await project('chat',2),{text:'reply'});
  assert.deepEqual(await project('chat',4),{text:'消息已上锁',protected_by:veilId});
  assert.equal((await project('else',4)).text,'reply');
  const media={conversation_id:'chat',seq:5,body:'secret',content:{text:'secret',attachment:{id:'private'}}};
  const db={execute:async()=>[[{id:'chat',seq:5,plugin_id:'community.guard'}]]};
  assert.deepEqual(await new PluginHost(db as never,{} as never).project([media as never],'device'),[{text:'消息已上锁',protected_by:'community.guard'}]);
  const bare={conversation_id:'chat',seq:9,body:''};
  const bareDb={execute:async()=>[[{id:'chat',seq:9,plugin_id:veilId}]]};
  assert.deepEqual(await new PluginHost(bareDb as never,{} as never).project([bare as never],'device'),[{text:'消息已上锁',protected_by:veilId}]);
  assert.equal(content.reply_to.quote_text,'secret');
  assert.ok(!veilCommand.safeParse({action:'reveal',seqs:[2],conversation:crypto.randomUUID(),verified:true}).success);
  assert.ok(!veilCommand.safeParse({action:'configure',rules:[],secret:'short',revision:1}).success);
  assert.ok(veilCommand.safeParse({action:'scan',secret:'longenough',scope:'all'}).success);
  assert.ok(veilCommand.safeParse({action:'scan',secret:'longenough',scope:crypto.randomUUID()}).success);
  assert.ok(!veilCommand.safeParse({action:'scan',secret:'longenough',scope:'everywhere'}).success);
  const {matchesAnyRule,revealLabel}=activateVeil({matches:()=>true});
  assert.equal(matchesAnyRule([rule],'a','b','chat','猫呀咪'),true);
  assert.equal(matchesAnyRule([rule],'a','a','chat','猫呀咪'),false);
  assert.equal(revealLabel({text:'',forward_group:{}}),'聊天记录');
  assert.equal(revealLabel({text:''}),'图片');
});

test('WebAuthn platform credential fixtures verify registration and assertions',()=>{
  const fixture = webauthnFixture();
  const origin = 'https://chat.example.test', rpId = 'chat.example.test';
  const challenge = randomBytes(32).toString('base64url');
  const registration = fixture.registration(challenge, origin);
  const registered = verifyPasskeyRegistration(registration,
    { challenge, origin, rpId });
  assert.equal(registered.id, registration.id);
  assert.equal(rpIdForOrigin(origin), rpId);
  assert.throws(()=>verifyPasskeyRegistration(registration,
    { challenge: 'wrong-challenge', origin, rpId }), /veil_passkey/);
  const assertionChallenge = randomBytes(32).toString('base64url');
  const assertion = fixture.assertion(assertionChallenge, origin, 1);
  assert.equal(verifyPasskeyAssertion(assertion, { challenge: assertionChallenge, origin, rpId }, registered), 1);
  assert.throws(()=>verifyPasskeyAssertion({ ...assertion, signature: 'AAAA' },
    { challenge: assertionChallenge, origin, rpId }, registered), /veil_passkey/);
  assert.throws(()=>verifyPasskeyAssertion(assertion,
    { challenge: assertionChallenge, origin: 'https://evil.example.test', rpId }, registered), /veil_passkey/);
  assert.throws(()=>verifyPasskeyAssertion(fixture.assertion(assertionChallenge, origin, 1),
    { challenge: assertionChallenge, origin, rpId }, { ...registered, signCount: 2 }),
    /veil_passkey/);
});

test('passkey relying party accepts loopback IPv4 and localhost over HTTP',()=>{
  assert.equal(rpIdForOrigin('http://127.0.0.1:17883'),'127.0.0.1');
  assert.equal(rpIdForOrigin('http://localhost:17883'),'localhost');
  assert.equal(rpIdForOrigin('http://[::1]:17883'),'[::1]');
  assert.equal(rpIdForOrigin('https://chat.example.test'),'chat.example.test');
  assert.throws(()=>rpIdForOrigin('http://192.168.1.10:17883'),/veil_passkey/);
});

test('distribution and community identities use the same isolated protection program, UI and scoped calls',async()=>{
  const shipped=builtin.find(b=>b.id===veilId)!;
  assert.equal(packageDigest(shipped),await digest((await compile(source('builtin/veil'),false)).bundle));
  const external=parseBundle({...shipped,id:'community.locker'});
  for(const bundle of [shipped,external]){
    const {server,...published}=bundle;
    assert.equal(parsePublicBundle(published,[]).id,bundle.id);
    assert.equal((await activateClient(published)).protection?.lifetimeMs,60000);
    assert.deepEqual(await selectProtectedRows(published,[{seq:1},{seq:2,protected_by:bundle.id},{seq:3,protected_by:'other.guard'}]),{locked:[2],other:[1]});
    const surface=published.client!.surfaces?.find(item=>item.slot==='settings.page');
    assert.ok(surface?.html,'settings surface missing');
    assert.match(surface.html,/公用电脑模式/);
    assert.match(surface.html,/自动上锁/);
    assert.match(surface.html,/data-closechat-runtime/);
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
    await assert.rejects(run({action:'reveal',secret:'other password',conversation,seqs:[1]}),/veil_denied/);
    assert.deepEqual(await run({action:'reveal',secret,conversation,seqs:[1]}),{configured:true,rows:[{seq:1,text:'fixture'}]});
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
