/*
 * The browser stores reviewed declarations in IndexedDB. Server artifacts and
 * local packages have separate lifecycles. Portable entries run in QuickJS with no browser bindings.
 */
import { activateClient } from '../../../plugin-loader/isolate.ts';
import type { ClientBindings } from '../../../plugin-loader/registry.ts';
import { applyChange, dependencyId, dependencySatisfied, digest, parseBundle, parsePublicBundle, resolveGraph,
  type Bundle, type Catalog, type Change, type Installation, type PluginLog, type Registry } from '../../../plugin-loader/registry.ts';
import type { PluginCommand } from '@closechat/shared/plugins';
import { PLUGIN_PACKAGE_LIMIT, packageToBundle } from '../../../plugin-loader/package-file.ts';
import { createStore, useStore } from '../stores.ts';

export type Entry = Installation & { source: '内置'|'本机安装'|'服务器托管'; hasServer: boolean; active: boolean;
  commands: PluginCommand[]; fault?:boolean; blocked?: string; storageReady?: boolean; missingTables?: string[] };
type Local = { installs: Registry; switches: Record<string,boolean>; cache: Catalog | null };
type State = { entries: Entry[]; ready: boolean; pending: boolean; failed: boolean; revision: number; syncing: boolean; lastSync: number | null };
export const logs = createStore<PluginLog[]>([]);
export function record(source: string, message: string, level: PluginLog['level']='info') {
  logs.set(rows => [...rows.slice(-499),{ at:Date.now(), source, level, message }]);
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
let owner = '';
export const pluginState = createStore<State>({ entries:[], ready:false, pending:true, failed:false, revision:0, syncing:false, lastSync:null });
export function useContribution(slot: NonNullable<Bundle['client']>['slots'][number]) {
  return useStore(pluginState).entries.filter(e => e.active && e.bundle.client?.slots.includes(slot));
}
/** Client bindings of an active browser plugin; installed code stays isolated at activation time. */
export function usePluginRuntime(pluginId: string): ClientBindings | undefined {
  const entry = useStore(pluginState).entries.find(e => e.active && e.bundle.id === pluginId && e.bundle.client);
  if (!entry) return undefined;
  try { return clientBindings(entry.bundle); }
  catch { return undefined; }
}

function storage(key: string, value?: Local): Promise<Local> {
  return new Promise((resolve,reject) => {
    const open = indexedDB.open('closechat.plugins',1);
    open.onupgradeneeded = () => open.result.createObjectStore('registry');
    open.onerror = open.onblocked = () => reject(Error('storage'));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('registry',value ? 'readwrite' : 'readonly');
      const store = tx.objectStore('registry');
      const req = value ? store.put(value,key) : store.get(key);
      tx.oncomplete = () => { db.close(); resolve(value ?? req.result ?? defaults); };
      tx.onabort = () => { db.close(); reject(Error('storage')); };
    };
  });
}

function localOnly(catalog:Catalog|null):Catalog|null {
  if(!catalog)return null;
  return {...catalog,items:catalog.items.filter(item=>item.preinstalled&&!item.hasServer&&!item.enabled)};
}

async function assemble(data: Local, catalog: Catalog | null): Promise<Entry[]> {
  const entries: Entry[] = [];
  const remote = new Set(catalog?.items.map(i => i.bundle.id));
  for (const i of catalog?.items ?? []) {
    const { bundle:b, policy } = i;
    const storageReady = i.storageReady !== false;
    const missingTables = i.missingTables ?? [];
    if (i.preinstalled && !i.hasServer && !i.enabled) {
      entries.push({...i,source:'内置',active:(data.switches[b.id] ?? true) && storageReady, storageReady, missingTables});
      continue;
    }
    const active = Boolean(storageReady && b.client && i.enabled && policy !== 'forbidden' &&
      (policy === 'required' || (data.switches[b.id] ?? policy === 'recommended')));
    entries.push({ ...i, source:'服务器托管', active, commands:i.commands ?? b.server?.commands ?? [], storageReady, missingTables });
  }
  for (const i of data.installs.items) {
    const b = parseBundle(i.bundle);
    if (b.server || remote.has(b.id)) continue;
    entries.push({ ...i, bundle:b, hasServer:false, source:'本机安装',active:i.enabled, commands:[], storageReady:true, missingTables:[] });
  }
  for (const e of entries) {
    if (!e.active || !e.bundle.client?.program) continue;
    try {
      instances.set(e.bundle,await activateClient(e.bundle));
    } catch {
      e.active=false;
      e.fault=true;
      record(e.bundle.id,'隔离环境拒绝了客户端入口','error');
    }
  }
  // A disabled or incompatible provider deactivates its dependents transitively.
  const byId = new Map(entries.map(entry => [entry.bundle.id, entry]));
  const active = new Set(entries.filter(i => i.active || (!i.bundle.client && i.enabled)).map(i => i.bundle.id));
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

async function verifyCatalog(catalog: Catalog) {
  for (const i of catalog.items) {
    const b = i.bundle;
    if (b.server || await digest(b) !== i.digest) throw Error('plugin_digest');
    if (b.client) {
      parsePublicBundle(b, i.commands);
    } else if (!i.hasServer) throw Error('plugin_invalid');
  }
  resolveGraph(catalog.items.map(i => i.bundle));
}

export function attachPlugins(account: string, fetchCatalog: () => Promise<Catalog>) {
  const current = ++generation;
  owner = account;
  local = defaults;
  let busy = false;
  record('客户端','正在装载插件');
  const start = storage(account).then(async data => {
    if (generation !== current) return;
    resolveGraph(data.installs.items.map(i => parseBundle(i.bundle)));
    if(data.cache) {
      try { await verifyCatalog(data.cache); }
      catch { data={...data,cache:null};record('浏览器','已丢弃过期的插件目录','warning'); }
    }
    const entries=await assemble(data,localOnly(data.cache));
    if (generation!==current) return;
    local = { ...data, cache:data.cache };
    pluginState.set(s => ({...s,entries,revision:data.installs.revision}));
  }).catch(() => record('浏览器','无法读取本机插件','warning'));
  async function refresh() {
    if (busy || current !== generation) return;
    busy = true;
    try {
      await start;
      if (current !== generation) return;
      pluginState.set(s => ({ ...s, syncing:true }));
      const catalog = await fetchCatalog();
      if (current !== generation) return;
      if (local.cache?.revision === catalog.revision && local.cache.items.length===catalog.items.length
        && catalog.items.every((item,index)=>local.cache?.items[index]?.digest===item.digest) && !pluginState.get().pending && !pluginState.get().failed && local.cache.ready === catalog.ready) {
        pluginState.set(s => ({ ...s, syncing:false, lastSync:Date.now() }));
        return;
      }
      if (local.cache?.revision !== catalog.revision) record('客户端','发现新的插件目录，修订号 '+catalog.revision);
      await verifyCatalog(catalog);
      if (current !== generation) return;
      const next = { ...local, cache:catalog };
      await storage(account,next).catch(() => record('浏览器','目录仅在本页生效','warning'));
      if (current !== generation) return;
      local = { ...local, cache:catalog };
      const entries = await assemble(local,catalog);
      if (current !== generation) return;
      pluginState.set({ entries, ready:catalog.ready, pending:false,failed:false,revision:local.installs.revision, syncing:false, lastSync:Date.now() });
      record('客户端','插件目录已同步，共 '+entries.length+' 项，修订号 '+catalog.revision);
      for (const e of entries) record(e.bundle.id,e.active ? '已启用客户端' : '已登记');
    } catch {
      if (current === generation && !pluginState.get().failed) {
        const entries=await assemble(local,localOnly(local.cache));
        if (current!==generation) return;
        pluginState.set(s => ({...s,entries,pending:false,failed:true,ready:false,syncing:false}));
        record('客户端','无法同步插件，保留本机功能','error');
      }
    } finally { busy=false; }
  }
  void refresh();
  const timer = window.setInterval(refresh,30000);
  window.addEventListener('focus',refresh);
  window.addEventListener('closechat:plugins',refresh);
  return () => {
    generation++; owner=''; local=defaults; toolDraft=null; logs.set([]);
    pluginState.set({ entries:[],ready:false,pending:true,failed:false,revision:0,syncing:false,lastSync:null });
    clearInterval(timer);
    window.removeEventListener('focus',refresh);
    window.removeEventListener('closechat:plugins',refresh);
  };
}

export async function changeLocal(change: Change) {
  const entry = pluginState.get().entries.find(e => e.bundle.id === change.id);
  const next = { ...local };
  if (entry && entry.source !== '本机安装') {
    if (!entry.bundle.client || change.action !== 'configure' || ['forbidden','required'].includes(entry.policy)) throw Error('plugin_disabled');
    next.switches = { ...next.switches, [change.id]:change.enabled };
  } else {
    if (change.bundle?.server) throw Error('plugin_invalid');
    next.installs = applyChange(next.installs,change,[]);
  }
  const current = generation;
  if (!owner) throw Error('storage');
  const entries=await assemble(next,pluginState.get().failed || pluginState.get().pending ? localOnly(local.cache) : local.cache);
  if (generation!==current) return;
  if (entries.some(e=>e.bundle.id===change.id && e.fault)) throw Error('plugin_execution');
  await storage(owner,next);
  if (generation !== current) return;
  local = {...next,cache:local.cache};
  pluginState.set(s => ({ ...s, entries, revision:local.installs.revision }));
  record(change.id,change.action === 'remove' ? '已卸载' : '已保存本机配置');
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
