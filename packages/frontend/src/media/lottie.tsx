/** Only transfer ticketed bytes. Keep a decoded poster under the first composited frame. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { makeStyles, mergeClasses } from '@fluentui/react-components';
import type { AnimationItem } from 'lottie-web';
import { unpack } from './tgs.ts';
import { renderTile } from './tile-renderer.ts';
import { observePlayback } from './playback.ts';

const useStyles = makeStyles({
  frame:{position:'relative',display:'grid',placeItems:'center',width:'100%',height:'100%',pointerEvents:'none'},
  poster:{display:'grid',placeItems:'center',width:'100%',height:'100%',minWidth:0,minHeight:0},
  player:{position:'absolute',inset:0,opacity:0},
  fadeIn:{opacity:1,'@media (prefers-reduced-motion: no-preference)':{transition:'opacity 130ms ease-out'}},
  fadeOut:{opacity:0,'@media (prefers-reduced-motion: no-preference)':{transition:'opacity 120ms ease-in 20ms'}},
});

export function MotionSticker({blob, label, children, grid}: {
  blob?: Blob | undefined; label:string; children?:ReactNode; grid?:boolean;
}) {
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
    const stop = () => { tile?.release(); player?.destroy(); player = undefined; };
    const fail = () => { stop(); if (!request.signal.aborted) setReady(undefined); };
    const reveal = () => {
      // Give the browser a paint opportunity before beginning the crossfade.
      frame = requestAnimationFrame(()=>{
        if (!request.signal.aborted) setReady(blob);
      });
    };
    const playSvg = () => {
      void Promise.all([import('lottie-web/build/player/lottie_light'),unpack(blob,request.signal)])
        .then(([module, animationData]) => {
          if (request.signal.aborted) return;
          player = module.default.loadAnimation({container:host,animationData,renderer:'svg',
            autoplay:false,loop:true,rendererSettings:{preserveAspectRatio:'xMidYMid meet'}});
          player.addEventListener('data_failed',fail);
          player.addEventListener('error',fail);
          player.addEventListener('DOMLoaded',() => {
            if (request.signal.aborted) return;
            if (active) player?.play();
            reveal();
          });
        }).catch(fail);
    };
    const start = () => {
      if (!active || started) return;
      started = true;
      if (grid) {
        try {
          tile = renderTile(host,blob,ok=>{
            if (request.signal.aborted) return;
            if (ok) reveal();
            else { tile?.release(); tile = undefined; setReady(undefined); playSvg(); }
          });
          if (tile) return;
        } catch { /* No transferable canvas in this browser. */ }
      }
      playSvg();
    };
    const unsubscribe = observePlayback(host,next => {
      if (active === next) return;
      active = next;
      if (!started) {
        cancelAnimationFrame(frame);
        if (active) frame = requestAnimationFrame(start);
      } else if (tile) tile.play(active);
      else if (active) player?.play();
      else player?.pause();
    });
    return () => {
      request.abort();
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
