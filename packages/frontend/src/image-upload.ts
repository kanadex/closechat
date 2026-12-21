/*
 * 浏览器保留多帧 GIF，静图和首帧预览编码成 WebP，再用每张图片独立的 AES-256-GCM 密钥加密。
 * 先按压缩大图申请复用，未命中才加密上传；S3 不可用时重新申请本地票据。
 */
import { api, ApiError, type ImageUploadTicket } from './api.ts';
import { isGif, normalizeGif, MAX_IMAGE_UPLOAD_BYTES, type DeviceCiphertext, type ImageAttachment, type StickerUploadTicket } from '@closechat/shared/protocol';

type OpenMediaResult = <T>(packet: Promise<DeviceCiphertext>) => Promise<T>;

const maxPixels = 24_000_000;
const envelopeHeader = 1 + 12 + 16;

async function encode(bitmap: ImageBitmap, max: number, quality: number): Promise<{ blob: Blob; width: number; height: number }> {
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!context) throw new Error('image_canvas_unavailable');
  context.drawImage(bitmap, 0, 0, width, height);
  const blob = 'convertToBlob' in canvas ? await canvas.convertToBlob({ type: 'image/webp', quality })
    : await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', quality));
  if (!blob || blob.type !== 'image/webp') throw new Error('image_webp_unavailable');
  return { blob, width, height };
}

function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource));
  return [...digest].map(value => value.toString(16).padStart(2, '0')).join('');
}

export async function encryptImageVariant(keyBase64: string, objectKey: string, plaintext: ArrayBuffer): Promise<{ envelope: Blob; sha256: string }> {
  const raw = bytesOf(keyBase64);
  const key = await crypto.subtle.importKey('raw', raw as unknown as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, tagLength: 128, additionalData: new Uint8Array([1, ...new TextEncoder().encode(objectKey)]) as unknown as BufferSource,
  }, key, plaintext));
  const payload = encrypted.slice(0, -16);
  const tag = encrypted.slice(-16);
  const envelope = new Uint8Array(1 + 12 + 16 + payload.length);
  envelope[0] = 1;
  envelope.set(iv, 1);
  envelope.set(tag, 13);
  envelope.set(payload, 29);
  return { envelope: new Blob([envelope], { type: 'application/octet-stream' }), sha256: await sha256Hex(envelope) };
}

export async function uploadImageVariants(ticket: ImageUploadTicket | StickerUploadTicket, blobs: Record<'original' | 'preview', Blob>, signal?: AbortSignal, progress?: (fraction: number) => void) {
  const transfers = (['original', 'preview'] as const).flatMap(variant => {
    const target = ticket.uploads[variant];
    const body = blobs[variant];
    if (target.size !== body.size) throw new Error('image_upload_size_mismatch');
    if ('url' in target) return [{ url: target.url, body, retry: false }];
    let offset = 0;
    const parts = target.parts.map(({ number, size, url }, index) => {
      if (number !== index + 1 || !Number.isSafeInteger(size) || size <= 0 || !/^https?:\/\//i.test(url)) throw new Error('image_upload_parts_invalid');
      const part = body.slice(offset, offset + size);
      offset += size;
      return { url, body: part, retry: true };
    });
    if (offset !== body.size) throw new Error('image_upload_size_mismatch');
    return parts;
  });
  const abort = new AbortController();
  const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  let cursor = 0;
  let completed = 0;
  const active = new Map<number, number>();
  const total = transfers.reduce((sum, item) => sum + item.body.size, 0);
  const worker = async () => {
    while (!combined.aborted && cursor < transfers.length) {
      const index = cursor++;
      const transfer = transfers[index]!;
      for (let attempt = 1; ; attempt++) {
        try {
          await api.putImageBytes(transfer.url, transfer.body, combined, loaded => {
            active.set(index, loaded);
            progress?.((completed + [...active.values()].reduce((sum, value) => sum + value, 0)) / total);
          });
          active.delete(index);
          completed += transfer.body.size;
          progress?.(completed / total);
          break;
        }
        catch (error) {
          const retryable = !(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
          if (!transfer.retry || !retryable || attempt === 3 || combined.aborted) { abort.abort(error); return; }
          active.delete(index);
          progress?.((completed + [...active.values()].reduce((sum, value) => sum + value, 0)) / total);
          await new Promise(resolve => setTimeout(resolve, attempt * 200));
          if (combined.aborted) return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, transfers.length) }, worker));
  combined.throwIfAborted();
}

async function prepareFile(file: Blob) {
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) throw new Error('图片过大，请选择 10 MiB 以内的图片');
  const gif = isGif(new Uint8Array(await file.slice(0, 6).arrayBuffer()))
    ? normalizeGif(new Uint8Array(await file.arrayBuffer())) : undefined;
  const animation = gif && gif.frames > 1 ? new Blob([gif.data], { type: 'image/gif' }) : undefined;
  const bitmap = await createImageBitmap(animation ?? file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!bitmap || bitmap.width * bitmap.height > maxPixels) {
    bitmap?.close();
    throw new Error('图片无法识别或尺寸过大');
  }
  try {
    const original = animation && gif ? { blob: animation, width: gif.width, height: gif.height }
      : await encode(bitmap, 2560, 0.87);
    const mime = animation ? 'image/gif' as const : 'image/webp' as const;
    const preview = await encode(bitmap, 512, 0.76);
    const bytes = await original.blob.arrayBuffer();
    const previewBytes = await preview.blob.arrayBuffer();
    const proofInput = new Blob(['closechat/media/proof/v1:', bytes]);
    const digest = await sha256Hex(new Uint8Array(bytes));
    const proof = await sha256Hex(new Uint8Array(await proofInput.arrayBuffer()));
    return { original, mime, preview, bytes, previewBytes, digest, proof };
  } finally {
    bitmap.close();
  }
}

export async function prepareAndUploadImage(openMediaResult: OpenMediaResult, conversationId: string, file: Blob, signal?: AbortSignal, progress?: (fraction: number) => void): Promise<ImageAttachment> {
  const { original, mime, bytes, previewBytes, digest, proof } = await prepareFile(file);
  for (let local = false; ; local = true) {
    signal?.throwIfAborted();
    const ticket = await openMediaResult<ImageUploadTicket | { attachment: ImageAttachment }>(api.initImage(conversationId, {
      mime, width: original.width, height: original.height, digest, proof, local,
      original: { size: bytes.byteLength + envelopeHeader },
      preview: { size: previewBytes.byteLength + envelopeHeader },
    }, signal));
    if ('attachment' in ticket) {
      progress?.(1);
      return ticket.attachment;
    }
    const [full, small] = await Promise.all([
      encryptImageVariant(ticket.key, ticket.key_prefix + '/original.enc', bytes),
      encryptImageVariant(ticket.key, ticket.key_prefix + '/preview.enc', previewBytes),
    ]);
    try {
      await uploadImageVariants(ticket, { original: full.envelope, preview: small.envelope }, signal, progress);
      return await openMediaResult<ImageAttachment>(api.completeImage(ticket.media_id, { original: full.sha256, preview: small.sha256 }, signal));
    } catch (error) {
      if (signal?.aborted || local || ticket.mode !== 's3') throw error;
      if (!(error instanceof ApiError) || (error.status > 0 && error.status < 500 && error.status !== 408)) throw error;
      progress?.(0);
    }
  }
}

export async function prepareAndUploadSticker(openMediaResult: OpenMediaResult, file: Blob, signal?: AbortSignal, progress?: (fraction: number) => void): Promise<ImageAttachment> {
  const { original, mime, bytes, previewBytes } = await prepareFile(file);
  for (let local = false; ; local = true) {
    signal?.throwIfAborted();
    const ticket = await openMediaResult<StickerUploadTicket>(api.initSticker({
      mime, width: original.width, height: original.height, local,
      original: { size: bytes.byteLength + envelopeHeader },
      preview: { size: previewBytes.byteLength + envelopeHeader },
    }, signal));
    const [full, small] = await Promise.all([
      encryptImageVariant(ticket.key, ticket.key_prefix + '/original.enc', bytes),
      encryptImageVariant(ticket.key, ticket.key_prefix + '/preview.enc', previewBytes),
    ]);
    try {
      await uploadImageVariants(ticket, { original: full.envelope, preview: small.envelope }, signal, progress);
      return await openMediaResult<ImageAttachment>(api.completeSticker(ticket.sticker_id, { original: full.sha256, preview: small.sha256 }, signal));
    } catch (error) {
      if (signal?.aborted || local || ticket.mode !== 's3') throw error;
      if (!(error instanceof ApiError) || (error.status > 0 && error.status < 500 && error.status !== 408)) throw error;
      progress?.(0);
    }
  }
}
