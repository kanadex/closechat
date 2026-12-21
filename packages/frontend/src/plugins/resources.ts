/**
 * Only public client packages belong here. The browser profile, account and origin
 * scope one bounded working set. Never cache a device response or a live grant.
 */
import {manifestSchema,commandSchema,policySchema} from '@closechat/shared/plugins';
import type { Bundle, Catalog, PluginResource, PublicPlugin } from '@closechat/shared/plugins';
import { digest,parsePublicBundle,resolveGraph } from '../../../plugin-loader/registry.ts';
import {publishCatalog, decide, verifyResource, webProfile, type Decision } from '../../../plugin-loader/catalog.ts';

export type FetchCatalog=(resource?:PluginResource)=>Promise<Catalog|Bundle>;
const maxBytes=16*1024*1024;
const large=512*1024;
type FileStore={dir?:FileSystemDirectoryHandle;cache?:Cache};
async function open(account:string):Promise<FileStore>{
  const name='closechat-plugins-'+await digest([location.origin,account,webProfile]);
  const store:FileStore={};
  try{store.cache=await caches.open(name);}catch{/* private browsing */}
  try{
    const root=await navigator.storage.getDirectory();
    store.dir=await root.getDirectoryHandle(name,{create:true});
  }catch{/* OPFS is optional */}
  return store;
}
const url=(key:string)=>new URL('/.closechat-plugin-cache/'+key,location.origin).href;
async function remove(store:FileStore,key:string){
  await Promise.all([store.cache?.delete(url(key)).catch(()=>false),store.dir?.removeEntry(key).catch(()=>{})]);
}
async function read(store:FileStore,key:string){
  try{
    const r=await store.cache?.match(url(key));
    if(r){
      const blob=await r.blob();
      if(blob.size>maxBytes)throw Error('plugin_size');
      return JSON.parse(await blob.text()) as Bundle;
    }
    const f=await (await store.dir?.getFileHandle(key))?.getFile();
    if(f&&f.size<=maxBytes)return JSON.parse(await f.text()) as Bundle;
  }catch{await remove(store,key);}
  return undefined;
}
async function save(store:FileStore,key:string,blob:Blob){
  if(store.dir&&(blob.size>=large||!store.cache)){
    try{
      const out=await (await store.dir.getFileHandle(key,{create:true})).createWritable();
      try{await out.write(blob);await out.close();await store.cache?.delete(url(key)).catch(()=>false);return true;}catch{await out.abort().catch(()=>{});}
    }catch{/* fall back to Cache Storage */}
  }
  if(!store.cache)return false;
  try{
    await store.cache.put(url(key),new Response(blob));
    await store.dir?.removeEntry(key).catch(()=>{});
    return true;
  }catch{return false;}
}
async function prune(store:FileStore,keep:Set<string>){
  try{
    for(const req of await store.cache?.keys()??[])if(!keep.has(req.url.split('/').pop()!))await store.cache?.delete(req);
    if(store.dir){
      const dir=store.dir as FileSystemDirectoryHandle&{keys():AsyncIterable<string>};
      for await(const key of dir.keys())if(!keep.has(key))await dir.removeEntry(key);
    }
  }catch{/* A missing cache must not prevent startup. */}
}

// 1.0 shipped the entire public catalog in one response. Validate its
// digests first, then pass every package through the modern policy pipeline.
export async function acceptInline(source:Catalog){
  if(!Number.isSafeInteger(source.revision)||source.revision<0||typeof source.ready!=='boolean'||
    'profile' in source||!Array.isArray(source.items)||source.items.length>64)throw Error('plugin_profile');
  const bodies=new Map<string,Bundle>();
  const blocked=new Set<string>();
  const items:PublicPlugin[]=[];
  for(const item of source.items){
    const b=item.bundle;
    if(b.server||!b.client&&!item.hasServer||bodies.has(b.id)||'negotiation' in item||'asset' in item||
      'distribution' in item||!Array.isArray(item.commands)||typeof item.enabled!=='boolean'||
      typeof item.storageReady!=='boolean'||await digest(b)!==item.digest)throw Error('plugin_digest');
    policySchema.parse(item.policy);
    commandSchema.array().max(8).parse(item.commands);
    if(typeof item.hasServer!=='boolean'||typeof item.preinstalled!=='boolean')throw Error('plugin_invalid');
    try{
      if(b.client)parsePublicBundle(b,item.commands);
      else manifestSchema.parse(b);
      items.push(item);
    }catch{
      // Preserve the hosted identity to prevent a local package from shadowing
      // a legacy plugin. Never emulate retired host services or execute it.
      const info=manifestSchema.pick({id:true,name:true,description:true,author:true,readme:true,
        version:true,apiVersion:true,engines:true,platforms:true,requires:true,optional:true,permissions:true}).strip().parse(b);
      blocked.add(info.id);
      items.push({...item,bundle:info,commands:[],enabled:false,policy:'forbidden',reason:'请升级服务端插件'});
    }
    bodies.set(b.id,b);
  }
  resolveGraph(items.map(i=>i.bundle));
  const index=await publishCatalog({...source,items},webProfile);
  for(const item of index.items)if(blocked.has(item.bundle.id)){
    item.negotiation={state:'unavailable',missing:['legacy'],slots:[],omitted:[],recovery:'upgrade'};
    bodies.delete(item.bundle.id);
  }
  await checkIndex(index);
  const fetch:FetchCatalog=async request=>{
    const body=request&&bodies.get(request.id);
    if(!body||request.revision!==index.revision||await digest(body)!==request.digest)throw Error('plugin_stale');
    return body;
  };
  return {index,fetch};
}

export async function checkIndex(index:Catalog){
  if(index.profile!==await digest(webProfile)||!Number.isSafeInteger(index.revision)||index.revision<0||
    index.items.length>64||new Set(index.items.map(i=>i.bundle.id)).size!==index.items.length)throw Error('plugin_profile');
  for(const i of index.items){
    if(!i.negotiation||i.bundle.server||i.bundle.client?.program||i.bundle.client?.debugMap||i.bundle.client?.surfaces?.some(s=>s.html)||
      (i.asset&&!/^[a-f0-9]{64}$/.test(i.asset))||await digest(i.bundle)!==i.digest)throw Error('plugin_digest');
  }
}

export async function materialize(account:string,index:Catalog,decisions:Record<string,Decision>,switches:Record<string,boolean>,
  fetchCatalog:FetchCatalog|undefined,current:()=>boolean,warn:(id:string)=>void){
  const key=await digest([location.origin,account]);
  const run=async()=>{
    if(!current())throw Error('plugin_stale');
    const store=await open(account);
    const keep=new Set<string>(),packages=new Map<string,Bundle>();
    let budget=maxBytes;
    const wants=(i:PublicPlugin)=>decide(i,decisions[i.bundle.id],switches[i.bundle.id]);
    const queue=index.items.filter(i=>i.asset&&wants(i).download).sort((a,b)=>Number(wants(b).active)-Number(wants(a).active));
    for(const item of queue){
      if(!current())throw Error('plugin_stale');
      const key=item.asset!,id=item.bundle.id;
      const cached=await read(store,key);
      let bundle:Bundle|undefined;
      if(cached){
        try{bundle=await verifyResource(item,cached,webProfile);}
        catch{await remove(store,key);}
      }
      const hit=!!bundle;
      if(!bundle&&fetchCatalog){
        try{
          const value=await fetchCatalog({id,revision:index.revision,digest:key});
          if('items' in value)throw Error('plugin_invalid');
          bundle=await verifyResource(item,value,webProfile);
        }catch(error){
          if((error as {code?:string})?.code==='plugin_stale')throw Error('plugin_stale');
          if(current())warn(id);
        }
      }
      if(!bundle||!current())continue;
      packages.set(id,bundle);
      const blob=new Blob([JSON.stringify(bundle)],{type:'application/json'});
      if(blob.size<=budget){
        budget-=blob.size;
        keep.add(key);
        if(!hit&&!await save(store,key,blob)&&current()&&fetchCatalog){
          // A quota error must not evict other accounts or installer choices.
          // Trim unused entries in this partition, then retry the write once.
          await prune(store,keep);
          await save(store,key,blob);
        }
      }
    }
    if(fetchCatalog&&current()){
      // A policy-only review pauses execution. Keep the exact cached resource
      // behind the gate, after active packages have taken their budget. Never
      // download, activate or retain an expanded grant in this pass.
      for(const item of index.items){
        const decision=wants(item);
        if(!decision.reprompt||!decision.available||decision.added.length||!item.asset||keep.has(item.asset))continue;
        const cached=await read(store,item.asset);
        if(!cached||!current())continue;
        try{
          await verifyResource(item,cached,webProfile);
          const bytes=new Blob([JSON.stringify(cached)]).size;
          if(bytes<=budget){budget-=bytes;keep.add(item.asset);}
        }catch{/* Invalid resources are pruned. */}
      }
      if(!current())throw Error('plugin_stale');
      await prune(store,keep);
      // Remove only the previous profile of this same user after migration.
      const previous={...webProfile,features:webProfile.features.filter(f=>f!=='diagnostics.ts.v1')};
      const retired='closechat-plugins-'+await digest([location.origin,account,previous]);
      if(current()&&previous.features.length!==webProfile.features.length){
        try{await caches.delete(retired);}catch{/* private browsing */}
        try{const root=await navigator.storage.getDirectory();await root.removeEntry(retired,{recursive:true});}catch{/* already absent */}
      }
    }
    return packages;
  };
  return navigator.locks? navigator.locks.request('closechat-plugin-cache-'+key,run):run();
}
