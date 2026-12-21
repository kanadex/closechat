/* Short-lived media access for an already verified selection. No message body or key is retained. */
import { createHash, randomBytes } from 'node:crypto';
import { placedImages, type MessageContent } from '@closechat/shared/protocol';

interface Actor { sub:string; deviceId:string; sessionId:string }
interface Grant extends Actor {
  live?:(()=>boolean)|undefined;
  window?:{binding:string;revision:number;excluded:Set<number>};
  catalog:number; plugin:string; conversation:string; expires:number; media:Map<string, number>;
}

const digest = (ticket:string)=>createHash('sha256').update(ticket).digest('hex');
const matches = (grant:Actor, actor:Actor)=>grant.sub===actor.sub && grant.deviceId===actor.deviceId
  && !!actor.sessionId && grant.sessionId===actor.sessionId;

export class DisplayGrants {
  private grants=new Map<string,Grant>();
  private readonly now:()=>number;
  constructor(now=()=>performance.now()) {this.now=now;}

  open(actor:Actor,plugin:string,conversation:string,rows:{seq:number;content:MessageContent}[],catalog:number,live?:()=>boolean) {
    const media=new Map<string,number>();
    for(const {seq,content} of rows)for(const {attachment} of placedImages(content))media.set(attachment.id,seq);
    const ttlMs=60_000;
    if(!media.size)return {rows,ttlMs};
    const now=this.now();
    for(const [key,grant] of this.grants)if(grant.live?!grant.live():grant.expires<=now)this.grants.delete(key);
    if(this.grants.size>=1024)this.grants.delete(this.grants.keys().next().value!);
    const ticket=randomBytes(32).toString('hex');
    this.grants.set(digest(ticket),{...actor,plugin,catalog,conversation,media,live,expires:now+ttlMs});
    return {ticket,rows,ttlMs};
  }

  // One absolute deadline for the entire visit. Reading another page never
  // renews the credential. Only media IDs from rows reselected by SQL are added.
  openWindow(actor:Actor,plugin:string,conversation:string,catalog:number,binding:string,revision:number) {
    const now=this.now();
    for(const [id,g] of this.grants)if(g.live?!g.live():g.expires<=now)this.grants.delete(id);
    if(!actor.sessionId||this.grants.size>=1024)throw Error('plugin_limit');
    const ticket=randomBytes(32).toString('hex');
    this.grants.set(digest(ticket),{...actor,plugin,catalog,conversation,media:new Map(),expires:now+60000,
      window:{binding,revision,excluded:new Set()}});
    return {ticket,ttlMs:60000,rows:[]};
  }

  window(actor:Actor,ticket:string,binding:string,revision:number,conversation:string) {
    const id=digest(ticket),grant=this.grants.get(id);
    if(!grant?.window || !matches(grant,actor)||grant.window.binding!==binding||
       grant.window.revision!==revision||grant.conversation!==conversation||grant.expires<=this.now())throw Error('plugin_expired');
    const excluded=grant.window.excluded;
    return (input:{seq:number;content:MessageContent}[])=>{
      const ttlMs=Math.floor(grant.expires-this.now());
      if(ttlMs<=0||this.grants.get(id)!==grant)throw Error('plugin_expired');
      const rows=input.filter(r=>!excluded.has(r.seq));
      for(const row of rows)for(const {attachment} of placedImages(row.content))grant.media.set(attachment.id,row.seq);
      if(grant.media.size>8192){this.grants.delete(id);throw Error('plugin_limit');}
      return {ticket,ttlMs,rows};
    };
  }

  resolve(actor:Actor,ticket:string,id:string) {
    if(!/^[0-9a-f]{64}$/.test(ticket))return;
    const grant=this.grants.get(digest(ticket));
    const seq=grant?.media.get(id);
    if(grant && seq && matches(grant,actor) && (grant.live?grant.live():this.now()<grant.expires))
      return {plugin:grant.plugin,conversation:grant.conversation,seq,catalog:grant.catalog};
  }

  close(actor:Actor,plugin:string,ticket:string,seq?:number) {
    const key=digest(ticket);
    const grant=this.grants.get(key);
    if(!grant || !matches(grant,actor) || grant.plugin!==plugin)return;
    for(const [id,value] of grant.media)if(seq===undefined || value===seq)grant.media.delete(id);
    if(grant.window&&seq!==undefined){
      grant.window.excluded.add(seq);
      if(grant.window.excluded.size>4096)this.grants.delete(key);
    }else if(!grant.media.size)this.grants.delete(key);
  }

  invalidate(account:string) {
    for(const [key,grant] of this.grants)if(grant.sub===account)this.grants.delete(key);
  }
}

interface WindowOwner extends Actor {
  plugin:string; conversation:string; catalog:number; revision:number; origin:string;
}
interface Presence extends WindowOwner {
  idleMs:number; lastInput:number; expires:number;
  pending:Map<number,string>; delivered:number;
}

/**
 * No plaintext, only the IDs of matching inserts observed during this visit.
 * An uncommitted insert is never sufficient: the caller reselects by UUID,
 * membership and guard under a locking read. A rollback may reuse a sequence.
 */
export class ActiveViews {
  private windows=new Map<string,Presence>();
  private readonly now:()=>number;
  constructor(now=()=>performance.now()){this.now=now;}

  private valid(key:string,view:Presence) {
    const now=this.now();
    return this.windows.get(key)===view && now<view.expires && (!view.idleMs||now<view.lastInput+view.idleMs);
  }
  private prune(){
    for(const [key,view] of this.windows)if(!this.valid(key,view))this.windows.delete(key);
  }
  private receipt(view:Presence,ticket:string){
    const end=view.idleMs?Math.min(view.expires,view.lastInput+view.idleMs):view.expires;
    return {ticket,ttlMs:Math.max(0,Math.floor(end-this.now())),idleMs:view.idleMs};
  }
  open(owner:WindowOwner,seconds:unknown){
    if(!owner.sessionId||typeof seconds!=='number'||!Number.isSafeInteger(seconds)||
      (seconds!==0&&(seconds<30||seconds>3600)))throw Error('plugin_response');
    this.prune();
    let count=0;
    for(const view of this.windows.values())if(view.sub===owner.sub)count++;
    if(this.windows.size>=2048||count>=16)throw Error('plugin_limit');
    const ticket=randomBytes(32).toString('hex'),now=this.now();
    const view={...owner,idleMs:seconds*1000,lastInput:now,expires:now+30000,pending:new Map<number,string>(),delivered:0};
    this.windows.set(digest(ticket),view);
    return this.receipt(view,ticket);
  }
  observe(plugin:string,account:string,conversation:string,catalog:number,revision:number,seq:number,messageId:string){
    this.prune();
    for(const [key,v] of this.windows){
      if(v.plugin!==plugin||v.sub!==account||v.conversation!==conversation||v.catalog!==catalog||v.revision!==revision)continue;
      if(v.pending.size+v.delivered>=100){this.windows.delete(key);continue;}
      v.pending.set(seq,messageId);
    }
  }
  resume(owner:WindowOwner,ticket:string,close:boolean){
    const key=digest(ticket),v=this.windows.get(key);
    if(!v||!this.valid(key,v)||!matches(v,owner)||v.plugin!==owner.plugin||
      v.conversation!==owner.conversation||v.origin!==owner.origin||v.catalog!==owner.catalog||v.revision!==owner.revision)
      throw Error('plugin_expired');
    if(close)this.windows.delete(key);
    const batch=new Map([...v.pending].slice(0,16));
    const alive=()=>this.valid(key,v);
    return {batch,alive,finish:(activity:boolean)=>{
      if(!alive())throw Error('plugin_expired');
      for(const [seq,id] of batch)if(v.pending.get(seq)===id){v.pending.delete(seq);v.delivered++;}
      const now=this.now();
      if(activity)v.lastInput=now;
      v.expires=now+30000;
      return this.receipt(v,ticket);
    }};
  }
  invalidate(account:string){
    for(const [key,v] of this.windows)if(v.sub===account)this.windows.delete(key);
  }
}
