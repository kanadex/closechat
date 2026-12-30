/*
 * Chat-side plugin host. It owns the generic registry lifecycle, the bounded
 * QuickJS command bridge, send hooks, guard lookup and message projection. The
 * package registry is the sole authority for active program identities.
 */
import {diagnosticLines,framesOf} from '../../../plugin-loader/diagnostics.ts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { messageContent, type StoredMessage } from '@closechat/shared/chat-store';
import type { MessageContent } from '@closechat/shared/protocol';
import { projectReply, placedImages } from '@closechat/shared/protocol';
import { runIsolatedCommand } from './command-worker.ts';
import { checkServerEntry, invokeHostedHook, validateMessage } from '../../../plugin-loader/isolate.ts';
import type { HostCall } from '../../../plugin-loader/isolate.ts';
import { OperationDenied } from './operations.ts';
import { ProtectionService, addGuards, inspectMessage, type MessageCodec } from './protection.ts';
import type { PluginHttpResponse, AccessResult } from '@closechat/shared/plugins';
import { digest, compatibility, findPluginRoute, validatePluginHttpResponse, type Bundle } from '../../../plugin-loader/registry.ts';
import { PluginRegistry } from './loader.ts';
import { BucketSession } from './buckets.ts';
import { PluginTables } from './tables.ts';
import { fetchPluginResource } from './network.ts';
import { pluginStorageStatus } from './storage-status.ts';

// A short prefix joins operational records to the full request id in audit_outbox.
// Never put a thrown string, unvalidated operation, payload or identity in this line.
function elapsed(start:number){return Math.round(performance.now()-start)+' ms';}
function failure(error:unknown){
  const code=error instanceof Error?error.message:'';
  return ['plugin_capacity','plugin_disabled','plugin_invalid','plugin_expired','plugin_execution','plugin_response','plugin_limit',
    'plugin_duplicate','plugin_storage_missing','plugin_rpc_depth','plugin_rpc_denied','plugin_rpc_unavailable',
    'access_denied','access_unconfigured','access_passkey','rate_limited','plugin_conflict'].includes(code)?code:'execution_failed';
}
type ObjectTransaction = {origin:{fault?:{plugin:string;version:string}};requestId:string; sessions:BucketSession[]; callers:string[]; writable:boolean};
type RpcContext = {account:string|null;device:string|null;db:PoolConnection;depth:number;objects:ObjectTransaction};
type CommandContext = {
  objects?:ObjectTransaction;
  schedule?:{key:string;version:string;name:string;every:number;signal?:AbortSignal|undefined};
  pluginId: string; command: string; input: unknown; account: string | null; device: string | null;
  operation: string; db?: PoolConnection; depth?: number;
};

export class PluginHost extends PluginRegistry {
  readonly codec: MessageCodec;
  private readonly protection=new ProtectionService();
  readonly displays=this.protection.displays;
  private readonly failureNoted = new Map<string, number>();

  private readonly objectStorage:import('../media/storage.ts').MediaStorage | undefined;
  constructor(db: Pool, codec: MessageCodec, store?:import('./store.ts').PluginPackageStore, objectStorage?:import('../media/storage.ts').MediaStorage) {
    super(db,store);
    this.codec = codec;
    this.objectStorage=objectStorage;
  }

  private loaded=new Map<string,string>();
  /** Only the chat process may probe server programs. Audit per transition,
   * after schema reconciliation, never inside the hot per-message read path. */
  async reportServerEntries(){
    if(!this.ready)return;
    const {items,revision}=await this.read();
    const next=new Map<string,string>();
    for(const {bundle,enabled,policy,packageHash} of items){
      const start=performance.now();
      if(!bundle.server)continue;
      const {id,name,version}=bundle;
      let fault:unknown;
      let reason=!enabled?'未启用':policy==='forbidden'?'策略禁止':
        !(await this.storageReady(bundle))?'存储未就绪':'';
      if(!reason){
        try{await checkServerEntry(bundle);}
        catch(error){fault=error;reason='隔离入口检查失败';}
      }
      const key=[version,packageHash,policy,enabled,reason].join('/');
      next.set(id,key);
      if(this.loaded.get(id)===key)continue;
      if(reason){
        const request=randomUUID();
        await this.note(id,name+' 服务端未加载 · '+reason+' · #'+request.slice(0,12),reason==='隔离入口检查失败'?'error':enabled?'warning':'info');
        await this.reportFault(id,version,fault,request);
      }
      else{
        const api=bundle.server;
        const points=['命令 '+(api.commands?.length??0),'钩子 '+(api.hooks?.length??0),'路由 '+(api.routes?.length??0),
          '任务 '+(api.tasks?.length??0),'RPC '+(api.provides?.length??0),'访问操作 '+(bundle.access?.operations.length??0)];
        await this.note(id,name+' '+version+' 服务端加载成功 · 修订号 '+revision+' · '+policy+' · '+
          (api.program?'QuickJS':'声明式')+' · '+elapsed(start)+' · '+points.join(' / '));
        const message=bundle.server.journal?.loaded;
        if(message)await this.note(id,message);
      }
    }
    for(const id of this.loaded.keys())if(!next.has(id))await this.note(id,'服务端插件已卸载');
    this.loaded=next;
    return revision;
  }

  /** Persist guest source locations only, never the exception object or a host stack. */
  private async reportFault(plugin:string,version:string,error:unknown,id:string,db?:PoolConnection){
    if(!framesOf(error).length)return;
    let mapping:import('@closechat/shared/plugins').DebugMap|undefined;
    try{
      const bundle=this.shipped.find(b=>b.id===plugin&&b.version===version)??this.store.read(plugin,version);
      mapping=bundle.server?.debugMap;
    }catch{/* A removed version still has its original compiled locations. */}
    const lines=diagnosticLines(error,'server.js',version,id,mapping);
    for(const line of lines)await this.note(plugin,line,'error',db);
  }

  private async writeHookLogs(db: PoolConnection, pluginId: string, logs: readonly { level: 'info'|'warning'|'error'; message: string }[]) {
    for (const entry of logs) {
      try { await this.logs.write({ at: Date.now(), level: entry.level, source: pluginId, message: entry.message }, db); }
      catch { /* The shared log table may be pending while message delivery still works. */ }
    }
  }

  private noteHookFailure(pluginId: string, hook: string, message: string, level:'warning'|'error'='error', db?:PoolConnection,error?:unknown,version='') {
    const key = pluginId + ':' + hook;
    const now = Date.now();
    if ((this.failureNoted.get(key) ?? 0) > now) return;
    this.failureNoted.set(key, now + 60_000);
    // afterSend recovers at its savepoint. Write the diagnostic on that
    // connection before the message commits. Rejected sends roll back their
    // transaction, so their independent diagnostics must not wait for the pool.
    const request=randomUUID();
    const write=async()=>{
      await this.note(pluginId,message+' · #'+request.slice(0,12),level,db);
      await this.reportFault(pluginId,version,error,request,db);
    };
    if(db)return write();
    void write();
  }

  /** Runs enabled send hooks in registry order before the message is sealed and inserted. */
  async beforeSend(db: PoolConnection, id: string, sender: string, content: MessageContent): Promise<MessageContent> {
    if (!this.ready || content.system) return content;
    const { items } = await this.read(db);
    for (const { enabled, bundle, policy } of items) {
      if (policy==='forbidden' || !enabled || !bundle.server?.program || !bundle.server.hooks?.includes('message.beforeSend')) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      const facts = { text: content.text, images: placedImages(content).length,
        forwarded: Boolean(content.forward_source || content.forward_group), conversation: id, sender };
      try {
        const tables = new PluginTables(db, bundle, sender, false);
        const outcome = await invokeHostedHook(bundle.server.program, 'message.beforeSend', facts,
          call => tables.execute(call.method, call.args));
        await this.writeHookLogs(db, bundle.id, outcome.logs);
        if (outcome.result?.allow === false) {
          this.noteHookFailure(bundle.id,'beforeSend.deny','发送前钩子拒绝消息','warning');
          throw Error('plugin_limit');
        }
        if (outcome.result?.text !== undefined) content = { ...content, text: outcome.result.text };
      } catch (error) {
        if (!(error instanceof Error && error.message === 'plugin_limit')) {
          this.noteHookFailure(bundle.id, 'beforeSend', '消息发送前钩子运行失败','error',undefined,error,bundle.version);
        }
        throw error instanceof Error && error.message === 'plugin_limit' ? error : Error('plugin_limit');
      }
    }
    return content;
  }

  /** Runs best-effort send hooks inside per-hook savepoints so a failing observer cannot drop the message. */
  private async afterSend(db: PoolConnection, id: string, seq: number, sender: string, content: MessageContent) {
    if (!this.ready || content.system) return;
    const { items } = await this.read(db);
    for (const { enabled, bundle, policy } of items) {
      if (policy==='forbidden' || !enabled || !bundle.server?.program || !bundle.server.hooks?.includes('message.afterSend')) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      const facts = { text: content.text, images: placedImages(content).length,
        forwarded: Boolean(content.forward_source || content.forward_group), conversation: id, sender, seq };
      await db.query('SAVEPOINT closechat_after_send');
      try {
        const tables = new PluginTables(db, bundle, sender, false);
        const outcome = await invokeHostedHook(bundle.server.program, 'message.afterSend', facts,
          call => tables.execute(call.method, call.args));
        await this.writeHookLogs(db, bundle.id, outcome.logs);
        await db.query('RELEASE SAVEPOINT closechat_after_send');
      } catch(error) {
        await db.query('ROLLBACK TO SAVEPOINT closechat_after_send');
        await db.query('RELEASE SAVEPOINT closechat_after_send');
        await this.noteHookFailure(bundle.id, 'afterSend', '消息发送后钩子运行失败','error',db,error,bundle.version);
      }
    }
  }

  async authorizeOperation(db:PoolConnection, account:string, operation:import('@closechat/shared/plugins').MessageOperation,
    proof:import('@closechat/shared/chat-store').OperationProof|undefined, denied:string) {
    if(!this.ready){
      if(proof)throw Error(denied);
      return new Map<string,number[]>();
    }
    try {
      return await this.protection.permits.enforce(db,account,operation,proof,()=>this.read(db,true));
    } catch(error) {
      if(error instanceof Error && error.message==='access_denied')
        throw new OperationDenied(denied,account,operation,proof?.device);
      throw error;
    }
  }

  async onInsert(db: PoolConnection, id: string, seq: number, sender: string, content: MessageContent, messageId:string, inherited:readonly string[]=[]) {
    for(const plugin of inherited)await addGuards(db,sender,plugin,[{conversation:id,seq}]);
    if (!this.ready || content.system) return;
    const { items,revision } = await this.read(db);
    for (const { enabled, bundle, policy } of items) {
      if (policy==='forbidden' || !enabled) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      if (bundle.server?.program && (!bundle.server.guard || bundle.server.validateSend)) {
        const facts = { length: Array.from(content.text).length, images: placedImages(content).length,
          forwarded: Boolean(content.forward_source || content.forward_group) };
        let accepted;
        try { accepted = await validateMessage(bundle, facts); }
        catch(error) {
          this.noteHookFailure(bundle.id, 'validate', '消息校验入口运行失败','error',undefined,error,bundle.version);
          throw Error('plugin_limit');
        }
        if (!accepted) {
          this.noteHookFailure(bundle.id,'validate.deny','校验入口拒绝消息','warning');
          throw Error('plugin_limit');
        }
      }
      if (bundle.server?.maxLength && content.text.length > bundle.server.maxLength) throw Error('plugin_limit');
    }
    for (const {enabled,bundle,policy} of items) {
      if (!enabled || policy==='forbidden' || !bundle.server?.guard) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      try {
        const start=performance.now();
        const carry=inherited.includes(bundle.id);
        const matched=await inspectMessage(db,this.codec,bundle,id,seq,sender,content,this.protection.windows,revision,messageId,carry);
        if(matched){
          const requestId=randomUUID();
          // Automated inspection has no acting user. Keep both records in
          // the message transaction and omit the sender and matched contents.
          await db.execute("INSERT INTO audit_outbox (event_id,request_id,actor_id,action,target_type,target_id,outcome,metadata,occurred_at)"
            +" VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),NULL,'plugin.access','plugin',NULL,'success',?,NOW(3))",
            [randomUUID(),requestId,JSON.stringify({plugin:bundle.id,operation:'message.inspect',count:String(matched)})]);
          await this.writeHookLogs(db,bundle.id,[{level:'info',
            message:'message.inspect · 命中 '+matched+' · '+elapsed(start)+' · #'+requestId.slice(0,12)}]);
        }
      }
      catch(error){this.noteHookFailure(bundle.id,'inspect','消息检查入口运行失败','error',undefined,error,bundle.version);throw error;}
    }
    await this.afterSend(db, id, seq, sender, content);
  }

  async blocked(db: Pool | PoolConnection, owner: string, id: string, seqs: number[]) {
    return Boolean(await this.guardOwner(db,owner,id,seqs));
  }

  async guardOwner(db: Pool | PoolConnection, owner: string, id: string, seqs: number[]) {
    if (!this.ready || !seqs.length) return undefined;
    const [rows] = await db.execute('SELECT plugin_id FROM plugin_guards WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) AND seq IN ('
      + seqs.map(() => '?').join(',') + ') LIMIT 1', [owner, id, ...seqs]);
    return (rows as {plugin_id:string}[])[0]?.plugin_id;
  }

  async project(messages: readonly StoredMessage[], device: string): Promise<MessageContent[]> {
    if (!this.ready || !messages.length) return messages.map(messageContent);
    const keys = messages.flatMap(message => {
      const reply = messageContent(message).reply_to?.reply_to_msg_id;
      return reply ? [[message.conversation_id, message.seq], [message.conversation_id, reply]] : [[message.conversation_id, message.seq]];
    });
    const [rows] = await this.db.execute(`SELECT BIN_TO_UUID(g.conversation_id) id,g.seq,g.plugin_id FROM plugin_guards g
      JOIN devices d ON d.account_id=g.account_id WHERE d.device_id=UUID_TO_BIN(?) AND (g.conversation_id,g.seq) IN (`
      + keys.map(() => '(UUID_TO_BIN(?),?)').join(',') + ')', [device, ...keys.flat()]);
    const guards = new Map<string, string>();
    for (const row of rows as { id: string; seq: number; plugin_id: string }[]) {
      const key = row.id.toLowerCase() + ':' + row.seq;
      const current = guards.get(key);
      if (!current || row.plugin_id < current) guards.set(key, row.plugin_id);
    }
    return messages.map(message => {
      const content = messageContent(message);
      if (content.is_recalled || content.system) return content;
      const prefix = message.conversation_id.toLowerCase()+':';
      const owner = guards.get(prefix + message.seq);
      if (owner) return { text: '', protected_by: owner };
      const target = content.reply_to && guards.get(prefix + content.reply_to.reply_to_msg_id);
      return projectReply(content, false, target);
    });
  }

  async command(account:string,device:string,input:unknown,origin:string,pluginId:string,login?:string,admit?:Parameters<ProtectionService['run']>[8]):Promise<AccessResult> {
    if (!this.ready) throw Error('plugin_pending');
    let messages:Record<string,string>|undefined;
    const requestId=randomUUID();
    const start=performance.now();
    let operation='', status=false, known=false,version='';
    try {
      const result=await this.protection.run(this.db,this.codec,async db=>{
        const {items,revision}=await this.read(db);
        const item=items.find(entry=>entry.bundle.id===pluginId);
        known=!!item;
        if(!item?.enabled || item.policy==='forbidden')throw Error('plugin_disabled');
        if(!(await this.storageReady(item.bundle,db)))throw Error('plugin_storage_missing');
        const action=(input as {action?:unknown}|null)?.action;
        const declared=item.bundle.access?.operations.find(op=>op.name===action);
        // Session cleanup belongs to the protocol, outside manifest operations.
        operation=declared?.name??(action==='guardCount'||action==='guardRead'||action==='guardPage'||action==='activeView'||action==='closeDisplay'||action==='closeSettings'?action:'');
        status=declared?.kind==='status'||(action==='activeView'&&(input as {phase?:string}).phase==='pulse');
        version=item.bundle.version;
        messages=item.bundle.server?.journal?.success;
        return {bundle:item.bundle,catalog:revision};
      },account,device,input,origin,login,admit,requestId);
      if(operation==='activeView')status=!result.display&&!result.activeView || (status&&!result.display);
      if(!status)await this.note(pluginId,'访问 '+operation+' · 完成 · '+elapsed(start)+' · #'+requestId.slice(0,12));
      if(messages&&Object.hasOwn(messages,operation))await this.note(pluginId,messages[operation]!);
      return result;
    } catch(error) {
      if(known)await this.reportFault(pluginId,version,error,requestId);
      if(known)await this.note(pluginId,'访问 '+(operation||'未准入')+' · 未完成 · '+failure(error)+' · '+elapsed(start)+' · #'+requestId.slice(0,12),'warning');
      throw error;
    }
  }

  /** A plugin whose declared tables are not created yet is never loaded or invoked. */
  private async storageReady(bundle: Bundle, db: Pool | PoolConnection = this.db): Promise<boolean> {
    if (!bundle.storage?.tables?.length && !bundle.storage?.buckets) return true;
    try { return (await pluginStorageStatus(db, [bundle])).get(bundle.id)?.ready !== false; }
    catch { return false; }
  }

  private bridge(bundle: Bundle, tables: PluginTables, buckets:BucketSession | undefined, context?: RpcContext) {
    return async (call: HostCall): Promise<unknown> => {
      if (call.method === 'objects.request') {
        if (!buckets) throw Error('plugin_invalid');
        return buckets.request(call.args);
      }
      if (call.method === 'network.fetch') return fetchPluginResource(bundle, call.args);
      if(call.method==='rpc.discover'){
        if(!context||!bundle.permissions.includes('server.rpc.v1'))throw Error('plugin_rpc_denied');
        const {items}=await this.read(context.db);
        const available=[];
        for(const use of bundle.server?.uses??[]){
          const provider=items.find(i=>i.bundle.id===use.plugin&&i.enabled&&i.policy!=='forbidden');
          const provided=provider?.bundle.server?.provides?.find(s=>s.service===use.service);
          if(provider?.bundle.server?.program&&provided&&compatibility(use.version,provided.version)==='compatible'&&
            await this.storageReady(provider.bundle,context.db))
            available.push({plugin:use.plugin,service:use.service,version:provided.version});
        }
        return available;
      }
      if (call.method === 'rpc.call') {
        if (!context) throw Error('plugin_invalid');
        return this.callService(bundle, call.args, context);
      }
      return tables.execute(call.method, call.args);
    };
  }

  /** Calls a service declared by another enabled plugin inside the caller's transaction. */
  private async callService(caller: Bundle, raw: unknown, context: RpcContext): Promise<unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('plugin_invalid');
    const args = raw as { plugin?: unknown; service?: unknown; input?: unknown };
    if (typeof args.plugin !== 'string' || typeof args.service !== 'string') throw Error('plugin_invalid');
    const use = caller.server?.uses?.find(item => item.plugin === args.plugin && item.service === args.service);
    if (!use || !caller.permissions.includes('server.rpc.v1') || args.plugin === caller.id) throw Error('plugin_rpc_denied');
    const payload = JSON.stringify(args.input ?? null);
    if (!payload || payload.length > 8192) throw Error('plugin_input');
    if (context.depth >= 3) throw Error('plugin_rpc_depth');
    const { items } = await this.read(context.db);
    const provider = items.find(item => item.bundle.id === args.plugin);
    if (!provider?.enabled || provider.policy === 'forbidden') throw Error('plugin_rpc_unavailable');
    const provided = provider.bundle.server?.provides?.find(item => item.service === args.service);
    if (!provided || !provider.bundle.server?.program || compatibility(use.version, provided.version) !== 'compatible') throw Error('plugin_rpc_unavailable');
    const { output } = await this.executeCommand({ pluginId: provider.bundle.id, command: provided.command, input: args.input ?? null,
      account: context.account, device: context.device, operation: 'rpc:' + caller.id + ':' + args.service,
      db: context.db, depth: context.depth + 1,
      objects:{...context.objects,callers:[...context.objects.callers,caller.id]} });
    return output;
  }

  /** Runs a declared server command for an isolated plugin program with account-scoped state. */
  async runCommand(account: string, device: string, pluginId: string, command: string, input: unknown): Promise<unknown> {
    const { output } = await this.executeCommand({ pluginId, command, input, account, device,
      operation: 'command' });
    return output;
  }

  private async executeCommand(context: CommandContext): Promise<{ output: unknown }> {
    if (!this.ready) throw Error('plugin_pending');
    const inputText = JSON.stringify(context.input ?? null);
    if (!inputText || inputText.length > 8192) throw Error('plugin_input');
    const own = !context.db;
    const db = context.db ?? await this.db.getConnection();
    // audit_outbox is unique on (request_id,action). Every RPC mutation
    // needs a distinct event; share only a reference to the root in diagnostics.
    const requestId=randomUUID();
    const objects:ObjectTransaction=context.objects ?? {origin:{},requestId,sessions:[],callers:[],writable:true};
    const start=performance.now();
    let origin='', known=false, stage='目录校验';
    const line=(outcome:string)=>[origin||'命令准入',outcome,elapsed(start),'#'+requestId.slice(0,12),
      ...(own?[]:['根 #'+objects.requestId.slice(0,12)])].join(' · ');
    let buckets:BucketSession|undefined;
    let committing=false,held=false,version='';
    const schedule=context.schedule;
    try {
      if(schedule){
        const [rows]=await db.execute('SELECT GET_LOCK(?,0) AS acquired',[schedule.key]);
        if((rows as {acquired:number}[])[0]?.acquired!==1)throw Error('plugin_task_busy');
        held=true;
      }
      if (own) await db.beginTransaction();
      const { items } = await this.read(db);
      const plugin = items.find(item => item.bundle.id === context.pluginId);
      known=!!plugin;
      version=plugin?.bundle.version??'';
      if (!plugin?.enabled || plugin.policy === 'forbidden') throw Error('plugin_disabled');
      if(schedule&&(schedule.signal?.aborted||plugin.bundle.version!==schedule.version||
          !plugin.bundle.server?.tasks?.some(t=>t.name===schedule.name&&t.command===context.command&&t.every===schedule.every)))throw Error('plugin_disabled');
      const declared = plugin.bundle.server?.commands?.find(item => item.name === context.command);
      const program = plugin.bundle.server?.program;
      if (!declared || !program) throw Error('plugin_invalid');
      origin=context.operation==='command'?'command:'+declared.name:context.operation;
      stage='存储准备';
      if (!(await this.storageReady(plugin.bundle, db))) throw Error('plugin_storage_missing');
      let state: unknown = null;
      if (context.account && plugin.bundle.storage?.kv) {
        const [rows] = await db.execute('SELECT state FROM plugin_storage WHERE plugin_id=? AND account_id=UUID_TO_BIN(?) FOR UPDATE', [context.pluginId, context.account]);
        const stored = (rows as Array<{ state: Buffer }>)[0]?.state;
        if (stored) state = JSON.parse(stored.toString('utf8'));
      }
      const tables = new PluginTables(db, plugin.bundle, context.account, Boolean(declared.mutates));
      // All RPC descendants share the outer commit. A read-only ancestor cannot delegate a bucket write.
      const writable=objects.writable && Boolean(declared.mutates);
      if (context.account && this.objectStorage && plugin.bundle.storage?.buckets) {
        buckets=new BucketSession(db,plugin.bundle,context.account,writable,this.codec,this.objectStorage,objects.callers);
        objects.sessions.push(buckets);
      }
      stage='隔离执行';
      const result = await runIsolatedCommand(program, context.command, context.input ?? null, state,
        this.bridge(plugin.bundle, tables, buckets, { account: context.account, device: context.device, db, depth: context.depth ?? 0, objects:{...objects,writable} }),
        { network: Boolean(plugin.bundle.server?.network?.length || buckets) });
      stage='结果校验与持久化';
      if (result.state !== undefined) {
        if (!context.account || !declared.mutates || !plugin.bundle.storage?.kv) throw Error('plugin_invalid');
        const encoded = JSON.stringify(result.state);
        const bytes = Buffer.byteLength(encoded, 'utf8');
        if (bytes > 65536) throw Error('plugin_response');
        await db.execute("INSERT INTO plugin_storage (plugin_id,account_id,state,bytes,revision,updated_at) VALUES (?,UUID_TO_BIN(?),?,?,1,?)"
          + ' ON DUPLICATE KEY UPDATE state=VALUES(state),bytes=VALUES(bytes),revision=revision+1,updated_at=VALUES(updated_at)',
          [context.pluginId, context.account, encoded, bytes, Date.now()]);
      }
      const output = JSON.stringify(result.output ?? null);
      if (!output || output.length > 16384) throw Error('plugin_response');
      if (declared.mutates) {
        const actor = context.account ? 'UUID_TO_BIN(?)' : 'NULL';
        await db.execute('INSERT INTO audit_outbox (event_id,request_id,actor_id,action,target_type,target_id,outcome,metadata,occurred_at)'
          + ' VALUES (UUID_TO_BIN(?),UUID_TO_BIN(?),' + actor + ",'plugin.access','plugin',NULL,?,?,NOW(3))",
          [randomUUID(), requestId, ...(context.account ? [context.account] : []), 'success',
            JSON.stringify({ plugin: context.pluginId, operation: origin, device: context.device ?? '' })]);
      }
      if (own) {
        if(schedule){
          // A locking read observes a concurrent disable even under repeatable read.
          const latest=(await this.read(db,true)).items.find(i=>i.bundle.id===context.pluginId);
          if(schedule.signal?.aborted||!latest?.enabled||latest.policy==='forbidden'||
            latest.bundle.version!==schedule.version||latest.packageHash!==plugin.packageHash)throw Error('plugin_disabled');
        }
        stage='提交';
        committing=true;
        await db.commit();
        await Promise.all(objects.sessions.map(session=>session.finish(true)));
      }
      const messages=plugin.bundle.server?.journal?.success;
      if(messages&&Object.hasOwn(messages,context.command))
        result.logs.push({level:'info',message:messages[context.command]!});
      // Nested records live in the parent's transaction and disappear on rollback.
      result.logs.push({level:'info',message:line(own?'已提交':'执行完成')});
      await this.writeHookLogs(db,context.pluginId,result.logs);
      return { output: result.output ?? null };
    } catch (error) {
      if (own) await db.rollback();
      if (own && !committing) await Promise.all(objects.sessions.map(session=>session.finish(false)));
      if(known&&framesOf(error).length){
        // An RPC failure must retain its provider once the outer transaction rolls back.
        if(!own)objects.origin.fault??={plugin:context.pluginId,version};
        else await this.reportFault(objects.origin.fault?.plugin??context.pluginId,objects.origin.fault?.version??version,error,requestId,db);
      }
      if (own && known) await this.writeHookLogs(db,context.pluginId,[
        {level:committing?'error':'warning',message:line(stage+'未完成 · '+failure(error))},
      ]);
      throw error;
    } finally {
      let release=own;
      if(held&&schedule){
        try{await db.execute('SELECT RELEASE_LOCK(?)',[schedule.key]);}
        catch{db.destroy();release=false;}
      }
      if(release)db.release();
    }
  }

  /** Runs one declared background task without account context; only global tables are reachable. */
  async runTask(pluginId: string, taskName: string, scheduledAt: number,signal?:AbortSignal): Promise<unknown> {
    const { items } = await this.read();
    const plugin = items.find(item => item.bundle.id === pluginId);
    const task = plugin?.bundle.server?.tasks?.find(item => item.name === taskName);
    if (!plugin?.enabled || plugin.policy === 'forbidden' || !task) throw Error('plugin_disabled');
    const key='cc.task.'+(await digest([pluginId,taskName])).slice(0,48);
    const schedule={name:taskName,key,version:plugin.bundle.version,every:task.every,signal};
    const { output } = await this.executeCommand({ schedule,pluginId, command: task.command, input: { task: task.name, scheduledAt },
      account: null, device: null, operation: 'task:' + task.name });
    return output;
  }

  /** Serves one declared HTTP route and returns null when the plugin or route is unavailable. */
  async serveRoute(pluginId: string, method: string, routePath: string, request: { query: unknown; body: unknown },
    claims: { account: string; device: string } | null, allowed: (subject: string) => Promise<boolean>): Promise<PluginHttpResponse | null> {
    const { items } = await this.read();
    const plugin = items.find(item => item.bundle.id === pluginId);
    if (!plugin?.enabled || plugin.policy === 'forbidden') return null;
    const route = findPluginRoute(plugin.bundle, method, routePath);
    if (!route) return null;
    if (route.auth === 'account' && !claims) {
      this.noteHookFailure(pluginId,'http.auth','插件 HTTP 路由需要登录','warning');
      throw Error('auth_required');
    }
    const subject = route.auth === 'account' && claims ? claims.account : 'public:' + pluginId;
    if (!(await allowed(subject))) {
      this.noteHookFailure(pluginId,'http.limit','插件 HTTP 路由触发限流','warning');
      throw Error('rate_limited');
    }
    const { output } = await this.executeCommand({ pluginId, command: route.command,
      input: { method, path: routePath, query: request.query ?? {}, body: request.body ?? null },
      account: route.auth === 'account' && claims ? claims.account : null,
      device: route.auth === 'account' && claims ? claims.device : null,
      operation: 'http:' + method + ':' + routePath });
    try { return validatePluginHttpResponse(output); }
    catch(error){this.noteHookFailure(pluginId,'http.output','插件 HTTP 响应校验失败');throw error;}
  }
}
