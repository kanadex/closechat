import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import { messageOperationSchema, type MessageOperation } from '@closechat/shared/plugins';
import type { OperationProof } from '@closechat/shared/chat-store';
import { pluginTableName, type Registry } from '../../../plugin-loader/registry.ts';

type Actor = { account:string; device:string; login:string };
type Scope = Actor & {
  plugin:string; version:string; revision:number; catalog:number;
  operation:MessageOperation; guarded:number[]; inherit:boolean; method:'password'|'passkey';
};
type Permit = Scope & { expires:number; remaining:Set<number> };

async function auditOperation(db:PoolConnection, account:string, op:MessageOperation,
  outcome:'success'|'denied', fields:Record<string,string|boolean>) {
  await db.execute(`INSERT INTO audit_outbox (event_id,request_id,actor_id,action,target_type,target_id,outcome,metadata,occurred_at)
    VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),UUID_TO_BIN(?),'plugin.access','plugin',NULL,?,?,NOW(3))`,
    [randomUUID(),randomUUID(),account,outcome,JSON.stringify({operation:op.type,count:String(op.seqs.length),...fields})]);
}

// Rejections must survive rollback of the message transaction.
export class OperationDenied extends Error {
  readonly account:string;
  readonly operation:MessageOperation;
  readonly device:string|undefined;
  constructor(code:string, account:string, operation:MessageOperation, device?:string) {
    super(code);
    this.account=account;
    this.operation=operation;
    this.device=device;
  }
  record(db:PoolConnection) {
    return auditOperation(db,this.account,this.operation,'denied',this.device?{device:this.device}:{});
  }
}

export async function operationGuards(db:PoolConnection, account:string, op:MessageOperation) {
  const [rows]=await db.execute(`SELECT plugin_id,seq FROM plugin_guards WHERE account_id=UUID_TO_BIN(?)
    AND conversation_id=UUID_TO_BIN(?) AND seq IN (${op.seqs.map(()=>'?').join(',')})
    ORDER BY plugin_id,seq FOR SHARE`,[account,op.conversation,...op.seqs]);
  const providers=new Map<string,number[]>();
  for(const {plugin_id,seq} of rows as {plugin_id:string;seq:number}[]) {
    const list=providers.get(plugin_id)??[];
    list.push(Number(seq));
    providers.set(plugin_id,list);
  }
  return providers;
}

export function inheritedProviders(grants:ReadonlyMap<string,number[]>, source?:number) {
  return [...grants].filter(([,seqs])=>source===undefined || seqs.includes(source)).map(([id])=>id);
}

// HTTP proofs and WS commands share the chat process. No credential or content
// survives a restart. The WS request must still match the current SQL snapshot.
export class OperationPermits {
  private readonly pending=new Map<string,Permit>();

  issue(scope:Scope) {
    const now=performance.now();
    for(const [key,item] of this.pending)if(item.expires<=now)this.pending.delete(key);
    // The assertion counter has already committed. Expire the oldest unused
    // approval at capacity instead of reporting a failed credential check.
    if(this.pending.size>=1024)this.pending.delete(this.pending.keys().next().value!);
    const ticket=randomBytes(32).toString('base64url');
    this.pending.set(ticket,{...scope,expires:now+60_000,remaining:new Set(scope.operation.seqs)});
    return ticket;
  }

  consume(actor:Actor, op:MessageOperation, providers:Map<string,number[]>, tickets:string[]) {
    const accepted=new Map<string,Permit>();
    for(const ticket of tickets) {
      const item=this.pending.get(ticket);
      if(!item || item.expires<=performance.now() || item.account!==actor.account ||
        item.device!==actor.device || item.login!==actor.login || accepted.has(item.plugin))throw Error('access_denied');
      const recall=item.operation.type==='message.recall' && op.type==='message.recall';
      if(recall ? op.seqs.length!==1 || item.operation.conversation!==op.conversation || !item.remaining.has(op.seqs[0]!)
        : JSON.stringify(item.operation)!==JSON.stringify(op))throw Error('access_denied');
      const expected=recall ? item.guarded.filter(seq=>seq===op.seqs[0]) : item.guarded;
      if(JSON.stringify(providers.get(item.plugin)??[])!==JSON.stringify(expected))throw Error('access_denied');
      accepted.set(item.plugin,item);
    }
    for(const id of providers.keys())if(!accepted.has(id))throw Error('access_denied');
    for(const ticket of tickets) {
      const item=this.pending.get(ticket)!;
      for(const seq of op.seqs)item.remaining.delete(seq);
      if(!item.remaining.size)this.pending.delete(ticket);
    }
    return accepted;
  }

  async enforce(db:PoolConnection, account:string, operation:MessageOperation, proof:OperationProof|undefined,
    registry:()=>Promise<Registry>) {
    const op=messageOperationSchema.parse(operation);
    const providers=await operationGuards(db,account,op);
    const inherited=new Map<string,number[]>();
    if(!providers.size && !proof)return inherited;
    if(!proof?.login || !proof.device || !Array.isArray(proof.tickets) || !proof.tickets.length || proof.tickets.length>4)
      throw Error('access_denied');
    const permits=this.consume({account,login:proof.login,device:proof.device},op,providers,proof.tickets);
    const {items,revision}=await registry();
    for(const [plugin,item] of permits) {
      const entry=items.find(e=>e.bundle.id===plugin);
      if(!entry?.enabled || entry.policy==='forbidden' || entry.bundle.version!==item.version ||
        revision!==item.catalog || !entry.bundle.access || !entry.bundle.services?.includes('messages.authorize.v1'))
        throw Error('access_denied');
      const table=pluginTableName(plugin,entry.bundle.access.table);
      const [rows]=await db.execute('SELECT revision FROM `'+table+'` WHERE plugin_account_id=UUID_TO_BIN(?) AND slot=? FOR SHARE',[account,'main']);
      if(Number((rows as {revision:number}[])[0]?.revision)!==item.revision)throw Error('access_denied');
      if(item.inherit)inherited.set(plugin,item.guarded);
      await auditOperation(db,account,op,'success',{plugin,device:proof.device,method:item.method,inherit:item.inherit});
    }
    return inherited;
  }
}
