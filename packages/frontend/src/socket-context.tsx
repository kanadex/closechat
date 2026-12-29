/*
 * Projects the shared browser connection into this tab's stores. Every frame that carries
 * conversation metadata or a friend avatar is sealed to this device, so it is opened here
 * before it reaches any component. Nothing plaintext is handed to the page without this step.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { type ServerFrame } from '@closechat/shared/protocol';
import { deliverDevices, openDeviceValue } from './secure-projection.ts';
import { invalidateStickers as invalidateGif } from './stores.ts';
import { invalidatePacks } from './media/sticker-library.ts';

function invalidateStickers() {
  invalidateGif();
  invalidatePacks();
}
import { sessionStore } from './stores.ts';
import { record } from './plugins/runtime.ts';
import { sharedChat } from './session-channel.ts';
import {
  applyPresence, conversationsStore, friendsStore, mergeConversationPage, removeFriend, setConversations, setFriends, upsertConversation, upsertFriend,
} from './stores.ts';
import { mediaCache } from './media-cache.ts';
import { api } from './api.ts';
import { refreshDirectory, openConversations, openConversation, openFriend, openFriendRequest } from './secure-projection.ts';
import { reactionFailed, reactionUpdate } from './reactions.ts';
import { subscribeOutbox } from './session-channel.ts';
import { startOutboxUploader } from './outbox-uploader.ts';
import { outboxStore } from './stores.ts';
import { normalizeOutboxItem } from './queue-model.ts';

const SocketContext = createContext<typeof sharedChat | null>(null);

export function useSocket(): typeof sharedChat {
  const socket = useContext(SocketContext);
  if (!socket) throw new Error('socket context missing');
  return socket;
}

export function SocketProvider({ children }: { children: ReactNode }) {
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    const removed = new Map<string, Set<number>>();
    const markDeleted = (id: string, seq: number) => {
      if (!removed.has(id)) removed.set(id, new Set());
      removed.get(id)!.add(seq);
    };
    async function deliver(frame: ServerFrame): Promise<void> {
      const authKey = sessionStore.get().device?.authKey;
      if (!authKey) return;
      if (frame.type === 'message.reaction.changed') {
        const body = await openDeviceValue<import('@closechat/shared/protocol').ReactionUpdate | {account:string;refresh:true}>(authKey,frame.data);
        if (sessionStore.get().device?.authKey === authKey) reactionUpdate(body,frame.request_id);
        return;
      }
      if (frame.type === 'error' && frame.request_id) reactionFailed(frame.request_id,frame.code);
      if (frame.type === 'directory.changed') {
        const hint = await openDeviceValue<{type:string;account:string}>(authKey,frame.data);
        if (hint.type === frame.type && hint.account === sessionStore.get().identity?.account_id &&
            sessionStore.get().device?.authKey === authKey) refreshDirectory();
        return;
      }
      if (frame.type === 'stickers.changed') {
        const hint = await openDeviceValue<{type:string;account:string}>(authKey,frame.packet);
        if (hint.type === frame.type && sessionStore.get().identity?.account_id === hint.account &&
          sessionStore.get().device?.authKey === authKey) invalidateStickers();
        return;
      }
      if (frame.type === 'message.deleted') {
        for (const seq of frame.seqs) markDeleted(frame.conversation_id, seq);
        void mediaCache.revoke(frame.conversation_id,frame.seqs);
      }
      if (frame.type === 'message.restored') {
        for (const seq of frame.seqs) removed.get(frame.conversation_id)?.delete(seq);
      }
      if (frame.type === 'message.new' || frame.type === 'message.batch' || frame.type === 'sync.response') {
        const generation = sessionStore.get().device!.authKeyId;
        const incoming = frame.type === 'message.new' ? [frame.message] : frame.messages;
        const batches = new Map<string,import('./api.ts').HistoryMessage[]>();
        for (const message of incoming) {
          if (!message.cache_tag) continue;
          const batch = batches.get(message.conversation_id) ?? [];
          batch.push({seq:message.seq,sender:message.sender_account_id,at:message.created_at,
            ciphertext:message.ciphertext,cache_tag:message.cache_tag,
            ...(message.anchor_seq===undefined?{}:{anchor_seq:message.anchor_seq})});
          batches.set(message.conversation_id,batch);
        }
        for (const [id,rows] of batches) void mediaCache.saveHistory(id,generation,rows);
        if (frame.type === 'sync.response') {
          invalidateStickers();
          removed.clear();
          for (const mark of frame.deleted_messages ?? []) {
            markDeleted(mark.conversation_id, mark.seq);
          }
          for (const [id,seqs] of removed) void mediaCache.revoke(id,[...seqs]);
        }
      }
      if(frame.type==='devices.changed'){
        await deliverDevices(frame.packet);
        return;
      }
      if (frame.type === 'plugins.changed') {
        if (!frame.conversation_id) window.dispatchEvent(new Event('closechat:plugins'));
        else {
          if(frame.locked!==false && frame.seqs)void mediaCache.revoke(frame.conversation_id,frame.seqs);
          window.dispatchEvent(new Event('closechat:invalidate'));
        }
        return;
      }
      if (frame.type === 'error') record('连接','请求未完成，错误码 '+frame.code,'warning');
      if (frame.type === 'message-settings.changed' || frame.type === 'sync.response') {
        window.dispatchEvent(new Event('closechat:message-settings'));
      }
      if (frame.type === 'sync.response') {
        if (!frame.more_pending) refreshDirectory();
        await deliverDevices();
        record('连接','会话同步成功');
        window.dispatchEvent(new Event('closechat:invalidate'));
        window.dispatchEvent(new Event('closechat:plugins'));
        const [conversations, friends, requests] = await Promise.all([
          openConversations(authKey, frame.conversations),
          Promise.all(frame.friends.map(friend => openFriend(authKey, friend))),
          Promise.all(frame.requests.map(request => openFriendRequest(authKey, request))),
        ]);
        if (sessionStore.get().device?.authKey !== authKey) return;
        mergeConversationPage(conversations, removed);
        setFriends(friends, requests);
        return;
      }
      if (frame.type === 'sync.slice') {
        const additions = await openConversations(authKey, frame.conversations);
        if (sessionStore.get().device?.authKey !== authKey) return;
        mergeConversationPage(additions, removed);
        return;
      }
      if (frame.type === 'conversation.update') {
        const deleted = removed.get(frame.conversation.conversation_id);
        if (deleted?.has(frame.conversation.last_seq)) return;
        const summary = await openConversation(authKey, frame.conversation);
        if (sessionStore.get().device?.authKey === authKey) upsertConversation(summary, deleted);
        return;
      }
      if (frame.type === 'presence.update') { applyPresence(frame.account_id, frame.status); return; }
      if (frame.type === 'friend.accepted') { upsertFriend(await openFriend(authKey, frame.friend)); removeRequest(frame.friend.account_id); return; }
      if (frame.type === 'friend.request') {
        const request = await openFriendRequest(authKey, frame.request);
        if (sessionStore.get().device?.authKey !== authKey) return;
        const state = friendsStore.get();
        if (!state.requests.some(entry => entry.account_id === request.account_id)) {
          friendsStore.set({ ...state, requests: [request, ...state.requests] });
        }
        return;
      }
      if (frame.type === 'friend.rejected' || frame.type === 'friend.removed') {
        removeFriend(frame.account_id);
        const state = conversationsStore.get();
        setConversations(state.conversations.map(entry =>
          entry.peer_account_id === frame.account_id ? { ...entry, is_friend: false } : entry));
        return;
      }
      if (frame.type === 'error' && frame.code === 'not_friends') {
        // The server is the authority; reflect the change instead of retrying silently.
        void api.conversations().then(async result => {
          const key = sessionStore.get().device?.authKey;
          if (key) mergeConversationPage(await openConversations(key, result.conversations), removed);
        }).catch(() => undefined);
      }
    }
    const unsubscribe = sharedChat.subscribe((frame: ServerFrame) => {
      // Frames carry distinct projections; open them in arrival order so updates never reorder.
      queue.current = queue.current.then(() => deliver(frame)).catch(() => undefined);
    });
    const reconnect = () => { if (!document.hidden) sharedChat.reconnectNow(); };
    window.addEventListener('online', reconnect);
    window.addEventListener('pageshow',reconnect);
    document.addEventListener('visibilitychange',reconnect);
    const stopUploader = startOutboxUploader();
    const stopOutbox = subscribeOutbox(items => {
      // 一个页面可能先加载，而持有队列的 worker 还在跑旧版本：把缺字段的快照补齐，
      // 否则一次缺字段就会让 AppShell 抛错、整页白屏。
      outboxStore.set(items.map(normalizeOutboxItem));
    });
    return () => {
      unsubscribe();
      stopOutbox();
      stopUploader();
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pageshow',reconnect);
      document.removeEventListener('visibilitychange',reconnect);
    };
  }, []);

  return <SocketContext.Provider value={sharedChat}>{children}</SocketContext.Provider>;
}

function removeRequest(accountId: string): void {
  const state = friendsStore.get();
  friendsStore.set({ ...state, requests: state.requests.filter(entry => entry.account_id !== accountId) });
}
