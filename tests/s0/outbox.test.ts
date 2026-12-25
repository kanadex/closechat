import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateStickerRanges, replyMedia, maskedReply, type ImageAttachment } from '../../packages/shared/src/protocol.ts';
import { composeMedia, createOutbox, nextSendable, prepareDraft, projectStickerPreviews, stickerPreviews, stickerPart, type OutboxView, type QueueCandidate } from '../../packages/frontend/src/outbox.ts';
import { projectMessageContent, restoreMessageContent } from '../../packages/shared/src/projection.ts';
import type { ChatSocket } from '../../packages/frontend/src/socket.ts';

test('inline animations carry UTF-16 fallback ranges through adjacent media and sealed quote snapshots', () => {
  const family = '👩‍👩‍👦';
  const animated = (alt: string): ImageAttachment => ({
    id: alt, kind:'image', presentation:'sticker', mime:'application/x-tgsticker', width:512, height:512, bytes:200,
    lottie:{alt,pack:'smileys-people',item:'face'},
  });
  const attachments: ImageAttachment[] = [animated('😀'),animated(family),
    {id:'photo',kind:'image',width:100,height:80,bytes:40,mime:'image/webp'}];
  const {text,parts,symbols} = composeMedia('你好世界', attachments.map((a,i)=>stickerPart(a,i === 2 ? 4 : 2)));
  assert.equal(text, '你好😀' + family + '世界');
  assert.deepEqual(parts.map(p => p.offset),[2,4,6 + family.length]);
  assert.equal(symbols?.[1]?.alt, family);
  assert.ok(parts.every(p => !('lottie' in p)));
  const inline_media = parts.map(({offset},i) => ({offset,attachment:attachments[i]!}));
  validateStickerRanges(text,inline_media);
  assert.throws(()=>validateStickerRanges('你好😂世界',inline_media),/invalid_attachment/);
  assert.throws(()=>validateStickerRanges(text,[inline_media[0]!,{...inline_media[2]!,offset:3}]),/invalid_attachment/);
  const snapshot = replyMedia({text,inline_media});
  const original = {text, inline_media};
  assert.equal(projectMessageContent(original, true), original);
  const legacy = projectMessageContent(original, false);
  assert.equal(legacy.text, '你好世界');
  assert.deepEqual(legacy.inline_media?.map(row => row.offset), [2,2,4]);
  assert.ok(legacy.inline_media?.every(row => !row.attachment.lottie));
  assert.equal(original.inline_media[1]?.attachment.lottie?.alt, family);
  const identical = {text:'😀😀😀😀',inline_media:[{offset:2,attachment:animated('😀')},
    {offset:4,attachment:{...animated('😀'), id:'other', lottie:{pack:'animals',item:'cat',alt:'😀'}}}]};
  const copy = projectMessageContent(identical, false);
  assert.equal(copy.text, '😀😀');
  assert.deepEqual(restoreMessageContent(legacy), original);
  assert.deepEqual(restoreMessageContent(copy), identical);
  assert.deepEqual(copy.inline_media?.map(row => [row.offset,row.attachment.id]), [[2,'😀'],[2,'other']]);
  assert.equal(projectMessageContent({text:'😀',inline_media:[{offset:0,attachment:animated('😀')}]},false).text, '');
  assert.throws(()=>projectMessageContent({...identical, text:'😀a😀😀'},false), /invalid_attachment/);
  assert.deepEqual(snapshot.covers?.map(x=>x.offset),[2,4]);
  assert.equal(snapshot.reply_media,'image');
  assert.deepEqual(replyMedia({text,inline_media,protected_by:'lock'}),{});
  assert.deepEqual(maskedReply({...snapshot,quote_text:text,reply_to_msg_id:1,sender_account_id:'a'},'lock'),
    {quote_text:'',reply_to_msg_id:1,sender_account_id:'a',protected_by:'lock'});
});

const entry = (id: string, conversationId: string, at: number, extra: Partial<QueueCandidate> = {}): QueueCandidate =>
  ({ id, conversationId, at, ready: true, due: 0, ...extra });

test('one conversation never sends a later row before an earlier one', () => {
  const items = [entry('c3', 'chat-a', 3), entry('c1', 'chat-a', 1), entry('c2', 'chat-a', 2)];
  assert.equal(nextSendable(items, new Set(), 10)?.id, 'c1');
  assert.equal(nextSendable(items, new Set(['chat-a']), 10), undefined);
});

test('a slow upload in one conversation does not block another conversation', () => {
  const items = [entry('media', 'chat-a', 1, { ready: false }), entry('text', 'chat-b', 2)];
  assert.equal(nextSendable(items, new Set(), 10)?.id, 'text');
});

test('failed and backoff entries stay out of the queue until they are due again', () => {
  const items = [entry('failed', 'chat-a', 1, { failed: 'invalid_attachment' }),
    entry('waiting', 'chat-b', 2, { due: 5000 }), entry('ready', 'chat-c', 3)];
  assert.equal(nextSendable(items, new Set(), 1000)?.id, 'ready');
  assert.equal(nextSendable(items, new Set(), 6000)?.id, 'waiting');
});

test('equal timestamps fall back to the stable local id so order is deterministic', () => {
  const items = [entry('b', 'chat-a', 7), entry('a', 'chat-a', 7)];
  assert.equal(nextSendable(items, new Set(), 10)?.id, 'a');
});

test('a queued reply retains its target without duplicating the quoted text or media hint', async t => {
  const queue = createOutbox('reply-account', () => {}, () => undefined);
  t.after(() => queue.close());
  const reply = { reply_to_msg_id: 9, sender_account_id: 'peer', quote_text: 'original private caption', reply_media: 'image' as const };
  await queue.enqueue('reply-id', 'chat', { text: 'my reply', reply, images: [] });
  assert.deepEqual(queue.snapshot()[0]?.content, {
    text: 'my reply', reply_to: { reply_to_msg_id: 9, sender_account_id: 'peer', quote_text: '' },
  });
  assert.equal(reply.quote_text, 'original private caption');
});

test('mixed drafts preserve UTF-16 offsets and keep sticker references out of public snapshots', async t => {
  const queue = createOutbox('mixed-account', () => {}, () => undefined);
  t.after(() => queue.close());
  const secret = 'fixture-private-sticker-id';
  await queue.enqueue('mixed', 'chat', { text: '😸ok', images: [
    { name: '表情', data: new TextEncoder().encode(secret).buffer, width: 8, height: 4, offset: 2, sticker: true },
    { name: 'image.gif', data: new Uint8Array([5, 8]).buffer, width: 1, height: 1, offset: 4 },
  ] });
  assert.equal(JSON.stringify(queue.snapshot()).includes(secret), false);
  const [first, second] = await queue.bytes('mixed');
  assert.ok(first?.sticker);
  assert.equal(new TextDecoder().decode(first.data), secret);
  assert.equal(first.offset, 2);
  assert.equal(second?.sticker, undefined);
  assert.equal(second?.offset, 4);
});

test('a suspended upload owner loses its lease after takeover and the draft survives', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const queue = createOutbox('test-account', () => {}, () => undefined);
  t.after(() => queue.close());
  await queue.enqueue('message', 'chat', { text: 'draft', images: [
    { name: 'image.png', data: new Uint8Array([5, 8]).buffer, width: 1, height: 1, offset: 0 },
  ] });
  assert.equal(queue.claim('message', 'tab-a'), true);
  now += 14000;
  queue.renewClaim('message');
  now += 2000;
  assert.equal(queue.claim('message', 'tab-b'), false);
  now += 14000;
  assert.equal(queue.claim('message', 'tab-b'), true);
  assert.equal(queue.holds('message', 'tab-a'), false);
  assert.equal(queue.holds('message', 'tab-b'), true);
  assert.equal(queue.snapshot()[0]?.content.text, 'draft');
  assert.equal(queue.snapshot()[0]?.status, 'uploading');
  queue.releaseClaim('message');
  assert.equal(queue.claim('message', 'tab-c'), true);
});

test('two identical symbols in a legacy pending view keep different packs and skip a literal emoji', () => {
  const items = ['spring','autumn'].map((pack,index):ImageAttachment=>({
    id:'pack-'+String(index).repeat(64),kind:'image',presentation:'sticker',width:512,height:512,bytes:10,
    mime:'application/x-tgsticker',lottie:{pack,item:'smile',alt:'😀'},
  }));
  const draft = prepareDraft({text:'😀好',images:items.map(item=>stickerPart(item,2))});
  const pending:OutboxView = {id:'test',conversationId:'chat',at:0,status:'uploading',stage:'upload',files:[],
    content:{text:draft.text,inline_media:draft.images.map(({offset},i)=>({offset,attachment:{
      id:'pending:'+i,kind:'image',mime:'image/webp',width:512,height:512,bytes:10,
    }}))}};
  const view = projectStickerPreviews(pending,stickerPreviews(draft));
  assert.equal(view.content.text,'😀😀😀好');
  assert.deepEqual(view.stickerSources,items.map(item=>item.id));
  assert.deepEqual(view.content.inline_media?.map(({offset,attachment})=>[offset,attachment.lottie?.pack]),[[2,'spring'],[4,'autumn']]);
  assert.equal(pending.content.inline_media![0]!.attachment.lottie,undefined);
});

test('a single animation sends its UTF-16 range and retry replaces a rejected staging ID', async t => {
  const sent: unknown[] = [];
  const queue = createOutbox('animation-account', () => {}, () => ({
    hasSynced: true, sendMessage(_:string,body:unknown) { sent.push(body); },
  } as unknown as ChatSocket));
  t.after(()=>queue.close());
  const sticker: ImageAttachment = {id:'pack-' + 'a'.repeat(64), kind:'image', presentation:'sticker',
    mime:'application/x-tgsticker', width:512, height:512, bytes:123, lottie:{pack:'faces',item:'sweat',alt:'😅'}};
  const input = {text:'',images:[stickerPart(sticker,0)]};
  const placed = [{attachment:sticker,offset:0}];
  // The previous owner forwarded the tab's text unchanged, which rejected an empty direct send.
  assert.throws(()=>validateStickerRanges(input.text,placed),/invalid_attachment/);
  const draft = prepareDraft(input);
  validateStickerRanges(draft.text,placed);
  assert.deepEqual(prepareDraft(structuredClone(draft)),draft);
  await queue.enqueue('face','chat',draft);
  const tick = () => new Promise(resolve=>setTimeout(resolve,0));
  await queue.markUploaded('face',0,{...sticker,id:'expired'});
  await tick();
  queue.frame({type:'error',code:'invalid_attachment',request_id:'face',message:'expired'});
  await tick();
  const failed = queue.snapshot()[0]!;
  assert.equal(failed.status,'failed');
  assert.equal(failed.stickerSources?.[0],sticker.id);
  assert.equal(failed.content.inline_media![0]!.attachment.id,'expired');
  await queue.retry('face');
  assert.equal(new TextDecoder().decode((await queue.bytes('face'))[0]?.data),sticker.id);
  await queue.markUploaded('face',0,{...sticker,id:'renewed'});
  await tick();
  assert.deepEqual(sent,['expired','renewed'].map(media_id=>({text:'😅',inline_media:[{media_id,offset:0}]})));
});

test('direct sticker sends queue before materialization and only send the resulting media id', async t => {
  const sent: Array<{ conversationId: string; body: unknown; clientMsgId: string }> = [];
  let published: OutboxView[] = [];
  const socket = { hasSynced: true, sendMessage(conversationId: string, body: unknown, clientMsgId: string) {
    sent.push({ conversationId, body, clientMsgId });
    return clientMsgId;
  } } as unknown as ChatSocket;
  const queue = createOutbox('sticker-account', items => { published = items; }, () => socket);
  t.after(() => queue.close());
  const part = stickerPart({ id: 'private-sticker', kind: 'image', width: 120, height: 90, bytes: 50, mime: 'image/webp' }, 0);
  await queue.enqueue('sticker-entry', 'chat', { text: '', images: [part] });
  assert.equal(published[0]?.status, 'uploading');
  assert.equal(published[0]?.content.inline_media?.[0]?.attachment.presentation, 'sticker');
  assert.equal(JSON.stringify(published).includes('private-sticker'), false);
  assert.equal(sent.length, 0);
  const [pending] = await queue.bytes('sticker-entry');
  assert.ok(pending?.sticker);
  assert.equal(new TextDecoder().decode(pending.data), 'private-sticker');
  await queue.markUploaded('sticker-entry', 0, {
    id: 'media-1', kind: 'image', presentation: 'sticker', width: 120, height: 90, bytes: 50, mime: 'image/webp',
  });
  assert.equal(published[0]?.status, 'sending');
  assert.deepEqual(await queue.bytes('sticker-entry'), []);
  assert.deepEqual(published[0]?.files, [{ name: '表情', size: part.data.byteLength, progress: 1, uploaded: true }]);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.conversationId, 'chat');
  assert.deepEqual(sent[0]?.body, { text: '', media_id: 'media-1' });
});
