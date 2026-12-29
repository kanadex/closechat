import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROTOCOL_VERSION, parseReaction, parseClientFrame, parseSendMessageBody } from '../../packages/shared/src/protocol.ts';

test('known client frames parse and unknown shapes are refused', () => {
  assert.ok(parseClientFrame({ type: 'ping', nonce: 'n' }));
  assert.ok(parseClientFrame({ type: 'auth', request_id: 'r', token: 't', device_id: 'd', protocol: PROTOCOL_VERSION }));
  assert.equal(parseClientFrame({ type: 'auth', request_id: 'r', token: 't', device_id: 'd', protocol: PROTOCOL_VERSION + 1 }), null);
  assert.equal(parseClientFrame({ type: 'unknown' }), null);
  assert.equal(parseClientFrame(null), null);
});

test('message frames bound the envelope size and chat type', () => {
  const base = { type: 'message.send', request_id: 'r', client_msg_id: 'c', conversation_id: 'v', ciphertext: 'AAAA' };
  assert.ok(parseClientFrame({ ...base, chat_type: 'cloud' }));
  assert.equal(parseClientFrame({ ...base, chat_type: 'e2ee' }), null);
  assert.equal(parseClientFrame({ ...base, chat_type: 'cloud', ciphertext: '' }), null);
  assert.equal(parseClientFrame({ ...base, chat_type: 'cloud', ciphertext: 'A'.repeat(1_048_577) }), null);
});

test('sync cursors are limited and must be non-negative integers', () => {
  assert.ok(parseClientFrame({ type: 'sync.request', request_id: 'r', cursors: [{ conversation_id: 'c', after_seq: 0 }] }));
  assert.equal(parseClientFrame({ type: 'sync.request', request_id: 'r', cursors: [{ conversation_id: 'c', after_seq: -1 }] }), null);
  assert.equal(parseClientFrame({ type: 'sync.request', request_id: 'r', cursors: Array.from({ length: 201 }, () => ({ conversation_id: 'c', after_seq: 1 })) }), null);
});

test('read and acknowledgement frames reject malformed input', () => {
  assert.ok(parseClientFrame({ type: 'message.read', conversation_id: 'c', seq: 3 }));
  assert.equal(parseClientFrame({ type: 'message.read', conversation_id: 'c', seq: 1.5 }), null);
  assert.ok(parseClientFrame({ type: 'sync.ack', message_ids: ['a'] }));
  assert.equal(parseClientFrame({ type: 'sync.ack', message_ids: [] }), null);
});

test('inline media preserves ordered UTF-16 positions and rejects malformed placements', () => {
  const first = '019adbbe-5100-7000-8000-000000000002';
  const second = '019adbbe-5100-7000-8000-000000000003';
  const text = '前😄后';
  const one = { media_id: first, offset: 1 };
  const two = { media_id: second, offset: 3 };
  assert.deepEqual(parseSendMessageBody({ text, inline_media: [one, two] }), { text, inline_media: [one, two] });
  assert.deepEqual(parseSendMessageBody({ text: '', media_id: first }), { text: '', media_id: first });
  for (const inline_media of [[one, one], [two, one], [null], [{ ...one, offset: 2 }], [{ ...one, offset: 9 }], []]) {
    assert.equal(parseSendMessageBody({ text, inline_media }), null);
  }
  assert.equal(parseSendMessageBody({ text, media_id: first, inline_media: [two] }), null);
});
test('reaction packets expose only the request id and bound targets after opening', () => {
  const frame = {type:'message.reaction',request_id:'request',ciphertext:'AAAA'};
  assert.ok(parseClientFrame(frame));
  assert.equal(parseClientFrame({...frame,seq:42}),null);
  assert.equal(parseClientFrame({...frame,ciphertext:'x'.repeat(8193)}),null);
  const conversation_id='12345678-1234-1234-1234-123456789abc';
  const set={conversation_id,action:'reaction.set',seq:42,previous:0,sticker:'pack-'+'a'.repeat(64)};
  assert.deepEqual(parseReaction(set),set);
  assert.ok(parseReaction({...set,sticker:null}));
  for (const bad of [{seq:0},{previous:-1},{sticker:'unknown'},{conversation_id:'x'}]) {
    assert.equal(parseReaction({...set,...bad}),null);
  }
  for (const seqs of [[],[0],[1,1],Array.from({length:51},(_,i)=>i+1)]) {
    assert.equal(parseReaction({conversation_id,action:'reaction.list',seqs}),null);
  }
  for (const seen of [[],[[1,0]],[[1,2],[1,3]],[[1,1.5]],[[1]],[[0,1]]]) {
    assert.equal(parseReaction({conversation_id,action:'reaction.seen',seen}),null);
  }
  assert.ok(parseReaction({conversation_id,action:'reaction.seen',seen:[[1,2]]}));
});
