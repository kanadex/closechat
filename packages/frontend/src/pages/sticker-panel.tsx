/*
 * Account sticker library: the composer trigger, library grid, album upload and delete.
 * Previews are decrypted locally through the StickerScheduler; sending materializes a media id
 * and hands it to the shared outbox so the ordinary WS commit path remains the only sender.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button, PopoverSurface, PopoverTrigger, Spinner, Text, Tooltip, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { DeleteRegular, DismissRegular, StickerAddRegular, StickerRegular } from '@fluentui/react-icons';
import { MAX_IMAGE_UPLOAD_BYTES, MAX_STICKERS_PER_ACCOUNT, type ImageAttachment, type StickerList } from '@closechat/shared/protocol';
import { api, mediaReadDelay } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { prepareAndUploadSticker } from '../image-upload.ts';
import { MediaScheduler } from '../media-scheduler.ts';
import { randomUuid } from '../platform-crypto.ts';
import { openDeviceValue } from '../secure-projection.ts';
import { sessionStore, useStore } from '../stores.ts';
import { AppPopover } from '../surface-motion.tsx';
import { ConfirmDialog } from '../ui.tsx';
import { sharedChat } from '../session-channel.ts';

const useStyles = makeStyles({
  surface: { width: 'min(360px, calc(100vw - 16px))', maxWidth: 'none', padding: '10px', boxSizing: 'border-box' },
  header: { display: 'flex', alignItems: 'center', gap: '4px', minHeight: '32px' },
  count: { color: tokens.colorNeutralForeground3, fontVariantNumeric: 'tabular-nums' },
  spacer: { flexGrow: 1 },
  content: { marginTop: '6px', minHeight: '140px' },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px',
    maxHeight: 'min(52dvh, 320px)', overflowY: 'auto', padding: '2px' },
  tile: { position: 'relative', display: 'grid', placeItems: 'center', aspectRatio: '1', width: '100%', minWidth: 0,
    padding: '6px', border: '1px solid transparent', borderRadius: tokens.borderRadiusMedium,
    background: tokens.colorNeutralBackground2, cursor: 'pointer', overflow: 'hidden',
    ':hover': { border: '1px solid ' + tokens.colorNeutralStroke1 },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '1px' },
    ':disabled': { cursor: 'default', opacity: 0.65 } },
  manageTile: { ':hover': { border: '1px solid ' + tokens.colorPaletteRedForeground1 } },
  tileImage: { display: 'block', maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto',
    objectFit: 'contain', pointerEvents: 'none' },
  tileState: { display: 'grid', placeItems: 'center', width: '100%', height: '100%' },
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

function StickerPreview({ stickerId }: { stickerId: string }) {
  const styles = useStyles();
  const authKey = useStore(sessionStore).device?.authKey;
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let objectUrl = '';
    setUrl('');
    setFailed(false);
    if (!authKey) return;
    const release = readsFor(authKey).subscribe(stickerId, 'preview', image => {
      if (!image) { setFailed(true); return; }
      objectUrl = URL.createObjectURL(image);
      setUrl(objectUrl);
      setFailed(false);
    }, () => true);
    return () => {
      release();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attempt, authKey, stickerId]);
  if (failed) return <span className={styles.tileState}><Button size="small" appearance="secondary" onClick={() => setAttempt(value => value + 1)}>重试</Button></span>;
  if (!url) return <span className={styles.tileState}><Spinner size="tiny" aria-label="正在加载表情" /></span>;
  return <img className={styles.tileImage} src={url} alt="表情" draggable={false} />;
}

export function StickerPicker({ conversationId, canSend, disabled = false, className = '' }: {
  conversationId: string;
  canSend: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const styles = useStyles();
  const toast = useAppToast();
  const authKey = useStore(sessionStore).device?.authKey;
  const [open, setOpen] = useState(false);
  const [stickers, setStickers] = useState<ImageAttachment[] | null>(null);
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
    setLoading(true);
    try {
      const { packet } = await api.stickerList();
      const page = await openDeviceValue<StickerList>(authKey, { ciphertext: packet });
      if (!Array.isArray(page?.stickers)) throw new Error('invalid_sticker_list');
      setStickers(page.stickers);
      setLoadError(null);
    } catch (error) {
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  }, [authKey]);

  useEffect(() => {
    if (!open) return;
    setManaging(false);
    void load();
  }, [open, load]);

  async function sendSticker(sticker: ImageAttachment) {
    if (!canSend || sendingRef.current.has(sticker.id)) return;
    sendingRef.current.add(sticker.id);
    setSending(new Set(sendingRef.current));
    try {
      const attachment = await api.materializeSticker(sticker.id, conversationId);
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
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.notify('error', '无法添加表情', '请选择 JPEG、PNG 或 WebP 图片');
      return;
    }
    if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
      toast.notify('error', '无法添加表情', '请选择 10 MiB 以内的图片');
      return;
    }
    const controller = new AbortController();
    uploadAbort.current = controller;
    setUpload({ fraction: 0 });
    try {
      const sticker = await prepareAndUploadSticker(file, controller.signal, fraction => {
        setUpload(current => current ? { ...current, fraction } : { fraction });
      });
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
      setStickers(previous => previous ? previous.filter(item => item.id !== sticker.id) : previous);
      setPendingDelete(null);
      toast.success('已删除表情');
    } catch (error) {
      toast.error('删除表情失败', error);
    } finally {
      setDeleting(false);
    }
  }

  return <>
    <AppPopover open={open} onOpenChange={(_, data) => setOpen(data.open)}
      positioning={{ position: 'above', align: 'start', offset: 6, overflowBoundaryPadding: 8 }}>
      <PopoverTrigger disableButtonEnhancement>
        <Button className={className} appearance="subtle" icon={<StickerRegular />} aria-label="表情" title="表情"
          disabled={disabled} onPointerDown={event => event.preventDefault()} />
      </PopoverTrigger>
      <PopoverSurface className={styles.surface} aria-label="表情库" data-sticker-panel>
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
            onClick={() => setOpen(false)} />
        </div>
        <input hidden type="file" accept="image/jpeg,image/png,image/webp" ref={fileInput}
          onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void addSticker(file); }} />
        {upload ? <div className={styles.uploadStatus} role="status">
          <Spinner size="tiny" /><Text size={200}>正在上传表情 {Math.round(upload.fraction * 100)}%</Text>
        </div> : null}
        {!canSend && stickers?.length ? <Text size={100} className={styles.hint}>连接就绪后才能发送表情</Text> : null}
        <div className={styles.content}>
          {loading && !stickers ? <div className={styles.state}><Spinner label="正在加载表情" /></div>
            : loadError && !stickers ? <div className={styles.state}>
              <Text size={200}>表情库加载失败</Text>
              <Button size="small" appearance="secondary" onClick={() => void load()}>重试</Button>
            </div>
            : stickers && stickers.length === 0 ? <div className={styles.state}>
              <Text weight="semibold">还没有表情</Text>
              <Text size={200} className={styles.hint}>从聊天图片收藏，或从相册添加</Text>
            </div>
            : <div className={styles.grid} aria-label="我的表情">
              {stickers?.map(sticker => <button key={sticker.id} type="button"
                className={mergeClasses(styles.tile, managing && styles.manageTile)} draggable={false}
                disabled={managing ? deleting : (!canSend || sending.has(sticker.id))}
                aria-label={managing ? '删除表情' : '发送表情'}
                onClick={() => { if (managing) setPendingDelete(sticker); else void sendSticker(sticker); }}>
                <StickerPreview stickerId={sticker.id} />
                {sending.has(sticker.id) && !managing ? <span className={styles.tileOverlay}><Spinner size="tiny" /></span> : null}
                {managing ? <span className={styles.deleteBadge}><DeleteRegular /></span> : null}
              </button>)}
            </div>}
        </div>
        {loadError && stickers ? <button className={styles.retryLink} type="button" onClick={() => void load()}>
          刷新失败，点击重试
        </button> : null}
      </PopoverSurface>
    </AppPopover>
    {pendingDelete ? <ConfirmDialog open={Boolean(pendingDelete)} options={{
      title: '删除表情',
      message: '删除后它会从当前账号的表情库移除，已发送的消息不受影响。',
      confirmLabel: '删除', danger: true, busy: deleting,
    }} onCancel={() => { if (!deleting) setPendingDelete(null); }}
      onConfirm={() => { if (pendingDelete) void removeSticker(pendingDelete); }} /> : null}
  </>;
}
