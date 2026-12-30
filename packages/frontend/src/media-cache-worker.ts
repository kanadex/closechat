/** Only the page may create or upgrade the database. One outstanding batch per cache queue. */
import { request, runBatch, type CacheBatch, type CacheReply } from './media-batches.ts';

let connection: IDBDatabase | undefined;

async function open(name: string, version: number) {
  if (connection) return connection;
  const opening = indexedDB.open(name, version);
  opening.onupgradeneeded = () => opening.transaction!.abort();
  const db = await request(opening);
  db.onversionchange = db.onclose = () => {
    if (connection === db) connection = undefined;
    db.close();
  };
  return connection = db;
}

self.onmessage = async ({data}: MessageEvent<{name: string; version: number; batch: CacheBatch}>) => {
  try {
    const db = await open(data.name,data.version);
    const snapshot = await runBatch(db,data.batch);
    self.postMessage((snapshot ? {snapshot} : {}) satisfies CacheReply);
  } catch (error) {
    self.postMessage({error:error instanceof DOMException ? error.name : 'UnknownError'} satisfies CacheReply);
  }
};
