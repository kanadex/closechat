/*
 * Two independent stores keep the message list and the friend list apart: separate
 * fetches, separate loading and error states, separate components. Nothing filters one
 * list to build the other.
 */
import { api } from './api.ts';
import type { MessageSettings } from '@closechat/shared/protocol';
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

export interface FriendsState {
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

export function setFriends(next: Friend[], requests: FriendRequest[]): void {
  friendsStore.set({ phase: 'ready', friends: next, requests, error: '' });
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
export function mergeConversationSummary(previous: Conversation | undefined, next: Conversation): Conversation {
  if (!previous) return next;
  return next.last_seq < previous.last_seq ? previous : next;
}

export function setConversations(next: Conversation[]): void {
  const stored = new Map(conversationsStore.get().conversations.map(entry => [entry.conversation_id, entry]));
  const merged = next.map(entry => mergeConversationSummary(stored.get(entry.conversation_id), entry));
  conversationsStore.set({ phase: 'ready', conversations: sortConversations(merged), error: '' });
}

export function upsertConversation(next: Conversation): void {
  const state = conversationsStore.get();
  const previous = state.conversations.find(entry => entry.conversation_id === next.conversation_id);
  const others = state.conversations.filter(entry => entry.conversation_id !== next.conversation_id);
  conversationsStore.set({ phase: 'ready', conversations: sortConversations([...others, mergeConversationSummary(previous, next)]), error: '' });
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
