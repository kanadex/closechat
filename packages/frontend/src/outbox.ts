/*
 * Stores the browser outbox under an account/device scope. A local, non-extractable
 * key encrypts the draft and every attachment independently of the rotating wire key.
 */
import type { ImageAttachment, MessageContent, MessageReplyHeader, SendMessageBody } from '@closechat/shared/protocol';
import type { ChatSocket } from './socket.ts';
import type { ServerFrame } from '@closechat/shared/protocol';

export interface DraftToSend {
  text: string;
  reply?: MessageReplyHeader;
  /** Bytes rather than File objects: Safari cannot always structured-clone a File over a MessagePort. */
  images: Array<{ data: ArrayBuffer; offset: number; width: number; height: number }>;
}
type Sealed = { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };
type Attachment = Omit<DraftToSend['images'][number], 'data'> & { data: Sealed; size: number; uploaded?: ImageAttachment };
type Entry = { order?: number; scope: string; id: string; conversationId: string; at: number;
  draft: Sealed; images: Attachment[]; failed?: string; failedOnUpload?: boolean };
export type PendingUpload = { index: number; data: ArrayBuffer; offset: number; width: number; height: number };
export type OutboxView = { id: string; conversationId: string; at: number; content: MessageContent;
  uploads: number[]; status: 'uploading' | 'sending' | 'failed'; error?: string; stage: 'upload' | 'send' };

export interface QueueCandidate {
  id: string;
  conversationId: string;
  at: number;
  failed?: string;
  ready: boolean;
  due: number;
}

/**
 * Picks the next message to send: earliest local order first, one per conversation at a
 * time, and media only after its upload finished. A blocked conversation never holds back
 * another one, and a failed entry leaves the queue until the user retries it.
 */
export function nextSendable(items: readonly QueueCandidate[], inFlight: ReadonlySet<string>, now: number): QueueCandidate | undefined {
  let best: QueueCandidate | undefined;
  for (const item of items) {
    if (item.failed || !item.ready || item.due > now || inFlight.has(item.conversationId)) continue;
    if (!best || item.at < best.at || (item.at === best.at && item.id < best.id)) best = item;
  }
  return best;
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
    transaction.onabort = () => reject(transaction.error ?? new Error('outbox_transaction_aborted'));
  });
}

/**
 * Opens the encrypted outbox. WebKit refuses to structured-clone a non-extractable
 * CryptoKey into IndexedDB and raises DataCloneError, which would otherwise break every
 * send on iOS. When the key cannot be stored, the queue keeps working for this page and
 * drops the persistence promise instead of failing the message.
 */
async function openStorage(scope: string): Promise<{ database: IDBDatabase | null; key: CryptoKey; persistent: boolean }> {
  const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  let database: IDBDatabase | null = null;
  try {
    const opening = indexedDB.open('closechat-outbox', 1);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore('keys');
      opening.result.createObjectStore('messages', { keyPath: 'order', autoIncrement: true }).createIndex('scope', 'scope');
    };
    database = await request(opening);
    const transaction = database.transaction('keys', 'readwrite');
    const saved = committed(transaction);
    const keys = transaction.objectStore('keys');
    const stored = await request<CryptoKey | undefined>(keys.get(scope));
    if (!stored) keys.put(generated, scope);
    await saved;
    return { database, key: stored ?? generated, persistent: true };
  } catch {
    database?.close();
    return { database: null, key: generated, persistent: false };
  }
}

export function createOutbox(scope: string, publish: (items: OutboxView[]) => void, connection: () => ChatSocket | undefined,
  onAck?: (clientMsgId: string, seq: number) => void) {
  const storage = openStorage(scope);
  const abort = new AbortController();
  const entries = new Map<string, Entry>();
  const views = new Map<string, OutboxView>();
  const inFlight = new Map<string, { id: string; timer: ReturnType<typeof setTimeout> }>();
  const waitUntil = new Map<string, number>();
  let intake = Promise.resolve();
  let wake: ReturnType<typeof setTimeout> | undefined;
  let scheduled = false;
  const emit = () => { if (!abort.signal.aborted) publish([...views.values()]); };
  const aad = (id: string, field: string) => new TextEncoder().encode(JSON.stringify([scope, id, field]));

  async function seal(id: string, field: string, value: ArrayBuffer): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv, ciphertext: await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(id, field) }, (await storage).key, value) };
  }
  async function open(id: string, field: string, value: Sealed) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.iv, additionalData: aad(id, field) }, (await storage).key, value.ciphertext);
  }
  let memoryOrder = 0;
  async function save(entry: Entry) {
    const { database, persistent } = await storage;
    abort.signal.throwIfAborted();
    if (!persistent || !database) { entry.order = ++memoryOrder; return; }
    const transaction = database.transaction('messages', 'readwrite');
    const saved = committed(transaction);
    const [order] = await Promise.all([request(transaction.objectStore('messages').put(entry)), saved]);
    entry.order = Number(order);
  }
  async function remove(entry: Entry) {
    const { database, persistent } = await storage;
    if (persistent && database) {
      const transaction = database.transaction('messages', 'readwrite');
      const saved = committed(transaction);
      transaction.objectStore('messages').delete(entry.order!);
      await saved;
    }
    entries.delete(entry.id);
    views.delete(entry.id);
    waitUntil.delete(entry.id);
    inFlight.delete(entry.conversationId);
    emit();
  }
  async function project(entry: Entry) {
    const draft = JSON.parse(new TextDecoder().decode(await open(entry.id, 'draft', entry.draft))) as Omit<DraftToSend, 'images'>;
    const inline = entry.images.map((image, index) => ({ offset: image.offset, attachment: image.uploaded ?? {
      id: entry.id + ':' + index, kind: 'image' as const, width: image.width, height: image.height, bytes: image.size, mime: 'image/webp' as const,
    } }));
    views.set(entry.id, { id: entry.id, conversationId: entry.conversationId, at: entry.at,
      content: { text: draft.text, ...(draft.reply ? { reply_to: draft.reply } : {}), ...(inline.length ? { inline_media: inline } : {}) },
      uploads: entry.images.map(image => image.uploaded ? 1 : 0),
      status: entry.failed ? 'failed' : entry.images.some(image => !image.uploaded) ? 'uploading' : 'sending',
      stage: entry.failedOnUpload ? 'upload' : 'send',
      ...(entry.failed ? { error: entry.failed } : {}),
    });
  }
  async function fail(entry: Entry, code: string, stage: 'upload' | 'send') {
    entry.failed = code;
    if (stage === 'upload') entry.failedOnUpload = true;
    try { await save(entry); } finally { await project(entry); emit(); }
  }
  function defer(entry: Entry, ms = 2500) { waitUntil.set(entry.id, Date.now() + ms); }
  function release(conversationId: string) {
    const active = inFlight.get(conversationId);
    if (active) clearTimeout(active.timer);
    inFlight.delete(conversationId);
  }
  function kick() {
    if (scheduled || abort.signal.aborted) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      clearTimeout(wake);
      const socket = connection();
      if (abort.signal.aborted || !socket?.hasSynced || navigator.onLine === false) return;
      const now = Date.now();
      let next = Infinity;
      const candidates: QueueCandidate[] = [];
      for (const entry of entries.values()) {
        const due = waitUntil.get(entry.id) ?? 0;
        if (due > now) { next = Math.min(next, due); continue; }
        candidates.push({ id: entry.id, conversationId: entry.conversationId, at: entry.at,
          ...(entry.failed ? { failed: entry.failed } : {}),
          ready: entry.images.every(image => Boolean(image.uploaded)), due });
      }
      for (;;) {
        const item = nextSendable(candidates, new Set(inFlight.keys()), now);
        if (!item) break;
        const entry = entries.get(item.id);
        candidates.splice(candidates.indexOf(item), 1);
        if (!entry) continue;
        const media = entry.images.map(image => ({ offset: image.offset, media_id: image.uploaded!.id }));
        const leading = media.length === 1 && media[0]?.offset === 0 ? media[0] : undefined;
        const view = views.get(entry.id);
        const payload: SendMessageBody = { text: view?.content.text ?? '',
          ...(leading ? { media_id: leading.media_id } : media.length ? { inline_media: media } : {}),
          ...(view?.content.reply_to ? { reply_to: { reply_to_msg_id: view.content.reply_to.reply_to_msg_id } } : {}),
        };
        try {
          socket.sendMessage(entry.conversationId, payload, entry.id);
          inFlight.set(entry.conversationId, { id: entry.id, timer: setTimeout(() => {
            release(entry.conversationId);
            defer(entry);
            kick();
          }, 12_000) });
        } catch { defer(entry); next = Math.min(next, now + 2500); }
      }
      if (Number.isFinite(next)) wake = setTimeout(kick, Math.max(0, next - Date.now()));
    });
  }
  const initial = storage.then(async ({ database, persistent }) => {
    if (!persistent || !database) { emit(); kick(); return; }
    const rows = await request<Entry[]>(database.transaction('messages').objectStore('messages').index('scope').getAll(scope));
    for (const entry of rows) {
      if (abort.signal.aborted) return;
      await project(entry);
      entries.set(entry.id, entry);
    }
    emit();
    kick();
  });
  void initial.catch(() => undefined);

  function enqueue(id: string, conversationId: string, { text, reply, images }: DraftToSend) {
    const task = intake.then(async () => {
      await initial;
      abort.signal.throwIfAborted();
      if (entries.has(id)) return;
      if (entries.size >= 100 || [...entries.values()].reduce((sum, item) => sum + item.images.reduce((size, image) => size + image.size, 0), 0)
        + images.reduce((sum, image) => sum + image.data.byteLength, 0) > 128 * 1024 * 1024) throw new Error('待发送队列已满');
      const draft = await seal(id, 'draft', new TextEncoder().encode(JSON.stringify({ text, reply })).buffer);
      const sealed = await Promise.all(images.map(async ({ data: bytes, ...image }, index) => ({
        ...image, size: bytes.byteLength, data: await seal(id, String(index), bytes),
      })));
      const entry: Entry = { id, scope, conversationId, at: Date.now(), draft, images: sealed };
      await save(entry);
      await project(entry);
      entries.set(id, entry);
      emit();
      kick();
    });
    intake = task.catch(() => undefined);
    return task;
  }

  return {
    enqueue, kick,
    snapshot: () => [...views.values()],
    /** Decrypted bytes for one entry, so a tab can run the upload pool. */
    async bytes(id: string) {
      const entry = entries.get(id);
      if (!entry) return [];
      const out: PendingUpload[] = [];
      for (const [index, image] of entry.images.entries()) {
        if (image.uploaded) continue;
        out.push({ index, data: await open(id, String(index), image.data), offset: image.offset, width: image.width, height: image.height });
      }
      return out;
    },
    async progress(id: string, index: number, value: number) {
      const view = views.get(id);
      if (!view) return;
      const uploads = [...view.uploads];
      if (Math.floor((uploads[index] ?? 0) * 100) === Math.floor(Math.min(value, 0.99) * 100)) return;
      uploads[index] = Math.min(value, 0.99);
      views.set(id, { ...view, uploads });
      emit();
    },
    async markUploaded(id: string, index: number, attachment: ImageAttachment) {
      const entry = entries.get(id);
      if (!entry) return;
      entry.images[index]!.uploaded = attachment;
      await save(entry);
      await project(entry);
      emit();
      kick();
    },
    async uploadFailed(id: string, code: string) {
      const entry = entries.get(id);
      if (!entry) return;
      await fail(entry, code, 'upload');
    },
    async retry(id: string) {
      const entry = entries.get(id);
      if (!entry?.failed) return;
      if (entry.failedOnUpload) for (const image of entry.images) delete image.uploaded;
      delete entry.failed;
      delete entry.failedOnUpload;
      await save(entry);
      await project(entry);
      emit();
      kick();
    },
    async discard(id: string) {
      const entry = entries.get(id);
      if (entry?.failed) await remove(entry);
    },
    frame(frame: ServerFrame) {
      if (frame.type !== 'message.ack' && frame.type !== 'error' && frame.type !== 'message.new') return;
      const id = frame.type === 'message.ack' ? frame.client_msg_id
        : frame.type === 'message.new' ? frame.message.client_msg_id : frame.request_id;
      const entry = id ? entries.get(id) : undefined;
      if (!entry) return;
      // Either signal can arrive first; both mean the row is committed on the server.
      if (frame.type === 'message.ack' || frame.type === 'message.new') {
        onAck?.(entry.id, frame.type === 'message.ack' ? frame.seq : frame.message.seq);
        void remove(entry).catch(() => undefined).finally(() => { release(entry.conversationId); kick(); });
        return;
      }
      const active = inFlight.get(entry.conversationId);
      if (active?.id !== id) return;
      clearTimeout(active!.timer);
      const settle = async () => {
        if (['rate_limited', 'server_busy', 'internal'].includes(frame.code)) defer(entry, 5000);
        else await fail(entry, frame.code, 'send');
      };
      void settle().catch(() => defer(entry)).finally(() => { release(entry.conversationId); kick(); });
    },
    close() {
      abort.abort();
      clearTimeout(wake);
      for (const id of inFlight.keys()) release(id);
      void storage.then(({ database }) => database?.close()).catch(() => undefined);
    },
  };
}
