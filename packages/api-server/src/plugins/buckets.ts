/*
 * Only the host knows physical keys. A bucket row serializes writes and holds a sealed
 * manifest plus one incomplete upload. Immutable ciphertext becomes visible on SQL commit.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import { objectRequestSchema } from '@closechat/shared/plugins';
import { pluginTableName, type Bundle } from '../../../plugin-loader/registry.ts';
import type { MediaStorage } from '../media/storage.ts';
import type { MessageCodec } from './protection.ts';
import { log } from '../log.ts';

type Segment={version:string;path:string;backend:string;digest:string;length:number;size:number};
type Item={key:string;size:number;version:string}&(Segment|{parts:Segment[]});
type Stage={key:string;upload:string;data:string;parts?:Segment[];updated?:number};
const segmentSize=64*1024;
const segments=(item:Item)=>'parts' in item?item.parts:[item];
const staged=(stage:Stage)=>Buffer.byteLength(stage.data,'base64')+(stage.parts??[]).reduce((n,p)=>n+p.size,0);
const info=({key,size,version}:Item)=>({key,size,version});

export class BucketSession {
  private readonly created:Segment[]=[];
  private readonly retired:Segment[]=[];
  private readonly table:string;
  private readonly namespace:string;
  private readonly db:PoolConnection;
  private readonly bundle:Bundle;
  private readonly account:string;
  private readonly writable:boolean;
  private readonly codec:MessageCodec;
  private readonly storage:MediaStorage;
  constructor(db:PoolConnection,bundle:Bundle,account:string,writable:boolean,codec:MessageCodec,storage:MediaStorage,callers:readonly string[]) {
    this.namespace=callers.length?createHash('sha256').update(JSON.stringify(callers)).digest('hex')+':':'';
    this.db=db; this.bundle=bundle; this.account=account;
    this.writable=writable; this.codec=codec; this.storage=storage;
    this.table='`'+pluginTableName(bundle.id,'cc_buckets')+'`';
  }
  async finish(committed:boolean) {
    const pieces=committed?this.retired:this.created;
    for(let i=0;i<pieces.length;i+=4)await Promise.all(pieces.slice(i,i+4).map(async item=>{
      try { await this.storage.discard(item.backend,[item.path]); }
      catch { log('media','插件对象清理失败',{plugin:this.bundle.id,version:item.version}); }
    }));
  }
  async request(input:unknown) {
    const parsed=objectRequestSchema.safeParse(input);
    if(!parsed.success)throw Error('plugin_input');
    const arg=parsed.data;
    const decl=this.bundle.storage?.buckets?.find(b=>b.name===arg.bucket);
    const write=arg.op!=='list' && arg.op!=='read' && arg.op!=='pending';
    if(!decl || !this.bundle.permissions.includes('storage.objects.v1') || (write && !this.writable))throw Error('plugin_invalid');
    const space=this.namespace+arg.bucket;
    const scope=JSON.stringify([this.bundle.id,this.account.toLowerCase(),space]);
    const seal=(kind:string,value:unknown)=>this.codec.seal(Buffer.from(JSON.stringify([scope,kind,value])));
    const open=<T>(kind:string,bytes:Buffer):T=>{
      const [who,what,value]=JSON.parse(this.codec.open(bytes).toString());
      if(who!==scope || what!==kind)throw Error('plugin_storage');
      return value;
    };
    const where=' WHERE plugin_account_id=UUID_TO_BIN(?) AND bucket=?';
    const params=[this.account,space];
    if(write)await this.db.execute('INSERT INTO '+this.table+' (plugin_account_id,bucket,catalog) VALUES (UUID_TO_BIN(?),?,?)'
      +' ON DUPLICATE KEY UPDATE bucket=bucket',[...params,seal('catalog',[])]);
    const [rows]=await this.db.execute('SELECT catalog'+(write || arg.op==='pending'?',staging':'')+' FROM '+this.table+where+(write?' FOR UPDATE':' FOR SHARE'),params);
    const row=(rows as {catalog:Buffer;staging:Buffer|null}[])[0];
    const items=row?open<Item[]>('catalog',row.catalog):[];
    if(arg.op==='list')return items.map(info);
    let stage=row?.staging?open<Stage>('stage',row.staging):null;
    if(stage?.updated&&Date.now()-stage.updated>=86400000&&arg.op!=='abort'){
      if(write){
        this.retired.push(...stage.parts??[]);
        await this.db.execute('UPDATE '+this.table+' SET staging=NULL'+where,params);
      }
      stage=null;
    }
    if(arg.op==='pending')return stage?{key:stage.key,upload:stage.upload,offset:staged(stage)}:null;
    if(arg.op==='abort'){
      if(!stage||stage.upload!==arg.upload)throw Error('plugin_stale');
      this.retired.push(...stage.parts??[]);
      await this.db.execute('UPDATE '+this.table+' SET staging=NULL'+where,params);
      return true;
    }
    const current=items.find(item=>item.key===arg.key);
    const next=items.filter(item=>item.key!==arg.key);
    if(arg.op==='read' || arg.op==='delete') {
      if(!current || (arg.version!==undefined && arg.version!==current.version))throw Error('plugin_stale');
      if(arg.op==='delete'){
        await this.db.execute('UPDATE '+this.table+' SET catalog=?'+where,[seal('catalog',next),...params]);
        this.retired.push(...segments(current));
        return true;
      }
      if(arg.offset>=current.size || (arg.offset>0 && !arg.version))throw Error('plugin_input');
      let cursor=0;
      const chunks:Buffer[]=[];
      const end=Math.min(arg.offset+8192,current.size);
      for(const piece of segments(current)){
        if(cursor>=end)break;
        if(cursor+piece.size>arg.offset){
          const bytes=await this.storage.get(piece.backend,piece.path,piece.length,piece.digest);
          if(!bytes)throw Error('plugin_storage');
          const data=Buffer.from(open<string>('object/'+piece.version,bytes),'base64');
          if(data.length!==piece.size)throw Error('plugin_storage');
          chunks.push(data.subarray(Math.max(0,arg.offset-cursor),end-cursor));
        }
        cursor+=piece.size;
      }
      const part=Buffer.concat(chunks);
      if(part.length!==end-arg.offset)throw Error('plugin_storage');
      return {...info(current),offset:end,done:end===current.size,data:part.toString('base64')};
    }
    const part=Buffer.from(arg.data,'base64');
    if(part.toString('base64')!==arg.data)throw Error('plugin_input');
    const offset=stage?staged(stage):0;
    if(stage?.upload!==arg.upload||(stage&&stage.key!==arg.key)||offset!==arg.offset)throw Error('plugin_stale');
    const size=offset+part.length;
    if(size>(decl.maxObjectBytes??1024*1024)||next.length>=64||next.reduce((n,item)=>n+item.size,size)>decl.quotaBytes)throw Error('plugin_limit');
    const parts=stage?.parts??[];
    let tail=stage?Buffer.concat([Buffer.from(stage.data,'base64'),part]):part;
    // A transaction owns only newly written pieces. Older pieces remain part of
    // the resumable upload until final publication or explicit cancellation.
    const chunked=!!decl.maxObjectBytes||parts.length>0;
    const limit=chunked?segmentSize:1024*1024+1;
    while(tail.length>=limit||(arg.final&&tail.length)){
      const body=tail.subarray(0,limit);
      tail=tail.subarray(body.length);
      const version=randomUUID();
      const path='plugins/'+new Date().toISOString().slice(0,7)+'/'+version.slice(0,2)+'/'+version+'/body.enc';
      const bytes=seal('object/'+version,body.toString('base64'));
      const backend=await this.storage.put([{key:path,bytes}]);
      const piece={version,path,backend,size:body.length,length:bytes.length,digest:createHash('sha256').update(bytes).digest('hex')};
      this.created.push(piece);
      parts.push(piece);
    }
    if(!arg.final){
      const upload=arg.upload??randomUUID();
      const staging={key:arg.key,upload,data:tail.toString('base64'),parts,updated:Date.now()};
      await this.db.execute('UPDATE '+this.table+' SET staging=?'+where,[seal('stage',staging),...params]);
      return {upload,offset:size};
    }
    const item:Item=chunked?{key:arg.key,version:randomUUID(),size,parts}:{key:arg.key,...parts[0]!};
    if(current)this.retired.push(...segments(current));
    await this.db.execute('UPDATE '+this.table+' SET catalog=?,staging=NULL'+where,[seal('catalog',[...next,item]),...params]);
    return info(item);
  }
}
