/* Scheduling is local to a device key. Ticket admission and ciphertext reservations
 * are separate: the authenticated ticket is the first trustworthy size estimate. */
type Variant = 'preview' | 'original';
type Consumer = (blob: Blob | null) => void;
type Download = (id: string, variant: Variant, signal: AbortSignal, reserve: (bytes: number) => Promise<void>) => Promise<Blob>;
type Task = { id: string; variant: Variant; controller: AbortController; listeners: Map<Consumer, () => boolean>;
  running: boolean; retries: number; bytes: number; grant?: () => void; reject?: () => void };
const MiB = 1024 ** 2;
const PREVIEW_CACHE_ENTRIES = 64;
const PREVIEW_CACHE_BYTES = 16 * MiB;
function lane(max: number, budget: number) {
  return { max, budget, limit: max, active: 0, bytes: 0, successes: 0, reducedUntil: 0 };
}

export class MediaScheduler {
  private lanes = { preview: lane(8, 4 * MiB), original: lane(2, 20 * MiB) };
  private tasks = new Map<string, Task>();
  private cache = new Map<string, { blob: Blob; bytes: number }>();
  private cacheBytes = 0;
  private starts: number[] = [];
  private resumeAt = 0;
  private wake?: ReturnType<typeof setTimeout>;
  private download: Download;
  private cooldown: () => number;

  constructor(download: Download, cooldown: () => number) {
    this.download = download;
    this.cooldown = cooldown;
  }

  subscribe(id: string, variant: Variant, listener: Consumer, visible: () => boolean) {
    const name = variant + id;
    const cached = this.cache.get(name);
    if (cached) {
      this.cache.delete(name);
      this.cache.set(name, cached);
      listener(cached.blob);
      return () => {};
    }
    let task = this.tasks.get(name);
    if (!task) {
      task = { id, variant, controller: new AbortController(), listeners: new Map(), running: false, retries: 0, bytes: 0 };
      this.tasks.set(name, task);
    }
    const current = task;
    current.listeners.set(listener, visible);
    this.pump();
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size || this.tasks.get(name) !== current) return;
      this.tasks.delete(name);
      current.controller.abort();
      current.reject?.();
      this.pump();
    };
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
      this.pump();
    });
  }

  pump() {
    clearTimeout(this.wake);
    if (!this.tasks.size) return;
    const now = performance.now();
    while (this.starts.length && this.starts[0]! <= now - 60000) this.starts.shift();
    const ordered = [...this.tasks.values()].sort((a, b) => this.rank(a) - this.rank(b));
    // A ticket already admitted can continue to reserve/read during a new-ticket cooldown.
    for (const task of ordered) {
      const lane = this.lanes[task.variant];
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
    for (const task of ordered) {
      if (task.grant) continue;
      const lane = this.lanes[task.variant];
      if (task.running || lane.active >= lane.limit) continue;
      const rank = this.rank(task);
      if (rank === 2 && lane.active >= 2) continue;
      const cap = [350, 330, 240][rank]!;
      if (this.starts.length >= cap) {
        wake = Math.min(wake, this.starts[this.starts.length - cap]! + 60000 - now);
        continue;
      }
      task.running = true;
      lane.active++;
      this.starts.push(now);
      void this.fetch(task);
    }
    if (Number.isFinite(wake)) this.wake = setTimeout(() => this.pump(), Math.ceil(wake));
  }

  private remember(name: string, blob: Blob) {
    if (blob.size > PREVIEW_CACHE_BYTES) return;
    const previous = this.cache.get(name);
    if (previous) { this.cache.delete(name); this.cacheBytes -= previous.bytes; }
    this.cache.set(name, { blob, bytes: blob.size });
    this.cacheBytes += blob.size;
    while (this.cache.size > PREVIEW_CACHE_ENTRIES || this.cacheBytes > PREVIEW_CACHE_BYTES) {
      const oldest = this.cache.entries().next().value;
      if (!oldest) break;
      this.cache.delete(oldest[0]);
      this.cacheBytes -= oldest[1].bytes;
    }
  }

  private async fetch(task: Task) {
    const { id, variant, controller, listeners } = task;
    const lane = this.lanes[variant];
    let blob: Blob | null = null;
    let retry = false;
    try {
      blob = await this.download(id, variant, controller.signal, bytes => this.reserve(task, bytes));
      if (blob && variant === 'preview' && !controller.signal.aborted) this.remember(variant + id, blob);
      if (!controller.signal.aborted && ++lane.successes >= lane.limit) {
        lane.limit = Math.min(lane.limit + 1, lane.max);
        lane.successes = 0;
      }
    } catch (error) {
      const e = error as { status?: number; retryAfterMs?: number; name?: string };
      const timeout = e?.name === 'TimeoutError' || e?.status === 408;
      if (!controller.signal.aborted && (e?.status === 429 || timeout || e?.status === 503)) {
        const now = performance.now();
        if (now >= lane.reducedUntil) {
          lane.limit = Math.max(1, Math.floor(lane.limit / 2));
          lane.reducedUntil = now + 1000;
          lane.successes = 0;
        }
        const wait = e.retryAfterMs || Math.min(60000, 2000 * 2 ** task.retries);
        this.resumeAt = Math.max(this.resumeAt, now + wait + 150);
        retry = task.retries++ < 3;
      }
    } finally {
      lane.active--;
      if (!task.grant) lane.bytes -= task.bytes;
      task.bytes = 0;
      task.running = false;
      if (!controller.signal.aborted && !retry) {
        if (this.tasks.get(variant + id) === task) this.tasks.delete(variant + id);
        for (const notify of listeners.keys()) notify(blob);
      }
      this.pump();
    }
  }
}
