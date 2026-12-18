/*
 * The admin process owns the registry transaction. The chat process consumes
 * immutable snapshots and publishes only public declarations. No chat imports here.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { applyChange, digest, initialRegistry, resolveGraph,
  type Bundle, type Catalog, type PluginLog, type Registry, type Change, type Installation } from '../../../plugin-loader/registry.ts';
import type { AuditStorePort } from '../admin/audit-store.ts';
import { log } from '../log.ts';
import { PluginPackageStore, loadDistribution, loadInstalled, packageDigest } from './store.ts';
import { pluginStorageStatus } from './storage-status.ts';

const pending = new WeakSet<Pool>();

/** Removes executable programs from the registry row; full bytes live in the package store. */
function storedBundle(bundle: Bundle): unknown {
  const copy = JSON.parse(JSON.stringify(bundle)) as Bundle;
  if (copy.client) delete copy.client.program;
  if (copy.server) delete copy.server.program;
  return copy;
}

/** Bounded extension log shared by the chat and administration processes. */
export class PluginLogStore {
  readonly db: Pool;
  private writes = 0;

  constructor(db: Pool) { this.db = db; }

  async write(entry: PluginLog, executor: Pool | PoolConnection = this.db) {
    const clean = (value: string, limit: number) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, limit);
    await executor.execute('INSERT INTO plugin_logs (id,occurred_at,level,source,message) VALUES (UUID_TO_BIN(?),?,?,?,?)',
      [randomUUID(), entry.at, entry.level, clean(entry.source, 80), clean(entry.message, 300)]);
    if (++this.writes % 25) return;
    await executor.execute('DELETE FROM plugin_logs WHERE occurred_at < ?', [Date.now() - 14 * 24 * 60 * 60 * 1000]);
    await executor.execute('DELETE FROM plugin_logs WHERE occurred_at < COALESCE((SELECT cutoff FROM (SELECT occurred_at AS cutoff FROM plugin_logs ORDER BY occurred_at DESC LIMIT 1 OFFSET 1999) kept), 0)');
  }

  async recent(limit: number): Promise<PluginLog[]> {
    const size = Math.max(1, Math.min(500, Math.trunc(limit)));
    const [rows] = await this.db.execute('SELECT occurred_at,level,source,message FROM plugin_logs ORDER BY occurred_at DESC, id DESC LIMIT ?', [size]);
    return (rows as { occurred_at: number | string; level: PluginLog['level']; source: string; message: string }[])
      .map(row => ({ at: Number(row.occurred_at), level: row.level, source: row.source, message: row.message })).reverse();
  }
}

// The pool is marked only when the startup plan proves all extension tables absent
export function readableBy(pool: Pool, viewer: 'viewer.account_id'|'me.account_id'|'u.account_id'|'member.account_id', quote = false) {
  if (pending.has(pool)) return '';
  return ' AND NOT EXISTS (SELECT 1 FROM plugin_guards pg WHERE pg.account_id=' + viewer
    + ' AND pg.conversation_id=m.conversation_id AND pg.seq=' + (quote ? 'm.reply_seq' : 'm.seq') + ')';
}

export class PluginRegistry {
  readonly db: Pool;
  readonly logs: PluginLogStore;
  readonly store: PluginPackageStore;
  private readonly shipped = loadDistribution();
  ready = true;

  constructor(db: Pool, store = new PluginPackageStore()) { this.db = db; this.logs = new PluginLogStore(db); this.store = store; }

  /** Writes a fixed, secret-free lifecycle line to the terminal and the shared plugin log. */
  async note(source: string, message: string, level: PluginLog['level'] = 'info'): Promise<void> {
    log('plugins', message, { source });
    try { await this.logs.write({ at: Date.now(), level, source, message }); }
    catch { /* The table may be pending migration; terminal logging still works. */ }
  }

  async recentLogs(limit = 200): Promise<PluginLog[]> {
    try { return await this.logs.recent(limit); } catch { return []; }
  }

  setReady(ready: boolean) {
    this.ready = ready;
    if (ready) pending.delete(this.db);
    else pending.add(this.db);
  }

  async read(db: Pool | PoolConnection = this.db, lock = false): Promise<Registry> {
    if (!this.ready) return initialRegistry(this.shipped);
    const [rows] = await db.query('SELECT revision,catalog FROM plugin_registry WHERE slot=1' + (lock ? ' FOR UPDATE' : ''));
    const row = (rows as { revision: number; catalog: Installation[] | string }[])[0];
    if (!row) return initialRegistry(this.shipped);
    const saved: Installation[] = typeof row.catalog === 'string' ? JSON.parse(row.catalog) : row.catalog;
    const items: Installation[] = [];
    for (const item of saved) {
      if (this.shipped.some(b=>b.id===item.bundle.id) || item.preinstalled) continue;
      items.push({ ...item, bundle:loadInstalled(item,this.store),
        ...(item.previous ? {previous:loadInstalled(item,this.store,true)} : {}) });
    }
    for (const fallback of initialRegistry(this.shipped).items) {
      const previous = saved.find(i => i.bundle.id === fallback.bundle.id);
      if (!previous) { items.push(fallback); continue; }
      items.push({ ...fallback, enabled:previous.enabled, policy:previous.policy, reason:previous.reason });
    }
    resolveGraph(items.filter(i => i.enabled).map(i => i.bundle));
    return { revision: Number(row.revision), items };
  }

  async publicCatalog(): Promise<Catalog> {
    const registry = await this.read();
    const visible = registry.items.filter(i => i.enabled || i.preinstalled);
    const status = this.ready ? await pluginStorageStatus(this.db, visible.map(i => i.bundle)) : new Map<string, { ready: boolean; missingTables: string[]; pendingFields: number }>();
    const items = await Promise.all(visible.map(async i => {
      const { server, ...bundle } = i.bundle;
      const current = status.get(i.bundle.id);
      const absent = current?.missingTables ?? [];
      return { bundle, preinstalled:Boolean(i.preinstalled), enabled: this.ready && i.enabled, policy: i.policy, reason: i.reason,
        digest: await digest(bundle), hasServer: Boolean(server), commands: server?.commands ?? [],
        storageReady: this.ready && (current?.ready ?? true), missingTables: absent, pendingFields: current?.pendingFields ?? 0 };
    }));
    return { ready: this.ready, revision: registry.revision, items };
  }

  async change(change: Change, actor: string, audit: AuditStorePort) {
    if (!this.ready) throw Error('plugin_pending');
    const db = await this.db.getConnection();
    let locked=false;
    try {
      // DDL implicitly commits, so coordinate registry changes with the same connection lock.
      const [rows]=await db.query('SELECT GET_LOCK(?, 5) AS acquired',['closechat:plugin-schema']);
      locked=(rows as {acquired:number}[])[0]?.acquired===1;
      if(!locked)throw Error('plugin_schema_busy');
      await db.beginTransaction();
      await db.execute("INSERT IGNORE INTO plugin_registry (slot,revision,catalog) VALUES (1,0,JSON_ARRAY())");
      const current = await this.read(db, true);
      const next = applyChange(current, change, this.shipped);
      for (const item of next.items) {
        if (item.preinstalled) continue;
        this.store.write(item.bundle);
        if (item.previous) this.store.write(item.previous);
      }
      const persisted = next.items.map(item => ({ ...item, bundle: storedBundle(item.bundle), packageHash:packageDigest(item.bundle),
        ...(item.previous ? { previous: storedBundle(item.previous), previousHash:packageDigest(item.previous) } : {}) }));
      await db.execute('UPDATE plugin_registry SET revision=?,catalog=? WHERE slot=1', [next.revision,JSON.stringify(persisted)]);
      await audit.append({ actorId: actor, requestId: randomUUID(), action: 'plugin.change', targetType: 'plugin',
        targetId: null, outcome: 'success', occurredAt: Date.now(), metadata: {
          plugin: change.id, operation: change.action, revision: String(next.revision),
          from: current.items.find(i => i.bundle.id === change.id)?.bundle.version ?? '',
          to: next.items.find(i => i.bundle.id === change.id)?.bundle.version ?? '',
          policy: change.policy, enabled: String(change.enabled),
        } }, db);
      await db.commit();
      const verb = { install: '安装', configure: '配置', remove: '移除', rollback: '回滚' }[change.action];
      await this.note(change.id, '插件目录已' + verb + '，修订号 ' + next.revision);
      if (!this.shipped.some(b=>b.id===change.id)) {
        const active = next.items.find(item => item.bundle.id === change.id);
        const keep = active ? [active.bundle.version, ...(active.previous ? [active.previous.version] : [])] : [];
        try { this.store.prune(change.id, keep); }
        catch { await this.note(change.id, '旧插件包清理失败', 'warning'); }
      }
      return next;
    } catch (error) {
      await db.rollback();
      await this.note(change.id, '插件目录变更未生效', 'warning');
      throw error;
    } finally {
      try { if(locked)await db.query('SELECT RELEASE_LOCK(?)',['closechat:plugin-schema']); }
      finally { db.release(); }
    }
  }
}
