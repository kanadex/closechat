/*
 * 仅在浏览器无法导出 WebP 时装载。一个任务的原图和预览共用编码器，
 * 任务结束由调用方终止线程，释放像素及 WASM 堆。使用基础指令集版本。
 */
import factory from '@jsquash/webp/codec/enc/webp_enc.js';
import wasmUrl from '@jsquash/webp/codec/enc/webp_enc.wasm?url';
import { defaultOptions } from '@jsquash/webp/meta.js';
import { initEmscriptenModule } from '@jsquash/webp/utils.js';

import type { EncodeRequest } from './image-upload.ts';

async function loadEncoder() {
  const response = await fetch(wasmUrl);
  if (!response.ok) throw Error('image_webp_unavailable');
  return initEmscriptenModule(factory, undefined, { wasmBinary: await response.arrayBuffer() });
}

let encoder: ReturnType<typeof loadEncoder> | undefined;
self.onmessage = async ({ data }: MessageEvent<EncodeRequest>) => {
  try {
    const { pixels, width, height, quality } = data;
    const module = await (encoder ??= loadEncoder());
    const bytes = module.encode(new Uint8Array(pixels), width, height, {
      ...defaultOptions, quality: Math.round(quality * 100), low_memory: 1,
    });
    self.postMessage(bytes?.length ? new Blob([bytes.slice()], { type: 'image/webp' }) : null);
  } catch {
    self.postMessage(null);
  }
};
