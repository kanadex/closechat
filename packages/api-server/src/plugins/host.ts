/*
 * Chat-side plugin host. It owns the generic registry lifecycle, the bounded
 * QuickJS command bridge, send hooks, guard lookup and message projection. The
 * package registry is the sole authority for active program identities.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { messageContent, type StoredMessage } from '@closechat/shared/chat-store';
import type { MessageContent } from '@closechat/shared/protocol';
import { placedImages } from '@closechat/shared/protocol';
import { invokeHostedCommand, invokeHostedHook, validateMessage } from '../../../plugin-loader/isolate.ts';
import type { HostCall } from '../../../plugin-loader/isolate.ts';
import { ProtectionService, inspectMessage, type MessageCodec } from './protection.ts';
import type { PluginHttpResponse, VeilResult } from '@closechat/shared/plugins';
import { compatibility, findPluginRoute, validatePluginHttpResponse, type Bundle } from '../../../plugin-loader/registry.ts';
import { PluginRegistry } from './loader.ts';
import { PluginTables } from './tables.ts';
import { fetchPluginResource } from './network.ts';
import { pluginStorageStatus } from './storage-status.ts';

type CommandContext = {
  pluginId: string; command: string; input: unknown; account: string | null; device: string | null;
  operation: string; note?: string; db?: PoolConnection; depth?: number;
};

export class PluginHost extends PluginRegistry {
  readonly codec: MessageCodec;
  private readonly protection=new ProtectionService();
  private readonly failureNoted = new Map<string, number>();

  constructor(db: Pool, codec: MessageCodec, store?:import('./store.ts').PluginPackageStore) {
    super(db,store);
    this.codec = codec;
  }

  private async writeHookLogs(db: PoolConnection, pluginId: string, logs: readonly { level: 'info'|'warning'|'error'; message: string }[]) {
    for (const entry of logs) {
      try { await this.logs.write({ at: Date.now(), level: entry.level, source: pluginId, message: entry.message }, db); }
      catch { /* The shared log table may be pending while message delivery still works. */ }
    }
  }

  private noteHookFailure(pluginId: string, hook: string, message: string) {
    const key = pluginId + ':' + hook;
    const now = Date.now();
    if ((this.failureNoted.get(key) ?? 0) > now) return;
    this.failureNoted.set(key, now + 60_000);
    void this.note(pluginId, message, 'error');
  }

  /** Runs enabled send hooks in registry order before the message is sealed and inserted. */
  async beforeSend(db: PoolConnection, id: string, sender: string, content: MessageContent): Promise<MessageContent> {
    if (!this.ready || content.system) return content;
    const { items } = await this.read(db);
    for (const { enabled, bundle } of items) {
      if (!enabled || !bundle.server?.program || !bundle.server.hooks?.includes('message.beforeSend')) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      const facts = { text: content.text, images: placedImages(content).length,
        forwarded: Boolean(content.forward_source || content.forward_group), conversation: id, sender };
      try {
        const tables = new PluginTables(db, bundle, sender, false);
        const outcome = await invokeHostedHook(bundle.server.program, 'message.beforeSend', facts,
          call => tables.execute(call.method, call.args));
        await this.writeHookLogs(db, bundle.id, outcome.logs);
        if (outcome.result?.allow === false) throw Error('plugin_limit');
        if (outcome.result?.text !== undefined) content = { ...content, text: outcome.result.text };
      } catch (error) {
        if (!(error instanceof Error && error.message === 'plugin_limit')) {
          this.noteHookFailure(bundle.id, 'beforeSend', '消息发送前钩子运行失败');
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
    for (const { enabled, bundle } of items) {
      if (!enabled || !bundle.server?.program || !bundle.server.hooks?.includes('message.afterSend')) continue;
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
      } catch {
        await db.query('ROLLBACK TO SAVEPOINT closechat_after_send');
        await db.query('RELEASE SAVEPOINT closechat_after_send');
        this.noteHookFailure(bundle.id, 'afterSend', '消息发送后钩子运行失败');
      }
    }
  }

  async onInsert(db: PoolConnection, id: string, seq: number, sender: string, content: MessageContent) {
    if (!this.ready || content.system) return;
    const { items } = await this.read(db);
    for (const { enabled, bundle } of items) {
      if (!enabled) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      if (bundle.server?.program && !bundle.server.guard) {
        const facts = { length: Array.from(content.text).length, images: placedImages(content).length,
          forwarded: Boolean(content.forward_source || content.forward_group) };
        let accepted;
        try { accepted = await validateMessage(bundle, facts); }
        catch {
          this.noteHookFailure(bundle.id, 'validate', '消息校验入口运行失败');
          throw Error('plugin_limit');
        }
        if (!accepted) throw Error('plugin_limit');
      }
      if (bundle.server?.maxLength && content.text.length > bundle.server.maxLength) throw Error('plugin_limit');
    }
    for (const {enabled,bundle} of items) {
      if (!enabled || !bundle.server?.guard) continue;
      if (!(await this.storageReady(bundle, db))) continue;
      await inspectMessage(db,this.codec,bundle,id,seq,sender,content.text);
    }
    await this.afterSend(db, id, seq, sender, content);
  }

  async blocked(db: Pool | PoolConnection, owner: string, id: string, seqs: number[]) {
    if (!this.ready || !seqs.length) return false;
    const [rows] = await db.execute('SELECT 1 FROM plugin_guards WHERE account_id=UUID_TO_BIN(?) AND conversation_id=UUID_TO_BIN(?) AND seq IN ('
      + seqs.map(() => '?').join(',') + ') LIMIT 1', [owner, id, ...seqs]);
    return Boolean((rows as unknown[]).length);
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
    const guards = new Map<string, Set<string>>();
    for (const row of rows as { id: string; seq: number; plugin_id: string }[]) {
      const key = row.id.toLowerCase() + ':' + row.seq;
      const set = guards.get(row.plugin_id) ?? new Set<string>();
      set.add(key);
      guards.set(row.plugin_id, set);
    }
    return messages.map(message => {
      const content = messageContent(message);
      if (content.is_recalled || content.system) return content;
      const prefix = message.conversation_id.toLowerCase()+':';
      let hideReply=false;
      for (const [pluginId, guarded] of guards) {
        if (guarded.has(prefix+message.seq)) return { text:'消息已上锁', protected_by:pluginId };
        if (content.reply_to && guarded.has(prefix+content.reply_to.reply_to_msg_id)) hideReply=true;
      }
      if (!hideReply) return content;
      const {reply_to,...visible}=content;
      return visible;
    });
  }

  async command(account:string,device:string,input:unknown,origin:string,pluginId:string):Promise<VeilResult> {
    if (!this.ready) throw Error('plugin_pending');
    const result=await this.protection.run(this.db,this.codec,async db=>{
      const {items}=await this.read(db);
      const item=items.find(entry=>entry.bundle.id===pluginId);
      if(!item?.enabled || item.policy==='forbidden')throw Error('plugin_disabled');
      if(!(await this.storageReady(item.bundle,db)))throw Error('plugin_storage_missing');
      return item.bundle;
    },account,device,input,origin);
    if(result.changes)await this.note(pluginId,'历史消息扫描完成，上锁 '+result.locked+' 条');
    return result;
  }

  /** A plugin whose declared tables are not created yet is never loaded or invoked. */
  private async storageReady(bundle: Bundle, db: Pool | PoolConnection = this.db): Promise<boolean> {
    if (!bundle.storage?.tables?.length) return true;
    try { return (await pluginStorageStatus(db, [bundle])).get(bundle.id)?.ready !== false; }
    catch { return false; }
  }

  private bridge(bundle: Bundle, tables: PluginTables, context?: { account: string | null; device: string | null; db: PoolConnection; depth: number }) {
    return async (call: HostCall): Promise<unknown> => {
      if (call.method === 'network.fetch') return fetchPluginResource(bundle, call.args);
      if (call.method === 'rpc.call') {
        if (!context) throw Error('plugin_invalid');
        return this.callService(bundle, call.args, context);
      }
      return tables.execute(call.method, call.args);
    };
  }

  /** Calls a service declared by another enabled plugin inside the caller's transaction. */
  private async callService(caller: Bundle, raw: unknown, context: { account: string | null; device: string | null; db: PoolConnection; depth: number }): Promise<unknown> {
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
      db: context.db, depth: context.depth + 1 });
    return output;
  }

  /** Runs a declared server command for an isolated plugin program with account-scoped state. */
  async runCommand(account: string, device: string, pluginId: string, command: string, input: unknown): Promise<unknown> {
    const { output } = await this.executeCommand({ pluginId, command, input, account, device,
      operation: 'command', note: '命令 ' + command + ' 执行完成' });
    return output;
  }

  private async executeCommand(context: CommandContext): Promise<{ output: unknown }> {
    if (!this.ready) throw Error('plugin_pending');
    const inputText = JSON.stringify(context.input ?? null);
    if (!inputText || inputText.length > 8192) throw Error('plugin_input');
    const own = !context.db;
    const db = context.db ?? await this.db.getConnection();
    try {
      if (own) await db.beginTransaction();
      const { items } = await this.read(db);
      const plugin = items.find(item => item.bundle.id === context.pluginId);
      if (!plugin?.enabled || plugin.policy === 'forbidden') throw Error('plugin_disabled');
      const declared = plugin.bundle.server?.commands?.find(item => item.name === context.command);
      const program = plugin.bundle.server?.program;
      if (!declared || !program) throw Error('plugin_invalid');
      if (!(await this.storageReady(plugin.bundle, db))) throw Error('plugin_storage_missing');
      let state: unknown = null;
      if (context.account && plugin.bundle.storage?.kv) {
        const [rows] = await db.execute('SELECT state FROM plugin_storage WHERE plugin_id=? AND account_id=UUID_TO_BIN(?) FOR UPDATE', [context.pluginId, context.account]);
        const stored = (rows as Array<{ state: Buffer }>)[0]?.state;
        if (stored) state = JSON.parse(stored.toString('utf8'));
      }
      const tables = new PluginTables(db, plugin.bundle, context.account, Boolean(declared.mutates));
      const result = await invokeHostedCommand(program, context.command, context.input ?? null, state,
        this.bridge(plugin.bundle, tables, { account: context.account, device: context.device, db, depth: context.depth ?? 0 }),
        { network: Boolean(plugin.bundle.server?.network?.length) });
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
          [randomUUID(), randomUUID(), ...(context.account ? [context.account] : []), 'success',
            JSON.stringify({ plugin: context.pluginId, operation: context.operation, device: context.device ?? '' })]);
      }
      if (own) await db.commit();
      for (const entry of result.logs) {
        try { await this.logs.write({ at: Date.now(), level: entry.level, source: context.pluginId, message: entry.message }, db); } catch { /* Logs may be unavailable during schema upgrade. */ }
      }
      if (declared.mutates && context.note) {
        try { await this.logs.write({ at: Date.now(), level: 'info', source: context.pluginId, message: context.note }, db); } catch { /* Logs may be unavailable during schema upgrade. */ }
      }
      return { output: result.output ?? null };
    } catch (error) {
      if (own) await db.rollback();
      throw error;
    } finally { if (own) db.release(); }
  }

  /** Runs one declared background task without account context; only global tables are reachable. */
  async runTask(pluginId: string, taskName: string, scheduledAt: number): Promise<unknown> {
    const { items } = await this.read();
    const plugin = items.find(item => item.bundle.id === pluginId);
    const task = plugin?.bundle.server?.tasks?.find(item => item.name === taskName);
    if (!plugin?.enabled || plugin.policy === 'forbidden' || !task) throw Error('plugin_disabled');
    const { output } = await this.executeCommand({ pluginId, command: task.command, input: { task: task.name, scheduledAt },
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
    if (route.auth === 'account' && !claims) throw Error('auth_required');
    const subject = route.auth === 'account' && claims ? claims.account : 'public:' + pluginId;
    if (!(await allowed(subject))) throw Error('rate_limited');
    const { output } = await this.executeCommand({ pluginId, command: route.command,
      input: { method, path: routePath, query: request.query ?? {}, body: request.body ?? null },
      account: route.auth === 'account' && claims ? claims.account : null,
      device: route.auth === 'account' && claims ? claims.device : null,
      operation: 'http:' + method + ':' + routePath });
    return validatePluginHttpResponse(output);
  }
}
