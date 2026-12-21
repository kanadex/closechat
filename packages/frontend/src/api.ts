/*
 * HTTP client for the versioned chat API. The access token lives only in memory; the
 * refresh token is an HttpOnly cookie, so a reload restores the session without ever
 * exposing long-lived credentials to page script.
 */
import { EP } from '@closechat/shared/endpoints';
import { MAX_IMAGE_UPLOAD_BYTES, type ConversationState, type DeviceCiphertext, type FriendRequestState, type FriendState,
  type ImageAttachment, type ImageDownloadTicket, type StickerDownloadTicket, type StickerUploadTicket } from '@closechat/shared/protocol';
import { base64ToBytes, openMessage, type HandshakeTransport } from '@closechat/shared/client-crypto';
import { cacheSource, mediaCache } from './media-cache.ts';

export interface SessionIdentity {
  account_id: string;
  username: string;
  device_id: string;
  access_token: string;
  access_expires_at: number;
  session_id: string;
}

export interface PrivacySettings {
  profile: 'public' | 'friends' | 'self';
  nickname: 'public' | 'friends' | 'self';
  bio: 'public' | 'friends' | 'self';
  joinedAt: 'public' | 'friends' | 'self';
  isSearchable: boolean;
  sharesPresence: boolean;
}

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
}

export interface Friend {
  account_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  presence: 'online' | 'offline' | 'unknown';
}

export type WireProfile = Omit<UserProfile, 'avatar'> & { avatar: DeviceCiphertext | null };
export type WireProfileView = Omit<ProfileView, 'avatar'> & { avatar: DeviceCiphertext | null };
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
    if(response.status===401&&token&&renew&&(!init.method||init.method==='GET')&&
       (accessToken!==token||await renewAccess())&&accessToken)response=await run();
    if (response.status === 429 && (path.startsWith(EP.media.root + '/') || path.startsWith(EP.stickers.root + '/'))
      && (!init.method || init.method === 'GET')) {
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

export const api = {
  plugins: async (resource?:import('@closechat/shared/plugins').PluginResource) => {
    const {webProfile}=await import('../../plugin-loader/catalog.ts');
    return call<import('@closechat/shared/plugins').Catalog|import('@closechat/shared/plugins').Bundle>(EP.plugins,{
      cache:'no-store',signal:AbortSignal.timeout(20_000),headers:{'x-closechat-plugins':JSON.stringify(webProfile),
        ...(resource?{'x-closechat-resource':JSON.stringify(resource)}:{})}
    });
  },
  pluginCommand: (packet: DeviceCiphertext) => call<DeviceCiphertext>(EP.plugins, {
    method: 'POST', body: JSON.stringify(packet), cache: 'no-store',
  }),
  search: (packet: DeviceCiphertext, signal?: AbortSignal) =>
    call<DeviceCiphertext>(EP.search, { method: 'POST', body: JSON.stringify(packet), cache: 'no-store', signal: signal ?? null }),
  cloudFiles: (body: { scope?: 'all' | 'sent' | 'received'; conversationId?: string; since?: number; until?: number;
    cursor?: string; remove?: string; revision?: string; related?: string; auto?: boolean }, signal?: AbortSignal) =>
    call<{ packet: string }>(EP.cloudFiles, { method: 'POST', body: JSON.stringify(body), signal: signal ?? null, cache: 'no-store' }),
  stickerList: () => call<{ packet: string }>(EP.stickers.list, { cache: 'no-store' }),
  collectSticker: (mediaId: string, signal?: AbortSignal) => call<ImageAttachment>(EP.stickers.collect, {
    method: 'POST', body: JSON.stringify({ media_id: mediaId }), signal: signal ?? null,
  }),
  removeSticker: (stickerId: string) => call<null>(EP.stickers.remove(stickerId), { method: 'DELETE' }),
  materializeSticker: (stickerId: string, conversationId: string, signal?: AbortSignal) =>
    call<ImageAttachment>(EP.stickers.materialize(stickerId), {
      method: 'POST', body: JSON.stringify({ conversation_id: conversationId }), signal: signal ?? null,
    }),
  initSticker: (input: { width: number; height: number; original: { size: number }; preview: { size: number }; local?: boolean }, signal?: AbortSignal) =>
    call<StickerUploadTicket>(EP.stickers.uploadInit, {
      method: 'POST', body: JSON.stringify({ width: input.width, height: input.height,
        variants: { original: input.original, preview: input.preview }, multipart: true, local: input.local }),
      signal: signal ?? null,
    }),
  completeSticker: (stickerId: string, sha256: { original: string; preview: string }, signal?: AbortSignal) =>
    call<ImageAttachment>(EP.stickers.uploadComplete(stickerId), {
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
  messageSettings: () => call<{ forward_privacy: boolean }>(EP.messageSettings),
  updateMessageSettings: (forward_privacy: boolean) => send<{ forward_privacy: boolean }>(EP.messageSettings, { forward_privacy }, 'PUT'),
  updateProfile: (patch: { username?: string; nickname?: string; bio?: string; avatar?: string | null; privacy?: Partial<PrivacySettings> }) =>
    call<WireProfile>(EP.profile.self, { method: 'PATCH', body: JSON.stringify(patch) }),
  lookup: (username: string) => call<{ result: (WireProfileView & { relationship: 'available' | 'friend' | 'pending' | 'self' }) | null }>(EP.profile.lookup + '?username=' + encodeURIComponent(username)),
  profileOf: (username: string, card = false) => call<WireProfileView>(EP.profile.byUsername(username) + (card ? '?view=card' : '')),
  friends: () => call<{ friends: WireFriend[] }>(EP.friends.list),
  requests: () => call<{ requests: WireFriendRequest[] }>(EP.friends.requests),
  friendAction: (action: 'request' | 'accept' | 'reject' | 'remove', username: string) => send<{ status: string }>(EP.friends[action], { username }),
  conversations: () => call<{ conversations: WireConversation[] }>(EP.conversations.list),
  openConversation: (username: string) => send<{ conversation_id: string; conversation: WireConversation | null }>(EP.conversations.open, { username }),
  initImage: (conversationId: string, input: { width: number; height: number; original: { size: number }; preview: { size: number };
    digest?: string; proof?: string; local?: boolean }, signal?: AbortSignal) =>
    call<ImageUploadTicket | { attachment: ImageAttachment }>(EP.media.uploadInit(conversationId), { method: 'POST', body: JSON.stringify({
      width: input.width, height: input.height, variants: { original: input.original, preview: input.preview }, multipart: true,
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
    call<ImageAttachment>(EP.media.uploadComplete(mediaId), { method: 'POST', body: JSON.stringify({ sha256 }), signal: signal ?? null }),
  uploadImage(conversationId: string, file: Blob, signal?: AbortSignal, onProgress?: (fraction: number) => void): Promise<ImageAttachment> {
    const path = EP.media.upload(conversationId);
    if (typeof XMLHttpRequest === 'undefined') return call<ImageAttachment>(path, {
      method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else {
          try {
            const payload = JSON.parse(xhr.responseText) as { code?: unknown; message?: unknown; data?: ImageAttachment };
            if (xhr.status >= 200 && xhr.status < 300 && payload?.data) resolve(payload.data);
            else reject(new ApiError(typeof payload?.code === 'string' ? payload.code : 'request_failed', xhr.status,
              typeof payload?.message === 'string' ? payload.message : '图片上传失败'));
          } catch { reject(new ApiError('request_failed', xhr.status, '图片上传失败')); }
        }
      };
      const abort = () => { xhr.abort(); finish(new DOMException('Upload aborted', 'AbortError')); };
      xhr.open('POST', path);
      xhr.timeout = 60_000;
      xhr.ontimeout = () => finish(new ApiError('network', 408, '图片上传超时'));
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.setRequestHeader('x-closechat-request', '1');
      if (accessToken) xhr.setRequestHeader('authorization', 'Bearer ' + accessToken);
      xhr.withCredentials = true;
      xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress?.(event.loaded / event.total); };
      xhr.onerror = () => finish(new ApiError('network', 0, '图片上传失败'));
      xhr.onabort = () => finish(new DOMException('Upload aborted', 'AbortError'));
      xhr.onload = () => finish();
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      xhr.send(file);
    });
  },
  async image(mediaId: string, variant: 'preview' | 'original', authKey: Uint8Array, signal: AbortSignal, reserve?: (bytes: number) => Promise<void>, display?:string): Promise<Blob> {
    const { ciphertext } = await imageTicket(authKey,EP.media.download(mediaId, variant),signal,display)
      .catch(error=>{
        if(error instanceof ApiError && error.status===404)void mediaCache.evict(mediaId);
        throw error;
      });
    const payload = await openMessage(authKey, base64ToBytes(ciphertext), 'server-to-client');
    const ticket = JSON.parse(new TextDecoder().decode(payload)) as ImageDownloadTicket;
    if (ticket.media_id !== mediaId || ticket.variant !== variant || !Number.isSafeInteger(ticket.size)
        || ticket.size <= 29 || ticket.size > MAX_IMAGE_UPLOAD_BYTES + 29 || !/^[a-f0-9]{64}$/.test(ticket.sha256)) {
      throw new Error('invalid_image_ticket');
    }
    signal.throwIfAborted();
    const input=ticket.source ? {mediaId,variant,digest:ticket.sha256,
      source:await cacheSource(ticket.source.conversation,ticket.source.seq)} : undefined;
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(base64ToBytes(ticket.key)), 'AES-GCM', false, ['decrypt']);
    async function decode(response: Response): Promise<Blob> {
      if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream' || !response.body) {
        throw new ApiError('media_unavailable', response.status, '图片暂时无法加载', {}, response.headers.get('retry-after'));
      }
      const reader = response.body.getReader();
      const bytes = new Uint8Array(ticket.size);
      let offset = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.length > bytes.length) throw new Error('invalid_image_size');
          bytes.set(value, offset);
          offset += value.length;
        }
      } finally { await reader.cancel().catch(() => undefined); }
      if (offset !== bytes.length) throw new Error('invalid_image_envelope');
      const blob=await openEnvelope(bytes);
      signal.throwIfAborted();
      if(input && !display)await mediaCache.write(input,new Blob([bytes])).catch(()=>undefined);
      signal.throwIfAborted();
      return blob;
    }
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
      return new Blob([plain], { type: 'image/webp' });
    }
    const cached=input && await mediaCache.read(input,signal);
    if(cached) {
      try{return await openEnvelope(new Uint8Array(await cached.arrayBuffer()));}
      catch{signal.throwIfAborted();await mediaCache.evict(mediaId);}
    }
    await reserve?.(ticket.size);
    signal.throwIfAborted();
    if (ticket.direct_url) {
      try {
        return await decode(await fetch(ticket.direct_url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
          cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }));
      } catch { signal.throwIfAborted(); }
    }
    return decode(await request(EP.media.object(mediaId, variant), mediaRequest(signal,display)));
  },
  async sticker(stickerId: string, variant: 'preview' | 'original', authKey: Uint8Array, signal: AbortSignal,
    reserve?: (bytes: number) => Promise<void>, display?: string): Promise<Blob> {
    const { ciphertext } = await imageTicket(authKey, EP.stickers.download(stickerId, variant), signal, display);
    const payload = await openMessage(authKey, base64ToBytes(ciphertext), 'server-to-client');
    const ticket = JSON.parse(new TextDecoder().decode(payload)) as StickerDownloadTicket;
    if (ticket.sticker_id !== stickerId || ticket.variant !== variant || !Number.isSafeInteger(ticket.size)
      || ticket.size <= 29 || ticket.size > MAX_IMAGE_UPLOAD_BYTES + 29 || !/^[a-f0-9]{64}$/.test(ticket.sha256)) {
      throw new Error('invalid_image_ticket');
    }
    signal.throwIfAborted();
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(base64ToBytes(ticket.key)), 'AES-GCM', false, ['decrypt']);
    async function decode(response: Response): Promise<Blob> {
      if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream' || !response.body) {
        throw new ApiError('media_unavailable', response.status, '图片暂时无法加载', {}, response.headers.get('retry-after'));
      }
      const reader = response.body.getReader();
      const bytes = new Uint8Array(ticket.size);
      let offset = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.length > bytes.length) throw new Error('invalid_image_size');
          bytes.set(value, offset);
          offset += value.length;
        }
      } finally { await reader.cancel().catch(() => undefined); }
      if (offset !== bytes.length || bytes[0] !== 1) throw new Error('invalid_image_envelope');
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      if (hash !== ticket.sha256) throw new Error('invalid_image_digest');
      const sealed = new Uint8Array(bytes.length - 13);
      sealed.set(bytes.subarray(29));
      sealed.set(bytes.subarray(13, 29), bytes.length - 29);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(1, 13),
        additionalData: new Uint8Array([1, ...new TextEncoder().encode(ticket.object_key)]) }, key, sealed);
      signal.throwIfAborted();
      return new Blob([plain], { type: 'image/webp' });
    }
    await reserve?.(ticket.size);
    signal.throwIfAborted();
    if (ticket.direct_url) {
      try {
        return await decode(await fetch(ticket.direct_url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
          cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }));
      } catch { signal.throwIfAborted(); }
    }
    return decode(await request(EP.stickers.object(stickerId, variant), mediaRequest(signal, display)));
  },
  history: (conversationId: string, query: { before_seq?: number; after_seq?: number; around_seq?: number; limit?: number; forward_group?: string } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.before_seq !== undefined) params.set('before_seq', String(query.before_seq));
    if (query.after_seq !== undefined) params.set('after_seq', String(query.after_seq));
    if (query.around_seq !== undefined) params.set('around_seq', String(query.around_seq));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.forward_group !== undefined) params.set('forward_group', query.forward_group);
    const suffix = params.toString();
    return call<{ messages: HistoryMessage[]; conversation: WireConversation; forward_meta?: string;
      has_more: boolean; next_before: number | null; has_newer: boolean; next_after: number | null }>(
      EP.conversations.messages(conversationId) + (suffix ? '?' + suffix : ''), signal ? { signal } : {},
    );
  },
  trash: (query: { before?: string; conversationId?: string; since?: number; until?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.before) params.set('before', query.before);
    if (query.conversationId) params.set('conversation_id', query.conversationId);
    if (query.since !== undefined) params.set('since', String(query.since));
    if (query.until !== undefined) params.set('until', String(query.until));
    const suffix = params.toString();
    return call<WireTrashPage>(EP.messageTrash + (suffix ? '?' + suffix : ''), { signal: signal ?? null, cache: 'no-store' });
  },
  markRead: (conversationId: string, seq: number) => send<{ conversation: Conversation }>(EP.conversations.read(conversationId), { seq }),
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
      invalid_image: '图片无法识别，请换一张 JPEG、PNG 或 WebP 图片',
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
