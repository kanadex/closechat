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
  ctx.font = Math.round(size * .8) + 'px ' + font;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  const offsets: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    const metrics = ctx.measureText(value);
    const width = metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight;
    const height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
    // 不支持的多码位序列可能被系统拆成多个字形，不能串到相邻单元。
    if (!(width > 0 && height > 0 && width <= size - 2 && height <= size - 2)) continue;
    const left = (i % columns) * size;
    const top = Math.floor(i / columns) * size;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, size, size);
    ctx.clip();
    ctx.fillText(value, left + Math.round((size - width) / 2 + metrics.actualBoundingBoxLeft),
      top + Math.round((size - height) / 2 + metrics.actualBoundingBoxAscent));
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
