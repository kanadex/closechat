/*
 * 桌面文件拖入在历史区确认发送，在编辑区插入草稿。
 * 两个目标共用文件校验和拖放边界，确认窗口独立管理预览和发送。
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ImageAddRegular, SendRegular } from '@fluentui/react-icons';
import { MAX_MESSAGE_IMAGES, imageSelectionError, isGif, normalizeGif } from '@closechat/shared/protocol';
import { formatBytes } from '../format.ts';
import { decodeImage } from '../image-upload.ts';
import { useAppToast } from '../feedback.tsx';
import { randomUuid } from '../platform-crypto.ts';
import { sharedChat } from '../session-channel.ts';
import { ConfirmDialog } from '../ui.tsx';

const useStyles = makeStyles({
  zones: { position: 'absolute', insetInline: 0, bottom: 0, zIndex: 4, pointerEvents: 'none',
    display: 'grid', gridTemplateRows: '1fr var(--editor-size)', height: 'var(--drop-size)',
    color: tokens.colorNeutralForeground1, backgroundColor: tokens.colorNeutralBackgroundAlpha,
    backdropFilter: 'blur(14px)', overflow: 'hidden' },
  zone: { display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'center', gap: '6px',
    backgroundColor: tokens.colorNeutralBackground2, opacity: .93, transitionProperty: 'background-color, color',
    transitionDuration: tokens.durationFaster, '& svg': { fontSize: '36px' },
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0ms' } },
  active: { backgroundColor: tokens.colorBrandBackground, color: tokens.colorNeutralForegroundOnBrand },
  file: { display: 'grid', gridTemplateColumns: '48px minmax(0, 1fr)', gap: '2px 12px', alignItems: 'center',
    paddingBlock: '6px', '& img': { gridRow: '1 / 3', width: '48px', height: '48px', borderRadius: tokens.borderRadiusMedium, objectFit: 'cover' },
    '& strong': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: tokens.fontWeightSemibold },
    '& span': { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 } },
});

function PreviewFile({ file }: { file: File }) {
  const styles = useStyles();
  const [url, setUrl] = useState('');
  useLayoutEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return <div className={styles.file}>
    {url && <img src={url} alt="" />}<strong title={file.name}>{file.name}</strong><span>{formatBytes(file.size)}</span>
  </div>;
}

type DropProps = {
  pane: RefObject<HTMLDivElement>; conversationId: string; peerName: string;
  canSend: boolean; allowInsert: boolean; insert: (files: readonly File[]) => void;
};

export function DesktopDrop({ pane, conversationId, peerName, canSend, allowInsert, insert }: DropProps) {
  const styles = useStyles();
  const toast = useAppToast();
  const [zone, highlight] = useState<'send' | 'insert'>();
  const [pending, confirm] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const executing = useRef(false);
  const live = useRef({ canSend, allowInsert, insert });
  live.current = { canSend, allowInsert, insert };
  useLayoutEffect(() => {
    if (!canSend || !allowInsert) confirm([]);
  }, [canSend, allowInsert]);
  useEffect(() => {
    const composer = pane.current;
    const host = composer?.parentElement;
    const history = host?.querySelector<HTMLElement>('[data-chat-history-area]');
    if (!composer || !host || !history) return;
    let generation = 0;
    const clear = () => highlight(undefined);
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') clear(); };
    const leave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node) || !host.contains(event.relatedTarget)) clear();
    };
    const drag = (event: DragEvent) => {
      const data = event.dataTransfer;
      if (!data?.types.includes('Files')) return;
      event.preventDefault();
      const target = event.target;
      const area = target instanceof Node && composer.contains(target) ? 'insert'
        : target instanceof Node && history.contains(target) ? 'send' : undefined;
      const allowed = area && !pending.length && !executing.current && live.current.allowInsert &&
        (area === 'insert' || live.current.canSend);
      if (event.type !== 'drop') {
        data.dropEffect = allowed ? 'copy' : 'none';
        if (!allowed) { clear(); return; }
        const box = composer.getBoundingClientRect();
        composer.style.setProperty('--drop-size', (box.bottom - history.getBoundingClientRect().top) + 'px');
        composer.style.setProperty('--editor-size', box.height + 'px');
        highlight(area);
        return;
      }
      clear();
      if (!allowed) return;
      const files = Array.from(data.files);
      const problem = imageSelectionError(files, MAX_MESSAGE_IMAGES);
      if (problem || Array.from(data.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
        toast.notify('error', '无法拖入图片', problem || '请选择图片文件，不能拖入文件夹');
        return;
      }
      const current = ++generation;
      void (async () => {
        for (const file of files) {
          if (isGif(new Uint8Array(await file.slice(0, 6).arrayBuffer()))) normalizeGif(new Uint8Array(await file.arrayBuffer()));
          const bitmap = await decodeImage(file);
          const pixels = bitmap.width * bitmap.height;
          bitmap.close();
          if (pixels > 24_000_000) throw Error('invalid_image');
        }
        if (generation !== current || !live.current.allowInsert) return;
        if (area === 'insert') live.current.insert(files);
        else if (live.current.canSend) confirm(files);
      })().catch(() => {
        if (generation === current) toast.notify('error', '无法拖入图片', '图片无法解码或超过尺寸与帧数限制');
      });
    };
    host.addEventListener('dragover', drag);
    host.addEventListener('dragenter', drag);
    host.addEventListener('drop', drag);
    host.addEventListener('dragleave', leave);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    window.addEventListener('keydown', escape);
    return () => {
      generation++;
      host.removeEventListener('dragover', drag);
      host.removeEventListener('dragenter', drag);
      host.removeEventListener('drop', drag);
      host.removeEventListener('dragleave', leave);
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('keydown', escape);
    };
  }, [conversationId, pane, pending, toast]);

  async function send() {
    if (!canSend || !allowInsert || executing.current || !pending.length) return;
    executing.current = true;
    setBusy(true);
    const root = pane.current;
    try {
      const images = await Promise.all(pending.map(async file => ({
        name: file.name, data: await file.arrayBuffer(), width: 0, height: 0, offset: 0,
      })));
      if (!root?.isConnected || root !== pane.current || !live.current.canSend || !live.current.allowInsert) return;
      await sharedChat.enqueue(conversationId, randomUuid(), { text: '', images });
      confirm([]);
    } catch (error) { toast.error('图片发送失败', error); }
    finally { executing.current = false; setBusy(false); }
  }

  return <>
    {zone && <div className={styles.zones} data-drop-zone={zone} aria-hidden>
      <div className={mergeClasses(styles.zone, zone === 'send' && styles.active)}>
        <SendRegular /><strong>发送图片</strong><span>松开后确认发送，保留当前草稿</span>
      </div>
      <div className={mergeClasses(styles.zone, zone === 'insert' && styles.active)}>
        <ImageAddRegular /><strong>插入输入框</strong><span>可与文字一起编辑</span>
      </div>
    </div>}
    <ConfirmDialog open={!!pending.length} options={{ title: '发送给 ' + peerName, busy,
      confirmLabel: '发送（' + pending.length + '）',
      message: <div>{pending.map((file, index) => <PreviewFile key={index} file={file} />)}</div>,
    }} onCancel={() => { if (!executing.current) confirm([]); }} onConfirm={() => void send()} />
  </>;
}
