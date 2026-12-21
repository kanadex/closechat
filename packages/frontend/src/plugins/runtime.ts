/*
 * The browser stores reviewed declarations in IndexedDB. Server artifacts and
 * local packages have separate lifecycles. Portable entries run in QuickJS with no browser bindings.
 */
import {mappedFrames} from '../../../plugin-loader/diagnostics.ts';
import { decide, distribution, usable, type Decision } from '../../../plugin-loader/catalog.ts';
import { acceptInline, checkIndex, materialize, type FetchCatalog } from './resources.ts';
import { activateClient } from '../../../plugin-loader/isolate.ts';
import type { ClientBindings } from '../../../plugin-loader/registry.ts';
import { applyChange, dependencyId, dependencySatisfied, digest, parseBundle, resolveGraph,
  type Bundle, type Catalog, type Change, type Installation, type PluginLog, type Registry } from '../../../plugin-loader/registry.ts';
import type { PluginCommand } from '@closechat/shared/plugins';
import { PLUGIN_PACKAGE_LIMIT, packageToBundle } from '../../../plugin-loader/package-file.ts';
import {useSyncExternalStore} from 'react';
import { createStore } from '../stores.ts';

export type Entry = Installation & { source: '内置'|'本机安装'|'服务器托管'; hasServer: boolean; active: boolean;
  commands: PluginCommand[]; added?:string[]; reprompt?:boolean; frames?:string[]; negotiation?:import('@closechat/shared/plugins').Negotiation; activationMs?:number; digest?:string; fault?:boolean; blocked?: string; storageReady?: boolean; missingTables?: string[] };
type Local = { serial?:number; decisions?:Record<string,Decision>; installs: Registry; switches: Record<string,boolean>; cache: Catalog | null };
type State = { entries: Entry[]; ready: boolean; pending: boolean; failed: boolean; revision: number; syncing: boolean; lastSync: number | null };
export const logs = createStore<PluginLog[]>([]);
export function record(source: string, message: string, level: PluginLog['level']='info',frames?:string[]) {
  message=message.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,' ').slice(0,300);
  logs.set(rows => [...rows.slice(-499),{ at:Date.now(), source, level, message,...(frames?.length?{frames}:{}) }]);
}

// Bind delayed callbacks to the active package instance. Never log a frame's
// raw method, parameters, reply, exception, route or conversation identifiers.
const traceLimits=new WeakMap<Bundle,{at:number; count:number}>();
export function trace(bundle:Bundle, label:string, started:number, level:PluginLog['level']='info',error?:unknown){
  if(!pluginState.get().entries.some(e=>e.active&&e.bundle===bundle))return;
  const now=performance.now();
  let budget=traceLimits.get(bundle);
  if(!budget||now-budget.at>=60000){
    budget={at:now,count:0};
    traceLimits.set(bundle,budget);
  }
  if(++budget.count>120){
    if(budget.count===121)record(bundle.id,'运行事件过于频繁，本分钟暂停记录明细','warning');
    return;
  }
  record(bundle.id,label+' · '+Math.round(now-started)+' ms',level,clientFrames(bundle,error));
}

// Publish lifecycle entries only after dependency resolution, persistence and
// generation checks. A catalog polling tick must not look like a new activation.
export function recordSuccess(bundle:Bundle,action:string){
  const messages=bundle.client?.journal?.success;
  if(messages&&Object.hasOwn(messages,action)&&pluginState.get().entries.some(e=>e.active&&e.bundle===bundle))
    record(bundle.id,messages[action]!);
}
export function clientFrames(bundle:Bundle,error:unknown){
  return mappedFrames(error,'client.js',bundle.client?.debugMap).map(f=>f+' · v'+bundle.version);
}
const journals=new WeakMap<Bundle,number[]>();
export function recordEvent(bundle:Bundle,event:unknown){
  const events=bundle.client?.journal?.events;
  if(typeof event!=='string'||!events||!Object.hasOwn(events,event)||
    !pluginState.get().entries.some(e=>e.active&&e.bundle===bundle))throw Error('plugin_invalid');
  const now=performance.now();
  const recent=(journals.get(bundle)??[]).filter(t=>now-t<60000);
  if(recent.length>=24)throw Error('plugin_limit');
  journals.set(bundle,[...recent,now]);
  const entry=events[event]!;
  record(bundle.id,entry.message,entry.level);
}
function reportChanges(entries:Entry[]){
  const previous=new Map(pluginState.get().entries.map(e=>[e.bundle.id,e]));
  for(const e of entries){
    const b=e.bundle;
    const old=previous.get(b.id);
    if(!b.client)continue;
    previous.delete(b.id);
    if(old&&old.active===e.active&&old.bundle.version===b.version&&old.source===e.source&&
       old.digest===e.digest&&old.packageHash===e.packageHash&&old.blocked===e.blocked&&old.fault===e.fault&&old.storageReady===e.storageReady&&old.policy===e.policy)continue;
    const detail=[e.source,e.hasServer?'双端':'客户端',e.policy,
      e.activationMs===undefined?'声明式':'QuickJS '+e.activationMs+' ms',
      '插槽 '+b.client.slots.join(' / '),'页面 '+(b.client.surfaces?.length??0)].join(' · ');
    if(old?.active)record(b.id,old.bundle.version+' 客户端绑定已移除');
    if(e.active){
      record(b.id,b.name+' '+b.version+' 客户端加载成功 · '+detail);
      if(b.client.journal?.loaded)record(b.id,b.client.journal.loaded);
    }else{
      const reason=e.added?.length?'等待权限确认':e.reprompt?'等待重新选择':!usable(e.negotiation)?'未满足装载条件 · '+e.negotiation?.recovery:e.fault?'入口执行失败':e.blocked?'依赖不可用 · '+e.blocked:
        !e.storageReady?'存储未就绪':e.policy==='forbidden'?'策略禁止':'未启用';
      record(b.id,b.name+' 客户端未加载 · '+reason+' · '+detail,e.fault?'error':e.blocked||!e.storageReady?'warning':'info',e.frames);
    }
  }
  for(const old of previous.values())if(old.active)record(old.bundle.id,old.bundle.name+' 客户端已卸载');
}

const instances = new WeakMap<Bundle,ClientBindings>();
let toolDraft: { id: string; input: string } | null = null;
export function setToolDraft(id: string, input: string) { toolDraft = { id, input }; }
export function peekToolDraft(id: string) {
  return toolDraft && toolDraft.id === id ? toolDraft.input : undefined;
}
export function clearToolDraft(id: string) {
  if (toolDraft?.id === id) toolDraft = null;
}
export function clientBindings(bundle: Bundle): ClientBindings {
  const existing=instances.get(bundle);
  if (existing) return existing;
  return {};
}

const defaults: Local = { installs: { items: [],revision:0 }, switches:{}, cache:null };
let local = defaults;
let generation = 0;
let fetchCurrent:FetchCatalog|undefined;
let writing=false;
let owner = '';
export const pluginState = createStore<State>({ entries:[], ready:false, pending:true, failed:false, revision:0, syncing:false, lastSync:null });
const readEntries=()=>pluginState.get().entries;
export function usePluginEntries(){
  return useSyncExternalStore(pluginState.subscribe,readEntries,readEntries);
}
export function useContribution(slot: NonNullable<Bundle['client']>['slots'][number]) {
  return usePluginEntries().filter(e => e.active && e.bundle.client?.slots.includes(slot) && (!e.negotiation||e.negotiation.slots.includes(slot)));
}
/** Client bindings of an active browser plugin; installed code stays isolated at activation time. */
export function usePluginRuntime(pluginId: string): ClientBindings | undefined {
  const entry = usePluginEntries().find(e => e.active && e.bundle.id === pluginId && e.bundle.client);
  if (!entry) return undefined;
  try { return clientBindings(entry.bundle); }
  catch { return undefined; }
}


// A prompt refers to an exact catalog entry. No authority is accepted over
// postMessage, BroadcastChannel or WS. Only a live host dialog can resolve it.
export type Consent = {entry:Entry;anchor?:{x:number;y:number}|null|undefined;permission?:string;
  valid?:()=>boolean;resolve?:(result:boolean)=>void};
export const consentStore=createStore<Consent|null>(null);
export function pendingApproval(e:Entry){
  return e.source!=='本机安装'&&!!e.bundle.client&&!!(e.added?.length||e.reprompt)&&
    usable(e.negotiation)&&e.policy!=='forbidden'&&e.storageReady!==false&&(e.enabled||!!e.preinstalled&&!e.hasServer);
}
function preference(e:Entry,kind:string){
  return 'closechat.plugin.'+kind+'.'+owner+'.'+e.bundle.id;
}
function reviewStamp(e:Entry){
  return JSON.stringify([e.bundle.version,e.digest,distribution(e).prompt,e.added]);
}
const postponed=new Map<string,string>();
function deferred(e:Entry){
  const key=preference(e,'defer');
  if(postponed.get(key)===reviewStamp(e))return true;
  try{return localStorage.getItem(key)===reviewStamp(e);}catch{return false;}
}
export function nextReview(entries:Entry[]){
  return entries.find(e=>{
    if(!pendingApproval(e)||deferred(e))return false;
    const choice=local.decisions?.[e.bundle.id]?.enabled??local.switches[e.bundle.id];
    return e.reprompt||e.policy==='required'||(choice??distribution(e).defaultEnabled);
  });
}
export function reviewEntry(entry:Entry,anchor?:Consent['anchor']){
  if(pendingApproval(entry)&&readEntries().includes(entry)&&!consentStore.get())consentStore.set({entry,anchor});
}
export function finishConsent(item:Consent,answer:boolean,postpone=false){
  if(consentStore.get()!==item)return;
  const e=item.entry;
  if(postpone&&!item.permission&&readEntries().includes(e)){
    const key=preference(e,'defer');
    postponed.set(key,reviewStamp(e));
    try{localStorage.setItem(key,reviewStamp(e));}catch{/* Session only. */}
    record(e.bundle.id,'已推迟本机权限审核');
  }
  consentStore.set(null);
  item.resolve?.(answer);
}

// Only independently gated client operations can be withdrawn while code runs.
// Server permissions and mandatory entry points always require package review.
export const conversationRight='client.conversations.v1';
const rightsVersion=createStore(0);
function rightsChanged(){rightsVersion.set(n=>n+1);}
export function hasRight(e:Entry,right:string){
  if(!owner||!e.active||!readEntries().includes(e)||!e.bundle.permissions.some(p=>p===right))return false;
  if(right!==conversationRight)return true;
  try{return !localStorage.getItem(preference(e,'deny.'+right));}catch{return false;}
}
export function useConversationAccess(e:Entry){
  useSyncExternalStore(rightsVersion.subscribe,rightsVersion.get,rightsVersion.get);
  return hasRight(e,conversationRight)&&!!e.bundle.client?.context?.includes('conversations');
}
export function allowConversations(e:Entry,allow:boolean){
  if(!owner||!readEntries().includes(e)||!e.active||!e.bundle.permissions.includes(conversationRight))throw Error('plugin_stale');
  const key=preference(e,'deny.'+conversationRight);
  if(allow)localStorage.removeItem(key);else localStorage.setItem(key,'1');
  rightsChanged();
  record(e.bundle.id,(allow?'已授权 ':'已撤回 ')+conversationRight);
}
export function requestRight(entry:Entry,right:string,anchor:Consent['anchor'],valid:()=>boolean){
  if(!valid()||!entry.active||!readEntries().includes(entry)||!entry.bundle.permissions.some(p=>p===right))return Promise.resolve(false);
  if(hasRight(entry,right))return Promise.resolve(true);
  if(right!==conversationRight||consentStore.get()||document.hidden)return Promise.resolve(false);
  return new Promise<boolean>(resolve=>consentStore.set({entry,permission:right,anchor,valid,resolve}));
}
export function cancelRight(valid:()=>boolean){
  const item=consentStore.get();
  if(item?.valid===valid)finishConsent(item,false);
}

function storage(key: string, value?: Local, expected=value?.serial??0): Promise<Local> {
  return new Promise((resolve,reject) => {
    const open = indexedDB.open('closechat.plugins',1);
    open.onupgradeneeded = () => open.result.createObjectStore('registry');
    open.onerror = open.onblocked = () => reject(Error('storage'));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('registry',value ? 'readwrite' : 'readonly');
      const store = tx.objectStore('registry');
      const req = store.get(key);
      let stale=false;
      if(value)req.onsuccess=()=>{
        // Read/compare/write in one transaction. A stale tab cannot restore
        // an earlier switch or accept a superseded catalog after a user edit.
        const prior=req.result as Local|undefined;
        stale=(prior?.serial??0)!==expected||
          (prior?.cache?.revision??0)>(value.cache?.revision??0)&&!!value.cache?.ready;
        if(stale)tx.abort();else store.put(value,key);
      };
      tx.oncomplete = () => { db.close(); resolve(value ?? req.result ?? defaults); };
      tx.onabort = () => { db.close(); reject(Error(stale?'plugin_stale':'storage')); };
    };
  });
}

function localOnly(catalog:Catalog|null):Catalog|null {
  if(!catalog)return null;
  return {...catalog,items:catalog.items.filter(item=>item.preinstalled&&!item.hasServer&&!item.enabled)};
}

async function assemble(data: Local, catalog: Catalog | null, fetchCatalog?:FetchCatalog,current=()=>true): Promise<Entry[]> {
  const entries: Entry[] = [];
  // Keep hosted identities reserved even offline. An unrelated local copy must
  // never inherit the capabilities of the last trusted provider.
  const remote = new Set(data.cache?.items.map(i => i.bundle.id));
  const packages=catalog?await materialize(owner,catalog,data.decisions??{},data.switches,fetchCatalog,current,
    id=>record(id,'资源获取或完整性校验失败，已暂停入口','error')):new Map<string,Bundle>();
  for (const i of catalog?.items ?? []) {
    const id=i.bundle.id,verified=packages.get(id);
    const {active,added,reprompt}=decide(i,data.decisions?.[id],data.switches[id]);
    entries.push({...i,bundle:verified??i.bundle,added,reprompt,active:active&&!!verified,fault:active&&!verified,
      source:i.preinstalled&&!i.hasServer?'内置':'服务器托管'});
  }
  for (const i of data.installs.items) {
    const b = parseBundle(i.bundle);
    if (b.server || remote.has(b.id)) continue;
    entries.push({ ...i, bundle:b, hasServer:false, source:'本机安装',active:i.enabled, commands:[], storageReady:true, missingTables:[] });
  }
  for (const e of entries) {
    if (!e.active || !e.bundle.client?.program) continue;
    const started=performance.now();
    try {
      const bindings=await activateClient(e.bundle);
      const n=e.negotiation;
      if(n&&bindings.interactions)bindings.interactions.items=bindings.interactions.items.filter(item=>n.slots.includes(item.slot));
      instances.set(e.bundle,bindings);
    } catch(error) {
      e.frames=clientFrames(e.bundle,error);
      e.active=false;
      e.fault=true;
      // Log on publication, never from a stale account's assembly.
    }finally{e.activationMs=Math.round(performance.now()-started);}
  }
  // A disabled or incompatible provider deactivates its dependents transitively.
  const byId = new Map(entries.map(entry => [entry.bundle.id, entry]));
  const active = new Set(entries.filter(i => i.active || (!i.bundle.client && i.enabled && usable(i.negotiation))).map(i => i.bundle.id));
  for (let pass=0; pass<entries.length; pass++) {
    const size = active.size;
    for (const i of entries) {
      let blocked: string | undefined;
      for (const dep of i.bundle.requires) {
        const id = dependencyId(dep);
        const target = byId.get(id);
        if (!target || !active.has(id) || !dependencySatisfied(dep, target.bundle.version)) { blocked = id; break; }
      }
      if (!blocked) {
        for (const dep of i.bundle.optional) {
          const id = dependencyId(dep);
          const target = byId.get(id);
          if (target && !dependencySatisfied(dep, target.bundle.version)) { blocked = id; break; }
        }
      }
      if (blocked) { i.active=false; i.blocked=blocked; active.delete(i.bundle.id); }
    }
    if (active.size === size) break;
  }
  return entries;
}

function remember(data:Local,catalog:Catalog):Local {
  const decisions={...data.decisions};
  for(const item of catalog.items){
    const b=item.bundle,old=decisions[b.id];
    if(!b.client||!usable(item.negotiation))continue;
    const decision=decide(item,old,data.switches[b.id]);
    if(decision.added.length||decision.reprompt)continue;
    decisions[b.id]={permissions:b.permissions,version:b.version,prompt:distribution(item).prompt,
      ...(decision.choice===undefined?{}:{enabled:decision.choice})};
  }
  return {...data,decisions,cache:catalog};
}

export function attachPlugins(account: string, fetchCatalog:FetchCatalog) {
  const current = ++generation;
  owner = account;
  fetchCurrent=fetchCatalog;
  writing=false;
  local = defaults;
  let busy = false;
  let pendingRefresh=false;
  let reread=false;
  record('客户端','正在装载插件');
  const start = storage(account).then(async data => {
    if (generation !== current) return;
    resolveGraph(data.installs.items.map(i => parseBundle(i.bundle)));
    if(data.cache) {
      try {
        if(!data.cache.profile){
          // Preserve prior grants when upgrading from the inline catalog.
          for(const item of data.cache.items)if(await digest(item.bundle)!==item.digest)throw Error('plugin_digest');
          data=remember(data,data.cache);
          data.cache=null;
        }else await checkIndex(data.cache);
      }
      catch { if(current!==generation)return; data={...data,cache:null};record('浏览器','已丢弃过期的插件目录','warning'); }
    }
    const entries=await assemble(data,localOnly(data.cache),undefined,()=>current===generation);
    if (generation!==current) return;
    local = { ...data, cache:data.cache };
    reportChanges(entries);
    pluginState.set(s => ({...s,entries,revision:data.installs.revision}));
  }).catch(() => {if(current===generation)record('浏览器','无法读取或校验本机插件','warning');});
  async function refresh() {
    if(current!==generation)return;
    if(busy||writing){pendingRefresh=true;return;}
    pendingRefresh=false;
    busy = true;
    let stage='获取目录';
    const started=performance.now();
    try {
      await start;
      if (current !== generation) return;
      pluginState.set(s => ({ ...s, syncing:true }));
      let catalog:Catalog,entries:Entry[];
      const reloading=reread;
      if(reloading){
        const fresh=await storage(account);
        if(current!==generation)return;
        resolveGraph(fresh.installs.items.map(i=>parseBundle(i.bundle)));
        if(fresh.cache)await checkIndex(fresh.cache);
        if(current!==generation)return;
        local=fresh;
        reread=false;
      }
      const before=local;
      const valid=()=>current===generation&&local===before&&!writing;
      for(let attempt=0;;attempt++){
        const result=await fetchCatalog();
        if(!valid())return;
        if(!('items' in result))throw Error('plugin_invalid');
        const legacy='profile' in result?undefined:await acceptInline(result);
        catalog=legacy?.index??result;
        // Retain the verified resource provider even on an unchanged inline index.
        fetchCurrent=legacy?.fetch??fetchCatalog;
        stage='校验目录和能力声明';
        await checkIndex(catalog);
        if(!valid())return;
        const state=pluginState.get();
        if(local.cache&&catalog.revision<local.cache.revision&&catalog.ready)throw Error('plugin_stale');
        if(!reloading&&!state.pending&&!state.failed&&!state.entries.some(e=>e.fault)&&local.cache&&
          await digest(local.cache)===await digest(catalog)){
          if(valid())pluginState.set(s=>({...s,syncing:false,lastSync:Date.now()}));
          return;
        }
        stage='装配客户端入口';
        const next=remember(local,catalog);
        try{entries=await assemble(next,catalog,legacy?.fetch??fetchCatalog,valid);}
        catch(error){if(valid()&&!attempt&&error instanceof Error&&error.message==='plugin_stale')continue;throw error;}
        if(!valid())return;
        try{await storage(account,next);}
        catch(error){
          if(error instanceof Error&&error.message==='plugin_stale'){
            reread=true;
            if(!reloading)pendingRefresh=true;
            throw error;
          }
          if(valid())record('浏览器','目录仅在本页生效','warning');
        }
        if(!valid())return;
        local=next;
        break;
      }
      reportChanges(entries);
      pluginState.set({ entries, ready:catalog.ready, pending:false,failed:false,revision:local.installs.revision, syncing:false, lastSync:Date.now() });
      record('客户端','插件目录已同步，共 '+entries.length+' 项，修订号 '+catalog.revision+' · '+Math.round(performance.now()-started)+' ms');
    } catch {
      if (current === generation && !pluginState.get().failed) {
        const snapshot=local;
        const entries=await assemble(local,localOnly(local.cache),undefined,()=>current===generation);
        if(snapshot!==local||writing)return;
        if (current!==generation) return;
        reportChanges(entries);
        pluginState.set(s => ({...s,entries,pending:false,failed:true,ready:false,syncing:false}));
        record('客户端',stage+'失败，保留本机功能','error');
      }else if(current===generation)pluginState.set(s=>({...s,syncing:false}));
    } finally {
      busy=false;
      if(current===generation&&pluginState.get().syncing)pluginState.set(s=>({...s,syncing:false}));
      if(pendingRefresh&&!writing&&current===generation)queueMicrotask(()=>void refresh());
    }
  }
  void refresh();
  function permissionChanged(event:StorageEvent){
    if(current!==generation||!event.key?.startsWith('closechat.plugin.'))return;
    if(event.key==='closechat.plugin.serial.'+account){
      reread=true;
      void refresh();
      return;
    }
    if(event.key.startsWith('closechat.plugin.deny.'))rightsChanged();
    const prompt=consentStore.get();
    if(prompt&&!prompt.permission&&deferred(prompt.entry))finishConsent(prompt,false);
  }
  window.addEventListener('storage',permissionChanged);
  const afterWrite=()=>{if(pendingRefresh)void refresh();};
  window.addEventListener('closechat:plugin-write',afterWrite);
  window.addEventListener('focus',refresh);
  window.addEventListener('closechat:plugins',refresh);
  return () => {
    window.removeEventListener('storage',permissionChanged);
    const prompt=consentStore.get();
    if(prompt)finishConsent(prompt,false);
    postponed.clear();
    generation++; owner='';fetchCurrent=undefined; local=defaults; toolDraft=null; logs.set([]);
    pluginState.set({ entries:[],ready:false,pending:true,failed:false,revision:0,syncing:false,lastSync:null });
    window.removeEventListener('closechat:plugin-write',afterWrite);
    window.removeEventListener('focus',refresh);
    window.removeEventListener('closechat:plugins',refresh);
  };
}

export async function changeLocal(change:Change,approved?:Entry){
  const current=generation;
  if(pluginState.get().syncing)await new Promise<void>(resolve=>{
    const unsubscribe=pluginState.subscribe(()=>{if(!pluginState.get().syncing){unsubscribe();resolve();}});
  });
  if(current!==generation||writing)throw Error('plugin_stale');
  writing=true;
  try{await saveLocal(change,approved);}finally{if(current===generation){writing=false;window.dispatchEvent(new Event('closechat:plugin-write'));}}
}
async function saveLocal(change: Change,approved?:Entry) {
  const entry = pluginState.get().entries.find(e => e.bundle.id === change.id);
  if(approved&&(!entry||approved!==entry||!pendingApproval(entry)))throw Error('plugin_stale');
  const next = { ...local,serial:(local.serial??0)+1 };
  if (entry && entry.source !== '本机安装') {
    if (!entry.bundle.client || change.action!=='configure'||!usable(entry.negotiation)||entry.policy==='forbidden'||
        (entry.policy==='required'&&!entry.added?.length))throw Error('plugin_disabled');
    if((entry.added?.length||entry.reprompt)&&change.enabled&&approved!==entry)throw Error('plugin_stale');
    const last=local.decisions?.[change.id];
    const permissions=change.enabled?entry.bundle.permissions:last?.permissions??[];
    next.decisions={...local.decisions,[change.id]:{permissions,prompt:distribution(entry).prompt,enabled:change.enabled,version:entry.bundle.version}};
    next.switches={...next.switches,[change.id]:change.enabled};
  } else {
    if (change.bundle?.server||change.bundle?.release) throw Error('plugin_invalid');
    next.installs = applyChange(next.installs,change,[]);
  }
  const current = generation;
  if (!owner) throw Error('storage');
  const offline=pluginState.get().failed||pluginState.get().pending;
  const entries=await assemble(next,offline?localOnly(local.cache):local.cache,offline?undefined:fetchCurrent,()=>generation===current);
  if (generation!==current) return;
  if (entries.some(e=>e.bundle.id===change.id && e.fault)) throw Error('plugin_execution');
  await storage(owner,next,local.serial??0);
  if (generation !== current) return;
  local = {...next,cache:local.cache};
  try{localStorage.setItem('closechat.plugin.serial.'+owner,String(next.serial));}catch{/* IndexedDB remains authoritative. */}
  if(approved){
    const key=preference(approved,'defer');
    postponed.delete(key);
    try{localStorage.removeItem(key);}catch{/* Session only. */}
    record(approved.bundle.id,'本机已确认权限 '+approved.bundle.version);
  }
  reportChanges(entries);
  pluginState.set(s => ({ ...s, entries, revision:local.installs.revision }));
  record(change.id,(change.action==='remove'?'已卸载':'已保存本机配置')+' · '+change.action+' · 修订号 '+local.installs.revision);
}

export async function githubBundle(url: string) {
  const match = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/tree\/([a-f0-9]{40})$/.exec(url.trim());
  if (!match || match[2] === '..' || match[2] === '.') throw Error('plugin_source');
  const [,org,repo,sha] = match;
  const response = await fetch('https://raw.githubusercontent.com/'+org+'/'+repo+'/'+sha+'/closechat.plugin.ccplug',
    {credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:AbortSignal.timeout(12000)});
  if (!response.ok || !response.body) throw Error('plugin_source');
  const reader = response.body.getReader();
  let bytes=0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > PLUGIN_PACKAGE_LIMIT) throw Error('plugin_size');
      chunks.push(value);
    }
    const data = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
    return packageToBundle(data);
  } finally { await reader.cancel(); }
}
