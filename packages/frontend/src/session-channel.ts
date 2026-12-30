/* Connects a tab to the origin's session owner and exposes the chat transport to React. */
import { mergeSummaryPage, type ImageAttachment, type SendMessageBody, type ServerFrame } from '@closechat/shared/protocol';
import { prepareDraft, projectStickerPreviews, stickerPreviews, type DraftToSend, type OutboxView, type PendingUpload } from './outbox.ts';
import { ApiError } from './api.ts';
import { randomUuid } from './platform-crypto.ts';
import type { OwnerEvent, OwnerRequest } from './session-owner.ts';
import { socketStore } from './socket.ts';

type RequestBody = OwnerRequest extends infer R ? R extends OwnerRequest ? Omit<R, 'id'> : never : never;
type Receive = (event: OwnerEvent) => void;
const waitMs = 25_000;

interface OwnerPort { send(message: OwnerRequest): void }
let port: Promise<OwnerPort> | undefined;
const replies = new Map<string, (event: Extract<OwnerEvent, { type: 'result' }>) => void>();
const leases=new Map<string,string>();
const bytesWaiters = new Map<string, (uploads: PendingUpload[]) => void>();
const claimWaiters = new Map<string, (granted: boolean) => void>();
const sessionEvents = new Set<Receive>();
const frames = new Set<(frame: ServerFrame) => void>();
const outboxListeners = new Set<(items: OutboxView[]) => void>();
const ackListeners = new Set<(clientMsgId: string, seq: number) => void>();
let outboxSnapshot: OutboxView[] = [];
const previews = new Map<string,ReturnType<typeof stickerPreviews>>();
let snapshot: Extract<ServerFrame, { type: 'sync.response' }> | undefined;
let bootRequest: Extract<RequestBody, { type: 'boot' }> | undefined;

function receive(event: OwnerEvent) {
  if (event.type === 'result') { replies.get(event.id)?.(event); return; }
  if (event.type === 'outbox-bytes') { bytesWaiters.get(event.id)?.(event.uploads); bytesWaiters.delete(event.id); return; }
  if (event.type === 'outbox-claim') { claimWaiters.get(event.id)?.(event.granted); claimWaiters.delete(event.id); return; }
  if (event.type === 'status') { socketStore.set(event.status); return; }
  if (event.type === 'frame') {
    if (event.frame.type === 'sync.response') {
      snapshot = { ...event.frame, messages: [] };
      delete snapshot.checkpoint;
    } else if (event.frame.type === 'conversation.update' && snapshot) {
      snapshot.conversations = mergeSummaryPage(snapshot.conversations, [event.frame.conversation]);
    } else if (event.frame.type === 'sync.slice' && snapshot?.request_id === event.frame.request_id) {
      snapshot.conversations = mergeSummaryPage(snapshot.conversations, event.frame.conversations);
    }
    for (const listener of frames) listener(event.frame);
    return;
  }
  if (event.type === 'outbox-ack') { previews.delete(event.clientMsgId); for (const listener of ackListeners) listener(event.clientMsgId, event.seq); return; }
  if (event.type === 'outbox') {
    outboxSnapshot = event.items.map(item=>{
      if (item.stickerSources) previews.delete(item.id);
      return projectStickerPreviews(item,previews.get(item.id));
    });
    for (const listener of outboxListeners) listener(outboxSnapshot);
    return;
  }
  if (event.type === 'session' && !event.session) { snapshot = undefined; outboxSnapshot = []; previews.clear(); }
  for (const listener of sessionEvents) listener(event);
}

function openPort(): Promise<OwnerPort> {
  if (typeof SharedWorker === 'function') {
    try {
      const worker = new SharedWorker(new URL('./session-worker.ts', import.meta.url), { type: 'module', name: 'closechat-session' });
      worker.port.onmessage = ({ data }: MessageEvent<OwnerEvent>) => receive(data);
      worker.addEventListener('error', () => {
        receive({ type: 'status', status: { state: 'closed', attempt: 0, problem: '会话进程启动失败', synced: false } });
        receive({ type: 'session', session: null, problem: '会话进程启动失败，请刷新页面' });
        for (const id of replies.keys()) receive({ type: 'result', id, error: { message: '会话进程启动失败，请刷新页面' } });
        port = undefined;
      });
      return Promise.resolve({ send: message => worker.port.postMessage(message) });
    } catch { /* A browser policy can disable SharedWorker while leaving Web Locks available. */ }
  }
  if (!navigator.locks || typeof BroadcastChannel !== 'function') {
    return Promise.reject(new Error('此浏览器无法共享聊天连接，请使用支持 SharedWorker 或 Web Locks 的浏览器'));
  }
  return import('./session-election.ts').then(({ openElectedPort }) => openElectedPort(receive, () => {
    socketStore.set({ state: 'connecting', attempt: 0, problem: '', synced: false });
    snapshot = undefined;
    return bootRequest;
  }));
}

export function onOwnerSession(listener: Receive) { sessionEvents.add(listener); }

export function subscribeOutboxAck(listener: (clientMsgId: string, seq: number) => void): () => void {
  ackListeners.add(listener);
  return () => { ackListeners.delete(listener); };
}

export function subscribeOutbox(listener: (items: OutboxView[]) => void): () => void {
  outboxListeners.add(listener);
  listener(outboxSnapshot);
  return () => { outboxListeners.delete(listener); };
}

export async function requestOwner(body: RequestBody, id = randomUuid()): Promise<void> {
  if (body.type === 'boot') bootRequest = body;
  port ??= openPort();
  const transport = await port;
  return new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      replies.delete(id);
      reject(new Error('会话操作超时，请重试'));
    }, waitMs);
    replies.set(id, event => {
      window.clearTimeout(timeout);
      replies.delete(id);
      const error = event.error;
      if (!error) resolve();
      else if (error.status !== undefined && error.code) reject(new ApiError(error.code, error.status, error.message, error.fields));
      else reject(new Error(error.message));
    });
    try { transport.send({ ...body, id }); }
    catch (error) {
      window.clearTimeout(timeout);
      replies.delete(id);
      reject(error);
    }
  });
}

function sendAction(request: Extract<RequestBody, { type: 'send' | 'pack-tickets' | 'reaction' | 'recall' | 'delete' | 'restore' | 'forward' }>, id: string) {
  const status = socketStore.get();
  if (status.state !== 'ready' || !status.synced) throw new Error('连接尚未就绪，请重试');
  void requestOwner(request, id).catch(() => receive({ type: 'frame', frame: {
    type: 'error', request_id: id, code: 'internal', message: '消息加密或发送失败',
  } }));
}

export const sharedChat = {
  get hasSynced(): boolean { return socketStore.get().synced; },
  subscribe(listener: (frame: ServerFrame) => void) {
    frames.add(listener);
    if (snapshot) listener(snapshot);
    return () => { frames.delete(listener); };
  },
  reconnectNow() { void requestOwner({ type: 'reconnect' }).catch(() => undefined); },
  async enqueue(conversationId: string, clientMsgId: string, draft: DraftToSend): Promise<void> {
    const prepared = prepareDraft(draft);
    if (prepared.symbols) previews.set(clientMsgId,stickerPreviews(prepared));
    try { await requestOwner({ type: 'enqueue', conversationId, clientMsgId, draft:prepared }); }
    catch (error) { previews.delete(clientMsgId); throw error; }
  },
  retryOutbox(clientMsgId: string): Promise<void> { return requestOwner({ type: 'outbox-retry', clientMsgId }); },
  async entryBytes(clientMsgId: string): Promise<PendingUpload[]> {
    let deliver: (uploads: PendingUpload[]) => void = () => undefined;
    const received = new Promise<PendingUpload[]>((resolve, reject) => {
      deliver = resolve;
      window.setTimeout(() => reject(new Error('读取待发送附件超时')), 15_000);
    });
    const id = randomUuid();
    bytesWaiters.set(id, deliver);
    try{return (await Promise.all([received,requestOwner({type:'entry-bytes',clientMsgId,lease:leases.get(clientMsgId)??''},id)]))[0];}
    finally{bytesWaiters.delete(id);}
  },
  renewClaim(clientMsgId:string){
    return requestOwner({type:'upload-renew',clientMsgId,lease:leases.get(clientMsgId)??''});
  },
  releaseClaim(clientMsgId: string) {
    const lease=leases.get(clientMsgId);
    if(!lease)return;
    leases.delete(clientMsgId);
    void requestOwner({type:'upload-release',clientMsgId,lease}).catch(()=>undefined);
  },
  async claimUpload(clientMsgId: string): Promise<boolean> {
    let deliver: (granted: boolean) => void = () => undefined;
    const answer = new Promise<boolean>((resolve, reject) => {
      deliver = resolve;
      window.setTimeout(() => reject(new Error('领取上传任务超时')), 10_000);
    });
    const id = randomUuid();
    claimWaiters.set(id, deliver);
    try{
      const [granted]=await Promise.all([answer,requestOwner({type:'upload-claim',clientMsgId},id)]);
      if(granted)leases.set(clientMsgId,id);
      return granted;
    }finally{claimWaiters.delete(id);}
  },
  uploadProgress(clientMsgId: string, index: number, progress: number): void {
    void requestOwner({ type: 'upload-progress', clientMsgId, lease:leases.get(clientMsgId)??'', index, progress }).catch(() => undefined);
  },
  markUploaded(clientMsgId: string, index: number, attachment: ImageAttachment): Promise<void> {
    return requestOwner({ type: 'uploaded', clientMsgId, lease:leases.get(clientMsgId)??'', index, attachment });
  },
  uploadFailed(clientMsgId: string, code: string): Promise<void> {
    return requestOwner({ type: 'upload-failed', clientMsgId, lease:leases.get(clientMsgId)??'', code });
  },
  async discardOutbox(clientMsgId: string): Promise<void> {
    await requestOwner({ type: 'outbox-discard', clientMsgId });
    previews.delete(clientMsgId);
  },
  markVisible(conversationId: string, pivot: number, visible: number[]) {
    const id = randomUuid();
    void requestOwner({ type: 'view', conversationId, pivot, visible }, id).catch(() => receive({
      type: 'frame', frame: { type: 'error', request_id: id, code: 'internal', message: '未读状态同步失败' },
    }));
    return id;
  },
  markRead(conversationId: string, seq: number) { void requestOwner({ type: 'read', conversationId, seq }).catch(() => undefined); },
  sendMessage(conversationId: string, command: SendMessageBody, clientMsgId = randomUuid()): string {
    sendAction({ type: 'send', conversationId, command, clientMsgId }, clientMsgId);
    return clientMsgId;
  },
  packBatch(items: import('@closechat/shared/protocol').PackRequest[]) {
    const id = randomUuid();
    sendAction({type:'pack-tickets',items},id);
    return id;
  },
  reaction(command: import('@closechat/shared/protocol').ReactionCommand): string {
    const id = randomUuid();
    sendAction({ type: 'reaction', command }, id);
    return id;
  },
  recall(conversationId: string, seq: number, tickets?: string[]): string {
    const id = randomUuid();
    sendAction({ type: 'recall', tickets, conversationId, seq }, id);
    return id;
  },
  deleteMessages(conversationId: string, seqs: number[], tickets?: string[]): string {
    const id = randomUuid();
    sendAction({ type: 'delete', tickets, conversationId, seqs }, id);
    return id;
  },
  restoreMessages(conversationId: string, seqs: number[]): string {
    const id = randomUuid();
    sendAction({ type: 'restore', conversationId, seqs }, id);
    return id;
  },
  forwardMessages(sourceConversationId: string, conversationId: string, seqs: number[], mode: 'single' | 'group', includeSource: boolean, tickets?: string[]): string {
    const id = randomUuid();
    sendAction({ type: 'forward', tickets, conversationId, sourceConversationId, seqs, mode, includeSource, clientMsgId: id }, id);
    return id;
  },
};
