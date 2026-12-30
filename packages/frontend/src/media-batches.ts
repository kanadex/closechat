/** The page and its storage worker execute the same bounded IndexedDB transactions. */
import type { MediaCacheMeta } from './media-cache.ts';

export type StoredImage = { record: MediaCacheMeta; payload: { iv: Uint8Array; ciphertext: ArrayBuffer } };
export type CacheHit = { record?: MediaCacheMeta; payload?: StoredImage['payload'] };
export type CacheSnapshot = { hits: Map<string,CacheHit>; key: CryptoKey | undefined };
export type CacheBatch =
  | { type: 'read'; scope: string; keys: string[] }
  | { type: 'touch'; entries: MediaCacheMeta[] }
  | { type: 'put'; entries: StoredImage[] };
export type CacheReply = { snapshot?: CacheSnapshot } | { error: string };

export function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

export function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('media_cache_transaction_aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('media_cache_transaction_failed'));
  });
}

export async function runBatch(db: IDBDatabase, batch: CacheBatch): Promise<CacheSnapshot | undefined> {
  if (batch.type === 'read') {
    const {scope, keys} = batch;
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
        const payload = await request<StoredImage['payload']|undefined>(tx.objectStore('payloads').get(name));
        hits.set(name,{record,...(payload && {payload})});
      }),
    ]);
    return {hits,key};
  }
  if (batch.type === 'touch') {
    const {entries} = batch;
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
    return;
  }
  const {entries} = batch;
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
