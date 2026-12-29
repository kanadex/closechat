import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { decodePlaintext, encodePlaintext, openMessage, sealMessage } from '../../shared/src/crypto.ts';
import type { MessageHeader, Direction } from '../../shared/src/crypto.ts';
import { adminEvents } from '../src/admin-events.ts';
import { ChatGateway, type GatewayOptions } from '../src/gateway.ts';
import { MemoryDeviceKeys, MemoryStore } from '../src/memory-store.ts';

const NOW = 1_800_000_000_000;
const envelope = (key: Buffer, payload: Buffer, direction: Direction, header?: MessageHeader) => sealMessage(key, encodePlaintext(header ?? {
  salt: 7n, sessionId: 8n, msgId: 9n, seqNo: 0, timestamp: Math.floor(NOW / 1000),
}, payload), direction);
const opened = (key: Buffer, packet: Buffer, direction: Direction) =>
  decodePlaintext(openMessage(key, packet, direction)).payload;

interface Fixture { clientKey: Buffer; open: (packet: Buffer) => Buffer; seal: (payload: Buffer, header?: MessageHeader) => Buffer; }

function makeFixture(): Fixture {
  const clientKey = Buffer.from(randomBytes(256));
  return {
    clientKey,
    // Inbound packets use the client-to-server derivation; outbound uses the mirror direction.
    seal: (packet, header) => envelope(clientKey, packet, 'client-to-server', header),
    open: (packet: Buffer) => opened(clientKey, packet, 'server-to-client'),
  };
}

async function harness(historyPageSize?: number, reactions?: GatewayOptions['reactions'], packTickets?: GatewayOptions['packTickets']) {
  const store = new MemoryStore();
  const keys = new MemoryDeviceKeys();
  const fixtures = new Map<string, Fixture>();
  for (const [account, device] of [['acc-a', 'dev-a'], ['acc-b', 'dev-b'], ['acc-b', 'dev-b2']] as const) {
    store.registerDevice(account, device);
    const fixture = makeFixture();
    fixtures.set(device, fixture);
    keys.register(device, {
      seal: (payload) => envelope(fixture.clientKey, payload, 'server-to-client'),
      open: (packet) => decodePlaintext(openMessage(fixture.clientKey, packet, 'client-to-server')),
    });
  }
  store.addConversation('conv-1', ['acc-a', 'acc-b']);
  const gateway = new ChatGateway({
    ...(reactions && {reactions}), ...(packTickets && {packTickets}), store, keys, now: () => NOW, ...(historyPageSize ? { historyPageSize } : {}),
    auth: {
      async resolve(token, deviceId) {
        const table: Record<string, { accountId: string; devices: string[] }> = {
          'token-a': { accountId: 'acc-a', devices: ['dev-a'] },
          'token-b': { accountId: 'acc-b', devices: ['dev-b', 'dev-b2'] },
        };
        const entry = table[token];
        return entry && entry.devices.includes(deviceId) ? { accountId: entry.accountId } : null;
      },
    },
  });
  const server = createServer();
  server.on('upgrade', gateway.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    store, fixtures, gateway,
    url: 'ws://127.0.0.1:' + address.port + '/ws',
    async close() {
      await gateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class Client {
  readonly socket: WebSocket;
  readonly frames: any[] = [];
  private readonly waiters: Array<{ match: (frame: any) => boolean; resolve: (frame: any) => void }> = [];

  static async open(url: string): Promise<Client> {
    const client = new Client(url);
    await once(client.socket, 'open');
    return client;
  }

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on('message', (data) => {
      const frame = JSON.parse(data.toString());
      this.frames.push(frame);
      for (const waiter of this.waiters.slice()) {
        if (waiter.match(frame)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    });
    this.socket.on('error', () => undefined);
  }

  send(frame: unknown): void { this.socket.send(JSON.stringify(frame)); }

  next(match: (frame: any) => boolean, label: string, timeout = 4000): Promise<any> {
    const found = this.frames.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), timeout);
      this.waiters.push({ match, resolve: (frame) => { clearTimeout(timer); resolve(frame); } });
    });
  }

  async auth(token: string, deviceId: string): Promise<any> {
    this.send({ type: 'auth', request_id: 'auth-1', token, device_id: deviceId, protocol: 1 });
    return this.next((frame) => (frame.type === 'connection.ready' || frame.type === 'error') && frame.request_id === 'auth-1', 'authentication');
  }

  private sequence = 0;

  seal(fixture: Fixture, payload: Buffer): Buffer {
    const ready = this.frames.find(frame => frame.type === 'connection.ready');
    assert.ok(ready);
    const timestamp = Math.floor(NOW / 1000);
    const seqNo = ++this.sequence;
    return fixture.seal(payload, { salt: BigInt(ready.server_salt), sessionId: BigInt(ready.session_id),
      timestamp, seqNo, msgId: (BigInt(timestamp) << 32n) | (BigInt(seqNo) << 2n) });
  }

  close(): void { this.socket.close(); }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('only sealed pack requests reach the issuer and replies are bound to one device and request', async t => {
  const id = 'pack-'+'c'.repeat(64);
  let calls = 0;
  const h = await harness(undefined, undefined, async (_address, account, device, items) => {
    calls++;
    assert.equal(account,'acc-a');
    assert.equal(device,'dev-a');
    assert.deepEqual(items,[[id,'preview'],[id,'original']]);
    return {tickets:[null,null]};
  });
  t.after(()=>h.close());
  const client = await Client.open(h.url);
  t.after(()=>client.close());
  assert.equal((await client.auth('token-a','dev-a')).pack_tickets,true);
  const key = h.fixtures.get('dev-a')!;
  function issue(request_id:string, items:unknown) {
    const body = Buffer.from(JSON.stringify({action:'stickers.tickets',items}));
    client.send({type:'stickers.tickets',request_id,ciphertext:client.seal(key,body).toString('base64')});
    return client.next(frame=>frame.request_id===request_id,request_id);
  }
  assert.equal((await issue('invalid',[['message','original']])).code,'invalid_frame');
  const result = await issue('grid',[[id,'preview'],[id,'original']]);
  assert.equal(calls,1);
  assert.equal(result.type,'stickers.tickets.result');
  assert.deepEqual(Object.keys(result).sort(),['data','request_id','type']);
  assert.deepEqual(Object.keys(result.data),['ciphertext']);
  assert.deepEqual(JSON.parse(key.open(Buffer.from(result.data.ciphertext,'base64')).toString()),
    {account:'acc-a',request_id:'grid',tickets:[null,null]});
});

test('frames are rejected until the socket authenticates', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const client = await Client.open(h.url);
  t.after(() => client.close());
  client.send({ type: 'ping', nonce: 'x' });
  assert.equal((await client.next((frame) => frame.type === 'error', 'auth error')).code, 'auth_required');
  const ready = await client.auth('token-a', 'dev-a');
  assert.equal(ready.type, 'connection.ready');
  assert.equal(ready.protocol, 1);
  const forged = await Client.open(h.url);
  t.after(() => forged.close());
  assert.equal((await forged.auth('token-forged', 'dev-a')).code, 'auth_failed');
  const wrongDevice = await Client.open(h.url);
  t.after(() => wrongDevice.close());
  assert.equal((await wrongDevice.auth('token-a', 'dev-b')).code, 'auth_failed');
});

test('a committed message is acknowledged and delivered sealed to the peer', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  const receiver = h.fixtures.get('dev-b')!;
  a.send({
    type: 'message.send', request_id: 'r1', client_msg_id: 'c1', conversation_id: 'conv-1', chat_type: 'cloud',
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'hello' }))).toString('base64'),
  });
  const ack = await a.next((frame) => frame.type === 'message.ack' && frame.client_msg_id === 'c1', 'ack');
  assert.equal(ack.seq, 1);
  const incoming = await b.next((frame) => frame.type === 'message.new', 'message');
  assert.equal(incoming.message.sender_account_id, 'acc-a');
  assert.equal(incoming.message.seq, 1);
  const body = JSON.parse(receiver.open(Buffer.from(incoming.message.ciphertext, 'base64')).toString('utf8'));
  assert.equal(body.text, 'hello');
  // Conversation metadata is projected per device: the list must not carry plaintext either.
  const update = await a.next(frame => frame.type === 'conversation.update' && frame.conversation.conversation_id === 'conv-1', 'conversation update');
  const summary = update.conversation.last_message;
  assert.ok(summary);
  assert.equal('text' in summary, false, 'summary text must be sealed on the wire');
  assert.equal(typeof summary.ciphertext, 'string');
  assert.equal(JSON.stringify(update.conversation).includes('hello'), false, 'preview plaintext leaked into the frame');
  // The recipient envelope must be sealed with the recipient key, so the sender cannot open it.
  assert.throws(() => sender.open(Buffer.from(incoming.message.ciphertext, 'base64')));
});

test('a resend with the same client_msg_id is idempotent and does not duplicate delivery', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  const frame = {
    type: 'message.send', request_id: 'r1', client_msg_id: 'same', conversation_id: 'conv-1', chat_type: 'cloud',
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'once' }))).toString('base64'),
  };
  a.send(frame);
  const first = await a.next((f) => f.type === 'message.ack', 'first ack');
  a.send({ ...frame, request_id: 'wire-replay' });
  assert.equal((await a.next(f => f.type === 'error' && f.request_id === 'wire-replay', 'replayed envelope')).code, 'invalid_frame');
  a.send({ ...frame, request_id: 'r2', ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'once' }))).toString('base64') });
  const second = await a.next((f) => f.type === 'message.ack' && f.request_id === 'r2', 'second ack');
  assert.equal(second.server_msg_id, first.server_msg_id);
  assert.equal(second.seq, first.seq);
  const snapshot=h.gateway.trafficSnapshot();
  assert.equal(snapshot.connections,2);
  assert.equal(snapshot.hours.length,1);
  const {inbound,outbound,...counters}=snapshot.hours[0]!;
  assert.deepEqual(counters,{start:Math.floor(NOW/3600000)*3600000,text:1,media:0});
  assert.ok(inbound >= Buffer.byteLength(JSON.stringify(frame))*2 && outbound > 0);
  await sleep(150);
  assert.equal(b.frames.filter((f) => f.type === 'message.new').length, 1);
});

test('secret chat and non-member senders are refused without writing', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const outsider = await Client.open(h.url);
  t.after(() => outsider.close());
  await outsider.auth('token-a', 'dev-a');
  const sender = h.fixtures.get('dev-a')!;
  const payload = outsider.seal(sender, Buffer.from(JSON.stringify({ text: 'x' }))).toString('base64');
  outsider.send({ type: 'message.send', request_id: 's1', client_msg_id: 'c1', conversation_id: 'conv-1', chat_type: 'secret', ciphertext: payload });
  assert.equal((await outsider.next((f) => f.type === 'error' && f.request_id === 's1', 'secret')).code, 'secret_unsupported');
  outsider.send({ type: 'message.send', request_id: 's2', client_msg_id: 'c2', conversation_id: 'conv-unknown', chat_type: 'cloud', ciphertext: payload });
  assert.equal((await outsider.next((f) => f.type === 'error' && f.request_id === 's2', 'member')).code, 'not_a_member');
  assert.deepEqual(await h.store.history('conv-1', { afterSeq: 0, limit: 10, order: 'ascending' }), []);
});

test('text, image and mixed recall use the same encrypted online and offline delivery path', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const cipher = (client: Client, device: string, payload: object) => client.seal(h.fixtures.get(device)!, Buffer.from(JSON.stringify(payload))).toString('base64');
  const content = (device: string, blob: string) => JSON.parse(h.fixtures.get(device)!.open(Buffer.from(blob, 'base64')).toString('utf8'));
  const mediaIds = ['019adbbe-5100-7000-8000-000000000002', '019adbbe-5100-7000-8000-000000000003'];
  for (const id of mediaIds) h.store.stageImage('conv-1', 'acc-a', { id, kind: 'image', width: 2000, height: 120, bytes: 500, mime: 'image/webp' });
  const send = async (id: string, body: object) => {
    a.send({ type: 'message.send', request_id: id, client_msg_id: id, conversation_id: 'conv-1', chat_type: 'cloud', ciphertext: cipher(a, 'dev-a', body) });
    return a.next(frame => frame.type === 'message.ack' && frame.request_id === id, id);
  };
  const text = await send('text', { text: 'old text' });
  const image = await send('image', { text: '', media_id: mediaIds[0] });
  const mixed = await send('mixed', { text: 'caption', media_id: mediaIds[1] });
  const quote = await send('quote', { text: 'reply', reply_to: { reply_to_msg_id: image.seq } });
  const received = await b.next(frame => frame.type === 'message.new' && frame.message.seq === mixed.seq, 'mixed media metadata');
  assert.equal(content('dev-b', received.message.ciphertext).attachment.width, 2000);
  const delivered = await b.next(frame => frame.type === 'message.new' && frame.message.seq === quote.seq, 'encrypted quote');
  assert.equal(JSON.stringify(delivered).includes(mediaIds[0]!), false);
  const snapshot = content('dev-b', delivered.message.ciphertext).reply_to;
  assert.deepEqual(snapshot.image, { id: mediaIds[0], width: 2000, height: 120 });
  assert.ok(snapshot.at > 0);
  const recall = (client: Client, device: string, id: string, seq: number) => client.send({ type: 'message.recall', request_id: id,
    conversation_id: 'conv-1', seq, ciphertext: cipher(client, device, { action: 'recall', conversation_id: 'conv-1', seq }) });
  recall(b, 'dev-b', 'foreign', text.seq);
  assert.equal((await b.next(frame => frame.request_id === 'foreign', 'foreign recall')).code, 'recall_forbidden');
  for (const target of [text, image, mixed]) {
    const id = 'recall-' + target.seq;
    recall(a, 'dev-a', id, target.seq);
    assert.equal((await a.next(frame => frame.request_id === id, id)).type, 'message.recall.ack');
    for (const [client, device] of [[a, 'dev-a'], [b, 'dev-b']] as const) {
      const event = await client.next(frame => frame.type === 'message.new' && content(device, frame.message.ciphertext).system?.target_seq === target.seq, 'recall delivery');
      assert.equal(content(device, event.message.ciphertext).system.kind, 'recall');
    }
  }
  recall(a, 'dev-a', 'repeat', image.seq);
  assert.equal((await a.next(frame => frame.request_id === 'repeat', 'repeat recall')).type, 'message.recall.ack');
  const offline = await Client.open(h.url);
  t.after(() => offline.close());
  await offline.auth('token-b', 'dev-b2');
  offline.send({ type: 'sync.request', request_id: 'reconnect', cursors: [] });
  const sync = await offline.next(frame => frame.type === 'sync.response', 'offline recall');
  const bodies = sync.messages.map((message: { ciphertext: string }) => content('dev-b2', message.ciphertext));
  assert.equal(bodies.filter((body: { system?: { kind: string } }) => body.system?.kind === 'recall').length, 3);
  assert.deepEqual(bodies.slice(0, 3), Array.from({ length: 3 }, () => ({ text: '', is_recalled: true })));
  assert.equal(bodies[3].reply_recalled, true);
  assert.deepEqual(bodies[3].reply_to, { reply_to_msg_id: image.seq, sender_account_id: 'acc-a', quote_text: '' });
});

test('inline images retain text positions across the encrypted message and idempotent retry', async t => {
  const h = await harness();
  t.after(() => h.close());
  const sender = await Client.open(h.url);
  const receiver = await Client.open(h.url);
  await sender.auth('token-a', 'dev-a');
  await receiver.auth('token-b', 'dev-b');
  const ids = ['019adbbe-5100-7000-8000-000000000005', '019adbbe-5100-7000-8000-000000000006'];
  for (const id of ids) h.store.stageImage('conv-1', 'acc-a', { id, kind: 'image', width: 800, height: 600, bytes: 100, mime: 'image/webp' });
  const placements = [{ media_id: ids[0], offset: 1 }, { media_id: ids[1], offset: 2 }];
  const send = (request_id: string, inline_media: typeof placements) => {
    const ciphertext = sender.seal(h.fixtures.get('dev-a')!, Buffer.from(JSON.stringify({ text: '前中后', inline_media }))).toString('base64');
    sender.send({ type: 'message.send', request_id, client_msg_id: 'ordered', conversation_id: 'conv-1', chat_type: 'cloud', ciphertext });
    return sender.next(frame => frame.request_id === request_id, request_id);
  };
  const ack = await send('first', placements);
  assert.equal(ack.type, 'message.ack');
  const { message } = await receiver.next(frame => frame.type === 'message.new', 'ordered message');
  const body = JSON.parse(h.fixtures.get('dev-b')!.open(Buffer.from(message.ciphertext, 'base64')).toString());
  assert.equal(body.text, '前中后');
  assert.deepEqual(body.inline_media.map((entry: { offset: number; attachment: { id: string } }) => [entry.offset, entry.attachment.id]), [[1, ids[0]], [2, ids[1]]]);
  assert.equal((await send('retry', placements)).duplicate, true);
  assert.deepEqual(h.gateway.trafficSnapshot().hours.map(({text,media})=>[text,media]),[[0,1]]);
  assert.equal((await send('changed', [{ ...placements[0]!, offset: 0 }, placements[1]!])).code, 'duplicate_conflict');
});

test('a recall is published as an anchored system row that both sides receive', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const cipher = (payload: object) => a.seal(h.fixtures.get('dev-a')!, Buffer.from(JSON.stringify(payload))).toString('base64');
  const content = (device: string, blob: string) => JSON.parse(h.fixtures.get(device)!.open(Buffer.from(blob, 'base64')).toString('utf8'));
  for (const [index, text] of ['first', 'middle', 'last'].entries()) {
    a.send({ type: 'message.send', request_id: 'r' + index, client_msg_id: 'c' + index, conversation_id: 'conv-1', chat_type: 'cloud',
      ciphertext: cipher({ text }) });
    await a.next(frame => frame.type === 'message.ack' && frame.client_msg_id === 'c' + index, 'ack ' + index);
  }
  const target = 2;
  a.send({ type: 'message.recall', request_id: 'recall-middle', conversation_id: 'conv-1', seq: target,
    ciphertext: cipher({ action: 'recall', conversation_id: 'conv-1', seq: target }) });
  assert.equal((await a.next(frame => frame.request_id === 'recall-middle', 'recall ack')).type, 'message.recall.ack');
  for (const [client, device] of [[a, 'dev-a'], [b, 'dev-b']] as const) {
    const event = await client.next(frame => frame.type === 'message.new'
      && content(device, frame.message.ciphertext).system?.target_seq === target, 'anchored recall');
    assert.equal(event.message.anchor_seq, target);
    assert.ok(event.message.seq > target);
    assert.equal(content(device, event.message.ciphertext).system.kind, 'recall');
  }
  // 两种仓储的页内顺序都是升序：撤回行的投递顺序仍在末尾，锚点把它放回原消息旁边。
  const page = await h.store.history('conv-1', { limit: 10, order: 'descending' });
  assert.deepEqual(page.map(row => row.seq), [1, 2, 3, 4]);
  assert.equal(page.find(row => row.seq === target)?.content?.is_recalled, true);
  assert.equal(page.at(-1)?.anchorSeq, target);
  const offline = await Client.open(h.url);
  t.after(() => offline.close());
  await offline.auth('token-b', 'dev-b2');
  offline.send({ type: 'sync.request', request_id: 'anchored-sync', cursors: [] });
  const sync = await offline.next(frame => frame.type === 'sync.response', 'anchored sync');
  assert.equal(sync.messages.find((message: { seq: number }) => message.seq === 4).anchor_seq, target);
});

test('failed non-friend send emits a private system message without informing the peer', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  h.store.addConversation('private', ['acc-a', 'acc-b'], false);
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const fixture = h.fixtures.get('dev-a')!;
  a.send({ type: 'message.send', request_id: 'blocked', client_msg_id: 'blocked', conversation_id: 'private', chat_type: 'cloud',
    ciphertext: a.seal(fixture, Buffer.from(JSON.stringify({ text: 'should remain private' }))).toString('base64') });
  assert.equal((await a.next(frame => frame.request_id === 'blocked', 'blocked send')).code, 'not_friends');
  const notice = await a.next(frame => frame.type === 'message.new' && frame.message.conversation_id === 'private', 'sender-only message');
  assert.deepEqual(JSON.parse(fixture.open(Buffer.from(notice.message.ciphertext, 'base64')).toString('utf8')), { text: '', system: { kind: 'not_friends' } });
  b.send({ type: 'sync.request', request_id: 'private-sync', cursors: [{ conversation_id: 'private', after_seq: 0 }] });
  const sync = await b.next(frame => frame.type === 'sync.response', 'peer has no notice');
  assert.deepEqual(sync.messages, []);
  assert.equal(sync.conversations.find((row: { conversation_id: string }) => row.conversation_id === 'private').last_seq, 0);
  assert.equal(b.frames.some(frame => frame.type === 'message.new' && frame.message.conversation_id === 'private'), false);
});

test('100000 queued messages require one sealed checkpoint, scoped to device, request and captured sequence', async t => {
  const h = await harness();
  t.after(() => h.close());
  const append = (i: number) => h.store.append({ conversationId: 'conv-1', senderAccountId: 'acc-a', senderDeviceId: 'dev-a',
    clientMsgId: 'pending-' + i, chatType: 'cloud', body: 'body-' + i, now: NOW });
  for (let i = 1; i <= 100000; i++) await append(i);
  const drain = h.store.drain.bind(h.store);
  let drains = 0;
  h.store.drain = (...args) => { drains++; return drain(...args); };
  const client = await Client.open(h.url);
  t.after(() => client.close());
  await client.auth('token-b', 'dev-b');
  const request = { type: 'sync.request', bounded: true, cursors: [{conversation_id:'conv-1', after_seq:0}] };
  const get = async (id: string) => {
    client.send({ ...request, request_id:id });
    const frame = await client.next(f => f.type === 'sync.response' && f.request_id === id, id);
    assert.equal(frame.messages.length, 0);
    assert.equal(frame.more_pending, undefined);
    assert.equal(frame.conversations[0].unread, 100000);
    assert.ok(!JSON.stringify(frame).includes('body-'));
    const data = JSON.parse(h.fixtures.get('dev-b')!.open(Buffer.from(frame.checkpoint.ciphertext, 'base64')).toString());
    assert.deepEqual(data.heads, [{conversation_id:'conv-1', through:100000}]);
    return data.token;
  };
  const stale = await get('before');
  const token = await get('after');
  assert.equal(drains, 0);
  client.send({ type:'sync.accept', request_id:'after', token:stale });
  await client.next(f => f.type === 'error' && f.code === 'invalid_frame', 'reject stale snapshot');
  assert.equal((await drain('dev-b', 0, 1))[0]?.seq, 1);
  await append(100001);
  client.send({ type:'sync.accept', request_id:'after', token });
  client.send({ type:'ping', nonce:'accepted' });
  await client.next(f => f.type === 'pong', 'confirmation');
  assert.deepEqual((await drain('dev-b', 0, 5)).map(m => m.seq), [100001]);
  assert.equal((await drain('dev-b2', 0, 1))[0]?.seq, 1);
  assert.equal((await h.store.conversationFor('acc-b', 'conv-1'))?.unread, 100001);
});

test('summary continuation advances across 201 conversations on one socket, without replaying full snapshots', async t => {
  const h = await harness();
  t.after(() => h.close());
  for (let i = 0; i < 201; i++) {
    const conversationId = 'room-' + String(i).padStart(3,'0');
    h.store.addConversation(conversationId, ['acc-a','acc-b']);
    await h.store.append({conversationId, senderAccountId:'acc-a',senderDeviceId:'dev-a',
      clientMsgId:conversationId,chatType:'cloud',body:'pending ' + i,now:NOW});
  }
  const list = h.store.listConversations.bind(h.store);
  h.store.listConversations = async account => (await list(account)).slice(0, 2);
  const b = await Client.open(h.url);
  t.after(() => b.close());
  await b.auth('token-b','dev-b');
  b.send({type:'sync.request', request_id:'rooms', bounded:true, cursors:[]});
  const accepted = new Set<string>();
  for (const kind of ['sync.response','sync.slice']) {
    const frame = await b.next(f => f.type === kind, kind);
    if (kind === 'sync.slice') {
      assert.equal(frame.friends, undefined);
      assert.equal(frame.messages, undefined);
      assert.equal(frame.conversations.length,1);
    }
    const payload = JSON.parse(h.fixtures.get('dev-b')!.open(Buffer.from(frame.checkpoint.ciphertext,'base64')).toString());
    assert.equal(payload.heads.length, kind === 'sync.slice' ? 1 : 200);
    for (const head of payload.heads) {
      assert.equal(accepted.has(head.conversation_id), false);
      assert.ok(frame.conversations.some((row:{conversation_id:string}) => row.conversation_id === head.conversation_id));
      accepted.add(head.conversation_id);
    }
    b.send({type:'sync.accept', request_id:'rooms',token:payload.token});
  }
  b.send({type:'ping',nonce:'done'});
  await b.next(f => f.type === 'pong', 'done');
  assert.equal(accepted.size,201);
  assert.deepEqual(await h.store.drain('dev-b',0,1),[]);
});

test('view receipts preserve skipped replies, latest preview and account-wide counts', async t => {
  const h = await harness();
  t.after(() => h.close());
  for (let seq = 1; seq <= 8; seq++) {
    const author = seq === 1 ? 'b' : 'a';
    await h.store.append({ conversationId:'conv-1', senderAccountId:'acc-' + author, senderDeviceId:'dev-' + author,
      clientMsgId:'item-' + seq, chatType:'cloud', body:'row-' + seq, now:NOW,
      ...([3, 6, 8].includes(seq) ? {replySeq:seq === 8 ? 2 : 1} : {}) });
  }
  const client = await Client.open(h.url);
  t.after(() => client.close());
  await client.auth('token-b','dev-b');
  const fixture = h.fixtures.get('dev-b')!;
  const view = async (pivot:number, visible:number[], count:number) => {
    const body = {action:'view',conversation_id:'conv-1',pivot,visible};
    client.send({type:'message.view',request_id:'read-' + pivot,conversation_id:'conv-1',
      ciphertext:client.seal(fixture,Buffer.from(JSON.stringify(body))).toString('base64')});
    const frame = await client.next(f => f.type === 'conversation.update' && f.conversation.unread === count, 'view ' + pivot);
    assert.ok(!JSON.stringify(frame).includes('navigation'));
    const preview = JSON.parse(fixture.open(Buffer.from(frame.conversation.last_message.ciphertext,'base64')).toString());
    assert.equal(preview.text, 'row-8');
    return preview.navigation;
  };
  assert.deepEqual(await view(7,[7,8],5), {pivot:7,first:2,last:6,reply:6,above:5,above_reply:6});
  assert.deepEqual(await view(4,[4,5],3), {pivot:4,first:2,last:6,reply:6,above:2,above_reply:3});
  assert.equal((await view(6,[6],2)).reply,3);
  assert.equal((await view(3,[3,6,99],1)).reply,0);
  for (const [i, visible] of [[2,2], [3,2], [0], [Number.MAX_SAFE_INTEGER], Array.from({length:101},(_,i)=>i+1)].entries()) {
    const request_id = 'invalid-view-' + i;
    const body = {action:'view',conversation_id:'conv-1',pivot:1,visible};
    client.send({type:'message.view',request_id,conversation_id:'conv-1',
      ciphertext:client.seal(fixture,Buffer.from(JSON.stringify(body))).toString('base64')});
    const error = await client.next(f => f.type === 'error' && f.request_id === request_id, request_id);
    assert.equal(error.code, 'invalid_frame');
  }
  assert.equal((await h.store.conversationFor('acc-b','conv-1'))?.unread,1);
  assert.equal(await h.store.markVisible('stranger','conv-1',1,[2]),null);
  assert.equal((await h.store.conversationFor('acc-a','conv-1'))?.unread,1);
});

test('offline acknowledgements advance batches through a later recall event', async (t) => {
  const h = await harness(2);
  t.after(() => h.close());
  let snapshots = 0;
  const snapshot = { marks: [['conv-1', 98, 'fixture.private']] };
  Object.assign(h.store, { async protectedVisibility(account: string) {
    assert.equal(account, 'acc-b');
    snapshots++;
    return snapshot;
  } });
  for (let i = 1; i <= 4; i++) await h.store.append({ conversationId: 'conv-1', senderAccountId: 'acc-a',
    senderDeviceId: 'dev-a', clientMsgId: 'offline-' + i, chatType: 'cloud', body: 'text-' + i, now: NOW });
  await h.store.recall({ conversationId: 'conv-1', senderAccountId: 'acc-a', senderDeviceId: 'dev-a', seq: 1, now: NOW });
  const client = await Client.open(h.url);
  t.after(() => client.close());
  await client.auth('token-b', 'dev-b');
  client.send({ type: 'sync.request', request_id: 'sync-batches', cursors: [] });
  const all = [];
  for (const expected of [1, 3, 5]) {
    const page = await client.next(frame => frame.type === 'sync.response' && frame.messages[0]?.seq === expected, 'batch ' + expected);
    assert.equal(snapshots, 1);
    assert.equal(!!page.more_pending, expected !== 5);
    assert.ok(!JSON.stringify(page).includes('fixture.private'));
    if (expected === 1) {
      assert.deepEqual(JSON.parse(h.fixtures.get('dev-b')!.open(Buffer.from(page.visibility.ciphertext,'base64')).toString()), snapshot);
    } else assert.equal(page.visibility, undefined);
    all.push(...page.messages);
    client.send({ type: 'sync.ack', message_ids: page.messages.map((message: { server_msg_id: string }) => message.server_msg_id) });
  }
  const key = h.fixtures.get('dev-b')!;
  const decode = (row: { ciphertext: string }) => JSON.parse(key.open(Buffer.from(row.ciphertext, 'base64')).toString('utf8'));
  assert.deepEqual(all.map(message => message.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(decode(all[0]!), { text: '', is_recalled: true });
  assert.deepEqual(decode(all[4]!).system, { kind: 'recall', target_seq: 1 });
});

test('an offline device receives missed messages through sync and stays ordered', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  const sender = h.fixtures.get('dev-a')!;
  for (const [index, text] of ['one', 'two'].entries()) {
    a.send({
      type: 'message.send', request_id: 'r' + index, client_msg_id: 'c' + index,
      conversation_id: 'conv-1', chat_type: 'cloud',
      ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text }))).toString('base64'),
    });
    await a.next((f) => f.type === 'message.ack' && f.client_msg_id === 'c' + index, 'ack ' + index);
  }
  const b = await Client.open(h.url);
  t.after(() => b.close());
  await b.auth('token-b', 'dev-b');
  b.send({ type: 'sync.request', request_id: 'sync-1', cursors: [{ conversation_id: 'conv-1', after_seq: 0 }] });
  const sync = await b.next((f) => f.type === 'sync.response', 'sync');
  assert.deepEqual(sync.messages.map((message: any) => message.seq), [1, 2]);
  const receiver = h.fixtures.get('dev-b')!;
  assert.deepEqual(sync.messages.map((message: any) =>
    JSON.parse(receiver.open(Buffer.from(message.ciphertext, 'base64')).toString('utf8')).text), ['one', 'two']);
  assert.equal(sync.cursor, 2);
  assert.equal(sync.conversations.length, 1);
  const firstId = sync.messages[0].server_msg_id;
  const secondId = sync.messages[1].server_msg_id;
  assert.equal((await h.store.drain('dev-b', 0, 10)).length, 2);
  b.send({ type: 'sync.ack', message_ids: [firstId] });
  for (let attempt = 0; attempt < 20 && (await h.store.drain('dev-b', 0, 10)).length === 2; attempt++) await sleep(10);
  assert.deepEqual((await h.store.drain('dev-b', 0, 10)).map(message => message.server_msg_id), [secondId]);
  assert.equal((await h.store.drain('dev-b2', 0, 10)).length, 2);
});

test('presence is aggregated per account and reported to peers', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  const b = await Client.open(h.url);
  await b.auth('token-b', 'dev-b');
  const presence = await a.next((f) => f.type === 'presence.update' && f.account_id === 'acc-b', 'presence');
  assert.equal(presence.status, 'online');
  b.close();
  const offline = await a.next((f) => f.type === 'presence.update' && f.account_id === 'acc-b' && f.status === 'offline', 'offline');
  assert.equal(offline.devices, 0);
});

test('presence respects the subject’s sharing choice in broadcasts, sync maps and conversation headers', async t => {
  const h = await harness();
  t.after(() => h.close());
  const friends = h.store.friendsOf.bind(h.store);
  const visible = new Set(['acc-a']);
  h.store.friendsOf = async account => (await friends(account)).map(peer => ({
    ...peer, owner_shares_presence: visible.has(account), shares_presence: visible.has(peer.account_id),
  }));
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const hidden = await a.next(f => f.type === 'presence.update' && f.account_id === 'acc-b', 'hidden');
  assert.equal(hidden.status, 'unknown');
  assert.equal(hidden.devices, 0);
  let sequence = 0;
  async function snapshot(client: Client, peer: string, expected: string) {
    const request_id = 'presence-' + ++sequence;
    client.send({ type: 'sync.request', request_id, cursors: [] });
    const sync = await client.next(f => f.type === 'sync.response' && f.request_id === request_id, 'presence snapshot');
    assert.equal(sync.presence[peer], expected);
    assert.equal(sync.friends[0].presence, expected);
    assert.equal(sync.conversations[0].presence, expected);
  }
  await snapshot(a, 'acc-b', 'unknown');
  await snapshot(b, 'acc-a', 'online');
  visible.add('acc-b');
  await h.gateway.broadcastPresence('acc-b');
  await a.next(f => f.type === 'presence.update' && f.status === 'online', 'sharing enabled');
  await snapshot(a, 'acc-b', 'online');
  visible.delete('acc-b');
  await h.gateway.broadcastPresence('acc-b');
  await a.next(f => f !== hidden && f.type === 'presence.update' && f.status === 'unknown' && f.devices === 0, 'sharing disabled');
  await snapshot(a, 'acc-b', 'unknown');
});

test('read position advances unread counts without inventing receipts', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  a.send({
    type: 'message.send', request_id: 'r1', client_msg_id: 'c1', conversation_id: 'conv-1', chat_type: 'cloud',
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text: 'unread' }))).toString('base64'),
  });
  await a.next((f) => f.type === 'message.ack', 'ack');
  const withUnread = await b.next((f) => f.type === 'conversation.update' && f.conversation.unread === 1, 'unread');
  assert.equal(withUnread.conversation.is_friend, true);
  b.send({ type: 'message.read', conversation_id: 'conv-1', seq: 1 });
  const cleared = await b.next((f) => f.type === 'conversation.update' && f.conversation.unread === 0, 'cleared');
  assert.equal(cleared.conversation.last_seq, 1);
});

test('a burst above the frame budget is throttled with a rate_limited error', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  for (let index = 0; index < 30; index++) a.send({ type: 'ping', nonce: 'n' + index });
  const limited = await a.next((f) => f.type === 'error' && f.code === 'rate_limited', 'rate limit');
  assert.equal(limited.code, 'rate_limited');
});

test('single and grouped forwards commit as sealed messages and retry idempotently', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  const sender = h.fixtures.get('dev-a')!;
  const receiver = h.fixtures.get('dev-b')!;
  const sendText = async (id: string, text: string) => {
    a.send({ type: 'message.send', request_id: id, client_msg_id: id, conversation_id: 'conv-1', chat_type: 'cloud',
      ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text }))).toString('base64') });
    return a.next(frame => frame.type === 'message.ack' && frame.client_msg_id === id, id);
  };
  await sendText('one', '第一件');
  await sendText('two', '第二件');
  const forward = (id: string, seqs: number[], mode: 'single' | 'group', clientMsgId = id, includeSource = true) => {
    const payload = { action: 'forward', conversation_id: 'conv-1', source_conversation_id: 'conv-1', seqs, mode,
      include_source: includeSource };
    a.send({
      type: 'message.forward', request_id: id, client_msg_id: clientMsgId, conversation_id: 'conv-1',
      source_conversation_id: 'conv-1', seqs, mode, include_source: includeSource,
      ciphertext: a.seal(sender, Buffer.from(JSON.stringify(payload))).toString('base64'),
    });
    return a.next(frame => frame.request_id === id && (frame.type === 'message.forward.ack' || frame.type === 'error'), id);
  };
  const single = await forward('single', [1, 2], 'single');
  assert.equal(single.type, 'message.forward.ack');
  assert.deepEqual(single.seqs, [3, 4]);
  for (const seq of [3, 4]) {
    const event = await b.next(frame => frame.type === 'message.new' && frame.message.seq === seq, 'forwarded ' + seq);
    const body = JSON.parse(receiver.open(Buffer.from(event.message.ciphertext, 'base64')).toString('utf8'));
    assert.equal(body.forward_source.account_id, 'acc-a');
    assert.equal(body.forward_source.account_username, 'acc-a');
    assert.equal(body.forward_source.conversation_id, 'conv-1');
    assert.equal(body.forward_source.seq, seq - 2);
    assert.equal('reply_to' in body, false);
  }
  const repeated = await forward('single-again', [1, 2], 'single', 'single');
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(repeated.seqs, [3, 4]);
  await sleep(100);
  assert.equal(b.frames.filter(frame => frame.type === 'message.new' && [3, 4].includes(frame.message.seq)).length, 2);
  const unsigned = await forward('single-unsigned', [1], 'single', 'single-unsigned', false);
  assert.equal(unsigned.type, 'message.forward.ack');
  const unsignedEvent = await b.next(frame => frame.type === 'message.new' && frame.message.seq === unsigned.seqs[0], 'unsigned forwarded');
  const unsignedBody = JSON.parse(receiver.open(Buffer.from(unsignedEvent.message.ciphertext, 'base64')).toString('utf8'));
  assert.equal('forward_source' in unsignedBody, false, 'single forwarding can be sent as a normal message without source attribution');

  const grouped = await forward('group', [1, 2], 'group');
  assert.equal(grouped.type, 'message.forward.ack');
  assert.deepEqual(grouped.seqs, [6]);
  const cardEvent = await b.next(frame => frame.type === 'message.new' && frame.message.seq === 6, 'grouped');
  const card = JSON.parse(receiver.open(Buffer.from(cardEvent.message.ciphertext, 'base64')).toString('utf8'));
  assert.equal(card.forward_group.depth, 1);
  assert.equal(card.forward_group.total, 2);
  assert.deepEqual(card.forward_group.preview.map((line: { text: string }) => line.text), ['第一件', '第二件']);
  assert.equal('items' in card.forward_group, false, 'card preview must not preload the message body');
  const groupBody = await h.store.forwardGroup('acc-b', 'conv-1', card.forward_group.group_id);
  assert.equal(groupBody?.items.length, 2);
  assert.equal(groupBody?.items[0]?.text, '第一件');
  assert.equal(groupBody?.items[0]?.account_username, 'acc-a', 'merged record items keep the original sender reference when live');
  assert.equal(groupBody?.items[0]?.source_mode, 'live');
  assert.equal(await h.store.forwardGroup('acc-other', 'conv-1', card.forward_group.group_id), null);
  const repeatedGroup = await forward('group-again', [1, 2], 'group', 'group');
  assert.equal(repeatedGroup.duplicate, true);
  assert.deepEqual(repeatedGroup.seqs, [6]);
  const history = await h.store.history('conv-1', { limit: 20, order: 'descending' });
  assert.equal(history.filter(row => row.seq === 6).length, 1);

  b.send({ type: 'sync.request', bounded: true, request_id: 'subscribe-batch', cursors: [] });
  await b.next(frame => frame.type === 'sync.response', 'batch negotiation');
  const bulk = await forward('bulk', [1, 2], 'single');
  const batch = await b.next(frame => frame.type === 'message.batch', 'batch forward');
  assert.deepEqual(batch.messages.map((m: {seq:number}) => m.seq), bulk.seqs);
  for (const message of batch.messages) {
    const body = JSON.parse(receiver.open(Buffer.from(message.ciphertext, 'base64')).toString('utf8'));
    assert.equal(body.forward_source.seq, message.seq - 6);
  }
  await a.next(frame => frame.type === 'message.new' && frame.message.seq === 8, 'legacy subscriber');

  a.send({ type: 'message.forward', request_id: 'bad', client_msg_id: 'bad', conversation_id: 'conv-1',
    source_conversation_id: 'conv-1', seqs: [1, 2], mode: 'group', include_source: true, ciphertext: 'AAAA' });
  const rejected = await a.next(frame => frame.request_id === 'bad', 'invalid forward envelope');
  assert.equal(rejected.type, 'error');
  assert.equal(rejected.code, 'invalid_frame');
});

test('deleting messages hides them per account, enters trash, and restores only the acting account', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  const b = await Client.open(h.url);
  const b2 = await Client.open(h.url);
  t.after(() => { a.close(); b.close(); b2.close(); });
  await a.auth('token-a', 'dev-a');
  await b.auth('token-b', 'dev-b');
  await b2.auth('token-b', 'dev-b2');
  const sender = h.fixtures.get('dev-a')!;
  for (const [index, text] of ['one', 'two', 'three'].entries()) {
    a.send({ type: 'message.send', request_id: 's' + index, client_msg_id: 'm' + index, conversation_id: 'conv-1',
      chat_type: 'cloud', ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text }))).toString('base64') });
    await a.next(frame => frame.type === 'message.ack' && frame.client_msg_id === 'm' + index, 'send ' + index);
  }
  const historyOf = async (account: string) => (await h.store.history('conv-1', { viewerId: account, afterSeq: 0, limit: 10, order: 'ascending' })).map(row => row.seq);
  const action = (client: Client, device: string, id: string, type: 'delete' | 'restore', seqs: number[]) => {
    const payload = { action: type, conversation_id: 'conv-1', seqs };
    client.send({
      type: type === 'delete' ? 'message.delete' : 'message.restore', request_id: id,
      seqs, conversation_id: 'conv-1',
      ciphertext: client.seal(h.fixtures.get(device)!, Buffer.from(JSON.stringify(payload))).toString('base64'),
    });
    return client.next(frame => frame.request_id === id && (frame.type.endsWith('.ack') || frame.type === 'error'), id);
  };
  const deleted = await action(a, 'dev-a', 'delete-a', 'delete', [1]);
  assert.equal(deleted.type, 'message.delete.ack');
  assert.equal('scope' in deleted, false);
  const event = await a.next(frame => frame.type === 'message.deleted', 'deleted event');
  assert.deepEqual(event.seqs, [1]);
  assert.equal(b.frames.some(frame => frame.type === 'message.deleted'), false, 'peer devices never receive my delete event');
  assert.equal(b2.frames.some(frame => frame.type === 'message.deleted'), false, 'peer devices never receive my delete event');
  assert.deepEqual(await historyOf('acc-a'), [2, 3]);
  assert.deepEqual(await historyOf('acc-b'), [1, 2, 3], 'peer history is unchanged');
  const trashA = await h.store.trash('acc-a', 10);
  assert.deepEqual(trashA.map(entry => entry.message.seq), [1]);
  const trashB = await h.store.trash('acc-b', 10);
  assert.deepEqual(trashB.map(entry => entry.message.seq), [], 'peer trash is unchanged');

  const restoredB = await action(b, 'dev-b', 'restore-b', 'restore', [1]);
  assert.equal(restoredB.type, 'message.restore.ack');
  await b.next(frame => frame.type === 'message.restored', 'restored event');
  assert.deepEqual(await historyOf('acc-b'), [1, 2, 3]);
  assert.deepEqual(await historyOf('acc-a'), [2, 3], 'peer restore never changes my visibility');
  assert.deepEqual((await h.store.trash('acc-a', 10)).map(entry => entry.message.seq), [1]);
  const peerRestoreFrames = b.frames.filter(frame => frame.type === 'message.restored').length;
  const restoredA = await action(a, 'dev-a', 'restore-a', 'restore', [1]);
  assert.equal(restoredA.type, 'message.restore.ack');
  await a.next(frame => frame.type === 'message.restored', 'restored event');
  assert.deepEqual(await historyOf('acc-a'), [1, 2, 3]);
  assert.deepEqual((await h.store.trash('acc-a', 10)).map(entry => entry.message.seq), []);
  assert.equal(b.frames.filter(frame => frame.type === 'message.restored').length, peerRestoreFrames, 'peer devices never receive my restore event');

  a.send({ type: 'message.delete', request_id: 'bad-delete', conversation_id: 'conv-1', seqs: [2], scope: 'both', ciphertext: 'AAAA' });
  assert.equal((await a.next(frame => frame.request_id === 'bad-delete', 'bad delete')).code, 'invalid_frame');
  const forged = { action: 'delete', conversation_id: 'conv-1', seqs: [2], scope: 'both' };
  a.send({ type: 'message.delete', request_id: 'forged-delete', conversation_id: 'conv-1', seqs: [2],
    ciphertext: a.seal(sender, Buffer.from(JSON.stringify(forged))).toString('base64') });
  assert.equal((await a.next(frame => frame.request_id === 'forged-delete', 'forged delete')).code, 'invalid_frame');
  assert.deepEqual(await historyOf('acc-b'), [1, 2, 3], 'forged pair-delete cannot change peer visibility');
});

test('reaction replies and peer projections use separate authenticated envelopes including other devices', async t => {
  const conversation_id='11111111-1111-1111-1111-111111111111';
  const sticker='pack-'+'1'.repeat(64);
  const calls:string[]=[];
  const h=await harness(undefined,async (account,command) => {
    calls.push(account+'/'+command.action);
    assert.equal(command.conversation_id,conversation_id);
    if (command.action==='reaction.set') {
      assert.equal(account,'acc-b');
      assert.equal(command.sticker,sticker);
    }
    return {reactions:[{seq:1,revision:1,mine:account==='acc-b'?1:0,seen:0,groups:[]}],
      changed:command.action==='reaction.set'};
  });
  h.store.addConversation(conversation_id,['acc-a','acc-b']);
  t.after(()=>h.close());
  const clients=await Promise.all(['a','b','b2'].map(async name=>{
    const client=await Client.open(h.url);
    t.after(()=>client.close());
    await client.auth('token-'+name[0],'dev-'+name);
    return client;
  }));
  const sender=clients[1]!;
  const payload={action:'reaction.set',conversation_id,seq:1,previous:0,sticker};
  const ciphertext=sender.seal(h.fixtures.get('dev-b')!,Buffer.from(JSON.stringify(payload))).toString('base64');
  sender.send({type:'message.reaction',request_id:'select',ciphertext});
  const packets=await Promise.all(clients.map(async (client,i)=>{
    const frame=await client.next(f=>f.type==='message.reaction.changed','reaction');
    assert.equal(frame.request_id,i===1?'select':undefined);
    assert.deepEqual(Object.keys(frame.data),['ciphertext']);
    assert.deepEqual(Object.keys(frame).sort(),i===1?['data','request_id','type']:['data','type']);
    const bytes=Buffer.from(frame.data.ciphertext,'base64');
    const value=JSON.parse(h.fixtures.get(['dev-a','dev-b','dev-b2'][i]!)!.open(bytes).toString());
    assert.equal(value.account,i?'acc-b':'acc-a');
    assert.equal(value.reactions[0].mine,i?1:0);
    assert.equal(value.conversation_id,conversation_id);
    return frame.data.ciphertext;
  }));
  assert.equal(new Set(packets).size,3);
  assert.deepEqual(calls,['acc-b/reaction.set','acc-a/reaction.list']);
});

test('sticker changes reach each account device in a separate sealed frame and never reach a chat peer', async t => {
  const h = await harness();
  t.after(() => h.close());
  const [peer, first, second] = await Promise.all([Client.open(h.url), Client.open(h.url), Client.open(h.url)]);
  t.after(() => { peer.close(); first.close(); second.close(); });
  await Promise.all([peer.auth('token-a','dev-a'), first.auth('token-b','dev-b'), second.auth('token-b','dev-b2')]);
  const changed = (frame: {type:string}) => frame.type === 'stickers.changed';
  const verify = async (client:Client, device:string, account:string) => {
    const frame = await client.next(changed,'sticker invalidation for ' + device);
    assert.deepEqual(Object.keys(frame).sort(), ['packet','type']);
    assert.deepEqual(Object.keys(frame.packet), ['ciphertext']);
    const packet = Buffer.from(frame.packet.ciphertext, 'base64');
    assert.deepEqual(JSON.parse(h.fixtures.get(device)!.open(packet).toString()), {type:'stickers.changed',account});
    return packet;
  };
  await h.gateway.refreshStickers('acc-b');
  const packets = await Promise.all([verify(first,'dev-b','acc-b'),verify(second,'dev-b2','acc-b')]);
  assert.notDeepEqual(packets[0],packets[1]);
  // A later frame on the peer's own connection provides a delivery barrier.
  await h.gateway.refreshStickers('acc-a');
  await verify(peer,'dev-a','acc-a');
  for (const client of [peer, first, second]) assert.equal(client.frames.filter(changed).length,1);
});

test('offline sync carries the account deletion snapshot and drops entries after restore', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const a = await Client.open(h.url);
  t.after(() => a.close());
  await a.auth('token-a', 'dev-a');
  const sender = h.fixtures.get('dev-a')!;
  for (const [index, text] of ['keep', 'remove'].entries()) {
    a.send({ type: 'message.send', request_id: 'm' + index, client_msg_id: 'm' + index, conversation_id: 'conv-1',
      chat_type: 'cloud', ciphertext: a.seal(sender, Buffer.from(JSON.stringify({ text }))).toString('base64') });
    await a.next(frame => frame.type === 'message.ack' && frame.client_msg_id === 'm' + index, 'send');
  }
  const offline = await Client.open(h.url);
  t.after(() => offline.close());
  await offline.auth('token-b', 'dev-b2');
  const payload = { action: 'delete', conversation_id: 'conv-1', seqs: [2] };
  offline.send({ type: 'message.delete', request_id: 'delete-offline', conversation_id: 'conv-1', seqs: [2],
    ciphertext: offline.seal(h.fixtures.get('dev-b2')!, Buffer.from(JSON.stringify(payload))).toString('base64') });
  assert.equal((await offline.next(frame => frame.request_id === 'delete-offline', 'delete ack')).type, 'message.delete.ack');

  offline.send({ type: 'sync.request', request_id: 'sync-deleted', cursors: [] });
  const firstSync = await offline.next(frame => frame.type === 'sync.response' && frame.request_id === 'sync-deleted', 'deleted sync');
  assert.deepEqual(firstSync.deleted_messages, [{ conversation_id: 'conv-1', seq: 2, deleted_at: NOW }]);

  const restorePayload = { action: 'restore', conversation_id: 'conv-1', seqs: [2] };
  offline.send({ type: 'message.restore', request_id: 'restore-offline', conversation_id: 'conv-1', seqs: [2],
    ciphertext: offline.seal(h.fixtures.get('dev-b2')!, Buffer.from(JSON.stringify(restorePayload))).toString('base64') });
  assert.equal((await offline.next(frame => frame.request_id === 'restore-offline', 'restore ack')).type, 'message.restore.ack');
  offline.send({ type: 'sync.request', request_id: 'sync-restored', cursors: [] });
  const secondSync = await offline.next(frame => frame.type === 'sync.response' && frame.request_id === 'sync-restored', 'restored sync');
  assert.deepEqual(secondSync.deleted_messages, []);
});

test('admin device events are scoped, contain no device data and recheck authorization', { timeout: 5000 }, async t => {
  const server = createServer();
  const account = '11111111-1111-4111-8111-111111111111';
  let authorized = true;
  let checks = 0;
  const events = adminEvents(server, '/admin/api/v1', async (req, target) => {
    checks++;
    if (!authorized || target !== account || req.headers.origin !== 'https://admin.example') throw new Error('denied');
  });
  t.after(() => { events.close(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'ws://127.0.0.1:' + address.port + '/admin/api/v1/users/' + account + '/devices/events';
  const client = new WebSocket(url, { origin: 'https://admin.example' });
  await once(client, 'open');
  await events.notify('22222222-2222-4222-8222-222222222222');
  assert.equal(checks, 1);
  const message = once(client, 'message');
  await events.notify(account);
  assert.equal(String((await message)[0]), 'changed');
  assert.equal(checks, 2);
  authorized = false;
  const closed = once(client, 'close');
  await events.notify(account);
  assert.equal((await closed)[0], 4403);
  assert.equal(checks, 3);
});
