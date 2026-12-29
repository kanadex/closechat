/*
 * HTTP client for the versioned chat API. The access token lives only in memory; the
 * refresh token is an HttpOnly cookie, so a reload restores the session without ever
 * exposing long-lived credentials to page script.
 */
import { EP } from '@closechat/shared/endpoints';
import { MAX_PACK_OBJECTS, MAX_PACK_OBJECT_BYTES, MAX_IMAGE_UPLOAD_BYTES, type MessageSettings, type ConversationState, type DeviceCiphertext, type FriendRequestState, type FriendState,
  type ImageAttachment, type ImageDownloadTicket, type StickerDownloadTicket } from '@closechat/shared/protocol';
import { base64ToBytes, bytesToBase64, openMessage, sealMessage, type HandshakeTransport } from '@closechat/shared/client-crypto';
import type { CacheMode } from './media-scheduler.ts';
import { cacheSource, mediaCache } from './media-cache.ts';

export interface SessionIdentity {
  account_id: string;
  username: string;
  device_id: string;
  access_token: string;
  access_expires_at: number;
  session_id: string;
}

export type PrivacySettings = import('@closechat/shared/profile').PrivacySettings;

export interface UserProfile {
  account_id: string;
  username: string;
  nickname: string;
  bio: string;
  joined_at: string;
  avatar: string | null;
  privacy: PrivacySettings;
  /** Renames left today; the server owns the counter. */
  username_changes_remaining?: number;
}

export interface ProfileView {
  username: string;
  avatar: string | null;
  nickname?: string;
  bio?: string;
  joinedAt?: string;
  presence?: 'online' | 'offline' | 'unknown';
  relationship: 'guest' | 'self' | 'friend' | 'available' | 'pending_in' | 'pending_out';
  homepageAvailable: boolean;
  display?: import('@closechat/shared/profile').DisplayDetails;
}

export interface Friend {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  presence: 'online' | 'offline' | 'unknown';
}

export type WireProfile = Omit<UserProfile, 'avatar'> & { avatar: DeviceCiphertext | null };
export type WireProfileView = Omit<ProfileView, 'avatar' | 'display'> & { avatar: DeviceCiphertext | null; display?: DeviceCiphertext };
export type WireFriend = FriendState;
export type WireFriendRequest = FriendRequestState;
export type WireConversation = ConversationState;

export interface FriendRequest {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  requested_at: number;
}

export interface ConversationSummary {
  covers?: import('@closechat/shared/protocol').StickerCover[];
  navigation?: import('@closechat/shared/protocol').UnreadNavigation;
  protected_by?: string;
  seq: number;
  text: string;
  at: number;
  sender_account_id: string;
}

export interface Conversation {
  conversation_id: string;
  peer_account_id: string;
  peer_username: string;
  peer_nickname: string;
  peer_avatar: string | null;
  last_seq: number;
  last_message_at: number;
  last_message: ConversationSummary | null;
  unread: number;
  is_friend: boolean;
  presence: 'online' | 'offline' | 'unknown';
}

type ImageUploadTarget = { size: number } & ({ url: string } | { parts: Array<{ number: number; size: number; url: string }> });

export interface ImageUploadTicket {
  media_id: string;
  key: string;
  key_prefix: string;
  mode: 's3' | 'local';
  uploads: Record<'original' | 'preview', ImageUploadTarget>;
}

export interface HistoryMessage {
  cache_tag?: string;
  seq: number;
  ciphertext: string;
  sender: string;
  at: number;
  /** System rows only: the sequence whose timeline slot this row occupies. */
  anchor_seq?: number;
}

export interface WireTrashItem {
  conversation_id: string;
  seq: number;
  sender: string;
  at: number;
  deleted_at: number;
  anchor_seq?: number;
  ciphertext: string;
}

export interface WireTrashPage {
  items: WireTrashItem[];
  next_before: string | null;
}

export class ApiError extends Error {
  readonly code: string;

  readonly status: number;
  readonly retryAfterMs: number;

  readonly fields: Record<string, string>;

  constructor(code: string, status: number, message: string, fields: Record<string, string> = {}, retryAfter: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    const seconds = Number(retryAfter);
    this.retryAfterMs = status === 429 && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 0;
    this.fields = fields;
  }
}

let accessToken = '';
let renew:(()=>Promise<void>)|undefined;
export function setRefreshHandler(handler:()=>Promise<void>){renew=handler;}
export async function renewAccess(){
  const previous=accessToken;
  if(previous)await renew?.();
  return !!accessToken&&previous!==accessToken;
}

export function setAccessToken(token: string): void { accessToken = token; }

export function hasAccessToken(): boolean { return accessToken.length > 0; }

export function currentAccessToken(): string { return accessToken; }

const messageHeaders = { 'x-closechat-inline-stickers': '1' };

function headersFor(init: RequestInit): Headers {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (accessToken) headers.set('authorization', 'Bearer ' + accessToken);
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD') headers.set('x-closechat-request', '1');
  return headers;
}

// A cancelled card must not discard a cooldown already signalled by the server.
let mediaResumeAt = 0;
export function mediaReadDelay(): number { return mediaResumeAt - Date.now(); }

// Let the first ticket establish the device's admission state before a grid fans out.
// Once accepted, all remaining previews retain the scheduler's normal concurrency.
const firstTicket=new WeakMap<Uint8Array,Promise<void>>();
type VerifiedImage = { image: Blob; envelope: Blob | null };
type PendingImage = { identity: string; task: Promise<VerifiedImage> };
const pendingImages = new WeakMap<Uint8Array, Map<string, PendingImage>>();

// Each subscriber has its own authorized ticket. Only the encrypted response can cross media IDs.
async function sharedImage(device: Uint8Array, identity: string, signal: AbortSignal,
  load: () => Promise<VerifiedImage>, open: (envelope: Blob) => Promise<Blob>, group = identity): Promise<Blob> {
  let pending = pendingImages.get(device);
  if (!pending) pendingImages.set(device, pending = new Map());
  for (;;) {
    signal.throwIfAborted();
    const current = pending.get(group);
    if (!current) {
      const task = load();
      pending.set(group, {identity, task});
      try { return (await task).image; }
      finally { pending.delete(group); }
    }
    let result: VerifiedImage;
    try {
      result = await new Promise<VerifiedImage>((resolve, reject) => {
        const cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once:true });
        current.task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
      });
    } catch {
      // The first message may have been withdrawn or left the viewport. Retry under this ticket.
      signal.throwIfAborted();
      continue;
    }
    signal.throwIfAborted();
    // A different envelope can only be reused by checking the new cache entry under both tickets.
    if (current.identity === identity && result.envelope) return open(result.envelope);
  }
}
function mediaRequest(signal:AbortSignal,display?:string):RequestInit {
  return {signal,cache:'no-store',redirect:'error',...(display?{headers:{'x-closechat-display':display}}:{})};
}
async function imageTicket(authKey:Uint8Array,path:string,signal:AbortSignal,display?:string) {
  // A cancelled first card must elect just one replacement, not release every
  // waiter before the server has had a chance to report its admission state.
  let admitted: Promise<void> | undefined;
  for (;;) {
    signal.throwIfAborted();
    const delay = mediaReadDelay();
    if (delay > 0) throw new ApiError('rate_limited', 429, '请稍后重试', {}, String(delay / 1000));
    const gate = firstTicket.get(authKey);
    if (!gate) break;
    if (gate === admitted) return call<{ciphertext:string}>(path, mediaRequest(signal, display));
    await gate;
    admitted = gate;
  }
  // Keep just the first ordinary ticket alive briefly if its card unmounts
  // while response headers are arriving. The 429 belongs to the whole queue.
  // A temporary grant, the image body and decryption never get this grace.
  const probe = display ? null : new AbortController();
  const abort = () => probe?.abort();
  const pending = call<{ciphertext:string}>(path, mediaRequest(probe?.signal ?? signal, display));
  // Bound the initial wait on a slow link. An accepted ticket releases the queue immediately.
  const gate = new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      if (signal.aborted) {
        abort();
        return;
      }
      if (probe) signal.addEventListener('abort', abort, { once: true });
      resolve();
    }, 350);
    pending.then(() => {
      clearTimeout(timer);
      resolve();
    }, () => {
      clearTimeout(timer);
      firstTicket.delete(authKey);
      resolve();
    });
  });
  firstTicket.set(authKey, gate);
  try {
    return await pending;
  } finally {
    signal.removeEventListener('abort', abort);
    signal.throwIfAborted();
  }
}

async function request(path: string, init: RequestInit): Promise<Response> {
  try {
    const token=accessToken;
    const run=()=>fetch(path,{...init,headers:headersFor(init),credentials:'same-origin'});
    let response=await run();
    const read = !init.method || init.method === 'GET' || path === EP.stickers.packObjects;
    if(response.status===401&&token&&renew&&read&&
       (accessToken!==token||await renewAccess())&&accessToken)response=await run();
    if (response.status === 429 && (path.startsWith(EP.media.root + '/') || path.startsWith(EP.stickers.root + '/'))
      && read) {
      const seconds = Number(response.headers.get('retry-after'));
      const delay = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 2000;
      mediaResumeAt = Math.max(mediaResumeAt, Date.now() + delay + 150);
    }
    return response;
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError('network', 0, '网络不可用，请检查连接');
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await request(path, init);
  // 登录由会话持有者分步完成。代理也可能返回非 JSON 拒绝页，不将其内容转给标签页。
  if (response.status === 403) {
    const stage = path === EP.auth.login ? 'login_blocked'
      : path === EP.auth.handshake ? 'fingerprint_read_blocked'
      : path.startsWith(EP.auth.handshake + '/') ? 'handshake_blocked'
      : path === EP.profile.self && (init.method ?? 'GET') === 'GET' ? 'profile_read_blocked' : undefined;
    if (stage) {
      void response.body?.cancel().catch(() => undefined);
      throw new ApiError(stage, 403, '请求被拒绝');
    }
  }
  const payload = await response.json().catch(() => null) as
    { code?: unknown; message?: unknown; data?: unknown } | null;
  if (!response.ok) {
    const code = typeof payload?.code === 'string' ? payload.code : 'request_failed';
    const message = typeof payload?.message === 'string' ? payload.message : '请求失败';
    const fields = (payload?.data as { fields?: Record<string, string> } | null)?.fields ?? {};
    throw new ApiError(code, response.status, message, fields, response.headers.get('retry-after'));
  }
  return (payload?.data ?? null) as T;
}

const send = <T>(path: string, body: unknown, method = 'POST') => call<T>(path, { method, body: JSON.stringify(body) });

let refreshInFlight: Promise<SessionIdentity> | null = null;

async function readMediaBytes(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, offset);
      if (offset + value.length > limit) throw Error('invalid_image_size');
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

interface RelayItem {
  ticket: StickerDownloadTicket;
  signal: AbortSignal;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
}
const packReads = new WeakMap<Uint8Array, RelayItem[]>();

function relayPackObject(key: Uint8Array, ticket: StickerDownloadTicket, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    let queue = packReads.get(key);
    if (!queue) {
      queue = [];
      packReads.set(key, queue);
      const group = queue;
      setTimeout(() => {
        if (packReads.get(key) === group) packReads.delete(key);
        void fetchPackObjects(key, group);
      }, 12);
    }
    queue.push({ ticket, signal, resolve, reject });
    if (queue.length === MAX_PACK_OBJECTS) packReads.delete(key);
  });
}

async function fetchPackObjects(key: Uint8Array, queue: RelayItem[]) {
  const active = queue.filter(item => {
    if (!item.signal.aborted) return true;
    item.reject(item.signal.reason);
    return false;
  });
  if (!active.length) return;
  const controller = new AbortController();
  const cancel = () => {
    if (active.every(item => item.signal.aborted)) controller.abort();
  };
  try {
    for (const item of active) item.signal.addEventListener('abort', cancel, {once:true});
    const items = active.map(({ticket}) => [ticket.sticker_id, ticket.variant]);
    const payload = new TextEncoder().encode(JSON.stringify({action:'stickers.objects',items}));
    const ciphertext = bytesToBase64(await sealMessage(key, payload, 'client-to-server'));
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const response = await request(EP.stickers.packObjects, {
      ...mediaRequest(signal), method:'POST', body:JSON.stringify({ciphertext}),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new ApiError('media_unavailable', response.status, '贴纸暂时无法加载', {}, response.headers.get('retry-after'));
    }
    const type = response.headers.get('content-type') ?? '';
    if (!response.body || !type.startsWith('multipart/form-data;')) {
      await response.body?.cancel();
      throw Error('invalid_pack_response');
    }
    const capacity = active.reduce((sum,item) => sum + item.ticket.size + 512, 1024);
    const bytes = await readMediaBytes(response.body, capacity);
    const form = await new Response(bytes,{headers:{'content-type':type}}).formData();
    for (const [i,item] of active.entries()) {
      const blob = form.get(String(i));
      if (item.signal.aborted) item.reject(item.signal.reason);
      else if (!(blob instanceof Blob)) item.reject(new ApiError('not_found',404,'贴纸不存在'));
      else item.resolve(new Response(blob));
    }
  } catch (error) {
    for (const item of active) item.reject(error);
  } finally {
    for (const item of active) item.signal.removeEventListener('abort', cancel);
  }
}

async function authorizeImage(mediaId: string, variant: 'preview' | 'original', authKey: Uint8Array,
  signal: AbortSignal, sticker: boolean, display?: string, prepared?: StickerDownloadTicket | null) {
  const endpoint = sticker ? EP.stickers : EP.media;
  const cacheId = sticker ? 'sticker/' + mediaId : mediaId;
  let ticket: ImageDownloadTicket | StickerDownloadTicket;
  if (prepared !== undefined) {
    if (!sticker || display || !mediaId.startsWith('pack-')) throw Error('invalid_pack_context');
    if (!prepared) {
      void mediaCache.evict(cacheId);
      throw new ApiError('not_found', 404, '贴纸不存在');
    }
    ticket = prepared;
  } else {
    const { ciphertext } = await imageTicket(authKey,endpoint.download(mediaId, variant),signal,display)
      .catch(error=>{
        if(error instanceof ApiError && error.status===404)void mediaCache.evict(cacheId);
        throw error;
      });
    const payload = await openMessage(authKey, base64ToBytes(ciphertext), 'server-to-client');
    ticket = JSON.parse(new TextDecoder().decode(payload)) as ImageDownloadTicket | StickerDownloadTicket;
  }
  const mime = ticket.mime ?? 'image/webp';
  if ((sticker ? ('sticker_id' in ticket && ticket.sticker_id) : ('media_id' in ticket && ticket.media_id)) !== mediaId
      || (mime !== 'image/webp' && ((mime !== 'image/gif' && mime !== 'application/x-tgsticker') || variant !== 'original')) || ticket.variant !== variant || !Number.isSafeInteger(ticket.size)
      || ticket.size <= 29 || ticket.size > MAX_IMAGE_UPLOAD_BYTES + 29 || !/^[a-f0-9]{64}$/.test(ticket.sha256)) {
    throw new Error('invalid_image_ticket');
  }
  signal.throwIfAborted();
  const source = sticker ? cacheId : 'source' in ticket && ticket.source
    ? await cacheSource(ticket.source.conversation, ticket.source.seq) : undefined;
  const input = source ? { mediaId: cacheId, variant, digest: ticket.sha256, source,
    ...(ticket.gif_tag ? { gifTag: ticket.gif_tag } : {}),
    ...(ticket.content_tag ? { contentTag: ticket.content_tag } : {}) } : undefined;
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(base64ToBytes(ticket.key)), 'AES-GCM', false, ['decrypt']);
  async function openEnvelope(bytes:Uint8Array<ArrayBuffer>) {
    if (bytes.length !== ticket.size || bytes[0] !== 1) throw new Error('invalid_image_envelope');
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== ticket.sha256) throw new Error('invalid_image_digest');
    const sealed = new Uint8Array(bytes.length - 13);
    sealed.set(bytes.subarray(29));
    sealed.set(bytes.subarray(13, 29), bytes.length - 29);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(1, 13),
      additionalData: new Uint8Array([1, ...new TextEncoder().encode(ticket.object_key)]) }, key, sealed);
    signal.throwIfAborted();
    return new Blob([plain], { type: mime });
  }
  const open = async (envelope: Blob) => openEnvelope(new Uint8Array(await envelope.arrayBuffer()));
  return { ticket, cacheId, endpoint, input, open, openEnvelope };
}

// Library and message tickets can refer to the same media with different envelopes.
// Authorize both references and open only the existing owner's encrypted payload.
async function cachedMediaCopy(target: ImageDownloadTicket | StickerDownloadTicket, cacheId: string,
  authKey: Uint8Array, signal: AbortSignal): Promise<Blob | undefined> {
  const tag = target.content_tag ?? target.gif_tag;
  if (!tag || !/^[a-f0-9]{64}$/.test(tag)) return;
  const candidates = target.content_tag
    ? await mediaCache.contentCandidates(target.variant, tag)
    : await mediaCache.originalCandidates(target.size - 29);
  for (const candidate of candidates) {
    if (candidate.mediaId === cacheId || candidate.digest === target.sha256 ||
        candidate.bytes !== target.size - 29 || (candidate.gifTag && candidate.gifTag !== target.gif_tag)) continue;
    signal.throwIfAborted();
    const sticker = candidate.mediaId.startsWith('sticker/');
    const id = sticker ? candidate.mediaId.slice('sticker/'.length) : candidate.mediaId;
    try {
      const source = await authorizeImage(id, target.variant, authKey, signal, sticker);
      if (!source.input || source.ticket.mime !== target.mime || source.ticket.size !== target.size ||
          source.ticket.content_tag !== target.content_tag ||
          source.ticket.gif_tag !== target.gif_tag || source.ticket.sha256 !== candidate.digest ||
          source.input.source !== candidate.source) continue;
      const envelope = await mediaCache.read(source.input, signal, true);
      if (envelope) return await source.open(envelope);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ApiError && error.status === 429) throw error;
    }
  }
}

export const api = {
  plugins: async (resource?:import('@closechat/shared/plugins').PluginResource) => {
    const {webProfile}=await import('../../plugin-loader/catalog.ts');
    return call<import('@closechat/shared/plugins').Catalog|import('@closechat/shared/plugins').Bundle>(EP.plugins,{
      cache:'no-store',signal:AbortSignal.timeout(20_000),headers:{'x-closechat-plugins':JSON.stringify(webProfile),
        ...(resource?{'x-closechat-resource':JSON.stringify(resource)}:{})}
    });
  },
  pluginCommand: (packet: DeviceCiphertext) => call<DeviceCiphertext>(EP.plugins, {
    headers: messageHeaders,
    method: 'POST', body: JSON.stringify(packet), cache: 'no-store',
  }),
  search: (packet: DeviceCiphertext, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.search, { method: 'POST', body: JSON.stringify(packet), cache: 'no-store', signal: signal ?? null }),
  cloudFiles: (body: { scope?: 'all' | 'sent' | 'received'; conversationId?: string; since?: number; until?: number;
    cursor?: string; remove?: string; revision?: string; related?: string; auto?: boolean }, signal?: AbortSignal) =>
    call<{ packet: string }>(EP.cloudFiles, { method: 'POST', body: JSON.stringify(body), signal: signal ?? null, cache: 'no-store' }),
  stickerPacks: (signal: AbortSignal) => call<DeviceCiphertext>(EP.stickers.packs, {signal, cache:'no-store'}),
  packDetails: (revision: string, signal: AbortSignal) =>
    call<DeviceCiphertext>(EP.stickers.pack(revision), {signal, cache:'no-store'}),
  changePack: (change: import('@closechat/shared/protocol').StickerChange) =>
    send<DeviceCiphertext>(EP.stickers.packs, change),
  stickerList: (revision?: string, signal?: AbortSignal) => call<{ packet: string }>(EP.stickers.list, {
    cache:'no-store', signal:signal ?? null, headers:revision ? {'x-closechat-stickers':revision} : {},
  }),
  collectSticker: (mediaId: string, signal?: AbortSignal) => call<DeviceCiphertext>(EP.stickers.collect, {
    method: 'POST', body: JSON.stringify({ media_id: mediaId }), signal: signal ?? null,
  }),
  removeSticker: (stickerId: string) => call<null>(EP.stickers.remove(stickerId), { method: 'DELETE' }),
  materializeSticker: (stickerId: string, conversationId: string, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.stickers.materialize(stickerId), {
      method: 'POST', body: JSON.stringify({ conversation_id: conversationId }), signal: signal ?? null,
    }),
  initSticker: (input: { mime?: ImageAttachment['mime']; width: number; height: number; original: { size: number }; preview: { size: number }; local?: boolean }, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.stickers.uploadInit, {
      method: 'POST', body: JSON.stringify({ width: input.width, height: input.height, mime: input.mime,
        variants: { original: input.original, preview: input.preview }, multipart: true, local: input.local }),
      signal: signal ?? null,
    }),
  completeSticker: (stickerId: string, sha256: { original: string; preview: string }, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.stickers.uploadComplete(stickerId), {
      method: 'POST', body: JSON.stringify({ sha256 }), signal: signal ?? null,
    }),
  register: (input: { username: string; password: string; confirmation: string; invitationCode: string }) =>
    send<{ accountId: string; username: string }>(EP.auth.register, input),
  devices:(packet?:DeviceCiphertext)=>packet?send<DeviceCiphertext>(EP.auth.devices,packet):call<DeviceCiphertext>(EP.auth.devices,{cache:'no-store'}),
  async login(username: string, password: string, deviceId: string,device?:unknown): Promise<SessionIdentity> {
    const identity = await send<SessionIdentity>(EP.auth.login, { username, password, device, device_id: deviceId });
    setAccessToken(identity.access_token);
    return identity;
  },
  /**
   * Refresh tokens rotate on every use, and the server treats a second use as a replay.
   * Two callers in the same tab must therefore share one request instead of racing.
   */
  refresh(): Promise<SessionIdentity> {
    refreshInFlight ??= call<SessionIdentity>(EP.auth.refresh,{method:'POST',body:'{}',signal:AbortSignal.timeout(15_000)})
      .finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  },
  async logout(): Promise<void> {
    await send<null>(EP.auth.logout, {});
    setAccessToken('');
  },
  handshakeFingerprint: () => call<{ fingerprint: string; public_key: string }>(EP.auth.handshake),
  handshakeTransport: {
    start: (clientNonce: string) => send<{ pq: string; serverNonce: string; salt: string; fingerprint: string }>(EP.auth.handshake + '/start', { client_nonce: clientNonce }),
    dh: (serverNonce: string, encryptedParams: string) => send<{ g: number; dhPrime: string; gA: string; sealed: string }>(EP.auth.handshake + '/dh', { server_nonce: serverNonce, encrypted_params: encryptedParams }),
    complete: (serverNonce: string, encryptedGB: string) => send<{ authKeyId: string }>(EP.auth.handshake + '/complete', { server_nonce: serverNonce, encrypted_g_b: encryptedGB }),
  } as HandshakeTransport,
  profile: () => call<WireProfile>(EP.profile.self),
  messageSettings: (signal?: AbortSignal) => call<MessageSettings>(EP.messageSettings, { cache: 'no-store', signal: signal ?? null }),
  updateMessageSettings: (patch: { forward_privacy: boolean } | { desktop_sticker_direct: boolean }) =>
    send<MessageSettings>(EP.messageSettings, patch, 'PUT'),
  updateProfile: (patch: { extension?: string; username?: string; nickname?: string; bio?: string; avatar?: string | null; privacy?: Partial<PrivacySettings> }) =>
    call<WireProfile>(EP.profile.self, { method: 'PATCH', body: JSON.stringify(patch) }),
  lookup: (username: string) => call<{ result: (WireProfileView & { relationship: 'available' | 'friend' | 'pending' | 'self' }) | null }>(EP.profile.lookup + '?username=' + encodeURIComponent(username)),
  profileOf: (username: string, card = false) => call<WireProfileView>(EP.profile.byUsername(username) + (card ? '?view=card' : '')),
  friends: () => call<{ friends: WireFriend[] }>(EP.friends.list),
  directory: (action: 'directory' | import('@closechat/shared/profile').FriendAction, ciphertext: string) =>
    send<DeviceCiphertext>(EP.friends[action], { ciphertext }),
  conversations: (signal?: AbortSignal) => call<{ conversations: WireConversation[] }>(EP.conversations.list, { signal: signal ?? null, cache: 'no-store' }),
  openConversation: (username: string) => send<{ conversation_id: string; conversation: WireConversation | null }>(EP.conversations.open, { username }),
  initImage: (conversationId: string, input: { mime?: ImageAttachment['mime']; width: number; height: number; original: { size: number }; preview: { size: number };
    digest?: string; proof?: string; local?: boolean }, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.media.uploadInit(conversationId), { method: 'POST', body: JSON.stringify({
      width: input.width, height: input.height, mime: input.mime, variants: { original: input.original, preview: input.preview }, multipart: true,
      digest: input.digest, proof: input.proof, local: input.local,
    }), signal: signal ?? null }),
  putImageBytes(url: string, bytes: Blob, signal?: AbortSignal, onProgress?: (loaded: number, total: number) => void): Promise<void> {
    const local = !/^https?:\/\//i.test(url);
    if (typeof XMLHttpRequest === 'undefined') {
      const headers = new Headers({ 'content-type': 'application/octet-stream' });
      if (local && accessToken) headers.set('authorization', 'Bearer ' + accessToken);
      const timeout = AbortSignal.timeout(60_000);
      return fetch(url, { method: 'PUT', body: bytes, headers, credentials: local ? 'same-origin' : 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).then(response => {
        if (!response.ok) throw new ApiError('image_upload_failed', response.status, '图片上传失败');
      });
    }
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const timeout = globalThis.setTimeout(() => { finish(new ApiError('image_upload_failed', 408, '图片上传超时')); xhr.abort(); }, 60_000);
      const finish = (error?: Error) => {
        globalThis.clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      const abort = () => { xhr.abort(); finish(new DOMException('Upload aborted', 'AbortError')); };
      xhr.open('PUT', url);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      if (local && accessToken) xhr.setRequestHeader('authorization', 'Bearer ' + accessToken);
      xhr.withCredentials = local;
      xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress?.(event.loaded, event.total); };
      xhr.onerror = () => finish(new ApiError('image_upload_failed', 0, '图片上传失败'));
      xhr.ontimeout = () => finish(new ApiError('image_upload_failed', 408, '图片上传超时'));
      xhr.onabort = () => finish(new DOMException('Upload aborted', 'AbortError'));
      xhr.onload = () => xhr.status >= 200 && xhr.status < 300
        ? finish() : finish(new ApiError('image_upload_failed', xhr.status, '图片上传失败'));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      xhr.send(bytes);
    });
  },
  completeImage: (mediaId: string, sha256: { original: string; preview: string }, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.media.uploadComplete(mediaId), { method: 'POST', body: JSON.stringify({ sha256 }), signal: signal ?? null }),
  async image(mediaId: string, variant: 'preview' | 'original', authKey: Uint8Array, signal: AbortSignal, reserve?: (bytes: number) => Promise<void>, display?:string,
    cacheOnly:CacheMode = false, sticker = false, prepared?: StickerDownloadTicket | null): Promise<Blob> {
    const { ticket, cacheId, endpoint, input, open, openEnvelope } =
      await authorizeImage(mediaId, variant, authKey, signal, sticker, display, prepared);
    async function decode(response: Response): Promise<VerifiedImage> {
      if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream' || !response.body) {
        throw new ApiError('media_unavailable', response.status, '图片暂时无法加载', {}, response.headers.get('retry-after'));
      }
      const bytes = await readMediaBytes(response.body, ticket.size);
      const image = await openEnvelope(bytes);
      signal.throwIfAborted();
      const envelope = new Blob([bytes]);
      if (input && !display) await mediaCache.write(input, envelope, signal);
      signal.throwIfAborted();
      return { image, envelope };
    }
    const load = async (): Promise<VerifiedImage> => {
      const inspect = cacheOnly === 'inspect';
      const cached = input && await mediaCache.read(input, signal,
        !inspect && !display && (!sticker || !!ticket.content_tag || ticket.mime === 'image/gif'), !inspect);
      if (cached) {
        try { return { image: await open(cached), envelope: cached }; }
        catch { signal.throwIfAborted(); await mediaCache.evict(cacheId); }
      }
      signal.throwIfAborted();
      if (inspect) throw new Error('media_cache_miss');
      if (input && !display && (input.contentTag || (variant === 'original' && ticket.mime === 'image/gif'))) {
        const image = await cachedMediaCopy(ticket, cacheId, authKey, signal);
        if (image) return { image, envelope: null };
        signal.throwIfAborted();
      }
      if (cacheOnly) throw new Error('media_cache_miss');
      await reserve?.(ticket.size);
      signal.throwIfAborted();
      if (ticket.direct_url) {
        try {
          return await decode(await fetch(ticket.direct_url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
            cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }));
        } catch { signal.throwIfAborted(); }
      }
      if (prepared && prepared.size <= MAX_PACK_OBJECT_BYTES) {
        return decode(await relayPackObject(authKey, prepared, signal));
      }
      return decode(await request(endpoint.object(mediaId, variant), mediaRequest(signal,display)));
    };
    if (!input || display || cacheOnly) return (await load()).image;
    const identity = JSON.stringify([variant, ticket.object_key, ticket.sha256, ticket.size]);
    const tag = input.contentTag ?? input.gifTag;
    const group = tag ? JSON.stringify([variant,ticket.mime,tag,ticket.size]) : identity;
    return sharedImage(authKey, identity, signal, load, open, group);
  },
  sticker(stickerId: string, variant: 'preview' | 'original', authKey: Uint8Array, signal: AbortSignal,
    reserve?: (bytes: number) => Promise<void>, display?: string, cacheOnly:CacheMode = false, prepared?: StickerDownloadTicket | null) {
    return api.image(stickerId, variant, authKey, signal, reserve, display, cacheOnly, true, prepared);
  },
  history: async (conversationId: string, query: { before_seq?: number; after_seq?: number; around_seq?: number; limit?: number; forward_group?: string; reading?: boolean; reading_from?: number; reading_to?: number } = {}, signal?: AbortSignal, generation?: string) => {
    const params = new URLSearchParams();
    if (query.before_seq !== undefined) params.set('before_seq', String(query.before_seq));
    if (query.after_seq !== undefined) params.set('after_seq', String(query.after_seq));
    if (query.around_seq !== undefined) params.set('around_seq', String(query.around_seq));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.forward_group !== undefined) params.set('forward_group', query.forward_group);
    if (query.reading) params.set('reading', '1');
    if (query.reading_from && query.reading_to) {
      params.set('reading_from', String(query.reading_from));
      params.set('reading_to', String(query.reading_to));
    }
    const suffix = params.toString();
    const path = EP.conversations.messages(conversationId) + (suffix ? '?' + suffix : '');
    type Page = { messages: HistoryMessage[]; conversation: WireConversation; reading?: { ciphertext: string }; forward_meta?: string;
      has_more: boolean; next_before: number | null; has_newer: boolean; next_after: number | null };
    if (!generation || query.forward_group) return call<Page>(path, { signal: signal ?? null, headers: messageHeaders });
    const candidates = await mediaCache.historyCandidates(conversationId,generation,query);
    signal?.throwIfAborted();
    const fetchPage = (tags: string[]) => call<Page & {reuse?: {seq:number; tag:string}[]}>(path, {
      signal:signal ?? null,cache:'no-store',headers:{...messageHeaders,'x-closechat-history':['v1',...tags].join(',')},
    });
    let page = await fetchPage(candidates.map(row=>row.tag));
    let restored: HistoryMessage[] = [];
    if (page.reuse?.length) {
      const confirmed = new Map(page.reuse.map(row=>[row.seq,row.tag]));
      restored = await mediaCache.restoreHistory(candidates.filter(row=>confirmed.get(row.seq)===row.tag));
      if (restored.length !== page.reuse.length) {
        restored = [];
        page = await fetchPage([]);
        if (page.reuse?.length) throw Error('invalid_history_response');
      }
    }
    signal?.throwIfAborted();
    void mediaCache.saveHistory(conversationId,generation,page.messages);
    return {...page,messages:[...page.messages,...restored].sort((a,b)=>a.seq-b.seq)};
  },
  trash: (query: { before?: string; conversationId?: string; since?: number; until?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.before) params.set('before', query.before);
    if (query.conversationId) params.set('conversation_id', query.conversationId);
    if (query.since !== undefined) params.set('since', String(query.since));
    if (query.until !== undefined) params.set('until', String(query.until));
    const suffix = params.toString();
    return call<WireTrashPage>(EP.messageTrash + (suffix ? '?' + suffix : ''), { headers: messageHeaders, signal: signal ?? null, cache: 'no-store' });
  },
  markRead: (conversationId: string, seq: number) => send<{ conversation: WireConversation }>(EP.conversations.read(conversationId), { seq }),
};

export function describeError(error: unknown, fallback = '操作未能完成，请重试'): string {
  if (error instanceof ApiError) {
    const copy: Record<string, string> = {
      plugin_untrusted: '签名未通过，请核对发布来源、公钥与撤销列表',
      plugin_schema_review: '存储结构不兼容，请核对版本差异和迁移计划',
      plugin_capacity: '插件运行容量已满，请稍后重试或检查启用数量',
      plugin_pending: '服务器的插件存储尚未就绪，请联系管理员完成基础表升级。',
      plugin_admission_unavailable: '插件请求保护服务不可用，请联系管理员检查 Redis 连接。',
      plugin_limit: '服务器插件未允许发送该消息',
      plugin_invalid: '请检查插件设置',
      plugin_input: '提交给插件的内容过长或格式不正确',
      plugin_size: '插件包超过大小限制',
      plugin_response: '插件返回了无效结果',
      plugin_execution: '插件运行失败，已停止本次操作',
      plugin_suspended: '插件连续失败，已暂停使用',
      plugin_host_limit: '插件本次调用超过上限',
      plugin_storage_missing: '插件数据表尚未同步，请联系管理员',
      plugin_storage: '插件数据读写失败，已停止本次操作',
      plugin_duplicate: '已存在相同的记录',
      plugin_network: '插件访问外部服务失败',
    plugin_rpc_denied: '插件没有声明调用该插件服务的权限',
    plugin_rpc_unavailable: '目标插件服务当前不可用',
    plugin_rpc_depth: '插件调用层级超过上限',
    plugin_store_missing: '插件包文件缺失，请检查服务器的插件目录',
      plugin_store: '插件包目录读取或写入失败，请检查服务器存储',
      plugin_schema_blocked: '插件数据结构存在需要人工处理的差异',
      plugin_schema_busy: '另一个插件结构同步正在进行',
      plugin_schema_failed: '插件数据结构同步未完成，请重新读取计划',
      plugin_conflict: '配置已存在，请重新打开',
      plugin_disabled: '管理员已暂停此功能',
      plugin_stale: '配置有变化，请重新读取',
      invalid_search: '搜索条件已失效，请重新输入',
      search_upgrade_pending: '搜索暂不可用，请在服务升级后重试',
      network: '网络不可用，请检查连接后重试',
      auth_required: '登录状态已失效，请重新登录',
      auth_failed: '登录状态已失效，请重新登录',
      login_blocked: '登录请求被拒绝，请核对访问地址或联系站点管理员',
      fingerprint_read_blocked: '读取服务器公钥的请求被拒绝，请联系站点管理员',
      handshake_blocked: '设备密钥协商请求被拒绝，请联系站点管理员',
      profile_read_blocked: '读取个人资料的请求被拒绝，请联系站点管理员',
      invalid_credentials: '用户名或密码不正确',
      invalid_login_request: '请填写用户名、密码并重新登录',
      rate_limited: '操作太频繁，请稍后再试',
      service_unavailable: '服务暂时不可用，请稍后再试',
      login_unavailable: '登录服务暂时不可用，请稍后再试',
      device_limit_reached: '登录设备数量已达上限，请先在已有设备退出登录后再试',
      device_unavailable: '当前设备无法完成登录绑定，请刷新页面后重试',
      registration_busy: '注册请求较多，请稍后再试',
      not_friends: '请先添加对方为好友',
      not_a_member: '这个会话已不可用',
      message_upgrade_pending: '图片与引用功能尚未启用，请联系部署者完成升级',
      reaction_upgrade_pending: '回应功能尚未启用，请联系部署者完成升级。',
      reaction_changed: '其他设备已更改回应，请重新选择。',
      reaction_unavailable: '请检查消息是否仍可见，贴纸包是否已添加。',
      invalid_image: '图片无法识别，请检查图片格式、尺寸或动图帧数',
      unsupported_image_upload: '图片格式不受支持',
      image_too_large: '图片过大，请选择 10 MiB 以内的图片',
      image_length_required: '图片上传不完整，请重新选择',
      incomplete_image_upload: '图片上传不完整，请重新选择',
      quota_exceeded: '文件空间不足，请清理后再上传',
      sticker_limit_reached: '表情库已满，最多保存 100 张表情',
      media_rekey_required: '这张旧图片暂时无法收藏，请重新发送后再试',
      references_changed: '发送记录已变化，请刷新文件列表后重新确认',
      media_upload_busy: '图片服务繁忙，请稍后再试',
      media_read_busy: '图片服务繁忙，请稍后再试',
      media_unavailable: '图片暂时无法加载',
      media_backend_unavailable: '图片存储暂时不可用',
      invalid_attachment: '这张图片已失效，请重新发送',
      invalid_reply: '原消息已无法引用，请取消引用后重发',
      recall_forbidden: '只能撤回自己发送的消息',
      delete_forbidden: '这条消息已无法删除',
      invalid_selection: '所选消息已不可用，请重新选择',
      invalid_forward: '所选消息已不可转发，请重新选择',
      forward_too_deep: '聊天记录已达可打开层级上限',
      duplicate_conflict: '这条消息与之前的发送记录冲突，请重新编辑',
      invalid_invitation: '邀请码无效、已过期或已用尽',
      invitation_required: '请输入邀请码',
      username_unavailable: '这个用户名已被占用',
      preference_changed: '其他设备已修改资料，请重新打开设置后再试',
      community_pending: '管理员同步数据库结构后即可使用此功能',
      notice_changed: '通知已更新，请重新查看',
      already_friends: '你们已经是好友',
      already_requested: '好友请求已发送，请等待对方回应',
      no_request: '没有待处理的好友请求',
      not_found: '请求的内容不存在或已不可用',
      invalid_request: '提交的信息不完整，请检查后重试',
      body_too_large: '提交的内容过大',
      unsupported_media_type: '提交的格式不受支持',
    };
    const mapped = Object.hasOwn(copy, error.code) ? copy[error.code] : undefined;
    if (mapped) return mapped;
    if (error.status === 401) return '登录状态已失效，请重新登录';
    if (error.status === 403) return '你没有执行此操作的权限';
    if (error.status === 404) return '请求的内容不存在或已不可用';
    if (error.status === 429) return '操作太频繁，请稍后再试';
    if (error.status >= 500) return '服务暂时不可用，请稍后再试';
  }
  if(error instanceof Error&&error.message==='device_unknown')return '当前设备会话已变化，请刷新后重试。';
  const message = error instanceof Error ? error.message.trim() : '';
  // 服务端内部错误、SQL 与栈信息不能进入用户界面。
  if (!message || /\b(?:SQL|schema|table|column|constraint|MySQL|ER_|ECONN|ENOENT|stack|undefined|null|internal|media_[a-z_]+|invalid_[a-z_]+|duplicate_[a-z_]+)\b/i.test(message)) {
    return fallback;
  }
  return message.length <= 160 ? message : fallback;
}
