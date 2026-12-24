import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EncryptedMediaCache, cacheSource, cacheCutoff, isWebpBytes, mediaCacheAad, mediaCacheLimits,
  mediaCacheStorageKey, type MediaCacheMeta, type MediaCacheStore } from '../src/media-cache.ts';

function webpBytes(tag = 'A'): Uint8Array {
  return new TextEncoder().encode('RIFF\0\0\0\0WEBP' + tag);
}

class MemoryStore implements MediaCacheStore {
  keys = new Map<string, CryptoKey>();
  records = new Map<string, MediaCacheMeta>();
  payloads = new Map<string, { iv: Uint8Array; ciphertext: ArrayBuffer }>();
  async getKey(scope: string) { return this.keys.get(scope); }
  async putKey(scope: string, key: CryptoKey) { this.keys.set(scope, key); }
  async getRecord(key: string) { return this.records.get(key); }
  async findEnvelope(scope: string, variant: MediaCacheMeta['variant'], digest: string) {
    return [...this.records.values()].find(row=>row.scope===scope && row.variant===variant && row.digest===digest);
  }
  async putRecord(record: MediaCacheMeta) { this.records.set(record.key, structuredClone(record)); }
  async deleteRecord(key: string) { this.records.delete(key); }
  async listRecords(scope?: string) {
    return [...this.records.values()].filter(record => !scope || record.scope === scope).map(record => structuredClone(record));
  }
  async getPayload(key: string) { return this.payloads.get(key); }
  async putPayload(key: string, payload: { iv: Uint8Array; ciphertext: ArrayBuffer }) {
    this.payloads.set(key, { iv: new Uint8Array(payload.iv), ciphertext: payload.ciphertext.slice(0) });
  }
  async deletePayload(key: string) { this.payloads.delete(key); }
  async deleteScope(scope: string) {
    for (const record of [...this.records.values()]) {
      if (record.scope === scope) { this.records.delete(record.key); this.payloads.delete(record.key); }
    }
    this.keys.delete(scope);
  }
  async deleteScopesExcept(scope: string) {
    for (const key of [...this.keys.keys()]) if (key !== scope) await this.deleteScope(key);
  }
  close() {}
}

const envelopeBytes=(tag='A')=>new Uint8Array([1,...new Uint8Array(28),...webpBytes(tag)]);
const input = (mediaId: string, variant: 'preview' | 'original' = 'preview', digest = 'a'.repeat(64)) => ({ mediaId, variant, digest, source:'fixture' });

test('encrypted media cache round-trips only ciphertext and restores only the server envelope', async () => {
  const store = new MemoryStore();
  const cache = new EncryptedMediaCache(store, mediaCacheLimits, () => 1000);
  await cache.activateScope('account:device');
  const plain = envelopeBytes('hello');
  assert.equal(await cache.write(input('m1'), new Blob([plain], { type: 'application/octet-stream' })), true);
  const record = [...store.records.values()][0]!;
  const payload = store.payloads.get(record.key)!;
  assert.equal(record.bytes, plain.byteLength-29);
  assert.ok(Buffer.from(payload.ciphertext).length > plain.byteLength);
  assert.equal(Buffer.from(payload.ciphertext).includes(Buffer.from(plain)), false, 'plaintext must not be stored');
  assert.equal(record.key, mediaCacheStorageKey('account:device', 'm1', 'preview'));
  const restored = await cache.read(input('m1'));
  assert.ok(restored);
  assert.equal(restored!.type, 'application/octet-stream');
  assert.deepEqual(new Uint8Array(await restored!.arrayBuffer()), plain);
  assert.equal((await cache.stats()).entries, 1);
});

test('a ticket for another attachment can reuse only the matching ciphertext without copying or moving its owner', async () => {
  const store = new MemoryStore();
  const cache = new EncryptedMediaCache(store);
  await cache.activateScope('account:device');
  const original = { ...input('first'), source: await cacheSource('chat', 1) };
  const alias = { ...input('second'), source: await cacheSource('chat', 2) };
  const bytes = envelopeBytes();
  await cache.write(original, new Blob([bytes]));
  assert.equal(await cache.read(alias), null);
  assert.equal(await cache.read({ ...alias, variant:'original' }, undefined, true), null);
  assert.equal(await cache.read({ ...alias, digest:'b'.repeat(64) }, undefined, true), null);
  const reload = new EncryptedMediaCache(store);
  await reload.activateScope('account:device');
  assert.deepEqual(new Uint8Array(await (await reload.read(alias, undefined, true))!.arrayBuffer()), bytes);
  assert.equal(store.payloads.size, 1);
  assert.equal(store.records.size, 1);
  await reload.revoke('chat', [2]);
  assert.ok(await reload.read(original));
  await reload.revoke('chat', [1]);
  assert.equal(await reload.read(alias, undefined, true), null);
  await reload.write(original, new Blob([bytes]));
  new Uint8Array([...store.payloads.values()][0]!.ciphertext)[0] ^= 1;
  assert.equal(await reload.read(alias, undefined, true), null);
  assert.equal(store.payloads.size, 0);
});

test('original observers share the index, ignore previews, and detach on unmount and device changes', async () => {
  const store = new MemoryStore();
  const cache = new EncryptedMediaCache(store);
  await cache.activateScope('one');
  const bytes = envelopeBytes();
  const size = bytes.length - 29;
  const payload = new Blob([bytes]);
  await cache.write(input('thumbnail'), payload);
  const seen: string[] = [];
  const stop = cache.watchOriginal(size, () => seen.push('first'));
  cache.watchOriginal(size, () => seen.push('second'));
  cache.watchOriginal(size+1, () => seen.push('other'));
  assert.deepEqual(await cache.originalCandidates(size), []);
  stop();
  await cache.write(input('bad','original'),new Blob([new Uint8Array(bytes.length)]));
  assert.deepEqual(seen, []);
  await cache.write(input('legacy','original'),payload);
  assert.deepEqual(seen, ['second']);
  const reload = new EncryptedMediaCache(store);
  await reload.activateScope('one');
  assert.deepEqual((await reload.originalCandidates(size)).map(row=>row.mediaId), ['legacy']);
  await cache.activateScope('two');
  assert.deepEqual(await cache.originalCandidates(size), []);
  await cache.write(input('fresh','original'),payload);
  assert.deepEqual(seen, ['second']);
});

test('digest changes and tampered ciphertext never return a stale cache entry', async () => {
  const store = new MemoryStore();
  const cache = new EncryptedMediaCache(store, mediaCacheLimits, () => 2000);
  await cache.activateScope('account:device');
  await cache.write(input('m2'), new Blob([envelopeBytes()]));
  assert.equal(await cache.read(input('m2', 'preview', 'b'.repeat(64))), null);
  assert.equal((await cache.stats()).entries, 0, 'mismatched digest removes the stale record');
  await cache.write(input('m3'), new Blob([envelopeBytes('three')]));
  const record = [...store.records.values()][0]!;
  const payload = store.payloads.get(record.key)!;
  new Uint8Array(payload.ciphertext)[0] ^= 0xff;
  assert.equal(await cache.read(input('m3')), null);
  assert.equal((await cache.stats()).entries, 0, 'tampered ciphertext is removed');
});

test('scope changes clear other scopes and logout clears the active key and records', async () => {
  const store = new MemoryStore();
  const cache = new EncryptedMediaCache(store, mediaCacheLimits, () => 3000);
  await cache.activateScope('account-a:device-a');
  await cache.write(input('a'), new Blob([envelopeBytes('a')]));
  const orphan = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await store.putKey('orphan-scope', orphan);
  await cache.activateScope('account-b:device-b');
  assert.equal(await cache.read(input('a')), null);
  assert.equal(store.keys.has('account-a:device-a'), false);
  assert.equal(store.keys.has('orphan-scope'), false, 'scope cleanup also removes keys without records');
  await cache.write(input('b'), new Blob([envelopeBytes('b')]));
  await cache.leaveScope();
  assert.equal(store.records.size, 0);
  assert.equal(store.keys.size, 0);
  assert.equal(await cache.read(input('b')), null);
});

test('encrypted cache evicts least recently used entries at byte and entry limits', async () => {
  const store = new MemoryStore();
  let now = 10;
  const cache = new EncryptedMediaCache(store, { maxBytes: 160, maxEntries: 2 }, () => now++);
  await cache.activateScope('account:device');
  await cache.write(input('old'), new Blob([envelopeBytes('1234567890')]));
  await cache.write(input('middle'), new Blob([envelopeBytes('1234567890')]));
  assert.equal((await cache.stats()).entries, 2);
  now = 100;
  assert.ok(await cache.read(input('old')));
  await cache.write(input('new'), new Blob([envelopeBytes('1234567890')]));
  const left = (await cache.list()).map(entry => entry.mediaId).sort();
  assert.deepEqual(left, ['new', 'old'], 'middle is evicted after old was touched');
  await cache.write(input('middle'), new Blob([envelopeBytes('1234567890')]));
  assert.ok((await cache.stats()).entries <= 2);
  assert.ok((await cache.stats()).bytes <= 160);
});

test('time-based cleanup and pure cache helpers are bounded and deterministic', async () => {
  const store = new MemoryStore();
  let now = 1000;
  const cache = new EncryptedMediaCache(store, mediaCacheLimits, () => now);
  await cache.activateScope('account:device');
  await cache.write(input('one'), new Blob([envelopeBytes('one')]));
  now = 5000;
  await cache.write(input('two'), new Blob([envelopeBytes('two')]));
  now = 10000;
  assert.equal(await cache.clearOlderThan(6000), 1);
  assert.deepEqual((await cache.list()).map(entry => entry.mediaId), ['two']);
  assert.equal(cacheCutoff(10000, 6000), 4000);
  assert.equal(isWebpBytes(webpBytes()), true);
  assert.equal(isWebpBytes(new TextEncoder().encode('not webp at all')), false);
  assert.notDeepEqual(mediaCacheAad('a', 'm', 'preview', 'd'), mediaCacheAad('b', 'm', 'preview', 'd'));
});

test('unavailable storage fails soft and rejects unwrapped payloads', async () => {
  const broken: MediaCacheStore = (() => {
    const base = new MemoryStore();
    return { ...base, getKey: async () => { throw new Error('blocked'); }, listRecords: async () => { throw new Error('blocked'); },
      getRecord: async () => { throw new Error('blocked'); }, putRecord: async () => { throw new Error('blocked'); } } as unknown as MediaCacheStore;
  })();
  const cache = new EncryptedMediaCache(broken, mediaCacheLimits, () => 1);
  await cache.activateScope('account:device');
  assert.equal(await cache.write(input('m'), new Blob([envelopeBytes()])), false);
  assert.equal(await cache.read(input('m')), null);
  assert.ok(await cache.read(input('alias'), undefined, true));
  assert.equal(await cache.read(input('alias', 'original'), undefined, true), null);
  const fallback = new Blob([envelopeBytes()]);
  assert.equal(await cache.write(input('unpersisted','original'), fallback), false);
  assert.deepEqual((await cache.originalCandidates(fallback.size-29)).map(row=>row.mediaId),['unpersisted']);
  assert.ok(await cache.read(input('repeat','original'),undefined,true));
  await cache.leaveScope();
  await cache.activateScope('account:other-device');
  assert.equal(await cache.read(input('alias'), undefined, true), null);
  assert.deepEqual(await cache.originalCandidates(fallback.size-29),[]);
  assert.equal((await cache.stats()).available, false);
  const store = new MemoryStore();
  const good = new EncryptedMediaCache(store, mediaCacheLimits, () => 1);
  await good.activateScope('account:device');
  assert.equal(await good.write(input('bad'), new Blob([new TextEncoder().encode('not webp')])), false);
  assert.equal(await good.write(input('raw'),new Blob([webpBytes('unsealed')])),false);
  assert.equal(store.records.size, 0);
});
test('message invalidation evicts all variants only for that conversation and sequence',async()=>{
  const store=new MemoryStore(),cache=new EncryptedMediaCache(store);
  await cache.activateScope('account:device');
  const source=await cacheSource('CHAT',5);
  for(const variant of ['preview','original'] as const){
    await cache.write({...input('m',variant),source},new Blob([envelopeBytes()]));
  }
  await cache.write({...input('other'),source:await cacheSource('else',5)},new Blob([envelopeBytes()]));
  await cache.revoke('chat',[4,5]);
  assert.deepEqual((await cache.list()).map(row=>row.mediaId),['other']);
  assert.equal(store.payloads.size,1);
});
test('a transient storage quota error cleans the partial write and retries once', async () => {
  class QuotaOnceStore extends MemoryStore {
    failed = false;
    override async putPayload(key: string, payload: { iv: Uint8Array; ciphertext: ArrayBuffer }) {
      if (!this.failed) {
        this.failed = true;
        const error = new Error('quota');
        error.name = 'QuotaExceededError';
        throw error;
      }
      return super.putPayload(key, payload);
    }
  }
  const store = new QuotaOnceStore();
  const cache = new EncryptedMediaCache(store, mediaCacheLimits, () => 1);
  await cache.activateScope('account:device');
  assert.equal(await cache.write(input('retry'), new Blob([envelopeBytes('retry')])), true);
  assert.equal((await cache.stats()).entries, 1);
  assert.ok(await cache.read(input('retry')));
});
