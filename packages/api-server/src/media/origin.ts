/*
 * Immutable, host-owned artifacts only. Consumers authorize every reference and
 * supply a trusted content identity, a lazy sealer and an independent verifier.
 * This layer never opens a URL, chooses a bucket or holds an account/device key.
 */
import { createHash } from 'node:crypto';
import type { MediaStore } from './storage.ts';

export interface MediaOrigin {
  key: string;
  size: number;
  seal(): Buffer;
  verify(bytes: Buffer): boolean;
}

export interface OriginObject {
  backend: string;
  bytes: Buffer;
  sha256: string;
}

const legacy = /^packs\/[a-f0-9]{64}\/(?:original|preview)\.enc$/;
const addressed = /^origins\/[a-z][a-z0-9_-]{0,31}\/[a-f0-9]{64}\/[a-z][a-z0-9_-]{0,31}\.enc$/;
const budget = 16 * 1024 * 1024;
const freshness = 60_000;
const concurrency = 8;
const maxPending = 128;

export function isOriginKey(key:string) {
  return legacy.test(key) || addressed.test(key);
}

type Route = (visit: (store: MediaStore) => Promise<OriginObject>) => Promise<OriginObject>;
type Job = {size:number; result:Promise<OriginObject>};
type Replica = {object:OriginObject; until:number};

export class MediaOrigins {
  private readonly route: Route;
  private readonly current: (backend:string) => boolean;
  private readonly cache = new Map<string, Replica>();
  private readonly jobs = new Map<string, Job>();
  private readonly waiters: Array<() => void> = [];
  private active = 0;
  private bytes = 0;
  private closing = false;

  constructor(route:Route, current:(backend:string)=>boolean) {
    this.route = route;
    this.current = current;
  }

  async close() {
    this.closing = true;
    await Promise.allSettled(Array.from(this.jobs.values(), job=>job.result));
    this.cache.clear();
    this.bytes = 0;
  }

  /** Ticket reuse never bypasses backend recovery or an in-flight repair.
   * Relay and materialization must check the actual object again. */
  async resolve(source:MediaOrigin, purpose:'ticket'|'read'): Promise<OriginObject> {
    const {key, size} = source;
    if (this.closing) throw Error('media_origin_closed');
    if (!isOriginKey(key) || !Number.isSafeInteger(size) || size <= 29 || size > budget)
      throw Error('invalid_media_origin');
    const running = this.jobs.get(key);
    if (running) {
      if (running.size !== size) throw Error('media_origin_conflict');
      return running.result;
    }
    const old = this.cache.get(key);
    if (old && old.object.bytes.length !== size) throw Error('media_origin_conflict');
    if (old && purpose === 'ticket' && old.until > Date.now() && this.current(old.object.backend)) {
      this.cache.delete(key);
      this.cache.set(key, old);
      return old.object;
    }
    if (this.jobs.size >= maxPending) throw Error('media_origin_busy');
    const result = this.fill(source, old?.object);
    this.jobs.set(key, {size, result});
    try {
      const object = await result;
      if (old && this.cache.delete(key)) this.bytes -= old.object.bytes.length;
      this.cache.set(key, {object, until: Date.now() + freshness});
      this.bytes += object.bytes.length;
      while (this.cache.size > 768 || this.bytes > budget) {
        const [name, entry] = this.cache.entries().next().value!;
        this.cache.delete(name);
        this.bytes -= entry.object.bytes.length;
      }
      return object;
    } catch (error) {
      if (old) old.until = 0;
      throw error;
    } finally {
      this.jobs.delete(key);
    }
  }

  private async fill(source: MediaOrigin, previous?: OriginObject) {
    if (this.active >= concurrency)
      await new Promise<void>(resolve => this.waiters.push(resolve));
    else this.active++;
    try {
      return await this.route(store => this.publish(store,source,previous));
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async publish(store: MediaStore, source: MediaOrigin, previous?: OriginObject): Promise<OriginObject> {
    const {key, size} = source;
    const verify = (bytes: Buffer) => {
      if (bytes.length !== size) throw Error('media_size_mismatch');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== previous?.sha256 && !source.verify(bytes)) throw Error('invalid_origin_object');
      return {backend:store.id, bytes, sha256};
    };
    const stored = await store.get(key, size);
    if (stored) return verify(stored);
    // Keeping the verified envelope preserves outstanding tickets during repair.
    const candidate = verify(previous?.bytes ?? source.seal());
    try {
      await store.put(key, candidate.bytes);
      return candidate;
    } catch (error) {
      // A conditional write can lose to another node with a different nonce.
      const winner = await store.get(key, size);
      if (!winner) throw error;
      return verify(winner);
    }
  }
}
