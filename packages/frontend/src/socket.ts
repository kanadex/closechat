/*
 * WebSocket client state machine: authenticate, sync, send, keepalive and backed-off
 * reconnect. Only connection.ready opens the send gate; the caller additionally waits
 * for its first sync.response before treating the session as ready.
 */
import { measure } from './telemetry.ts';
import { PROTOCOL_VERSION, type ClientFrame, type SendMessageBody, type ServerFrame } from '@closechat/shared/protocol';
import { base64ToBytes, bytesToBase64, sealMessage, type DeviceSession } from '@closechat/shared/client-crypto';
import { createStore } from './stores.ts';
import { randomUuid } from './platform-crypto.ts';

export type SocketState = 'idle' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting' | 'closed';

export interface SocketStatus {
  state: SocketState;
  attempt: number;
  problem: string;
  /** True after the first sync.response; sending waits for it. */
  synced: boolean;
  packTickets?: boolean;
}

export const socketStore = createStore<SocketStatus>({ state: 'idle', attempt: 0, problem: '', synced: false });

export interface ChatSocketOptions {
  token(): string;
  deviceId: string;
  keys: DeviceSession;
  /** Device cursor per conversation, taken when the socket reaches ready. */
  cursors(): Array<{ conversation_id: string; after_seq: number }>;
  frame(frame: ServerFrame): void;
  authFailed(): void;
  revoked?():void;
  status(status: SocketStatus): void;
}

interface WireContext { salt: bigint; sessionId: bigint; seqNo: number; lastMsgId: bigint }

const heartbeatMs = 25_000;
const staleMs = 60_000;
const maxBackoffMs = 15_000;

export class ChatSocket {
  private readonly options: ChatSocketOptions;

  private socket: WebSocket | null = null;

  private wire: WireContext | null = null;

  private attempt = 0;

  private intentional = false;

  private heartbeat: ReturnType<typeof setInterval> | null = null;

  private lastPong = 0;

  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  private synced = false;
  private packTickets = false;

  constructor(options: ChatSocketOptions) {
    this.options = options;
  }

  get hasSynced(): boolean { return this.synced; }

  start(): void {
    this.intentional = false;
    if (this.socket) return;
    this.connect();
  }

  stop(): void {
    this.intentional = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
    this.wire = null;
    this.synced = false;
    this.options.status({ state: 'closed', attempt: 0, problem: '', synced: false });
  }

  /** Used by the "已断开，点击重连" action; skips the remaining backoff. */
  reconnectNow(): void {
    if(this.socket){
      if(Date.now()-this.lastPong<staleMs)return;
      const old=this.socket;
      this.socket=null;
      this.wire=null;
      old.close();
    }
    this.clearTimers();
    this.intentional = false;
    this.attempt = 0;
    this.connect();
  }

  private sealing = Promise.resolve();

  sendMessage(conversationId: string, body: SendMessageBody, clientMsgId = randomUuid()): string {
    this.sendSealed(clientMsgId, body, ciphertext => ({
      type: 'message.send', request_id: clientMsgId, client_msg_id: clientMsgId,
      conversation_id: conversationId, chat_type: 'cloud', ciphertext,
    }));
    return clientMsgId;
  }

  packBatch(items: import('@closechat/shared/protocol').PackRequest[], id: string) {
    this.sendSealed(id,{action:'stickers.tickets',items},ciphertext=>({type:'stickers.tickets',request_id:id,ciphertext}));
  }

  reaction(command: import('@closechat/shared/protocol').ReactionCommand, id: string) {
    this.sendSealed(id, command, ciphertext => ({ type: 'message.reaction', request_id: id, ciphertext }));
  }

  recall(conversationId: string, seq: number, id = randomUuid(), tickets?: string[]): string {
    this.sendSealed(id, { action: 'recall', tickets, conversation_id: conversationId, seq }, ciphertext => ({
      type: 'message.recall', request_id: id, conversation_id: conversationId, seq, ciphertext,
    }));
    return id;
  }

  deleteMessages(conversationId: string, seqs: number[], id = randomUuid(), tickets?: string[]): string {
    this.sendSealed(id, { action: 'delete', tickets, conversation_id: conversationId, seqs }, ciphertext => ({
      type: 'message.delete', request_id: id, conversation_id: conversationId, seqs, ciphertext,
    }));
    return id;
  }

  restoreMessages(conversationId: string, seqs: number[], id = randomUuid()): string {
    this.sendSealed(id, { action: 'restore', conversation_id: conversationId, seqs }, ciphertext => ({
      type: 'message.restore', request_id: id, conversation_id: conversationId, seqs, ciphertext,
    }));
    return id;
  }

  forwardMessages(conversationId: string, sourceConversationId: string, seqs: number[], mode: 'single' | 'group', includeSource: boolean, id = randomUuid(), tickets?: string[]): string {
    // 多选顺序由用户点击顺序决定，协议与时间线语义固定按源消息序号升序。
    const orderedSeqs = [...seqs].sort((left, right) => left - right);
    this.sendSealed(id, { action: 'forward', tickets, conversation_id: conversationId, source_conversation_id: sourceConversationId, seqs: orderedSeqs, mode, include_source: includeSource }, ciphertext => ({
      type: 'message.forward', request_id: id, client_msg_id: id, conversation_id: conversationId,
      source_conversation_id: sourceConversationId, seqs: orderedSeqs, mode, include_source: includeSource, ciphertext,
    }));
    return id;
  }

  private sendSealed(requestId: string, body: unknown, frame: (ciphertext: string) => ClientFrame): void {
    const wire = this.wire;
    const socket = this.socket;
    if (!wire || !socket || socket.readyState !== WebSocket.OPEN || !this.synced) throw new Error('socket_not_ready');
    this.sealing = this.sealing.then(async () => {
      if (this.socket !== socket || this.wire !== wire || socket.readyState !== WebSocket.OPEN) throw new Error('socket_not_ready');
      const timestamp = Math.floor(Date.now() / 1000);
      let msgId = (BigInt(timestamp) << 32n) | BigInt((Math.floor(Math.random() * 0x1_0000_0000) & 0xffff_fffc) >>> 0);
      if (msgId <= wire.lastMsgId) msgId = wire.lastMsgId + 4n;
      const seqNo = ++wire.seqNo;
      wire.lastMsgId = msgId;
      const sealed = await sealMessage(this.options.keys.authKey, new TextEncoder().encode(JSON.stringify(body)), 'client-to-server', {
        salt: wire.salt, sessionId: wire.sessionId, msgId, seqNo, timestamp,
      });
      if (this.socket !== socket || this.wire !== wire || socket.readyState !== WebSocket.OPEN) throw new Error('socket_not_ready');
      this.emit(frame(bytesToBase64(sealed)));
    }).catch(() => this.handle({ type: 'error', request_id: requestId, code: 'internal', message: '消息加密或发送失败' }));
  }

  markVisible(conversationId: string, pivot: number, visible: number[], id = randomUuid()): void {
    this.sendSealed(id, { action: 'view', conversation_id: conversationId, pivot, visible }, ciphertext => ({
      type: 'message.view', request_id: id, conversation_id: conversationId, ciphertext,
    }));
  }

  acceptSnapshot(requestId: string, token: string): void {
    if (this.synced) this.emit({ type: 'sync.accept', request_id: requestId, token });
  }

  markRead(conversationId: string, seq: number): void {
    if (!this.wire || this.socket?.readyState !== WebSocket.OPEN) return;
    this.emit({ type: 'message.read', conversation_id: conversationId, seq });
  }

  private receipts = new Set<string>();
  private receiptTimer: ReturnType<typeof setTimeout> | undefined;

  ackSync(messageIds: string[], live = false): void {
    if (!messageIds.length || this.socket?.readyState !== WebSocket.OPEN) return;
    for (const id of messageIds) this.receipts.add(id);
    if (!live || this.receipts.size >= 200) this.flushReceipts();
    else this.receiptTimer ??= globalThis.setTimeout(() => this.flushReceipts(), 120);
  }

  private flushReceipts() {
    globalThis.clearTimeout(this.receiptTimer);
    this.receiptTimer = undefined;
    const ids = [...this.receipts];
    this.receipts.clear();
    for (let start = 0; start < ids.length; start += 200) {
      this.emit({ type: 'sync.ack', message_ids: ids.slice(start, start + 200) });
    }
  }

  private emit(frame: ClientFrame): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  private setState(state: SocketState, problem = ''): void {
    this.options.status({ state, attempt: this.attempt, problem, synced: state === 'ready' && this.synced, packTickets:this.packTickets });
  }

  private connectingAt = 0;
  private openedAt = 0;
  private authenticatedAt = 0;

  private connect(): void {
    this.connectingAt = performance.now();
    globalThis.clearTimeout(this.receiptTimer);
    this.receiptTimer = undefined;
    this.receipts.clear();
    this.synced = false;
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const path = (import.meta.env.VITE_CLOSECHAT_WS_PATH as string | undefined) ?? '/ws';
    this.attempt += 1;
    this.setState(this.attempt > 1 ? 'reconnecting' : 'connecting');
    let socket: WebSocket;
    try { socket = new WebSocket(scheme + '://' + location.host + path); }
    catch { this.scheduleReconnect('无法建立连接'); return; }
    this.socket = socket;
    this.lastPong=Date.now();
    this.retryTimer=globalThis.setTimeout(()=>{
      if(this.socket!==socket||this.synced)return;
      this.socket=null;
      this.wire=null;
      socket.close();
      this.clearTimers();
      this.scheduleReconnect('连接超时');
    },30_000);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.openedAt = performance.now();
      this.setState('authenticating');
      socket.send(JSON.stringify({
        type: 'auth', request_id: 'auth-' + randomUuid(), inline_stickers: true,
        token: this.options.token(), device_id: this.options.deviceId, protocol: PROTOCOL_VERSION,
      }));
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let frame: ServerFrame;
      try { frame = JSON.parse(String(event.data)) as ServerFrame; } catch { return; }
      this.handle(frame);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.wire = null;
      this.synced = false;
      this.clearTimers();
      if(event.code===4403){this.setState('closed');this.options.revoked?.();return;}
      if(event.code===4401){this.setState('reconnecting');this.options.authFailed();return;}
      if (this.intentional || event.code === 4402) {
        this.setState('closed', event.code === 4402 ? '当前设备已由其他页面接管' : '');
        return;
      }
      this.scheduleReconnect('连接已断开');
    };
    socket.onerror = () => { /* onclose carries the retry decision. */ };
  }

  private handle(frame: ServerFrame): void {
    if (frame.type === 'connection.ready') {
      const wire: WireContext = {
        salt: BigInt(frame.server_salt), sessionId: BigInt(frame.session_id), seqNo: 0, lastMsgId: 0n,
      };
      this.authenticatedAt = performance.now();
      this.wire = wire;
      this.packTickets = frame.pack_tickets === true;
      this.lastPong = Date.now();
      // Keep the handshake deadline until the first sync response.
      this.setState('ready');
      this.emit({ type: 'sync.request', request_id: 'sync-' + randomUuid(), cursors: this.options.cursors(), bounded: true });
      this.options.frame(frame);
      return;
    }
    if (frame.type === 'sync.response') {
      if (!this.synced) {
        const end = performance.now();
        measure('ws.connect',this.connectingAt,end,[
          {stage:'handshake',start:this.connectingAt,end:this.openedAt},
          {stage:'authentication',start:this.openedAt,end:this.authenticatedAt},
          {stage:'sync',start:this.authenticatedAt,end},
        ]);
      }
      this.synced = true;
      this.startHeartbeat();
      this.attempt = 1;
      this.setState('ready');
    }
    if (frame.type === 'error' && frame.code === 'auth_failed') {
      this.setState('reconnecting'); // 4401 schedules one renewal after this socket detaches.
      return;
    }
    if (frame.type === 'pong') { this.lastPong = Date.now(); return; }
    this.options.frame(frame);
  }

  private startHeartbeat(): void {
    this.clearTimers();
    this.heartbeat = globalThis.setInterval(() => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastPong > staleMs) { this.reconnectNow(); return; }
      this.emit({ type: 'ping', nonce: String(Date.now()) });
    }, heartbeatMs);
  }

  private clearTimers(): void {
    if (this.heartbeat !== null) { globalThis.clearInterval(this.heartbeat); this.heartbeat = null; }
    if (this.retryTimer !== null) { globalThis.clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  private scheduleReconnect(problem: string): void {
    this.setState('reconnecting', problem);
    const base = Math.min(800 * 2 ** Math.min(this.attempt - 1, 4), maxBackoffMs);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.retryTimer = globalThis.setTimeout(() => {
      this.retryTimer = null;
      if (navigator.onLine === false) { this.scheduleReconnect('网络离线'); return; }
      this.connect();
    }, delay);
  }
}

export { base64ToBytes };
