/* Chat image frames reserve space before loading. The full-screen viewer fetches and scales the uncropped image. */
import { observeTransition } from '../telemetry.ts';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { Button, DialogSurface, Spinner, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { AddRegular, ArrowDownloadRegular, DismissRegular, StickerAddRegular, SubtractRegular } from '@fluentui/react-icons';
import { formatBytes } from '../format.ts';
import { mediaCache } from '../media-cache.ts';
import { MAX_GIF_AUTO_BYTES, type MessageReplyHeader, type ImageAttachment, type StickerCover } from '@closechat/shared/protocol';
import { api, mediaReadDelay } from '../api.ts';
import { MediaScheduler } from '../media-scheduler.ts';
import { sessionStore, useStore } from '../stores.ts';
import { MotionSticker } from '../media/lottie.tsx';
import { usePlaybackSurface } from '../media/playback.ts';
import { DraftSticker, StickerCoverFallback, StickerPoster, StickerSkeleton, useStickerViewport } from '../media/sticker-assets.tsx';
import { AppDialog } from '../surface-motion.tsx';
import { ErrorState } from '../ui.tsx';
import { resolveImagePreview } from './chat-timeline.ts';

export const croppedPreviewImage = { width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center', display: 'block' } as const;

const useStyles = makeStyles({
  imageFrame: {
    position: 'relative', display: 'grid', placeItems: 'center', overflow: 'hidden',
    width: 'min(var(--preview-width), 64vw)', maxWidth: '100%', aspectRatio: 'var(--preview-ratio)',
    backgroundColor: tokens.colorNeutralBackground3, borderRadius: tokens.borderRadiusMedium,
  },
  sticker: {
    backgroundColor: 'transparent', borderRadius: 0,
    '& img': { objectFit: 'contain' },
    '& button:not(:disabled)': { backgroundColor: 'transparent' },
  },
  openQuote: { display: 'none', position: 'absolute', inset: 0, padding: 0, border: 0, backgroundColor: 'transparent',
    '@media (pointer: coarse), (max-width: 767px)': { display: 'block' } },
  cover: {
    display: 'inline-block', verticalAlign: 'middle', width: '20px', height: '20px', overflow: 'hidden',
  },
  thumbnailState: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' },
  imageButton: { position: 'absolute', inset: 0, padding: 0, width: '100%', height: '100%', minWidth: 0, border: 0, overflow: 'hidden' },
  previewImage: croppedPreviewImage,
  download: { position: 'absolute', inset: 0, display: 'grid', placeContent: 'center', justifyItems: 'center',
    gap: '4px', backgroundColor: 'rgba(0,0,0,.16)', color: 'white', pointerEvents: 'none',
    '& > svg, & > span': { borderRadius: '24px', backgroundColor: 'rgba(0,0,0,.56)', padding: '2px 7px' },
    '& > svg': { padding: '7px', fontSize: '26px', border: '2px solid rgba(255,255,255,.82)' } },
  surface: { inset: 0, willChange: 'transform, opacity', contain: 'strict', width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', padding: 0, margin: 0,
    boxSizing: 'border-box', border: 0, borderRadius: 0, boxShadow: 'none', backgroundColor: tokens.colorNeutralBackground1 },
  viewer: { contain: 'layout paint', display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', height: '100%', minHeight: 0 },
  toolbar: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', padding: '8px 12px' },
  stage: { overflow: 'auto', overscrollBehavior: 'contain', minWidth: 0, minHeight: 0, scrollbarWidth: 'none' },
  canvas: { display: 'grid', placeItems: 'center', minWidth: '100%', minHeight: '100%' },
  original: { display: 'block', objectFit: 'contain', userSelect: 'none', border: 0 },
});

export function previewSize(width: number, height: number, scale = 1) {
  const frame = resolveImagePreview(width, height);
  return { '--preview-width': frame.width * scale + 'px', '--preview-ratio': String(frame.ratio) };
}

function stickerSize({ width, height }: ImageAttachment) {
  const ratio = width > 0 && height > 0 ? Math.max(.5, Math.min(2, width / height)) : 1;
  return { '--preview-width': 156 * Math.min(1, ratio) + 'px', '--preview-ratio': String(ratio) };
}

type Variant = 'preview' | 'original';
export const MediaAccess=createContext<string|undefined>(undefined);
const imageReads = new WeakMap<Uint8Array, MediaScheduler>();
mediaCache.onImagesCleared(cutoff => {
  const key = sessionStore.get().device?.authKey;
  if (key) imageReads.get(key)?.clearBefore(cutoff);
});

// Reopen encrypted cache entries through a fresh server ticket after visibility changes.
export function invalidateImageReads() {
  const key = sessionStore.get().device?.authKey;
  if (key) {
    imageReads.get(key)?.dispose();
    imageReads.delete(key);
    window.dispatchEvent(new Event('closechat:media-reset'));
  }
}

// A visible poster keeps listening after a miss. A second message can finish the
// download while this row is still mounted, including during the initial probe.
export function subscribeCachedGif(reads: MediaScheduler, id: string, bytes: number, done: (blob: Blob) => void) {
  let pending = false;
  let changed = false;
  let release: (() => void) | undefined;
  let stop: (() => void) | undefined;
  function probe() {
    if (pending) { changed = true; return; }
    pending = true;
    changed = false;
    release = reads.subscribe(id, 'original', blob => {
      pending = false;
      if (blob) {
        stop?.();
        done(blob);
      } else if (changed) probe();
    }, () => true, undefined, true);
  }
  if (reads.has(id, 'original')) probe();
  else stop = mediaCache.watchOriginal(bytes, probe);
  return () => { stop?.(); release?.(); };
}

function useImageUrl(id: string, variant: Variant, onSize?: (size: number) => void, visible = true, enabled = true, cachedGifBytes?: number) {
  const display=useContext(MediaAccess);
  const authKey = useStore(sessionStore).device?.authKey;
  const [url, setUrl] = useState('');
  const [motion, setMotion] = useState<Blob>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const priority = useRef(visible);
  useLayoutEffect(() => {
    priority.current = visible;
    if (enabled && authKey) imageReads.get(authKey)?.pump();
  }, [visible, authKey, enabled]);
  useLayoutEffect(() => {
    let objectUrl = '';
    setUrl('');
    setMotion(undefined);
    setFailed(false);
    if (!authKey || !enabled) return;
    let reads = imageReads.get(authKey);
    if (!reads) {
      reads = new MediaScheduler((mediaId, kind, signal, reserve, access, only) =>
        api.image(mediaId, kind, authKey, signal, reserve, access, only), mediaReadDelay);
      imageReads.set(authKey, reads);
    }
    const show = (image: Blob | null) => {
      if (!image) { setFailed(true); return; }
      if (image.type === 'application/x-tgsticker') {
        setMotion(image);
        return;
      }
      objectUrl = URL.createObjectURL(image);
      onSize?.(image.size);
      setUrl(objectUrl);
    };
    // React can replay layout effects before the first paint. Subscribe once the
    // commit settles, so a discarded mount never starts a ticket or publishes a
    // blob URL that has already been revoked when the <img> receives it.
    let active = true;
    let release: (() => void) | undefined;
    queueMicrotask(() => {
      if (!active) return;
      release = cachedGifBytes === undefined || (display && reads.has(id, variant))
        ? reads.subscribe(id, variant, show, () => priority.current, display, cachedGifBytes !== undefined)
        : display ? undefined : subscribeCachedGif(reads, id, cachedGifBytes, show);
    });
    const clear = () => {
      active = false;
      release?.();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = '';
    };
    const invalidate = () => { clear(); setUrl(''); setMotion(undefined); setAttempt(value => value + 1); };
    window.addEventListener('closechat:media-reset',invalidate);
    return () => { window.removeEventListener('closechat:media-reset',invalidate);clear(); };
  }, [attempt, authKey, id, variant, onSize, display, enabled, cachedGifBytes]);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return { url, motion, failed, retry };
}

// Only mounted frames own URLs. Eviction unmounts the preview and revokes its URL.
const offscreen = new Map<HTMLDivElement, { bytes: number; evict: () => void }>();
function retainPreview(node: HTMLDivElement, bytes: number, evict: () => void) {
  offscreen.set(node, { bytes, evict });
  let total = 0;
  for (const entry of offscreen.values()) total += entry.bytes;
  for (const [frame, entry] of offscreen) {
    if (offscreen.size <= 32 && total <= 8 * 1024 * 1024) break;
    offscreen.delete(frame);
    total -= entry.bytes;
    entry.evict();
  }
}

export function ImageFrame({ attachment, onOpen, thumbnail, passive, inline }: {
  inline?: boolean;
  attachment: ImageAttachment; thumbnail?: boolean; onOpen?: () => void; passive?: boolean;
}) {
  const styles = useStyles();
  const [image, observe] = useState<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState(0);
  const key = useStore(sessionStore).device?.authKey;
  const enabled = !!onOpen;
  useLayoutEffect(() => { setLoaded(0); }, [attachment.id, key, enabled]);
  useLayoutEffect(() => {
    if (!image || near || !loaded || !enabled) return;
    retainPreview(image, loaded, () => setLoaded(0));
    return () => { offscreen.delete(image); };
  }, [image, near, loaded, enabled]);
  useEffect(() => {
    if (!enabled || !image) return;
    let enter: number | undefined;
    const visibility = new IntersectionObserver(entries => {
      setVisible(entries.at(-1)?.isIntersecting ?? false);
    });
    const margin = new IntersectionObserver(entries => {
      window.clearTimeout(enter);
      const visible = entries.at(-1)?.isIntersecting ?? false;
      if (!visible || !thumbnail) setNear(visible);
      else enter = window.setTimeout(() => setNear(true), 40);
    }, { rootMargin: thumbnail ? '80px' : '320px' });
    visibility.observe(image);
    margin.observe(image);
    return () => { visibility.disconnect(); margin.disconnect(); window.clearTimeout(enter); };
  }, [image, enabled, thumbnail]);
  const sticker = attachment.presentation === 'sticker';
  const geometry = thumbnail ? { width: '100%', aspectRatio: '1' }
    : sticker ? stickerSize(attachment) : previewSize(attachment.width, attachment.height);
  return <div {...(passive ? { inert: '' } : {})} className={mergeClasses(styles.imageFrame, sticker && styles.sticker)}
    style={inline ? {display:'inline-grid',verticalAlign:'middle',width:'1.6em',height:'1.6em'} : geometry as CSSProperties} ref={observe} data-media-preview={attachment.id} data-sticker={sticker || undefined}>
    {!onOpen && attachment.lottie && attachment.id.startsWith('pack-') ? <DraftSticker item={attachment}/>
      : (visible || near || loaded > 0) && onOpen ? <PreviewImage key={attachment.id} visible={visible} onSize={setLoaded} attachment={attachment} thumbnail={!!thumbnail || !!passive} onOpen={onOpen} />
      : sticker && (!onOpen || attachment.lottie) ? <StickerSkeleton item={attachment} fitted={!thumbnail}/> : null}
  </div>;
}

export function useReducedMotion() {
  const [reduce, set] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const change = () => set(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return reduce;
}

function PreviewImage({ attachment, onOpen, thumbnail, onSize, visible }: { attachment: ImageAttachment; onOpen: () => void; thumbnail: boolean; onSize: (size: number) => void; visible: boolean }) {
  const styles = useStyles();
  const { id, mime, bytes } = attachment;
  const sticker = attachment.presentation === 'sticker';
  const reduced = useReducedMotion();
  const gif = !thumbnail && mime === 'image/gif';
  const [requested, request] = useState(false);
  const manual = !requested && (reduced || bytes > MAX_GIF_AUTO_BYTES);
  const image = useImageUrl(id, 'preview', onSize, visible);
  const animate = gif ? requested || !reduced : !!attachment.lottie && !thumbnail && !reduced;
  const animation = useImageUrl(id, 'original', undefined, visible, visible && animate, gif && manual ? bytes : undefined);
  const playing = gif && visible && !!animation.url && (!manual || !reduced);
  const action = gif && !playing && (manual || animation.failed);
  useEffect(() => { if (!visible) request(false); }, [visible]);
  useEffect(() => {
    if (!gif || bytes <= MAX_GIF_AUTO_BYTES) return;
    return mediaCache.onImagesCleared(cutoff => {
      if (cutoff !== Infinity) return;
      request(false);
      animation.retry();
    });
  }, [gif, bytes, animation.retry]);
  if ((sticker || mime === 'image/gif') && !image.url && !image.failed && !playing && !animation.motion)
    return <div className={styles.thumbnailState} role="status" aria-label={attachment.lottie ? '加载贴纸' : '加载表情'}>
      <StickerSkeleton item={attachment} fitted={!thumbnail}/>
    </div>;
  if (attachment.lottie && (image.url || animation.motion)) return <Button appearance="subtle" className={styles.imageButton}
    aria-label={'查看贴纸 ' + attachment.lottie.alt} onClick={onOpen}>
    <MotionSticker grid blob={animation.motion} label={attachment.lottie.alt}>
      {image.url ? <StickerPoster item={attachment} fitted={!thumbnail} url={image.url}/>
        : image.failed ? attachment.lottie.alt : <StickerSkeleton item={attachment} fitted={!thumbnail}/>}
    </MotionSticker>
  </Button>;
  if (!image.url && thumbnail) return <div className={styles.thumbnailState}>
    {image.failed ? <Button size="small" appearance="secondary" style={{ minWidth: 0, paddingInline: 6 }} onClick={image.retry}>重新加载</Button>
      : <Spinner size="tiny" aria-label={sticker ? '正在加载动画表情' : '正在加载图片'} />}
  </div>;
  if (!image.url && !playing) return image.failed ? <Button appearance="subtle" onClick={image.retry}>重试加载</Button> : <Spinner size="tiny" label={sticker ? '正在加载动画表情' : '正在加载图片'} />;
  return <Button appearance="subtle" className={styles.imageButton} data-gif={gif ? playing ? 'playing' : 'poster' : undefined}
    aria-label={action ? (manual ? '加载动图 ' : '重试动图 ') + formatBytes(bytes) : sticker ? '查看动画表情' : '查看大图'}
    onClick={action ? () => { request(true); if (!manual) animation.retry(); } : onOpen}>
    {sticker ? <StickerPoster item={attachment} fitted={!thumbnail} url={playing ? animation.url : image.url} alt="动画表情"/>
      : <img src={playing ? animation.url : image.url} className={styles.previewImage} alt="聊天图片" />}
    {action ? <span className={styles.download}><ArrowDownloadRegular /><span>{formatBytes(bytes)}</span></span>
      : gif && !playing && visible && requested ? <span className={styles.thumbnailState} role="status" aria-label="加载动图">
          <StickerSkeleton item={attachment} fitted/>
        </span> : null}
  </Button>;
}

// Quotes load just the poster. The viewer requests the original through the same media session.
export function ReplyImage({ image, onOpen }: {
  image: NonNullable<MessageReplyHeader['image']>; onOpen?: () => void;
}) {
  const styles = useStyles();
  const { root, near, visible } = useStickerViewport();
  const preview = useImageUrl(image.id, 'preview', undefined, visible, near);
  return <span ref={root} className={styles.imageFrame} data-reply-image
    style={previewSize(image.width, image.height, .5) as CSSProperties}>
    {preview.url ? <img className={styles.previewImage} src={preview.url} alt="引用图片" draggable={false} />
      : preview.failed ? '[图片]' : near ? <Spinner size="tiny" aria-label="加载引用图片" /> : null}
    {onOpen && <button type="button" className={styles.openQuote} aria-label="查看引用图片" onClick={onOpen} />}
  </span>;
}

function Cover({ id, alt, outline }: StickerCover) {
  const styles = useStyles();
  const { root, near, visible } = useStickerViewport();
  const image = useImageUrl(id, 'preview', undefined, visible, near);
  const item = useMemo(() => outline ? { ...stickerCanvas, outline } : stickerCanvas, [outline]);
  return <span ref={root} className={styles.cover} data-sticker-slot="" role="img" aria-label={'贴纸 ' + alt} title={alt}>
    {near && (image.failed ? <StickerCoverFallback />
      : image.url ? <StickerPoster key={image.url} item={item} url={image.url} alt={alt} inlineCover />
      : <StickerSkeleton item={item} />)}
  </span>;
}

export function CoveredText({ text, covers }: { text: string; covers?: StickerCover[] | undefined }) {
  if (!covers?.length) return <>{text}</>;
  let start = 0;
  const pieces = [];
  for (const cover of covers) {
    const { offset, alt } = cover;
    if (offset < start || !text.startsWith(alt, offset)) continue;
    pieces.push(text.slice(start, offset), <Cover key={offset} {...cover} />);
    start = offset + alt.length;
  }
  return <>{pieces}{text.slice(start)}</>;
}

const minZoom = 0.25;
const maxZoom = 10;

type ViewerProps = {
  sticker?: boolean;
  id: string; open: boolean; onClose: () => void; onExited: () => void; onCollect?: () => void;
};

// Portal, focus management and the Fluent motion stay mounted independently of
// image decode, ResizeObserver, pan and zoom updates.
export function ImageViewer({ onExited, ...props }: ViewerProps) {
  const styles = useStyles();
  const finish = useRef<ReturnType<typeof observeTransition>>();
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (!props.open && !wasOpen.current) return;
    wasOpen.current = props.open;
    const stop = observeTransition(props.sticker
      ? (props.open ? 'viewer.sticker.open' : 'viewer.sticker.close')
      : (props.open ? 'viewer.image.open' : 'viewer.image.close'));
    finish.current = stop;
    return () => { stop(false); finish.current = undefined; };
  },[props.open,props.sticker]);
  return <AppDialog open={props.open} onOpenChange={(_, data) => { if (!data.open) props.onClose(); }}
    onEntered={() => finish.current?.(true)}
    onExited={() => { finish.current?.(true); onExited(); }}>
    <DialogSurface className={styles.surface} data-viewport-dialog="" aria-label={props.sticker ? '动画表情' : '聊天图片'}>
      <ViewerContents {...props}/>
    </DialogSurface>
  </AppDialog>;
}

const stickerCanvas = {width:512,height:512};
function ViewerAnimation({id, blob}: {id:string;blob:Blob}) {
  const poster = useImageUrl(id,'preview');
  return <MotionSticker label="贴纸" blob={blob}>
    {poster.url ? <img src={poster.url} width="100%" height="100%" alt="贴纸封面" />
      : <StickerSkeleton item={stickerCanvas}/>}
  </MotionSticker>;
}

function ViewerContents({ id, open, onClose, onCollect, sticker = false }: Omit<ViewerProps,'onExited'>) {
  const styles = useStyles();
  const image = useImageUrl(id, 'original');
  const surface = usePlaybackSurface();
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number }>();
  const [zoom, setZoom] = useState(1);
  const [dimensions, setNatural] = useState({ width: 0, height: 0 });
  const natural = image.motion ? stickerCanvas : dimensions;
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const previousZoom = useRef(1);
  const focus = useRef<{ x: number; y: number; relativeX: number; relativeY: number }>();
  const available = natural.width && natural.height ? Math.min(viewport.width / natural.width, viewport.height / natural.height) : 0;
  const fit = image.motion ? Math.min(1, available * 0.88) : available;
  const width = natural.width * fit * zoom;
  const height = natural.height * fit * zoom;

  function changeZoom(next: number, x?: number, y?: number) {
    const node = stage.current;
    const nextZoom = Math.max(minZoom, Math.min(maxZoom, next));
    if (!node || !width || !height || nextZoom === zoom) return;
    const atX = x ?? node.clientWidth / 2;
    const atY = y ?? node.clientHeight / 2;
    focus.current = { x: atX, y: atY,
      relativeX: (node.scrollLeft + atX - Math.max(0, (node.clientWidth - width) / 2)) / width,
      relativeY: (node.scrollTop + atY - Math.max(0, (node.clientHeight - height) / 2)) / height };
    setZoom(nextZoom);
  }

  useLayoutEffect(() => {
    const node = stage.current;
    if (!node || !open) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setViewport(prev => prev.width === width && prev.height === height ? prev : { width, height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [open]);

  useLayoutEffect(() => {
    const node = stage.current;
    const anchor = focus.current;
    if (!node || !anchor || previousZoom.current === zoom) return;
    node.scrollLeft = anchor.relativeX * width + Math.max(0, (node.clientWidth - width) / 2) - anchor.x;
    node.scrollTop = anchor.relativeY * height + Math.max(0, (node.clientHeight - height) / 2) - anchor.y;
    previousZoom.current = zoom;
    focus.current = undefined;
  }, [height, width, zoom]);

  useEffect(() => {
    const node = stage.current;
    if (!node || !open) return;
    const wheel = (event: WheelEvent) => {
      if (!width || !event.deltaY) return;
      event.preventDefault();
      const rect = node.getBoundingClientRect();
      changeZoom(zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12), event.clientX - rect.left, event.clientY - rect.top);
    };
    node.addEventListener('wheel', wheel, { passive: false });
    return () => node.removeEventListener('wheel', wheel);
  }, [open, width, height, zoom]);

  function startPan(event: PointerEvent<HTMLDivElement>) {
    const node = event.currentTarget;
    if (event.pointerType !== 'mouse' || event.button !== 0 || zoom <= 1) return;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: node.scrollLeft, top: node.scrollTop };
    node.setPointerCapture(event.pointerId);
  }
  return <div className={styles.viewer} ref={surface}>
    <div className={styles.toolbar} role="group" aria-label={sticker ? '动画表情查看工具' : '图片查看工具'}>
      {onCollect && !image.motion ? <Button appearance="subtle" icon={<StickerAddRegular />} aria-label="添加到表情" title="添加到表情"
        onClick={onCollect} /> : null}
      <Button appearance="subtle" icon={<SubtractRegular />} aria-label="缩小" disabled={!width || zoom <= minZoom} onClick={() => changeZoom(zoom / 1.25)} />
      <Button appearance="subtle" aria-label="恢复适屏" disabled={!width} onClick={() => changeZoom(1)}>{Math.round(zoom * 100)}%</Button>
      <Button appearance="subtle" icon={<AddRegular />} aria-label="放大" disabled={!width || zoom >= maxZoom} onClick={() => changeZoom(zoom * 1.25)} />
      <Button appearance="subtle" icon={<DismissRegular />} aria-label="关闭" onClick={onClose} />
    </div>
    <div ref={stage} className={styles.stage} onPointerDown={startPan} onLostPointerCapture={() => { drag.current = undefined; }}
      onPointerMove={event => {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        event.currentTarget.scrollLeft = active.left + active.x - event.clientX;
        event.currentTarget.scrollTop = active.top + active.y - event.clientY;
      }}>
      <div className={styles.canvas} style={{ width, height }}>
        {image.motion ? <div style={{width,height}}>
          <ViewerAnimation id={id} blob={image.motion}/>
        </div> : image.url ? <img src={image.url} decoding="async" alt={sticker ? '动画表情大图' : '聊天图片大图'} className={styles.original} draggable={false} style={{ width, height }}
          onLoad={event => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} /> : image.failed
          ? <ErrorState message={sticker ? '动画表情加载失败' : '图片加载失败'} onRetry={image.retry} /> : <Spinner label="正在加载大图" />}
      </div>
    </div>
  </div>;
}
