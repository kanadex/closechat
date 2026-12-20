/*
 * Accepts bounded raster images, strips source metadata and stores authenticated variants.
 * Uploads are scoped to a conversation and become readable only after a message claims them.
 */
import { readableBy } from '../plugins/loader.ts';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { Context } from 'koa';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import sharp from 'sharp';
import { EP } from '@closechat/shared/endpoints';
import { MAX_IMAGE_UPLOAD_BYTES, type ImageAttachment, type ImageDownloadTicket } from '@closechat/shared/protocol';
import type { DeviceKeyStore, MessageStore } from '@closechat/shared/chat-store';
import type { AdmissionLimiter } from '../rate-limit.ts';
import type { AccessClaims } from '../session.ts';
import { log } from '../log.ts';
import type { MediaStorage, UploadTarget } from './storage.ts';
import { checkCapacity, claimExpired, cloudFiles, compactDuplicates } from './cloud.ts';

export const maxPixels = 24_000_000;
export const stagedLifetimeMs = 60 * 60 * 1000;
export const uploadPattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
export const variants = ['original', 'preview'] as const;
export type Variant = typeof variants[number];
type VariantInfo = { size: number; sha256: string; uploadId?: string };
export interface Descriptor {
  attachment: ImageAttachment;
  variants: Record<Variant, VariantInfo>;
  key?: string;
  ready?: boolean;
  digest?: string;
  proof?: string;
}

export function fingerprint(bytes: Buffer) {
  return {
    digest: createHash('sha256').update(bytes).digest('hex'),
    proof: createHash('sha256').update('closechat/media/proof/v1:').update(bytes).digest('hex'),
  };
}
interface Location {
  conversation?: string;
  seq?: number;
  backend_id: string;
  key_prefix: string;
  descriptor: Descriptor;
}

export function imageId(now: number): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function keyFor(prefix: string, variant: Variant): string {
  return prefix + '/' + variant + '.enc';
}

export function deriveMediaKey(messageKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(messageKey, 'base64url'), '', 'closechat/media/v1', 32));
}

export function sealVariant(key: Buffer, objectKey: string, body: Buffer): Buffer {
  const version = Buffer.from([1]);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.concat([version, Buffer.from(objectKey)]));
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([version, nonce, cipher.getAuthTag(), ciphertext]);
}

export function openVariant(key: Buffer, objectKey: string, body: Buffer): Buffer {
  if (body[0] !== 1 || body.length <= 29) throw new Error('invalid_media_ciphertext');
  const cipher = createDecipheriv('aes-256-gcm', key, body.subarray(1, 13));
  cipher.setAAD(Buffer.concat([body.subarray(0, 1), Buffer.from(objectKey)]));
  cipher.setAuthTag(body.subarray(13, 29));
  return Buffer.concat([cipher.update(body.subarray(29)), cipher.final()]);
}

export async function normalizeImage(bytes: Buffer) {
  const source = sharp(bytes, { failOn: 'warning', limitInputPixels: maxPixels });
  const metadata = await source.metadata();
  if (!metadata.format || !['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) !== 1) {
    throw new Error('invalid_image');
  }
  const oriented = source.rotate();
  const original = await oriented.clone().resize({
    width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true,
  }).webp({ quality: 87 }).toBuffer({ resolveWithObject: true });
  const preview = await oriented.resize({
    width: 512, height: 512, fit: 'inside', withoutEnlargement: true,
  }).webp({ quality: 76 }).toBuffer();
  return { original, preview };
}

export class UploadError extends Error {
  readonly status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export async function readJson(ctx: Context): Promise<Record<string, unknown>> {
  if (!ctx.is('application/json') || (ctx.get('content-encoding') && ctx.get('content-encoding') !== 'identity')) {
    throw new UploadError(415, 'unsupported_media_request');
  }
  let raw = '';
  for await (const chunk of ctx.req as AsyncIterable<Buffer>) {
    raw += chunk.toString('utf8');
    if (raw.length > 64 * 1024) throw new UploadError(413, 'body_too_large');
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new UploadError(400, 'invalid_request'); }
}

export async function readUpload(ctx: Context): Promise<Buffer> {
  const length = Number(ctx.get('content-length'));
  if (!ctx.is('application/octet-stream') || (ctx.get('content-encoding') && ctx.get('content-encoding') !== 'identity')) {
    throw new UploadError(415, 'unsupported_image_upload');
  }
  if (!Number.isSafeInteger(length) || length < 1) throw new UploadError(411, 'image_length_required');
  if (length > MAX_IMAGE_UPLOAD_BYTES + 64) throw new UploadError(413, 'image_too_large');
  const bytes = Buffer.alloc(length);
  let offset = 0;
  const deadline = setTimeout(() => ctx.req.destroy(new Error('image_upload_timeout')), 30_000);
  try {
    for await (const chunk of ctx.req as AsyncIterable<Buffer>) {
      if (offset + chunk.length > length) throw new UploadError(413, 'image_too_large');
      offset += chunk.copy(bytes, offset);
    }
  } finally {
    clearTimeout(deadline);
  }
  if (offset !== length) throw new UploadError(400, 'incomplete_image_upload');
  return bytes;
}

type ImageStore = Pick<MessageStore, 'participants' | 'isFriend'> & Pick<DeviceKeyStore, 'sealForDevice'>
  & {plugins?:{displays:Pick<import('../plugins/display.ts').DisplayGrants,'resolve'>}};

export class ChatImages {
  private readonly pool: Pool;
  private readonly chat: ImageStore;
  private readonly storage: MediaStorage;
  private readonly admission: Pick<AdmissionLimiter, 'mediaUpload' | 'mediaDownload'>;
  private readonly key: Buffer;
  private readonly downloadMode: 'direct' | 'relay';
  private activeUploads = 0;
  private activeReads = 0;
  private cleanupTimer?: NodeJS.Timeout;
  private cleanupTask?: Promise<void>;
  private cursor = '00000000-0000-0000-0000-000000000000';

  constructor(pool: Pool, chat: ImageStore, storage: MediaStorage,
    admission: Pick<AdmissionLimiter, 'mediaUpload' | 'mediaDownload'>, messageKey: string, downloadMode: 'direct' | 'relay' = 'direct') {
    this.pool = pool;
    this.chat = chat;
    this.storage = storage;
    this.admission = admission;
    this.downloadMode = downloadMode;
    this.key = deriveMediaKey(messageKey);
  }

  async start(): Promise<void> {
    await this.storage.start();
    this.cleanupTimer = setInterval(() => {
      this.cleanupTask ??= this.cleanExpired()
        .catch(() => log('media', '清理过期上传失败，将在下一轮重试'))
        .finally(() => { delete this.cleanupTask; });
    }, 5 * 60 * 1000).unref();
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    await this.cleanupTask;
    await this.storage.close();
  }

  private rewrap(source: string, target: string, sealed: string): string {
    const key = openVariant(this.key, 'media-key/' + source, Buffer.from(sealed, 'base64'));
    try { return sealVariant(this.key, 'media-key/' + target, key).toString('base64'); }
    finally { key.fill(0); }
  }

  private async backfill(): Promise<void> {
    const [rows] = await this.pool.execute(
      'SELECT BIN_TO_UUID(media_id) AS id, backend_id, key_prefix, descriptor FROM media_objects ' +
      "WHERE message_seq IS NOT NULL AND media_id > UUID_TO_BIN(?) AND descriptor->>'$.ready' = 'true' " +
      "AND (descriptor->'$.digest' IS NULL OR descriptor->'$.proof' IS NULL) ORDER BY media_id LIMIT 12", [this.cursor]);
    if (!(rows as Location[]).length) this.cursor = '00000000-0000-0000-0000-000000000000';
    for (const row of rows as Array<Location & { id: string }>) {
      this.cursor = row.id;
      try {
        const d: Descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) : row.descriptor;
        if (!d.key) continue;
        const object = keyFor(row.key_prefix, 'original');
        const { size, sha256 } = d.variants.original;
        const bytes = await this.storage.get(row.backend_id, object, size, sha256);
        if (!bytes) throw new Error('media_not_found');
        const key = openVariant(this.key, 'media-key/' + row.id, Buffer.from(d.key, 'base64'));
        try {
          const { digest, proof } = fingerprint(openVariant(key, object, bytes));
          await this.pool.execute(
            "UPDATE media_objects SET descriptor = JSON_SET(descriptor, '$.digest', ?, '$.proof', ?) " +
            'WHERE media_id = UUID_TO_BIN(?) AND backend_id = ? AND key_prefix = ? AND message_seq IS NOT NULL',
            [digest, proof, row.id, row.backend_id, row.key_prefix]);
        } finally { key.fill(0); }
      } catch { log('media', '历史图片摘要回填失败', { media: row.id }); }
    }
  }

  async cleanExpired(): Promise<void> {
    await this.backfill().catch(() => log('media', '历史图片回填将在下一轮重试'));
    await compactDuplicates(this.pool, this.storage, this.rewrap.bind(this))
      .catch(() => log('media', '图片合并将在下一轮重试'));
    const [rows] = await this.pool.execute(
      'SELECT BIN_TO_UUID(media_id) AS id, backend_id, key_prefix, descriptor FROM media_objects WHERE message_seq IS NULL AND expires_at <= UTC_TIMESTAMP(3) ORDER BY expires_at LIMIT 20',
    );
    const results = await Promise.allSettled((rows as Array<Location & { id: string }>).map(async (row) => {
      if (!await claimExpired(this.pool, row.id, row.backend_id, row.key_prefix)) return;
      const descriptor: Descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) : row.descriptor;
      await Promise.all(variants.map(variant => {
        const uploadId = descriptor.variants[variant].uploadId;
        return uploadId ? this.storage.abortMultipart(row.backend_id, keyFor(row.key_prefix, variant), uploadId) : undefined;
      }));
      await this.storage.discard(row.backend_id, variants.map(variant => keyFor(row.key_prefix, variant)));
      await this.pool.execute('DELETE FROM media_objects WHERE media_id = UUID_TO_BIN(?) AND message_seq IS NULL AND expires_at <= UTC_TIMESTAMP(3)', [row.id]);
    }));
    if (results.some(result => result.status === 'rejected')) throw new Error('media_cleanup_incomplete');
  }

  async handle(ctx: Context, claims: AccessClaims, path: string): Promise<boolean> {
    const parts = path.slice(EP.media.root.length + 1).split('/');
    const [first, second, third, fourth] = parts;
    try {
      if (path === EP.cloudFiles && ctx.method === 'POST') {
        ctx.set('Cache-Control', 'no-store');
        const page = await cloudFiles(this.pool, claims.sub, await readJson(ctx));
        const packet = await this.chat.sealForDevice(claims.deviceId, Buffer.from(JSON.stringify(page)));
        ctx.body = { code: 0, message: 'ok', data: { packet } };
        return true;
      }
      if (!first || !second || parts.length > 4) return false;
      if (ctx.method === 'POST' && first === 'uploads' && third === 'init' && parts.length === 3) {
        if (!uploadPattern.test(second)) return false;
        ctx.status = 201;
        ctx.body = { code: 0, message: 'ok', data: await this.init(ctx, claims, second) };
        return true;
      }
      if (ctx.method === 'POST' && first === 'uploads' && third === 'complete' && parts.length === 3) {
        if (!uploadPattern.test(second)) return false;
        ctx.body = { code: 0, message: 'ok', data: await this.complete(ctx, claims, second) };
        return true;
      }
      if (ctx.method === 'PUT' && first === 'uploads' && parts.length === 3
        && (third === 'preview' || third === 'original') && uploadPattern.test(second)) {
        await this.putLocal(ctx, claims, second, third);
        ctx.status = 204;
        return true;
      }
      if (ctx.method === 'POST' && first === 'uploads' && parts.length === 2 && uploadPattern.test(second)) {
        const attachment = await this.upload(ctx, claims, second);
        ctx.status = 201;
        ctx.body = { code: 0, message: 'ok', data: attachment };
        return true;
      }
      if (ctx.method === 'GET' && uploadPattern.test(first) && (second === 'preview' || second === 'original')
          && (parts.length === 2 || (parts.length === 3 && third === 'ticket'))) {
        const display=ctx.get('x-closechat-display');
        const media = await this.authorizeDownload(claims, first, display);
        if (third === 'ticket') {
          await this.admitDownload(ctx, claims.sub, false);
          ctx.body = { code: 0, message: 'ok', data: { ciphertext: await this.downloadTicket(claims, first, second, media, display) } };
          return true;
        }
        await this.admitDownload(ctx, claims.sub, true);
        if (this.activeReads >= 24) throw new UploadError(503, 'media_read_busy');
        this.activeReads++;
        try {
          const info = media.descriptor.variants[second];
          const ciphertext = await this.storage.get(media.backend_id, keyFor(media.key_prefix, second), info.size, info.sha256);
          if (!ciphertext) throw new UploadError(404, 'not_found');
          await this.authorizeDownload(claims, first, display);
          ctx.body = ciphertext;
        } finally { this.activeReads--; }
        ctx.type = 'application/octet-stream';
        ctx.set('x-content-type-options', 'nosniff');
        return true;
      }
      return false;
    } catch (error) {
      if (path === EP.cloudFiles && error instanceof Error && !(error instanceof UploadError)) {
        const codes = new Map([['invalid_request', 400], ['not_found', 404], ['references_changed', 409], ['message_upgrade_pending', 409]]);
        const status = codes.get(error.message);
        if (status) error = new UploadError(status, error.message);
      }
      if (error instanceof Error && error.message === 'quota_exceeded') error = new UploadError(409, error.message);
      if (!(error instanceof UploadError)) {
        log('media', '媒体请求失败', { request: String(ctx.state.requestId) });
        throw error;
      }
      if (first === 'uploads') log('media', '上传请求被拒绝', { request: String(ctx.state.requestId), stage: third ?? 'relay', code: error.message });
      if (first && second && error.message === 'media_rekey_required') {
        log('media', '旧图片尚未轮换', { request: String(ctx.state.requestId), media: first, variant: second, stage: third ?? 'relay' });
      }
      ctx.status = error.status;
      ctx.body = { code: error.message, message: error.message, data: null, request_id: ctx.state.requestId };
      return true;
    }
  }

  private async ensureCanUpload(ctx: Context, claims: AccessClaims, conversationId: string): Promise<void> {
    if (!(await this.chat.participants(conversationId)).includes(claims.sub)) throw new UploadError(404, 'not_found');
    if (!await this.chat.isFriend(claims.sub, conversationId)) throw new UploadError(403, 'not_friends');
    const limit = await this.admission.mediaUpload(ctx.req.socket.remoteAddress ?? '127.0.0.1', claims.sub);
    if (!limit.allowed) {
      ctx.set('retry-after', String(limit.retryAfterSeconds));
      throw new UploadError(429, 'rate_limited');
    }
    if (this.activeUploads >= 4) throw new UploadError(503, 'media_upload_busy');
  }

  private async reuse(owner: string, conversation: string, attachment: ImageAttachment, digest: string, proof: string, localOnly = false) {
    const [matches] = await this.pool.execute(
      `SELECT BIN_TO_UUID(media_id) AS id, backend_id, key_prefix, descriptor FROM media_objects
       WHERE descriptor->>'$.digest'=? AND descriptor->>'$.proof'=? AND descriptor->>'$.ready'='true'
       AND (message_seq IS NOT NULL OR expires_at > UTC_TIMESTAMP(3)) AND (?=0 OR backend_id='local')
       ORDER BY (backend_id='local') DESC, media_id DESC LIMIT 1`, [digest, proof, Number(localOnly)]);
    const source = (matches as (Location & { id: string })[])[0];
    if (!source) return null;
    const data: Descriptor = typeof source.descriptor === 'string' ? JSON.parse(source.descriptor) : source.descriptor;
    if (!await this.storage.verifyLocation(source.backend_id, source.key_prefix, data.variants)) return null;
    // Lock just the candidate, then recheck after any concurrent GC or relocation.
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute(
        'SELECT backend_id, key_prefix, descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) ' +
        'AND (message_seq IS NOT NULL OR expires_at > UTC_TIMESTAMP(3)) FOR UPDATE', [source.id]);
      const row = (rows as Location[])[0];
      const d: Descriptor | undefined = typeof row?.descriptor === 'string' ? JSON.parse(row.descriptor) : row?.descriptor;
      if (!row || !d?.ready || !d.key || d.digest !== digest || d.proof !== proof
        || row.backend_id !== source.backend_id || row.key_prefix !== source.key_prefix
        || d.attachment.bytes !== attachment.bytes || d.attachment.width !== attachment.width || d.attachment.height !== attachment.height) {
        await conn.rollback();
        return null;
      }
      d.key = this.rewrap(source.id, attachment.id, d.key);
      d.attachment = attachment;
      await conn.execute(
        'INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)',
        [attachment.id, conversation, owner, row.backend_id, row.key_prefix, JSON.stringify(d), stagedLifetimeMs * 1000]);
      await conn.commit();
      return attachment;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally { conn.release(); }
  }

  private async init(ctx: Context, claims: AccessClaims, conversationId: string) {
    await this.ensureCanUpload(ctx, claims, conversationId);
    const body = await readJson(ctx);
    const width = Number(body.width);
    const height = Number(body.height);
    const variantsBody = body.variants as Record<string, unknown> | undefined;
    const originalSize = Number((variantsBody?.original as Record<string, unknown> | undefined)?.size);
    const previewSize = Number((variantsBody?.preview as Record<string, unknown> | undefined)?.size);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
      || width > 8192 || height > 8192 || width * height > maxPixels) throw new UploadError(422, 'invalid_image');
    if (!Number.isSafeInteger(originalSize) || !Number.isSafeInteger(previewSize)
      || originalSize < 29 || previewSize < 29 || originalSize > MAX_IMAGE_UPLOAD_BYTES + 29
      || previewSize > MAX_IMAGE_UPLOAD_BYTES + 29) throw new UploadError(422, 'invalid_image');
    const now = Date.now();
    const id = imageId(now);
    const keyPrefix = ['media', new Date(now).toISOString().slice(0, 7), id.slice(-2), id].join('/');
    const fileKey = randomBytes(32);
    const sealedKey = sealVariant(this.key, 'media-key/' + id, fileKey).toString('base64');
    const attachment: ImageAttachment = {
      id, kind: 'image', width, height, bytes: originalSize - 29, mime: 'image/webp',
    };
    const { digest, proof } = body;
    const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (valid(digest) && valid(proof)) {
      await checkCapacity(this.pool, claims.sub, attachment.bytes, digest);
      const reused = await this.reuse(claims.sub, conversationId, attachment, digest, proof, body.local === true);
      if (reused) return { attachment: reused };
    } else await checkCapacity(this.pool, claims.sub, attachment.bytes);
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
      return { size, url: target.url ?? EP.media.uploadPart(id, variant) };
    }
    const uploads = { original: uploadFor('original', plan.targets[0]!), preview: uploadFor('preview', plan.targets[1]!) };
    try {
      await this.pool.execute<ResultSetHeader>(
        'INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)',
        [id, conversationId, claims.sub, plan.backendId, keyPrefix, JSON.stringify(descriptor), stagedLifetimeMs * 1000],
      );
    } catch (error) {
      await Promise.allSettled(plan.targets.map(target => 'uploadId' in target
        ? this.storage.abortMultipart(plan.backendId, target.key, target.uploadId).catch(() => log('media', '未登记的分片上传清理失败')) : undefined));
      throw error;
    }
    log('media', '已签发图片上传', { request: String(ctx.state.requestId), media: id,
      mode: plan.local ? 'local' : plan.targets.some(target => 'uploadId' in target) ? 's3_multipart' : 's3_put' });
    return { media_id: id, key: fileKey.toString('base64'), key_prefix: keyPrefix, mode: plan.local ? 'local' : 's3', uploads };
  }

  private async complete(ctx: Context, claims: AccessClaims, mediaId: string): Promise<ImageAttachment> {
    const body = await readJson(ctx);
    const hashes = body.sha256 as Record<string, unknown> | undefined;
    const originalHash = typeof hashes?.original === 'string' ? hashes.original : '';
    const previewHash = typeof hashes?.preview === 'string' ? hashes.preview : '';
    if (!/^[a-f0-9]{64}$/.test(originalHash) || !/^[a-f0-9]{64}$/.test(previewHash)) throw new UploadError(400, 'invalid_request');
    const [rows] = await this.pool.execute(
      'SELECT backend_id, key_prefix, descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) AND message_seq IS NULL AND expires_at > UTC_TIMESTAMP(3) LIMIT 1',
      [mediaId, claims.sub],
    );
    const row = (rows as Location[])[0];
    if (!row) throw new UploadError(404, 'not_found');
    const descriptor: Descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) : row.descriptor;
    const fileKey = descriptor.key
      ? openVariant(this.key, 'media-key/' + mediaId, Buffer.from(descriptor.key, 'base64')) : this.key;
    const hashesFor: Record<Variant, string> = { original: originalHash, preview: previewHash };
    if (descriptor.ready) {
      if (variants.some(variant => descriptor.variants[variant].sha256 !== hashesFor[variant])) throw new UploadError(409, 'invalid_request');
      return descriptor.attachment;
    }
    for (const variant of variants) {
      const key = keyFor(row.key_prefix, variant);
      const info = descriptor.variants[variant];
      if (info.uploadId) await this.storage.completeMultipart(row.backend_id, key, info.size, info.uploadId);
      const bytes = await this.storage.get(row.backend_id, key, info.size, hashesFor[variant]);
      if (!bytes) throw new UploadError(404, 'not_found');
      const decoded = openVariant(fileKey, key, bytes);
      const plain = await sharp(decoded, { failOn: 'warning', limitInputPixels: maxPixels }).metadata();
      if (plain.format !== 'webp' || !plain.width || !plain.height
        || (variant === 'original' && (plain.width !== descriptor.attachment.width || plain.height !== descriptor.attachment.height))) {
        throw new UploadError(422, 'invalid_image');
      }
      if (variant === 'original') Object.assign(descriptor, fingerprint(decoded));
      info.sha256 = hashesFor[variant];
      delete info.uploadId;
    }
    descriptor.ready = true;
    await checkCapacity(this.pool, claims.sub, descriptor.attachment.bytes, descriptor.digest);
    const [updated] = await this.pool.execute<ResultSetHeader>(
      'UPDATE media_objects SET descriptor = ? WHERE media_id = UUID_TO_BIN(?) AND message_seq IS NULL AND expires_at > UTC_TIMESTAMP(3)',
      [JSON.stringify(descriptor), mediaId],
    );
    if (!updated.affectedRows) throw new UploadError(404, 'not_found');
    log('media', '图片上传校验完成', { request: String(ctx.state.requestId), media: mediaId,
      mode: this.storage.isLocal(row.backend_id) ? 'local' : 's3' });
    return descriptor.attachment;
  }

  private async putLocal(ctx: Context, claims: AccessClaims, mediaId: string, variant: Variant): Promise<void> {
    const [rows] = await this.pool.execute(
      'SELECT backend_id, key_prefix, descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) AND owner_id = UUID_TO_BIN(?) AND message_seq IS NULL AND expires_at > UTC_TIMESTAMP(3) LIMIT 1',
      [mediaId, claims.sub],
    );
    const row = (rows as Location[])[0];
    if (!row || !this.storage.isLocal(row.backend_id)) throw new UploadError(404, 'not_found');
    const descriptor: Descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) : row.descriptor;
    if (descriptor.ready) throw new UploadError(409, 'invalid_request');
    const info = descriptor.variants[variant];
    const bytes = await readUpload(ctx);
    if (bytes.length !== info.size) throw new UploadError(400, 'invalid_request');
    await this.storage.writeLocal(keyFor(row.key_prefix, variant), bytes);
  }

  private async upload(ctx: Context, claims: AccessClaims, conversationId: string): Promise<ImageAttachment> {
    await this.ensureCanUpload(ctx, claims, conversationId);
    this.activeUploads++;
    try {
      const bytes = await readUpload(ctx);
      const normalized = await normalizeImage(bytes).catch(() => null);
      if (!normalized || normalized.original.data.length > MAX_IMAGE_UPLOAD_BYTES) throw new UploadError(422, 'invalid_image');
      const now = Date.now();
      const id = imageId(now);
      const keyPrefix = ['media', new Date(now).toISOString().slice(0, 7), id.slice(-2), id].join('/');
      const attachment: ImageAttachment = {
        id, kind: 'image', width: normalized.original.info.width, height: normalized.original.info.height,
        bytes: normalized.original.data.length, mime: 'image/webp',
      };
      const identity = fingerprint(normalized.original.data);
      await checkCapacity(this.pool, claims.sub, attachment.bytes, identity.digest);
      const reused = await this.reuse(claims.sub, conversationId, attachment, identity.digest, identity.proof);
      if (reused) return reused;
      const fileKey = randomBytes(32);
      const sealedKey = sealVariant(this.key, 'media-key/' + id, fileKey).toString('base64');
      const blobs = variants.map(variant => {
        const key = keyFor(keyPrefix, variant);
        const source = variant === 'original' ? normalized.original.data : normalized.preview;
        return { key, bytes: sealVariant(fileKey, key, source) };
      });
      const info = ({ bytes }: typeof blobs[number]) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      fileKey.fill(0);
      const descriptor: Descriptor = { attachment, ...identity, key: sealedKey, ready: true, variants: { original: info(blobs[0]!), preview: info(blobs[1]!) } };
      const backendId = await this.storage.put(blobs);
      try {
        await this.pool.execute<ResultSetHeader>(
          'INSERT INTO media_objects (media_id, conversation_id, owner_id, backend_id, key_prefix, descriptor, expires_at) VALUES (UUID_TO_BIN(?), UUID_TO_BIN(?), UUID_TO_BIN(?), ?, ?, ?, UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND)',
          [id, conversationId, claims.sub, backendId, keyPrefix, JSON.stringify(descriptor), stagedLifetimeMs * 1000],
        );
      } catch (error) {
        await this.storage.discard(backendId, blobs.map(blob => blob.key)).catch(() => log('media', '未登记对象清理失败'));
        throw error;
      }
      log('media', '图片经服务端上传', { request: String(ctx.state.requestId), media: id,
        backend: this.storage.isLocal(backendId) ? 'local' : 's3' });
      return attachment;
    } finally {
      this.activeUploads--;
    }
  }

  private async admitDownload(ctx: Context, accountId: string, relay: boolean): Promise<void> {
    const allowance = await this.admission.mediaDownload(ctx.req.socket.remoteAddress ?? '127.0.0.1', accountId, relay);
    if (allowance.allowed) return;
    ctx.set('retry-after', String(allowance.retryAfterSeconds));
    throw new UploadError(429, 'rate_limited');
  }

  private async authorizeDownload(claims: AccessClaims, mediaId: string, display:string): Promise<Location> {
    const grant=display ? this.chat.plugins?.displays.resolve(claims,display,mediaId) : undefined;
    if(display && !grant)throw new UploadError(404,'not_found');
    // An explicit grant never falls back to ambient access. Recheck the exact row and all guards.
    const guard='g.account_id=viewer.account_id AND g.conversation_id=m.conversation_id AND g.seq=m.seq';
    const access=grant ? ` AND m.conversation_id=UUID_TO_BIN(?) AND m.seq=?
      AND COALESCE((SELECT revision FROM plugin_registry WHERE slot=1),0)=?
      AND EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guard} AND g.plugin_id=?)
      AND NOT EXISTS(SELECT 1 FROM plugin_guards g WHERE ${guard} AND g.plugin_id<>?)
      AND NOT EXISTS(SELECT 1 FROM message_visibility v WHERE v.account_id=viewer.account_id
        AND v.conversation_id=m.conversation_id AND v.seq=m.seq AND v.deleted_at IS NOT NULL)`
      : readableBy(this.pool,'viewer.account_id');
    const [rows] = await this.pool.execute(
      'SELECT BIN_TO_UUID(o.conversation_id) conversation,o.message_seq seq,o.backend_id, o.key_prefix, o.descriptor FROM media_objects o ' +
      'JOIN messages m ON m.conversation_id = o.conversation_id AND m.seq = o.message_seq ' +
      'JOIN conversation_members member ON member.conversation_id = o.conversation_id ' +
      'JOIN users viewer ON viewer.account_id = member.account_id ' +
      "WHERE o.media_id = UUID_TO_BIN(?) AND member.account_id = UUID_TO_BIN(?) AND viewer.status = 'active' AND m.recalled_at IS NULL AND (m.audience_account_id IS NULL OR m.audience_account_id = viewer.account_id)" + access,
      [mediaId, claims.sub, ...(grant?[grant.conversation,grant.seq,grant.catalog,grant.plugin,grant.plugin]:[])],
    );
    const row = (rows as Location[])[0];
    if (!row || (display && !this.chat.plugins?.displays.resolve(claims,display,mediaId))) throw new UploadError(404, 'not_found');
    row.descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) as Descriptor : row.descriptor;
    if (!row.descriptor.key) throw new UploadError(409, 'media_rekey_required');
    return row;
  }

  private async downloadTicket(claims: AccessClaims, mediaId: string, variant: Variant, row: Location, display:string): Promise<string> {
    const objectKey = keyFor(row.key_prefix, variant);
    const info = row.descriptor.variants[variant];
    const directUrl = this.downloadMode === 'direct'
      ? await this.storage.signDownload(row.backend_id, objectKey).catch(() => null) : null;
    const key = openVariant(this.key, 'media-key/' + mediaId, Buffer.from(row.descriptor.key!, 'base64'));
    try {
      const ticket: ImageDownloadTicket = { media_id: mediaId, variant,
        ...(row.conversation && row.seq ? {source:{conversation:row.conversation,seq:Number(row.seq)}} : {}), key: key.toString('base64'),
        object_key: objectKey, size: info.size, sha256: info.sha256, direct_url: directUrl };
      const sealed = await this.chat.sealForDevice(claims.deviceId, Buffer.from(JSON.stringify(ticket)));
      await this.authorizeDownload(claims, mediaId, display);
      return sealed;
    } finally { key.fill(0); }
  }

  async rekeyLegacy(mediaId: string): Promise<boolean> {
    if (!uploadPattern.test(mediaId)) throw new Error('invalid_media_id');
    const [rows] = await this.pool.execute(
      'SELECT backend_id, key_prefix, descriptor FROM media_objects WHERE media_id = UUID_TO_BIN(?) AND message_seq IS NOT NULL', [mediaId]);
    const row = (rows as Location[])[0];
    if (!row) throw new Error('media_not_found');
    const descriptor: Descriptor = typeof row.descriptor === 'string' ? JSON.parse(row.descriptor) : row.descriptor;
    if (descriptor.key) return false;
    const now = Date.now();
    const generation = imageId(now);
    const prefix = ['media', new Date(now).toISOString().slice(0, 7), generation.slice(-2), generation].join('/');
    const key = randomBytes(32);
    try {
      const blobs = [];
      for (const variant of variants) {
        const oldKey = keyFor(row.key_prefix, variant);
        const info = descriptor.variants[variant];
        const ciphertext = await this.storage.get(row.backend_id, oldKey, info.size, info.sha256);
        if (!ciphertext) throw new Error('media_not_found');
        const plaintext = openVariant(this.key, oldKey, ciphertext);
        if (variant === 'original') Object.assign(descriptor, fingerprint(plaintext));
        const objectKey = keyFor(prefix, variant);
        try {
          const bytes = sealVariant(key, objectKey, plaintext);
          blobs.push({ key: objectKey, bytes });
          descriptor.variants[variant] = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
        } finally { plaintext.fill(0); }
      }
      descriptor.key = sealVariant(this.key, 'media-key/' + mediaId, key).toString('base64');
      descriptor.ready = true;
      const backend = await this.storage.put(blobs);
      try {
        for (const [index, variant] of variants.entries()) {
          const info = descriptor.variants[variant];
          if (!await this.storage.get(backend, blobs[index]!.key, info.size, info.sha256)) throw new Error('media_rekey_verification_failed');
        }
      } catch (error) {
        await this.storage.discard(backend, blobs.map(blob => blob.key)).catch(() => log('media', '轮换暂存对象清理失败'));
        throw error;
      }
      const [updated] = await this.pool.execute<ResultSetHeader>(
        'UPDATE media_objects SET backend_id = ?, key_prefix = ?, descriptor = ? WHERE media_id = UUID_TO_BIN(?) AND key_prefix = ?',
        [backend, prefix, JSON.stringify(descriptor), mediaId, row.key_prefix]);
      if (!updated.affectedRows) await this.storage.discard(backend, blobs.map(blob => blob.key));
      return Boolean(updated.affectedRows);
    } finally { key.fill(0); }
  }
}
