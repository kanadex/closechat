/*
 * 将内置 Unicode 字符分批排版成透明图集。只处理宿主自带的固定字表，
 * 不接收账号数据、聊天正文、查询或使用记录。无法可靠放入单元格的字符保留原生排版。
 */
export interface GlyphBatch {
  values: string[];
  font: string;
  size: number;
  columns: number;
}

export interface GlyphSheet {
  image: Blob;
  offsets: number[];
}

function render(batch: GlyphBatch) {
  const { values, size, columns, font } = batch;
  const extent = columns * size;
  const surface = new OffscreenCanvas(extent, extent);
  const ctx = surface.getContext('2d', { alpha: true });
  if (!ctx) throw new Error('canvas_unavailable');
  const em = Math.round(size * .8);
  ctx.font = em + 'px ' + font;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  const offsets: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    const metrics = ctx.measureText(value);
    const width = metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight;
    const height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
    // 彩色字体的单字形可宽于字号。拆成多字形的序列仍交给原生排版。
    if (!(width > 0 && height > 0 && Math.max(width, height) <= 1.5 * em)) continue;
    const scale = Math.min(1, (size - 2) / Math.max(width, height));
    const left = (i % columns) * size;
    const top = Math.floor(i / columns) * size;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, size, size);
    ctx.clip();
    ctx.translate(left + size / 2, top + size / 2);
    ctx.scale(scale, scale);
    ctx.fillText(value, metrics.actualBoundingBoxLeft - width / 2, metrics.actualBoundingBoxAscent - height / 2);
    ctx.restore();
    offsets.push(i);
  }
  return { surface, offsets };
}

self.onmessage = async ({ data }: MessageEvent<GlyphBatch>) => {
  try {
    const { surface, offsets } = render(data);
    const image = await surface.convertToBlob({ type: 'image/png' });
    self.postMessage({ image, offsets } satisfies GlyphSheet);
  } catch {
    self.postMessage(null);
  }
};
