/*
 * Account sticker library: the composer trigger, library grid, album upload and delete.
 * Previews are decrypted locally through the device-scoped MediaScheduler; sending materializes a media id
 * and hands it to the shared outbox so the ordinary WS commit path remains the only sender.
 */
import { memo, startTransition, useDeferredValue, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Button, PopoverSurface, PopoverTrigger, SkeletonItem, Spinner, Text, Tooltip, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { DeleteRegular, DismissRegular, StickerAddRegular, StickerRegular } from '@fluentui/react-icons';
import { MAX_GIF_AUTO_BYTES, imageTypes, imageSelectionError, MAX_STICKERS_PER_ACCOUNT, type ImageAttachment, type StickerList } from '@closechat/shared/protocol';
import { api, mediaReadDelay } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { prepareAndUploadSticker } from '../image-upload.ts';
import { MediaScheduler } from '../media-scheduler.ts';
import { randomUuid } from '../platform-crypto.ts';
import { openDeviceValue, openMediaResult } from '../secure-projection.ts';
import { useReducedMotion } from './chat-images.tsx';
import { formatBytes } from '../format.ts';
import { sessionStore, useStore, useMessagePreferences } from '../stores.ts';
import { AppPopover } from '../surface-motion.tsx';
import { ConfirmDialog } from '../ui.tsx';
import { sharedChat } from '../session-channel.ts';

const useStyles = makeStyles({
  surface: { width: 'min(360px, calc(100vw - 16px))', height: 'min(398px, calc(100dvh - 112px))', maxWidth: 'none',
    padding: 0, boxSizing: 'border-box', borderRadius: '18px', overflow: 'hidden' },
  desktop: { height: '100%', minHeight: 0, boxSizing: 'border-box', padding: '8px 10px 0',
    display: 'flex', flexDirection: 'column',
    '& [data-library-content]': { minHeight: 0, flex: '1 1 auto' },
    '& [data-library-grid]': { minHeight: 0, height: '100%', maxHeight: 'none', alignContent: 'start',
      boxSizing: 'border-box', paddingBottom: '62px', overscrollBehavior: 'contain' } },
  embedded: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, paddingInline: '8px',
    '& [data-library-content]': { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' },
    '& [data-library-grid]': { maxHeight: 'none', paddingBottom: '58px' } },
  gif: { position: 'absolute', bottom: '3px', left: '3px', backgroundColor: 'rgba(0,0,0,.68)', color: 'white',
    fontSize: '11px', padding: '1px 4px', borderRadius: tokens.borderRadiusMedium },
  header: { position: 'relative', zIndex: 1, display: 'flex', alignItems: 'center', gap: '4px', minHeight: '32px' },
  count: { color: tokens.colorNeutralForeground3, fontVariantNumeric: 'tabular-nums' },
  spacer: { flexGrow: 1 },
  content: { isolation: 'isolate', marginTop: '6px', minHeight: '140px' },
  grid: { display: 'flex', flexDirection: 'column', gap: '6px',
    maxHeight: 'min(52dvh, 320px)', overflowY: 'auto', padding: '2px' },
  row: { position: 'relative', flex: 'none', width: '100%', contain: 'layout paint',
    '::before': { content: '""', display: 'block', paddingTop: 'calc((100% - 18px) / 4)' } },
  cells: { position: 'absolute', inset: 0, display: 'flex', gap: '6px' },
  tile: { position: 'relative', display: 'grid', placeItems: 'center', height: '100%', flex: '0 0 calc((100% - 18px) / 4)', minWidth: 0, minHeight: 0,
    contain: 'size layout paint', boxSizing: 'border-box',
    padding: '6px', border: '1px solid transparent', borderRadius: tokens.borderRadiusMedium,
    background: tokens.colorNeutralBackground2, cursor: 'pointer', overflow: 'hidden',
    ':hover': { border: '1px solid ' + tokens.colorNeutralStroke1 },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '1px' },
    ':disabled': { cursor: 'default', opacity: 0.65 } },
  manageTile: { ':hover': { border: '1px solid ' + tokens.colorPaletteRedForeground1 } },
  tileImage: { display: 'block', maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto',
    objectFit: 'contain', pointerEvents: 'none' },
  loading: { paddingBlock: '12px' },
  tileOverlay: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center',
    backgroundColor: tokens.colorNeutralBackgroundAlpha },
  deleteBadge: { position: 'absolute', top: '2px', right: '2px', width: '20px', height: '20px',
    borderRadius: tokens.borderRadiusCircular, display: 'grid', placeItems: 'center',
    backgroundColor: tokens.colorPaletteRedBackground3, color: tokens.colorNeutralForegroundOnBrand, fontSize: '14px' },
  state: { minHeight: '140px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    gap: '8px', textAlign: 'center', padding: '16px' },
  hint: { color: tokens.colorNeutralForeground3, textAlign: 'center' },
  uploadStatus: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '6px',
    color: tokens.colorNeutralForeground3 },
  retryLink: { border: 0, background: 'none', padding: 0, marginTop: '6px', color: tokens.colorBrandForegroundLink,
    cursor: 'pointer', fontSize: tokens.fontSizeBase100 },
});

const stickerReads = new WeakMap<Uint8Array, MediaScheduler>();
function readsFor(authKey: Uint8Array): MediaScheduler {
  let reads = stickerReads.get(authKey);
  if (!reads) {
    reads = new MediaScheduler((stickerId, variant, signal, reserve, display) =>
      api.sticker(stickerId, variant, authKey, signal, reserve, display), mediaReadDelay);
    stickerReads.set(authKey, reads);
  }
  return reads;
}

type Region = 'away' | 'near' | 'visible';

function observeLibrary(embedded: boolean) {
  const items = new Map<Element, { near: boolean; visible: boolean; notify: (region: Region) => void }>();
  let margin: IntersectionObserver | undefined;
  let visible: IntersectionObserver | undefined;
  const update = (kind: 'near' | 'visible') => (entries: IntersectionObserverEntry[]) => {
    for (const entry of entries) {
      const item = items.get(entry.target);
      if (!item) continue;
      item[kind] = entry.isIntersecting;
      item.notify(item.visible ? 'visible' : item.near ? 'near' : 'away');
    }
  };
  return (node: HTMLDivElement, notify: (region: Region) => void) => {
    // 预取边界以实际滚动容器为准。动图仍需通过所有祖先裁剪区的可见性检查。
    const root = node.closest(embedded ? '[data-library-content]' : '[data-library-grid]');
    margin ??= new IntersectionObserver(update('near'), { root, rootMargin: '160px 0px' });
    visible ??= new IntersectionObserver(update('visible'));
    items.set(node, { near: false, visible: false, notify });
    visible.observe(node);
    margin.observe(node);
    return () => {
      items.delete(node);
      visible?.unobserve(node);
      margin?.unobserve(node);
      if (items.size) return;
      visible?.disconnect();
      margin?.disconnect();
      visible = margin = undefined;
    };
  };
}

type LibraryItem = StickerList['stickers'][number];
type GridProps = {
  managing: boolean; disabled: boolean; direct: boolean; reduced: boolean;
  authKey: Uint8Array | undefined; observe: ReturnType<typeof observeLibrary>;
  choose: (sticker: LibraryItem, preview?: Blob) => void;
};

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

const StickerSkeleton = memo(function StickerSkeleton({ item }: { item: LibraryItem }) {
  const ratio = item.width / item.height;
  const mask = outlineMask(item.outline);
  return <SkeletonItem as="span" animation="wave" aria-hidden data-sticker-outline={mask ? 'alpha' : 'bounds'}
    style={{ pointerEvents: 'none', width: Math.min(1, ratio) * 100 + '%', height: Math.min(1, 1 / ratio) * 100 + '%',
      maskImage: mask, WebkitMaskImage: mask, maskSize: '100% 100%', WebkitMaskSize: '100% 100%',
      borderRadius: mask ? 0 : tokens.borderRadiusMedium }} />;
});

// 行的高度由四列等宽和间距决定，观察范围与图像是否就绪无关。
function StickerRow({ items, sending, ...props }: GridProps & { items: LibraryItem[]; sending: ReadonlySet<string> }) {
  const styles = useStyles();
  const row = useRef<HTMLDivElement>(null);
  const [region, setRegion] = useState<Region>('away');
  const [focused, setFocused] = useState(false);
  useEffect(() => props.observe(row.current!, setRegion), [props.observe]);
  return <div className={styles.row} ref={row} data-sticker-row={region}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
    {(region !== 'away' || focused) && <div className={styles.cells}>
      {items.map(sticker => <StickerTile key={sticker.id} {...props} sticker={sticker}
        visible={region === 'visible'} sending={sending.has(sticker.id)} />)}
    </div>}
  </div>;
}

function subscribeDecoded(reads: MediaScheduler, id: string, variant: 'preview' | 'original', visible: () => boolean,
  done: (value: { blob: Blob; url: string } | null) => void) {
  let url = '';
  let active = true;
  const release = reads.subscribe(id, variant, blob => {
    if (!blob) { done(null); return; }
    const image = new Image();
    image.decoding = 'async';
    image.src = url = URL.createObjectURL(blob);
    void image.decode().then(() => {
      if (active) done({ blob, url });
    }, () => {
      if (active) {
        URL.revokeObjectURL(url);
        url = '';
        done(null);
      }
    });
  }, visible);
  return () => {
    active = false;
    release();
    if (url) URL.revokeObjectURL(url);
  };
}

const StickerTile = memo(function StickerTile({ sticker, managing, sending, disabled, choose, direct, authKey, reduced, visible }: GridProps & {
  sticker: LibraryItem; sending: boolean; visible: boolean;
}) {
  const styles = useStyles();
  const [preview, setPreview] = useState<{ blob: Blob; url: string } | null>();
  const [motion, setMotion] = useState('');
  const [attempt, setAttempt] = useState(0);
  const priority = useRef(visible);
  const animate = !reduced && sticker.mime === 'image/gif' && sticker.bytes <= MAX_GIF_AUTO_BYTES;
  useLayoutEffect(() => {
    const promoted = visible && !priority.current;
    priority.current = visible;
    if (promoted && authKey) stickerReads.get(authKey)?.pump();
  }, [visible, authKey]);
  useEffect(() => {
    if (!authKey) return;
    return subscribeDecoded(readsFor(authKey), sticker.id, 'preview', () => priority.current, setPreview);
  }, [attempt, authKey, sticker.id]);
  useEffect(() => {
    if (!visible || !animate || !authKey) return;
    const stop = subscribeDecoded(readsFor(authKey), sticker.id, 'original', () => true,
      image => setMotion(image?.url ?? ''));
    return () => { stop(); setMotion(''); };
  }, [visible, animate, authKey, sticker.id]);
  const url = (visible && animate && motion) || preview?.url;
  const failed = preview === null;
  return <button type="button" className={mergeClasses(styles.tile, managing && styles.manageTile)} draggable={false}
    disabled={disabled || sending || (!managing && !failed && !preview)}
    aria-busy={!failed && !preview}
    aria-label={managing ? '删除表情' : failed ? '重试加载表情' : direct ? '发送表情' : '插入表情'}
    onClick={() => {
      if (managing || preview) choose(sticker, preview?.blob);
      else if (failed) { setPreview(undefined); setAttempt(value => value + 1); }
    }}>
    {failed ? <span>重试</span> : url ? <img className={styles.tileImage} src={url} decoding="async" alt="表情" draggable={false} />
      : <StickerSkeleton item={sticker} />}
    {sticker.mime === 'image/gif' && !animate && <span className={styles.gif}>GIF · {formatBytes(sticker.bytes)}</span>}
    {sending && !managing && <span className={styles.tileOverlay}><Spinner size="tiny" /></span>}
    {managing && <span className={styles.deleteBadge}><DeleteRegular /></span>}
  </button>;
});

type PickerProps = {
  conversationId: string; canSend: boolean; disabled?: boolean; className?: string;
  onInsert?: (sticker: ImageAttachment, preview: File) => void;
  onClose?: () => void;
  onOpen?: () => void;
  gif: boolean;
  renderPanel: (library: ReactNode, present: boolean) => ReactNode;
};

export function StickerPicker({ conversationId, canSend, disabled = false, className = '', onInsert, onClose, onOpen, gif, renderPanel }: PickerProps) {
  const styles = useStyles();
  const toast = useAppToast();
  const authKey = useStore(sessionStore).device?.authKey;
  const embedded = !!onClose;
  const reduced = useReducedMotion();
  const observe = useMemo(() => observeLibrary(embedded), [embedded]);
  const [open, setOpen] = useState(embedded);
  const present = useDeferredValue(open);
  const setting = useMessagePreferences(open && gif && !embedded);
  const direct = embedded || !!setting.value?.desktop_sticker_direct;
  const ready = embedded || !!setting.value;
  const [stickers, setStickers] = useState<LibraryItem[] | null>(null);
  const request = useRef(0);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [managing, setManaging] = useState(false);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const sendingRef = useRef(new Set<string>());
  const [pendingDelete, setPendingDelete] = useState<ImageAttachment | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [upload, setUpload] = useState<{ fraction: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadAbort = useRef<AbortController>();

  useEffect(() => () => { uploadAbort.current?.abort(); }, []);

  const load = useCallback(async () => {
    if (!authKey) return;
    const current = ++request.current;
    setLoading(true);
    try {
      const { packet } = await api.stickerList();
      if (current !== request.current) return;
      const page = await openDeviceValue<StickerList>(authKey, { ciphertext: packet });
      if (current !== request.current) return;
      if (!Array.isArray(page?.stickers) || page.stickers.length > MAX_STICKERS_PER_ACCOUNT) throw new Error('invalid_sticker_list');
      startTransition(() => setStickers(old => {
        if (!old) return page.stickers;
        const previous = new Map(old.map(item => [item.id, item]));
        const items = page.stickers.map(item => {
          const prior = previous.get(item.id);
          return prior && prior.outline === item.outline ? prior : item;
        });
        return old.length === items.length && items.every((item, i) => old[i] === item) ? old : items;
      }));
      setLoadError(null);
    } catch (error) {
      if (current === request.current) setLoadError(error);
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [authKey]);

  useEffect(() => {
    if (!open || !gif) return;
    setManaging(false);
    void load();
    return () => { request.current++; };
  }, [open, gif, load]);

  async function sendSticker(sticker: ImageAttachment) {
    if (!canSend || sendingRef.current.has(sticker.id)) return;
    sendingRef.current.add(sticker.id);
    setSending(new Set(sendingRef.current));
    try {
      const attachment = await openMediaResult<ImageAttachment>(api.materializeSticker(sticker.id, conversationId));
      await sharedChat.enqueueMedia(conversationId, randomUuid(), attachment);
    } catch (error) {
      toast.error('表情发送失败', error);
    } finally {
      sendingRef.current.delete(sticker.id);
      setSending(new Set(sendingRef.current));
    }
  }

  async function addSticker(file: File) {
    if (upload) return;
    const problem = imageSelectionError([file], 1);
    if (problem) { toast.notify('error', '无法添加表情', problem); return; }
    const controller = new AbortController();
    uploadAbort.current = controller;
    setUpload({ fraction: 0 });
    try {
      const sticker = await prepareAndUploadSticker(openMediaResult, file, controller.signal, fraction => {
        setUpload(current => current ? { ...current, fraction } : { fraction });
      });
      request.current++;
      setLoading(false);
      setStickers(previous => previous ? [sticker, ...previous.filter(item => item.id !== sticker.id)] : [sticker]);
      toast.success('已添加到表情');
    } catch (error) {
      if (!controller.signal.aborted) toast.error('添加表情失败', error);
    } finally {
      if (uploadAbort.current === controller) uploadAbort.current = undefined;
      setUpload(null);
    }
  }

  async function removeSticker(sticker: ImageAttachment) {
    if (deleting) return;
    setDeleting(true);
    try {
      await api.removeSticker(sticker.id);
      request.current++;
      setLoading(false);
      setStickers(previous => previous ? previous.filter(item => item.id !== sticker.id) : previous);
      setPendingDelete(null);
      toast.success('已删除表情');
    } catch (error) {
      toast.error('删除表情失败', error);
    } finally {
      setDeleting(false);
    }
  }

  const chooseRef = useRef<GridProps['choose']>(() => {});
  useLayoutEffect(() => {
    chooseRef.current = (sticker, image) => {
      if (managing) setPendingDelete(sticker);
      else if (direct) void sendSticker(sticker);
      else if (image && onInsert) {
        onInsert(sticker, new File([image], '表情', { type: image.type }));
        setOpen(false);
      }
    };
  });
  const choose = useCallback<GridProps['choose']>((item, image) => chooseRef.current(item, image), []);
  const rows = useMemo(() => {
    const result: LibraryItem[][] = [];
    if (stickers) for (let i = 0; i < stickers.length; i += 4) result.push(stickers.slice(i, i + 4));
    return result;
  }, [stickers]);
  const contentReady = present || !open;
  const library = gif && contentReady && <>
        <div className={styles.header}>
          <Text weight="semibold">表情</Text>
          <Text size={100} className={styles.count}>{stickers ? stickers.length : '—'}/{MAX_STICKERS_PER_ACCOUNT}</Text>
          <span className={styles.spacer} />
          <Tooltip content="从相册添加表情" relationship="description">
            <Button size="small" appearance="subtle" icon={upload ? <Spinner size="tiny" /> : <StickerAddRegular />}
              aria-label="添加表情" title="添加表情" disabled={Boolean(upload) || loading}
              onClick={() => fileInput.current?.click()} />
          </Tooltip>
          <Button size="small" appearance="subtle" disabled={!stickers?.length || Boolean(upload)}
            onClick={() => setManaging(value => !value)}>{managing ? '完成' : '管理'}</Button>
          <Button size="small" appearance="subtle" icon={<DismissRegular />} aria-label="关闭表情库"
            onClick={() => onClose ? onClose() : setOpen(false)} />
        </div>
        <input hidden type="file" accept={imageTypes.join(',')} ref={fileInput}
          onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void addSticker(file); }} />
        {upload ? <div className={styles.uploadStatus} role="status">
          <Spinner size="tiny" /><Text size={200}>正在上传表情 {Math.round(upload.fraction * 100)}%</Text>
        </div> : null}
        {!canSend && stickers?.length ? <Text size={100} className={styles.hint}>连接就绪后才能发送表情</Text> : null}
        {!embedded && setting.failed && <Button appearance="subtle" onClick={setting.retry}>消息设置读取失败，点击重试</Button>}
        <div className={styles.content} data-library-content>
          {!stickers && !loadError ? <div className={styles.loading} role="status" aria-label="正在加载表情">
              <SkeletonItem animation="wave" size={8} />
            </div>
            : loadError && !stickers ? <div className={styles.state}>
              <Text size={200}>表情库加载失败</Text>
              <Button size="small" appearance="secondary" onClick={() => void load()}>重试</Button>
            </div>
            : stickers && stickers.length === 0 ? <div className={styles.state}>
              <Text weight="semibold">还没有表情</Text>
              <Text size={200} className={styles.hint}>从聊天图片添加，或从相册添加</Text>
            </div>
            : <div className={styles.grid} data-library-grid aria-label="我的表情">
              {rows.map(items => <StickerRow key={items[0]!.id} items={items} direct={direct}
                observe={observe} reduced={reduced} authKey={authKey} managing={managing} sending={sending}
                disabled={managing ? deleting : (!canSend || !ready)} choose={choose} />)}
            </div>}
        </div>
        {loadError && stickers ? <button className={styles.retryLink} type="button" onClick={() => void load()}>
          刷新失败，点击重试
        </button> : null}
  </>;
  const panel = renderPanel(<div className={embedded ? styles.embedded : styles.desktop}
    data-sticker-panel aria-label="表情库">{library}</div>, contentReady);
  return <>
    {embedded ? panel :
    <AppPopover open={open} unstable_disableAutoFocus onOpenChange={(_, data) => {
      if (data.open) onOpen?.();
      setOpen(data.open);
    }} positioning={{ position: 'above', align: 'start', offset: 6, overflowBoundaryPadding: 8, autoSize: 'height' }}>
      <PopoverTrigger disableButtonEnhancement>
        <Button className={className} appearance="subtle" icon={<StickerRegular />} aria-label="表情" title="表情"
          disabled={disabled} onPointerDown={event => event.preventDefault()} />
      </PopoverTrigger>
      <PopoverSurface className={styles.surface} aria-label="表情" data-input-popover>{panel}</PopoverSurface>
    </AppPopover>}
    <ConfirmDialog open={Boolean(pendingDelete)} options={{
      title: '删除表情',
      message: '删除后它会从当前账号的表情库移除，已发送的消息不受影响。',
      confirmLabel: '删除', danger: true, busy: deleting,
    }} onCancel={() => { if (!deleting) setPendingDelete(null); }}
      onConfirm={() => { if (pendingDelete) void removeSticker(pendingDelete); }} />
  </>;
}
