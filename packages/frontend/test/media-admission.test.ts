import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, mediaReadDelay } from '../src/api.ts';

test('a 429 received when the first preview unmounts still stops the queue', async t => {
  const {api, mediaReadDelay} = await import(new URL('../src/api.ts?unmount', import.meta.url).href);
  let attempts = 0;
  const first = new AbortController();
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    attempts++;
    first.abort();
    await Promise.resolve();
    init.signal!.throwIfAborted();
    return Response.json({ code: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '1' } });
  });
  const device = new Uint8Array(32);
  const cancelled = assert.rejects(api.image('first', 'preview', device, first.signal), { name: 'AbortError' });
  const queued = assert.rejects(api.image('queued', 'preview', device, new AbortController().signal), { status: 429 });
  await Promise.all([cancelled, queued]);
  assert.equal(attempts, 1);
  assert.ok(mediaReadDelay() > 0);
});

test('cancelling the first preview elects only one new ticket before a 429', async t => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    attempts++;
    if (attempts === 1) {
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    }
    return Response.json({ code: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '1' } });
  });
  const device = new Uint8Array(32);
  const first = new AbortController();
  const cancelled = assert.rejects(api.image('first', 'preview', device, first.signal), { name: 'AbortError' });
  const queued = ['second', 'third', 'fourth'].map(id =>
    assert.rejects(api.image(id, 'preview', device, new AbortController().signal), { status: 429 }));
  assert.equal(attempts, 1);
  first.abort();
  await Promise.all([cancelled, ...queued]);
  assert.ok(mediaReadDelay() > 0);
  assert.equal(attempts, 2);
  await assert.rejects(api.image('new', 'preview', device, new AbortController().signal), { status: 429 });
  assert.equal(attempts, 2);
});
