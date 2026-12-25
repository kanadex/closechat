/*
 * Stores the browser outbox under an account/device scope. A local, non-extractable
 * key encrypts the draft and every attachment independently of the rotating wire key.
 */
import { MAX_MESSAGE_TEXT, type StickerIdentity, type ImageAttachment, type MessageContent, type MessageReplyHeader, type SendMessageBody } from '@closechat/shared/protocol';
import type { ChatSocket } from './socket.ts';
import type { ServerFrame } from '@closechat/shared/protocol';

export interface DraftToSend {
  text: string;
  reply?: MessageReplyHeader;
  /** Bytes rather than File objects: Safari cannot always structured-clone a File over a MessagePort. */
  images: Array<{ data: ArrayBuffer; sticker?: boolean; lottie?: StickerIdentity; name: string; offset: number; width: number; height: number }>;
}
export function stickerPart({ id, width, height, lottie }: ImageAttachment, offset: number): DraftToSend['images'][number] {
  return { data: new TextEncoder().encode(id).buffer, sticker: true, name: '表情', offset, width, height,
    ...(lottie ? {lottie} : {}) };
}

type Draft = Omit<DraftToSend, 'images'> & { symbols?: Array<StickerIdentity | null> };
type QueuedDraft = Draft & Pick<DraftToSend, 'images'>;

// The tab knows the editor's atomic nodes. An already-running session worker can forward
// this text and these offsets even when it only understands ordinary image attachments.
export function prepareDraft(draft: QueuedDraft): QueuedDraft {
  if (draft.symbols || !draft.images.some(image => image.lottie)) return draft;
  const {parts, ...content} = composeMedia(draft.text,draft.images);
  return { ...draft, ...content, images: parts };
}

/** Editor offsets do not include atomic nodes. Wire offsets include each preceding fallback symbol. */
export function composeMedia<T extends { offset:number; lottie?:StickerIdentity | undefined }>(text: string, images: T[]) {
  let shift = 0;
  const symbols: Draft['symbols'] = [];
  const parts = images.map(({lottie,...image}) => {
    const offset = image.offset + shift;
    symbols.push(lottie ?? null);
    if (lottie) {
      text = text.slice(0,offset) + lottie.alt + text.slice(offset);
      shift += lottie.alt.length;
    }
    return {...image,offset};
  });
  if (text.length > MAX_MESSAGE_TEXT) throw Error('消息过长，请缩短文字后再发送');
  return {text, parts, ...(shift ? {symbols} : {})};
}

type Sealed = { iv: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer };
type Attachment = Omit<DraftToSend['images'][number], 'data'> & { data: Sealed; size: number; uploaded?: ImageAttachment };
type Entry = { order?: number; scope: string; id: string; conversationId: string; at: number;
  draft: Sealed; images: Attachment[]; failed?: string; failedOnUpload?: boolean };
export type PendingUpload = { index: number; data: ArrayBuffer; sticker?: boolean; offset: number; width: number; height: number };
export type OutboxView = { id: string; conversationId: string; at: number; content: MessageContent;
  stickerSources?: (string | undefined)[];
  files: Array<{ name: string; size: number; progress: number; uploaded: boolean }>;
  status: 'uploading' | 'sending' | 'failed'; error?: string; stage: 'upload' | 'send' };

// During a rolling client update an older session owner may only publish image
// placeholders. Match by draft index and offset, never by searching the fallback text.
export function stickerPreviews(draft:QueuedDraft) {
  return draft.images.map(({data,offset},i)=>{
    const lottie = draft.symbols?.[i];
    return lottie ? {id:new TextDecoder().decode(data),offset,lottie} : undefined;
  });
}

export function projectStickerPreviews(view:OutboxView, previews?:ReturnType<typeof stickerPreviews>):OutboxView {
  const media = view.content.inline_media;
  if (!previews || view.stickerSources || !media || media.length !== previews.length) return view;
  const inline_media = media.map((entry,index)=>{
    const preview = previews[index];
    if (!preview || preview.offset !== entry.offset || !view.content.text.startsWith(preview.lottie.alt,entry.offset)) return entry;
    return {...entry,attachment:{...entry.attachment,presentation:'sticker' as const,lottie:preview.lottie}};
  });
  return {...view,stickerSources:previews.map(p=>p?.id),content:{...view.content,inline_media}};
}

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
  const progressByEntry = new Map<string, number[]>();
  const draftCache = new Map<string, Draft & { sources?: (string | undefined)[] }>();
  // 领取有租约：页面刷新、上传被中断时，条目不会因为一次 claim 永久卡住。
  const claims = new Map<string, number>();
  const owners=new Map<string,string>();
  const claimTtlMs = 15_000;
  function dropClaim(id:string){
    owners.delete(id);
    claims.delete(id);
  }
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
    progressByEntry.delete(entry.id);
    draftCache.delete(entry.id);
    dropClaim(entry.id);
    waitUntil.delete(entry.id);
    inFlight.delete(entry.conversationId);
    emit();
  }
  async function draftOf(entry: Entry) {
    const cached = draftCache.get(entry.id);
    if (cached) return cached;
    const parsed = JSON.parse(new TextDecoder().decode(await open(entry.id, 'draft', entry.draft))) as Draft;
    // Discard legacy snapshots on read as well. A queued reply may outlive the
    // target's visibility and only its sequence is ever needed for sending.
    if (parsed.reply) parsed.reply = replyLink(parsed.reply);
    // A pre-sticker worker stored the editor offsets and ignored the symbol on the part.
    // Upgrade those drafts once, moving the identity inside the encrypted envelope.
    if (!parsed.symbols && entry.images.some(image => image.lottie)) {
      const raw = entry.images.map(({offset,lottie}) => ({offset,lottie}));
      const {parts, ...content} = composeMedia(parsed.text,raw);
      Object.assign(parsed,content);
      entry.images.forEach((image,index) => {
        image.offset = parts[index]!.offset;
        delete image.lottie;
        if (image.uploaded) delete image.uploaded.lottie;
      });
      entry.draft = await seal(entry.id,'draft',new TextEncoder().encode(JSON.stringify(parsed)).buffer);
      await save(entry);
    }
    // Reopen only the encrypted library references for the local view. Wire media IDs stay independent.
    const sources = await Promise.all(entry.images.map(async (image, index) =>
      parsed.symbols?.[index] && image.sticker ? new TextDecoder().decode(await open(entry.id, String(index), image.data)) : undefined));
    const draft = { ...parsed, sources };
    draftCache.set(entry.id, draft);
    return draft;
  }

  async function project(entry: Entry) {
    const draft = await draftOf(entry);
    const inline = entry.images.map((image, index) => {
      const symbol = draft.symbols?.[index];
      const attachment: ImageAttachment = image.uploaded ?? {
        id: entry.id + ':' + index, kind: 'image', width: image.width, height: image.height, bytes: image.size, mime: 'image/webp',
        ...(image.sticker ? { presentation: 'sticker' as const } : {}),
      };
      return { offset: image.offset, attachment: symbol ? { ...attachment, id: image.uploaded?.id ?? draft.sources?.[index] ?? attachment.id, lottie: symbol } : attachment };
    });
    views.set(entry.id, { id: entry.id, conversationId: entry.conversationId, at: entry.at,
      content: { text: draft.text, ...(draft.reply ? { reply_to: draft.reply } : {}), ...(inline.length ? { inline_media: inline } : {}) },
      ...(draft.symbols && draft.sources ? {stickerSources:draft.sources} : {}),
      files: entry.images.map((image, index) => ({ name: image.name, size: image.size,
        progress: image.uploaded ? 1 : (progressByEntry.get(entry.id)?.[index] ?? 0),
        uploaded: Boolean(image.uploaded) })),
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
      // 未同步或离线时不能静默退出：否则条目停在“发送中”，也没有任何事件再唤醒队列。
      if (abort.signal.aborted) return;
      if (!socket?.hasSynced || navigator.onLine === false) { wake = setTimeout(kick, 2000); return; }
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
        const draft = draftCache.get(entry.id)!;
        const leading = !draft.symbols && media.length === 1 && media[0]?.offset === 0 ? media[0] : undefined;
        const payload: SendMessageBody = { text: draft.text,
          ...(leading ? { media_id: leading.media_id } : media.length ? { inline_media: media } : {}),
          ...(draft.reply ? { reply_to: { reply_to_msg_id: draft.reply.reply_to_msg_id } } : {}),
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

  function replyLink(reply: MessageReplyHeader): MessageReplyHeader {
    return { reply_to_msg_id: reply.reply_to_msg_id, sender_account_id: reply.sender_account_id, quote_text: '' };
  }

  function enqueue(id: string, conversationId: string, input: QueuedDraft) {
    const task = intake.then(async () => {
      await initial;
      abort.signal.throwIfAborted();
      if (entries.has(id)) return;
      const { images, reply, ...content } = prepareDraft(input);
      if (entries.size >= 100 || [...entries.values()].reduce((sum, item) => sum + item.images.reduce((size, image) => size + image.size, 0), 0)
        + images.reduce((sum, image) => sum + image.data.byteLength, 0) > 128 * 1024 * 1024) throw new Error('待发送队列已满');
      const draft = await seal(id, 'draft', new TextEncoder().encode(JSON.stringify({ ...content, reply: reply && replyLink(reply) })).buffer);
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
        out.push({ index, ...(image.sticker ? { sticker: true } : {}), data: await open(id, String(index), image.data), offset: image.offset, width: image.width, height: image.height });
      }
      return out;
    },
    async progress(id: string, index: number, value: number) {
      const entry = entries.get(id);
      if (!entry) return;
      if (claims.has(id)) claims.set(id, Date.now());
      const current = progressByEntry.get(id) ?? [];
      if (Math.floor((current[index] ?? 0) * 100) === Math.floor(Math.min(value, 0.99) * 100)) return;
      current[index] = Math.min(value, 0.99);
      progressByEntry.set(id, current);
      await project(entry);
      emit();
    },
    /** One tab wins the upload for an entry; the others wait for the next snapshot. */
    holds(id:string,lease:string){return !!lease&&claims.has(id)&&owners.get(id)===lease;},
    claim(id: string,lease=id): boolean {
      if (!entries.has(id)) return false;
      const held = claims.get(id);
      if (held !== undefined && Date.now() - held < claimTtlMs) return false;
      owners.set(id,lease);
      claims.set(id, Date.now());
      return true;
    },
    releaseClaim(id: string) { dropClaim(id); },
    renewClaim(id: string) { if (claims.has(id)) claims.set(id, Date.now()); },
    async markUploaded(id: string, index: number, attachment: ImageAttachment) {
      const entry = entries.get(id);
      if (!entry) return;
      const {lottie, ...stored} = attachment;
      const expected = (await draftOf(entry)).symbols?.[index];
      if (lottie?.alt !== expected?.alt || lottie?.item !== expected?.item || lottie?.pack !== expected?.pack)
        throw Error('invalid_attachment');
      entry.images[index]!.uploaded = stored;
      await save(entry);
      await project(entry);
      emit();
      if (entry.images.every(image => image.uploaded)) dropClaim(id);
      else claims.set(id, Date.now());
      kick();
    },
    async uploadFailed(id: string, code: string) {
      const entry = entries.get(id);
      if (!entry) return;
      dropClaim(id);
      await fail(entry, code, 'upload');
    },
    async retry(id: string) {
      const entry = entries.get(id);
      if (!entry?.failed) return;
      if (entry.failedOnUpload || entry.failed === 'invalid_attachment') {
        for (const image of entry.images) delete image.uploaded;
        progressByEntry.delete(id);
      }
      dropClaim(id);
      delete entry.failed;
      delete entry.failedOnUpload;
      await save(entry);
      await project(entry);
      emit();
      kick();
    },
    async discard(id: string) {
      const entry = entries.get(id);
      if (!entry) return;
      release(entry.conversationId);
      dropClaim(id);
      await remove(entry);
      kick();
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
