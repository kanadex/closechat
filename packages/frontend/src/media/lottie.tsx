/** Only transfer ticketed bytes. Keep a decoded poster under the first composited frame. */
import { startTransition, useEffect, useRef, useState, type ReactNode } from 'react';
import { makeStyles, mergeClasses } from '@fluentui/react-components';
import type { AnimationItem } from 'lottie-web';
import { createCanvasPlayer, unpack } from './tgs.ts';
import { renderTile, tileCanvas } from './tile-renderer.ts';
import { observePlayback } from './playback.ts';

const useStyles = makeStyles({
  frame:{position:'relative',display:'grid',placeItems:'center',width:'100%',height:'100%',pointerEvents:'none'},
  poster:{display:'grid',placeItems:'center',width:'100%',height:'100%',minWidth:0,minHeight:0},
  player:{position:'absolute',inset:0,opacity:0},
  fadeIn:{opacity:1,'@media (prefers-reduced-motion: no-preference)':{transition:'opacity 130ms ease-out'}},
  fadeOut:{opacity:0,'@media (prefers-reduced-motion: no-preference)':{transition:'opacity 120ms ease-in 20ms'}},
});

// Read all pending widths before inserting canvases. Yield between short
// batches of player initialisation without waiting for another paint.
type MountTile = (width:number) => void;
const waiting = new Map<MountTile,HTMLElement>();
const measured = new Map<MountTile,number>();
let framePending = false;
let continuation: MessageChannel | undefined;

function queueMount(host:HTMLElement, mount:MountTile) {
  waiting.set(mount,host);
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(()=>{
    framePending = false;
    const busy = measured.size > 0;
    for (const [start,node] of waiting) measured.set(start,node.clientWidth);
    waiting.clear();
    if (!busy && measured.size) admitTiles();
  });
}

function cancelMount(mount:MountTile) {
  waiting.delete(mount);
  measured.delete(mount);
}

function admitTiles() {
  const deadline = performance.now() + 4;
  for (const [start,width] of measured) {
    measured.delete(start);
    start(width);
    if (performance.now() >= deadline) break;
  }
  if (!measured.size) return;
  if (!continuation) {
    continuation = new MessageChannel();
    continuation.port1.onmessage = admitTiles;
  }
  continuation.port2.postMessage(null);
}

export function MotionSticker({blob, label, children, grid, paused = false}: {
  blob?: Blob | undefined; label:string; children?:ReactNode; grid?:boolean; paused?:boolean;
}) {
  const suspended = useRef(paused);
  const sync = useRef<() => void>();
  useEffect(() => {
    suspended.current = paused;
    sync.current?.();
  },[paused]);
  const node = useRef<HTMLSpanElement>(null);
  const [ready,setReady] = useState<Blob>();
  const styles = useStyles();
  useEffect(() => {
    const host = node.current;
    setReady(undefined);
    if (!blob || !host) return;
    const request = new AbortController();
    let player: AnimationItem | undefined;
    let tile: ReturnType<typeof renderTile>;
    let active = false;
    let started = false;
    let frame = 0;
    let canvas: HTMLCanvasElement | undefined;
    const stop = () => {
      tile?.release();
      player?.destroy();
      player = undefined;
      canvas?.remove();
    };
    const fail = () => { stop(); if (!request.signal.aborted) setReady(undefined); };
    const reveal = () => {
      // Give the browser a paint opportunity before beginning the crossfade.
      frame = requestAnimationFrame(()=>{
        if (!request.signal.aborted) startTransition(() => setReady(blob));
      });
    };
    let buildPlayer:MountTile | undefined;
    const playInline = () => {
      const renderer = grid ? import('lottie-web/build/player/lottie_light_canvas')
        : import('lottie-web/build/player/lottie_light');
      void Promise.all([renderer,unpack(blob,request.signal)])
        .then(([module, animationData]) => {
          if (request.signal.aborted) return;
          buildPlayer = width => {
            if (request.signal.aborted || (grid && (!active || !width))) return;
            buildPlayer = undefined;
            try {
              if (grid) {
                canvas = tileCanvas(width);
                const context = canvas.getContext('2d');
                if (!context) return fail();
                player = createCanvasPlayer(module.default,animationData,context);
                host.append(canvas);
              } else {
                player = module.default.loadAnimation({container:host,animationData,renderer:'svg',
                  autoplay:false,loop:true,rendererSettings:{preserveAspectRatio:'xMidYMid meet'}});
              }
              player.addEventListener('data_failed',fail);
              player.addEventListener('error',fail);
              player.addEventListener('DOMLoaded',() => {
                if (request.signal.aborted) return;
                if (active) player?.play();
                reveal();
              });
            } catch { fail(); }
          };
          if (!grid) return buildPlayer(0);
          if (active) queueMount(host,buildPlayer);
        }).catch(fail);
    };
    const start = (width:number) => {
      if (!active || started) return;
      started = true;
      if (grid) {
        try {
          tile = renderTile(host,width,blob,ok=>{
            if (request.signal.aborted) return;
            if (ok) reveal();
            else { tile?.release(); tile = undefined; setReady(undefined); playInline(); }
          });
          if (tile) return;
        } catch { /* No transferable canvas in this browser. */ }
      }
      playInline();
    };
    let foreground = false;
    sync.current = () => {
      const next = foreground && !suspended.current;
      if (active === next) return;
      active = next;
      if (!started) {
        cancelAnimationFrame(frame);
        cancelMount(start);
        if (active && grid && !HTMLCanvasElement.prototype.transferControlToOffscreen) {
          // Unpack immediately. Only the measured canvas mount needs a frame.
          started = true;
          playInline();
        } else if (active && grid) {
          queueMount(host,start);
        } else if (active) frame = requestAnimationFrame(()=>start(0));
      } else if (buildPlayer) {
        // A row may scroll away during decompression. Keep its data, but
        // only measure and attach a canvas while the row has a layout box.
        if (active) queueMount(host,buildPlayer);
        else cancelMount(buildPlayer);
      } else if (tile) tile.play(active);
      else if (active) player?.play();
      else player?.pause();
    };
    const unsubscribe = observePlayback(host,allowed => {
      foreground = allowed;
      sync.current?.();
    });
    return () => {
      sync.current = undefined;
      request.abort();
      cancelMount(start);
      if (buildPlayer) cancelMount(buildPlayer);
      cancelAnimationFrame(frame);
      unsubscribe();
      stop();
    };
  },[blob,grid]);
  const playing = blob && ready === blob;
  return <span role="img" aria-label={label} data-motion-sticker={playing ? 'playing' : 'poster'} className={styles.frame}>
    <span aria-hidden className={mergeClasses(styles.poster,playing && styles.fadeOut)}>{children ?? label}</span>
    <span aria-hidden ref={node} className={mergeClasses(styles.player,playing && styles.fadeIn)}/>
  </span>;
}

/** Both tracks advance on the author's 60 fps clock. The last sample is a pose,
 * not an extra encoded frame. Keep just that bitmap after releasing the players. */
export function playReaction(
  target: HTMLElement, sticker: import('@closechat/shared/protocol').PackSticker,
  reads: import('../media-scheduler.ts').MediaScheduler,
  flight: import('../reactions.ts').Flight | undefined,
  visible: () => boolean, started: () => void, done: (pose?: string) => void,
) {
  const request = new AbortController();
  const players: AnimationItem[] = [];
  const releases: (() => void)[] = [];
  const layer = document.createElement('div');
  const center = document.createElement('div');
  const around = document.createElement('div');
  const poster = document.createElement('div');
  const effect = sticker.reaction;
  let frame = 0;
  let launched = false;
  let landed = !flight?.poster;
  let url = '';
  let tracks: { main: AnimationItem; halo: AnimationItem; end: number } | undefined;
  let failed = !effect;
  layer.dataset.reactionMotion = flight ? 'flight' : 'incoming';
  layer.setAttribute('aria-hidden','true');
  Object.assign(layer.style,{position:'fixed',left:'0',top:'0',pointerEvents:'none',zIndex:'1000001',
    width:'120px',height:'120px',visibility:'hidden',transformOrigin:'50% 50%'});
  for (const node of [center,poster,around]) {
    Object.assign(node.style,{position:'absolute',inset:node === around ? '0' : '33%',width:node === around ? '100%' : '34%'});
    layer.append(node);
  }
  const source = flight?.source;
  if (flight?.poster) {
    const current = source?.querySelector('[data-motion-sticker=playing] :is(canvas,svg)');
    const image = document.createElement('img');
    image.width = image.height = 41;
    if (current instanceof HTMLCanvasElement && current.width) {
      const copy = document.createElement('canvas');
      copy.width = copy.height = 96;
      copy.style.width = copy.style.height = '100%';
      copy.getContext('2d')?.drawImage(current,0,0,96,96);
      poster.append(copy);
    } else if (current instanceof SVGElement) {
      poster.append(current.cloneNode(true));
    } else {
      image.src = url = URL.createObjectURL(flight.poster);
      poster.append(image);
    }
    if (source) source.style.opacity = '0';
  } else poster.hidden = true;
  document.body.append(layer);

  const stop = () => {
    if (request.signal.aborted) return;
    request.abort();
    cancelAnimationFrame(frame);
    for (const release of releases) release();
    for (const player of players) player.destroy();
    if (url) URL.revokeObjectURL(url);
    layer.remove();
    source?.style.removeProperty('opacity');
    target.style.removeProperty('visibility');
  };
  function finish(pose?: string) {
    stop();
    done(pose);
  }

  async function load(id: string, host: HTMLElement) {
    const blob = await new Promise<Blob>((resolve,reject) => {
      const abort = () => reject(Error('stopped'));
      request.signal.addEventListener('abort',abort,{once:true});
      releases.push(reads.subscribe(id,'original',value => {
        request.signal.removeEventListener('abort',abort);
        if (value) resolve(value);
        else reject(Error('reaction_track_unavailable'));
      }, () => target.isConnected));
    });
    const [module, animationData] = await Promise.all([
      import('lottie-web/build/player/lottie_light_canvas'),unpack(blob,request.signal),
    ]);
    request.signal.throwIfAborted();
    const player = module.default.loadAnimation({container:host,animationData,renderer:'canvas',
      autoplay:false,loop:false,rendererSettings:{preserveAspectRatio:'xMidYMid meet',dpr:2}});
    players.push(player);
    player.addEventListener('error',() => { failed = true; });
    player.addEventListener('data_failed',() => { failed = true; });
    return player;
  }
  if (effect) void Promise.all([load(effect.center ?? sticker.id,center),load(effect.around,around)])
    .then(([main,halo]) => { tracks = {main,halo,end:Math.max(main.totalFrames,halo.totalFrames)}; })
    .catch(() => { failed = true; });

  let launch = 0, origin = 0;
  const tick = (now: number) => {
    if (!target.isConnected || (!flight && !visible()) || document.hidden) return finish();
    frame = requestAnimationFrame(tick);
    const rect = target.getBoundingClientRect();
    let x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const base = rect.width / 40.8;
    if (!launch) launch = now;
    if (!landed && flight) {
      const t = Math.min(1,(now-launch)/260);
      const a = 1 - (1-t)**2;
      const start = flight.from;
      x += (start.left + start.width/2 - x) * (1-a);
      y += (start.top + start.height/2 - y) * (1-a) - Math.sin(Math.PI*t)*36;
      const scale = (start.width*(1-a)+rect.width*a)/40.8 + Math.sin(Math.PI*t)*.38;
      layer.style.transform = `translate3d(${x-60}px,${y-60}px,0) scale(${scale})`;
      layer.style.visibility = 'visible';
      target.style.visibility = 'hidden';
      center.style.visibility = around.style.visibility = 'hidden';
      if (t < 1) return;
      landed = true;
    }
    layer.style.transform = `translate3d(${x-60}px,${y-60}px,0) scale(${base})`;
    if (failed || now - launch > 12000) return finish();
    if (!tracks) return;
    if (!launched) {
      launched = true;
      origin = now;
      started();
      layer.dataset.reactionMotion = 'playing';
      target.style.visibility = 'hidden';
      poster.hidden = true;
      center.style.visibility = layer.style.visibility = 'visible';
    }
    const {main,halo,end} = tracks;
    const index = Math.floor((now-origin)*60/1000);
    main.goToAndStop(index < main.totalFrames ? index : effect!.restFrame,true);
    around.style.visibility = index < halo.totalFrames ? 'visible' : 'hidden';
    if (index < halo.totalFrames) halo.goToAndStop(index,true);
    const scale = base + (1-base)*Math.min(1,index/6,(end-index)/10);
    layer.style.transform = `translate3d(${x-60}px,${y-60}px,0) scale(${Math.max(base,scale)})`;
    if (index >= end) finish(center.querySelector('canvas')?.toDataURL());
  };
  frame = requestAnimationFrame(tick);
  return stop;
}
