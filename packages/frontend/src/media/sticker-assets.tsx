/** Library thumbnails and animations share one admission queue, one encrypted cache and one device lifetime. */
import { memo, startTransition, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { setRowPlayback } from './playback.ts';

const stickerReads = new WeakMap<Uint8Array, MediaScheduler>();
let device = sessionStore.get().device?.authKey;
sessionStore.subscribe(() => {
  const next = sessionStore.get().device?.authKey;
  if (next === device) return;
  if (device) {
    stickerReads.get(device)?.dispose();
    stickerReads.delete(device);
  }
  device = next;
});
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

export function cachedPackCover(key: Uint8Array | undefined, id: string) {
  return key && stickerReads.get(key)?.packCover(id);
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
  image:{display:'block',position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'contain'},
});

export function StickerCoverFallback() {
  return <StickerRegular aria-hidden style={{ display: 'block', width: '100%', height: '100%' }} />;
}

export const StickerPoster = memo(function StickerPoster({item,url,alt = item.lottie?.alt ?? '',fitted,inlineCover,cached=false}:{
  item: Pick<LibraryItem,'width'|'height'|'outline'|'lottie'>; url:string | undefined; alt?:string; fitted?:boolean; inlineCover?:boolean; cached?:boolean;
}) {
  const styles = usePosterStyles();
  const [loaded,show] = useState(cached);
  const [settled,finish] = useState(cached);
  const [failed,fail] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const outline = useRef<HTMLSpanElement>(null);
  useLayoutEffect(()=>{
    if (!loaded || settled || !image.current || !outline.current) return;
    // A memory hit can load before the first paint. No CSS transition would
    // start then, leaving the invisible skeleton wave running indefinitely.
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finish(true);
      return;
    }
    const timing = {duration:160,easing:'ease-out'};
    const cover = image.current.animate([{opacity:0},{opacity:1}],timing);
    const placeholder = outline.current.animate([{opacity:1},{opacity:0}],timing);
    void placeholder.finished.then(()=>finish(true),()=>{});
    return ()=>{cover.cancel(); placeholder.cancel();};
  },[loaded,settled]);
  if (failed) return inlineCover ? <StickerCoverFallback /> : <>{alt}</>;
  return <span className={styles.frame}>
    {!settled && <span ref={outline} className={styles.image} style={{display:'grid',placeItems:'center',opacity:loaded?0:1}}>
      <StickerSkeleton item={item} fitted={!!fitted}/>
    </span>}
    {url && <img ref={image} width="100%" height="100%" decoding="async" src={url} draggable={false} alt={alt}
      data-sticker-cover={inlineCover ? '' : undefined} className={styles.image} style={{opacity:loaded?1:0}}
      onLoad={()=>show(true)} onError={()=>fail(true)}/>}
  </span>;
});

// Two observers per scroll container, regardless of how many packs or rows it currently holds.
type TileVisibility = { near:(next:boolean)=>void; visible:(next:boolean)=>void };
const viewports = new WeakMap<Element | Document,ReturnType<typeof createViewport>>();
function createViewport(root: Element | Document) {
  const callbacks = new Map<Element,TileVisibility>();
  // Cover a two-screen reversal without keeping an entire pack of players.
  // Bound both row count and the estimated backing pixels of high-DPI canvases.
  type Row = { pixels: number; minScroll: number; maxScroll: number };
  const visibleRows = new Map<Element, Row>();
  const parked = new Map<Element, Row>();
  const container = root instanceof Element ? root : null;
  // The four- and eight-column grids prefetch previews proportionally.
  // Originals still follow the viewport.
  const rootMargin = container?.hasAttribute('data-pack-grid') ? '75% 0px' : '120px 0px';
  const margin = new IntersectionObserver(entries => {
    startTransition(() => {
      for (const entry of entries) callbacks.get(entry.target)?.near(entry.isIntersecting);
    });
  },{root:container,rootMargin});
  const viewport = new IntersectionObserver(entries => {
    startTransition(() => {
      const scrollTop = container?.scrollTop ?? 0;
      for (const {target, isIntersecting, boundingClientRect, rootBounds} of entries) {
        const tile = callbacks.get(target);
        if (!tile) continue;
        if (!target.hasAttribute('data-pack-row')) {
          tile.visible(isIntersecting);
        } else if (isIntersecting) {
          setRowPlayback(target,true);
          // Returning to a retained row only resumes the existing players.
          // React needs a new subscription only on first entry or after eviction.
          if (!parked.delete(target)) tile.visible(true);
          // Keep two screens beyond each edge, measured while the grid is open.
          // Skipping intervening rows must still evict distant players.
          const margin = 2 * (rootBounds?.height ?? 0);
          visibleRows.set(target,{
            pixels:boundingClientRect.width * boundingClientRect.height * devicePixelRatio ** 2,
            minScroll:rootBounds ? scrollTop + boundingClientRect.top - rootBounds.bottom - margin : -Infinity,
            maxScroll:rootBounds ? scrollTop + boundingClientRect.bottom - rootBounds.top + margin : Infinity,
          });
        } else if (visibleRows.has(target)) {
          setRowPlayback(target,false);
          parked.set(target,visibleRows.get(target)!);
          visibleRows.delete(target);
        } else if (!parked.has(target)) {
          // An opening row may already be offscreen by its first observation.
          tile.visible(false);
        }
      }
      let pixels = 0;
      for (const [node,row] of parked) {
        if (scrollTop < row.minScroll || scrollTop > row.maxScroll) {
          parked.delete(node);
          callbacks.get(node)?.visible(false);
        } else pixels += row.pixels;
      }
      for (const [oldest,row] of parked) {
        if (parked.size <= 16 && pixels <= 4 * 1024 * 1024) break;
        parked.delete(oldest);
        pixels -= row.pixels;
        callbacks.get(oldest)?.visible(false);
      }
    });
  },{root:container});
  return (node:Element,actions:TileVisibility) => {
    callbacks.set(node,actions);
    margin.observe(node);
    viewport.observe(node);
    return () => {
      callbacks.delete(node);
      visibleRows.delete(node);
      parked.delete(node);
      margin.unobserve(node);
      viewport.unobserve(node);
      if (!callbacks.size) viewports.delete(root);
    };
  };
}

export function useStickerViewport<T extends HTMLElement = HTMLSpanElement>(
  {observe = true, firstRow = false} = {},
) {
  const root = useRef<T>(null);
  const [near, setNear] = useState<boolean | undefined>(firstRow || undefined);
  // Only the known first row subscribes before the first intersection report.
  // From then on the same observer owns it, including after a fast scroll.
  const [visible, setVisible] = useState(firstRow);
  useEffect(() => {
    if (!observe) return;
    const node = root.current!;
    const container = node.closest('[data-pack-grid], [data-pack-list], [data-sticker-viewport]') ?? document;
    const watch = viewports.get(container) ?? createViewport(container);
    viewports.set(container, watch);
    return watch(node, {
      near: next => setNear(previous => next || previous !== undefined ? next : undefined),
      visible: setVisible,
    });
  }, [observe]);
  return { root, near: !!near, visible, admitted: near !== undefined || visible };
}

type RowVisibility = 'visible' | 'near' | 'far';
function useArtwork(item: LibraryItem, animated: boolean, supplied?: string, row?: RowVisibility, featured?: boolean) {
  const {root,near:localNear,visible:localVisible} = useStickerViewport({observe: !row, firstRow: !!featured});
  const visible = row ? row === 'visible' : localVisible;
  const near = row ? row === 'visible' || row === 'near' : localNear;
  const key = useStore(sessionStore).device?.authKey;
  type Poster = {id:string; key:Uint8Array; blob:Blob; url:string; cached?:boolean};
  const [poster,setPreview] = useState<Poster | null | undefined>(() => {
    if (!key || supplied || (!row && !featured)) return;
    const cover = cachedPackCover(key,item.id);
    return cover && {...cover,id:item.id,key,cached:true};
  });
  const preview = poster && (poster.key !== key || poster.id !== item.id) ? undefined : poster;
  // Keep decoded covers. A short reversal resumes the same canvas inside the overscan band.
  const admitted = visible || near || !!preview;
  const inView = useRef(visible);
  inView.current = visible;
  useEffect(()=>{
    if (visible && key) stickerReads.get(key)?.requestPump();
  },[visible,key]);
  const [motion,setMotion] = useState<Blob>();
  const [attempt,retry] = useState(0);
  useEffect(() => {
    if (!admitted || !key || supplied) return;
    const scheduler = readsFor(key);
    let local = '';
    const release = scheduler.subscribe(item.id,'preview',blob => {
      if (!blob) return setPreview(null);
      const url = scheduler.packCover(item.id)?.url ?? (local = URL.createObjectURL(blob));
      startTransition(() => setPreview(current => current?.url === url ? current : {id:item.id,key,blob,url}));
    },() => inView.current);
    return () => { release(); if (local) URL.revokeObjectURL(local); };
  },[item.id,key,admitted,attempt,supplied]);
  const canAnimate = !!supplied || !!preview || (item.id.startsWith('pack-') && preview !== null);
  const keepPlayer = visible || ((near || featured) && !!motion && item.id.startsWith('pack-'));
  useEffect(() => {
    setMotion(undefined);
    if (!key || !keepPlayer || !animated || !canAnimate) return;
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
  },[key,item.id,canAnimate,keepPlayer,animated]);

  const url = supplied ?? preview?.url;
  const alt = item.lottie?.alt ?? '';
  const tile = <span ref={root} style={{display:'grid',placeItems:'center',width:'100%',height:'100%'}}>
    {preview === null && !url ? alt : <MotionSticker blob={url ? motion : undefined} label={alt} grid paused={!visible}>
      <StickerPoster item={item} url={url} cached={!!preview?.cached}/>
    </MotionSticker>}
  </span>;
  return { tile, preview, retry: () => { setPreview(undefined); retry(n=>n+1); } };
}

// Draft and pending messages have library tickets, never a committed message's media ticket.
export function DraftSticker({item, poster}: {item:LibraryItem; poster?:string}) {
  return useArtwork(item,true,poster).tile;
}

export const PackTile = memo(function PackTile({item, choose, disabled, pressed, animated = true, row, featured}: {
  row?: RowVisibility; featured?: boolean;
  item: PackSticker; choose?: (item: PackSticker, preview: Blob, tile: HTMLButtonElement) => void; disabled?: boolean; animated?: boolean; pressed?: boolean;
}) {
  const {tile,preview,retry} = useArtwork(item,animated,undefined,row,featured);
  return choose ? <button type="button" data-pack-tile={item.id} aria-pressed={pressed} title={item.name}
    aria-label={preview === null ? '重试加载' + item.name : item.name} disabled={disabled || preview === undefined}
    onPointerDown={e => e.preventDefault()} onClick={event => preview ? choose(item,preview.blob,event.currentTarget) : retry()}>
    {tile}
  </button> : tile;
});
