/*
 * 图片草稿和服务端完成上传共用 GIF 容器检查。只保留画布、色表、图像数据、帧控制和循环次数。
 * 遍历子块时不解压像素，实际解码与画面尺寸由服务端再次验证。
 */
export const imageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_GIF_AUTO_BYTES = 1536 * 1024;
export const MAX_GIF_PIXELS = 48_000_000;
export const MAX_GIF_FRAMES = 300;
const maxSide = 2560;

export function imageSelectionError(files: readonly Blob[], remaining: number) {
  if (!files.length || files.some(file => !imageTypes.some(type => type === file.type) || !file.size || file.size > MAX_IMAGE_UPLOAD_BYTES)) {
    return '请选择 10 MiB 以内的 JPEG、PNG、WebP 或 GIF 图片';
  }
  if (files.length > remaining) return remaining > 0 ? '还可以添加 ' + remaining + ' 张图片' : '图片数量已达上限';
  return '';
}

export function isGif(bytes: Uint8Array) {
  return bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56
    && (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97;
}

export function normalizeGif(bytes: Uint8Array) {
  function invalid(): never { throw new Error('invalid_image'); }
  if (!isGif(bytes) || bytes.length < 14 || bytes.length > MAX_IMAGE_UPLOAD_BYTES) invalid();
  const word = (n: number) => bytes[n]! | (bytes[n + 1]! << 8);
  const width = word(6), height = word(8);
  if (!width || !height || width > maxSide || height > maxSide) invalid();
  const tableBytes = (flags: number) => (flags & 128) ? 6 << (flags & 7) : 0;
  const palette = tableBytes(bytes[10]!);
  let cursor = 13 + palette;
  if (cursor >= bytes.length) invalid();
  const output = new Uint8Array(bytes.length);
  let written = 0;
  function retain(start: number) {
    output.set(bytes.subarray(start, cursor), written);
    written += cursor - start;
  }
  retain(0);
  let frames = 0, loop = false, control = false;
  function skipBlocks() {
    while (cursor < bytes.length) {
      const length = bytes[cursor++]!;
      if (!length) return;
      cursor += length;
    }
    invalid();
  }
  while (cursor < bytes.length) {
    const start = cursor;
    const marker = bytes[cursor++]!;
    if (marker === 0x3b) {
      if (!frames || control || cursor !== bytes.length) invalid();
      retain(start);
      return { width, height, frames, data: output.slice(0, written) };
    }
    if (marker === 0x21) {
      const label = bytes[cursor++]!;
      if (label === 0xf9) {
        if (control || bytes[cursor] !== 4 || bytes[cursor + 5] !== 0 || (bytes[cursor + 1]! & 28) > 12) invalid();
        cursor += 6;
        control = true;
        retain(start);
      } else if (label === 0xff && bytes[cursor] === 11 &&
        ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(String.fromCharCode(...bytes.subarray(cursor + 1, cursor + 12)))) {
        if (loop || bytes[cursor + 12] !== 3 || bytes[cursor + 13] !== 1 || bytes[cursor + 16] !== 0) invalid();
        loop = true;
        cursor += 17;
        retain(start);
      } else if (label === 0xfe || label === 0xff) {
        skipBlocks();
      } else invalid();
      continue;
    }
    if (marker !== 0x2c || cursor + 9 > bytes.length) invalid();
    const w = word(cursor + 4), h = word(cursor + 6);
    if (!w || !h || word(cursor) + w > width || word(cursor + 2) + h > height) invalid();
    frames++;
    // 局部帧合成时仍需完整画布，不能只累计变化区域
    if (frames > MAX_GIF_FRAMES || frames * width * height > MAX_GIF_PIXELS) invalid();
    const local = tableBytes(bytes[cursor + 8]!);
    if (!local && !palette) invalid();
    cursor += 9 + local;
    const codeSize = bytes[cursor++]!;
    if (codeSize < 2 || codeSize > 8 || !bytes[cursor]) invalid();
    skipBlocks();
    retain(start);
    control = false;
  }
  return invalid();
}
