/*
 * Two independent stores keep the message list and the friend list apart: separate
 * fetches, separate loading and error states, separate components. Nothing filters one
 * list to build the other.
 */
import { api } from './api.ts';
import { MAX_STICKERS_PER_ACCOUNT, type MessageSettings, type StickerList, type StickerUpdate } from '@closechat/shared/protocol';
import { mediaCache } from './media-cache.ts';
import { openDeviceValue } from './secure-projection.ts';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Conversation } from './api.ts';
import type { Friend, FriendRequest, UserProfile } from './api.ts';
import type { DeviceSession } from '@closechat/shared/client-crypto';

export interface Store<T> {
  get: () => T;
  set: (next: T | ((previous: T) => T)) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (next) => {
      state = typeof next === 'function' ? (next as (previous: T) => T)(state) : next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

// 面板关闭时不持有快照，换号、重连与另一设备写入都会使在途请求失效。
export function useMessagePreferences(enabled: boolean) {
  const session = useStore(sessionStore);
  const id = enabled && session.phase === 'authenticated' ? session.identity?.session_id : undefined;
  const [state, set] = useState<{ id: string; value?: MessageSettings; failed?: boolean }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!id) { set(undefined); return; }
    let controller: AbortController | undefined;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      set({ id });
      void api.messageSettings(signal).then(value => {
        if (!signal.aborted) set({ id, value });
      }, () => { if (!signal.aborted) set({ id, failed: true }); });
    };
    refresh();
    window.addEventListener('closechat:message-settings', refresh);
    return () => {
      controller?.abort();
      window.removeEventListener('closechat:message-settings', refresh);
    };
  }, [id, attempt]);
  const current = id && state?.id === id ? state : undefined;
  return { value: current?.value, failed: !!current?.failed, retry: () => retry(n => n + 1) };
}

export type LoadPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface SessionState {
  identity: { account_id: string; username: string; device_id: string; session_id: string } | null;
  device: DeviceSession | null;
  profile: UserProfile | null;
  /** booting restores a session without asking the user; unauthenticated shows the auth pages. */
  phase: 'booting' | 'unauthenticated' | 'authenticated';
  problem: string;
}

export const sessionStore = createStore<SessionState>({
  identity: null, device: null, profile: null, phase: 'booting', problem: '',
});

// 每个会话共享一次在途校验。通知只置脏，隐藏面板不拉取，旧会话的异步回调不能发布。
const library = createStore<{ catalog?: StickerList; error?: unknown; loading: boolean }>({ loading: false });
let libraryKey: Uint8Array | undefined;
let pending: AbortController | undefined;
let dirty = true;
let readers = 0;

sessionStore.subscribe(() => {
  const session = sessionStore.get();
  const key = session.phase === 'authenticated' ? session.device?.authKey : undefined;
  if (key === libraryKey) return;
  libraryKey = key;
  pending?.abort();
  pending = undefined;
  dirty = true;
  library.set({ loading: false });
});

function validCatalog(page: StickerList) {
  return Array.isArray(page?.stickers) && page.stickers.length <= MAX_STICKERS_PER_ACCOUNT &&
    page.stickers.every(item => typeof item?.id === 'string' && !!item.id) &&
    new Set(page.stickers.map(item => item.id)).size === page.stickers.length &&
    (page.revision === undefined || /^[a-f0-9]{64}$/.test(page.revision));
}

function mergeLibrary(previous: StickerList | undefined, update: StickerUpdate): StickerList | undefined {
  if ('stickers' in update) return validCatalog(update) ? update : undefined;
  if (!previous?.revision) return;
  if ('unchanged' in update) return update.revision === previous.revision ? previous : undefined;
  if (update.base !== previous.revision || !Array.isArray(update.added) ||
      !Array.isArray(update.order) || update.order.length > MAX_STICKERS_PER_ACCOUNT) return;
  const items = new Map([...previous.stickers, ...update.added].map(item => [item.id, item]));
  const page = { revision: update.revision, stickers: update.order.map(id => items.get(id)!) };
  return validCatalog(page) ? page : undefined;
}

async function refreshLibrary() {
  const key = libraryKey;
  const { identity } = sessionStore.get();
  if (!key || !identity || !dirty || pending || !readers) return;
  const scope = identity.account_id + ':' + identity.device_id;
  const controller = new AbortController();
  const { signal } = controller;
  pending = controller;
  dirty = false;
  let catalog = library.get().catalog;
  library.set({ ...(catalog && { catalog }), loading: !catalog });
  try {
    if (!catalog) {
      const saved = await mediaCache.readCatalog(scope);
      if (signal.aborted) return;
      if (saved && validCatalog(saved)) {
        catalog = saved;
        library.set({ catalog, loading: false });
      }
    }
    const fetchUpdate = async (revision?: string) => {
      const { packet } = await api.stickerList(revision, signal);
      return openDeviceValue<StickerUpdate>(key, { ciphertext: packet });
    };
    let next = mergeLibrary(catalog, await fetchUpdate(catalog?.revision));
    if (!next && catalog?.revision && !signal.aborted) next = mergeLibrary(undefined, await fetchUpdate());
    if (!next) throw new Error('invalid_sticker_list');
    if (signal.aborted) return;
    if (next !== catalog) void mediaCache.saveCatalog(scope, next);
    library.set({ catalog: next, loading: false });
  } catch (error) {
    if (!signal.aborted) library.set({ ...(catalog && { catalog }), loading: false, error });
  } finally {
    if (controller === pending) {
      pending = undefined;
      if (dirty) void refreshLibrary();
    }
  }
}

export function invalidateStickers() {
  dirty = true;
  void refreshLibrary();
}

export function useStickerLibrary(enabled: boolean) {
  const key = useStore(sessionStore).device?.authKey;
  const state = useStore(library);
  useEffect(() => {
    if (!enabled || !key) return;
    readers++;
    if (!pending && (!library.get().catalog?.revision || library.get().error)) dirty = true;
    void refreshLibrary();
    return () => { readers--; };
  }, [enabled, key]);
  return { stickers: state.catalog?.stickers ?? null, loading: state.loading,
    loadError: state.error, load: invalidateStickers };
}

export interface FriendsState {
  summary?: import('@closechat/shared/profile').DirectorySummary;
  revision?: number;
  phase: LoadPhase;
  friends: Friend[];
  requests: FriendRequest[];
  error: string;
}

export const friendsStore = createStore<FriendsState>({ phase: 'idle', friends: [], requests: [], error: '' });

export interface ConversationsState {
  phase: LoadPhase;
  conversations: Conversation[];
  error: string;
}

export const conversationsStore = createStore<ConversationsState>({ phase: 'idle', conversations: [], error: '' });

import type { OutboxView } from './outbox.ts';

export const outboxStore = createStore<OutboxView[]>([]);

export function totalUnread(conversations: readonly Conversation[]): number {
  return conversations.reduce((sum, conversation) => sum + conversation.unread, 0);
}

export function incomingRequests(state: FriendsState): number {
  return state.summary?.incoming ?? state.requests.length;
}

export function setFriends(next: Friend[], requests: FriendRequest[]): void {
  friendsStore.set(state => ({ ...state, phase: 'ready', friends: next, requests }));
}

export function upsertFriend(friend: Friend): void {
  const state = friendsStore.get();
  const others = state.friends.filter(entry => entry.account_id !== friend.account_id);
  friendsStore.set({ ...state, friends: [...others, friend].sort((a, b) => a.username.localeCompare(b.username)) });
}

export function removeFriend(accountId: string): void {
  const state = friendsStore.get();
  friendsStore.set({
    ...state,
    friends: state.friends.filter(entry => entry.account_id !== accountId),
    requests: state.requests.filter(entry => entry.account_id !== accountId),
  });
}

export function setRequests(requests: FriendRequest[]): void {
  const state = friendsStore.get();
  friendsStore.set({ ...state, requests });
}

/**
 * A sync snapshot is taken before it is sent and can arrive after a newer live frame, so a
 * conversation summary must never move backwards. Equal sequences are accepted: unread and
 * friendship can change without a new message.
 */
export function mergeConversationSummary(previous: Conversation | undefined, next: Conversation, removed?: ReadonlySet<number>): Conversation {
  if (!previous || removed?.has(previous.last_seq)) return next;
  if (next.last_seq < previous.last_seq) return previous;
  // Reads only advance at a fixed head. A delayed history, worker or sync snapshot
  // may still carry the pre-receipt count, even when its profile is up to date.
  if (next.last_seq === previous.last_seq && next.unread > previous.unread) {
    const last_message = next.last_message && { ...next.last_message };
    if (last_message) {
      delete last_message.navigation;
      const navigation = previous.last_message?.navigation;
      if (navigation && !last_message.protected_by) last_message.navigation = navigation;
    }
    return { ...next, unread: previous.unread, last_message };
  }
  return next;
}

export function setConversations(next: Conversation[], removed?: ReadonlyMap<string, ReadonlySet<number>>): void {
  const stored = new Map(conversationsStore.get().conversations.map(entry => [entry.conversation_id, entry]));
  const merged = next.map(entry => mergeConversationSummary(stored.get(entry.conversation_id), entry, removed?.get(entry.conversation_id)));
  conversationsStore.set({ phase: 'ready', conversations: sortConversations(merged), error: '' });
}

/** HTTP and paged sync can overlap live inserts. Absence from a page isn't a deletion. */
export function mergeConversationPage(page: Conversation[], removed?: ReadonlyMap<string, ReadonlySet<number>>): void {
  const rows = new Map(conversationsStore.get().conversations.map(row => [row.conversation_id, row]));
  for (const row of page) {
    const id = row.conversation_id;
    if (!removed?.get(id)?.has(row.last_seq)) rows.set(id, mergeConversationSummary(rows.get(id), row, removed?.get(id)));
  }
  conversationsStore.set({ phase: 'ready', conversations: sortConversations([...rows.values()]), error: '' });
}

export function upsertConversation(next: Conversation, removed?: ReadonlySet<number>): void {
  const state = conversationsStore.get();
  const previous = state.conversations.find(entry => entry.conversation_id === next.conversation_id);
  const others = state.conversations.filter(entry => entry.conversation_id !== next.conversation_id);
  conversationsStore.set({ phase: 'ready', conversations: sortConversations([...others, mergeConversationSummary(previous, next, removed)]), error: '' });
}

export function sortConversations(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) => b.last_message_at - a.last_message_at);
}

/** Presence only changes friend rows and conversation headers; unread counts stay untouched. */
export function applyPresence(accountId: string, presence: Friend['presence']): void {
  const friends = friendsStore.get();
  if (friends.friends.some(friend => friend.account_id === accountId)) {
    friendsStore.set({ ...friends, friends: friends.friends.map(friend =>
      friend.account_id === accountId ? { ...friend, presence } : friend) });
  }
  const conversations = conversationsStore.get();
  if (conversations.conversations.some(entry => entry.peer_account_id === accountId)) {
    conversationsStore.set({ ...conversations, conversations: conversations.conversations.map(entry =>
      entry.peer_account_id === accountId ? { ...entry, presence } : entry) });
  }
}
