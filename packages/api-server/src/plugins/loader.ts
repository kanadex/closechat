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
import { publishCatalog } from '../../../plugin-loader/catalog.ts';
import type { PluginProfile, PluginResource } from '@closechat/shared/plugins';
import { pluginStorageStatus } from './storage-status.ts';
import type { Redis } from 'ioredis';

// Cross-process invalidation only. A publisher cannot grant permissions or supply a catalog.
export function catalogBus(redis:Redis,prefix:string) {
  const channel=prefix+'plugins.changed';
  let subscriber:Redis|undefined;
  return {
    async notify(){
      if(redis.status!=='ready')throw Error('plugin_notify_unavailable');
      await redis.publish(channel,'invalidate');
    },
    async start(refresh:()=>void){
      const client=subscriber=redis.duplicate({lazyConnect:true,autoResubscribe:false});
      client.on('error',()=>{/* A reconnect always reconciles with SQL. */});
      client.on('message',(name,value)=>{if(name===channel&&value==='invalidate')refresh();});
      client.on('ready',()=>{void client.subscribe(channel).then(refresh).catch(()=>client.disconnect(true));});
      await client.connect();
    },
    close(){subscriber?.disconnect();}
  };
}

const pending = new WeakSet<Pool>();

/** Removes executable programs from the registry row; full bytes live in the package store. */
function storedBundle(bundle: Bundle): unknown {
  const copy = JSON.parse(JSON.stringify(bundle)) as Bundle;
  if(copy.client){delete copy.client.program;delete copy.client.debugMap;}
  if(copy.server){delete copy.server.program;delete copy.server.debugMap;}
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
export function readableBy(pool: Pool, viewer: 'viewer.account_id'|'me.account_id'|'u.account_id'|'member.account_id') {
  if (pending.has(pool)) return '';
  return ' AND NOT EXISTS (SELECT 1 FROM plugin_guards pg WHERE pg.account_id=' + viewer
    + ' AND pg.conversation_id=m.conversation_id AND pg.seq=m.seq)';
}

export function replyGuard(viewer: 'me.account_id' | 'cm.account_id', pool?: Pool) {
  if (pool && pending.has(pool)) return 'NULL';
  return '(SELECT MIN(pg.plugin_id) FROM plugin_guards pg WHERE pg.account_id=' + viewer
    + ' AND pg.conversation_id=m.conversation_id AND pg.seq=m.reply_seq)';
}

export class PluginRegistry {
  readonly db: Pool;
  readonly logs: PluginLogStore;
  readonly store: PluginPackageStore;
  protected readonly shipped = loadDistribution();
  ready = true;

  private readonly committed:(()=>Promise<void>)|undefined;
  constructor(db: Pool, store = new PluginPackageStore(), committed?:()=>Promise<void>) { this.committed=committed;this.db = db; this.logs = new PluginLogStore(db); this.store = store; }

  /** Writes a fixed, secret-free lifecycle line to the terminal and the shared plugin log. */
  async note(source: string, message: string, level: PluginLog['level'] = 'info', executor: Pool | PoolConnection = this.db): Promise<void> {
    message=message.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,' ').slice(0,300);
    log('plugins', message, { source, level });
    try { await this.logs.write({ at: Date.now(), level, source, message }, executor); }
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

  async read(db: Pool | PoolConnection = this.db, lock = false, administrative=false): Promise<Registry> {
    if (!this.ready) return initialRegistry(this.shipped);
    const [rows] = await db.query('SELECT revision,catalog FROM plugin_registry WHERE slot=1' + (lock ? ' FOR UPDATE' : ''));
    const row = (rows as { revision: number; catalog: Installation[] | string }[])[0];
    if (!row) return initialRegistry(this.shipped);
    const saved: Installation[] = typeof row.catalog === 'string' ? JSON.parse(row.catalog) : row.catalog;
    const items: Installation[] = [];
    for (const item of saved) {
      if (this.shipped.some(b=>b.id===item.bundle.id) || item.preinstalled) continue;
      const bundle=loadInstalled(item,this.store);
      // Quarantine revoked programs on the execution path. Keep the administrative
      // snapshot editable so an operator can remove or replace a revoked package.
      let denied=false;
      if(!administrative)try{this.store.verifyRelease(bundle);}catch{denied=true;}
      items.push({ ...item,bundle,...(denied?{policy:'forbidden' as const,reason:'发布签名未通过或已撤销'}:{}),
        ...(item.previous ? {previous:loadInstalled(item,this.store,true)} : {}) });
    }
    for (const fallback of initialRegistry(this.shipped).items) {
      const previous = saved.find(i => i.bundle.id === fallback.bundle.id);
      if (!previous) { items.push(fallback); continue; }
      items.push({ ...fallback, enabled:previous.enabled, policy:previous.policy, reason:previous.reason,...(previous.distribution?{distribution:previous.distribution}:{}) });
    }
    resolveGraph(items.filter(i => i.enabled).map(i => i.bundle));
    return { revision: Number(row.revision), items };
  }

  async publicCatalog(): Promise<Catalog> {
    const registry = await this.read();
    const visible = registry.items.filter(i => i.enabled || i.preinstalled);
    const status = this.ready ? await pluginStorageStatus(this.db, visible.map(i => i.bundle)) : new Map<string, { ready: boolean; missingTables: string[]; pendingFields: number }>();
    const items = await Promise.all(visible.map(async i => {
      const { server, administration,release, ...bundle } = i.bundle;
      const current = status.get(i.bundle.id);
      const absent = current?.missingTables ?? [];
      return { bundle,...(i.distribution?{distribution:i.distribution}:{}), preinstalled:Boolean(i.preinstalled), enabled: this.ready && i.enabled, policy: i.policy, reason: i.reason,
        digest: await digest(bundle), hasServer: Boolean(server), commands: server?.commands ?? [],
        storageReady: this.ready && (current?.ready ?? true), missingTables: absent, pendingFields: current?.pendingFields ?? 0 };
    }));
    return { ready: this.ready, revision: registry.revision, items };
  }

  async clientCatalog(profile?:PluginProfile,resource?:PluginResource) {
    const source=await this.publicCatalog();
    if(!profile?.features.includes('diagnostics.ts.v1')){
      for(const item of source.items){
        if(!item.bundle.client?.debugMap)continue;
        const {debugMap,...client}=item.bundle.client;
        item.bundle={...item.bundle,client};
        item.digest=await digest(item.bundle);
      }
    }
    const index=await publishCatalog(source,profile);
    if(!resource)return index;
    const found=index.items.find(i=>i.bundle.id===resource.id);
    if(!profile||index.revision!==resource.revision||found?.asset!==resource.digest)throw Error('plugin_stale');
    return source.items.find(i=>i.bundle.id===resource.id)!.bundle;
  }

  notifyChange(){
    void this.committed?.().catch(()=>this.note('host','插件目录通知失败，等待修订号核对','warning'));
  }

  async change(change: Change, actor: string, audit: AuditStorePort, requestId:string=randomUUID(),review?:{digest:unknown}) {
    if (!this.ready) throw Error('plugin_pending');
    const db = await this.db.getConnection();
    let locked=false;
    const started=performance.now();
    const suffix=()=>' · '+Math.round(performance.now()-started)+' ms · #'+requestId.slice(0,12);
    try {
      // DDL implicitly commits, so coordinate registry changes with the same connection lock.
      const [rows]=await db.query('SELECT GET_LOCK(?, 5) AS acquired',['closechat:plugin-schema']);
      locked=(rows as {acquired:number}[])[0]?.acquired===1;
      if(!locked)throw Error('plugin_schema_busy');
      await db.beginTransaction();
      await db.execute("INSERT IGNORE INTO plugin_registry (slot,revision,catalog) VALUES (1,0,JSON_ARRAY())");
      const current = await this.read(db, true,true);
      const next = applyChange(current, change, this.shipped);
      const candidate=next.items.find(i=>i.bundle.id===change.id);
      const old=current.items.find(i=>i.bundle.id===change.id);
      // The management HTTP boundary always passes a review envelope. Check
      // its target under the registry lock, including rollback and re-enable.
      const reviewing=candidate&&(change.action!=='configure'||(!old?.enabled&&candidate.enabled));
      if(review&&reviewing&&candidate&&review.digest!==packageDigest(candidate.bundle))throw Error('plugin_review');
      if(candidate&&!candidate.preinstalled){
        if(old?.bundle.release&&!candidate.bundle.release)throw Error('plugin_untrusted');
        this.store.verifyRelease(candidate.bundle);
      }
      for (const item of next.items) {
        if (item.preinstalled) continue;
        // Check the bytes read by the runtime before advancing the durable
        // revision. Failed installations leave the previous SQL pointer intact.
        for(const release of [item.bundle,item.previous]){
          if(!release)continue;
          this.store.write(release);
          if(packageDigest(this.store.read(release.id,release.version))!==packageDigest(release))
            throw Error('plugin_store');
        }
      }
      const persisted = next.items.map(item => ({ ...item, bundle: storedBundle(item.bundle), packageHash:packageDigest(item.bundle),
        ...(item.previous ? { previous: storedBundle(item.previous), previousHash:packageDigest(item.previous) } : {}) }));
      await db.execute('UPDATE plugin_registry SET revision=?,catalog=? WHERE slot=1', [next.revision,JSON.stringify(persisted)]);
      await audit.append({ actorId: actor, requestId, action: 'plugin.change', targetType: 'plugin',
        targetId: null, outcome: 'success', occurredAt: Date.now(), metadata: {
          plugin: change.id, operation: change.action, revision: String(next.revision),
          from: current.items.find(i => i.bundle.id === change.id)?.bundle.version ?? '',
          to: next.items.find(i => i.bundle.id === change.id)?.bundle.version ?? '',
          policy: change.policy, enabled: String(change.enabled),
          before_sha256:old?packageDigest(old.bundle):'',
          after_sha256:candidate?packageDigest(candidate.bundle):'',
          signer:candidate?.bundle.release?.key??'',
          review:review&&reviewing?'confirmed':'',
          added:candidate?.bundle.permissions.filter(k=>!old?.bundle.permissions.includes(k)).join(',')??'',
          prompt:String(candidate?.distribution?.prompt??0),
        } }, db);
      await db.commit();
      // Never turn a committed change into a failed write if the notification bus is offline.
      this.notifyChange();
      const verb = { install: '安装', configure: '配置', remove: '移除', rollback: '回滚' }[change.action];
      await this.note(change.id, '插件目录已' + verb + '，修订号 ' + next.revision+suffix(),'info',db);
      if (!this.shipped.some(b=>b.id===change.id)) {
        const active = next.items.find(item => item.bundle.id === change.id);
        const keep = active ? [active.bundle.version, ...(active.previous ? [active.previous.version] : [])] : [];
        try { this.store.prune(change.id, keep); }
        catch { await this.note(change.id, '旧插件包清理失败', 'warning',db); }
      }
      return next;
    } catch (error) {
      await db.rollback();
      await this.note(change.id, '插件目录变更未生效 · '+change.action+suffix(), 'warning',db);
      throw error;
    } finally {
      try { if(locked)await db.query('SELECT RELEASE_LOCK(?)',['closechat:plugin-schema']); }
      finally { db.release(); }
    }
  }
}
