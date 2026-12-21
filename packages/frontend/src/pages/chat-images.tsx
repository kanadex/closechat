/* Chat image frames reserve space before loading. The full-screen viewer fetches and scales the uncropped image. */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { Button, DialogSurface, Spinner, makeStyles, tokens } from '@fluentui/react-components';
import { AddRegular, DismissRegular, StickerAddRegular, SubtractRegular } from '@fluentui/react-icons';
import type { ImageAttachment } from '@closechat/shared/protocol';
import { api, mediaReadDelay } from '../api.ts';
import { MediaScheduler } from '../media-scheduler.ts';
import { sessionStore, useStore } from '../stores.ts';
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
  thumbnailState: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' },
  imageButton: { position: 'absolute', inset: 0, padding: 0, width: '100%', height: '100%', minWidth: 0, border: 0, overflow: 'hidden' },
  previewImage: croppedPreviewImage,
  surface: { inset: 0, width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', padding: 0, margin: 0,
    boxSizing: 'border-box', border: 0, borderRadius: 0, boxShadow: 'none', backgroundColor: tokens.colorNeutralBackground1 },
  viewer: { display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', height: '100%', minHeight: 0 },
  toolbar: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', padding: '8px 12px' },
  stage: { overflow: 'auto', overscrollBehavior: 'contain', minWidth: 0, minHeight: 0, scrollbarWidth: 'none' },
  canvas: { display: 'grid', placeItems: 'center', minWidth: '100%', minHeight: '100%' },
  original: { display: 'block', objectFit: 'contain', userSelect: 'none', border: 0 },
});

export function previewSize(width: number, height: number, scale = 1) {
  const frame = resolveImagePreview(width, height);
  return { '--preview-width': frame.width * scale + 'px', '--preview-ratio': String(frame.ratio) };
}

type Variant = 'preview' | 'original';
export const MediaAccess=createContext<string|undefined>(undefined);
const imageReads = new WeakMap<Uint8Array, MediaScheduler>();

// Reopen encrypted cache entries through a fresh server ticket after visibility changes.
export function invalidateImageReads() {
  const key = sessionStore.get().device?.authKey;
  if (key) {
    imageReads.get(key)?.dispose();
    imageReads.delete(key);
    window.dispatchEvent(new Event('closechat:media-reset'));
  }
}

function useImageUrl(id: string, variant: Variant, onSize?: (size: number) => void, visible = true) {
  const display=useContext(MediaAccess);
  const authKey = useStore(sessionStore).device?.authKey;
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const priority = useRef(visible);
  useLayoutEffect(() => {
    priority.current = visible;
    if (authKey) imageReads.get(authKey)?.pump();
  }, [visible, authKey]);
  useLayoutEffect(() => {
    let objectUrl = '';
    setUrl('');
    setFailed(false);
    if (!authKey) return;
    let reads = imageReads.get(authKey);
    if (!reads) {
      reads = new MediaScheduler((mediaId, kind, signal, reserve, access) =>
        api.image(mediaId, kind, authKey, signal, reserve,access), mediaReadDelay);
      imageReads.set(authKey, reads);
    }
    const release = reads.subscribe(id, variant, image => {
      if (!image) { setFailed(true); return; }
      objectUrl = URL.createObjectURL(image);
      onSize?.(image.size);
      setUrl(objectUrl);
    }, () => priority.current,display);
    const clear=()=>{release(); if(objectUrl) URL.revokeObjectURL(objectUrl);objectUrl='';};
    const invalidate=()=>{clear();setUrl('');setAttempt(value=>value+1);};
    window.addEventListener('closechat:media-reset',invalidate);
    return () => { window.removeEventListener('closechat:media-reset',invalidate);clear(); };
  }, [attempt, authKey, id, variant, onSize, display]);
  return { url, failed, retry: () => setAttempt(value => value + 1) };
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

export function ImageFrame({ attachment, onOpen, thumbnail, passive }: {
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
  const geometry = thumbnail ? { width: '100%', aspectRatio: '1' } : previewSize(attachment.width, attachment.height);
  return <div {...(passive ? { inert: '' } : {})} className={styles.imageFrame} style={geometry as CSSProperties} ref={observe} data-media-preview={attachment.id}>
    {(visible || near || loaded > 0) && onOpen ? <PreviewImage key={attachment.id} visible={visible} onSize={setLoaded} id={attachment.id} thumbnail={!!thumbnail} onOpen={onOpen} /> : null}
  </div>;
}

function PreviewImage({ id, onOpen, thumbnail, onSize, visible }: { id: string; onOpen: () => void; thumbnail: boolean; onSize: (size: number) => void; visible: boolean }) {
  const styles = useStyles();
  const image = useImageUrl(id, 'preview', onSize, visible);
  if (!image.url && thumbnail) return <div className={styles.thumbnailState}>
    {image.failed ? <Button size="small" appearance="secondary" style={{ minWidth: 0, paddingInline: 6 }} onClick={image.retry}>重新加载</Button>
      : <Spinner size="tiny" aria-label="正在加载图片" />}
  </div>;
  if (!image.url) return image.failed ? <Button appearance="subtle" onClick={image.retry}>重试加载</Button> : <Spinner size="tiny" label="正在加载图片" />;
  return <Button appearance="subtle" className={styles.imageButton} aria-label="查看大图" onClick={onOpen}>
    <img src={image.url} className={styles.previewImage} alt="聊天图片" />
  </Button>;
}


const minZoom = 0.25;
const maxZoom = 10;

export function ImageViewer({ id, open, onClose, onExited, onCollect }: {
  id: string; open: boolean; onClose: () => void; onExited: () => void; onCollect?: () => void;
}) {
  const styles = useStyles();
  const image = useImageUrl(id, 'original');
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number }>();
  const [zoom, setZoom] = useState(1);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const previousZoom = useRef(1);
  const focus = useRef<{ x: number; y: number; relativeX: number; relativeY: number }>();
  const fit = natural.width && natural.height ? Math.min(viewport.width / natural.width, viewport.height / natural.height) : 0;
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
    const measure = () => setViewport({ width: node.clientWidth, height: node.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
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

  return <AppDialog open={open} onOpenChange={(_, data) => { if (!data.open) onClose(); }} onExited={onExited}>
    <DialogSurface className={styles.surface} aria-label="聊天图片">
      <div className={styles.viewer}>
        <div className={styles.toolbar} role="group" aria-label="图片查看工具">
          {onCollect ? <Button appearance="subtle" icon={<StickerAddRegular />} aria-label="收藏为表情" title="收藏为表情"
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
            {image.url ? <img src={image.url} alt="聊天图片大图" className={styles.original} draggable={false} style={{ width, height }}
              onLoad={event => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} /> : image.failed
              ? <ErrorState message="图片加载失败" onRetry={image.retry} /> : <Spinner label="正在加载大图" />}
          </div>
        </div>
      </div>
    </DialogSurface>
  </AppDialog>;
}
