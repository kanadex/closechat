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
const REQUESTS_PER_MINUTE = [350, 330, 240] as const; // original, visible preview, prefetch
const PREVIEW_CACHE_ENTRIES = 512;
const PREVIEW_CACHE_BYTES = 64 * MiB;
const ORIGINAL_CACHE_ENTRIES = 16;
const ORIGINAL_CACHE_BYTES = 64 * MiB;
interface CacheBucket {
  entries: Map<string, { blob: Blob; bytes: number; used: number; url?: string }>;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
}
function evict(bucket: CacheBucket, id: string) {
  const entry = bucket.entries.get(id);
  if (!entry) return;
  if (entry.url) URL.revokeObjectURL(entry.url);
  bucket.entries.delete(id);
  bucket.bytes -= entry.bytes;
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
  private inFlight = new Set<AbortController>();
  private batchStarts: number[] = [];

  constructor(download: Download, cooldown: () => number, batch?: () => Batch | undefined) {
    this.batch = batch;
    this.download = download;
    this.cooldown = cooldown;
  }

  has(id: string, variant: Variant) { return this.bucket(id, variant).entries.has(id); }

  // Reading a warm cover during render must not allocate a URL or move the LRU.
  // The subscription still records use. Only immutable pack previews share URLs.
  packCover(id: string) {
    const entry = this.caches.preview.entries.get(id);
    return entry?.url ? {url:entry.url,blob:entry.blob} : undefined;
  }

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
        evict(bucket,id);
      }
    }
  }

  dispose() {
    clearTimeout(this.wake);
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
    for(const task of this.tasks.values()){
      task.listeners.clear();
      task.controller.abort();
      task.reject?.();
    }
    this.tasks.clear();
    for (const bucket of [...Object.values(this.caches),this.packAnimations]) {
      for (const id of bucket.entries.keys()) evict(bucket,id);
    }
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
    return task.ticket === undefined && !task.display
      && task.cacheOnly !== true && task.id.startsWith('pack-');
  }

  private async prepare(batch: Batch, tasks: Task[], now: number) {
    this.starts.push(now);
    this.batchStarts.push(now);
    const controller = new AbortController();
    this.inFlight.add(controller);
    for (const task of tasks) task.preparing = true;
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
      this.requestPump();
    }
  }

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
    // Sample each visibility callback once. Stable FIFO within a priority, even
    // while dozens of decodes finish and new rows enter the viewport.
    const ordered: Task[][] = [[], [], []];
    for (const task of this.tasks.values()) ordered[this.rank(task)]!.push(task);
    // A ticket already admitted can continue to reserve/read during a new-ticket cooldown.
    for (const queue of ordered) {
      for (const task of queue) {
        if (!task.grant) continue;
        const lane = this.windowFor(task);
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
    const batch = this.batch?.();
    const originals: Task[] = [], previews: Task[] = [], nearby: Task[] = [];
    const waiting = [originals, previews, nearby];
    let buffered = 0, foreground = 0;
    for (const [rank, queue] of ordered.entries()) {
      const cap = REQUESTS_PER_MINUTE[rank]!;
      for (const task of queue) {
        if (task.ticket !== undefined) {
          buffered++;
          if (rank < 2) foreground++;
        }
        if (task.running || task.preparing) continue;
        const lane = this.windowFor(task);
        if (task.ticket === undefined && this.starts.length >= cap) {
          wake = Math.min(wake, this.starts[this.starts.length - cap]! + 60000 - now);
          continue;
        }
        if (batch && this.canBatch(task)) {
          waiting[rank]!.push(task);
          continue;
        }
        if (lane.active >= lane.limit || (rank === 2 && lane.active >= 2)) continue;
        task.running = true;
        lane.active++;
        if (task.ticket === undefined) this.starts.push(now);
        void this.fetch(task);
      }
    }

    // A ready prefetch must not hold up a newly visible row. Fill both WS slots
    // directly from this subscription turn, waking only for an exhausted budget.
    if (batch && this.inFlight.size < 2 && foreground < MAX_PACK_TICKETS) {
      const pending = [...previews, ...originals];
      if (buffered < MAX_PACK_TICKETS && (pending.length || this.lanes.preview.active < 2)) {
        pending.push(...nearby);
      }
      while (this.batchStarts.length && this.batchStarts[0]! <= now - 1000) this.batchStarts.shift();
      while (pending.length && this.inFlight.size < 2) {
        if (this.batchStarts.length >= 8) {
          wake = Math.min(wake, this.batchStarts[0]! + 1000 - now);
          break;
        }
        const cap = REQUESTS_PER_MINUTE[this.rank(pending[0]!)]!;
        if (this.starts.length >= cap) {
          wake = Math.min(wake, this.starts[this.starts.length - cap]! + 60000 - now);
          break;
        }
        void this.prepare(batch, pending.splice(0, MAX_PACK_TICKETS), now);
      }
    }
    if (Number.isFinite(wake)) this.wake = setTimeout(() => this.requestPump(), Math.ceil(wake));
  }

  private remember(variant: Variant, id: string, blob: Blob) {
    const bucket = this.bucket(id, variant);
    if (blob.size > bucket.maxBytes) return;
    evict(bucket,id);
    const cover = variant === 'preview' && id.startsWith('pack-');
    bucket.entries.set(id, {blob, bytes:blob.size, used:Date.now(), ...(cover && {url:URL.createObjectURL(blob)})});
    bucket.bytes += blob.size;
    while (bucket.entries.size > bucket.maxEntries || bucket.bytes > bucket.maxBytes) {
      const oldest = bucket.entries.keys().next();
      if (oldest.done) break;
      evict(bucket,oldest.value);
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
