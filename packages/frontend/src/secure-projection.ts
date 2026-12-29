/* Opens server-to-device projections. Plain profile models stay inside browser memory only. */
import { base64ToBytes, bytesToBase64, sealMessage, openMessage } from '@closechat/shared/client-crypto';
import type { SearchCommand, SearchResult, DeviceCiphertext, ForwardGroupMeta, FriendRequestState, FriendState, MessageContent } from '@closechat/shared/protocol';
import { igeDecryptPortable } from '@closechat/shared/aes';
import type { BlockRequest, BlockResult } from './projection-worker.ts';
import { restoreMessageContent } from '@closechat/shared/projection';
import { mediaCache } from './media-cache.ts';
import { api } from './api.ts';
import type { Conversation, Friend, FriendRequest, ProfileView, UserProfile, WireConversation, WireFriend, WireFriendRequest, WireProfile, WireProfileView, WireTrashPage } from './api.ts';
import { friendsStore, sessionStore } from './stores.ts';
import { privacySettings, type DirectoryCommand, type DirectorySummary, type FriendAction, type optionPatch } from '@closechat/shared/profile';

/** The device key every projection in this tab is sealed with; absent before handshake. */
export function currentDeviceKey(): Uint8Array | undefined {
  return sessionStore.get().device?.authKey;
}

// Only the per-packet block operation leaves the page. A worker startup failure
// uses the same portable core. A bad result must still fail openMessage's integrity check.
type Work = { finish:(bytes?:Uint8Array)=>void; timeout:number };
const pending = new Map<number, Work>();
let decryptor: Worker | undefined;
let nextBlock = 0;
let idle: number | undefined;
let unavailable = false;
function releaseDecryptor(worker: Worker) {
  if (worker !== decryptor) return;
  clearTimeout(idle);
  worker.terminate();
  decryptor = undefined;
  for (const task of pending.values()) {
    clearTimeout(task.timeout);
    task.finish();
  }
  pending.clear();
}

function createDecryptor() {
  const worker = new Worker(new URL('./projection-worker.ts', import.meta.url), {type:'module'});
  worker.onmessage = ({data}:MessageEvent<BlockResult>) => {
    const task = pending.get(data.id);
    if (worker !== decryptor || !task) return;
    clearTimeout(task.timeout);
    pending.delete(data.id);
    task.finish(data.bytes);
    if (!pending.size) idle = window.setTimeout(()=>releaseDecryptor(worker),30_000);
  };
  worker.onerror = worker.onmessageerror = () => {
    if (worker !== decryptor) return;
    unavailable = true;
    releaseDecryptor(worker);
  };
  return worker;
}

function projectionBlocks(key:Uint8Array, iv:Uint8Array, body:Uint8Array) {
  if (body.length < 4096 || typeof window === 'undefined' || typeof Worker !== 'function' || unavailable)
    return igeDecryptPortable(key,iv,body);
  try {
    decryptor ??= createDecryptor();
  } catch {
    unavailable = true;
    return igeDecryptPortable(key,iv,body);
  }
  const worker = decryptor;
  const id = ++nextBlock;
  clearTimeout(idle);
  return new Promise<Uint8Array>((resolve,reject) => {
    const timeout = window.setTimeout(()=>releaseDecryptor(worker),15_000);
    pending.set(id,{timeout,finish:bytes=>{
      try {
        resolve(bytes ?? igeDecryptPortable(key,iv,body));
      } catch (error) { reject(error); }
      finally { key.fill(0); iv.fill(0); }
    }});
    try { worker.postMessage({id,key,iv,body} satisfies BlockRequest); }
    catch { releaseDecryptor(worker); }
  });
}

export async function openDeviceValue<T>(authKey: Uint8Array, sealed: DeviceCiphertext): Promise<T> {
  const plaintext = await openMessage(authKey, base64ToBytes(sealed.ciphertext), 'server-to-client', projectionBlocks);
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

export async function openDeviceMessage(authKey: Uint8Array, sealed: DeviceCiphertext): Promise<MessageContent> {
  const content = restoreMessageContent(await openDeviceValue<MessageContent>(authKey, sealed));
  if (typeof content.text !== 'string') throw new Error('消息格式不正确');
  return content;
}

export async function openMediaResult<T>(result: Promise<DeviceCiphertext>): Promise<T> {
  const key = currentDeviceKey();
  const packet = await result;
  if (!key || key !== currentDeviceKey() || !packet?.ciphertext) throw new Error('device_unknown');
  const value = await openDeviceValue<T>(key, packet);
  if (key !== currentDeviceKey()) throw new Error('device_unknown');
  return value;
}

export async function protectMessages(pluginId:string,command: {action:string;[key:string]:unknown}) {
  const key = currentDeviceKey();
  if (!key) throw Error('device_unknown');
  const payload = new TextEncoder().encode(JSON.stringify({ type: 'message.protect.v1', plugin_id:pluginId, command }));
  try {
    const ciphertext = bytesToBase64(await sealMessage(key,payload,'client-to-server'));
    const response = await api.pluginCommand({ ciphertext });
    const result = await openDeviceValue<import('@closechat/shared/plugins').AccessResult>(key,response);
    if (currentDeviceKey() !== key) throw Error('device_unknown');
    for (const row of result.display?.rows ?? []) row.content = restoreMessageContent(row.content);
    const changes=result.marked?result.changes:undefined;
    if(changes?.length){
      window.dispatchEvent(new Event('closechat:invalidate'));
      for(const change of changes)void mediaCache.revoke(change.conversation,change.seqs);
    }
    return result;
  } finally { payload.fill(0); }
}

/** Runs a declared server command for the active device; state stays on the server. */
export async function runPluginCommand(pluginId: string, command: string, input: unknown) {
  const key = currentDeviceKey();
  if (!key) throw Error('device_unknown');
  const payload = new TextEncoder().encode(JSON.stringify({ type: 'plugin.command.v1', plugin_id: pluginId, command, input }));
  try {
    const ciphertext = bytesToBase64(await sealMessage(key, payload, 'client-to-server'));
    const response = await api.pluginCommand({ ciphertext });
    const result = await openDeviceValue<{ output: unknown }>(key, response);
    if (currentDeviceKey() !== key) throw Error('device_unknown');
    return result.output;
  } finally { payload.fill(0); }
}

export async function searchCloud(command: SearchCommand, signal?: AbortSignal): Promise<SearchResult> {
  const key = currentDeviceKey();
  if (!key) throw new Error('设备密钥尚未就绪，请稍后重试');
  const payload = new TextEncoder().encode(JSON.stringify({ type: 'search', command }));
  const ciphertext = bytesToBase64(await sealMessage(key, payload, 'client-to-server'));
  const response = await api.search({ ciphertext }, signal);
  signal?.throwIfAborted();
  if (currentDeviceKey() !== key) throw new Error('设备已切换，请重新搜索');
  const result = await openDeviceValue<SearchResult>(key, response).catch(() => { throw new Error('无法读取搜索结果，请重新搜索'); });
  for (const hit of result.hits) hit.content = restoreMessageContent(hit.content);
  return result;
}

export async function openForwardMeta(authKey: Uint8Array, packet: string): Promise<ForwardGroupMeta> {
  const plaintext = await openMessage(authKey, base64ToBytes(packet), 'server-to-client');
  return JSON.parse(new TextDecoder().decode(plaintext)) as ForwardGroupMeta;
}

export async function openAvatar(authKey: Uint8Array, avatar: DeviceCiphertext | null): Promise<string | null> {
  return avatar ? (await openDeviceValue<{ avatar: string | null }>(authKey, avatar)).avatar : null;
}

export async function openConversation(authKey: Uint8Array, wire: WireConversation): Promise<Conversation> {
  const [avatar, preview] = await Promise.all([
    openAvatar(authKey, wire.peer_avatar),
    wire.last_message ? openDeviceValue<Pick<import('./api.ts').ConversationSummary, 'text' | 'protected_by' | 'navigation' | 'covers'>>(authKey, wire.last_message) : null,
  ]);
  return { ...wire, peer_avatar: avatar,
    last_message: wire.last_message && preview ? { ...wire.last_message, text: preview.protected_by ? '' : preview.text,
      ...(!preview.protected_by && preview.covers ? { covers: preview.covers } : {}),
      ...(preview.navigation ? { navigation: preview.navigation } : {}),
      ...(preview.protected_by ? { protected_by: preview.protected_by } : {}) } : null };
}

export async function openConversations(authKey: Uint8Array, wire: readonly WireConversation[]): Promise<Conversation[]> {
  return Promise.all(wire.map(conversation => openConversation(authKey, conversation)));
}

export async function openFriend(authKey: Uint8Array, wire: WireFriend | FriendState): Promise<Friend> {
  return { account_id: wire.account_id, username: wire.username, nickname: wire.nickname,
    avatar: await openAvatar(authKey, wire.avatar), presence: wire.presence };
}

export async function openFriends(authKey: Uint8Array, wire: readonly WireFriend[]): Promise<Friend[]> {
  return Promise.all(wire.map(friend => openFriend(authKey, friend)));
}

export async function openFriendRequest(authKey: Uint8Array, wire: WireFriendRequest | FriendRequestState): Promise<FriendRequest> {
  return { account_id: wire.account_id, username: wire.username, nickname: wire.nickname,
    avatar: await openAvatar(authKey, wire.avatar), requested_at: wire.requested_at };
}

export async function openRequests(authKey: Uint8Array, wire: readonly WireFriendRequest[]): Promise<FriendRequest[]> {
  return Promise.all(wire.map(request => openFriendRequest(authKey, request)));
}

export async function openProfile(authKey: Uint8Array, wire: WireProfile): Promise<UserProfile> {
  return { ...wire, avatar: await openAvatar(authKey, wire.avatar) } as UserProfile;
}

export async function openProfileView(authKey: Uint8Array, wire: WireProfileView): Promise<ProfileView> {
  const { display, ...identity } = wire;
  const [avatar, fields] = await Promise.all([
    openAvatar(authKey, wire.avatar),
    display ? openDeviceValue<NonNullable<ProfileView['display']>>(authKey, display) : null,
  ]);
  return { ...identity, avatar, ...(fields ? {display: fields} : {}) };
}

export interface TrashMessage {
  conversationId: string;
  seq: number;
  sender: string;
  at: number;
  deletedAt: number;
  content: MessageContent;
}

export interface TrashPage {
  items: TrashMessage[];
  nextBefore: string | null;
}

export async function openTrashPage(authKey: Uint8Array, wire: WireTrashPage): Promise<TrashPage> {
  const items = await Promise.all(wire.items.map(async item => ({
    conversationId: item.conversation_id, seq: item.seq, sender: item.sender,
    at: item.at, deletedAt: item.deleted_at,
    content: await openDeviceMessage(authKey, item),
  })));
  return { items, nextBefore: wire.next_before };
}

export async function loginDevices(target?:string){
  const {device,identity}=sessionStore.get();
  if(!device||!identity)throw Error('device_unknown');
  const key=device.authKey;
  const packet=target?{ciphertext:bytesToBase64(await sealMessage(key,new TextEncoder().encode(
    JSON.stringify({type:'devices.terminate',login:identity.session_id,id:target})),'client-to-server'))}:undefined;
  const result=await openDeviceValue<{devices:import('@closechat/shared/protocol').LoginDevice[]}>(key,await api.devices(packet));
  if(currentDeviceKey()!==key)throw Error('device_unknown');
  return result.devices;
}

type DeviceListener=(devices?:import('@closechat/shared/protocol').LoginDevice[])=>void;
const listeners=new Set<DeviceListener>();
export function subscribeDevices(listener:DeviceListener){
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
/** An absent packet means a WS sync just completed. Fetch one authoritative
 * snapshot after a gap. Normal updates already contain the sealed snapshot. */
export async function deliverDevices(packet?:DeviceCiphertext){
  if(!listeners.size)return;
  const {device,identity}=sessionStore.get();
  if(!device||!identity)return;
  if(!packet){for(const listener of listeners)listener();return;}
  try{
    const value=await openDeviceValue<{type:string;account:string;login:string;devices:import('@closechat/shared/protocol').LoginDevice[]}>(device.authKey,packet);
    if(currentDeviceKey()!==device.authKey||identity.account_id!==value.account||identity.session_id!==value.login||
      value.type!=='devices.changed'||!Array.isArray(value.devices))return;
    for(const listener of listeners)listener(value.devices);
  }catch{
    if(currentDeviceKey()===device.authKey)for(const listener of listeners)listener();
  }
}

async function devicePacket(type: string, command: unknown) {
  const { device, identity } = sessionStore.get();
  if (!device || !identity) throw Error('device_unknown');
  const bytes = new TextEncoder().encode(JSON.stringify({ type, login: identity.session_id, command }));
  try {
    const packet = await sealMessage(device.authKey, bytes, 'client-to-server');
    if (device.authKey !== currentDeviceKey()) throw Error('device_unknown');
    return bytesToBase64(packet);
  } finally { bytes.fill(0); }
}

export function personalPacket(patch: ReturnType<typeof optionPatch.parse>) {
  return devicePacket('profile.options', patch);
}

export async function directory<T>(command: DirectoryCommand): Promise<T> {
  return openMediaResult<T>(api.directory('directory', await devicePacket('directory',command)));
}

let generation = 0;
let scheduled: ReturnType<typeof setTimeout> | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
export function refreshDirectory() {
  const key = currentDeviceKey();
  const serial = ++generation;
  clearTimeout(scheduled);
  clearTimeout(expiry);
  if (!key) return;
  if (friendsStore.get().error) friendsStore.set(state => ({...state, error:''}));
  scheduled = setTimeout(() => {
    void directory<DirectorySummary>({ action: 'summary' }).then(summary => {
      if (serial !== generation || key !== currentDeviceKey()) return;
      // The next deadline comes from the same database clock as the badge. Long waits exceed the browser timer range.
      if (summary.expiresInMs) {
        const deadline = Date.now() + summary.expiresInMs;
        const update = () => {
          if (serial !== generation || key !== currentDeviceKey()) return;
          const remaining = deadline - Date.now();
          if (remaining > 0) expiry = setTimeout(update, Math.min(remaining, 2_147_483_647));
          else refreshDirectory();
        };
        update();
      }
      const { profile } = sessionStore.get();
      const options = summary.options;
      if (profile && options?.profile) {
        sessionStore.set({ ...sessionStore.get(), profile: { ...profile, privacy: privacySettings(options) } });
      }
      friendsStore.set({ ...friendsStore.get(), summary, revision: serial, error: '' });
    }).catch(() => {
      if (serial !== generation || key !== currentDeviceKey()) return;
      friendsStore.set({ ...friendsStore.get(), revision: serial, error: '好友请求和隐私设置暂时无法刷新' });
    });
  }, 60);
}

export async function friendAction(action: FriendAction, username: string, verification?: string) {
  try {
    const ciphertext = await devicePacket('friend.' + action, { username, verification });
    return await openMediaResult<{status: string}>(api.directory(action, ciphertext));
  } finally { refreshDirectory(); }
}
