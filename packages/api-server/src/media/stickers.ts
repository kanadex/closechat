/*
 * Account-scoped sticker library. Sticker assets have their own storage prefix and key domain;
 * messages never reference sticker ids directly. Sending a sticker materializes a staged
 * media_objects row (the same contract as an uploaded image), so message storage, download
 * authorization, recall and cleanup keep their existing rules.
 */
import { sealValue } from '@closechat/shared/projection';
import { readableBy } from '../plugins/loader.ts';
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { downloadPreference } from '../env-command.ts';
import type { Context } from 'koa';
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { EP, pathWithin } from '@closechat/shared/endpoints';
import {
  MAX_IMAGE_UPLOAD_BYTES, MAX_STICKERS_PER_ACCOUNT, MAX_PACK_OBJECT_BYTES, parsePackRequests, type ImageAttachment,
  type PackRequest, type PackTicketResult, type StickerDownloadTicket, type StickerUploadTicket, type StickerList,
} from '@closechat/shared/protocol';
import type { DeviceKeyStore, MessageStore } from '@closechat/shared/chat-store';
import type { AdmissionLimiter } from '../rate-limit.ts';
import type { AccessClaims } from '../session.ts';
import { log } from '../log.ts';
import { StickerPacks } from './sticker-packs.ts';
import { checkCapacity } from './cloud.ts';
import { sameMediaVariants, type MediaStorage, type UploadTarget } from './storage.ts';
import {
  UploadError, verifyImageVariant, openUploadVariant, fingerprint, mediaCacheTag, imageId, keyFor, maxPixels, openVariant, readJson, readUpload,
  sealMediaOutline, sealVariant, stagedLifetimeMs, uploadPattern, variants, type Descriptor, type Variant,
} from './images.ts';

const cleanupIntervalMs = 5 * 60 * 1000;
const maxStickerBytes = MAX_IMAGE_UPLOAD_BYTES;

interface Location {
  backend_id: string;
  key_prefix: string;
  descriptor: Descriptor;
}

interface StickerRow extends Location {
  ready: boolean;
}

function parseDescriptor(value: Descriptor | string): Descriptor {
  return typeof value === 'string' ? JSON.parse(value) as Descriptor : value;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const packAsset = /^pack-[a-f0-9]{64}$/;
const libraryId = (id: string) => uploadPattern.test(id) || packAsset.test(id);

export class ChatStickers {
  readonly packs: StickerPacks;
  private readonly pool: Pool;
  private readonly chat: Pick<MessageStore, 'participants' | 'isFriend'> & Pick<DeviceKeyStore, 'sealForDevice' | 'openFromDevice'>;
  private readonly storage: MediaStorage;
  private readonly admission: Pick<AdmissionLimiter, 'stickerLibrary' | 'mediaUpload' | 'mediaDownload'>;
  private readonly key: Buffer;
  private readonly mediaKey: Buffer;
  private readonly downloadMode: 'direct' | 'relay';
  private activeUploads = 0;
  private activeReads = 0;
  private cleanupTimer?: NodeJS.Timeout;
  private cleanupTask?: Promise<void>;
  private readonly manifests = new Map<string, Set<string>>();

  constructor(pool: Pool, chat: Pick<MessageStore, 'participants' | 'isFriend'> & Pick<DeviceKeyStore, 'sealForDevice' | 'openFromDevice'>,
    storage: MediaStorage, admission: Pick<AdmissionLimiter, 'stickerLibrary' | 'mediaUpload' | 'mediaDownload'>,
    messageKey: string, downloadMode: 'direct' | 'relay' = 'direct') {
    this.pool = pool;
    this.chat = chat;
    this.storage = storage;
    this.admission = admission;
    this.downloadMode = downloadMode;
    const material = Buffer.from(messageKey, 'base64url');
    this.mediaKey = Buffer.from(hkdfSync('sha256', material, '', 'closechat/media/v1', 32));
    this.key = Buffer.from(hkdfSync('sha256', material, '', 'closechat/stickers/v1', 32));
    this.packs = new StickerPacks(pool, storage, this.key);
  }

  /** Validate shipped archives before listening. Existing history has independent media objects. */
  async start(changed?:()=>Promise<void>): Promise<void> {
    try { this.packs.warm(); }
    catch { log('sticker', '贴纸归档校验失败，请检查 stickers/dist 并重启聊天服务'); }
    if (changed) this.packs.follow(changed);
    this.cleanupTimer = setInterval(() => {
      this.cleanupTask ??= this.cleanExpired()
        .catch(() => log('sticker', '清理过期表情上传失败，将在下一轮重试'))
        .finally(() => { delete this.cleanupTask; });
    }, cleanupIntervalMs).unref();
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    await Promise.all([this.cleanupTask,this.packs.close()]);
  }

  private libraryItem(descriptor: Descriptor): StickerList['stickers'][number] {
    const { attachment, sealedOutline } = descriptor;
    if (!sealedOutline) return attachment;
    const bits = openVariant(this.key, 'sticker-outline/v1/' + attachment.id, Buffer.from(sealedOutline, 'base64'));
    if (bits.length !== 72) throw new Error('invalid_sticker_outline');
    return { ...attachment, outline: bits.toString('base64') };
  }

  private async ensureUploadRate(ctx: Context, claims: AccessClaims, scope: 'mediaUpload' | 'stickerLibrary' = 'mediaUpload'): Promise<void> {
    const limit = await this.admission[scope](ctx.req.socket.remoteAddress ?? '127.0.0.1', claims.sub);
    if (limit.allowed) return;
    ctx.set('retry-after', String(limit.retryAfterSeconds));
    throw new UploadError(429, 'rate_limited');
  }

  private async ensureCanMaterialize(ctx: Context, claims: AccessClaims, conversationId: string): Promise<void> {
    if (!(await this.chat.participants(conversationId)).includes(claims.sub)) throw new UploadError(404, 'not_found');
    if (!await this.chat.isFriend(claims.sub, conversationId)) throw new UploadError(403, 'not_friends');
    await this.ensureUploadRate(ctx, claims);
    if (this.activeUploads >= 4) throw new UploadError(503, 'media_upload_busy');
  }

  private async admitDownload(ctx: Context, accountId: string, relay: boolean): Promise<void> {
    const allowance = await this.admission.mediaDownload(ctx.req.socket.remoteAddress ?? '127.0.0.1', accountId, relay);
    if (allowance.allowed) return;
    ctx.set('retry-after', String(allowance.retryAfterSeconds));
    throw new UploadError(429, 'rate_limited');
  }

  private rewrapMedia(source: string, target: string, sealed: string): string {
    const key = openVariant(this.mediaKey, 'media-key/' + source, Buffer.from(sealed, 'base64'));
    try { return sealVariant(this.mediaKey, 'media-key/' + target, key).toString('base64'); }
    finally { key.fill(0); }
  }

  private async cleanExpired(): Promise<void> {
    const [rows] = await this.pool.execute(
      'SELECT BIN_TO_UUID(sticker_id) AS id, backend_id, key_prefix, descriptor FROM stickers ' +
      'WHERE ready = FALSE AND expires_at <= UTC_TIMESTAMP(3) ORDER BY expires_at LIMIT 20',
    );
    for (const row of rows as Array<Location & { id: string }>) {
      const descriptor = parseDescriptor(row.descriptor);
      const results = await Promise.allSettled(variants.map(async variant => {
        const key = keyFor(row.key_prefix, variant);
        const uploadId = descriptor.variants[variant].uploadId;
        if (uploadId) await this.storage.abortMultipart(row.backend_id, key, uploadId);
        await this.storage.discard(row.backend_id, [key]);
      }));
      if (results.some(result => result.status === 'rejected')) throw new Error('sticker_cleanup_incomplete');
      await this.pool.execute(
        'DELETE FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND ready = FALSE AND expires_at <= UTC_TIMESTAMP(3)',
        [row.id],
      );
    }
  }

  // 完成后的表情不可原地编辑。旧版本只记录 ID 集合，轮廓只为本次新增项解封。
  private async catalog(account: string, known: string) {
    const [rows] = await this.pool.execute(
      'SELECT s.descriptor FROM stickers s JOIN users u ON u.account_id = s.owner_id ' +
      "WHERE s.owner_id = UUID_TO_BIN(?) AND s.ready = TRUE AND u.status = 'active' " +
      'ORDER BY s.created_at DESC, s.sticker_id DESC LIMIT ' + MAX_STICKERS_PER_ACCOUNT, [account]);
    const items = (rows as Array<{ descriptor: Descriptor | string }>).map(row => parseDescriptor(row.descriptor));
    const order = items.map(item => item.attachment.id);
    const revision = createHash('sha256').update(JSON.stringify([account, order])).digest('hex');
    const previous = this.manifests.get(account + '/' + known);
    const key = account + '/' + revision;
    this.manifests.delete(key);
    if (this.manifests.size >= 1024) this.manifests.delete(this.manifests.keys().next().value!);
    this.manifests.set(key, new Set(order));
    if (known === revision) return { revision, unchanged: true };
    if (previous) return { revision, base: known, order,
      added: items.filter(item => !previous.has(item.attachment.id)).map(item => this.libraryItem(item)) };
    return { stickers: items.map(item => this.libraryItem(item)), revision };
  }

  async handle(ctx: Context, claims: AccessClaims, path: string, changed?: (account: string) => Promise<void>): Promise<boolean> {
    ctx.set('Cache-Control', 'no-store');
    const project = (value: unknown) => sealValue((id, data) => this.chat.sealForDevice(id, Buffer.from(data)), claims.deviceId, value);
    try {
      if (ctx.method === 'POST' && path === EP.stickers.packObjects) {
        await this.relayPackObjects(ctx, claims);
        return true;
      }
      if (path === EP.stickers.packs) {
        if (ctx.method === 'GET') {
          await this.admitDownload(ctx, claims.sub, false);
          ctx.body = { code: 0, message: 'ok', data: await project(await this.packs.list(claims.sub)) };
        } else if (ctx.method === 'POST') {
          await this.ensureUploadRate(ctx,claims,'stickerLibrary');
          const next = await this.packs.change(claims.sub, await readJson(ctx));
          void changed?.(claims.sub).catch(() => log('sticker', '贴纸包同步通知失败'));
          ctx.body = { code: 0, message: 'ok', data: await project(next) };
        } else return false;
        return true;
      }
      if (ctx.method === 'GET' && path.startsWith(EP.stickers.packs + '/')) {
        await this.admitDownload(ctx, claims.sub, false);
        const detail = this.packs.detail(path.slice(EP.stickers.packs.length + 1));
        ctx.body = { code: 0, message: 'ok', data: await project(detail) };
        return true;
      }
      if (path === EP.stickers.list) {
        if (ctx.method !== 'GET') return false;
        const known = ctx.get('x-closechat-stickers');
        const update = await this.catalog(claims.sub, /^[a-f0-9]{64}$/.test(known) ? known : '');
        const packet = await this.chat.sealForDevice(claims.deviceId, Buffer.from(JSON.stringify(update)));
        ctx.body = { code: 0, message: 'ok', data: { packet } };
        return true;
      }
      if (!pathWithin(path, EP.stickers.root)) return false;
      if (!path.startsWith(EP.stickers.root + '/')) return false;
      const parts = path.slice(EP.stickers.root.length + 1).split('/');
      const [first, second, third] = parts;
      if (ctx.method === 'POST' && first === 'collect' && parts.length === 1) {
        const attachment = await this.collect(ctx, claims);
        void changed?.(claims.sub).catch(() => log('sticker', '表情同步通知失败'));
        ctx.status = 201;
        ctx.body = { code: 0, message: 'ok', data: await project(attachment) };
        return true;
      }
      if (ctx.method === 'POST' && first === 'uploads' && second === 'init' && parts.length === 2) {
        const ticket = await this.uploadInit(ctx, claims);
        ctx.status = 201;
        ctx.body = { code: 0, message: 'ok', data: await project(ticket) };
        return true;
      }
      if (ctx.method === 'POST' && first === 'uploads' && third === 'complete' && parts.length === 3 && uploadPattern.test(second ?? '')) {
        const attachment = await this.complete(ctx, claims, second!);
        void changed?.(claims.sub).catch(() => log('sticker', '表情同步通知失败'));
        ctx.body = { code: 0, message: 'ok', data: await project(attachment) };
        return true;
      }
      if (ctx.method === 'PUT' && first === 'uploads' && parts.length === 3
        && (third === 'original' || third === 'preview') && uploadPattern.test(second ?? '')) {
        await this.putLocal(ctx, claims, second!, third);
        ctx.status = 204;
        return true;
      }
      if (ctx.method === 'POST' && libraryId(first ?? '') && second === 'materialize' && parts.length === 2) {
        const attachment = await this.materialize(ctx, claims, first!);
        ctx.status = 201;
        ctx.body = { code: 0, message: 'ok', data: await project(attachment) };
        return true;
      }
      if (ctx.method === 'GET' && libraryId(first ?? '') && (second === 'original' || second === 'preview')
        && (parts.length === 2 || (parts.length === 3 && third === 'ticket'))) {
        const variant: Variant = second;
        if (third === 'ticket') {
          await this.admitDownload(ctx, claims.sub, false);
          const row = await this.download(claims.sub, first!, variant);
          const ticket = await this.downloadTicket(claims.deviceId, first!, variant, row);
          ctx.body = { code: 0, message: 'ok', data: await project(ticket) };
          return true;
        }
        await this.admitDownload(ctx, claims.sub, true);
        if (this.activeReads >= 24) throw new UploadError(503, 'media_read_busy');
        this.activeReads++;
        try {
          const id = first!;
          const row = packAsset.test(id) ? await this.packs.download(id, variant, 'read')
            : await this.download(claims.sub, id, variant);
          const ciphertext = 'bytes' in row ? row.bytes
            : await this.storage.get(row.backend_id, keyFor(row.key_prefix, variant), row.info.size, row.info.sha256);
          if (!ciphertext) throw new UploadError(404, 'not_found');
          if (!packAsset.test(first!)) await this.authorizeSticker(claims.sub, first!);
          ctx.body = ciphertext;
          ctx.type = 'application/octet-stream';
          ctx.set('x-content-type-options', 'nosniff');
          return true;
        } finally { this.activeReads--; }
      }
      if (ctx.method === 'DELETE' && uploadPattern.test(first ?? '') && parts.length === 1) {
        await this.remove(ctx, claims, first!);
        void changed?.(claims.sub).catch(() => log('sticker', '表情同步通知失败'));
        ctx.body = { code: 0, message: 'ok', data: null };
        return true;
      }
      return false;
    } catch (error) {
      let normalized: unknown = error;
      if (normalized instanceof Error && (normalized.message === 'quota_exceeded' || normalized.message === 'sticker_limit_reached')) {
        normalized = new UploadError(409, normalized.message);
      }
      if (!(normalized instanceof UploadError)) {
        log('sticker', '表情请求失败', { request: String(ctx.state.requestId) });
        throw normalized;
      }
      ctx.status = normalized.status;
      ctx.body = { code: normalized.message, message: normalized.message, data: null, request_id: ctx.state.requestId };
      return true;
    }
  }

  // Keep four reads in flight without making an entire group wait for its slowest member.
  private async mapPack<T>(items:PackRequest[], read:(item:PackRequest)=>Promise<T>) {
    const results: (T|null)[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next++;
        try { results[index] = await read(items[index]!); }
        catch (error) {
          if (error instanceof UploadError && error.status === 404) results[index] = null;
          else { next = items.length; throw error; }
        }
      }
    };
    const completed = await Promise.allSettled(Array.from({length:Math.min(items.length,4)},worker));
    for (const task of completed) if (task.status === 'rejected') throw task.reason;
    return results;
  }

  private async relayPackObjects(ctx: Context, claims: AccessClaims) {
    await this.admitDownload(ctx, claims.sub, true);
    if (this.activeReads >= 24) throw new UploadError(503, 'media_read_busy');
    const { ciphertext } = await readJson(ctx);
    if (typeof ciphertext !== 'string' || ciphertext.length > 4096) throw new UploadError(400, 'invalid_request');
    let items: PackRequest[] | null;
    try {
      const packet = await this.chat.openFromDevice(claims.deviceId, Buffer.from(ciphertext, 'base64'));
      items = parsePackRequests(JSON.parse(packet.payload.toString('utf8')), 'stickers.objects');
    } catch { throw new UploadError(400, 'invalid_request'); }
    if (!items) throw new UploadError(400, 'invalid_request');

    // Multipart contains only the original storage envelopes. No grants, keys or paths.
    if (this.activeReads >= 24) throw new UploadError(503, 'media_read_busy');
    this.activeReads++;
    try {
      const parts = new FormData();
      const objects = await this.mapPack(items,async ([id,variant])=>{
        const row = await this.packs.download(id, variant, 'read');
        if (row.info.size > MAX_PACK_OBJECT_BYTES) throw new UploadError(413, 'media_too_large');
        return row.bytes;
      });
      for (const [index,bytes] of objects.entries()) {
        if (bytes) parts.append(String(index), new Blob([Uint8Array.from(bytes)], {type:'application/octet-stream'}), 'object');
      }
      const response = new Response(parts);
      ctx.body = Buffer.from(await response.arrayBuffer());
      ctx.set('Content-Type', response.headers.get('content-type')!);
      ctx.set('X-Content-Type-Options', 'nosniff');
    } finally { this.activeReads--; }
  }

  private async download(account: string, id: string, variant: Variant) {
    if (packAsset.test(id)) return this.packs.download(id, variant);
    const row = await this.authorizeSticker(account, id);
    return { ...row, info: row.descriptor.variants[variant] };
  }

  private async authorizeSticker(accountId: string, stickerId: string): Promise<Location> {
    const [rows] = await this.pool.execute(
      'SELECT s.backend_id, s.key_prefix, s.descriptor FROM stickers s JOIN users u ON u.account_id = s.owner_id ' +
      "WHERE s.sticker_id = UUID_TO_BIN(?) AND s.owner_id = UUID_TO_BIN(?) AND s.ready = TRUE AND u.status = 'active' LIMIT 1",
      [stickerId, accountId],
    );
    const row = (rows as Location[])[0];
    if (!row) throw new UploadError(404, 'not_found');
    row.descriptor = parseDescriptor(row.descriptor);
    if (!row.descriptor.key || !row.descriptor.ready) throw new UploadError(404, 'not_found');
    return row;
  }

  async packTickets(address: string, account: string, device: string, items: PackRequest[]): Promise<PackTicketResult> {
    const allowance = await this.admission.mediaDownload(address,account,false);
    if (!allowance.allowed) return {retryAfter:allowance.retryAfterSeconds ?? 1};
    if (this.activeReads >= 24) return {retryAfter:1};
    this.activeReads++;
    try {
      const tickets = await this.mapPack(items,async ([id,variant]) =>
        this.downloadTicket(device,id,variant,await this.packs.download(id,variant)));
      return {tickets};
    } catch (error) {
      if (error instanceof UploadError && error.status === 503) return {retryAfter:1};
      throw error;
    } finally { this.activeReads--; }
  }

  private async downloadTicket(deviceId: string, stickerId: string, variant: Variant, row: Awaited<ReturnType<ChatStickers['download']>>): Promise<StickerDownloadTicket> {
    const objectKey = keyFor(row.key_prefix, variant);
    const info = row.info;
    const directUrl = downloadPreference(this.downloadMode) === 'direct'
      ? await this.storage.signDownload(row.backend_id, objectKey).catch(() => null) : null;
    const key = openVariant(this.key, 'sticker-key/' + stickerId, Buffer.from(row.descriptor.key!, 'base64'));
    try {
      const ticket: StickerDownloadTicket = {
        sticker_id: stickerId, variant, key: key.toString('base64'), object_key: objectKey,
        ...mediaCacheTag(deviceId, variant, row.descriptor),
        mime: variant === 'original' ? row.descriptor.attachment.mime : 'image/webp',
        size: info.size, sha256: info.sha256, direct_url: directUrl,
      };
      return ticket;
    } finally { key.fill(0); }
  }

  private async uploadInit(ctx: Context, claims: AccessClaims): Promise<StickerUploadTicket> {
    await this.ensureUploadRate(ctx, claims);
    const body = await readJson(ctx);
    const width = Number(body.width);
    const height = Number(body.height);
    const variantsBody = body.variants as Record<string, unknown> | undefined;
    const originalSize = Number((variantsBody?.original as Record<string, unknown> | undefined)?.size);
    const previewSize = Number((variantsBody?.preview as Record<string, unknown> | undefined)?.size);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
      || width > 8192 || height > 8192 || width * height > maxPixels) throw new UploadError(422, 'invalid_image');
    if (!Number.isSafeInteger(originalSize) || !Number.isSafeInteger(previewSize)
      || originalSize < 29 || previewSize < 29 || originalSize > maxStickerBytes + 29
      || previewSize > maxStickerBytes + 29) throw new UploadError(422, 'invalid_image');
    const [countRows] = await this.pool.execute(
      'SELECT COUNT(*) AS count FROM stickers WHERE owner_id = UUID_TO_BIN(?) AND (ready = TRUE OR expires_at > UTC_TIMESTAMP(3))',
      [claims.sub],
    );
    if (Number((countRows as Array<{ count: number | string }>)[0]?.count ?? 0) >= MAX_STICKERS_PER_ACCOUNT) {
      throw new UploadError(409, 'sticker_limit_reached');
    }
    const now = Date.now();
    const id = imageId(now);
    const keyPrefix = ['stickers', new Date(now).toISOString().slice(0, 7), id.slice(-2), id].join('/');
    const fileKey = randomBytes(32);
    const sealedKey = sealVariant(this.key, 'sticker-key/' + id, fileKey).toString('base64');
    if (body.mime !== undefined && body.mime !== 'image/gif' && body.mime !== 'image/webp') throw new UploadError(422, 'invalid_image');
    const attachment: ImageAttachment = {
      id, kind: 'image', width, height, bytes: originalSize - 29, mime: body.mime ?? 'image/webp',
    };
    const descriptor: Descriptor = {
      attachment, key: sealedKey, ready: false,
      variants: {
        original: { size: originalSize, sha256: '' },
        preview: { size: previewSize, sha256: '' },
      },
    };
    const plan = await this.storage.planUpload(variants.map(variant => keyFor(keyPrefix, variant)),
      [originalSize, previewSize], body.multipart === true, body.local === true);
    function uploadFor(variant: Variant, target: UploadTarget) {
      const size = descriptor.variants[variant].size;
      if ('uploadId' in target) {
        descriptor.variants[variant].uploadId = target.uploadId;
        return { size, parts: target.parts };
      }
      return { size, url: target.url ?? EP.stickers.uploadPart(id, variant) };
    }
    const uploads = {
      original: uploadFor('original', plan.targets[0]!), preview: uploadFor('preview', plan.targets[1]!),
    };
    try {
      await this.pool.execute<ResultSetHeader>(
        'INSERT INTO stickers (sticker_id, owner_id, backend_id, key_prefix, descriptor, ready, expires_at) ' +
        'VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, FALSE, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)',
        [id, claims.sub, plan.backendId, keyPrefix, JSON.stringify(descriptor), stagedLifetimeMs * 1000],
      );
    } catch (error) {
      await Promise.allSettled(plan.targets.map(target => 'uploadId' in target
        ? this.storage.abortMultipart(plan.backendId, target.key, target.uploadId).catch(() => log('sticker', '未登记的表情分片清理失败')) : undefined));
      throw error;
    }
    const keyString = fileKey.toString('base64');
    fileKey.fill(0);
    log('sticker', '已签发表情上传', {
      request: String(ctx.state.requestId), sticker: id,
      mode: plan.local ? 'local' : plan.targets.some(target => 'uploadId' in target) ? 's3_multipart' : 's3_put',
    });
    return { sticker_id: id, key: keyString, key_prefix: keyPrefix, mode: plan.local ? 'local' : 's3', uploads };
  }

  private async putLocal(ctx: Context, claims: AccessClaims, stickerId: string, variant: Variant): Promise<void> {
    const [rows] = await this.pool.execute(
      'SELECT backend_id, key_prefix, descriptor FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) ' +
      'AND ready = FALSE AND expires_at > UTC_TIMESTAMP(3) LIMIT 1', [stickerId, claims.sub],
    );
    const row = (rows as Location[])[0];
    if (!row || !this.storage.isLocal(row.backend_id)) throw new UploadError(404, 'not_found');
    const descriptor = parseDescriptor(row.descriptor);
    if (descriptor.ready) throw new UploadError(409, 'invalid_request');
    const bytes = await readUpload(ctx);
    if (bytes[0] !== 1 || bytes.length !== descriptor.variants[variant].size) throw new UploadError(400, 'invalid_request');
    await this.storage.writeLocal(keyFor(row.key_prefix, variant), bytes);
  }

  private async discardUploaded(backend: string, keyPrefix: string, descriptor: Descriptor, stickerId?: string): Promise<void> {
    if (stickerId) await this.pool.execute('DELETE FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND ready = FALSE', [stickerId]).catch(() => undefined);
    const results = await Promise.allSettled(variants.map(async variant => {
      const key = keyFor(keyPrefix, variant);
      const uploadId = descriptor.variants[variant].uploadId;
      if (uploadId) await this.storage.abortMultipart(backend, key, uploadId).catch(() => undefined);
      await this.storage.discard(backend, [key]);
    }));
    if (results.some(result => result.status === 'rejected')) log('sticker', '表情暂存对象清理失败');
  }

  private async findStickerByDigest(db: Pool | PoolConnection, ownerId: string, digest: string, proof: string): Promise<Descriptor | undefined> {
    const [rows] = await db.execute(
      "SELECT descriptor FROM stickers WHERE owner_id = UUID_TO_BIN(?) AND ready = TRUE " +
      "AND descriptor->>'$.digest' = ? AND descriptor->>'$.proof' = ? LIMIT 1",
      [ownerId, digest, proof],
    );
    const row = (rows as Array<{ descriptor: Descriptor | string }>)[0];
    return row ? parseDescriptor(row.descriptor) : undefined;
  }

  private async readyCount(db: Pool | PoolConnection, ownerId: string): Promise<number> {
    const [rows] = await db.execute(
      'SELECT COUNT(*) AS count FROM stickers WHERE owner_id = UUID_TO_BIN(?) AND ready = TRUE', [ownerId],
    );
    return Number((rows as Array<{ count: number | string }>)[0]?.count ?? 0);
  }

  private async lockOwner(connection: PoolConnection, ownerId: string): Promise<void> {
    await connection.execute('SELECT account_id FROM users WHERE account_id = UUID_TO_BIN(?) FOR UPDATE', [ownerId]);
  }

  private async storeStickerFromPlain(ownerId: string, source: ImageAttachment, original: Buffer, preview: Buffer,
    digest: string, proof: string): Promise<ImageAttachment> {
    const now = Date.now();
    const id = imageId(now);
    const keyPrefix = ['stickers', new Date(now).toISOString().slice(0, 7), id.slice(-2), id].join('/');
    const fileKey = randomBytes(32);
    const blobs = variants.map(variant => {
      const key = keyFor(keyPrefix, variant);
      return { key, bytes: sealVariant(fileKey, key, variant === 'original' ? original : preview) };
    });
    const sealedKey = sealVariant(this.key, 'sticker-key/' + id, fileKey).toString('base64');
    fileKey.fill(0);
    const attachment: ImageAttachment = { ...source, id, bytes: original.length };
    const info = (bytes: Buffer) => ({ size: bytes.length, sha256: sha256(bytes) });
    const descriptor: Descriptor = {
      attachment, key: sealedKey, ready: true, digest, proof,
      variants: { original: info(blobs[0]!.bytes), preview: info(blobs[1]!.bytes) },
    };
    const outline = await verifyImageVariant(preview, attachment, 'preview', true);
    if (outline) descriptor.sealedOutline = sealVariant(this.key, 'sticker-outline/v1/' + id, outline).toString('base64');
    const backendId = await this.storage.put(blobs);
    let discarded = false;
    const discard = async () => {
      if (discarded) return;
      discarded = true;
      await this.storage.discard(backendId, blobs.map(blob => blob.key)).catch(() => log('sticker', '表情对象清理失败'));
    };
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      await this.lockOwner(connection, ownerId);
      const existing = await this.findStickerByDigest(connection, ownerId, digest, proof);
      if (existing) {
        await connection.commit();
        await discard();
        return existing.attachment;
      }
      if (await this.readyCount(connection, ownerId) >= MAX_STICKERS_PER_ACCOUNT) {
        await connection.rollback();
        await discard();
        throw new UploadError(409, 'sticker_limit_reached');
      }
      await connection.execute<ResultSetHeader>(
        'INSERT INTO stickers (sticker_id, owner_id, backend_id, key_prefix, descriptor, ready, expires_at) ' +
        'VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, TRUE, NULL)',
        [id, ownerId, backendId, keyPrefix, JSON.stringify(descriptor)],
      );
      await connection.commit();
      log('sticker', '已创建表情', { sticker: id, bytes: original.length });
      return attachment;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      await discard();
      throw error;
    } finally { connection.release(); }
  }

  private async complete(ctx: Context, claims: AccessClaims, stickerId: string): Promise<ImageAttachment> {
    const body = await readJson(ctx);
    const hashes = body.sha256 as Record<string, unknown> | undefined;
    const originalHash = typeof hashes?.original === 'string' ? hashes.original : '';
    const previewHash = typeof hashes?.preview === 'string' ? hashes.preview : '';
    if (!/^[a-f0-9]{64}$/.test(originalHash) || !/^[a-f0-9]{64}$/.test(previewHash)) throw new UploadError(400, 'invalid_request');
    const [rows] = await this.pool.execute(
      'SELECT backend_id, key_prefix, descriptor, ready FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) ' +
      'AND (ready = TRUE OR expires_at > UTC_TIMESTAMP(3)) LIMIT 1', [stickerId, claims.sub],
    );
    const row = (rows as StickerRow[])[0];
    if (!row) throw new UploadError(404, 'not_found');
    const descriptor = parseDescriptor(row.descriptor);
    if (!descriptor.key) throw new UploadError(404, 'not_found');
    const hashesFor: Record<Variant, string> = { original: originalHash, preview: previewHash };
    if (row.ready || descriptor.ready) {
      if (variants.every(variant => descriptor.variants[variant].sha256 === hashesFor[variant])) return this.libraryItem(descriptor);
      throw new UploadError(409, 'invalid_request');
    }
    const fileKey = openVariant(this.key, 'sticker-key/' + stickerId, Buffer.from(descriptor.key, 'base64'));
    try {
      for (const variant of variants) {
        const key = keyFor(row.key_prefix, variant);
        const info = descriptor.variants[variant];
        if (info.uploadId) await this.storage.completeMultipart(row.backend_id, key, info.size, info.uploadId);
        const bytes = await this.storage.get(row.backend_id, key, info.size, hashesFor[variant]);
        if (!bytes) throw new UploadError(404, 'not_found');
        const decoded = openUploadVariant(fileKey, key, bytes);
        const outline = await verifyImageVariant(decoded, descriptor.attachment, variant, true);
        if (outline) descriptor.sealedOutline = sealVariant(this.key, 'sticker-outline/v1/' + stickerId, outline).toString('base64');
        if (variant === 'original') Object.assign(descriptor, fingerprint(decoded));
        info.sha256 = hashesFor[variant];
        delete info.uploadId;
      }
      if (!descriptor.digest || !descriptor.proof) throw new UploadError(422, 'invalid_image');
      const connection = await this.pool.getConnection();
      let duplicate: ImageAttachment | null = null;
      let limited = false;
      try {
        await connection.beginTransaction();
        await this.lockOwner(connection, claims.sub);
        const existing = await this.findStickerByDigest(connection, claims.sub, descriptor.digest, descriptor.proof);
        if (existing) {
          duplicate = this.libraryItem(existing);
          await connection.execute('DELETE FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND ready = FALSE', [stickerId]);
          await connection.commit();
        } else if (await this.readyCount(connection, claims.sub) >= MAX_STICKERS_PER_ACCOUNT) {
          limited = true;
          await connection.execute('DELETE FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND ready = FALSE', [stickerId]);
          await connection.commit();
        } else {
          descriptor.ready = true;
          const [updated] = await connection.execute<ResultSetHeader>(
            'UPDATE stickers SET descriptor = ?, ready = TRUE, expires_at = NULL ' +
            'WHERE sticker_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) AND ready = FALSE AND expires_at > UTC_TIMESTAMP(3)',
            [JSON.stringify(descriptor), stickerId, claims.sub],
          );
          if (!updated.affectedRows) throw new UploadError(404, 'not_found');
          await connection.commit();
        }
      } catch (error) {
        await connection.rollback().catch(() => undefined);
        throw error;
      } finally { connection.release(); }
      if (duplicate) {
        await this.discardUploaded(row.backend_id, row.key_prefix, descriptor);
        return duplicate;
      }
      if (limited) {
        await this.discardUploaded(row.backend_id, row.key_prefix, descriptor);
        throw new UploadError(409, 'sticker_limit_reached');
      }
      log('sticker', '表情上传校验完成', { request: String(ctx.state.requestId), sticker: stickerId,
        mode: this.storage.isLocal(row.backend_id) ? 'local' : 's3' });
      return this.libraryItem(descriptor);
    } finally { fileKey.fill(0); }
  }

  private async collect(ctx: Context, claims: AccessClaims): Promise<ImageAttachment> {
    await this.ensureUploadRate(ctx, claims);
    const body = await readJson(ctx);
    const mediaId = body.media_id;
    if (typeof mediaId !== 'string' || !uploadPattern.test(mediaId)) throw new UploadError(404, 'not_found');
    const [rows] = await this.pool.execute(
      'SELECT o.backend_id, o.key_prefix, o.descriptor FROM media_objects o ' +
      'JOIN messages m ON m.conversation_id = o.conversation_id AND m.seq = o.message_seq ' +
      'JOIN conversation_members member ON member.conversation_id = o.conversation_id ' +
      'JOIN users viewer ON viewer.account_id = member.account_id ' +
      'WHERE o.media_id = UUID_TO_BIN(?) AND member.account_id = UUID_TO_BIN(?) ' +
      "AND viewer.status = 'active' AND m.recalled_at IS NULL " +
      'AND (m.audience_account_id IS NULL OR m.audience_account_id = viewer.account_id)' + readableBy(this.pool,'viewer.account_id') + ' LIMIT 1',
      [mediaId, claims.sub],
    );
    const row = (rows as Location[])[0];
    if (!row) throw new UploadError(404, 'not_found');
    const source = parseDescriptor(row.descriptor);
    if (source.attachment.lottie) throw new UploadError(422, 'invalid_image');
    if (!source.key || !source.ready) throw new UploadError(409, 'media_rekey_required');
    const sourceKey = openVariant(this.mediaKey, 'media-key/' + mediaId, Buffer.from(source.key, 'base64'));
    try {
      const plain: Partial<Record<Variant, Buffer>> = {};
      for (const variant of variants) {
        const info = source.variants[variant];
        const objectKey = keyFor(row.key_prefix, variant);
        const ciphertext = await this.storage.get(row.backend_id, objectKey, info.size, info.sha256);
        if (!ciphertext) throw new UploadError(404, 'not_found');
        plain[variant] = openVariant(sourceKey, objectKey, ciphertext);
      }
      const original = plain.original!;
      const preview = plain.preview!;
      const identity = fingerprint(original);
      const existing = await this.findStickerByDigest(this.pool, claims.sub, identity.digest, identity.proof);
      if (existing) return existing.attachment;
      if (await this.readyCount(this.pool, claims.sub) >= MAX_STICKERS_PER_ACCOUNT) {
        throw new UploadError(409, 'sticker_limit_reached');
      }
      return await this.storeStickerFromPlain(claims.sub, source.attachment,
        original, preview, identity.digest, identity.proof);
    } finally { sourceKey.fill(0); }
  }

  private async reuseMedia(ownerId: string, conversationId: string, attachment: ImageAttachment,
    digest: string, proof: string, previewDigest?: string, sealedOutline?: string): Promise<ImageAttachment | null> {
    // Both encrypted variants share a key prefix. Reuse the pair only when the cover also matches.
    const [matches] = await this.pool.execute(
      'SELECT BIN_TO_UUID(media_id) AS id, backend_id, key_prefix, descriptor FROM media_objects ' +
      "WHERE descriptor->>'$.digest' = ? AND descriptor->>'$.proof' = ? AND descriptor->>'$.ready' = 'true' " +
      'AND (message_seq IS NOT NULL OR expires_at > UTC_TIMESTAMP(3)) ' +
      (previewDigest ? "AND descriptor->>'$.previewDigest' = ? " : '') +
      "ORDER BY (backend_id = 'local') DESC, media_id DESC LIMIT 1", previewDigest ? [digest, proof, previewDigest] : [digest, proof],
    );
    const source = (matches as Array<Location & { id: string }>)[0];
    if (!source) return null;
    const data = parseDescriptor(source.descriptor);
    if (!data.ready || !data.key || !await this.storage.verifyForReuse(source.backend_id, source.key_prefix, data.variants)) return null;
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute(
        'SELECT backend_id, key_prefix, descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) ' +
        'AND (message_seq IS NOT NULL OR expires_at > UTC_TIMESTAMP(3)) FOR UPDATE', [source.id],
      );
      const row = (rows as Location[])[0];
      const d = row ? parseDescriptor(row.descriptor) : undefined;
      if (!row || !d?.ready || !d.key || d.digest !== digest || d.proof !== proof
        || (previewDigest && d.previewDigest !== previewDigest)
        || row.backend_id !== source.backend_id || row.key_prefix !== source.key_prefix || !sameMediaVariants(d.variants, data.variants)
        || d.attachment.mime !== attachment.mime || d.attachment.bytes !== attachment.bytes || d.attachment.width !== attachment.width || d.attachment.height !== attachment.height) {
        await connection.rollback();
        return null;
      }
      d.key = this.rewrapMedia(source.id, attachment.id, d.key);
      d.attachment = attachment;
      if (sealedOutline) d.sealedOutline = sealedOutline;
      else delete d.sealedOutline;
      await connection.execute(
        'INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at) ' +
        'VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)',
        [attachment.id, conversationId, ownerId, row.backend_id, row.key_prefix, JSON.stringify(d), stagedLifetimeMs * 1000],
      );
      await connection.commit();
      return attachment;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally { connection.release(); }
  }

  private async materialize(ctx: Context, claims: AccessClaims, stickerId: string): Promise<ImageAttachment> {
    const body = await readJson(ctx);
    const conversationId = body.conversation_id;
    if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 64) throw new UploadError(400, 'invalid_request');
    await this.ensureCanMaterialize(ctx, claims, conversationId);
    this.activeUploads++;
    try {
      const pack = packAsset.test(stickerId) ? await this.packs.location(stickerId, claims.sub) : undefined;
      const row = pack ?? await this.authorizeSticker(claims.sub, stickerId);
      const descriptor = row.descriptor;
      if (!descriptor.key || !descriptor.ready) throw new UploadError(404, 'not_found');
      const now = Date.now();
      const mediaId = imageId(now);
      const attachment: ImageAttachment = {
        id: mediaId, kind: 'image', presentation: 'sticker', width: descriptor.attachment.width, height: descriptor.attachment.height,
        bytes: descriptor.attachment.bytes, mime: descriptor.attachment.mime,
        ...(descriptor.attachment.lottie ? { lottie: descriptor.attachment.lottie } : {}),
      };
      const { outline } = this.libraryItem(descriptor);
      const sealedOutline = outline ? sealMediaOutline(this.mediaKey, mediaId, outline) : undefined;
      const knownDigest = descriptor.digest;
      const knownProof = descriptor.proof;
      if (knownDigest && knownProof) {
        await checkCapacity(this.pool, claims.sub, attachment.bytes, knownDigest);
        const reused = await this.reuseMedia(claims.sub, conversationId, attachment, knownDigest, knownProof, descriptor.previewDigest, sealedOutline);
        if (reused) {
          log('sticker', '表情消息复用已有媒体', { request: String(ctx.state.requestId), media: mediaId });
          return reused;
        }
      } else {
        await checkCapacity(this.pool, claims.sub, attachment.bytes);
      }
      const stickerKey = openVariant(this.key, 'sticker-key/' + stickerId, Buffer.from(descriptor.key, 'base64'));
      try {
        const plain: Partial<Record<Variant, Buffer>> = {};
        for (const variant of variants) {
          const info = descriptor.variants[variant];
          const oldKey = keyFor(row.key_prefix, variant);
          const ciphertext = pack ? pack.objects[variant]
            : await this.storage.get(info.backend ?? row.backend_id, oldKey, info.size, info.sha256);
          if (!ciphertext) throw new UploadError(404, 'not_found');
          plain[variant] = openVariant(stickerKey, oldKey, ciphertext);
        }
        const original = plain.original!;
        const preview = plain.preview!;
        const identity = knownDigest && knownProof ? { digest: knownDigest, proof: knownProof } : fingerprint(original);
        const keyPrefix = ['media', new Date(now).toISOString().slice(0, 7), mediaId.slice(-2), mediaId].join('/');
        const fileKey = randomBytes(32);
        const blobs = variants.map(variant => {
          const key = keyFor(keyPrefix, variant);
          return { key, bytes: sealVariant(fileKey, key, variant === 'original' ? original : preview) };
        });
        const sealedKey = sealVariant(this.mediaKey, 'media-key/' + mediaId, fileKey).toString('base64');
        fileKey.fill(0);
        const info = (bytes: Buffer) => ({ size: bytes.length, sha256: sha256(bytes) });
        const mediaDescriptor: Descriptor = {
          attachment, digest: identity.digest, proof: identity.proof, key: sealedKey, ready: true,
          ...(descriptor.previewDigest ? { previewDigest: descriptor.previewDigest } : {}),
          ...(sealedOutline ? { sealedOutline } : {}),
          variants: { original: info(blobs[0]!.bytes), preview: info(blobs[1]!.bytes) },
        };
        const backendId = await this.storage.put(blobs);
        try {
          await this.pool.execute<ResultSetHeader>(
            'INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at) ' +
            'VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)',
            [mediaId, conversationId, claims.sub, backendId, keyPrefix, JSON.stringify(mediaDescriptor), stagedLifetimeMs * 1000],
          );
        } catch (error) {
          await this.storage.discard(backendId, blobs.map(blob => blob.key)).catch(() => log('sticker', '表情物化对象清理失败'));
          throw error;
        }
        log('sticker', '已物化表情消息', { request: String(ctx.state.requestId), media: mediaId,
          backend: this.storage.isLocal(backendId) ? 'local' : 's3' });
        return attachment;
      } finally { stickerKey.fill(0); }
    } finally { this.activeUploads--; }
  }

  private async remove(ctx: Context, claims: AccessClaims, stickerId: string): Promise<void> {
    const [rows] = await this.pool.execute(
      'SELECT backend_id, key_prefix, descriptor, ready FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) LIMIT 1',
      [stickerId, claims.sub],
    );
    const row = (rows as StickerRow[])[0];
    if (!row) throw new UploadError(404, 'not_found');
    const descriptor = parseDescriptor(row.descriptor);
    await this.pool.execute('DELETE FROM stickers WHERE sticker_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?)', [stickerId, claims.sub]);
    for (const variant of variants) {
      const key = keyFor(row.key_prefix, variant);
      const uploadId = descriptor.variants[variant].uploadId;
      if (uploadId) await this.storage.abortMultipart(row.backend_id, key, uploadId).catch(() => undefined);
    }
    await this.storage.discard(row.backend_id, variants.map(variant => keyFor(row.key_prefix, variant)))
      .catch(() => log('sticker', '表情对象清理失败', { sticker: stickerId }));
    log('sticker', '已删除表情', { request: String(ctx.state.requestId), sticker: stickerId });
  }
}
