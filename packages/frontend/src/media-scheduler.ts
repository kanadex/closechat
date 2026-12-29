/* Scheduling is local to a device key. Ticket admission and ciphertext reservations
 * are separate: the authenticated ticket is the first trustworthy size estimate. */
import { MAX_PACK_TICKETS, type PackRequest, type StickerDownloadTicket } from '@closechat/shared/protocol';

type Batch = (items: PackRequest[], signal: AbortSignal) => Promise<(StickerDownloadTicket | null)[]>;
type Variant = 'preview' | 'original';
type Consumer = (blob: Blob | null) => void;
export type CacheMode = boolean | 'inspect';
type Download = (id: string, variant: Variant, signal: AbortSignal, reserve: (bytes: number) => Promise<void>, display?:string, cacheOnly?:CacheMode, ticket?: StickerDownloadTicket | null) => Promise<Blob>;
type Task = { refreshed?: boolean; ticket?: StickerDownloadTicket | null; preparing?: boolean; cacheOnly:CacheMode; name:string; display:string|undefined; id: string; variant: Variant; controller: AbortController; listeners: Map<Consumer, () => boolean>;
  running: boolean; retries: number; bytes: number; grant?: () => void; reject?: () => void };
const MiB = 1024 ** 2;
const PREVIEW_CACHE_ENTRIES = 512;
const PREVIEW_CACHE_BYTES = 64 * MiB;
const ORIGINAL_CACHE_ENTRIES = 16;
const ORIGINAL_CACHE_BYTES = 64 * MiB;
interface CacheBucket {
  entries: Map<string, { blob: Blob; bytes: number; used: number }>;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
}
function lane(max: number, budget: number) {
  return { max, budget, limit: max, active: 0, bytes: 0, successes: 0, reducedUntil: 0 };
}

export class MediaScheduler {
  private lanes = { preview: lane(8, 4 * MiB), original: lane(2, 20 * MiB) };
  // Only pre-authorised, bounded TGS tracks share this small-object window.
  private tracks = lane(8, MiB);
  private windowFor(task: Task) {
    return task.variant === 'original' && task.ticket?.mime === 'application/x-tgsticker'
      ? this.tracks : this.lanes[task.variant];
  }
  private tasks = new Map<string, Task>();
  private caches: Record<Variant, CacheBucket> = {
    preview: { entries: new Map(), bytes: 0, maxEntries: PREVIEW_CACHE_ENTRIES, maxBytes: PREVIEW_CACHE_BYTES },
    original: { entries: new Map(), bytes: 0, maxEntries: ORIGINAL_CACHE_ENTRIES, maxBytes: ORIGINAL_CACHE_BYTES },
  };
  // A TGS is at most 64 KiB. Keep one full pack warm without evicting the 16 large GIFs.
  private packAnimations: CacheBucket = { entries: new Map(), bytes: 0, maxEntries: 512, maxBytes: 16 * MiB };
  private bucket(id:string, variant:Variant) {
    return variant === 'original' && id.startsWith('pack-') ? this.packAnimations : this.caches[variant];
  }
  private starts: number[] = [];
  private resumeAt = 0;
  private wake?: ReturnType<typeof setTimeout>;
  private download: Download;
  private cooldown: () => number;

  private batch: (() => Batch | undefined) | undefined;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private inFlight = new Set<AbortController>();
  private nextBatch = 0;

  constructor(download: Download, cooldown: () => number, batch?: () => Batch | undefined) {
    this.batch = batch;
    this.download = download;
    this.cooldown = cooldown;
  }

  has(id: string, variant: Variant) { return this.bucket(id, variant).entries.has(id); }

  subscribe(id: string, variant: Variant, listener: Consumer, visible: () => boolean, display?:string, cacheOnly:CacheMode = false) {
    const name = JSON.stringify([variant, id, display, cacheOnly]);
    const bucket = this.bucket(id, variant);
    const cached = !display && cacheOnly !== 'inspect' && bucket.entries.get(id);
    if (cached) {
      cached.used = Date.now();
      bucket.entries.delete(id);
      bucket.entries.set(id, cached);
      listener(cached.blob);
      return () => {};
    }
    let task = this.tasks.get(name);
    if (!task) {
      task = { cacheOnly, name, display, id, variant, controller: new AbortController(), listeners: new Map(), running: false, retries: 0, bytes: 0 };
      this.tasks.set(name, task);
    }
    const current = task;
    current.listeners.set(listener, visible);
    if (id.startsWith('pack-') && this.batch) this.requestPump();
    else this.pump();
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size || this.tasks.get(name) !== current) return;
      this.tasks.delete(name);
      current.controller.abort();
      current.reject?.();
      this.requestPump();
    };
  }

  clearBefore(cutoff: number) {
    if (cutoff === Infinity) {
      const pending = Array.from(this.tasks.values()).flatMap(task => Array.from(task.listeners.keys()));
      this.dispose();
      for (const notify of pending) notify(null);
      return;
    }
    for (const bucket of [...Object.values(this.caches), this.packAnimations]) {
      for (const [id, entry] of bucket.entries) {
        if (entry.used >= cutoff) continue;
        bucket.entries.delete(id);
        bucket.bytes -= entry.bytes;
      }
    }
  }

  dispose() {
    clearTimeout(this.wake);
    clearTimeout(this.batchTimer);
    delete this.batchTimer;
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
    for(const task of this.tasks.values()){
      task.listeners.clear();
      task.controller.abort();
      task.reject?.();
    }
    this.tasks.clear();
    for(const bucket of [...Object.values(this.caches),this.packAnimations]){bucket.entries.clear();bucket.bytes=0;}
  }

  private scheduled = false;
  requestPump() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(()=>{
      this.scheduled = false;
      this.pump();
    });
  }

  private rank(task: Task) {
    if (task.variant === 'original') return 0;
    for (const visible of task.listeners.values()) if (visible()) return 1;
    return 2;
  }

  private reserve(task: Task, bytes: number) {
    task.controller.signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      task.bytes = bytes;
      task.grant = resolve;
      task.reject = () => reject(task.controller.signal.reason);
      this.requestPump();
    });
  }

  private canBatch(task: Task) {
    return !task.running && !task.preparing && task.ticket === undefined && !task.display
      && task.cacheOnly !== true && task.id.startsWith('pack-');
  }

  // Collect one paint's subscriptions. Don't hold a transfer lane while waiting for tickets.
  private async prepare() {
    delete this.batchTimer;
    const batch = this.batch?.();
    const now = performance.now();
    const ticketRank = (task:Task) => task.variant==='preview' && this.rank(task)===1 ? 0 : this.rank(task)+1;
    const tasks = [...this.tasks.values()].filter(task => this.canBatch(task))
      .sort((a,b) => ticketRank(a)-ticketRank(b)).slice(0, MAX_PACK_TICKETS);
    if (!batch || !tasks.length || now < this.resumeAt || this.cooldown() > 0
      || this.starts.length >= this.cap(tasks[0]!)) return this.pump();
    this.starts.push(now);
    this.nextBatch = now + 125;
    const controller = new AbortController();
    this.inFlight.add(controller);
    for (const task of tasks) task.preparing = true;
    this.pump();
    try {
      // Inspect and display can share the grant, never the result of a download.
      const indices = new Map<string, number>();
      const requests: PackRequest[] = [];
      const positions = tasks.map(({id, variant}) => {
        const key = id + '/' + variant;
        const index = indices.get(key);
        if (index !== undefined) return index;
        indices.set(key, requests.length);
        return requests.push([id, variant]) - 1;
      });
      const tickets = await batch(requests, controller.signal);
      if (tickets.length !== requests.length) throw Error('invalid_pack_tickets');
      for (const [i, task] of tasks.entries()) {
        if (!task.controller.signal.aborted) task.ticket = tickets[positions[i]!]!;
      }
    } catch (error) {
      for (const task of tasks) {
        if (task.controller.signal.aborted || this.retry(task, error)) continue;
        this.tasks.delete(task.name);
        for (const notify of task.listeners.keys()) notify(null);
      }
    } finally {
      for (const task of tasks) delete task.preparing;
      this.inFlight.delete(controller);
      this.pump();
    }
  }

  private cap(task: Task) { return [350, 330, 240][this.rank(task)]!; }

  private retry(task: Task, error: unknown) {
    const e = error as { status?: number; retryAfterMs?: number; name?: string };
    if (e?.name !== 'TimeoutError' && ![0,408,429,503].includes(e?.status ?? -1)) return false;
    const lane = this.windowFor(task);
    const now = performance.now();
    if (now >= lane.reducedUntil) {
      lane.limit = Math.max(1, Math.floor(lane.limit / 2));
      lane.reducedUntil = now + 1000;
      lane.successes = 0;
    }
    const wait = e.retryAfterMs || Math.min(60000, 2000 * 2 ** task.retries);
    this.resumeAt = Math.max(this.resumeAt, now + wait + 150);
    return task.retries++ < 3;
  }

  pump() {
    clearTimeout(this.wake);
    if (!this.tasks.size) return;
    const now = performance.now();
    while (this.starts.length && this.starts[0]! <= now - 60000) this.starts.shift();
    const ordered = [...this.tasks.values()].sort((a, b) => this.rank(a) - this.rank(b));
    // A ticket already admitted can continue to reserve/read during a new-ticket cooldown.
    for (const task of ordered) {
      const lane = this.windowFor(task);
      if (task.grant) {
        // A valid oversized preview can run alone, never alongside other transfers.
        if (lane.bytes && lane.bytes + task.bytes > lane.budget) continue;
        lane.bytes += task.bytes;
        task.grant();
        delete task.grant;
        delete task.reject;
      }
    }
    const delay = Math.max(this.cooldown(), this.resumeAt - now);
    if (delay > 0) {
      this.wake = setTimeout(() => this.pump(), Math.ceil(delay));
      return;
    }
    let wake = Infinity;
    const batching = !!this.batch?.();
    const buffered = batching ? ordered.filter(task => task.ticket !== undefined).length : 0;
    for (const task of ordered) {
      if (task.grant) continue;
      const lane = this.windowFor(task);
      if (task.running || task.preparing) continue;
      const rank = this.rank(task);
      if (rank === 2 && lane.active >= 2) continue;
      const cap = this.cap(task);
      if (task.ticket === undefined && this.starts.length >= cap) {
        wake = Math.min(wake, this.starts[this.starts.length - cap]! + 60000 - now);
        continue;
      }
      if (batching && this.canBatch(task)) {
        if (!this.batchTimer && this.inFlight.size < 2 && buffered < MAX_PACK_TICKETS) {
          this.batchTimer = setTimeout(() => void this.prepare(), Math.max(16, this.nextBatch - now));
        }
        continue;
      }
      if (lane.active >= lane.limit) continue;
      task.running = true;
      lane.active++;
      if (task.ticket === undefined) this.starts.push(now);
      void this.fetch(task);
    }
    if (Number.isFinite(wake)) this.wake = setTimeout(() => this.pump(), Math.ceil(wake));
  }

  private remember(variant: Variant, id: string, blob: Blob) {
    const bucket = this.bucket(id, variant);
    if (blob.size > bucket.maxBytes) return;
    const previous = bucket.entries.get(id);
    if (previous) { bucket.entries.delete(id); bucket.bytes -= previous.bytes; }
    bucket.entries.set(id, { blob, bytes: blob.size, used: Date.now() });
    bucket.bytes += blob.size;
    while (bucket.entries.size > bucket.maxEntries || bucket.bytes > bucket.maxBytes) {
      const oldest = bucket.entries.entries().next().value;
      if (!oldest) break;
      bucket.entries.delete(oldest[0]);
      bucket.bytes -= oldest[1].bytes;
    }
  }

  private async fetch(task: Task) {
    const { id, variant, controller, listeners } = task;
    const lane = this.windowFor(task);
    let blob: Blob | null = null;
    let retry = false;
    try {
      blob = await this.download(id, variant, controller.signal, bytes => this.reserve(task, bytes),task.display,task.cacheOnly,task.ticket);
      if (blob && task.cacheOnly !== 'inspect' && !task.display && !controller.signal.aborted) this.remember(variant, id, blob);
      if (!controller.signal.aborted && ++lane.successes >= lane.limit) {
        lane.limit = Math.min(lane.limit + 1, lane.max);
        lane.successes = 0;
      }
    } catch (error) {
      // A second node may have repaired the same immutable object under a fresh envelope.
      if (task.ticket && !task.refreshed && error instanceof Error && error.message === 'invalid_image_digest') {
        task.refreshed = true;
        retry = !controller.signal.aborted;
      } else retry = !controller.signal.aborted && this.retry(task, error);
      delete task.ticket;
    } finally {
      lane.active--;
      if (!task.grant) lane.bytes -= task.bytes;
      task.bytes = 0;
      task.running = false;
      if (!controller.signal.aborted && !retry) {
        if (this.tasks.get(task.name) === task) this.tasks.delete(task.name);
        for (const notify of listeners.keys()) notify(blob);
      }
      this.requestPump();
    }
  }
}
