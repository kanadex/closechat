import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { mediaRuntime } from '../../packages/api-server/src/env-command.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { updateLibrary } from '../../packages/api-server/src/media/sticker-packs.ts';
import { packZip } from '../../packages/shared/src/stored-zip.ts';
import { validateAnimation, openPack, hash, packLimits } from '../../packages/api-server/src/media/sticker-archive.ts';
import { gzipSync } from 'node:zlib';
import { MAX_STICKER_PACKS, parsePackRequests, type StickerDownloadTicket } from '../../packages/shared/src/protocol.ts';
import { CLOUD_QUOTA, planRelease } from '../../packages/api-server/src/media/cloud.ts';

test('cloud quota: same bytes once per sender, even across a multi-image retry', () => {
  const a = { fingerprint: 'a', bytes: CLOUD_QUOTA };
  const b = { fingerprint: 'b', bytes: 1 };
  assert.equal(planRelease([], [a, a], false).growth, CLOUD_QUOTA);
  assert.equal(planRelease([a], [a], false).growth, 0);
  assert.throws(() => planRelease([a], [b], false), /quota_exceeded/);
  assert.throws(() => planRelease([a], [a, b], true), /quota_exceeded/);
  assert.deepEqual(planRelease([a], [b], true).release, [a.fingerprint]);
});

test('cloud quota: all bounded combinations protect requested groups and evict the shortest eligible prefix', () => {
  const groups = [2, 5, 3].map((bytes, index) => ({ bytes, fingerprint: String(index) }));
  for (let mask = 0; mask < 8; mask++) {
    const protectedItems = groups.filter((_, i) => mask & (1 << i));
    const eligible = groups.filter(item => !protectedItems.includes(item));
    for (let size = 1; size <= 12; size++) {
      for (let limit = 1; limit <= 22; limit++) {
        const newItem = { fingerprint: 'new', bytes: size };
        const batch = [...protectedItems, newItem, newItem];
        const needed = 10 + size - limit;
        const available = eligible.reduce((sum, item) => sum + item.bytes, 0);
        if (needed > available) {
          assert.throws(() => planRelease(groups, batch, true, limit), /quota_exceeded/);
          continue;
        }
        const result = planRelease(groups, batch, true, limit);
        assert.equal(result.growth, size);
        const removed = eligible.slice(0, result.release.length);
        assert.deepEqual(result.release, removed.map(item => item.fingerprint));
        const freed = removed.reduce((sum, item) => sum + item.bytes, 0);
        assert.ok(freed >= needed);
        if (removed.length) assert.ok(freed - removed.at(-1)!.bytes < needed);
      }
    }
  }
});

test('cloud quota: legacy overage preserves reads and repeats; evict only unprotected oldest groups', () => {
  const groups = ['old', 'recent', 'newest'].map(fingerprint => ({ fingerprint, bytes: 4 }));
  assert.equal(planRelease(groups, [groups[0]!], false, 10).used, 12);
  const extra = { fingerprint: 'new', bytes: 2 };
  assert.deepEqual(planRelease(groups, [groups[0]!, extra], true, 10).release, ['recent']);
  assert.deepEqual(planRelease(groups, [{ ...extra, bytes: 3 }], true, 10).release, ['old', 'recent']);
  assert.throws(() => planRelease(groups, [{ ...extra, bytes: 11 }], true, 10), /quota_exceeded/);
});
import { deliverOnPublicBase, LocalMediaStore, MediaStorage, S3MediaStore, type MediaStore } from '../../packages/api-server/src/media/storage.ts';

import { decodePlaintext, encodePlaintext, openMessage, sealMessage } from '../../packages/shared/src/crypto.ts';
import { encryptImageVariant, prepareInOrder, uploadImageVariants } from '../../packages/frontend/src/image-upload.ts';
import { api, ApiError } from '../../packages/frontend/src/api.ts';
import { imageSelectionError, MAX_GIF_AUTO_BYTES, normalizeGif } from '../../packages/shared/src/protocol.ts';
import { gifCacheTag, mediaCacheTag, verifyImageVariant } from '../../packages/api-server/src/media/images.ts';
import { EP } from '../../packages/shared/src/endpoints.ts';

const key = 'media/2026-12/42/019adbbe-5100-7000-8000-000000000042/original.enc';
const previewKey = key.replace('original', 'preview');
const bytes = Buffer.from('encrypted bytes');
const digest = createHash('sha256').update(bytes).digest('hex');
const s3 = { endpoint: 'https://storage.example.org', region: 'test-region', forcePathStyle: true,
  accessKeyId: 'fixture', secretAccessKey: 'fixture-only' };

test('only sticker previews yield a bounded 24 by 24 alpha silhouette in row order', async () => {
  const shape = Buffer.from('UklGRiQAAABXRUJQVlA4TBcAAAAvF8AFEA8QEfMfQiBASHduQEBE/yOcAAA=', 'base64');
  const solid = Buffer.from('UklGRhoAAABXRUJQVlA4TA4AAAAvF8AFAAcQEf0PRET/Aw==', 'base64');
  const empty = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvF8AFEAcQERGIiP4HAA==', 'base64');
  const item = { kind: 'image', id: 'sample', mime: 'image/webp', bytes: shape.length, width: 24, height: 24 } as const;
  const mask = await verifyImageVariant(shape, item, 'preview', true);
  assert.deepEqual(mask, Buffer.from('ff0001'.repeat(24), 'hex'));
  assert.equal(await verifyImageVariant(shape, item, 'preview'), undefined);
  assert.equal(await verifyImageVariant(shape, item, 'original', true), undefined);
  assert.equal(await verifyImageVariant(solid, item, 'preview', true), undefined);
  assert.equal(await verifyImageVariant(empty, item, 'preview', true), undefined);
  await assert.rejects(verifyImageVariant(shape.subarray(0, 20), item, 'preview', true), /invalid_image/);
});

const gifHead = Buffer.from('47494638396101000100800000000000ffffff', 'hex');
const gifLoop = Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex');
const dark = Buffer.from('21f90404080000002c0000000001000100000202440100', 'hex');
const light = Buffer.from('21f90404100000002c00000000010001000002024c0100', 'hex');
const tail = Buffer.from([0x3b]);
const animation = Buffer.concat([gifHead, gifLoop, dark, light, tail]);

test('GIF preserves both frames and loop timing while dropping metadata and rejecting invalid variants', async () => {
  const comment = Buffer.from('21fe0361626300', 'hex');
  const input = Buffer.concat([gifHead, comment, gifLoop, dark, light, tail]);
  const clean = normalizeGif(input);
  assert.deepEqual(Buffer.from(clean.data), animation);
  assert.equal(clean.frames, 2);
  const attachment = { id: 'gif', kind: 'image', mime: 'image/gif', width: 1, height: 1, bytes: animation.length } as const;
  await verifyImageVariant(animation, attachment, 'original');
  await assert.rejects(verifyImageVariant(animation, attachment, 'preview'), /invalid_image/);
  await assert.rejects(verifyImageVariant(animation, { ...attachment, width: 2 }, 'original'), /invalid_image/);
  await assert.rejects(verifyImageVariant(animation, { ...attachment, mime: 'image/webp' }, 'original'), /invalid_image/);
  await assert.rejects(verifyImageVariant(input, { ...attachment, bytes: input.length }, 'original'), /invalid_image/);
  const single = Buffer.concat([gifHead, light, tail]);
  assert.equal(normalizeGif(single).frames, 1);
  await assert.rejects(verifyImageVariant(single, { ...attachment, bytes: single.length }, 'original'), /invalid_image/);
});

test('GIF parser refuses truncated blocks, excess frames, impossible rectangles and compositing overflow', () => {
  for (let i = 0; i < animation.length; i++) assert.throws(() => normalizeGif(animation.subarray(0, i)));
  const outside = Buffer.from(dark);
  outside[9] = 2;
  const large = Buffer.from(gifHead);
  large.writeUInt16LE(2000, 6);
  large.writeUInt16LE(2000, 8);
  for (const gif of [Buffer.concat([animation, tail]), Buffer.concat([gifHead, outside, tail]),
    Buffer.concat([gifHead, ...Array(301).fill(dark), tail]), Buffer.concat([large, ...Array(13).fill(dark), tail]),
    Buffer.concat([gifHead, gifLoop, gifLoop, light, tail])]) assert.throws(() => normalizeGif(gif), /invalid_image/);
  const file = new Blob([animation], { type: 'image/gif' });
  assert.equal(imageSelectionError([file], 1), '');
  assert.ok(imageSelectionError([file, new Blob(['x'], { type: 'text/plain' })], 2));
  assert.ok(imageSelectionError([file, file], 1));
  assert.ok(imageSelectionError([new Blob([], { type: 'image/gif' })], 1));
  assert.equal(MAX_GIF_AUTO_BYTES, 1572864);
});

test('TGS and its separately sealed cover match across references only on the same device and variant', () => {
  const attachment = {kind:'image',id:'pack-source',mime:'application/x-tgsticker',width:512,height:512,bytes:1024} as const;
  const variant = {size:1053,sha256:'a'.repeat(64)};
  const pack = {attachment,variants:{original:variant,preview:variant},digest,previewDigest:digest};
  const message = {...pack,attachment:{...attachment,id:'message'},previewDigest:'d'.repeat(64)};
  const tag = mediaCacheTag('one','original',pack);
  assert.notDeepEqual(tag,{});
  assert.deepEqual(mediaCacheTag('one','original',message),tag);
  assert.notDeepEqual(mediaCacheTag('two','original',message),tag);
  assert.notDeepEqual(mediaCacheTag('one','preview',pack),tag);
  assert.notDeepEqual(mediaCacheTag('one','preview',message),mediaCacheTag('one','preview',pack));
});

test('GIF originals carry a device-scoped match independently of the download threshold', () => {
  const attachment = {kind:'image',id:'first',mime:'image/gif',width:960,height:960,bytes:MAX_GIF_AUTO_BYTES+1} as const;
  const variant = {size:attachment.bytes+29,sha256:'a'.repeat(64)};
  const descriptor = {attachment,variants:{original:variant,preview:variant},digest};
  const tag = gifCacheTag('one','original',descriptor);
  assert.match(tag.gif_tag!,/^[a-f0-9]{64}$/);
  assert.notEqual(tag.gif_tag,digest);
  assert.deepEqual(gifCacheTag('one','original',{...descriptor,attachment:{...attachment,id:'second',presentation:'sticker'},
    variants:{...descriptor.variants,original:{...variant,sha256:'b'.repeat(64)}}}),tag);
  assert.notDeepEqual(gifCacheTag('two','original',descriptor),tag);
  assert.notDeepEqual(gifCacheTag('one','original',{...descriptor,digest:'0'.repeat(64)}),tag);
  assert.deepEqual(gifCacheTag('one','preview',descriptor),{});
  assert.deepEqual(gifCacheTag('one','original',{...descriptor,attachment:{...attachment,bytes:MAX_GIF_AUTO_BYTES}}),tag);
  assert.deepEqual(gifCacheTag('one','original',{...descriptor,attachment:{...attachment,mime:'image/webp'}}),{});
  assert.deepEqual(gifCacheTag('one','original',{attachment,variants:descriptor.variants}),{});
});

test('GIF cache probe never fetches an object on miss and explicit download yields a GIF Blob', async t => {
  const device = Buffer.alloc(256, 7);
  const fileKey = Buffer.alloc(32, 8).toString('base64');
  const { envelope, sha256 } = await encryptImageVariant(fileKey, key, Uint8Array.from(animation).buffer);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/ticket')) {
      const ticket = { media_id: 'test', variant: 'original', key: fileKey, object_key: key,
        mime: 'image/gif', size: envelope.size, sha256, direct_url: null };
      const ciphertext = sealMessage(device, encodePlaintext({ salt: 0n, sessionId: 0n, msgId: 0n, seqNo: 0, timestamp: 0 },
        Buffer.from(JSON.stringify(ticket))), 'server-to-client').toString('base64');
      return Response.json({ data: { ciphertext } });
    }
    requests++;
    return new Response(envelope, { headers: { 'content-type': 'application/octet-stream' } });
  });
  const load = (probe: boolean) => api.image('test', 'original', device, new AbortController().signal, undefined, undefined, probe);
  await assert.rejects(load(true), /media_cache_miss/);
  assert.equal(requests, 0);
  const result = await load(false);
  assert.equal(result.type, 'image/gif');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), animation);
  assert.equal(requests, 1);
});

test('image initialization sends both ciphertext sizes under variants', async t => {
  const sizes = { original: { size: 1200 }, preview: { size: 350 } };
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: {} }, { status: 201 }));
  await api.initImage('fixture-conversation', { width: 120, height: 90, ...sizes });
  assert.equal(request.mock.callCount(), 1);
  const [url, init] = request.mock.calls[0]!.arguments as unknown as [string, RequestInit];
  assert.match(url, /\/media\/uploads\/fixture-conversation\/init$/u);
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(String(init.body)), { width: 120, height: 90, variants: sizes, multipart: true });
});

test('signed delivery swaps only the public host and bucket prefix', () => {
  const signed = 'https://storage.example.org/fixture-bucket/media/2026-12/42/id/original.enc?X-Amz-Signature=abc';
  assert.equal(deliverOnPublicBase(signed, 'https://cdn.example.org', 'fixture-bucket'),
    'https://cdn.example.org/media/2026-12/42/id/original.enc?X-Amz-Signature=abc');
  assert.equal(deliverOnPublicBase(signed, 'https://edge.example.com/fixture-bucket', 'fixture-bucket'),
    'https://edge.example.com/fixture-bucket/media/2026-12/42/id/original.enc?X-Amz-Signature=abc');
  assert.equal(deliverOnPublicBase(signed, '', 'fixture-bucket'), signed);
  assert.equal(deliverOnPublicBase(signed, 'https://storage.example.org', 'fixture-bucket'), signed);
  assert.equal(deliverOnPublicBase(signed, 'ftp://cdn.example.org', 'fixture-bucket'), signed);
});

test('presigned PUT signs the source endpoint and delivers the custom domain', async () => {
  const store = new S3MediaStore({ ...s3, bucket: 'fixture-bucket', baseUrl: '', accessUrl: 'https://cdn.example.org' });
  const url = new URL(await store.presignPut(key, 128));
  assert.equal(url.origin, 'https://cdn.example.org');
  assert.equal(url.pathname.startsWith('/fixture-bucket/'), false);
  assert.equal(url.searchParams.get('X-Amz-Signature')?.length, 64);
  const pathStore = new S3MediaStore({ ...s3, bucket: 'fixture-bucket', baseUrl: 'https://edge.example.com/fixture-bucket', accessUrl: '' });
  assert.equal(new URL(await pathStore.presignPut(key, 128)).pathname.startsWith('/fixture-bucket/media/'), true);
});

test('download signing preserves private object scope and a 60-second lifetime', async () => {
  const store = new S3MediaStore({ ...s3, bucket: 'fixture-bucket', baseUrl: 'https://backup.example.com', accessUrl: 'https://edge.example.com' });
  const signed = new URL(await store.presignGet(key));
  assert.equal(signed.origin, 'https://edge.example.com');
  assert.equal(signed.pathname, '/' + key);
  assert.equal(signed.searchParams.get('X-Amz-Expires'), '60');
  assert.equal(signed.searchParams.get('response-cache-control'), 'private, no-store');
  assert.equal(signed.searchParams.get('response-content-type'), 'application/octet-stream');
  assert.match(signed.searchParams.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);
});

test('multipart uploads run in parallel and retry only the failed slice', async t => {
  const calls: Array<[string, string]> = [];
  let inFlight = 0;
  let peak = 0;
  const origin = 'https://s3.invalid';
  t.mock.method(api, 'putImageBytes', async (url: string, body: Blob) => {
    peak = Math.max(peak, ++inFlight);
    try {
      calls.push([url, await body.text()]);
      if (url.endsWith('/part-2') && calls.filter(([value]) => value === url).length === 1) {
        throw new ApiError('image_upload_failed', 503, 'fixture retry');
      }
    } finally { inFlight--; }
  });
  await uploadImageVariants({ media_id: 'fixture', key: '', key_prefix: '', mode: 's3', uploads: {
    original: { size: 5, parts: [{ number: 1, size: 3, url: origin + '/part-1' }, { number: 2, size: 2, url: origin + '/part-2' }] },
    preview: { size: 1, url: origin + '/preview' },
  } }, { original: new Blob(['abcde']), preview: new Blob(['p']) });
  assert.equal(peak, 3);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/part-1')), [[origin + '/part-1', 'abc']]);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/part-2')), [[origin + '/part-2', 'de'], [origin + '/part-2', 'de']]);
  assert.deepEqual(calls.filter(([url]) => url.endsWith('/preview')), [[origin + '/preview', 'p']]);
});

test('device-sealed ticket decrypts S3 and relay ciphertext, rejecting tampered bytes', async t => {
  const device = Buffer.alloc(256, 7);
  const fileKey = Buffer.alloc(32, 8).toString('base64');
  const plain = new TextEncoder().encode('fixture image');
  const { envelope, sha256 } = await encryptImageVariant(fileKey, key, plain.buffer);
  const direct = 'https://s3.invalid/object';
  const id = 'fixture-id';
  const ticket = { media_id: id, variant: 'original', key: fileKey, object_key: key, size: envelope.size, sha256, direct_url: direct };
  const ciphertext = sealMessage(device, encodePlaintext({ salt: 0n, sessionId: 0n, msgId: 0n, seqNo: 0, timestamp: 0 }, Buffer.from(JSON.stringify(ticket))), 'server-to-client').toString('base64');
  let relay = 0;
  let blocked = false;
  let corrupt = false;
  const response = (body: Blob) => new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/ticket')) return Response.json({ data: { ciphertext } });
    if (url === direct) {
      assert.equal(init?.credentials, 'omit');
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      if (blocked) throw new TypeError('fixture CORS failure');
      return response(envelope);
    }
    relay++;
    return response(corrupt ? new Blob([new Uint8Array(envelope.size)]) : envelope);
  });
  const load = () => api.image(id, 'original', device, new AbortController().signal);
  assert.equal(await (await load()).text(), 'fixture image');
  assert.equal(relay, 0);
  blocked = true;
  assert.equal(await (await load()).text(), 'fixture image');
  assert.equal(relay, 1);
  corrupt = true;
  await assert.rejects(load, /invalid_image_envelope/);
});

function remote(id: string) {
  const objects = new Map<string, Buffer>();
  const control = { unavailable: false, failPreview: false, reads: 0, writes: 0 };
  const store: MediaStore = {
    id,
    async probe() { if (control.unavailable) throw new Error('offline'); },
    async put(objectKey, body) {
      control.writes++;
      if (control.unavailable || (control.failPreview && objectKey === previewKey)) throw new Error('offline');
      objects.set(objectKey, body);
    },
    async get(objectKey) { control.reads++; return objects.get(objectKey) ?? null; },
    async delete(objectKey) { objects.delete(objectKey); },
  };
  return { store, control, objects };
}

test('immutable origins coalesce cold reads and repair a lost replica without changing the advertised envelope', async () => {
  const primary = remote('primary');
  const local = remote('local');
  const storage = new MediaStorage(local.store,primary.store);
  let sealed = 0;
  const object = 'packs/' + '1'.repeat(64) + '/original.enc';
  const encrypted = Buffer.alloc(60, 42);
  const source = {key:object, size:encrypted.length, seal:()=>{ sealed++; return encrypted; },
    verify:(candidate:Buffer)=>candidate.equals(encrypted)};
  const load = () => storage.origin(source, 'read');
  const ticket = () => storage.origin(source, 'ticket');
  const initial = await Promise.all(Array.from({length:50},ticket));
  const digest = hash(encrypted);
  for (const result of initial) assert.deepEqual(result,{backend:'primary',bytes:encrypted,sha256:digest});
  assert.equal((await ticket()).sha256,digest);
  assert.equal(primary.control.writes,1);
  assert.equal(primary.control.reads,1);
  assert.equal(local.control.reads,0);
  primary.objects.clear();
  const repair = await Promise.all([load(),load(),ticket()]);
  assert.ok(repair.every(item=>item.sha256===digest));
  assert.equal(primary.control.writes,2);
  assert.equal(sealed,1);
  primary.objects.clear();
  primary.control.unavailable = true;
  assert.equal((await load()).backend,'local');
  assert.equal(local.control.writes,1);
  primary.control.unavailable = false;
  const winner = Buffer.from(encrypted);
  primary.store.put = async key => {
    primary.objects.set(key,winner);
    throw Error('precondition_failed');
  };
  assert.equal((await ticket()).bytes,winner);
  const restarted = new MediaStorage(local.store, primary.store);
  assert.equal((await restarted.origin(source,'ticket')).bytes,winner);
  assert.equal(sealed,1);
  await restarted.close();
  primary.objects.set(object, Buffer.alloc(60,13));
  assert.equal((await load()).backend,'local');
  assert.equal(primary.objects.get(object)![0],13,'never overwrite an unverified object');
  local.objects.set(object,Buffer.alloc(60,0));
  await assert.rejects(load(),/invalid_origin_object/);
  await assert.rejects(storage.origin({...source,key},'ticket'),/invalid_media_origin/);
  await storage.close();
});

test('origin work stays bounded across different keys and failed fills do not poison a later read', async () => {
  const local = remote('local');
  const storage = new MediaStorage(local.store);
  const get = local.store.get;
  let active = 0, peak = 0;
  local.store.get = async (key,size)=>{
    active++;
    peak = Math.max(active,peak);
    await new Promise(resolve=>setImmediate(resolve));
    active--;
    return get(key,size);
  };
  const inputs = Array.from({length:48},(_,i)=>({
    key:'packs/'+hash(String(i))+'/preview.enc',size:100,
    seal:()=>Buffer.alloc(100,i),verify:(candidate:Buffer)=>candidate.equals(Buffer.alloc(100,i)),
  }));
  local.control.unavailable = true;
  await assert.rejects(storage.origin(inputs[0]!,'ticket'),/offline/);
  local.control.unavailable = false;
  const results = await Promise.all(inputs.map(item=>storage.origin(item,'ticket')));
  assert.ok(peak>1 && peak<=8);
  assert.equal(local.objects.size,inputs.length);
  for(const [i,result] of results.entries()) assert.equal(result.bytes[0],i);
  await storage.close();
});

test('identical outbox parts wait for readiness but obtain independent attachment IDs even after a failed upload', async () => {
  const order: number[] = [];
  const controller = new AbortController();
  const send = (id: number, identity = 'image/hash', signal?: AbortSignal) => prepareInOrder(identity, signal, async () => {
    order.push(id);
    await new Promise(resolve=>setImmediate(resolve));
    if (id===1) throw new Error('failed first');
    order.push(-id);
    return id;
  });
  const batch = [send(1), send(2), send(3, 'image/hash', controller.signal), send(4), send(5,'sticker/id')];
  controller.abort();
  const result = await Promise.allSettled(batch);
  assert.deepEqual(result.map(r=>r.status==='fulfilled' ? r.value : r.reason.name), ['Error',2,'AbortError',4,5]);
  assert.ok(order.indexOf(5)<order.indexOf(2));
  assert.deepEqual(order.filter(id=>Math.abs(id)!==5), [1,2,-2,4,-4]);
});

test('image and sticker reuse coalesce cold checks, expire without sliding and invalidate stale bucket evidence', async t => {
  const bucket = remote('primary');
  const other = remote('rotated');
  const storage = new MediaStorage(new LocalMediaStore(tmpdir()), bucket.store, [other.store]);
  const prefix = key.slice(0, key.lastIndexOf('/'));
  const info = { size: bytes.length, sha256: digest };
  const pair = { original: info, preview: info };
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  const reuse = () => storage.verifyForReuse(bucket.store.id, prefix, pair);
  await storage.put([{ key, bytes }, { key:previewKey, bytes }]);
  assert.ok((await Promise.all(Array.from({ length:20 }, reuse))).every(Boolean));
  time = 59_999;
  for (let i=0; i<80; i++) assert.ok(await reuse());
  assert.equal(bucket.control.reads, 2);
  assert.equal(bucket.control.writes, 2);
  assert.equal(await storage.verifyForReuse(other.store.id, prefix, pair), false);
  assert.equal(other.control.reads, 1);
  time++;
  assert.ok(await reuse());
  assert.equal(bucket.control.reads, 4);
  assert.equal(await storage.verifyForReuse(bucket.store.id, prefix, { ...pair, original:{ ...info, sha256:'0'.repeat(64) } }), false);
  assert.ok(await reuse());
  bucket.objects.delete(key);
  assert.equal(await storage.verifyLocation(bucket.store.id, prefix, pair), false, 'compaction must check fresh bytes');
  assert.equal(await reuse(), false);
  bucket.objects.set(key, bytes);
  assert.ok(await reuse(), 'failure is not cached');
  bucket.objects.delete(previewKey);
  assert.equal(await storage.get(bucket.store.id, previewKey, bytes.length, digest), null);
  assert.equal(await reuse(), false, 'observed missing object invalidates the recent pair');
  bucket.objects.set(previewKey, bytes);
  assert.ok(await reuse());
  await storage.discard(bucket.store.id, [key]);
  assert.equal(await reuse(), false, 'discard invalidates a successful check');
  await storage.close();
});

test('only capable clients get multipart tickets and an incomplete plan aborts its sessions', async (t) => {
  const bucket = remote('fixture-s3').store;
  const calls: string[] = [];
  let failPreview = false;
  bucket.presignPut = async objectKey => {
    calls.push('put:' + objectKey);
    if (failPreview && objectKey === previewKey) throw new Error('fixture signing failure');
    return 'https://s3.invalid/single';
  };
  bucket.startMultipart = async objectKey => {
    calls.push('start:' + objectKey);
    return { uploadId: 'fixture-upload', parts: [] };
  };
  bucket.abortMultipart = async (objectKey, uploadId) => { calls.push('abort:' + objectKey + ':' + uploadId); };
  const storage = new MediaStorage(new LocalMediaStore(tmpdir()), bucket);
  const threshold = 8 * 1024 * 1024;
  const dir = await mkdtemp(join(tmpdir(),'closechat-multipart-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const run = mediaRuntime(dir,{}, {},()=>assert.fail('invalid policy'));
  await writeFile(join(dir,'.env'),'CLOSECHAT_MEDIA_MULTIPART=0');
  await run(()=>storage.planUpload([key],[threshold+1],true));
  assert.deepEqual(calls.splice(0),['put:'+key]);
  await writeFile(join(dir,'.env'),'CLOSECHAT_MEDIA_MULTIPART=1\n');
  await run(()=>storage.planUpload([key],[threshold+1],true));
  assert.deepEqual(calls.splice(0),['start:'+key]);
  await storage.planUpload([key], [threshold + 1]);
  await storage.planUpload([key], [threshold], true);
  failPreview = true;
  const fallback = await storage.planUpload([key, previewKey], [threshold + 1, 123], true);
  assert.equal(fallback.local, true);
  assert.deepEqual(calls, ['put:' + key, 'put:' + key, 'start:' + key, 'put:' + previewKey, 'abort:' + key + ':fixture-upload']);
});

test('media keeps old positions after adding a bucket, rotating it and falling back on write', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'closechat-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = new LocalMediaStore(root);
  const a = remote('bucket-a');
  const b = remote('bucket-b');
  assert.equal(await new MediaStorage(local).put([{ key, bytes }]), 'local');
  const first = new MediaStorage(local, a.store);
  await first.start();
  t.after(() => first.close());
  assert.equal(await first.put([{ key: previewKey, bytes }]), a.store.id);
  const rotated = new MediaStorage(local, b.store, [a.store]);
  await rotated.start();
  t.after(() => rotated.close());
  assert.deepEqual(await rotated.get('local', key, bytes.length, digest), bytes);
  assert.deepEqual(await rotated.get(a.store.id, previewKey, bytes.length, digest), bytes);
  assert.equal(b.control.reads, 0);
  await assert.rejects(rotated.discard(a.store.id, [previewKey]), /read_only/);
  b.control.failPreview = true;
  const other = key.replace('000042', '000043');
  const partial = [{ key: other, bytes }, { key: previewKey, bytes }];
  assert.equal(await rotated.put(partial), 'local');
  assert.equal(b.objects.has(other), false);
  assert.deepEqual(await rotated.get('local', other, bytes.length, digest), bytes);
});

test('read-through verifies exact size and digest; local paths reject traversal and overwrites', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'closechat-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = new LocalMediaStore(root);
  const bucket = remote('bucket');
  const storage = new MediaStorage(local, bucket.store);
  await assert.rejects(local.put('../private.enc', bytes), /invalid_media_key/);
  await local.put(key, bytes);
  const prefix = key.slice(0, key.lastIndexOf('/'));
  const info = { size: bytes.length, sha256: digest };
  const pair = { original: info, preview: info };
  assert.equal(await storage.verifyLocation('local', prefix, pair), false);
  await local.put(previewKey, bytes);
  assert.equal(await storage.verifyLocation('local', prefix, pair), true);
  assert.equal(await storage.verifyLocation(bucket.store.id, prefix, pair), false);
  assert.equal(await storage.verifyLocation('local', prefix, { ...pair, original: { ...info, sha256: '0'.repeat(64) } }), false);
  await assert.rejects(local.put(key, Buffer.from('overwrite')), { code: 'EEXIST' });
  await assert.rejects(local.get(key, 1), /media_size_mismatch/);
  assert.deepEqual(await storage.get(bucket.store.id, key, bytes.length, digest), bytes);
  await assert.rejects(storage.get('local', key, bytes.length, '0'.repeat(64)), /unavailable/);
  await local.delete(key);
  assert.equal(await storage.get('local', key, bytes.length, digest), null);
});
test('pack membership keeps archived slots, restores atomically and allows removing retired packs', () => {
  const full = {installed:Array.from({length:MAX_STICKER_PACKS},(_,n)=>'pack-'+n), archived:[], large:true, dynamic:true};
  const archive = updateLibrary(full,{action:'archive',pack:'pack-9'},()=>true);
  assert.deepEqual(archive.archived,['pack-9']);
  assert.throws(()=>updateLibrary(archive,{action:'install',pack:'extra'},()=>true),/sticker_pack_limit/);
  assert.throws(()=>updateLibrary(archive,{action:'install',pack:'pack-9'},()=>false),/not_found/);
  const restored = updateLibrary(archive,{action:'install',pack:'pack-9'},()=>true);
  assert.equal(restored.installed[0],'pack-9');
  assert.equal(restored.archived.length,0);
  assert.equal(updateLibrary(restored,{action:'remove',pack:'pack-9'},()=>false).installed.length, MAX_STICKER_PACKS-1);
  assert.equal(updateLibrary(restored,{action:'dynamic',enabled:false},()=>false).dynamic,false);
  assert.throws(()=>updateLibrary(restored,{action:'large',enabled:'false'},()=>false),/invalid_request/);
});

test('the same fallback in two archives refers to separate artwork, and an unmapped sticker keeps a text range', () => {
  const original = gzipSync(JSON.stringify({w:512,h:512,fr:60,ip:0,op:120,assets:[],layers:[{ty:4}]}));
  const preview = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
  const read = (pack:string,symbol?:string)=>{
    const files = new Map<string,string|Buffer>([['hello.tgs',original],['hello.webp',preview],['CREDITS.md','Fixture']]);
    files.set('manifest.json',JSON.stringify({format:1,id:pack,version:'1.0.0',title:pack,groups:['日常'],primary:['hello'],
      items:[{id:'hello',name:'打招呼',symbol,group:0,outline:Buffer.alloc(72,255).toString('base64'),
        original:hash(original),preview:hash(preview)}]}));
    return openPack(Buffer.from(packZip(files,packLimits))).detail.items[0]!;
  };
  const spring = read('spring','😀'), autumn = read('autumn','😀');
  assert.notEqual(spring.id,autumn.id);
  assert.equal(spring.lottie.alt,autumn.lottie.alt);
  assert.equal(read('original-art').lottie.alt,'[打招呼]');
});

test('animation archive rejects malformed data, external references and expansion above the decoded budget', () => {
  const payload = {w:512,h:512,fr:60,ip:0,op:120,assets:[],layers:[{ty:4}]};
  validateAnimation(gzipSync(JSON.stringify(payload)));
  assert.throws(()=>validateAnimation(gzipSync(JSON.stringify({...payload,layers:[{ty:4,refId:'remote'}]}))),/sticker_external_data/);
  assert.throws(()=>validateAnimation(gzipSync(JSON.stringify({...payload,op:181}))),/invalid_sticker_animation/);
  assert.throws(()=>validateAnimation(gzipSync(' '.repeat(1024*1024+1))));
  assert.throws(()=>openPack(Buffer.alloc(42)));
});

import { MediaScheduler } from '../../packages/frontend/src/media-scheduler.ts';
import { mediaDownloadBudget } from '../../packages/api-server/src/rate-limit.ts';

test('pack reads: two full visible batches start together, ahead of a queued prefetch', async t => {
  const batches: string[][] = [];
  const scheduler = new MediaScheduler(async () => new Blob(), () => 0, () => (items, signal) => {
    batches.push(items.map(([id]) => id));
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  t.after(() => scheduler.dispose());
  const subscribe = (i: number, visible: boolean) =>
    scheduler.subscribe('pack-'+i.toString(16).padStart(64,'0'), 'preview', () => {}, () => visible);
  subscribe(0, false);
  for (let i=1; i<=65; i++) subscribe(i, true);
  await Promise.resolve();
  assert.deepEqual(batches.map(batch => batch.length), [32,32]);
  assert.ok(!batches.flat().includes('pack-'+'0'.repeat(64)));
});

test('pack reads: 200 previews and 200 originals share 13 device requests and no requests on revisit', async t => {
  const batches: number[] = [];
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let reads = 0;
  const scheduler = new MediaScheduler(async (id, variant, _signal, reserve, _grant, _only, ticket) => {
    assert.equal(ticket?.sticker_id, id);
    assert.equal(ticket?.variant, variant);
    reads++;
    await reserve(8192);
    return new Blob([id]);
  }, () => 0, () => async items => {
    assert.deepEqual(parsePackRequests({action:'stickers.tickets', items}), items);
    batches.push(items.length);
    return items.map(([sticker_id, variant]) => ({sticker_id,variant} as StickerDownloadTicket));
  });
  t.after(() => scheduler.dispose());
  const load = () => Promise.all(Array.from({length:400}, (_,i) => new Promise<Blob|null>(resolve => {
    scheduler.subscribe('pack-'+String(i%200).padStart(64,'0'), i<200?'preview':'original', resolve, () => true);
  })));
  const pending = Promise.all([load(), load()]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(batches.length,8);
  now = 999;
  scheduler.pump();
  assert.equal(batches.length,8);
  now = 1000;
  scheduler.pump();
  const [first, parallel] = await pending;
  assert.ok(first.every((blob,i) => blob && blob === parallel[i]));
  assert.deepEqual(await load(), first);
  assert.equal(reads,400);
  assert.deepEqual(batches,[...Array(12).fill(32),16]);
});

test('an envelope replacement refreshes one batch only and cache inspection never repopulates memory', async t=>{
  const id = 'pack-'+'f'.repeat(64);
  let tickets = 0;
  let damaged = false;
  const scheduler = new MediaScheduler(async (_,variant,_signal,_reserve,_display,mode,ticket)=>{
    assert.equal(ticket?.sticker_id,id);
    if (damaged || tickets === 1) throw Error('invalid_image_digest');
    return new Blob([String(mode)+'/'+variant]);
  },()=>0,()=>async items=>{
    tickets++;
    assert.equal(items.length,1);
    return items.map(([sticker_id,variant])=>({sticker_id,variant} as StickerDownloadTicket));
  });
  t.after(()=>scheduler.dispose());
  const read = (mode:false|'inspect') => new Promise<Blob|null>(resolve=>
    scheduler.subscribe(id,'preview',resolve,()=>true,undefined,mode));
  assert.equal(await (await read('inspect'))?.text(),'inspect/preview');
  assert.equal(tickets,2);
  assert.equal(scheduler.has(id,'preview'),false);
  const [normal,inspection] = await Promise.all([read(false),read('inspect')]);
  assert.equal(await normal?.text(),'false/preview');
  assert.equal(await inspection?.text(),'inspect/preview');
  assert.equal(tickets,3);
  damaged = true;
  assert.equal(await read('inspect'),null);
  assert.equal(tickets,5);
});

test('pack reads: bounded retry, cancelled demand and unavailable items stay isolated from message grants', async t => {
  let attempts = 0;
  const ids = ['a','b','c'].map(x => 'pack-'+x.repeat(64));
  const singles: string[] = [];
  const scheduler = new MediaScheduler(async (id, _variant, _signal, _reserve, _grant, _only, ticket) => {
    if (ticket === null) throw Object.assign(Error(),{status:404});
    if (ticket === undefined) singles.push(id);
    return new Blob([id]);
  }, () => 0, () => async items => {
    if (!attempts++) throw Object.assign(Error(),{status:429,retryAfterMs:10});
    assert.deepEqual(items.map(item=>item[0]),ids.slice(0,2));
    return [{sticker_id:ids[0]!,variant:'preview'} as StickerDownloadTicket,null];
  });
  t.after(() => scheduler.dispose());
  const read = (id:string, display?:string) => new Promise<Blob|null>(resolve =>
    scheduler.subscribe(id,'preview',resolve,()=>true,display));
  scheduler.subscribe(ids[2]!,'preview',()=>assert.fail('cancelled preview'),()=>true)();
  const [a,b] = await Promise.all([read(ids[0]!),read(ids[1]!),read('personal'),read(ids[2]!,'temporary')]);
  assert.ok(a);
  assert.equal(b,null);
  assert.equal(attempts,2);
  assert.deepEqual(singles,['personal',ids[2]]);
  const pair = [ids[0],'preview'];
  for (const items of [[], [pair,pair], [['message','original']], [pair.slice(0,1)], [null],
    Array.from({length:33}, (_,i) => ['pack-'+String(i).padStart(64,'0'),'preview'])]) {
    assert.equal(parsePackRequests({action:'stickers.tickets',items}),null);
  }
  assert.equal(parsePackRequests({action:'stickers.objects',items:[pair]}),null);
});

test('media scheduler: preview byte window refills immediately when a transfer finishes', async () => {
  const releases = new Map<string, () => void>();
  let reserved = 0;
  let started = 0;
  const scheduler = new MediaScheduler(async (id, _variant, _signal, reserve) => {
    started++;
    await reserve(1_000_000);
    reserved++;
    await new Promise<void>(resolve => releases.set(id, resolve));
    return new Blob(['ok']);
  }, () => 0);
  const releasesSubscriptions: Array<() => void> = [];
  for (let i = 0; i < 5; i++) releasesSubscriptions.push(scheduler.subscribe('p' + i, 'preview', () => undefined, () => true));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(started, 5);
  assert.equal(reserved, 4);
  releases.get('p0')?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reserved, 5);
  for (let i = 1; i < 5; i++) releases.get('p' + i)?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  for (const unsubscribe of releasesSubscriptions) unsubscribe();
});
test('sticker preview lookahead leaves slots for visible tiles and promotes a queued tile without restarting it', async t => {
  const started: string[] = [];
  const delivered: string[] = [];
  const visible = new Set<string>();
  const responses = new Map<string, () => void>();
  const scheduler = new MediaScheduler(async (id, variant, signal) => {
    assert.equal(variant, 'preview');
    started.push(id);
    await new Promise<void>((resolve, reject) => {
      responses.set(id, resolve);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return new Blob([id]);
  }, () => 0);
  t.after(() => scheduler.dispose());
  const observe = (id: string) => scheduler.subscribe(id, 'preview', image => {
    if (image) delivered.push(id);
  }, () => visible.has(id));
  const cancel = observe('a');
  observe('b');
  observe('c');
  observe('d');
  assert.deepEqual(started, ['a', 'b']);
  visible.add('d');
  scheduler.pump();
  assert.deepEqual(started, ['a', 'b', 'd']);
  visible.add('b');
  scheduler.pump();
  cancel();
  responses.get('d')!();
  responses.get('b')!();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(started, ['a', 'b', 'd', 'c']);
  assert.equal(scheduler.has('a', 'preview'), false);
  assert.equal(scheduler.has('b', 'preview'), true);
  observe('b');
  assert.equal(started.filter(id => id === 'b').length, 1);
  assert.deepEqual(delivered.sort(), ['b', 'b', 'd']);
});

test('media scheduler: completed previews are reused from the bounded memory cache', async () => {
  let calls = 0;
  let delivered = 0;
  const scheduler = new MediaScheduler(async () => {
    calls++;
    return new Blob(['preview']);
  }, () => 0);
  const release = scheduler.subscribe('same', 'preview', () => { delivered++; }, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  const reuse = scheduler.subscribe('same', 'preview', () => { delivered++; }, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 1);
  assert.equal(delivered, 2);
  reuse();
});

test('media scheduler: admitted byte reservation continues during a new-ticket cooldown', async () => {
  let cooldown = 0;
  const releaseFirst = new Map<string, () => void>();
  const scheduler = new MediaScheduler(async (id, _variant, _signal, reserve) => {
    await reserve(3_000_000);
    await new Promise<void>(resolve => releaseFirst.set(id, resolve));
    return new Blob(['ok']);
  }, () => cooldown);
  const first = scheduler.subscribe('first', 'preview', () => undefined, () => true);
  const second = scheduler.subscribe('second', 'preview', () => undefined, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  cooldown = 1000;
  releaseFirst.get('first')?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(releaseFirst.has('second'), 'second reservation should proceed while cooldown blocks only new tickets');
  first(); second();
  scheduler.pump();
});

test('media scheduler: completed originals are reused from the separate original cache', async () => {
  let calls = 0;
  let delivered = 0;
  const scheduler = new MediaScheduler(async () => {
    calls++;
    return new Blob(['original']);
  }, () => 0);
  const first = scheduler.subscribe('large', 'original', () => undefined, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  first();
  const before = calls;
  const second = scheduler.subscribe('large', 'original', () => { delivered++; }, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, before, 'an original opened before must not request another ticket');
  assert.equal(delivered, 1);
  second();
});


test('media download budget is raised to 360 per pair minute with room for source traffic', () => {
  assert.deepEqual(mediaDownloadBudget, { global: 6000, source: 600, pair: 360 });
});

test('media scheduler: completed previews survive more than the old 64-entry multi-page cap', async () => {
  let calls = 0;
  const scheduler = new MediaScheduler(async () => {
    calls++;
    return new Blob(['preview']);
  }, () => 0);
  for (let i = 0; i < 100; i++) {
    const release = scheduler.subscribe('page-' + i, 'preview', () => undefined, () => true);
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
  }
  const before = calls;
  let delivered = 0;
  const release = scheduler.subscribe('page-0', 'preview', () => { delivered++; }, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, before, 'a preview loaded several pages ago must not request another ticket');
  assert.equal(delivered, 1);
  release();
});

test('sticker assets use the independent stickers/ storage prefix', async () => {
  const root = await mkdtemp(join(tmpdir(), 'closechat-sticker-'));
  try {
    const store = new LocalMediaStore(root);
    const key = 'stickers/2026-12/42/019adbbe-5100-7000-8000-000000000042/original.enc';
    const bytes = Buffer.from('encrypted sticker bytes');
    await store.put(key, bytes);
    assert.deepEqual(await store.get(key, bytes.length), bytes);
    await assert.rejects(store.put('elsewhere/2026-12/42/019adbbe-5100-7000-8000-000000000042/original.enc', bytes), /invalid_media_key/);
    await store.delete(key);
    assert.equal(await store.get(key, bytes.length), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('sticker API requests use the sticker endpoints and payloads', async t => {
  const seen: Array<{ url: string; method: string; body?: string }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url === EP.stickers.list) return Response.json({ data: { packet: 'fixture' } });
    if ([EP.stickers.collect, EP.stickers.uploadInit, EP.stickers.uploadComplete('sticker-1'),
      EP.stickers.materialize('sticker-1')].includes(url)) return Response.json({ data: { ciphertext: 'sealed-fixture' } });
    return Response.json({ data: null });
  });
  await api.stickerList();
  const sealed = { ciphertext: 'sealed-fixture' };
  assert.deepEqual(await api.collectSticker('source-media'), sealed);
  assert.deepEqual(await api.initSticker({ width: 120, height: 90, mime: 'image/gif',
    original: { size: 100 }, preview: { size: 50 }, local: false }), sealed);
  assert.deepEqual(await api.completeSticker('sticker-1', { original: 'a'.repeat(64), preview: 'b'.repeat(64) }), sealed);
  assert.deepEqual(await api.materializeSticker('sticker-1', 'conversation-1'), sealed);
  await api.removeSticker('sticker-1');
  assert.deepEqual(seen.map(entry => [entry.url, entry.method]), [
    [EP.stickers.list, 'GET'],
    [EP.stickers.collect, 'POST'],
    [EP.stickers.uploadInit, 'POST'],
    [EP.stickers.uploadComplete('sticker-1'), 'POST'],
    [EP.stickers.materialize('sticker-1'), 'POST'],
    [EP.stickers.remove('sticker-1'), 'DELETE'],
  ]);
  assert.deepEqual(JSON.parse(seen[1]!.body!), { media_id: 'source-media' });
  assert.deepEqual(JSON.parse(seen[2]!.body!), { width: 120, height: 90, mime: 'image/gif',
    variants: { original: { size: 100 }, preview: { size: 50 } }, multipart: true, local: false });
  assert.deepEqual(JSON.parse(seen[3]!.body!), { sha256: { original: 'a'.repeat(64), preview: 'b'.repeat(64) } });
  assert.deepEqual(JSON.parse(seen[4]!.body!), { conversation_id: 'conversation-1' });
});

test('cold pack relay opens one device command and authenticates each independently addressed part', async t => {
  const device = Buffer.alloc(256,8);
  const key = Buffer.alloc(32,9).toString('base64');
  const entries = await Promise.all(Array.from({length:8},async (_,i) => {
    const id = 'pack-'+String(i).repeat(64);
    const object = 'packs/'+id.slice(5)+'/original.enc';
    const {envelope,sha256} = await encryptImageVariant(key,object,new TextEncoder().encode('item-'+i).buffer);
    const ticket:StickerDownloadTicket = {sticker_id:id,key,object_key:object,variant:'original',
      size:envelope.size,sha256,direct_url:null,mime:'application/x-tgsticker'};
    return {ticket,envelope};
  }));
  let requests = 0;
  t.mock.method(globalThis,'fetch',async (path:string,init:RequestInit) => {
    requests++;
    assert.equal(path,EP.stickers.packObjects);
    const body = JSON.parse(String(init.body));
    assert.deepEqual(Object.keys(body),['ciphertext']);
    const packet = openMessage(device,Buffer.from(body.ciphertext,'base64'),'client-to-server');
    const items = parsePackRequests(JSON.parse(decodePlaintext(packet).payload.toString()),'stickers.objects');
    assert.ok(items);
    const parts = new FormData();
    for (const [index,[id]] of [...items.entries()].reverse()) {
      const item = entries.findIndex(x=>x.ticket.sticker_id===id);
      if (item === 1) continue;
      const bytes = entries[item === 2 ? 3 : item]!.envelope;
      parts.append(String(index),new Blob([bytes],{type:'application/octet-stream'}),'object');
    }
    return new Response(parts);
  });
  const result = await Promise.allSettled(entries.map(({ticket}) => api.sticker(ticket.sticker_id,
    ticket.variant,device,new AbortController().signal,undefined,undefined,false,ticket).then(blob => blob.text())));
  assert.equal(requests,1);
  assert.deepEqual(result.map(item=>item.status==='fulfilled'?item.value:item.reason.message),
    ['item-0','贴纸不存在','invalid_image_digest','item-3','item-4','item-5','item-6','item-7']);
});

test('sticker ticket decrypts direct and relay ciphertext like chat images', async t => {
  const device = Buffer.alloc(256, 9);
  const fileKey = Buffer.alloc(32, 10).toString('base64');
  const objectKey = 'stickers/2026-12/42/019adbbe-5100-7000-8000-000000000099/preview.enc';
  const plain = new TextEncoder().encode('fixture sticker');
  const { envelope, sha256 } = await encryptImageVariant(fileKey, objectKey, plain.buffer);
  const direct = 'https://s3.invalid/sticker-preview';
  const id = '019adbbe-5100-7000-8000-000000000099';
  const ticket = { sticker_id: id, variant: 'preview', key: fileKey, object_key: objectKey,
    size: envelope.size, sha256, direct_url: direct };
  const ciphertext = sealMessage(device, encodePlaintext({ salt: 0n, sessionId: 0n, msgId: 0n, seqNo: 0, timestamp: 0 },
    Buffer.from(JSON.stringify(ticket))), 'server-to-client').toString('base64');
  let relay = 0;
  let blocked = false;
  const response = (body: Blob) => new Response(body, { headers: { 'content-type': 'application/octet-stream' } });
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = String(input);
    if (url.endsWith('/ticket')) return Response.json({ data: { ciphertext } });
    if (url === direct) {
      if (blocked) throw new TypeError('fixture CORS failure');
      return response(envelope);
    }
    relay++;
    return response(envelope);
  });
  const load = () => api.sticker(id, 'preview', device, new AbortController().signal);
  assert.equal(await (await load()).text(), 'fixture sticker');
  assert.equal(relay, 0);
  blocked = true;
  assert.equal(await (await load()).text(), 'fixture sticker');
  assert.equal(relay, 1);
});

test('temporary media shares the scheduler but never reads or populates its ordinary plaintext cache',async()=>{
  const calls:(string|undefined)[]=[];
  const scheduler=new MediaScheduler(async (_id,_variant,_signal,_reserve,access)=>{
    calls.push(access);
    return new Blob([access??'ordinary']);
  },()=>0);
  const read=async(access?:string)=>{
    const blob=await new Promise<Blob|null>(resolve=>scheduler.subscribe('media','preview',resolve,()=>true,access));
    return blob?.text();
  };
  assert.equal(await read(),'ordinary');
  assert.equal(await read('a'),'a');
  assert.equal(await read('a'),'a');
  assert.equal(await read('b'),'b');
  assert.equal(await read(),'ordinary');
  assert.deepEqual(calls,[undefined,'a','a','b']);
  scheduler.dispose();
});

test('pack preview URLs follow the device cache, not the lifetime of a panel',async t=>{
  const scheduler = new MediaScheduler(async id=>new Blob([id]),()=>0);
  t.after(()=>scheduler.dispose());
  const preview = (id:string, display?:string) => new Promise<Blob|null>(resolve=>
    scheduler.subscribe(id,'preview',resolve,()=>true,display));
  await preview('message');
  await preview('pack-limited','temporary');
  assert.equal(scheduler.packCover('message'),undefined);
  assert.equal(scheduler.packCover('pack-limited'),undefined);
  await preview('pack-item');
  const first = scheduler.packCover('pack-item')!;
  assert.equal(await resolveObjectURL(first.url)?.text(),'pack-item');
  assert.equal(await preview('pack-item'),first.blob);
  assert.equal(scheduler.packCover('pack-item')?.url,first.url);
  scheduler.clearBefore(Date.now()+1);
  assert.equal(resolveObjectURL(first.url),undefined);
  assert.equal(scheduler.packCover('pack-item'),undefined);
  await preview('pack-item');
  const next = scheduler.packCover('pack-item')!;
  assert.notEqual(next.url,first.url);
  scheduler.dispose();
  assert.equal(resolveObjectURL(next.url),undefined);
});

test('manual image cleanup expires idle blobs and prevents a late download from repopulating the cache',async t=>{
  let time = 100;
  t.mock.method(Date,'now',()=>time);
  let complete!:(blob:Blob)=>void;
  const scheduler = new MediaScheduler(async id => {
    if (id === 'pending') return new Promise<Blob>(resolve=>{complete=resolve;});
    return new Blob([id]);
  },()=>0);
  t.after(()=>scheduler.dispose());
  const load = (id:string) => new Promise<Blob|null>(resolve=>scheduler.subscribe(id,'original',resolve,()=>true));
  await load('idle');
  await load('recent');
  time = 200;
  await load('recent');
  scheduler.clearBefore(150);
  assert.equal(scheduler.has('idle','original'), false);
  assert.equal(scheduler.has('recent','original'), true);
  const pending = load('pending');
  scheduler.clearBefore(Infinity);
  complete(new Blob(['late']));
  assert.equal(await pending,null);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(scheduler.has('pending','original'), false);
  assert.equal(scheduler.has('recent','original'), false);
});

test('media invalidation cancels downloads, ignores late results and drops memory cache',async()=>{
  let calls=0;
  let complete!:(blob:Blob)=>void;
  let active!:AbortSignal;
  const scheduler=new MediaScheduler(async (_id,_variant,signal)=>{
    calls++;active=signal;
    return new Promise<Blob>(resolve=>{complete=resolve;});
  },()=>0);
  let hits=0;
  const load=()=>scheduler.subscribe('media','preview',()=>{hits++;},()=>true);
  load();scheduler.dispose();assert.ok(active.aborted);complete(new Blob(['old']));
  await new Promise(resolve=>setTimeout(resolve,0));assert.equal(hits,0);
  load();complete(new Blob(['new']));await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(hits,1);scheduler.dispose();load();assert.equal(calls,3);
  scheduler.dispose();complete(new Blob());
});
