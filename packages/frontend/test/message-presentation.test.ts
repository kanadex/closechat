import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBareImageMessage } from '../src/pages/message-presentation.ts';

const image = { id: 'image-1', kind: 'image' as const, width: 120, height: 80, bytes: 2000, mime: 'image/webp' as const };

test('only a lone image with no text and no quote renders without a bubble', () => {
  assert.equal(isBareImageMessage({ text: '', inline_media: [{ offset: 0, attachment: image }] }), true);
  assert.equal(isBareImageMessage({ text: '', attachment: image }), true);
  assert.equal(isBareImageMessage({ text: '配文', inline_media: [{ offset: 0, attachment: image }] }), false);
  assert.equal(isBareImageMessage({ text: ' ', attachment: image }), false);
  assert.equal(isBareImageMessage({
    text: '',
    inline_media: [{ offset: 0, attachment: image }, { offset: 0, attachment: { ...image, id: 'image-2' } }],
  }), false);
  assert.equal(isBareImageMessage({
    text: '',
    attachment: image,
    reply_to: { reply_to_msg_id: 3, quote_text: '原消息', sender_account_id: 'peer' },
  }), false);
  assert.equal(isBareImageMessage({ text: '只有文字' }), false);
  assert.equal(isBareImageMessage({ text: '' }), false);
});
