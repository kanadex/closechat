/*
 * Stores the browser outbox under an account/device scope. A local, non-extractable
 * key encrypts the draft and every attachment independently of the rotating wire key.
 */
import type { ImageAttachment, MessageContent, MessageReplyHeader, SendMessageBody } from '@closechat/shared/protocol';
import { api, ApiError } from './api.ts';
import { prepareAndUploadImage } from './image-upload.ts';
import type { ChatSocket } from './socket.ts';
import type { ServerFrame } from '@closechat/shared/protocol';

export interface DraftToSend {
  text: string;
  reply?: MessageReplyHeader;
  images: Array<{ file: Blob; offset: number; width: number; height: number }>;
}
type Sealed = { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };
type Attachment = Omit<DraftToSend['images'][number], 'file'> & { data: Sealed; size: number; uploaded?: ImageAttachment };
type Entry = { order?: number; scope: string; id: string; conversationId: string; at: number;
  draft: Sealed; images: Attachment[]; failed?: string };
export type OutboxView = { id: string; conversationId: string; at: number; content: MessageContent;
  uploads: number[]; status: 'uploading' | 'sending' | 'failed'; error?: string };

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

async function openStorage(scope: string) {
  const opening = indexedDB.open('closechat-outbox', 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('keys');
    opening.result.createObjectStore('messages', { keyPath: 'order', autoIncrement: true }).createIndex('scope', 'scope');
  };
  const database = await request(opening);
  const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const transaction = database.transaction('keys', 'readwrite');
  const saved = committed(transaction);
  const keys = transaction.objectStore('keys');
  const key = await request<CryptoKey | undefined>(keys.get(scope)) ?? generated;
  if (key === generated) keys.put(key, scope);
  await saved;
  return { database, key };
}

export function createOutbox(scope: string, publish: (items: OutboxView[]) => void, connection: () => ChatSocket | undefined) {
  const storage = openStorage(scope);
  const abort = new AbortController();
  const entries = new Map<string, Entry>();
  const views = new Map<string, OutboxView>();
  const uploading = new Set<string>();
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
  async function save(entry: Entry) {
    const { database } = await storage;
    abort.signal.throwIfAborted();
    const transaction = database.transaction('messages', 'readwrite');
    const saved = committed(transaction);
    const result = transaction.objectStore('messages').put(entry);
    const [order] = await Promise.all([request(result), saved]);
    entry.order = Number(order);
  }
  async function remove(entry: Entry) {
    const { database } = await storage;
    const transaction = database.transaction('messages', 'readwrite');
    const saved = committed(transaction);
    transaction.objectStore('messages').delete(entry.order!);
    await saved;
    entries.delete(entry.id);
    views.delete(entry.id);
    waitUntil.delete(entry.id);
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
      ...(entry.failed ? { error: entry.failed } : {}),
    });
  }
  async function fail(entry: Entry, code: string) {
    entry.failed = code;
    try { await save(entry); } finally { await project(entry); emit(); }
  }
  function defer(entry: Entry, ms = 2500) { waitUntil.set(entry.id, Date.now() + ms); }
  async function upload(entry: Entry) {
    uploading.add(entry.id);
    try {
      for (const [index, part] of entry.images.entries()) {
        if (part.uploaded) continue;
        const data = await open(entry.id, String(index), part.data);
        const file = new Blob([data]);
        const progress = (value: number) => {
          if (abort.signal.aborted) return;
          const view = views.get(entry.id);
          if (view && Math.floor((view.uploads[index] ?? 0) * 100) !== Math.floor(Math.min(value, 0.99) * 100)) {
            const uploads = [...view.uploads];
            uploads[index] = Math.min(value, 0.99);
            views.set(entry.id, { ...view, uploads });
            emit();
          }
        };
        try { part.uploaded = await prepareAndUploadImage(entry.conversationId, file, abort.signal, progress); }
        catch (error) {
          abort.signal.throwIfAborted();
          const cause = error instanceof Error ? error : new Error(String(error));
          if (cause instanceof ApiError && [401, 403, 404, 413, 422, 429].includes(cause.status)) throw cause;
                part.uploaded = await api.uploadImage(entry.conversationId, file, abort.signal, progress);
        }
        await save(entry);
        await project(entry);
        emit();
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        const cause = error instanceof Error ? error : new Error(String(error));
        // 只有真正离线才静默等待；其余上传失败要让用户看见并手动重试，
        // 否则一次被拦截的上传会永远停在“上传中”。
        if (navigator.onLine === false) defer(entry, 5000);
        else await fail(entry, cause instanceof ApiError ? cause.code : 'image_upload_failed');
      }
    } finally { uploading.delete(entry.id); kick(); }
  }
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
      for (const entry of entries.values()) {
        if (entry.failed || uploading.has(entry.id)) continue;
        if (!entry.images.some(image => !image.uploaded)) continue;
        if (uploading.size >= 2) break;
        if ((waitUntil.get(entry.id) ?? 0) > now) continue;
        void upload(entry).catch(() => undefined);
      }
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
        const body: SendMessageBody = { text: view?.content.text ?? '',
          ...(leading ? { media_id: leading.media_id } : media.length ? { inline_media: media } : {}),
          ...(view?.content.reply_to ? { reply_to: { reply_to_msg_id: view.content.reply_to.reply_to_msg_id } } : {}),
        };
        try {
          socket.sendMessage(entry.conversationId, body, entry.id);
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
  const initial = storage.then(async ({ database }) => {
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
        + images.reduce((sum, image) => sum + image.file.size, 0) > 128 * 1024 * 1024) throw new Error('待发送队列已满');
      const draft = await seal(id, 'draft', new TextEncoder().encode(JSON.stringify({ text, reply })).buffer);
      const sealed = await Promise.all(images.map(async ({ file, ...image }, index) => ({ ...image, size: file.size, data: await seal(id, String(index), await file.arrayBuffer()) })));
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
    async retry(id: string) {
      const entry = entries.get(id);
      if (!entry?.failed) return;
      if (entry.failed === 'invalid_attachment') for (const image of entry.images) delete image.uploaded;
      delete entry.failed;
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
      if (frame.type !== 'message.ack' && frame.type !== 'error') return;
      const id = frame.type === 'message.ack' ? frame.client_msg_id : frame.request_id;
      const entry = id ? entries.get(id) : undefined;
      if (!entry) return;
      const active = inFlight.get(entry.conversationId);
      if (active?.id !== id) return;
      clearTimeout(active.timer);
      const settle = async () => {
        if (frame.type === 'message.ack') await remove(entry);
        else if (['rate_limited', 'server_busy', 'internal'].includes(frame.code)) defer(entry, 5000);
        else await fail(entry, frame.code);
      };
      void settle().catch(() => defer(entry)).finally(() => { release(entry.conversationId); kick(); });
    },
    close() {
      abort.abort();
      clearTimeout(wake);
      for (const id of inFlight.keys()) release(id);
      void storage.then(({ database }) => database.close()).catch(() => undefined);
    },
  };
}