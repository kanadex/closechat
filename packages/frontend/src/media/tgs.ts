import type { AnimationConfigWithData, LottiePlayer } from 'lottie-web';

// A pre-sized context keeps lottie-web from appending a canvas and synchronously
// reading the wrapper's layout for every tile. Both renderers use physical pixels.
export function createCanvasPlayer(lottie: LottiePlayer, animationData: unknown,
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) {
  // The standalone context overload has no DOM container in either environment.
  return lottie.loadAnimation({animationData, renderer:'canvas', autoplay:false, loop:true,
    rendererSettings:{context,dpr:1,preserveAspectRatio:'xMidYMid meet'}} as AnimationConfigWithData<'canvas'>);
}

/** Decompress only bounded, self-contained vector sticker artwork. Used on both rendering threads. */
export async function unpack(blob: Blob, signal: AbortSignal) {
  if (blob.type !== 'application/x-tgsticker' || blob.size > 65536) throw Error('invalid_sticker');
  const reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let size = 0, text = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) throw Error('invalid_sticker');
      text += decoder.decode(value,{stream:true});
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const data = JSON.parse(text + decoder.decode());
  if (data.w !== 512 || data.h !== 512 || data.assets?.length || !Array.isArray(data.layers)
      || data.layers.some((layer:{ty:number}) => layer.ty !== 4)) throw Error('invalid_sticker');
  return data;
}
