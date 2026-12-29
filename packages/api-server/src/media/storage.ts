/*
 * Stores immutable encrypted media under portable keys and keeps physical locations opaque.
 * The router selects a backend for new writes while historical reads resolve the recorded
 * backend independently of write health. Callers publish metadata only after all writes succeed.
 */
import { createHash, randomUUID } from 'node:crypto';
import { useMultipart } from '../env-command.ts';
import { link, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListPartsCommand, PutObjectCommand, S3Client,
  S3ServiceException, UploadPartCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { mediaDataRoot } from '../local-paths.ts';
import { log } from '../log.ts';
import { isOriginKey, MediaOrigins, type MediaOrigin, type OriginObject } from './origin.ts';

export interface MediaStore {
  readonly id: string;
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string, limit: number): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  probe(): Promise<void | 'restricted'>;
  presignPut?(key: string, size: number): Promise<string>;
  presignGet?(key: string): Promise<string>;
  startMultipart?(key: string, size: number): Promise<MultipartTarget>;
  completeMultipart?(key: string, size: number, uploadId: string): Promise<void>;
  abortMultipart?(key: string, uploadId: string): Promise<void>;
}

export interface MultipartTarget { uploadId: string; parts: Array<{ number: number; size: number; url: string }> }
export type UploadTarget = { key: string; url: string | null } | ({ key: string } & MultipartTarget);
export { multipartThreshold } from '../env-command.ts';
const multipartPartSize = 5 * 1024 * 1024;

function partLengths(size: number): number[] {
  return Array.from({ length: Math.ceil(size / multipartPartSize) }, (_, index) => Math.min(multipartPartSize, size - index * multipartPartSize));
}
export interface UploadPlan { backendId: string; local: boolean; targets: UploadTarget[] }

export interface MediaBlob {
  key: string;
  bytes: Buffer;
}

const validKey = /^(?:media|stickers|avatar|export|plugins)\/[0-9]{4}-(?:0[1-9]|1[0-2])\/[a-f0-9]{2}\/[a-f0-9-]{36}\/[a-z0-9_]+\.enc$/;
const cloudTimeout = 8_000;
const retryAfter = 30_000;
const failureThreshold = 3;
const uploadTtlSeconds = 900;
export const downloadTtlSeconds = 60;
type VariantInfo = Record<'original' | 'preview', { size: number; sha256: string }>;
const reuseWindowMs = 60_000;
const maxVerifiedLocations = 2048;

function locationKey(backend: string, prefix: string) {
  return JSON.stringify([backend, prefix]);
}

export function sameMediaVariants(a: VariantInfo, b: VariantInfo) {
  return a.original.size === b.original.size && a.original.sha256 === b.original.sha256 &&
    a.preview.size === b.preview.size && a.preview.sha256 === b.preview.sha256;
}

function objectKey(key: string): string {
  if (!validKey.test(key) && !isOriginKey(key)) throw new Error('invalid_media_key');
  return key;
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export class LocalMediaStore implements MediaStore {
  readonly id = 'local';

  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async probe(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    const segments = objectKey(key).split('/');
    const filename = segments.pop()!;
    const directory = resolve(this.root, ...segments);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = resolve(directory, '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true });
      await link(temporary, resolve(directory, filename));
    } finally {
      await unlink(temporary).catch(error => { if (!missingFile(error)) log('media', '本地暂存文件清理失败'); });
    }
  }

  async get(key: string, limit: number): Promise<Buffer | null> {
    try {
      const file = await open(resolve(this.root, ...objectKey(key).split('/')), 'r');
      try {
        const { size, mode } = await file.stat();
        if (size > limit || (mode & 0o170000) !== 0o100000) throw new Error('media_size_mismatch');
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
          if (!bytesRead) throw new Error('media_size_mismatch');
          offset += bytesRead;
        }
        return bytes;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (missingFile(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(resolve(this.root, ...objectKey(key).split('/')));
    } catch (error) {
      if (!missingFile(error)) throw error;
    }
  }
}

interface S3Location {
  endpoint: string;
  baseUrl: string;
  accessUrl: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
}

function safeHttpUrl(value: string, allowPath: boolean): string | null {
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (!allowPath && url.pathname !== '/') return null;
    return url.origin + (allowPath ? url.pathname.replace(/\/+$/, '') : '');
  } catch {
    return null;
  }
}

/**
 * SigV4 签名绑定源站主机与 /桶名/键。浏览器可以走绑定桶的自定义域名，
 * 但边缘回源会把主机换回源站并补回桶前缀，因此交付时只换主机、去掉桶前缀，
 * 查询串里的签名参数必须原样保留。见 docs/media/storage.md 的签名与交付说明。
 */
export function deliverOnPublicBase(signedUrl: string, base: string, bucket: string): string {
  if (!base) return signedUrl;
  let signed: URL;
  let target: URL;
  try { signed = new URL(signedUrl); target = new URL(base); } catch { return signedUrl; }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return signedUrl;
  const basePath = target.pathname.replace(/\/+$/, '');
  if (target.origin === signed.origin && !basePath) return signedUrl;
  const prefix = '/' + bucket + '/';
  const rest = signed.pathname.startsWith(prefix) ? signed.pathname.slice(bucket.length + 1) : signed.pathname;
  return target.origin + basePath + rest + signed.search;
}

function s3Location(input: Record<string, unknown>): S3Location {
  const { endpoint, bucket, region, forcePathStyle, accessKeyId, secretAccessKey } = input;
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl : '';
  const accessUrl = typeof input.accessUrl === 'string' ? input.accessUrl : '';
  if (typeof endpoint !== 'string'
    || typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
    || typeof region !== 'string' || !/^[a-z0-9-]{1,63}$/.test(region) || typeof forcePathStyle !== 'boolean'
    || typeof accessKeyId !== 'string' || !accessKeyId || typeof secretAccessKey !== 'string' || !secretAccessKey) {
    throw new Error('invalid_s3_configuration');
  }
  const endpointUrl = safeHttpUrl(endpoint, false);
  if (!endpointUrl) throw new Error('invalid_s3_endpoint');
  const publicBase = accessUrl.trim() || baseUrl.trim();
  const delivered = publicBase ? safeHttpUrl(publicBase, true) : '';
  if (publicBase && !delivered) throw new Error('invalid_s3_public_base');
  return { endpoint: endpointUrl, baseUrl: baseUrl.trim(), accessUrl: delivered ?? '', bucket, region, forcePathStyle, accessKeyId, secretAccessKey };
}

export class S3MediaStore implements MediaStore {
  readonly id: string;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicBase: string;

  constructor(location: S3Location) {
    const parsed = s3Location({ ...location });
    this.id = 's3-' + createHash('sha256').update(parsed.endpoint + '/' + parsed.bucket).digest('hex');
    this.bucket = parsed.bucket;
    this.publicBase = parsed.accessUrl || parsed.baseUrl;
    this.client = new S3Client({
      endpoint: parsed.endpoint, region: parsed.region, forcePathStyle: parsed.forcePathStyle,
      credentials: { accessKeyId: parsed.accessKeyId, secretAccessKey: parsed.secretAccessKey }, maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async presignGet(key: string): Promise<string> {
    const url = await getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket, Key: objectKey(key), ResponseContentDisposition: 'attachment',
      ResponseContentType: 'application/octet-stream', ResponseCacheControl: 'private, no-store',
    }), { expiresIn: downloadTtlSeconds });
    return deliverOnPublicBase(url, this.publicBase, this.bucket);
  }

  async presignPut(key: string, size: number): Promise<string> {
    const signed = await getSignedUrl(this.client, new PutObjectCommand({
      Bucket: this.bucket, Key: objectKey(key), ContentLength: size, ContentType: 'application/octet-stream',
    }), { expiresIn: uploadTtlSeconds, signableHeaders: new Set(['content-length']) });
    return deliverOnPublicBase(signed, this.publicBase, this.bucket);
  }

  async startMultipart(key: string, size: number): Promise<MultipartTarget> {
    const object = { Bucket: this.bucket, Key: objectKey(key) };
    const created = await this.client.send(new CreateMultipartUploadCommand({ ...object, ContentType: 'application/octet-stream' }),
      { abortSignal: AbortSignal.timeout(cloudTimeout) });
    if (!created.UploadId) throw new Error('media_multipart_id_missing');
    const uploadId = created.UploadId;
    try {
      const parts = await Promise.all(partLengths(size).map(async (length, index) => {
        const number = index + 1;
        const url = await getSignedUrl(this.client, new UploadPartCommand({ ...object, UploadId: uploadId, PartNumber: number, ContentLength: length }),
          { expiresIn: uploadTtlSeconds, signableHeaders: new Set(['content-length']) });
        return { number, size: length, url: deliverOnPublicBase(url, this.publicBase, this.bucket) };
      }));
      return { uploadId, parts };
    } catch (error) {
      await this.abortMultipart(key, uploadId).catch(() => log('media', '分片签名失败后的清理未完成'));
      throw error;
    }
  }

  async completeMultipart(key: string, size: number, uploadId: string): Promise<void> {
    const object = { Bucket: this.bucket, Key: objectKey(key), UploadId: uploadId };
    try {
      // The image size cap fits the full part list in a single response.
      const listed = await this.client.send(new ListPartsCommand(object), { abortSignal: AbortSignal.timeout(cloudTimeout) });
      const lengths = partLengths(size);
      const parts = [...(listed.Parts ?? [])].sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
      if (listed.IsTruncated || parts.length !== lengths.length || parts.some((part, index) =>
        part.PartNumber !== index + 1 || part.Size !== lengths[index] || !part.ETag)) throw new Error('media_multipart_parts_invalid');
      await this.client.send(new CompleteMultipartUploadCommand({ ...object,
        MultipartUpload: { Parts: parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })) },
      }), { abortSignal: AbortSignal.timeout(cloudTimeout) });
    } catch (error) {
      // A lost Complete response can leave the final object already assembled. The caller still verifies it.
      if ((error as { name?: string })?.name !== 'NoSuchUpload') throw error;
    }
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    try {
      await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: objectKey(key), UploadId: uploadId }),
        { abortSignal: AbortSignal.timeout(cloudTimeout) });
    } catch (error) {
      if ((error as { name?: string })?.name !== 'NoSuchUpload') throw error;
    }
  }

  async probe(): Promise<void | 'restricted'> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), { abortSignal: AbortSignal.timeout(3_000) });
    } catch (error) {
      // AWS may require ListBucket for HeadBucket even when all object actions are granted.
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 403) return 'restricted';
      throw error;
    }
  }

  async put(key: string, bytes: Buffer): Promise<void> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: objectKey(key), Body: bytes, ContentLength: bytes.length,
      ContentType: 'application/octet-stream', IfNoneMatch: '*',
    }), { abortSignal: AbortSignal.timeout(cloudTimeout) });
  }

  async get(key: string, limit: number): Promise<Buffer | null> {
    const timeout = AbortSignal.timeout(cloudTimeout);
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: objectKey(key) }), { abortSignal: timeout });
      const body = result.Body as Readable | undefined;
      if (!body) throw new Error('missing_s3_body');
      const abort = () => body.destroy(new Error('media_read_timeout'));
      timeout.addEventListener('abort', abort, { once: true });
      try {
        if (timeout.aborted) abort();
        if ((result.ContentLength ?? 0) > limit) throw new Error('media_size_mismatch');
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of body) {
          const bytes = Buffer.from(chunk as Uint8Array);
          length += bytes.length;
          if (length > limit) throw new Error('media_size_mismatch');
          chunks.push(bytes);
        }
        return Buffer.concat(chunks, length);
      } finally {
        timeout.removeEventListener('abort', abort);
        body.destroy();
      }
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === 'NoSuchKey') return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey(key) }), { abortSignal: AbortSignal.timeout(cloudTimeout) });
  }
}

async function writeBundle(store: MediaStore, blobs: readonly MediaBlob[]): Promise<void> {
  const written: string[] = [];
  try {
    for (const blob of blobs) {
      await store.put(blob.key, blob.bytes);
      written.push(blob.key);
    }
  } catch (error) {
    await Promise.allSettled(written.map(key => store.delete(key)));
    throw error;
  }
}

export class MediaStorage {
  private readonly locations = new Map<string, MediaStore>();
  private readonly verified = new Map<string, { variants: VariantInfo; until: number; result: Promise<boolean> }>();
  private failures = 0;
  private resumeAt = 0;
  private recovery?: Promise<void>;
  private probeTimer?: NodeJS.Timeout;
  private needsWriteConfirmation = false;

  private readonly local: MediaStore;
  private readonly primary: MediaStore | undefined;

  constructor(local: MediaStore, primary?: MediaStore, historical: readonly MediaStore[] = []) {
    this.local = local;
    this.primary = primary;
    for (const store of [...historical, local, ...(primary ? [primary] : [])]) this.locations.set(store.id, store);
  }

  async start(): Promise<void> {
    try {
      await this.local.probe();
      if (!this.primary) log('media', '新图片写入本地存储');
    } catch {
      log('media', '本地媒体目录不可用');
    }
    if (this.primary) {
      await this.probePrimary();
      this.probeTimer = setInterval(() => { void this.recoverPrimary(); }, retryAfter).unref();
    }
  }

  async close(): Promise<void> {
    this.verified.clear();
    await this.origins.close();
    clearInterval(this.probeTimer);
    await this.recovery;
  }

  private async recoverPrimary(): Promise<void> {
    if (!this.primary || !this.resumeAt || Date.now() < this.resumeAt) return;
    this.recovery ??= this.probePrimary().finally(() => { delete this.recovery; });
    await this.recovery;
  }

  private async probePrimary(): Promise<void> {
    try {
      const result = await this.primary!.probe();
      this.resumeAt = 0;
      this.failures = 0;
      this.needsWriteConfirmation = result === 'restricted';
      log('media', this.needsWriteConfirmation ? 'S3 桶探测权限受限，等待首笔对象写入确认' : 'S3 桶探测通过，新图片优先写入 S3');
    } catch {
      this.resumeAt = Date.now() + retryAfter;
      log('media', 'S3 桶探测失败，新图片暂写本地');
    }
  }

  async put(blobs: readonly MediaBlob[]): Promise<string> {
    await this.recoverPrimary();
    if (this.primary && !this.resumeAt) {
      try {
        await writeBundle(this.primary, blobs);
        this.failures = 0;
        if (this.needsWriteConfirmation) {
          this.needsWriteConfirmation = false;
          log('media', 'S3 对象写入已确认');
        }
        return this.primary.id;
      } catch {
        if (++this.failures >= failureThreshold && !this.resumeAt) {
          this.resumeAt = Date.now() + retryAfter;
          log('media', 'S3 连续写入失败，新图片暂写本地');
        }
      }
    }
    await writeBundle(this.local, blobs);
    return this.local.id;
  }

  async planUpload(keys: readonly string[], sizes: readonly number[], allowMultipart = false, localOnly = false): Promise<UploadPlan> {
    if (!localOnly) await this.recoverPrimary();
    if (!localOnly && this.primary && !this.resumeAt && this.primary.presignPut) {
      const primary = this.primary;
      const targets: UploadTarget[] = [];
      try {
        for (const [index, key] of keys.entries()) {
          const size = sizes[index]!;
          targets.push(useMultipart(size,allowMultipart) && primary.startMultipart
            ? { key, ...await primary.startMultipart(key, size) }
            : { key, url: await primary.presignPut!(key, size) });
        }
        return { backendId: primary.id, local: false, targets };
      } catch {
        await Promise.allSettled(targets.map(target => 'uploadId' in target ? primary.abortMultipart?.(target.key, target.uploadId) : undefined));
        if (++this.failures >= failureThreshold && !this.resumeAt) {
          this.resumeAt = Date.now() + retryAfter;
          log('media', 'S3 连续签名失败，新图片暂写本地');
        }
      }
    }
    return { backendId: this.local.id, local: true, targets: keys.map(key => ({ key, url: null })) };
  }

  async completeMultipart(backendId: string, key: string, size: number, uploadId: string): Promise<void> {
    if (this.primary?.id !== backendId || !this.primary.completeMultipart) throw new Error('media_backend_is_read_only');
    await this.primary.completeMultipart(key, size, uploadId);
  }

  async abortMultipart(backendId: string, key: string, uploadId: string): Promise<void> {
    if (this.primary?.id !== backendId || !this.primary.abortMultipart) throw new Error('media_backend_is_read_only');
    await this.primary.abortMultipart(key, uploadId);
  }

  isLocal(backendId: string): boolean {
    return backendId === this.local.id;
  }

  private readonly origins = new MediaOrigins(
    visit => this.routeOrigin(visit),
    backend => backend === (this.primary && Date.now() >= this.resumeAt ? this.primary : this.local).id,
  );

  origin(source: MediaOrigin, purpose:'ticket'|'read') {
    return this.origins.resolve(source,purpose);
  }

  private async routeOrigin(visit: (store:MediaStore)=>Promise<OriginObject>) {
    await this.recoverPrimary();
    if (this.primary && !this.resumeAt) {
      try {
        const object = await visit(this.primary);
        this.failures = 0;
        return object;
      } catch {
        if (++this.failures >= failureThreshold && !this.resumeAt) {
          this.resumeAt = Date.now() + retryAfter;
          log('media', '归档对象存储暂不可用，转用本地密文');
        }
      }
    }
    return visit(this.local);
  }

  async writeLocal(key: string, bytes: Buffer): Promise<void> {
    await this.local.put(key, bytes);
  }

  async signDownload(backendId: string, key: string): Promise<string | null> {
    return await this.locations.get(backendId)?.presignGet?.(key) ?? null;
  }

  // Only sends can reuse a recent remote check. Compaction must read the destination before retiring any copy.
  async verifyForReuse(backendId: string, prefix: string, variants: VariantInfo): Promise<boolean> {
    if (this.isLocal(backendId)) return this.verifyLocation(backendId, prefix, variants);
    const key = locationKey(backendId, prefix);
    const previous = this.verified.get(key);
    if (previous && previous.until > performance.now() && sameMediaVariants(previous.variants, variants)) {
      return await previous.result && this.verified.get(key) === previous;
    }
    this.verified.delete(key);
    if (this.verified.size >= maxVerifiedLocations) this.verified.delete(this.verified.keys().next().value!);
    const snapshot = { original: { ...variants.original }, preview: { ...variants.preview } };
    const entry = { variants: snapshot, until: Infinity, result: this.checkObjects(backendId, prefix, snapshot) };
    this.verified.set(key, entry);
    const valid = await entry.result;
    if (this.verified.get(key) !== entry) return false;
    if (valid) entry.until = performance.now() + reuseWindowMs;
    else this.verified.delete(key);
    return valid;
  }

  async verifyLocation(backendId: string, prefix: string, variants: VariantInfo): Promise<boolean> {
    const valid = await this.checkObjects(backendId, prefix, variants);
    if (!valid) this.verified.delete(locationKey(backendId, prefix));
    return valid;
  }

  private async checkObjects(backendId: string, prefix: string, variants: VariantInfo): Promise<boolean> {
    const store = this.locations.get(backendId);
    if (!store) return false;
    try {
      for (const variant of ['preview', 'original'] as const) {
        const info = variants[variant];
        const bytes = await store.get(prefix + '/' + variant + '.enc', info.size);
        if (!bytes || bytes.length !== info.size || createHash('sha256').update(bytes).digest('hex') !== info.sha256) return false;
      }
      return true;
    } catch { return false; }
  }

  async get(backendId: string, key: string, size: number, sha256: string): Promise<Buffer | null> {
    const authoritative = this.locations.get(backendId);
    const verify = (bytes: Buffer) => bytes.length === size && createHash('sha256').update(bytes).digest('hex') === sha256;
    let unavailable = !authoritative;
    if (authoritative) {
      try {
        const direct = await authoritative.get(key, size);
        if (direct && verify(direct)) return direct;
        if (direct) unavailable = true;
      } catch {
        unavailable = true;
      }
    }
    this.verified.delete(locationKey(backendId, key.slice(0, key.lastIndexOf('/'))));
    for (const store of this.locations.values()) {
      if (store === authoritative) continue;
      try {
        const bytes = await store.get(key, size);
        if (bytes && verify(bytes)) return bytes;
        if (bytes) unavailable = true;
      } catch {
        unavailable = true;
      }
    }
    if (unavailable) throw new Error('media_backend_unavailable');
    return null;
  }

  async discard(backendId: string, keys: readonly string[]): Promise<void> {
    const store = backendId === this.local.id ? this.local : backendId === this.primary?.id ? this.primary : undefined;
    if (!store) throw new Error('media_backend_is_read_only');
    for (const key of keys) this.verified.delete(locationKey(backendId, key.slice(0, key.lastIndexOf('/'))));
    await Promise.all(keys.map(key => store.delete(key)));
  }
}

export function createMediaStorage(env: NodeJS.ProcessEnv): MediaStorage {
  const local = new LocalMediaStore(mediaDataRoot(env.CLOSECHAT_DATA_ROOT));
  const bucket = env.CLOSECHAT_S3_BUCKET?.trim();
  const accessKeyId = env.CLOSECHAT_S3_ACCESS_KEY?.trim();
  const secretAccessKey = env.CLOSECHAT_S3_SECRET_KEY?.trim();
  const style = env.CLOSECHAT_S3_FORCE_PATH_STYLE?.trim() || '1';
  const historical: MediaStore[] = [];
  let primary: MediaStore | undefined;
  if (bucket || accessKeyId || secretAccessKey) {
    try {
      if (style !== '0' && style !== '1') throw new Error('invalid_s3_path_style');
      primary = new S3MediaStore(s3Location({
        endpoint: env.CLOSECHAT_S3_ENDPOINT?.trim(),
        baseUrl: env.CLOSECHAT_S3_BASE_URL?.trim() || '',
        accessUrl: env.CLOSECHAT_S3_ACCESS_URL?.trim() || '',
        region: env.CLOSECHAT_S3_REGION?.trim(),
        forcePathStyle: style === '1', bucket, accessKeyId, secretAccessKey,
      }));
    } catch {
      log('media', 'S3 配置无效，请核对端点、桶、区域与凭据');
    }
  }
  if (env.CLOSECHAT_S3_READ_BACKENDS?.trim()) {
    try {
      const entries: unknown = JSON.parse(env.CLOSECHAT_S3_READ_BACKENDS);
      if (!Array.isArray(entries) || entries.length > 8) throw new Error('invalid_s3_read_backends');
      historical.push(...entries.map(entry => new S3MediaStore(s3Location(entry))));
    } catch {
      log('media', '历史 S3 配置无效，请核对 CLOSECHAT_S3_READ_BACKENDS');
    }
  }
  return new MediaStorage(local, primary, historical);
}
