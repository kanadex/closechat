/** Library thumbnails and animations share one admission queue, one encrypted cache and one device lifetime. */
import { memo, startTransition, useEffect, useRef, useState } from 'react';
import { makeStyles, SkeletonItem, tokens } from '@fluentui/react-components';
import { StickerRegular } from '@fluentui/react-icons';
import type { StickerList, PackSticker, PackRequest, PackTicketResult } from '@closechat/shared/protocol';
import { openDeviceValue } from '../secure-projection.ts';
import { sharedChat } from '../session-channel.ts';
import { socketStore } from '../socket.ts';
import { api, ApiError, mediaReadDelay } from '../api.ts';
import { mediaCache } from '../media-cache.ts';
import { MediaScheduler } from '../media-scheduler.ts';
import { sessionStore, useStore } from '../stores.ts';
import { MotionSticker } from './lottie.tsx';

const stickerReads = new WeakMap<Uint8Array, MediaScheduler>();
mediaCache.onImagesCleared(cutoff => {
  const key = sessionStore.get().device?.authKey;
  if (key) stickerReads.get(key)?.clearBefore(cutoff);
});
async function packTickets(authKey: Uint8Array, items: PackRequest[], signal: AbortSignal) {
  const session = sessionStore.get();
  if (session.device?.authKey !== authKey || !session.identity) throw Error('device_changed');
  const account = session.identity.account_id;
  const request = sharedChat.packBatch(items);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  type Result = PackTicketResult & { account: string; request_id: string };
  const result = await new Promise<Result>((resolve, reject) => {
    const stop = () => { unsubscribe(); reject(timeout.reason); };
    const unsubscribe = sharedChat.subscribe(frame => {
      if ((frame.type !== 'stickers.tickets.result' && frame.type !== 'error') || frame.request_id !== request) return;
      unsubscribe();
      timeout.removeEventListener('abort', stop);
      if (frame.type === 'error') {
        reject(new ApiError(frame.code, frame.code === 'rate_limited' ? 429 : 503, '贴纸暂时无法加载'));
        return;
      }
      resolve(openDeviceValue<Result>(authKey, frame.data));
    });
    timeout.addEventListener('abort', stop, {once:true});
  });
  timeout.throwIfAborted();
  if (sessionStore.get().device?.authKey !== authKey || sessionStore.get().identity?.account_id !== account
    || result.account !== account || result.request_id !== request) throw Error('stale_pack_tickets');
  if ('retryAfter' in result) throw new ApiError('rate_limited', 429, '请稍后重试', {}, String(result.retryAfter));
  if (!Array.isArray(result.tickets) || result.tickets.length !== items.length || result.tickets.some((ticket,i) =>
    ticket !== null && (ticket.sticker_id !== items[i]![0] || ticket.variant !== items[i]![1]))) throw Error('invalid_pack_tickets');
  return result.tickets;
}

export function readsFor(authKey: Uint8Array): MediaScheduler {
  let reads = stickerReads.get(authKey);
  if (!reads) {
    const prepare = async (items: PackRequest[], signal: AbortSignal) => {
      if (!socketStore.get().synced) {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
        await new Promise<void>((resolve,reject) => {
          const cancel = () => { unsubscribe(); reject(timeout.reason); };
          const unsubscribe = socketStore.subscribe(() => {
            if (!socketStore.get().synced) return;
            unsubscribe();
            timeout.removeEventListener('abort',cancel);
            resolve();
          });
          timeout.addEventListener('abort',cancel,{once:true});
        });
      }
      if (!socketStore.get().packTickets) throw new ApiError('connecting',429,'正在连接',{},'0.1');
      return packTickets(authKey, items, signal);
    };
    reads = new MediaScheduler((id, variant, signal, reserve, display, cacheOnly, ticket) =>
      api.sticker(id, variant, authKey, signal, reserve, display, cacheOnly, ticket), mediaReadDelay, () => {
        const status = socketStore.get();
        if (status.synced) return status.packTickets ? prepare : undefined;
        return status.packTickets || status.state === 'connecting' || status.state === 'authenticating'
          || status.state === 'ready' ? prepare : undefined;
      });
    stickerReads.set(authKey, reads);
  }
  return reads;
}
type LibraryItem = StickerList['stickers'][number];

// 输入只用于还原固定大小的位图，不能向样式传递任意路径、标记或远程地址。
function outlineMask(encoded: string | undefined) {
  if (!encoded || !/^[A-Za-z0-9+/]{96}$/.test(encoded)) return;
  const bits = atob(encoded);
  const on = (i: number) => bits.charCodeAt(i >> 3) & (128 >> (i & 7));
  let path = '';
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 24;) {
      if (!on(y * 24 + x)) { x++; continue; }
      const start = x++;
      while (x < 24 && on(y * 24 + x)) x++;
      path += 'M' + start + ' ' + y + 'h' + (x - start) + 'v1h-' + (x - start) + 'Z';
    }
  }
  if (!path) return;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" preserveAspectRatio="none"><path d="' + path + '"/></svg>';
  return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
}

export const StickerSkeleton = memo(function StickerSkeleton({ item, fitted }: { item: Pick<LibraryItem,'width'|'height'|'outline'>; fitted?: boolean }) {
  // The library uses square cells. A chat frame already has the correct aspect ratio.
  const ratio = fitted ? 1 : item.width / item.height;
  const mask = outlineMask(item.outline);
  return <SkeletonItem as="span" animation="wave" aria-hidden data-sticker-outline={mask ? 'alpha' : 'bounds'}
    style={{ display: 'block', pointerEvents: 'none', width: Math.min(1, ratio) * 100 + '%', height: Math.min(1, 1 / ratio) * 100 + '%',
      maskImage: mask, WebkitMaskImage: mask, maskSize: '100% 100%', WebkitMaskSize: '100% 100%',
      borderRadius: mask ? 0 : tokens.borderRadiusMedium }} />;
});

const usePosterStyles = makeStyles({
  frame:{display:'grid',width:'100%',height:'100%',placeItems:'center',position:'relative'},
  image:{display:'block',position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'contain',
    '@media (prefers-reduced-motion: no-preference)': {transition:'opacity 160ms ease-out'}},
});

export function StickerCoverFallback() {
  return <StickerRegular aria-hidden style={{ display: 'block', width: '100%', height: '100%' }} />;
}

export function StickerPoster({item,url,alt = item.lottie?.alt ?? '',fitted,inlineCover}:{
  item: Pick<LibraryItem,'width'|'height'|'outline'|'lottie'>; url:string; alt?:string; fitted?:boolean; inlineCover?:boolean;
}) {
  const styles = usePosterStyles();
  const [loaded,show] = useState(false);
  const [settled,finish] = useState(false);
  const [failed,fail] = useState(false);
  if (failed) return inlineCover ? <StickerCoverFallback /> : <>{alt}</>;
  return <span className={styles.frame}>
    {!settled && <span className={styles.image} style={{display:'grid',placeItems:'center',opacity:loaded?0:1}}>
      <StickerSkeleton item={item} fitted={!!fitted}/>
    </span>}
    <img width="100%" height="100%" decoding="async" src={url} draggable={false} alt={alt}
      data-sticker-cover={inlineCover ? '' : undefined} className={styles.image} style={{opacity:loaded?1:0}}
      onLoad={()=>{
        show(true);
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) finish(true);
      }} onError={()=>fail(true)} onTransitionEnd={()=>finish(true)}/>
  </span>;
}

// Two observers per scroll container, regardless of how many packs or rows it currently holds.
type TileVisibility = { near:(next:boolean)=>void; visible:(next:boolean)=>void };
const viewports = new WeakMap<Element | Document,ReturnType<typeof createViewport>>();
function createViewport(root: Element | Document) {
  const callbacks = new Map<Element,TileVisibility>();
  const observe = (kind:keyof TileVisibility, rootMargin:string) => new IntersectionObserver(entries => {
    startTransition(() => {
      for (const entry of entries) callbacks.get(entry.target)?.[kind](entry.isIntersecting);
    });
  },{root:root === document ? null : root,rootMargin});
  const margin = observe('near','100px 0px');
  const viewport = observe('visible','0px');
  return (node:Element,actions:TileVisibility) => {
    callbacks.set(node,actions);
    margin.observe(node);
    viewport.observe(node);
    return () => {
      callbacks.delete(node);
      margin.unobserve(node);
      viewport.unobserve(node);
      if (!callbacks.size) viewports.delete(root);
    };
  };
}

export function useStickerViewport() {
  const root = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = root.current!;
    const container = node.closest('[data-pack-grid], [data-pack-list], [data-sticker-viewport]') ?? document;
    const watch = viewports.get(container) ?? createViewport(container);
    viewports.set(container, watch);
    return watch(node, { near: setNear, visible: setVisible });
  }, []);
  return { root, near, visible };
}

function useArtwork(item: LibraryItem, animated: boolean, supplied?: string) {
  const { root, near, visible } = useStickerViewport();
  const key = useStore(sessionStore).device?.authKey;
  const [poster,setPreview] = useState<{id:string; key:Uint8Array; blob:Blob; url:string} | null>();
  const preview = poster && (poster.key !== key || poster.id !== item.id) ? undefined : poster;
  // Leave the decoded poster mounted on scroll. Only the expensive player follows visibility.
  const admitted = near || !!preview;
  const inView = useRef(visible);
  inView.current = visible;
  useEffect(()=>{
    if (visible && key) stickerReads.get(key)?.requestPump();
  },[visible,key]);
  const [motion,setMotion] = useState<Blob>();
  const [attempt,retry] = useState(0);
  useEffect(() => {
    setPreview(undefined);
    if (!admitted || !key || supplied) return;
    let url = '';
    const release = readsFor(key).subscribe(item.id,'preview',blob => {
      if (!blob) return setPreview(null);
      url = URL.createObjectURL(blob);
      startTransition(() => setPreview({id:item.id,key,blob,url}));
    },() => inView.current);
    return () => { release(); if (url) URL.revokeObjectURL(url); };
  },[item.id,key,admitted,attempt,supplied]);
  const canAnimate = !!supplied || !!preview || (item.id.startsWith('pack-') && preview !== null);
  useEffect(() => {
    setMotion(undefined);
    if (!key || !visible || !animated || !canAnimate) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let release: (()=>void) | undefined;
    const sync = () => {
      release?.();
      setMotion(undefined);
      if (!reduced.matches) release = readsFor(key).subscribe(item.id,'original',blob => startTransition(() => setMotion(blob ?? undefined)),() => true);
    };
    const timer = item.id.startsWith('pack-') || readsFor(key).has(item.id,'original') ? (sync(), undefined) : window.setTimeout(sync,140);
    reduced.addEventListener('change',sync);
    return () => { clearTimeout(timer); release?.(); reduced.removeEventListener('change',sync); };
  },[key,item.id,canAnimate,visible,animated]);

  const url = supplied ?? preview?.url;
  const alt = item.lottie?.alt ?? '';
  const tile = <span ref={root} style={{display:'grid',placeItems:'center',width:'100%',height:'100%'}}>
    {url ? <MotionSticker blob={motion} label={alt} grid>
      <StickerPoster key={url} item={item} url={url}/>
    </MotionSticker> : preview === null ? alt : <StickerSkeleton item={item} />}
  </span>;
  return { tile, preview, retry };
}

// Draft and pending messages have library tickets, never a committed message's media ticket.
export function DraftSticker({item, poster}: {item:LibraryItem; poster?:string}) {
  return useArtwork(item,true,poster).tile;
}

export const PackTile = memo(function PackTile({item, choose, disabled, pressed, animated = true}: {
  item: PackSticker; choose?: (item: PackSticker, preview: Blob, tile: HTMLButtonElement) => void; disabled?: boolean; animated?: boolean; pressed?: boolean;
}) {
  const {tile,preview,retry} = useArtwork(item,animated);
  return choose ? <button type="button" data-pack-tile={item.id} aria-pressed={pressed} title={item.name}
    aria-label={preview === null ? '重试加载' + item.name : item.name} disabled={disabled || preview === undefined}
    onPointerDown={e => e.preventDefault()} onClick={event => preview ? choose(item,preview.blob,event.currentTarget) : retry(n=>n+1)}>
    {tile}
  </button> : tile;
});
