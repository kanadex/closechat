/**
 * Only public client packages belong here. The browser profile, account and origin
 * scope one bounded working set. Never cache a device response or a live grant.
 */
import type { Bundle, Catalog, PluginResource, PublicPlugin } from '@closechat/shared/plugins';
import { digest } from '../../../plugin-loader/registry.ts';
import { decide, verifyResource, webProfile, type Decision } from '../../../plugin-loader/catalog.ts';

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
    if(r)return await r.json() as Bundle;
    const f=await (await store.dir?.getFileHandle(key))?.getFile();
    if(f&&f.size<=maxBytes)return JSON.parse(await f.text()) as Bundle;
  }catch{/* missing, corrupt, or evicted */}
  return undefined;
}
async function save(store:FileStore,key:string,blob:Blob){
  if(store.dir&&(blob.size>=large||!store.cache)){
    try{
      const out=await (await store.dir.getFileHandle(key,{create:true})).createWritable();
      try{await out.write(blob);await out.close();return;}catch{await out.abort().catch(()=>{});}
    }catch{/* fall back to Cache Storage */}
  }
  await store.cache?.put(url(key),new Response(blob)).catch(()=>{});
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

export async function checkIndex(index:Catalog){
  if(index.profile!==await digest(webProfile)||!Number.isSafeInteger(index.revision)||index.revision<0||
    index.items.length>64||new Set(index.items.map(i=>i.bundle.id)).size!==index.items.length)throw Error('plugin_profile');
  for(const i of index.items){
    if(!i.negotiation||i.bundle.server||i.bundle.client?.program||i.bundle.client?.surfaces?.some(s=>s.html)||
      (i.asset&&!/^[a-f0-9]{64}$/.test(i.asset))||await digest(i.bundle)!==i.digest)throw Error('plugin_digest');
  }
}

export async function materialize(account:string,index:Catalog,decisions:Record<string,Decision>,switches:Record<string,boolean>,
  fetchCatalog:FetchCatalog|undefined,current:()=>boolean,warn:(id:string)=>void){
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
      if(!hit)await save(store,key,blob);
    }
  }
  if(fetchCatalog&&current())await prune(store,keep);
  return packages;
}
