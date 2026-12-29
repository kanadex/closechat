/* 图片信封、设备历史封包与账号表情目录共享本机作用域和清理队列。
 * 媒体必须重新取票，历史必须经服务器确认当前投影。目录不保存下载票据。 */
import { MAX_PACK_OBJECT_BYTES, MAX_PACK_OBJECTS, type StickerList } from '@closechat/shared/protocol';
import type { HistoryMessage } from './api.ts';
type MediaVariant = 'preview' | 'original';

export interface MediaCacheLimits {
  maxBytes: number;
  maxEntries: number;
}

export interface MediaCacheMeta {
  gifTag?: string;
  contentTag?: string;
  source: string;
  key: string;
  scope: string;
  mediaId: string;
  variant: MediaVariant;
  digest: string;
  bytes: number;
  storedBytes: number;
  createdAt: number;
  lastAccessed: number;
}

export interface MediaCacheEntry {
  mediaId: string;
  variant: MediaVariant;
  digest: string;
  bytes: number;
  storedBytes: number;
  createdAt: number;
  lastAccessed: number;
}

export interface MediaCacheInput {
  gifTag?: string;
  contentTag?: string;
  source: string;
  mediaId: string;
  variant: MediaVariant;
  digest: string;
}

interface ImageWrite {
  input: MediaCacheInput;
  blob: Blob;
  signal: AbortSignal | undefined;
  resolve:(stored:boolean)=>void;
}
type WriteGroup = Map<string,ImageWrite>;
type EncryptedEntry = {record:MediaCacheMeta;payload:{iv:Uint8Array;ciphertext:ArrayBuffer};item:ImageWrite};
type CacheHit = { record?:MediaCacheMeta; payload?:EncryptedEntry['payload'] };
type ReadWindow = {
  hits?: Map<string,CacheHit>;
  encryptionKey?:Promise<CryptoKey|null>;
  touches:MediaCacheMeta[];
};
type ReadGroup = Map<string,{ input?:MediaCacheInput; run:(window:ReadWindow)=>Promise<void> }>;

export interface MediaCacheStore {
  readEntries?(scope:string, keys:string[]):Promise<{hits:Map<string,CacheHit>; key:CryptoKey|undefined}>;
  touchEntries?(entries:MediaCacheMeta[]):Promise<void>;
  putEntries?(entries: Pick<EncryptedEntry,'record'|'payload'>[]): Promise<void>;
  database?(): Promise<IDBDatabase>;
  onUpgradeSettled?: () => void;
  installKey?(scope: string, key: CryptoKey): Promise<CryptoKey>;
  getKey(scope: string): Promise<CryptoKey | undefined>;
  putKey(scope: string, key: CryptoKey): Promise<void>;
  getRecord(key: string): Promise<MediaCacheMeta | undefined>;
  listContent?(scope: string, variant: MediaVariant, tag: string): Promise<MediaCacheMeta[]>;
  findEnvelope(scope: string, variant: MediaVariant, digest: string): Promise<MediaCacheMeta | undefined>;
  listOriginals?(scope: string): Promise<MediaCacheMeta[]>;
  putRecord(record: MediaCacheMeta): Promise<void>;
  deleteRecord(key: string): Promise<void>;
  listRecords(scope?: string): Promise<MediaCacheMeta[]>;
  getPayload(key: string): Promise<{ iv: Uint8Array; ciphertext: ArrayBuffer } | undefined>;
  putPayload(key: string, payload: { iv: Uint8Array; ciphertext: ArrayBuffer }): Promise<void>;
  deletePayload(key: string): Promise<void>;
  deleteScope(scope: string): Promise<void>;
  deleteScopesExcept(scope: string): Promise<void>;
  close(): void;
}

export interface MediaCacheStats {
  scope: string | null;
  available: boolean;
  issue?: CacheIssue;
  entries: number;
  bytes: number;
  plaintextBytes: number;
  preview: { entries: number; bytes: number };
  original: { entries: number; bytes: number };
}

export type CacheIssue = 'blocked' | 'permission' | 'newer' | 'unsupported' | 'quota' | 'schema' | 'closed' | 'read';

export function cacheIssue(error: unknown): CacheIssue {
  switch (error instanceof Error || error instanceof DOMException ? error.name : '') {
    case 'CacheBlocked': return 'blocked';
    case 'SecurityError': case 'NotAllowedError': return 'permission';
    case 'VersionError': return 'newer';
    case 'NotSupportedError': return 'unsupported';
    case 'QuotaExceededError': return 'quota';
    case 'NotFoundError': case 'ConstraintError': return 'schema';
    case 'InvalidStateError': case 'TransactionInactiveError': return 'closed';
    default: return 'read';
  }
}

export const mediaCacheLimits: MediaCacheLimits = { maxBytes: 256 * 1024 * 1024, maxEntries: 4096 };
const databaseName = 'closechat-media-cache';
const databaseVersion = 6;
const catalogGroup = 'stickers';
export const historyCacheLimitBytes = 320 * 1024 * 1024;
interface SnapshotMeta {
  key: string; scope: string; group: string; seq: number; tag: string;
  generation: string; bytes: number; used: number;
}

function snapshotAad(row: SnapshotMeta) {
  return new TextEncoder().encode(JSON.stringify(['closechat.snapshot.v1', row.scope, row.group, row.seq, row.generation, row.tag]));
}
export async function cacheSource(conversation:string,seq:number) {
  const bytes=new TextEncoder().encode(conversation.toLowerCase()+':'+seq);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
}

function envelope(bytes:Uint8Array) {
  return bytes.length>29 && bytes[0]===1;
}

export function mediaCacheStorageKey(scope: string, mediaId: string, variant: MediaVariant): string {
  return scope + '\u0000' + mediaId + '\u0000' + variant;
}

export function mediaCacheAad(scope: string, mediaId: string, variant: MediaVariant, digest: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(JSON.stringify(['closechat.media-cache.v1', scope, mediaId, variant, digest])));
}

export function isWebpBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

export function cacheCutoff(now: number, ageMs: number): number {
  return Math.max(0, now - Math.max(0, ageMs));
}

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('media_cache_transaction_aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('media_cache_transaction_failed'));
  });
}

interface SnapshotSize { entries: number; bytes: number }
interface GroupSize extends SnapshotSize { group: string; lastAccessed: number }

function groupRange(scope: string) {
  return IDBKeyRange.bound([scope], [scope, []]);
}

// 键为 JSON 数组。保留完整字段和逗号，确保批量删除不会匹配同前缀的其他作用域。
function deleteSnapshotRange(tx: IDBTransaction, scope: string, group?: string) {
  const prefix = JSON.stringify(group === undefined ? [scope] : [scope, group]).slice(0, -1) + ',';
  const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
  tx.objectStore('snapshots').delete(range);
  tx.objectStore('payloads').delete(range);
}

function visitCursor<C extends IDBCursor>(opening: IDBRequest<C | null>, visit: (cursor: C) => boolean) {
  return new Promise<void>((resolve, reject) => {
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const cursor = opening.result;
      if (!cursor || !visit(cursor)) { resolve(); return; }
      cursor.continue();
    };
  });
}

// 旧库只保存作用域总量。升级事务从原有索引行恢复分组，不打开密文或重新生成密钥。
function rebuildUsage(snapshots: IDBObjectStore, totals: IDBObjectStore) {
  const scopes = new Map<string, Map<string, GroupSize>>();
  totals.clear();
  const scan = snapshots.getAll();
  scan.onsuccess = () => {
    for (const row of scan.result as SnapshotMeta[]) {
      const groups = scopes.get(row.scope) ?? new Map<string, GroupSize>();
      const size = groups.get(row.group) ?? {group: row.group, bytes: 0, entries: 0, lastAccessed: 0};
      size.bytes += row.bytes;
      size.entries++;
      size.lastAccessed = Math.max(size.lastAccessed, row.used);
      groups.set(row.group, size);
      scopes.set(row.scope, groups);
    }
    for (const [scope, groups] of scopes) {
      const total = {bytes: 0, entries: 0};
      for (const size of groups.values()) {
        totals.put(size, [scope, size.group]);
        total.bytes += size.bytes;
        total.entries += size.entries;
      }
      totals.put(total, scope);
    }
  };
}

// 读写同一页只查这段序号。离散定位不能把中间未请求的整段历史一起读入。
async function snapshotSlots(store: IDBObjectStore, rows: SnapshotMeta[]) {
  const first = rows[0]!;
  let low = first.seq, high = first.seq;
  for (const row of rows) {
    low = Math.min(low, row.seq);
    high = Math.max(high, row.seq);
  }
  if (rows.length === 1 || high - low >= 2 * rows.length || !store.indexNames.contains('slot')) {
    return Promise.all(rows.map(row => request(store.get(row.key)) as Promise<SnapshotMeta | undefined>));
  }
  const range = IDBKeyRange.bound([first.scope, first.group, low], [first.scope, first.group, high]);
  const existing: SnapshotMeta[] = await request(store.index('slot').getAll(range));
  const byKey = new Map(existing.map(row => [row.key, row]));
  return rows.map(row => byKey.get(row.key));
}

type SnapshotRemoval = { groups: readonly string[] } | { group: string; seqs: readonly number[] }
  | { before: number } | { freeBytes: number };

async function removeSnapshots(tx: IDBTransaction, scope: string, filter: SnapshotRemoval) {
  const store = tx.objectStore('snapshots');
  const totals = tx.objectStore('snapshotUsage');
  const payloads = tx.objectStore('payloads');
  const removed = new Map<string, SnapshotSize>();
  let entries = 0, bytes = 0;
  const drop = (cursor: IDBCursorWithValue) => {
    const row: SnapshotMeta = cursor.value;
    const delta = removed.get(row.group) ?? {entries: 0, bytes: 0};
    delta.bytes += row.bytes;
    delta.entries++;
    removed.set(row.group, delta);
    entries++;
    bytes += row.bytes;
    payloads.delete(row.key);
    cursor.delete();
    return !('freeBytes' in filter) || bytes < filter.freeBytes;
  };
  if ('groups' in filter) {
    for (const group of new Set(filter.groups)) {
      const size: GroupSize | undefined = await request(totals.get([scope, group]));
      if (!size) continue;
      bytes += size.bytes;
      entries += size.entries;
      deleteSnapshotRange(tx, scope, group);
      totals.delete([scope, group]);
    }
  } else if ('seqs' in filter) {
    for (const seq of new Set(filter.seqs)) {
      const cursor = await request(store.openCursor(JSON.stringify([scope, filter.group, seq])));
      if (cursor) drop(cursor);
    }
  } else {
    const upper = 'before' in filter ? [scope, filter.before] : [scope, []];
    await visitCursor(store.index('recent').openCursor(IDBKeyRange.bound([scope], upper, false, true)), drop);
  }
  if (!entries) return 0;
  const total: SnapshotSize = await request(totals.get(scope));
  totals.put({entries: total.entries - entries, bytes: total.bytes - bytes}, scope);
  for (const [group, delta] of removed) {
    const size: GroupSize = await request(totals.get([scope, group]));
    if (size.entries === delta.entries) {
      totals.delete([scope, group]);
      continue;
    }
    const range = IDBKeyRange.bound([scope, group], [scope, group, []]);
    const newest = await request(store.index('groupRecent').openCursor(range, 'prev'));
    totals.put({group, entries: size.entries - delta.entries, bytes: size.bytes - delta.bytes,
      lastAccessed: newest!.value.used}, [scope, group]);
  }
  return entries;
}

function upgradeCache(db: IDBDatabase, tx: IDBTransaction, previous: number) {
  // v1 的旧载荷只有本机密钥一层保护，沿用既有的废弃策略。
  if (previous === 1) {
    for (const name of ['records','keys','payloads']) {
      if (db.objectStoreNames.contains(name)) tx.objectStore(name).clear();
    }
  }
  for (const name of ['keys', 'payloads', 'snapshotUsage']) {
    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
  }
  function indexedStore(name: string, indexes: Record<string, string | string[]>) {
    const store = db.objectStoreNames.contains(name) ? tx.objectStore(name) : db.createObjectStore(name, {keyPath:'key'});
    for (const [index, fields] of Object.entries(indexes)) {
      if (!store.indexNames.contains(index)) store.createIndex(index, fields);
    }
    return store;
  }
  indexedStore('records', {scope:'scope', envelope:['scope','variant','digest'], content:['scope','variant','contentTag']});
  const snapshots = indexedStore('snapshots', {
    scope:'scope', slot:['scope','group','seq'], sequence:['scope','group','generation','seq'],
    recent:['scope','used'], groupRecent:['scope','group','used'],
  });
  if (snapshots.indexNames.contains('group')) snapshots.deleteIndex('group');
  if (previous === 4) rebuildUsage(snapshots, tx.objectStore('snapshotUsage'));
}

class IndexedDbMediaCacheStore implements MediaCacheStore {
  private connection: IDBDatabase | undefined;
  private opening: Promise<IDBDatabase> | undefined;
  onUpgradeSettled?: () => void;

  async database(): Promise<IDBDatabase> {
    if (this.connection) return this.connection;
    if (this.opening) return this.opening;
    if (!globalThis.indexedDB) throw new DOMException('IndexedDB', 'NotSupportedError');
    const opening = indexedDB.open(databaseName, databaseVersion);
    let blocked = false;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      opening.onupgradeneeded = event => upgradeCache(opening.result, opening.transaction!, event.oldVersion);
      // blocked 只表示排队，原生请求仍会继续。让本次调用退出，但只接管这一次升级结果。
      opening.onblocked = () => {
        blocked = true;
        reject(new DOMException('IndexedDB', 'CacheBlocked'));
      };
      opening.onerror = () => {
        reject(opening.error);
        if (this.opening !== pending) return;
        this.opening = undefined;
        if (blocked) this.onUpgradeSettled?.();
      };
      opening.onsuccess = () => {
        const db = opening.result;
        if (this.opening !== pending) {
          db.close();
          reject(new DOMException('IndexedDB', 'InvalidStateError'));
          return;
        }
        this.opening = undefined;
        this.connection = db;
        db.onversionchange = db.onclose = () => {
          if (this.connection === db) this.connection = undefined;
          db.close();
        };
        resolve(db);
        if (blocked) this.onUpgradeSettled?.();
      };
    });
    this.opening = pending;
    return pending;
  }

  async getKey(scope: string): Promise<CryptoKey | undefined> {
    const db = await this.database();
    const tx = db.transaction('keys', 'readonly');
    return request(tx.objectStore('keys').get(scope)) as Promise<CryptoKey | undefined>;
  }

  async putKey(scope: string, key: CryptoKey): Promise<void> {
    const db = await this.database();
    const tx = db.transaction('keys', 'readwrite');
    tx.objectStore('keys').put(key, scope);
    await committed(tx);
  }

  async installKey(scope: string, key: CryptoKey): Promise<CryptoKey> {
    const db = await this.database();
    const tx = db.transaction('keys', 'readwrite');
    const store = tx.objectStore('keys');
    const winner = await request(store.get(scope)) as CryptoKey | undefined;
    if (!winner) store.put(key, scope);
    await committed(tx);
    return winner ?? key;
  }

  async getRecord(key: string): Promise<MediaCacheMeta | undefined> {
    const db = await this.database();
    const tx = db.transaction('records', 'readonly');
    return request(tx.objectStore('records').get(key)) as Promise<MediaCacheMeta | undefined>;
  }

  async findEnvelope(scope: string, variant: MediaVariant, digest: string): Promise<MediaCacheMeta | undefined> {
    const db = await this.database();
    const records = db.transaction('records', 'readonly').objectStore('records');
    return request(records.index('envelope').get([scope, variant, digest]));
  }

  async listContent(scope: string, variant: MediaVariant, tag: string): Promise<MediaCacheMeta[]> {
    const db = await this.database();
    const records = db.transaction('records').objectStore('records');
    return request(records.index('content').getAll([scope,variant,tag]));
  }

  async listOriginals(scope: string): Promise<MediaCacheMeta[]> {
    const db = await this.database();
    const index = db.transaction('records').objectStore('records').index('envelope');
    return request(index.getAll(IDBKeyRange.bound([scope, 'original'], [scope, 'original', []])));
  }

  async readEntries(scope:string, keys:string[]) {
    const db = await this.database();
    const tx = db.transaction(['keys','records','payloads']);
    const hits = new Map<string,CacheHit>();
    const [key] = await Promise.all([
      request<CryptoKey|undefined>(tx.objectStore('keys').get(scope)),
      ...keys.map(async name => {
        const record = await request<MediaCacheMeta|undefined>(tx.objectStore('records').get(name));
        if (!record) {
          hits.set(name,{});
          return;
        }
        const payload = await request<EncryptedEntry['payload']|undefined>(tx.objectStore('payloads').get(name));
        hits.set(name,{record,...(payload && {payload})});
      }),
    ]);
    return {hits,key};
  }

  async touchEntries(entries:MediaCacheMeta[]) {
    const db = await this.database();
    const tx = db.transaction('records','readwrite');
    const records = tx.objectStore('records');
    for (const entry of entries) {
      const read = records.get(entry.key);
      read.onsuccess = ()=>{
        const current:MediaCacheMeta|undefined = read.result;
        if (current && current.digest === entry.digest && current.lastAccessed < entry.lastAccessed)
          records.put({...current,lastAccessed:entry.lastAccessed});
      };
    }
    await committed(tx);
  }

  async putEntries(entries: Pick<EncryptedEntry,'record'|'payload'>[]) {
    const db = await this.database();
    const tx = db.transaction(['records','payloads'],'readwrite');
    const done = committed(tx);
    try {
      for (const {record,payload} of entries) {
        tx.objectStore('records').put(record);
        tx.objectStore('payloads').put(payload,record.key);
      }
    } catch (error) {
      tx.abort();
      await done.catch(()=>{});
      throw error;
    }
    await done;
  }

  async putRecord(record: MediaCacheMeta): Promise<void> {
    const db = await this.database();
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').put(record);
    await committed(tx);
  }

  async deleteRecord(key: string): Promise<void> {
    const db = await this.database();
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').delete(key);
    await committed(tx);
  }

  async listRecords(scope?: string): Promise<MediaCacheMeta[]> {
    const db = await this.database();
    const tx = db.transaction('records', 'readonly');
    const store = tx.objectStore('records');
    const source = scope ? store.index('scope') : store;
    return request(source.getAll(scope)) as Promise<MediaCacheMeta[]>;
  }

  async getPayload(key: string): Promise<{ iv: Uint8Array; ciphertext: ArrayBuffer } | undefined> {
    const db = await this.database();
    const tx = db.transaction('payloads', 'readonly');
    return request(tx.objectStore('payloads').get(key)) as Promise<{ iv: Uint8Array; ciphertext: ArrayBuffer } | undefined>;
  }

  async putPayload(key: string, payload: { iv: Uint8Array; ciphertext: ArrayBuffer }): Promise<void> {
    const db = await this.database();
    const tx = db.transaction('payloads', 'readwrite');
    tx.objectStore('payloads').put(payload, key);
    await committed(tx);
  }

  async deletePayload(key: string): Promise<void> {
    const db = await this.database();
    const tx = db.transaction('payloads', 'readwrite');
    tx.objectStore('payloads').delete(key);
    await committed(tx);
  }

  async deleteScope(scope: string): Promise<void> {
    const db = await this.database();
    const tx = db.transaction(['records', 'snapshots', 'snapshotUsage', 'payloads', 'keys'], 'readwrite');
    tx.objectStore('snapshotUsage').delete(scope);
    tx.objectStore('snapshotUsage').delete(groupRange(scope));
    deleteSnapshotRange(tx, scope);
    const records = tx.objectStore('records');
    for (const key of await request(records.index('scope').getAllKeys(scope))) {
      records.delete(key);
      tx.objectStore('payloads').delete(key);
    }
    tx.objectStore('keys').delete(scope);
    await committed(tx);
  }

  async deleteScopesExcept(scope: string): Promise<void> {
    const db = await this.database();
    const tx = db.transaction(['keys','records','snapshots']);
    const scopes = new Set(await request(tx.objectStore('keys').getAllKeys()) as string[]);
    for (const name of ['records','snapshots']) {
      await visitCursor(tx.objectStore(name).index('scope').openKeyCursor(null, 'nextunique'), cursor => {
        scopes.add(String(cursor.key));
        return true;
      });
    }
    for (const other of scopes) {
      if (other === scope) continue;
      await this.deleteScope(other);
    }
  }

  close(): void {
    this.connection?.close();
    this.connection = undefined;
    this.opening = undefined;
  }
}

/**
 * Bounded encrypted cache. All mutating operations are serialized so scope changes,
 * evictions and writes cannot leave a record whose key was already deleted.
 */
export class EncryptedMediaCache {
  private scope: string | null = null;
  private generation = '';
  private queue = Promise.resolve();
  private keyPromises = new Map<string, Promise<CryptoKey | null>>();
  private readonly store: MediaCacheStore;
  private readonly limits: MediaCacheLimits;
  private readonly now: () => number;
  private readonly upgradeListeners = new Set<() => void>();
  private readonly clearListeners = new Set<(cutoff: number) => void>();
  private clearChannel: BroadcastChannel | undefined;
  // If IndexedDB is blocked, retain a bounded set of server envelopes, never the ticket or file key.
  private readonly volatile = new Map<string, { input: MediaCacheInput; envelope: Blob; used: number }>();

  constructor(store: MediaCacheStore = new IndexedDbMediaCacheStore(),
    limits: MediaCacheLimits = mediaCacheLimits, now: () => number = Date.now) {
    this.store = store;
    this.store.onUpgradeSettled = () => {
      for (const listener of this.upgradeListeners) listener();
    };
    this.limits = limits;
    this.now = now;
  }

  private reads:ReadGroup | undefined;
  private writes:WriteGroup | undefined;

  // Reserve one queue position before gathering neighbours. Scope changes, deletion,
  // replacement of the same object and cleanup all close the group synchronously.
  private readTogether<T>(name:string, task:(window:ReadWindow)=>Promise<T>, input?:MediaCacheInput):Promise<T> {
    const previous = this.reads;
    const group:ReadGroup = previous && previous.size < MAX_PACK_OBJECTS && !previous.has(name)
      ? previous : new Map();
    const result = new Promise<T>((resolve,reject)=>group.set(name,{
      ...(input && {input}),
      run:async window=>{
        try { resolve(await task(window)); } catch (error) { reject(error); }
      },
    }));
    if (group.size===1) {
      void this.serial(async()=>{
        if (this.reads === group) this.reads = undefined;
        const jobs = [...group.values()];
        const keys = !this.scope ? [] : jobs.flatMap(job=>job.input ? [this.keyFor(job.input)] : []);
        const window:ReadWindow = {touches:[]};
        if (keys.length && this.scope && this.store.readEntries) {
          try {
            const snapshot = await this.store.readEntries(this.scope,keys);
            window.hits = snapshot.hits;
            window.encryptionKey = Promise.resolve(snapshot.key ?? null);
          } catch { /* Individual lookups can still succeed. */ }
        }
        await Promise.all(jobs.map(job=>job.run(window)));
        if (window.touches.length) await this.store.touchEntries?.(window.touches).catch(()=>{});
      });
      this.reads = group;
    }
    return result;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    this.reads = undefined;
    this.writes = undefined;
    const next = this.queue.then(task, task);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  onUpgradeSettled(listener: () => void) {
    this.upgradeListeners.add(listener);
    return () => { this.upgradeListeners.delete(listener); };
  }

  onImagesCleared(listener: (cutoff: number) => void) {
    this.clearListeners.add(listener);
    return () => { this.clearListeners.delete(listener); };
  }

  // 其他标签只失效当前作用域的内存。持久层由确认清理的页面操作一次。
  private clearImageMemory(cutoff: number, broadcast: boolean) {
    for (const [key, entry] of this.volatile) if (entry.used < cutoff) this.volatile.delete(key);
    for (const listener of this.clearListeners) listener(cutoff);
    if (broadcast) this.clearChannel?.postMessage(cutoff);
  }

  private followClears(scope: string | null) {
    this.clearChannel?.close();
    this.clearChannel = undefined;
    if (!scope || typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return;
    try {
      const channel = new BroadcastChannel('closechat-media-clear-v1:' + scope);
      this.clearChannel = channel;
      channel.onmessage = ({data}) => {
        if (data !== Infinity && (!Number.isSafeInteger(data) || data < 0)) return;
        void this.serial(async () => {
          if (channel === this.clearChannel) this.clearImageMemory(data, false);
        });
      };
    } catch { /* 站点策略禁用跨页通知时仍清理当前页面。 */ }
  }

  private async ensureKey(scope: string): Promise<CryptoKey | null> {
    const cached = this.keyPromises.get(scope);
    if (cached && !this.store.installKey) return cached;
    const pending = (async () => {
      try {
        const existing = await this.store.getKey(scope);
        if (existing) return existing;
        const created = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        if (this.store.installKey) return this.store.installKey(scope, created);
        await this.store.putKey(scope, created);
        return created;
      } catch { return null; }
    })();
    // 其他标签可以清除并重建作用域密钥，持久层必须读取本次的胜出者。
    if (!this.store.installKey) {
      this.keyPromises.set(scope, pending);
      void pending.then(key => {
        if (!key && this.keyPromises.get(scope) === pending) this.keyPromises.delete(scope);
      });
    }
    return pending;
  }

  async activateScope(scope: string, generation = ''): Promise<void> {
    await this.serial(async () => {
      this.generation = generation;
      if (this.scope === scope) return;
      if (this.scope) this.originalListeners.clear();
      this.volatile.clear();
      this.keyPromises.clear();
      this.scope = scope;
      this.followClears(scope);
      try { await this.store.deleteScopesExcept(scope); }
      catch { /* A blocked IndexedDB must not break authentication. */ }
    });
  }

  async leaveScope(): Promise<void> {
    await this.serial(async () => {
      const scope = this.scope;
      this.scope = null;
      this.followClears(null);
      this.originalListeners.clear();
      this.generation = '';
      this.volatile.clear();
      this.keyPromises.clear();
      if (!scope) return;
      try { await this.store.deleteScope(scope); }
      catch { /* The next login will retry cleanup by scope. */ }
    });
  }

  private keyFor(input: MediaCacheInput): string {
    return mediaCacheStorageKey(this.scope!, input.mediaId, input.variant);
  }

  private async dropSnapshots(filter: SnapshotRemoval) {
    const db = await this.store.database?.();
    if (!db || !this.scope) return 0;
    const tx = db.transaction(['snapshots','snapshotUsage','payloads'], 'readwrite');
    const removed = await removeSnapshots(tx, this.scope, filter);
    await committed(tx);
    return removed;
  }

  private async saveSnapshots(group: string, generation: string,
    items: Array<{seq:number; tag:string; value:HistoryMessage | StickerList}>) {
    const scope = this.scope;
    if (!scope || !items.length || (generation && this.generation !== generation)) return;
    const db = await this.store.database?.();
    if (!db) return;
    const key = await this.ensureKey(scope);
    if (!key) return;
    const used = this.now();
    const distinct = new Map(items.map(item => [item.seq,item]));
    const encoded = await Promise.all([...distinct.values()].map(async ({seq,tag,value}) => {
      const meta: SnapshotMeta = {scope, group, seq, tag, generation, used, bytes:0,
        key: JSON.stringify([scope, group, seq])};
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:snapshotAad(meta)},
        key,new TextEncoder().encode(JSON.stringify(value)));
      meta.bytes = iv.byteLength + ciphertext.byteLength;
      return {meta,iv,ciphertext};
    }));
    const tx = db.transaction(['keys','snapshots','payloads','snapshotUsage'], 'readwrite');
    const store = tx.objectStore('snapshots');
    const payloads = tx.objectStore('payloads');
    const totals = tx.objectStore('snapshotUsage');
    const [active, usage, current, previous] = await Promise.all([
      request(tx.objectStore('keys').getKey(scope)),
      request(totals.get(scope)) as Promise<SnapshotSize | undefined>,
      request(totals.get([scope, group])) as Promise<GroupSize | undefined>,
      snapshotSlots(store, encoded.map(item => item.meta)),
    ]);
    if (!active) return;
    const amount = usage ?? {entries: 0, bytes: 0};
    const size = current ?? {group, entries: 0, bytes: 0, lastAccessed: used};
    size.lastAccessed = Math.max(size.lastAccessed, used);
    for (const [i,{meta,iv,ciphertext}] of encoded.entries()) {
      if (!previous[i]) { amount.entries++; size.entries++; }
      const delta = meta.bytes - (previous[i]?.bytes ?? 0);
      amount.bytes += delta;
      size.bytes += delta;
      store.put(meta);
      payloads.put({iv,ciphertext},meta.key);
    }
    totals.put(amount, scope);
    totals.put(size, [scope, group]);
    if (amount.bytes > historyCacheLimitBytes) {
      await removeSnapshots(tx, scope, {freeBytes: amount.bytes - Math.floor(historyCacheLimitBytes * .9)});
    }
    await committed(tx);
  }

  private async openSnapshots<T>(rows: SnapshotMeta[]): Promise<T[]> {
    if (!this.scope || !rows.length) return [];
    const db = await this.store.database?.();
    if (!db) return [];
    const key = await this.ensureKey(this.scope);
    if (!key) return [];
    const tx = db.transaction(['snapshots','snapshotUsage','payloads'],'readwrite');
    const now = this.now();
    const store = tx.objectStore('snapshots');
    const previous = await snapshotSlots(store, rows);
    const payloads = await Promise.all(rows.map(async (row, i) => {
      const live = previous[i];
      if (!live || live.scope !== this.scope || live.group !== row.group || live.seq !== row.seq ||
          live.generation !== row.generation || live.tag !== row.tag) return;
      store.put({...live,used:now});
      return request(tx.objectStore('payloads').get(row.key));
    }));
    const totals = tx.objectStore('snapshotUsage');
    const groupKey = [this.scope, rows[0]!.group];
    const size: GroupSize | undefined = await request(totals.get(groupKey));
    if (size && payloads.some(Boolean)) totals.put({...size, lastAccessed: Math.max(size.lastAccessed, now)}, groupKey);
    await committed(tx);
    return Promise.all(rows.map(async (row,i) => {
      const {iv,ciphertext} = payloads[i];
      const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:snapshotAad(row)},key,ciphertext);
      return JSON.parse(new TextDecoder().decode(raw)) as T;
    }));
  }

  readCatalog(scope: string) {
    return this.serial(async () => {
      if (this.scope !== scope) return;
      const db = await this.store.database?.();
      if (!db) return;
      const row = await request(db.transaction('snapshots').objectStore('snapshots').get(JSON.stringify([scope,catalogGroup,0])));
      if (row?.scope === scope && row.group === catalogGroup) return (await this.openSnapshots<StickerList>([row]))[0];
    }).catch(()=>undefined);
  }

  saveCatalog(scope: string, value: StickerList) {
    return this.serial(async () => {
      if (this.scope !== scope) return;
      await this.saveSnapshots(catalogGroup,'',[{seq:0,tag:value.revision ?? '',value}]);
      const ids = new Set(value.stickers.map(item=>'sticker/'+item.id));
      for (const record of await this.store.listRecords(scope)) {
        if (record.mediaId.startsWith('sticker/') && !record.mediaId.startsWith('sticker/pack-') && !ids.has(record.mediaId)) await this.removeRecord(record.key);
      }
    }).catch(()=>undefined);
  }

  saveHistory(conversation: string, generation: string, rows: HistoryMessage[]) {
    return this.serial(async () => {
      if (!generation || !rows.length || this.generation !== generation) return;
      const group = await cacheSource(conversation,0);
      await this.saveSnapshots(group,generation,rows.flatMap(value => value.cache_tag &&
        /^[\w-]{43}$/.test(value.cache_tag) && value.ciphertext ? [{seq:value.seq,tag:value.cache_tag,value}] : []));
    }).catch(()=>undefined);
  }

  historyCandidates(conversation: string, generation: string,
    query: {before_seq?:number; after_seq?:number; around_seq?:number}) {
    return this.serial(async () => {
      if (!generation || generation !== this.generation) return [];
      const group = await cacheSource(conversation, 0);
      const db = await this.store.database?.();
      if (!db || !this.scope) return [];
      const index = db.transaction('snapshots').objectStore('snapshots').index('sequence');
      const prefix = [this.scope, group, generation];
      const low = (query.after_seq ?? 0) + 1;
      const high = (query.before_seq ?? Infinity) - 1;
      // 服务端条件请求的窗口只决定本次读取量，不参与缓存淘汰。
      const windowSize = 100;
      const read = async (start: number, end: number, direction: 'next' | 'prev') => {
        const rows: SnapshotMeta[] = [];
        if (start > end) return rows;
        const range = (a: number, z: number) => IDBKeyRange.bound([...prefix, a], [...prefix, z]);
        if (direction === 'next') return await request(index.getAll(range(start, end), windowSize)) as SnapshotMeta[];

        // 先定位真实末项，连续历史只需要一次批量读取。稀疏窗口仍以索引向前补足。
        const last = await request(index.openKeyCursor(range(start, end), 'prev'));
        if (!last) return rows;
        const seq = (last.key as number[])[3]!;
        const bottom = Math.max(start, seq - windowSize + 1);
        const tail: SnapshotMeta[] = await request(index.getAll(range(bottom, seq), windowSize));
        rows.push(...tail.reverse());
        if (rows.length < windowSize && bottom > start) {
          await visitCursor(index.openCursor(range(start, bottom - 1), 'prev'), cursor => {
            rows.push(cursor.value);
            return rows.length < windowSize;
          });
        }
        return rows;
      };
      const anchor = query.around_seq;
      const valid = (row: SnapshotMeta) => /^[\w-]{43}$/.test(row.tag);
      if (anchor === undefined) return (await read(low, high, query.after_seq !== undefined ? 'next' : 'prev')).filter(valid);
      const sides = await Promise.all([
        read(low, Math.min(high, anchor), 'prev'), read(Math.max(low, anchor + 1), high, 'next'),
      ]);
      return sides.flat().filter(valid).sort((a,b) => Math.abs(a.seq - anchor) - Math.abs(b.seq - anchor)).slice(0, windowSize);
    }).catch(()=>[]);
  }

  restoreHistory(rows: SnapshotMeta[]) {
    return this.serial(async () => {
      if (rows.some(row=>row.scope !== this.scope || row.generation !== this.generation)) return [];
      const messages = await this.openSnapshots<HistoryMessage>(rows);
      return messages.filter((message,i)=>message.seq===rows[i]!.seq && message.cache_tag===rows[i]!.tag && message.ciphertext);
    }).catch(()=>[]);
  }

  snapshotTotal() {
    return this.serial(async (): Promise<SnapshotSize> => {
      const db = await this.store.database?.();
      if (!db || !this.scope) return {entries: 0, bytes: 0};
      return (await request(db.transaction('snapshotUsage').objectStore('snapshotUsage').get(this.scope)))
        ?? {entries: 0, bytes: 0};
    });
  }

  snapshotUsage() {
    return this.serial(async () => {
      const db = await this.store.database?.();
      if (!db || !this.scope) return {catalog: 0, groups: []};
      const totals = db.transaction('snapshotUsage').objectStore('snapshotUsage');
      const groups: GroupSize[] = await request(totals.getAll(groupRange(this.scope)));
      return {catalog: groups.find(row => row.group === catalogGroup)?.bytes ?? 0,
        groups: groups.filter(row => row.group !== catalogGroup).sort((a,b) => b.bytes - a.bytes)};
    });
  }

  clearHistory(target: string | readonly string[]) {
    const groups = typeof target === 'string' ? [target] : target;
    return this.serial(async () => {
      if (groups.some(group => !/^[a-f0-9]{64}$/.test(group))) throw new Error('invalid_history_group');
      return this.dropSnapshots({groups});
    });
  }

  private retain(input: MediaCacheInput, blob: Blob) {
    const limit = Math.min(this.limits.maxBytes, 16 * 1024 * 1024);
    if (blob.size > limit) return;
    const id = input.variant + '/' + input.digest;
    this.volatile.delete(id);
    this.volatile.set(id, { input, envelope: blob, used: this.now() });
    let total = 0;
    for (const entry of this.volatile.values()) total += entry.envelope.size;
    for (const [key, entry] of this.volatile) {
      if (total <= limit && this.volatile.size <= Math.min(128, this.limits.maxEntries)) break;
      total -= entry.envelope.size;
      this.volatile.delete(key);
    }
  }

  private readonly originalListeners = new Set<(bytes: number) => void>();
  private originalScan: Promise<Array<MediaCacheInput & { bytes: number }>> | undefined;

  // 同批可见行共用一次原图索引读取。长度只筛选候选，播放前仍需票据和密文校验。
  async originalCandidates(bytes: number) {
    if (!this.originalScan) {
      this.originalScan = this.serial(async () => {
        const scope = this.scope;
        if (!scope) return [];
        const records = await (this.store.listOriginals?.(scope) ?? this.store.listRecords(scope)).catch(() => []);
        const memory = Array.from(this.volatile.values(), ({input, envelope}) =>
          ({...input, bytes: envelope.size - 29}));
        return [...memory, ...records.filter(row => row.scope === scope)];
      }).finally(() => { this.originalScan = undefined; });
    }
    return (await this.originalScan).filter(row => row.variant === 'original' && row.bytes === bytes);
  }

  // Look up only matching ciphertext owners. Loading a grid must not scan the
  // entire originals table once per tile or authorize unrelated same-size items.
  contentCandidates(variant: MediaVariant, tag: string) {
    return this.readTogether('content/'+variant+'/'+tag, async () => {
      const scope = this.scope;
      if (!scope) return [];
      const records = await (this.store.listContent?.(scope,variant,tag) ?? this.store.listRecords(scope)).catch(() => []);
      const memory = Array.from(this.volatile.values(), ({input,envelope}) => ({...input,bytes:envelope.size - 29}));
      return [...memory, ...records.filter(row => row.scope === scope)]
        .filter(row => row.variant === variant && row.contentTag === tag);
    });
  }

  watchOriginal(bytes: number, ready: () => void) {
    const listener = (size: number) => { if (size === bytes) ready(); };
    this.originalListeners.add(listener);
    void this.originalCandidates(bytes).then(rows => {
      if (rows.length && this.originalListeners.has(listener)) ready();
    });
    return () => { this.originalListeners.delete(listener); };
  }

  async read(input: MediaCacheInput, signal?: AbortSignal, allowEquivalent = false, touchAccess = true): Promise<Blob | null> {
    if (signal?.aborted) return null;
    const lookup = async (window?: ReadWindow) => {
      if (!this.scope || signal?.aborted) return null;
      if (allowEquivalent) {
        const hit = this.volatile.get(input.variant + '/' + input.digest);
        if (hit) {
          this.retain(hit.input, hit.envelope);
          return hit.envelope;
        }
      }
      const scope = this.scope;
      let key = this.keyFor(input);
      try {
        const hit = window?.hits?.get(key);
        let record = hit ? hit.record : await this.store.getRecord(key);
        if (record && (record.source !== input.source || record.digest !== input.digest ||
            record.mediaId !== input.mediaId || record.variant !== input.variant || record.scope !== scope)) {
          await this.removeRecord(key);
          record = undefined;
        }
        // A fresh ticket can identify the same envelope under another message. Keep its original AAD and revocation owner.
        if (!record && allowEquivalent) record = await this.store.findEnvelope(scope, input.variant, input.digest);
        if (!record) return null;
        if (record.scope !== scope || record.variant !== input.variant || record.digest !== input.digest ||
            record.key !== mediaCacheStorageKey(scope, record.mediaId, input.variant)) return null;
        key = record.key;
        const payload = hit?.record === record ? hit.payload : await this.store.getPayload(key);
        if (!payload) { await this.removeRecord(key); return null; }
        const encryptionKey = await (window ? window.encryptionKey ??= this.ensureKey(scope) : this.ensureKey(scope));
        if (!encryptionKey) return null;
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(payload.iv),
          additionalData: mediaCacheAad(scope, record.mediaId, input.variant, input.digest) }, encryptionKey, payload.ciphertext);
        if (signal?.aborted) return null;
        const bytes = new Uint8Array(plain);
        if (bytes.byteLength !== record.bytes+29 || !envelope(bytes)) { await this.removeRecord(key); return null; }
        if (!touchAccess) return new Blob([bytes], { type: 'application/octet-stream' });
        const touch = {...record,lastAccessed:this.now()};
        if (window && this.store.touchEntries) window.touches.push(touch);
        else await this.store.putRecord(touch);
        return new Blob([bytes], { type: 'application/octet-stream' });
      } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name === 'OperationError' || name === 'DataError') {
          try { await this.removeRecord(key); } catch { /* Reclaim is best effort. */ }
          return null;
        }
        return null;
      }
    };
    return input.mediaId.startsWith('sticker/pack-')
      ? this.readTogether(input.mediaId+'/'+input.variant,lookup,input) : this.serial(lookup);
  }

  async write(input: MediaCacheInput, blob: Blob, signal?: AbortSignal): Promise<boolean> {

    const small = input.mediaId.startsWith('sticker/pack-') && blob.size <= MAX_PACK_OBJECT_BYTES;
    const name = input.mediaId + '/' + input.variant;
    const previous = this.writes;
    const group: WriteGroup = small && previous && previous.size < MAX_PACK_OBJECTS && !previous.has(name)
      ? previous : new Map();
    const result = new Promise<boolean>(resolve=>group.set(name,{input,blob,signal,resolve}));
    if (group.size === 1) {
      void this.serial(async()=>{
        if (small) await new Promise(resolve=>setTimeout(resolve,2));
        if (this.writes === group) this.writes = undefined;
        try { await this.commitImages([...group.values()]); }
        catch { for (const item of group.values()) item.resolve(false); }
      });
      if (small) this.writes = group;
    }
    return result;
  }

  private async commitImages(items: ImageWrite[]) {
    const scope = this.scope;
    if (!scope) { for (const item of items) item.resolve(false); return; }
    let key: Promise<CryptoKey|null> | undefined;
    const valid = new Set<ImageWrite>();
    const prepared = await Promise.all(items.map(async item=>{
      const {input,blob,signal} = item;
      try {
        if (signal?.aborted || blob.size > this.limits.maxBytes) return;
        const plain = await blob.arrayBuffer();
        const bytes = new Uint8Array(plain);
        if (!envelope(bytes) || signal?.aborted) return;
        valid.add(item);
        const encryptionKey = await (key ??= this.ensureKey(scope));
        if (!encryptionKey) return;
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv,
          additionalData:mediaCacheAad(scope,input.mediaId,input.variant,input.digest)},encryptionKey,plain);
        const stamp = this.now();
        const record:MediaCacheMeta = {...input,scope,key:this.keyFor(input),bytes:bytes.length-29,
          storedBytes:ciphertext.byteLength+iv.byteLength,createdAt:stamp,lastAccessed:stamp};
        return {record,payload:{iv,ciphertext},item};
      } catch { return; }
    }));
    const entries = prepared.filter(entry=>!!entry && !entry.item.signal?.aborted) as EncryptedEntry[];
    const stored = new Set<ImageWrite>();
    const persist = async () => {
      if (this.store.putEntries) await this.store.putEntries(entries);
      else for (const {record,payload} of entries) {
        await this.store.putRecord(record);
        await this.store.putPayload(record.key,payload);
      }
      for (const {item} of entries) stored.add(item);
    };
    const reclaim = async () => {
      if (this.store.putEntries) return;
      for (const {record} of entries) await this.removeRecord(record.key).catch(()=>{});
    };
    if (entries.length) {
      try { await persist(); }
      catch (error) {
        await reclaim();
        if ((error as {name?:string})?.name==='QuotaExceededError') {
          try {
            await this.trimScope(scope,undefined,Math.floor(this.limits.maxBytes*.75));
            await persist();
          } catch { await reclaim(); }
        }
      }
      if (stored.size) await this.trimScope(scope,entries.at(-1)!.record.key).catch(()=>{});
    }
    for (const item of items) {
      const {input,blob,signal} = item;
      const tag = input.variant + '/' + input.digest;
      if (stored.has(item)) this.volatile.delete(tag);
      else if (valid.has(item) && !signal?.aborted) this.retain(input,blob);
      item.resolve(stored.has(item));
      if (valid.has(item) && input.variant==='original' && !signal?.aborted &&
          (stored.has(item) || this.volatile.has(tag))) {
        for (const listener of this.originalListeners) listener(blob.size-29);
      }
    }
  }

  private async removeRecord(key: string): Promise<void> {
    await this.store.deleteRecord(key);
    await this.store.deletePayload(key);
  }

  private async trimScope(scope: string, keepKey?: string, maxBytes = this.limits.maxBytes): Promise<void> {
    const records = await this.store.listRecords(scope);
    let stored = records.reduce((sum, record) => sum + record.storedBytes, 0);
    let count = records.length;
    records.sort((a, b) => a.lastAccessed - b.lastAccessed);
    for (const record of records) {
      if (stored <= maxBytes && count <= this.limits.maxEntries) break;
      if (record.key === keepKey && records.length > 1) continue;
      await this.removeRecord(record.key);
      stored -= record.storedBytes;
      count--;
    }
  }

  inspectImages(includeList = true) {
    return this.serial(async () => {
      const scope = this.scope;
      const stats: MediaCacheStats = {scope, available:true, entries:0, bytes:0, plaintextBytes:0,
        preview:{entries:0, bytes:0}, original:{entries:0, bytes:0}};
      const entries: MediaCacheEntry[] = [];
      if (!scope) return {stats, entries};
      try {
        const records = await this.store.listRecords(scope);
        stats.entries = records.length;
        for (const {mediaId,variant,digest,bytes,storedBytes,createdAt,lastAccessed} of records) {
          stats.bytes += storedBytes;
          stats.plaintextBytes += bytes;
          stats[variant].entries++;
          stats[variant].bytes += storedBytes;
          if (includeList && !mediaId.startsWith('sticker/')) {
            entries.push({mediaId,variant,digest,bytes,storedBytes,createdAt,lastAccessed});
          }
        }
        entries.sort((a,b) => b.lastAccessed - a.lastAccessed);
      } catch (error) {
        stats.available = false;
        stats.issue = cacheIssue(error);
        if (stats.issue === 'closed') this.store.close();
        entries.length = 0;
      }
      return {stats, entries};
    });
  }

  async stats(): Promise<MediaCacheStats> {
    return (await this.inspectImages(false)).stats;
  }

  async list(): Promise<MediaCacheEntry[]> {
    return (await this.inspectImages()).entries;
  }

  /** Serialize invalidation after any cache writes already in progress. */
  async revoke(conversation:string,seqs:readonly number[]) {
    return this.serial(async()=>{
      if(!this.scope)return;
      try {
        const sources=new Set(await Promise.all(seqs.map(seq=>cacheSource(conversation,seq))));
        await this.dropSnapshots({group: await cacheSource(conversation,0), seqs});
        for (const [key, entry] of this.volatile) if (sources.has(entry.input.source)) this.volatile.delete(key);
        for(const record of await this.store.listRecords(this.scope)){
          if(sources.has(record.source))await this.removeRecord(record.key);
        }
      } catch { /* A failed invalidation does not grant access to any object. */ }
    });
  }
  async evict(mediaId:string) {
    return this.serial(async()=>{
      for (const [key, entry] of this.volatile) if (entry.input.mediaId === mediaId) this.volatile.delete(key);
      if(!this.scope)return;
      try {
        for(const variant of ['preview','original'] as const)
          await this.removeRecord(mediaCacheStorageKey(this.scope,mediaId,variant));
      } catch { /* Object reads still require a fresh ticket. */ }
    });
  }

  async clearAll(): Promise<void> {
    await this.serial(async () => {
      this.keyPromises.clear();
      if (this.scope) await this.store.deleteScope(this.scope);
      this.clearImageMemory(Infinity, true);
    });
  }

  async clearOlderThan(ageMs: number, kind: 'images' | 'all' = 'all'): Promise<number> {
    return this.serial(async () => {
      if (!this.scope) return 0;
      const cutoff = ageMs === 0 && kind === 'images' ? Infinity : cacheCutoff(this.now(), ageMs);
      const records = await this.store.listRecords(this.scope);
      let removed = kind === 'images' ? 0 : await this.dropSnapshots({before: cutoff});
      for (const record of records) {
        if (record.lastAccessed < cutoff) { await this.removeRecord(record.key); removed++; }
      }
      this.clearImageMemory(cutoff, true);
      return removed;
    });
  }

  async clearScope(scope: string): Promise<void> {
    await this.serial(async () => {
      if (this.scope === scope) this.volatile.clear();
      this.keyPromises.delete(scope);
      try { await this.store.deleteScope(scope); } catch { /* Retried at the next login. */ }
    });
  }
}

export const mediaCache = new EncryptedMediaCache();
