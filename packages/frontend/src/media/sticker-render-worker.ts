/** A dedicated canvas renderer for visible library tiles. Never receives media keys or ticket URLs. */
import type { AnimationItem, AnimationConfigWithData } from 'lottie-web';
import { unpack } from './tgs.ts';

export type TileCommand = { id:number; blob:Blob; canvas:OffscreenCanvas } | { id:number; stop:true } | {id:number; active:boolean};
const jobs = new Map<number,{request:AbortController; active:boolean; player?:AnimationItem}>();

// The light canvas player also creates a scratch canvas at module initialization.
// Its automatic DOM discovery has no targets in a worker. Only the Canvas2D path is supported here.
Object.assign(globalThis, {
  window: globalThis,
  document: {
    readyState:'complete',
    getElementsByClassName: () => [],
    getElementsByTagName: () => [],
    createElement(type:string) {
      if (type !== 'canvas') throw Error('unsupported_sticker_element');
      return new OffscreenCanvas(1,1);
    },
  },
});
const renderer = import('lottie-web/build/player/lottie_light_canvas');

function stop(id:number) {
  const job = jobs.get(id);
  jobs.delete(id);
  job?.request.abort();
  job?.player?.destroy();
}

async function start({id,blob,canvas}: Extract<TileCommand,{blob:Blob}>) {
  const request = new AbortController();
  jobs.set(id,{request,active:true});
  const fail = () => {
    if (!jobs.has(id)) return;
    stop(id);
    self.postMessage({id,ready:false});
  };
  try {
    const [{default:lottie},animationData] = await Promise.all([renderer,unpack(blob,request.signal)]);
    const job = jobs.get(id);
    if (!job) return;
    const context = canvas.getContext('2d');
    if (!context || typeof requestAnimationFrame !== 'function') return fail();
    // lottie-web accepts a standalone 2d context without a DOM container. Its TS signature
    // only describes the HTMLCanvasElement overload.
    const player = lottie.loadAnimation({animationData, renderer:'canvas', autoplay:false, loop:true,
      rendererSettings:{context,dpr:1,preserveAspectRatio:'xMidYMid meet'}} as unknown as AnimationConfigWithData<'canvas'>);
    job.player = player;
    player.addEventListener('error',fail);
    player.addEventListener('data_failed',fail);
    player.addEventListener('DOMLoaded',()=>{
      if (request.signal.aborted) return;
      // DOMLoaded precedes the first compositor commit of a transferred canvas.
      player.goToAndStop(0,true);
      if (job.active) player.play();
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if (!request.signal.aborted) self.postMessage({id,ready:true});
      }));
    });
  } catch { fail(); }
}
self.onmessage = ({data}: MessageEvent<TileCommand>) => {
  if ('stop' in data) stop(data.id);
  else if ('active' in data) {
    const job = jobs.get(data.id);
    if (!job) return;
    job.active = data.active;
    if (job.active) job.player?.play();
    else job.player?.pause();
  } else void start(data);
};
