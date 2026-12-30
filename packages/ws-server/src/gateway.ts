/*
 * Owns live chat connections: authentication, ordered delivery, acknowledgements,
 * per-device re-sealing, friend events and offline catch-up. A sender is acknowledged
 * only after the message is committed and every target device is either pushed or queued.
 */
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { localDayStart } from '@closechat/shared/time-format';
import {
  parseClientFrame, parsePackRequests, type PackRequest, type PackTicketResult, parseReaction, type ReactionCommand, type ReactionSnapshot, parseSendMessageBody, PROTOCOL_VERSION, validView, type SyncCheckpoint,
  type ClientFrame, type ConversationState, type DeliveredMessage, type DeviceCiphertext, type ErrorCode, type FriendState,
  type Presence, type ServerFrame,
} from '@closechat/shared/protocol';
import { messageContent, type DeviceKeyStore, type MessageStore, type StoredConversationState, type StoredMessage } from '@closechat/shared/chat-store';
import { projectMessageContent, projectAvatar, projectConversation as projectWire, sealValue as sealWire } from '@closechat/shared/projection';
import { MemoryPresence, type PresenceStore } from './presence.ts';

export interface Authenticator {
  /** Resolves a chat access token to its account and device; null rejects the socket. */
  resolve(token: string, deviceId: string): Promise<{ accountId: string; login?:string } | null>;
}

export interface GatewayOptions {
  diagnostics?: Pick<import('@closechat/shared/sentry').SentryReporter,'fault'|'trace'>;
  store: MessageStore;
  packTickets?: (address: string, account: string, device: string, items: PackRequest[]) => Promise<PackTicketResult>;
  reactions?: (account: string, command: ReactionCommand) => Promise<{ reactions: ReactionSnapshot[]; changed: boolean }>;
  notifyReactions?: (account: string) => Promise<void>;
  keys: DeviceKeyStore;
  auth: Authenticator;
  logins?:{
    valid:(login:string,account:string,device:string)=>Promise<boolean>;
    opened:(login:string,account:string,device:string,request:IncomingMessage)=>Promise<boolean>;
    touch:(login:string)=>Promise<boolean>;
    snapshot:(account:string,status:(a:string,d:string)=>Promise<Presence>)=>Promise<import('@closechat/shared/protocol').LoginDevice[]>;
    changed:(account:string)=>Promise<void>;
  };
  presence?: PresenceStore;
  heartbeatMs?: number;
  authTimeoutMs?: number;
  historyPageSize?: number;
  maxQueued?: number;
  now?: () => number;
}

interface Session {
  packReads?: number;
  inlineStickers: boolean;
  accountId: string;
  deviceId: string;
  socket: WebSocket;
  login?:string;
  alive: boolean;
  windowStart: number;
  windowCount: number;
  offered: Set<string>;
  wireId: bigint;
  salt: bigint;
  lastMsgId: bigint;
  lastSeq: number;
  syncBatch?: { requestId: string; remaining: Set<string> };
  checkpoint?: { value: SyncCheckpoint; after?: string };
  syncEpoch?: symbol;
  bounded?: boolean;
}

const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const RATE_WINDOW_MS = 1_000;
const RATE_LIMIT = 20;
const MAX_FRAME_BYTES = 1_200_000;

export class ChatGateway {
  private readonly sessions = new Map<WebSocket, Session>();
  private readonly traffic = new Map<number, { text: number; media: number; inbound: number; outbound: number }>();

  // Counts belong to the commit hour. A retry, system notice or per-device fanout adds nothing.
  private counters(at: number) {
    // A fractional UTC offset splits one reporting hour across two calendar days.
    const hourStart = Math.floor(at / 3_600_000) * 3_600_000;
    const start = Math.max(hourStart, localDayStart(at));
    let bucket = this.traffic.get(start);
    if (!bucket) {
      bucket = { text: 0, media: 0, inbound: 0, outbound: 0 };
      this.traffic.set(start, bucket);
      for (const hour of this.traffic.keys()) if (hour < hourStart - 3_600_000 || hour > start) this.traffic.delete(hour);
    }
    return bucket;
  }

  trafficSnapshot() {
    this.counters(this.now());
    return { connections:this.sessions.size,
      hours:Array.from(this.traffic, ([start,counts]) => ({start,...counts})) };
  }
  private readonly byDevice = new Map<string, Session>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly heartbeat: NodeJS.Timeout;
  private readonly now: () => number;
  private readonly presence: PresenceStore;

  private readonly options: GatewayOptions;

  constructor(options: GatewayOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.presence = options.presence ?? new MemoryPresence(this.now);
    this.wss.on('connection', (socket, request) => this.accept(socket, request));
    this.heartbeat = setInterval(() => this.sweep(), options.heartbeatMs ?? HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    this.wss.handleUpgrade(request, socket, head, (ws) => this.wss.emit('connection', ws, request));
  };

  /** Cross-package entry used by HTTP friend mutations and presence changes. */
  emit(accountId: string, frame: ServerFrame): void {
    for (const session of this.socketsOf(accountId)) this.send(session.socket, frame);
  }

  notifyCatalogChange() {
    for (const session of this.sessions.values()) this.send(session.socket,{type:'plugins.changed'});
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    // A peer may already be half-closed; terminate instead of waiting on a handshake.
    for (const socket of this.wss.clients) socket.terminate();
    this.sessions.clear();
    this.byDevice.clear();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      timer.unref?.();
      this.wss.close(() => { clearTimeout(timer); resolve(); });
    });
  }

  private accept(socket: WebSocket, request: IncomingMessage): void {
    const timer = setTimeout(() => {
      if (!this.sessions.has(socket)) socket.close(4401, 'auth_required');
    }, this.options.authTimeoutMs ?? AUTH_TIMEOUT_MS);
    socket.on('close', () => {
      clearTimeout(timer);
      const session = this.sessions.get(socket);
      if (session) void this.detach(session);
    });
    socket.on('pong', () => {
      const session = this.sessions.get(socket);
      // A socket may send unsolicited pongs. Accept at most one reply per server ping.
      if (!session || session.alive || this.byDevice.get(session.deviceId)!==session) return;
      session.alive = true;
      void this.observedHeartbeat(session).catch(()=>socket.close(1013,'session_check_failed'));
    });
    let receiving = Promise.resolve();
    let queuedFrames = 0;
    socket.on('message', (data) => {
      if (this.sessions.has(socket)) this.counters(this.now()).inbound += Array.isArray(data)
        ? data.reduce((sum,part)=>sum+part.byteLength,0) : data.byteLength;
      if (queuedFrames >= 40) { socket.close(1013, 'frame_backlog'); return; }
      queuedFrames++;
      receiving = receiving.then(() => socket.readyState === socket.OPEN ? this.receive(socket, data.toString(), request) : undefined)
        .catch(error => {
          this.options.diagnostics?.fault('websocket',error);
          this.send(socket, { type: 'error', request_id: null, code: 'internal', message: 'Request could not be processed' });
        })
        .finally(() => { queuedFrames--; });
    });
    socket.on('error', () => socket.terminate());
  }

  private send(socket: WebSocket, frame: ServerFrame): void {
    if (socket.readyState !== socket.OPEN) return;
    const wire = JSON.stringify(frame);
    socket.send(wire);
    if (this.sessions.has(socket)) this.counters(this.now()).outbound += Buffer.byteLength(wire);
  }

  private fail(socket: WebSocket, code: ErrorCode, requestId: string | null, message: string): void {
    this.send(socket, { type: 'error', request_id: requestId, code, message });
  }

  private async receive(socket: WebSocket, raw: string, request: IncomingMessage): Promise<void> {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      this.fail(socket, 'invalid_frame', null, 'Frame is not valid JSON');
      return;
    }
    const frame = parseClientFrame(parsed);
    if (!frame) {
      this.fail(socket, 'invalid_frame', typeof (parsed as { request_id?: unknown })?.request_id === 'string'
        ? (parsed as { request_id: string }).request_id : null, 'Frame does not match the protocol');
      return;
    }
    const session = this.sessions.get(socket);
    if (!session) {
      if (frame.type !== 'auth') {
        this.fail(socket, 'auth_required', 'request_id' in frame ? frame.request_id : null, 'Authenticate before sending frames');
        return;
      }
      await this.authenticate(socket, frame, request);
      return;
    }
    if (!this.allow(session)) {
      this.fail(socket, 'rate_limited', 'request_id' in frame ? frame.request_id : null, 'Too many frames');
      return;
    }
    if(session.login&&this.options.logins&&frame.type!=='ping'&&
       !await this.options.logins.valid(session.login,session.accountId,session.deviceId)){
      this.terminateLogin(session);return;
    }
    switch (frame.type) {
      case 'auth':
        this.fail(socket, 'invalid_frame', frame.request_id, 'Already authenticated');
        return;
      case 'ping':
        this.send(socket, { type: 'pong', nonce: frame.nonce });
        return;
      case 'message.send':
        await this.onSend(session, frame);
        return;
      case 'stickers.tickets': {
        const items = parsePackRequests(await this.openAction(session,frame.ciphertext));
        const issue = this.options.packTickets;
        if (!items || !issue) return this.fail(socket,'invalid_frame',frame.request_id,'Invalid pack ticket request');
        if ((session.packReads ?? 0) >= 2) return this.fail(socket,'rate_limited',frame.request_id,'Too many batches');
        session.packReads = (session.packReads ?? 0)+1;
        // Verify wire order above, then release the socket queue while storage prepares objects.
        const {accountId,deviceId} = session;
        void issue(request.socket.remoteAddress ?? '127.0.0.1',accountId,deviceId,items).then(async result => {
          if (this.byDevice.get(deviceId)!==session || !await this.authorizedRecipient(session)) return;
          const data = await this.sealValue(deviceId,{account:accountId,request_id:frame.request_id,...result});
          if (this.byDevice.get(deviceId)===session) this.send(socket,{type:'stickers.tickets.result',request_id:frame.request_id,data});
        }).catch(error => {
          this.options.diagnostics?.fault('websocket',error);
          this.fail(socket,'internal',frame.request_id,'Pack ticket projection failed');
        }).finally(()=>{ session.packReads = (session.packReads ?? 1) - 1; });
        return;
      }
      case 'message.reaction':
        await this.onReaction(session, frame);
        return;
      case 'message.recall':
        await this.onRecall(session, frame);
        return;
      case 'message.forward':
        await this.onForward(session, frame);
        return;
      case 'message.delete':
        await this.onDelete(session, frame);
        return;
      case 'message.restore':
        await this.onRestore(session, frame);
        return;
      case 'sync.request':
        await this.onSync(session, frame);
        return;
      case 'sync.accept': {
        const checkpoint = session.checkpoint;
        if (!checkpoint || checkpoint.value.request_id !== frame.request_id || checkpoint.value.token !== frame.token) {
          this.fail(socket, 'invalid_frame', frame.request_id, 'Unknown checkpoint');
          return;
        }
        delete session.checkpoint;
        // Cleanup is idempotent and may span many short transactions. Keep the live socket responsive.
        const epoch = session.syncEpoch;
        void this.options.store.acceptBacklog(session.deviceId, checkpoint.value.heads).then(async () => {
          if (!checkpoint.after || session.syncEpoch !== epoch || !await this.authorizedRecipient(session)) return;
          const heads = await this.options.store.deliveryBacklog(session.deviceId, 0, checkpoint.after);
          if (!heads.length || session.syncEpoch !== epoch) return;
          const states = new Map<string, StoredConversationState>();
          await this.includeSummaries(session, heads.slice(0, 200), states);
          const conversations = await Promise.all([...states.values()].map(state =>
            this.projectConversation(session.accountId, state, session.deviceId)));
          if (!await this.authorizedRecipient(session) || session.syncEpoch !== epoch) return;
          const packet = await this.createCheckpoint(session, frame.request_id, heads, states);
          if (session.syncEpoch === epoch) this.send(socket, {
            type: 'sync.slice', request_id: frame.request_id, conversations, checkpoint: packet,
          });
        }).catch(() => this.fail(socket, 'internal', frame.request_id, 'Checkpoint processing failed'));
        return;
      }
      case 'message.view': {
        const view = await this.openAction(session, frame.ciphertext);
        if (!validView(view, frame.conversation_id)) {
          this.fail(socket, 'invalid_frame', frame.request_id, 'Invalid reading window');
          return;
        }
        const state = await this.options.store.markVisible(session.accountId, view.conversation_id, view.pivot, view.visible);
        if (!state) {
          this.fail(socket, 'not_a_member', frame.request_id, 'Reading window unavailable');
          return;
        }
        const recipients = view.visible.length ? this.socketsOf(session.accountId) : [session];
        for (const device of recipients) {
          if (await this.authorizedRecipient(device)) this.send(device.socket, {
            type: 'conversation.update', conversation: await this.projectConversation(session.accountId, state, device.deviceId),
          });
        }
        return;
      }
      case 'sync.ack': {
        const ids = [...new Set(frame.message_ids)].filter(id => session.offered.has(id));
        if (!ids.length) return;
        await this.options.store.confirmDelivery(session.deviceId, ids);
        for (const id of ids) {
          session.offered.delete(id);
          session.syncBatch?.remaining.delete(id);
        }
        if (session.syncBatch?.remaining.size === 0) {
          const requestId = session.syncBatch.requestId;
          delete session.syncBatch;
          await this.onSync(session, { type: 'sync.request', request_id: requestId, cursors: [] }, true);
        }
        return;
      }
      case 'message.read':
        await this.onRead(session, frame);
        return;
      default:
        this.fail(socket, 'invalid_frame', null, 'Unsupported frame');
    }
  }

  private allow(session: Session): boolean {
    const now = this.now();
    if (now - session.windowStart >= RATE_WINDOW_MS) {
      session.windowStart = now;
      session.windowCount = 0;
    }
    session.windowCount += 1;
    return session.windowCount <= RATE_LIMIT;
  }

  private async authenticate(socket: WebSocket, frame: Extract<ClientFrame, { type: 'auth' }>, request: IncomingMessage): Promise<void> {
    if (frame.protocol !== PROTOCOL_VERSION) {
      this.fail(socket, 'protocol_mismatch', frame.request_id, 'Unsupported protocol version');
      socket.close(4400, 'protocol_mismatch');
      return;
    }
    let resolved: { accountId: string; login?:string } | null = null;
    try {
      resolved = await this.options.auth.resolve(frame.token, frame.device_id);
      if (this.options.logins && resolved && socket.readyState===socket.OPEN) {
        if (!resolved.login || !await this.options.logins.opened(resolved.login,resolved.accountId,frame.device_id,request)) {
          socket.close(4403,'login_revoked');
          return;
        }
      }
    } catch {
      socket.close(1013,'authentication_unavailable');return;
    }
    if (!resolved) {
      this.fail(socket, 'auth_failed', frame.request_id, 'Authentication rejected');
      socket.close(4401, 'auth_failed');
      return;
    }
    if(socket.readyState!==socket.OPEN)return;
    const existing = this.byDevice.get(frame.device_id);
    if (existing && existing.socket !== socket) existing.socket.close(4402, 'replaced_by_new_connection');
    const session: Session = {
      inlineStickers: frame.inline_stickers === true,
      ...(resolved.login?{login:resolved.login}:{}), accountId: resolved.accountId, deviceId: frame.device_id, socket, alive: true,
      windowStart: this.now(), windowCount: 0, offered: new Set(),
      wireId: randomBytes(8).readBigInt64LE(), salt: randomBytes(8).readBigInt64LE(), lastMsgId: 0n, lastSeq: -1,
    };
    this.sessions.set(socket, session);
    this.byDevice.set(frame.device_id, session);
    this.send(socket, {
      type: 'connection.ready', request_id: frame.request_id, session_id: session.wireId.toString(),
      device_id: frame.device_id, server_salt: session.salt.toString(),
      ...(this.options.packTickets && {pack_tickets:true}),
      protocol: PROTOCOL_VERSION,
    });
    await this.presence.markOnline(session.accountId, session.deviceId).catch(() => undefined);
    await this.loginChanged(session);
    await this.broadcastPresence(session.accountId);
  }

  private terminateLogin(session:Session){
    if(session.socket.readyState!==session.socket.OPEN)return;
    session.socket.close(4403,'login_revoked');
  }

  private readonly pendingDevices=new Map<string,symbol>();
  async refreshDevices(account:string) {
    const port=this.options.logins;
    if(!port)return;
    const recipients=this.socketsOf(account);
    if(!recipients.length)return;
    const epoch=Symbol();
    this.pendingDevices.set(account,epoch);
    try{
      // Close revoked connections before waiting on address lookup or on other
      // devices. A later change supersedes outstanding reads on this node.
      const allowed=await Promise.all(recipients.map(s=>this.authorizedRecipient(s)));
      if(this.pendingDevices.get(account)!==epoch||!allowed.some(Boolean))return;
      const devices=await port.snapshot(account,(a,d)=>this.deviceStatus(a,d));
      await Promise.all(recipients.map(async(s,i)=>{
        if(!allowed[i]||!s.login||this.pendingDevices.get(account)!==epoch)return;
        try{
          const packet=await this.sealValue(s.deviceId,{type:'devices.changed',account,login:s.login,devices});
          if(this.pendingDevices.get(account)===epoch&&await this.authorizedRecipient(s)&&this.pendingDevices.get(account)===epoch)
            this.send(s.socket,{type:'devices.changed',packet});
        }catch{s.socket.close(1013,'device_sync_unavailable');}
      }));
    }catch{
      if(this.pendingDevices.get(account)===epoch)for(const s of recipients)s.socket.close(1013,'device_sync_unavailable');
    }finally{
      if(this.pendingDevices.get(account)===epoch)this.pendingDevices.delete(account);
    }
  }
  recoverDevices(){
    for(const account of new Set([...this.sessions.values()].map(s=>s.accountId)))void this.refreshDevices(account);
  }

  onlineAccounts() {
    return [...new Set([...this.sessions.values()].map(session => session.accountId))];
  }

  refreshDirectory(account?: string) { return this.invalidate('directory.changed', account); }
  refreshStickers(account?: string) { return this.invalidate('stickers.changed', account); }

  private async invalidate(type: 'stickers.changed' | 'directory.changed', account?: string) {
    const recipients = [...this.sessions.values()].filter(session => !account || session.accountId === account);
    await Promise.all(recipients.map(async session => {
      try {
        if (!await this.authorizedRecipient(session)) return;
        const packet = await this.sealValue(session.deviceId, { type, account: session.accountId });
        if (this.byDevice.get(session.deviceId) === session && await this.authorizedRecipient(session))
          this.send(session.socket, type === 'directory.changed' ? { type, data: packet } : { type, packet });
      } catch { session.socket.close(1013, 'snapshot_unavailable'); }
    }));
  }
  async deviceStatus(account:string,device:string):Promise<Presence>{
    return this.presence.deviceStatus?.(account,device)??'unknown';
  }
  private async observedHeartbeat(session:Session) {
    if (!await this.authorizedRecipient(session)) return;
    if (this.byDevice.get(session.deviceId)!==session) return;
    await this.presence.refresh(session.accountId,session.deviceId).catch(()=>undefined);
    const port=this.options.logins;
    if (!session.login || !port) return;
    if (!await port.touch(session.login)) { this.terminateLogin(session); return; }
    await this.loginChanged(session);
  }

  private async loginChanged(s:Session){
    if(!s.login||!this.options.logins)return;
    await this.refreshDevices(s.accountId);
    await this.options.logins.changed(s.accountId).catch(()=>undefined);
  }

  private async detach(session: Session): Promise<void> {
    this.sessions.delete(session.socket);
    if(this.byDevice.get(session.deviceId)!==session)return;
    this.byDevice.delete(session.deviceId);
    await this.presence.markOffline(session.accountId, session.deviceId).catch(() => undefined);
    if(this.byDevice.has(session.deviceId))await this.presence.markOnline(session.accountId,session.deviceId).catch(()=>undefined);
    await this.loginChanged(session);
    await this.broadcastPresence(session.accountId);
  }

  private async authorizedRecipient(session:Session){
    if(session.socket.readyState!==session.socket.OPEN||this.byDevice.get(session.deviceId)!==session)return false;
    if(!session.login||!this.options.logins)return true;
    try{
      if(await this.options.logins.valid(session.login,session.accountId,session.deviceId))return true;
      this.terminateLogin(session);
    }catch{session.socket.close(1013,'session_check_failed');}
    return false;
  }

  private socketsOf(accountId: string): Session[] {
    return [...this.sessions.values()].filter((session) => session.accountId === accountId&&session.socket.readyState===session.socket.OPEN);
  }

  /** Presence is announced to friends only; an account never learns its own status this way. */
  async broadcastPresence(accountId: string): Promise<void> {
    const friends = await this.options.store.friendsOf(accountId).catch(() => []);
    if (!friends.length) return;
    const devices = this.socketsOf(accountId).length;
    const status = devices > 0 ? 'online' : await this.presence.statusOf(accountId).catch(() => 'unknown' as Presence);
    for (const friend of friends) {
      const visible: Presence = friend.owner_shares_presence ? status : 'unknown';
      this.emit(friend.account_id, { type: 'presence.update', account_id: accountId, status: visible,
        devices: visible === 'unknown' ? 0 : devices });
    }
  }

  private readonly sealBytes = (deviceId: string, plaintext: Uint8Array): Promise<string> =>
    this.options.keys.sealForDevice(deviceId, Buffer.from(plaintext));

  /** Seals one projection value with the device key; the wire never carries plaintext metadata. */
  private sealValue(deviceId: string, value: unknown): Promise<DeviceCiphertext> {
    return sealWire(this.sealBytes, deviceId, value);
  }

  private async projectConversation(accountId: string, state: StoredConversationState, deviceId: string): Promise<ConversationState> {
    // Presence is visible only when the peer is a friend and shares it; the flag belongs to the viewer's friend row.
    const friends = await this.options.store.friendsOf(accountId).catch(() => []);
    const shares = friends.find(friend => friend.account_id === state.peer_account_id)?.shares_presence ?? false;
    const presence: Presence = state.is_friend && shares ? await this.presence.statusOf(state.peer_account_id).catch(() => 'unknown' as Presence) : 'unknown';
    return projectWire(state, presence, deviceId, this.sealBytes);
  }

  /** Pushes one frame per live device of an account, projecting it with that device's key. */
  async emitForDevices(accountId: string, project: (deviceId: string) => Promise<ServerFrame>): Promise<void> {
    for(const session of this.socketsOf(accountId)){
      if(await this.authorizedRecipient(session))this.send(session.socket,await project(session.deviceId));
    }
  }

  private async seal(message: StoredMessage, deviceId: string, inlineStickers: boolean) {
    const store = this.options.store;
    const projected = store.projectedContent ? await store.projectedContent(message,deviceId) : messageContent(message);
    const content = projectMessageContent(projected, inlineStickers);
    return this.options.keys
      .sealForDevice(deviceId, Buffer.from(JSON.stringify(content), 'utf8'))
      .then(ciphertext => ({ciphertext, ...(store.historyTag ? {cache_tag:store.historyTag(message, deviceId, content)} : {})}))
      .catch(() => null);
  }

  private async onSend(session: Session, frame: Extract<ClientFrame, { type: 'message.send' }>): Promise<void> {
    if (frame.chat_type === 'secret') {
      this.fail(session.socket, 'secret_unsupported', frame.request_id, 'Secret chats are not available yet');
      return;
    }
    const started = performance.now();
    const participants = await this.options.store.participants(frame.conversation_id);
    if (!participants.includes(session.accountId)) {
      this.fail(session.socket, 'not_a_member', frame.request_id, 'Conversation is not available');
      return;
    }
    const payload = await this.openAction(session, frame.ciphertext);
    const decoded = parseSendMessageBody(payload);
    if (!decoded) {
      this.fail(session.socket, 'invalid_frame', frame.request_id, 'Message body is invalid');
      return;
    }
    const validated = performance.now();
    let appended;
    try {
      appended = await this.options.store.append({
        conversationId: frame.conversation_id, senderAccountId: session.accountId,
        senderDeviceId: session.deviceId, clientMsgId: frame.client_msg_id,
        chatType: 'cloud', body: decoded.text, now: this.now(),
        ...(decoded.media_id ? { mediaId: decoded.media_id } : {}),
        ...(decoded.inline_media ? { inlineMedia: decoded.inline_media } : {}),
        ...(decoded.reply_to ? { replySeq: decoded.reply_to.reply_to_msg_id } : {}),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'not_friends') {
        this.fail(session.socket, 'not_friends', frame.request_id, 'Friendship is required to send messages');
        const notice = await this.options.store.appendSystem({
          conversationId: frame.conversation_id, senderAccountId: session.accountId, senderDeviceId: session.deviceId,
          system: { kind: 'not_friends' }, audienceAccountId: session.accountId, operationId: frame.client_msg_id, now: this.now(),
        });
        if (notice) await this.publishCommitted(notice, participants);
        return;
      }
      if (code !== 'plugin_limit' && code !== 'duplicate_conflict' && code !== 'quota_exceeded' && code !== 'invalid_attachment' && code !== 'invalid_reply' && code !== 'not_a_member' && code !== 'message_upgrade_pending') throw error;
      this.fail(session.socket, code, frame.request_id, code);
      return;
    }
    const written = performance.now();
    if (!appended.duplicate) {
      const counts = this.counters(this.now());
      if (decoded.media_id || decoded.inline_media?.length) counts.media++;
      else counts.text++;
    }
    this.send(session.socket, {
      type: 'message.ack', request_id: frame.request_id, client_msg_id: frame.client_msg_id,
      server_msg_id: appended.stored.server_msg_id, seq: appended.stored.seq, duplicate: appended.duplicate,
    });
    if (this.options.diagnostics) {
      const end = performance.now();
      this.options.diagnostics.trace('message.send',started,end,[
        {stage:'validation',start:started,end:validated},
        {stage:'write',start:validated,end:written},
        {stage:'ack',start:written,end},
      ]);
    }
    if (!appended.duplicate) await this.publishCommitted(appended.stored, participants);
  }

  private async openAction(session: Session, ciphertext: string): Promise<unknown> {
    try {
      const { header, payload } = await this.options.keys.openFromDevice(session.deviceId, Buffer.from(ciphertext, 'base64'));
      const now = Math.floor(this.now() / 1000);
      if (header.sessionId !== session.wireId || header.salt !== session.salt ||
          Math.abs(now - header.timestamp) > 60 || header.msgId >> 32n !== BigInt(header.timestamp) ||
          (header.msgId & 3n) !== 0n || header.msgId <= session.lastMsgId || header.seqNo <= session.lastSeq) return null;
      session.lastMsgId = header.msgId;
      session.lastSeq = header.seqNo;
      return JSON.parse(payload.toString('utf8')) as unknown;
    } catch {
      return null;
    }
  }

  async refreshReactions(account?: string) {
    await Promise.all([...this.sessions.values()].filter(s => !account || account === s.accountId)
      .map(s => this.reactionPacket(s, { account: s.accountId, refresh: true })));
  }

  private async reactionPacket(session: Session, value: unknown, id?: string) {
    try {
      const data = await this.sealValue(session.deviceId, value);
      if (this.byDevice.get(session.deviceId) === session && await this.authorizedRecipient(session))
        this.send(session.socket, { type: 'message.reaction.changed', ...(id ? { request_id: id } : {}), data });
    } catch {
      if (id) this.fail(session.socket, 'internal', id, 'Reaction projection failed');
      session.socket.close(1013, 'snapshot_unavailable');
    }
  }

  private async onReaction(session: Session, frame: Extract<ClientFrame, { type: 'message.reaction' }>) {
    const run = this.options.reactions;
    const command = parseReaction(await this.openAction(session, frame.ciphertext));
    if (!command) return this.fail(session.socket, 'invalid_frame', frame.request_id, 'Invalid reaction request');
    if (!run) return this.fail(session.socket, 'message_upgrade_pending', frame.request_id, 'Reactions unavailable');
    const conversation_id = command.conversation_id;
    const account = session.accountId;
    try {
      const { reactions, changed } = await run(account, command);
      if (!changed || command.action === 'reaction.list') {
        return this.reactionPacket(session, { account, conversation_id, reactions }, frame.request_id);
      }
      const recipients = command.action === 'reaction.set'
        ? await this.options.store.participants(conversation_id) : [account];
      await Promise.all(recipients.map(async viewer => {
        const devices = [...this.socketsOf(viewer)];
        await this.options.notifyReactions?.(viewer);
        if (!devices.length) return;
        try {
          const visible = viewer === account ? reactions : (await run(viewer, {
            action: 'reaction.list', conversation_id, seqs: command.action === 'reaction.set' ? [command.seq] : reactions.map(row => row.seq),
          })).reactions;
          if (!visible.length && viewer !== account) return;
          await Promise.all(devices.map(device => this.reactionPacket(device,
            { account: viewer, conversation_id, reactions: visible }, device === session ? frame.request_id : undefined)));
        } catch {
          await this.refreshReactions(viewer);
        }
      }));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const known = ['not_a_member', 'not_friends', 'secret_unsupported', 'reaction_unavailable', 'reaction_changed', 'message_upgrade_pending'];
      if (!known.includes(code)) this.options.diagnostics?.fault('websocket', error);
      this.fail(session.socket, known.includes(code) ? code as ErrorCode : 'internal', frame.request_id, 'Reaction request failed');
    }
  }

  private operationProof(session:Session, body:object) {
    if(!('tickets' in body))return;
    const tickets=body.tickets;
    if(!session.login || !Array.isArray(tickets) || !tickets.length || tickets.length>4 ||
      tickets.some(t=>typeof t!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(t)))throw Error('invalid_selection');
    return {device:session.deviceId,login:session.login,tickets:tickets as string[]};
  }

  private async onRecall(session: Session, frame: Extract<ClientFrame, { type: 'message.recall' }>): Promise<void> {
    const body = await this.openAction(session, frame.ciphertext) as { conversation_id?: string; seq?: number; action?: string } | null;
    if (body?.conversation_id !== frame.conversation_id || body.seq !== frame.seq || body.action !== 'recall') {
      this.fail(session.socket, 'invalid_frame', frame.request_id, 'Recall payload is invalid');
      return;
    }
    let system: StoredMessage | null;
    try {
      system = await this.options.store.recall({
        proof:this.operationProof(session,body),
        conversationId: frame.conversation_id, seq: frame.seq, senderAccountId: session.accountId,
        senderDeviceId: session.deviceId, now: this.now(),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code !== 'invalid_selection' && code !== 'recall_forbidden' && code !== 'not_a_member' && code !== 'secret_unsupported' && code !== 'message_upgrade_pending') throw error;
      this.fail(session.socket, code, frame.request_id, code);
      return;
    }
    this.send(session.socket, { type: 'message.recall.ack', request_id: frame.request_id });
    if (system) await this.publishCommitted(system);
  }

  private async onForward(session: Session, frame: Extract<ClientFrame, { type: 'message.forward' }>): Promise<void> {
    const body = await this.openAction(session, frame.ciphertext) as {
      action?: string; conversation_id?: string; source_conversation_id?: string;
      seqs?: number[]; mode?: string; include_source?: boolean;
    } | null;
    const sameSeqs = Array.isArray(body?.seqs) && body.seqs.length === frame.seqs.length
      && body.seqs.every((seq, index) => seq === frame.seqs[index]);
    if (body?.action !== 'forward' || body.conversation_id !== frame.conversation_id
      || body.source_conversation_id !== frame.source_conversation_id || body.mode !== frame.mode || !sameSeqs) {
      this.fail(session.socket, 'invalid_frame', frame.request_id, 'Forward payload is invalid');
      return;
    }
    if (typeof body.include_source !== 'boolean' || body.include_source !== frame.include_source
      || (frame.mode === 'group' && body.include_source !== true)) {
      this.fail(session.socket, 'invalid_frame', frame.request_id, 'Forward source option is invalid');
      return;
    }
    let forwarded;
    try {
      forwarded = await this.options.store.forward({
        proof:this.operationProof(session,body),
        conversationId: frame.conversation_id, sourceConversationId: frame.source_conversation_id,
        senderAccountId: session.accountId, senderDeviceId: session.deviceId,
        clientMsgId: frame.client_msg_id, seqs: frame.seqs, mode: frame.mode, includeSource: frame.include_source, now: this.now(),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code !== 'not_a_member' && code !== 'not_friends' && code !== 'duplicate_conflict'
        && code !== 'plugin_limit' && code !== 'invalid_forward' && code !== 'invalid_selection' && code !== 'message_upgrade_pending'
        && code !== 'quota_exceeded') throw error;
      this.fail(session.socket, code as ErrorCode, frame.request_id, code);
      return;
    }
    this.send(session.socket, {
      type: 'message.forward.ack', request_id: frame.request_id,
      seqs: forwarded.messages.map(message => message.seq), duplicate: forwarded.duplicate,
    });
    if (!forwarded.duplicate) {
      await this.publishBatch(forwarded.messages);
    }
  }

  private async onDelete(session: Session, frame: Extract<ClientFrame, { type: 'message.delete' }>): Promise<void> {
    const body = await this.openAction(session, frame.ciphertext) as {
      action?: string; conversation_id?: string; seqs?: number[]; scope?: string;
    } | null;
    const sameSeqs = Array.isArray(body?.seqs) && body.seqs.length === frame.seqs.length
      && body.seqs.every((seq, index) => seq === frame.seqs[index]);
    if (body?.action !== 'delete' || body.conversation_id !== frame.conversation_id
      || body.scope !== undefined || !sameSeqs) {
      this.fail(session.socket, 'invalid_frame', frame.request_id, 'Delete payload is invalid');
      return;
    }
    try {
      await this.options.store.deleteMessages({
        proof:this.operationProof(session,body),
        conversationId: frame.conversation_id, accountId: session.accountId,
        seqs: frame.seqs, now: this.now(),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code !== 'invalid_selection' && code !== 'not_a_member' && code !== 'secret_unsupported' && code !== 'delete_forbidden'
        && code !== 'message_upgrade_pending') throw error;
      this.fail(session.socket, code as ErrorCode, frame.request_id, code);
      return;
    }
    this.send(session.socket, {
      type: 'message.delete.ack', request_id: frame.request_id,
      conversation_id: frame.conversation_id, seqs: frame.seqs,
    });
    this.emit(session.accountId, { type: 'message.deleted', conversation_id: frame.conversation_id, seqs: frame.seqs });
    await this.refreshSummary(session.accountId, frame.conversation_id);
  }

  private async onRestore(session: Session, frame: Extract<ClientFrame, { type: 'message.restore' }>): Promise<void> {
    const body = await this.openAction(session, frame.ciphertext) as {
      action?: string; conversation_id?: string; seqs?: number[];
    } | null;
    const sameSeqs = Array.isArray(body?.seqs) && body.seqs.length === frame.seqs.length
      && body.seqs.every((seq, index) => seq === frame.seqs[index]);
    if (body?.action !== 'restore' || body.conversation_id !== frame.conversation_id || !sameSeqs) {
      this.fail(session.socket, 'invalid_frame', frame.request_id, 'Restore payload is invalid');
      return;
    }
    try {
      await this.options.store.restoreMessages({
        conversationId: frame.conversation_id, accountId: session.accountId, seqs: frame.seqs,
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code !== 'not_a_member' && code !== 'message_upgrade_pending') throw error;
      this.fail(session.socket, code as ErrorCode, frame.request_id, code);
      return;
    }
    this.send(session.socket, {
      type: 'message.restore.ack', request_id: frame.request_id,
      conversation_id: frame.conversation_id, seqs: frame.seqs,
    });
    this.emit(session.accountId, { type: 'message.restored', conversation_id: frame.conversation_id, seqs: frame.seqs });
    await this.refreshSummary(session.accountId, frame.conversation_id);
  }

  private async refreshSummary(accountId: string, conversationId: string) {
    const state = await this.options.store.conversationFor(accountId, conversationId);
    if (state) await this.emitForDevices(accountId, async deviceId => ({
      type: 'conversation.update', conversation: await this.projectConversation(accountId, state, deviceId),
    }));
  }

  async publishCommitted(stored: StoredMessage, participants?: string[]): Promise<void> {
    await this.publishBatch([stored], participants);
  }

  private async publishBatch(batch: readonly StoredMessage[], participants?: string[]) {
    if (!batch.length) return;
    const conversationId = batch[0]!.conversation_id;
    if (batch.some(row => row.conversation_id !== conversationId)) throw Error('mixed_conversations');
    for (const accountId of participants ?? await this.options.store.participants(conversationId)) {
      const visible = batch.filter(row => !row.audienceAccountId || row.audienceAccountId === accountId);
      if (!visible.length) continue;
      let state;
      for (const deviceId of await this.options.store.devicesOf(accountId)) {
        const live = this.byDevice.get(deviceId);
        if (!live || !await this.authorizedRecipient(live)) continue;
        const messages = await this.prepareBatch(live, visible, null);
        if (!messages) continue;
        if (live.bounded && messages.length > 1) this.send(live.socket, { type: 'message.batch', messages });
        else for (const message of messages) this.send(live.socket, { type: 'message.new', message });
        state ??= await this.options.store.conversationFor(accountId, conversationId);
        if (state) this.send(live.socket, { type: 'conversation.update', conversation: await this.projectConversation(accountId, state, deviceId) });
      }
    }
  }

  private async prepareBatch(session: Session, batch: readonly StoredMessage[], requestId: string | null) {
    const messages: DeliveredMessage[] = [];
    const store = this.options.store;
    const sealedRows = store.sealHistoryForDevice
      ? await store.sealHistoryForDevice(batch, session.deviceId, new Set(), session.inlineStickers)
      : await Promise.all(batch.map(message => this.seal(message, session.deviceId, session.inlineStickers)));
    if (sealedRows.length !== batch.length || sealedRows.some(row => !row?.ciphertext)) {
      this.fail(session.socket, 'internal', requestId, 'Delivery projection failed');
      session.socket.close(1013, 'sync_failed');
      return;
    }
    for (const [index, message] of batch.entries()) {
      const sealed = sealedRows[index]!;
      if (!this.offer(session, message.server_msg_id)) return;
      messages.push({
        conversation_id: message.conversation_id, server_msg_id: message.server_msg_id,
        ...(message.sender_device_id === session.deviceId && message.client_msg_id ? { client_msg_id: message.client_msg_id } : {}), seq: message.seq,
        sender_account_id: message.sender_account_id, sender_device_id: message.sender_device_id,
        chat_type: message.chat_type, created_at: message.created_at, ciphertext: sealed.ciphertext,
        ...(sealed.cache_tag ? { cache_tag: sealed.cache_tag } : {}),
        ...(message.anchorSeq === undefined ? {} : { anchor_seq: message.anchorSeq }),
      });
    }
    return messages;
  }

  private offer(session: Session, messageId: string): boolean {
    if (session.offered.size >= (this.options.maxQueued ?? 1000) && !session.offered.has(messageId)) {
      session.socket.close(1013, 'delivery_backlog');
      return false;
    }
    session.offered.add(messageId);
    return true;
  }

  private async includeSummaries(session: Session, rows: readonly {conversation_id: string}[], indexed: Map<string, StoredConversationState>) {
    const missing = [...new Set(rows.map(row => row.conversation_id))].filter(id => !indexed.has(id));
    for (let i = 0; i < missing.length; i += 4) {
      const states = await Promise.all(missing.slice(i, i + 4).map(id => this.options.store.conversationFor(session.accountId, id)));
      for (const state of states) if (state) indexed.set(state.conversation_id, state);
    }
  }

  private createCheckpoint(session: Session, request_id: string, heads: SyncCheckpoint['heads'], indexed: Map<string, StoredConversationState>) {
    const value = { request_id, token: randomBytes(24).toString('hex'),
      heads: heads.slice(0, 200).filter(head => indexed.has(head.conversation_id)) };
    session.checkpoint = { value, ...(heads.length > 200 ? { after: heads[199]!.conversation_id } : {}) };
    return this.sealValue(session.deviceId, value);
  }

  private async onSync(session: Session, frame: Extract<ClientFrame, { type: 'sync.request' }>, continuation = false): Promise<void> {
    const pageSize = Math.min(this.options.historyPageSize ?? 200, 200);
    const collected = new Map<string, StoredMessage>();
    const store = this.options.store;
    delete session.checkpoint;
    session.syncEpoch = Symbol();
    if (!continuation) session.bounded = frame.bounded === true;
    const heads = frame.bounded ? await store.deliveryBacklog(session.deviceId, pageSize) : [];
    const queued = heads.length ? [] : await store.drain(session.deviceId, 0, pageSize + 1);
    const summaries = await store.listConversations(session.accountId);
    const indexed = new Map(summaries.map(entry => [entry.conversation_id, entry]));
    await this.includeSummaries(session, heads.length ? heads.slice(0, 200) : queued.slice(0, pageSize), indexed);
    let rebuild = heads.length > 0;
    for (const message of queued.slice(0, pageSize)) collected.set(message.server_msg_id, message);
    for (const cursor of frame.cursors) {
      if (rebuild) break;
      const conversation = indexed.get(cursor.conversation_id) ?? await store.conversationFor(session.accountId, cursor.conversation_id);
      if (!conversation) continue;
      if (frame.bounded && conversation.last_seq - cursor.after_seq > pageSize) { rebuild = true; break; }
      if (collected.size >= pageSize) break;
      if (conversation.last_seq <= cursor.after_seq) continue;
      for (const message of await this.options.store.history(cursor.conversation_id, {
        afterSeq: cursor.after_seq, limit: pageSize - collected.size, order: 'ascending', viewerId: session.accountId,
      })) {
        collected.set(message.server_msg_id, message);
      }
    }
    const messages = await this.prepareBatch(session, [...collected.values()].slice(0, pageSize), frame.request_id);
    if (!messages) return;
    if (queued.length > pageSize && messages.length) {
      session.syncBatch = { requestId: frame.request_id, remaining: new Set(messages.map(message => message.server_msg_id)) };
    } else delete session.syncBatch;
    messages.sort((a, b) => a.seq - b.seq);
    const friends = await this.options.store.friendsOf(session.accountId).catch(() => []);
    const shared = friends.filter(friend => friend.shares_presence).map(friend => friend.account_id);
    const observed: Record<string, Presence> = await this.presence.statusOfMany(shared).catch(() => ({}));
    // The client applies the presence map after the friend and conversation rows.
    // Use the same filtered snapshot for all three, including explicit privacy resets.
    const statuses: Record<string, Presence> = {};
    for (const friend of friends) statuses[friend.account_id] = friend.shares_presence ? observed[friend.account_id] ?? 'unknown' : 'unknown';
    const friendStates: FriendState[] = await Promise.all(friends.map(async friend => ({
      account_id: friend.account_id, username: friend.username, nickname: friend.nickname,
      avatar: await projectAvatar(this.sealBytes, friend.avatar, session.deviceId),
      presence: statuses[friend.account_id]!,
    })));
    const conversations = await Promise.all([...indexed.values()]
      .map(conversation => projectWire(conversation, conversation.is_friend ? statuses[conversation.peer_account_id] ?? 'unknown' : 'unknown',
        session.deviceId, this.sealBytes)));
    const deletedMessages = await this.options.store.deletedVisibility(session.accountId);
    const snapshot = continuation ? null : await this.options.store.protectedVisibility?.(session.accountId);
    const visibility = snapshot ? await this.sealValue(session.deviceId, snapshot) : undefined;
    const checkpoint = rebuild ? await this.createCheckpoint(session, frame.request_id, heads, indexed) : undefined;
    this.send(session.socket, {
      type: 'sync.response', request_id: frame.request_id, messages, deleted_messages: deletedMessages,
      ...(checkpoint ? { checkpoint } : {}),
      ...(visibility ? { visibility } : {}),
      ...(session.syncBatch ? { more_pending: true as const } : {}),
      conversations, friends: friendStates, requests: [], presence: statuses, cursor: messages.at(-1)?.seq ?? 0,
    });
  }

  private async onRead(session: Session, frame: Extract<ClientFrame, { type: 'message.read' }>): Promise<void> {
    const state = await this.options.store.markRead(session.accountId, frame.conversation_id, frame.seq).catch(() => null);
    if (!state) return;
    for (const device of this.socketsOf(session.accountId)) {
      this.send(device.socket, { type: 'conversation.update', conversation: await this.projectConversation(session.accountId, state, device.deviceId) });
    }
  }

  private sweep(): void {
    for (const session of this.sessions.values()) {
      if (!session.alive) {
        session.socket.terminate();
        continue;
      }
      session.alive = false;
      session.socket.ping();
    }
  }
}
