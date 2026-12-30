/* Owns one browser session's handshake, token rotation and physical chat connection. */
import { base64ToBytes, openMessage, performHandshake, type DeviceSession } from '@closechat/shared/client-crypto';
import { mergeSummaryPage, type SendMessageBody, type ServerFrame } from '@closechat/shared/protocol';
import { ApiError, api, currentAccessToken, setAccessToken, type SessionIdentity, type UserProfile } from './api.ts';
import { evaluateFingerprint } from './platform-crypto.ts';
import { ChatSocket, type SocketStatus } from './socket.ts';
import { openConversations, openDeviceValue, openProfile } from './secure-projection.ts';
import { createOutbox, type DraftToSend, type OutboxView, type PendingUpload } from './outbox.ts';
import type { ImageAttachment } from '@closechat/shared/protocol';

export interface BrowserSession { identity: SessionIdentity; device: DeviceSession; profile: UserProfile; fingerprint: string }
export type OwnerRequest = { id: string } & (
  | { type: 'boot'; fingerprint: string | null }
  | { type: 'login'; device?:unknown; fingerprint: string | null; username: string; password: string; deviceId: string }
  | { type: 'logout' | 'reconnect' | 'renew' }
  | { type: 'send'; conversationId: string; command: SendMessageBody; clientMsgId: string }
  | { type: 'enqueue'; conversationId: string; clientMsgId: string; draft: DraftToSend }
  | { type: 'entry-bytes'; lease:string; clientMsgId: string }
  | { type: 'upload-progress'; lease:string; clientMsgId: string; index: number; progress: number }
  | { type: 'uploaded'; lease:string; clientMsgId: string; index: number; attachment: ImageAttachment }
  | { type: 'upload-failed'; lease:string; clientMsgId: string; code: string }
  | { type: 'upload-claim'; clientMsgId: string }
  | { type: 'upload-renew'; lease:string; clientMsgId:string }
  | { type: 'upload-release'; lease:string; clientMsgId: string }
  | { type: 'outbox-retry'; clientMsgId: string }
  | { type: 'outbox-discard'; clientMsgId: string }
  | { type: 'pack-tickets'; items: import('@closechat/shared/protocol').PackRequest[] }
  | { type: 'reaction'; command: import('@closechat/shared/protocol').ReactionCommand }
  | { type: 'recall'; tickets?: string[] | undefined; conversationId: string; seq: number }
  | { type: 'delete'; tickets?: string[] | undefined; conversationId: string; seqs: number[] }
  | { type: 'restore'; conversationId: string; seqs: number[] }
  | { type: 'forward'; tickets?: string[] | undefined; conversationId: string; sourceConversationId: string; seqs: number[]; mode: 'single' | 'group'; includeSource: boolean; clientMsgId: string }
  | { type: 'read'; conversationId: string; seq: number }
  | { type: 'view'; conversationId: string; pivot: number; visible: number[] }
);
export type OwnerEvent =
  | { type: 'session'; session: BrowserSession | null; problem?: string }
  | { type: 'status'; status: SocketStatus }
  | { type: 'token'; token: string }
  | { type: 'frame'; frame: ServerFrame }
  | { type: 'outbox'; items: OutboxView[] }
  | { type: 'outbox-ack'; clientMsgId: string; seq: number }
  | { type: 'outbox-bytes'; id: string; uploads: PendingUpload[] }
  | { type: 'outbox-claim'; id: string; granted: boolean }
  | { type: 'result'; id: string; error?: { message: string; code?: string; status?: number; fields?: Record<string, string> } };

type Send = (event: OwnerEvent) => void;
const retryMs = 20_000;
const refreshMs = 10 * 60_000;

export function createSessionOwner() {
  const clients = new Set<Send>();
  let session: BrowserSession | null = null;
  let socket: ChatSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let serial = Promise.resolve();
  let disposed = false;
  let delivery = Promise.resolve();
  let bootstrap: Extract<ServerFrame, { type: 'sync.response' }> | undefined;
  let outbox: ReturnType<typeof createOutbox> | undefined;
  const broadcast: Send = event => { for (const send of clients) send(event); };
  let status: SocketStatus = { state: 'idle', attempt: 0, problem: '', synced: false };

  function remember(frame: ServerFrame) {
    if (frame.type === 'sync.response') {
      bootstrap = structuredClone({ ...frame, messages: [] });
      delete bootstrap.checkpoint;
      return;
    }
    if (!bootstrap) return;
    switch (frame.type) {
      case 'sync.slice':
        if (bootstrap.request_id === frame.request_id) {
          bootstrap.conversations = mergeSummaryPage(bootstrap.conversations, frame.conversations);
        }
        break;
      case 'conversation.update':
        bootstrap.conversations = mergeSummaryPage(bootstrap.conversations, [frame.conversation]);
        break;
      case 'presence.update': bootstrap.presence[frame.account_id] = frame.status; break;
      case 'friend.request':
        bootstrap.requests = [...bootstrap.requests.filter(item => item.account_id !== frame.request.account_id), frame.request];
        break;
      case 'friend.accepted':
        bootstrap.friends = [...bootstrap.friends.filter(item => item.account_id !== frame.friend.account_id), frame.friend];
        bootstrap.requests = bootstrap.requests.filter(item => item.account_id !== frame.friend.account_id);
        break;
      case 'friend.removed':
      case 'friend.rejected':
        delete bootstrap.presence[frame.account_id];
        bootstrap.friends = bootstrap.friends.filter(item => item.account_id !== frame.account_id);
        bootstrap.requests = bootstrap.requests.filter(item => item.account_id !== frame.account_id);
        bootstrap.conversations = bootstrap.conversations.map(item => item.peer_account_id === frame.account_id ? { ...item, is_friend: false } : item);
        break;
      case 'message.deleted': {
        const removed = new Set(frame.seqs);
        const existing = (bootstrap.deleted_messages ?? []).filter(mark => !(mark.conversation_id === frame.conversation_id && removed.has(mark.seq)));
        bootstrap.deleted_messages = [...existing, ...frame.seqs.map(seq => ({
          conversation_id: frame.conversation_id, seq, deleted_at: Date.now(),
        }))];
        break;
      }
      case 'message.restored': {
        const removed = new Set(frame.seqs);
        bootstrap.deleted_messages = (bootstrap.deleted_messages ?? []).filter(mark =>
          !(mark.conversation_id === frame.conversation_id && removed.has(mark.seq)));
        break;
      }
    }
  }

  /** Waits for the session owner to be ready instead of failing a send that arrived early. */
  async function requireOutbox() {
    const deadline = Date.now() + 10_000;
    while (!outbox) {
      if (disposed) throw new Error('连接已关闭');
      if (!session) throw new Error('登录状态已失效，请重新登录');
      if (Date.now() > deadline) throw new Error('连接尚未就绪，请重试');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return outbox;
  }

  function stopSocket() {
    clearTimeout(timer);
    const previous = socket;
    socket = undefined;
    previous?.stop();
    bootstrap = undefined;
    outbox?.close();
    outbox = undefined;
  }

  function clear(problem?: string) {
    stopSocket();
    session?.device.authKey.fill(0);
    session = null;
    setAccessToken('');
    broadcast({ type: 'session', session: null, ...(problem ? { problem } : {}) });
  }

  let renewing:Promise<void>|undefined;
  let refreshAt=0;
  function scheduleRefresh(delay:number){
    clearTimeout(timer);
    refreshAt=Date.now()+delay;
    timer=setTimeout(()=>void renew(),delay);
  }
  function renew(){
    if(renewing)return renewing;
    const expected=session;
    const next=serial.then(async()=>{
      if(!expected||disposed||expected!==session)return;
      try{
        const identity=await api.refresh();
        if(disposed||expected!==session)return;
        if(identity.session_id!==expected.identity.session_id||identity.device_id!==expected.identity.device_id){
          clear('登录设备已变更，请重新登录');
          return;
        }
        expected.identity=identity;
        setAccessToken(identity.access_token);
        broadcast({type:'token',token:identity.access_token});
        scheduleRefresh(refreshMs);
        socket?.reconnectNow();
      }catch(error){
        if(disposed||expected!==session)return;
        if(error instanceof ApiError&&error.code==='invalid_refresh'&&(error.status===400||error.status===401)){
          clear('登录状态已过期，请重新登录');
        }else scheduleRefresh(retryMs);
      }
    });
    serial=next.catch(()=>undefined);
    renewing=next.finally(()=>{renewing=undefined;});
    return renewing;
  }

  async function enter(identity: SessionIdentity, fingerprint: string | null) {
    setAccessToken(identity.access_token);
    const material = await api.handshakeFingerprint();
    if (disposed) return;
    if (evaluateFingerprint(fingerprint, material.fingerprint) === 'changed') {
      throw new Error('服务器公钥指纹已变化。确认服务端密钥后，请在设置中清除旧指纹');
    }
    const device = await performHandshake(material.public_key, material.fingerprint, api.handshakeTransport);
    const wire = await api.profile();
    const profile = await openProfile(device.authKey, wire);
    if (disposed) { device.authKey.fill(0); return; }
    session = { identity, device, profile, fingerprint: material.fingerprint.toLowerCase() };
    const connection = new ChatSocket({ token: currentAccessToken, deviceId: identity.device_id, keys: device,
      cursors: () => bootstrap?.conversations.slice(0, 200).map(item => ({ conversation_id: item.conversation_id, after_seq: item.last_seq })) ?? [],
      status(next) {
        status = next;
        broadcast({ type: 'status', status });
        if (next.state === 'ready' && next.synced) outbox?.kick();
      },
      frame(frame) {
        if (socket !== connection) return;
        if (frame.type === 'sync.slice' && bootstrap?.request_id !== frame.request_id) return;
        remember(frame);
        broadcast({ type: 'frame', frame });
        if (frame.type === 'message.batch') {
          for (const message of frame.messages) outbox?.frame({ type: 'message.new', message });
        } else outbox?.frame(frame);
        if (frame.type !== 'message.new' && frame.type !== 'message.batch' && frame.type !== 'sync.response' && frame.type !== 'sync.slice') return;
        const messages = frame.type === 'message.new' ? [frame.message] : frame.type === 'sync.slice' ? [] : frame.messages;
        delivery = delivery.then(async () => {
          if (socket !== connection) return;
          const ids = await Promise.all(messages.map(async message => {
            try {
              await openMessage(device.authKey, base64ToBytes(message.ciphertext), 'server-to-client');
              return message.server_msg_id;
            } catch { return null; }
          }));
          if (socket === connection) connection.ackSync(ids.filter(id => id !== null), frame.type !== 'sync.response');
          if ((frame.type === 'sync.response' || frame.type === 'sync.slice') && frame.checkpoint && !ids.includes(null)) {
            const checkpoint = await openDeviceValue<import('@closechat/shared/protocol').SyncCheckpoint>(device.authKey, frame.checkpoint);
            const covered = new Set(frame.conversations.map(entry => entry.conversation_id));
            if (frame.request_id !== checkpoint.request_id || checkpoint.heads.some(head => !covered.has(head.conversation_id))) throw Error('checkpoint_invalid');
            await openConversations(device.authKey, frame.conversations);
            if (frame.type === 'sync.response' && frame.visibility) await openDeviceValue(device.authKey, frame.visibility);
            if (socket === connection && bootstrap?.request_id === frame.request_id) connection.acceptSnapshot(frame.request_id, checkpoint.token);
          }
        }).catch(() => {
          if (socket === connection) broadcast({type:'frame', frame:{type:'error',request_id:null,code:'internal',message:'同步快照校验失败'}});
        });
      },
      authFailed(){if(socket===connection)void renew();},
      revoked(){if(socket===connection)clear('此设备已退出登录');},
    });
    socket = connection;
    outbox = createOutbox(identity.account_id + ':' + identity.device_id,
      items => broadcast({ type: 'outbox', items }), () => socket,
      (clientMsgId, seq) => broadcast({ type: 'outbox-ack', clientMsgId, seq }));
    broadcast({ type: 'session', session });
    broadcast({ type: 'outbox', items: outbox.snapshot() });
    connection.start();
    scheduleRefresh(refreshMs);
  }

  function receive(message: OwnerRequest, reply: Send) {
    async function run() {
      if (disposed) return;
      try {
        if('lease' in message&&!(await requireOutbox()).holds(message.clientMsgId,message.lease))throw Error('上传租约已转移');
        switch (message.type) {
          case 'boot':
            if (!session) {
              try { await enter(await api.refresh(), message.fingerprint); }
              catch (error) {
                // 初次访问没有刷新 Cookie，服务端以 400 invalid_refresh 表示没有可恢复的会话。
                const noSession = error instanceof ApiError &&
                  (error.status === 401 || (error.status === 400 && error.code === 'invalid_refresh'));
                clear(!noSession && error instanceof Error ? error.message : undefined);
              }
            } else {
              if (evaluateFingerprint(message.fingerprint, session.fingerprint) === 'changed') throw new Error('服务器公钥指纹已变化');
              reply({ type: 'session', session });
              reply({ type: 'status', status });
              if (outbox) reply({ type: 'outbox', items: outbox.snapshot() });
              if (bootstrap) reply({ type: 'frame', frame: bootstrap });
            }
            break;
          case 'login': {
            const identity = await api.login(message.username, message.password, message.deviceId,message.device);
            clear();
            setAccessToken(identity.access_token);
            try { await enter(identity, message.fingerprint); }
            catch (error) { clear(); throw error; }
            break;
          }
          case 'logout': {
            const previous=session;
            try{
              try{await api.logout();}
              catch(error){
                if(!(error instanceof ApiError)||error.status!==401||!previous||session!==previous)throw error;
                // Already inside the serial queue. Calling renew() here would wait on ourselves.
                const fresh=await api.refresh();
                if(previous!==session||fresh.session_id!==previous.identity.session_id)break;
                setAccessToken(fresh.access_token);
                await api.logout();
              }
            }finally{clear();}
            break;
          }
          case 'renew': await renew();break;
          case 'reconnect': if(Date.now()>=refreshAt)await renew();else socket?.reconnectNow();break;
          case 'read': socket?.markRead(message.conversationId, message.seq); break;
          case 'view':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.markVisible(message.conversationId, message.pivot, message.visible, message.id);
            break;
          case 'send':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.sendMessage(message.conversationId, message.command, message.clientMsgId);
            break;
          case 'enqueue':
            await (await requireOutbox()).enqueue(message.clientMsgId, message.conversationId, message.draft);
            break;
          case 'entry-bytes': {
            const queue = await requireOutbox();
            reply({ type: 'outbox-bytes', id: message.id, uploads: await queue.bytes(message.clientMsgId) });
            break;
          }
          case 'upload-claim': {
            const queue = await requireOutbox();
            reply({ type: 'outbox-claim', id: message.id, granted: queue.claim(message.clientMsgId,message.id) });
            break;
          }
          case 'upload-renew':
          case 'upload-release': {
            const queue = await requireOutbox();
            if(message.type==='upload-renew')queue.renewClaim(message.clientMsgId);
            else queue.releaseClaim(message.clientMsgId);
            break;
          }
          case 'upload-progress': {
            const queue = await requireOutbox();
            await queue.progress(message.clientMsgId, message.index, message.progress);
            break;
          }
          case 'uploaded': {
            const queue = await requireOutbox();
            await queue.markUploaded(message.clientMsgId, message.index, message.attachment);
            break;
          }
          case 'upload-failed': {
            const queue = await requireOutbox();
            await queue.uploadFailed(message.clientMsgId, message.code);
            break;
          }
          case 'outbox-retry': {
            const queue = await requireOutbox();
            await queue.retry(message.clientMsgId);
            break;
          }
          case 'outbox-discard': {
            const queue = await requireOutbox();
            await queue.discard(message.clientMsgId);
            break;
          }
          case 'pack-tickets':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.packBatch(message.items,message.id);
            break;
          case 'reaction':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.reaction(message.command, message.id);
            break;
          case 'recall':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.recall(message.conversationId, message.seq, message.id, message.tickets);
            break;
          case 'delete':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.deleteMessages(message.conversationId, message.seqs, message.id, message.tickets);
            break;
          case 'restore':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.restoreMessages(message.conversationId, message.seqs, message.id);
            break;
          case 'forward':
            if (!socket) throw new Error('连接尚未就绪，请重试');
            socket.forwardMessages(message.conversationId, message.sourceConversationId, message.seqs, message.mode, message.includeSource, message.clientMsgId, message.tickets);
            break;
          default:
            throw new Error('会话所有者不支持该请求，请刷新页面');
        }
        reply({ type: 'result', id: message.id });
      } catch (error) {
        const messageText = error instanceof Error ? error.message : '操作失败';
        reply({ type: 'result', id: message.id, error: { message: messageText,
          ...(error instanceof ApiError ? { status: error.status, code: error.code, fields: error.fields } : {}) } });
      }
    }
    if (message.type === 'boot' || message.type === 'login' || message.type === 'logout') serial = serial.then(run);
    else void run();
  }

  return {
    add(send: Send) { clients.add(send); },
    remove(send: Send) { clients.delete(send); },
    receive,
    dispose() { disposed = true; clients.clear(); clear(); },
  };
}
