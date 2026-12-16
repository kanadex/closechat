import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bubbleMenuOffset, isBareImageMessage } from '../src/pages/message-presentation.ts';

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
test('menu placement leaves short bubbles intact and uses a local offset only for tall bubbles', () => {
  const view = { top: 70, bottom: 570 };
  assert.equal(bubbleMenuOffset({ top: 500, bottom: 620 }, view, 550), undefined);
  assert.equal(bubbleMenuOffset({ top: 80, bottom: 355 }, view, 110), undefined);
  assert.equal(bubbleMenuOffset({ top: 80, bottom: 356 }, view, 110), 30);
  const tall = { top: -1100, bottom: 1210 };
  assert.equal(bubbleMenuOffset(tall, view, 171.25), 1271.25);
  assert.equal(bubbleMenuOffset(tall, view, 900), 1670);
  assert.equal(bubbleMenuOffset(tall, view), 1420);
  assert.equal(bubbleMenuOffset({ top: 120, bottom: 401 }, { top: 0, bottom: 900 }, 164), 44);
  assert.equal(bubbleMenuOffset({ top: 800, bottom: 1400 }, view, 500), undefined);
  assert.equal(bubbleMenuOffset(tall, { top: 10, bottom: 10 }, 10), undefined);
});
