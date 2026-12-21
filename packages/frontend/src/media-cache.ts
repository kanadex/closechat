/* The cache wraps the original server envelope in per-device encryption. Even the
 * local AES key only recovers ciphertext. Opening it requires a fresh download ticket. */
type MediaVariant = 'preview' | 'original';

export interface MediaCacheLimits {
  maxBytes: number;
  maxEntries: number;
}

export interface MediaCacheMeta {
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
  source: string;
  mediaId: string;
  variant: MediaVariant;
  digest: string;
}

export interface MediaCacheStore {
  getKey(scope: string): Promise<CryptoKey | undefined>;
  putKey(scope: string, key: CryptoKey): Promise<void>;
  getRecord(key: string): Promise<MediaCacheMeta | undefined>;
  findEnvelope(scope: string, variant: MediaVariant, digest: string): Promise<MediaCacheMeta | undefined>;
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
  entries: number;
  bytes: number;
  plaintextBytes: number;
  preview: { entries: number; bytes: number };
  original: { entries: number; bytes: number };
}

export const mediaCacheLimits: MediaCacheLimits = { maxBytes: 256 * 1024 * 1024, maxEntries: 4096 };
const databaseName = 'closechat-media-cache';
const databaseVersion = 3;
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

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('indexeddb_unavailable')); return; }
    const opening = indexedDB.open(databaseName, databaseVersion);
    opening.onupgradeneeded = event => {
      const database = opening.result;
      // The old payloads could be opened with the local key alone. Only disposable cache stores live here.
      if(event.oldVersion===1)for(const name of ['records','keys','payloads'])opening.transaction!.objectStore(name).clear();
      if (!database.objectStoreNames.contains('keys')) database.createObjectStore('keys');
      if (!database.objectStoreNames.contains('records')) {
        database.createObjectStore('records', { keyPath: 'key' }).createIndex('scope', 'scope');
      }
      opening.transaction!.objectStore('records').createIndex('envelope', ['scope', 'variant', 'digest']);
      if (!database.objectStoreNames.contains('payloads')) database.createObjectStore('payloads');
    };
    opening.onsuccess = () => {opening.result.onversionchange=()=>opening.result.close();resolve(opening.result);};
    opening.onerror = () => reject(opening.error ?? new Error('media_cache_open_failed'));
    opening.onblocked = () => reject(new Error('media_cache_open_blocked'));
  });
}

class IndexedDbMediaCacheStore implements MediaCacheStore {
  private opening: Promise<IDBDatabase> | undefined;

  private database(): Promise<IDBDatabase> {
    this.opening ??= openDatabase();
    return this.opening;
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
    const records = await this.listRecords(scope);
    const tx = db.transaction(['records', 'payloads', 'keys'], 'readwrite');
    for (const record of records) {
      tx.objectStore('records').delete(record.key);
      tx.objectStore('payloads').delete(record.key);
    }
    tx.objectStore('keys').delete(scope);
    await committed(tx);
  }

  async deleteScopesExcept(scope: string): Promise<void> {
    const db = await this.database();
    const all = await this.listRecords();
    const keyScopes = await request(db.transaction('keys', 'readonly').objectStore('keys').getAllKeys()) as string[];
    const scopes = new Set([...all.map(record => record.scope), ...keyScopes]);
    for (const other of scopes) {
      if (other === scope) continue;
      const tx = db.transaction(['records', 'payloads', 'keys'], 'readwrite');
      for (const record of all) {
        if (record.scope !== other) continue;
        tx.objectStore('records').delete(record.key);
        tx.objectStore('payloads').delete(record.key);
      }
      tx.objectStore('keys').delete(other);
      await committed(tx);
    }
  }

  close(): void {
    void this.opening?.then(database => database.close()).catch(() => undefined);
    this.opening = undefined;
  }
}

/**
 * Bounded encrypted cache. All mutating operations are serialized so scope changes,
 * evictions and writes cannot leave a record whose key was already deleted.
 */
export class EncryptedMediaCache {
  private scope: string | null = null;
  private queue = Promise.resolve();
  private keyPromises = new Map<string, Promise<CryptoKey | null>>();
  private readonly store: MediaCacheStore;
  private readonly limits: MediaCacheLimits;
  private readonly now: () => number;
  private available = true;
  // If IndexedDB is blocked, retain a bounded set of server envelopes, never the ticket or file key.
  private readonly volatile = new Map<string, { input: MediaCacheInput; envelope: Blob; used: number }>();

  constructor(store: MediaCacheStore = new IndexedDbMediaCacheStore(),
    limits: MediaCacheLimits = mediaCacheLimits, now: () => number = Date.now) {
    this.store = store;
    this.limits = limits;
    this.now = now;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private fail<T>(value: T): T {
    this.available = false;
    return value;
  }

  private async ensureKey(scope: string): Promise<CryptoKey | null> {
    const cached = this.keyPromises.get(scope);
    if (cached) return cached;
    const pending = (async () => {
      try {
        const existing = await this.store.getKey(scope);
        if (existing) return existing;
        const created = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        await this.store.putKey(scope, created);
        return created;
      } catch { return null; }
    })();
    this.keyPromises.set(scope, pending);
    return pending;
  }

  async activateScope(scope: string): Promise<void> {
    await this.serial(async () => {
      if (this.scope === scope) return;
      this.volatile.clear();
      this.scope = scope;
      try { await this.store.deleteScopesExcept(scope); }
      catch { /* A blocked IndexedDB must not break authentication. */ }
    });
  }

  async leaveScope(): Promise<void> {
    await this.serial(async () => {
      const scope = this.scope;
      this.scope = null;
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

  async has(mediaId: string, variant: MediaVariant): Promise<boolean> {
    return this.serial(async () => {
      if (!this.scope || !this.available) return false;
      const key = mediaCacheStorageKey(this.scope, mediaId, variant);
      return !!await this.store.getRecord(key).catch(() => undefined);
    });
  }

  async read(input: MediaCacheInput, signal?: AbortSignal, allowEquivalent = false): Promise<Blob | null> {
    if (signal?.aborted) return null;
    return this.serial(async () => {
      if (!this.scope || signal?.aborted) return null;
      if (allowEquivalent) {
        const hit = this.volatile.get(input.variant + '/' + input.digest);
        if (hit) {
          this.retain(hit.input, hit.envelope);
          return hit.envelope;
        }
      }
      if (!this.available) return null;
      const scope = this.scope;
      let key = this.keyFor(input);
      try {
        let record = await this.store.getRecord(key);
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
        const payload = await this.store.getPayload(key);
        if (!payload) { await this.removeRecord(key); return null; }
        const encryptionKey = await this.ensureKey(scope);
        if (!encryptionKey) { this.available = false; return null; }
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(payload.iv),
          additionalData: mediaCacheAad(scope, record.mediaId, input.variant, input.digest) }, encryptionKey, payload.ciphertext);
        if (signal?.aborted) return null;
        const bytes = new Uint8Array(plain);
        if (bytes.byteLength !== record.bytes+29 || !envelope(bytes)) { await this.removeRecord(key); return null; }
        await this.store.putRecord({ ...record, lastAccessed: this.now() });
        return new Blob([bytes], { type: 'application/octet-stream' });
      } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name === 'OperationError' || name === 'DataError') {
          try { await this.removeRecord(key); } catch { /* Reclaim is best effort. */ }
          return null;
        }
        this.available = false;
        return null;
      }
    });
  }

  async write(input: MediaCacheInput, blob: Blob, signal?: AbortSignal): Promise<boolean> {
    return this.serial(async () => {
      if (!this.scope || signal?.aborted) return false;
      const scope = this.scope;
      const key = this.keyFor(input);
      let needsFallback = false;
      try {
        const plain = await blob.arrayBuffer();
        const bytes = new Uint8Array(plain);
        if (!bytes.byteLength || bytes.byteLength > this.limits.maxBytes || !envelope(bytes)) return false;
        needsFallback = true;
        if (!this.available) return false;
        const encryptionKey = await this.ensureKey(scope);
        if (!encryptionKey) { this.available = false; return false; }
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
          additionalData: mediaCacheAad(scope, input.mediaId, input.variant, input.digest) }, encryptionKey, plain);
        const stamp = this.now();
        const record: MediaCacheMeta = { key, scope, mediaId: input.mediaId, variant: input.variant,
          source:input.source,digest: input.digest, bytes: bytes.byteLength-29, storedBytes: ciphertext.byteLength + iv.byteLength,
          createdAt: stamp, lastAccessed: stamp };
        try {
          await this.store.putRecord(record);
          await this.store.putPayload(key, { iv, ciphertext });
        } catch (error) {
          const name = (error as { name?: string })?.name;
          try { await this.removeRecord(key); } catch { /* Partial writes are reclaimable by scope cleanup. */ }
          if (name !== 'QuotaExceededError') { this.available = false; return false; }
          try {
            await this.trimScope(scope, undefined, Math.floor(this.limits.maxBytes * 0.75));
            await this.store.putRecord(record);
            await this.store.putPayload(key, { iv, ciphertext });
          } catch { try { await this.removeRecord(key); } catch { /* Best effort cleanup. */ } return false; }
        }
        try { await this.trimScope(scope, key); } catch { /* The next write or scope cleanup retries reclamation. */ }
        needsFallback = false;
        this.volatile.delete(input.variant + '/' + input.digest);
        return true;
      } catch {
        this.available = false;
        return false;
      } finally {
        if (needsFallback && !signal?.aborted) this.retain(input, blob);
      }
    });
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

  async stats(): Promise<MediaCacheStats> {
    return this.serial(async () => {
      const scope = this.scope;
      if (!scope) return { scope: null, available: this.available, entries: 0, bytes: 0, plaintextBytes: 0,
        preview: { entries: 0, bytes: 0 }, original: { entries: 0, bytes: 0 } };
      try {
        const records = await this.store.listRecords(scope);
        const result: MediaCacheStats = { scope, available: true, entries: records.length, bytes: 0, plaintextBytes: 0,
          preview: { entries: 0, bytes: 0 }, original: { entries: 0, bytes: 0 } };
        for (const record of records) {
          result.bytes += record.storedBytes;
          result.plaintextBytes += record.bytes;
          result[record.variant].entries++;
          result[record.variant].bytes += record.storedBytes;
        }
        return result;
      } catch { this.available = false; this.scope = scope; return { scope, available: false, entries: 0, bytes: 0,
        plaintextBytes: 0, preview: { entries: 0, bytes: 0 }, original: { entries: 0, bytes: 0 } }; }
    });
  }

  async list(): Promise<MediaCacheEntry[]> {
    return this.serial(async () => {
      if (!this.scope || !this.available) return [];
      try {
        const records = await this.store.listRecords(this.scope);
        return records.map(({ mediaId, variant, digest, bytes, storedBytes, createdAt, lastAccessed }) =>
          ({ mediaId, variant, digest, bytes, storedBytes, createdAt, lastAccessed }))
          .sort((a, b) => b.lastAccessed - a.lastAccessed);
      } catch { this.available = false; return []; }
    });
  }

  /** Serialize invalidation after any cache writes already in progress. */
  async revoke(conversation:string,seqs:readonly number[]) {
    return this.serial(async()=>{
      if(!this.scope)return;
      try {
        const sources=new Set(await Promise.all(seqs.map(seq=>cacheSource(conversation,seq))));
        for (const [key, entry] of this.volatile) if (sources.has(entry.input.source)) this.volatile.delete(key);
        for(const record of await this.store.listRecords(this.scope)){
          if(sources.has(record.source))await this.removeRecord(record.key);
        }
      }catch{this.available=false;}
    });
  }
  async evict(mediaId:string) {
    return this.serial(async()=>{
      for (const [key, entry] of this.volatile) if (entry.input.mediaId === mediaId) this.volatile.delete(key);
      if(!this.scope)return;
      try {
        for(const variant of ['preview','original'] as const)
          await this.removeRecord(mediaCacheStorageKey(this.scope,mediaId,variant));
      }catch{this.available=false;}
    });
  }

  async clearAll(): Promise<void> {
    await this.serial(async () => {
      this.volatile.clear();
      this.keyPromises.clear();
      if (!this.scope) return;
      try { await this.store.deleteScope(this.scope); }
      catch { this.available = false; }
    });
  }

  async clearOlderThan(ageMs: number): Promise<number> {
    return this.serial(async () => {
      if (!this.scope) return 0;
      const cutoff = cacheCutoff(this.now(), ageMs);
      for (const [key, entry] of this.volatile) if (entry.used < cutoff) this.volatile.delete(key);
      try {
        const records = await this.store.listRecords(this.scope);
        let removed = 0;
        for (const record of records) {
          if (record.lastAccessed < cutoff) { await this.removeRecord(record.key); removed++; }
        }
        return removed;
      } catch { this.available = false; return 0; }
    });
  }

  async clearScope(scope: string): Promise<void> {
    await this.serial(async () => {
      if (this.scope === scope) this.volatile.clear();
      this.keyPromises.delete(scope);
      try { await this.store.deleteScope(scope); } catch { this.available = false; }
    });
  }
}

export const mediaCache = new EncryptedMediaCache();
