/*
 * Chat-record subpage inside the conversation surface. It pages through the snapshot with the
 * same history cursor as live chat, decodes one shared sender-avatar packet per record, and
 * reuses MessageRow's hover, mobile popover, copy and image viewer capabilities.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import type { ForwardGroupMeta } from '@closechat/shared/protocol';
import type { Conversation, HistoryMessage } from '../api.ts';
import { api, describeError } from '../api.ts';
import { sessionStore, useStore } from '../stores.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import { browserTimeZone, normalizeMessageEnding } from '../format.ts';
import { navigate } from '../router.tsx';
import { tabResume } from '../route-path.ts';
import { ErrorState, LoadingState, PageHeader } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';
import { openForwardMeta } from '../secure-projection.ts';
import { decodeHistoryMessage, type TimelineMessage } from './chat-timeline.ts';
import { ReadOnlyMessage, TimelineDivider, useTimelineClock } from './message-list.tsx';
import { ImageViewer } from './chat-images.tsx';
import { buildDisplayRows } from './timeline-rows.ts';

const PAGE_SIZE = 50;

const useStyles = makeStyles({
  headerTitle: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  scroller: { flexGrow: 1, minHeight: 0, overflowY: 'auto', padding: '0 16px', display: 'flex', flexDirection: 'column', overflowAnchor: 'none' },
  rowWrap: { paddingBottom: '8px' },
  clockLayer: {
    position: 'sticky', top: '12px', height: 0, zIndex: 2, display: 'flex', justifyContent: 'center',
    alignItems: 'flex-start', pointerEvents: 'none', overflowAnchor: 'none',
  },
  divider: { display: 'flex', justifyContent: 'center', margin: '8px 0 4px' },
  dividerText: {
    fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3,
    backgroundColor: tokens.colorNeutralBackground2, padding: '2px 8px', borderRadius: tokens.borderRadiusCircular,
  },
  muted: { color: tokens.colorNeutralForeground3 },
  pager: { display: 'flex', justifyContent: 'center', padding: '8px 0' },
});

interface RestoreAnchor { conversationId: string; groupId: string; seq: number; offset: number }
interface DecodedPage { rows: TimelineMessage[]; meta?: ForwardGroupMeta }

export const ForwardRecordPane = memo(function ForwardRecordPane({ conversation, groupId }: { conversation: Conversation; groupId: string }) {
  const styles = useStyles();
  const keys = useStore(sessionStore).device;
  const accountId = sessionStore.get().identity?.account_id ?? '';
  const now = useCalendarClock();
  const toast = useAppToast();
  const conversationId = conversation.conversation_id;
  const resumeKey = `messages:forward:${accountId}:${conversationId}:${groupId}`;
  const [rows, setRows] = useState<TimelineMessage[]>([]);
  const [meta, setMeta] = useState<ForwardGroupMeta>({ title: '', avatars: {} });
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [problem, setProblem] = useState('');
  const [pageProblem, setPageProblem] = useState('');
  const [hasOlder, setHasOlder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [viewer, setViewer] = useState<{ id: string; open: boolean }>();
  const container = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<RestoreAnchor>();
  const scrollBottomRef = useRef(false);
  const prependRef = useRef<{ seq: number; top: number }>();
  const loadingOlder = useRef(false);

  const decodePage = useCallback(async (page: { messages: HistoryMessage[]; forward_meta?: string }): Promise<DecodedPage> => {
    if (!keys) throw new Error('设备密钥尚未就绪，请重新登录');
    const [decoded, decodedMeta] = await Promise.all([
      Promise.all(page.messages.map(async message => {
        const row = await decodeHistoryMessage(keys, message, accountId);
        return { ...row, own: false, from: 'forward' };
      })),
      page.forward_meta ? openForwardMeta(keys.authKey, page.forward_meta) : Promise.resolve(undefined),
    ]);
    return { rows: decoded, ...(decodedMeta ? { meta: decodedMeta } : {}) };
  }, [accountId, keys]);

  useEffect(() => {
    if (!keys) return;
    let cancelled = false;
    setPhase('loading');
    setProblem('');
    setPageProblem('');
    setHasOlder(false);
    loadingOlder.current = false;
    (async () => {
      try {
        const latest = await api.history(conversationId, { forward_group: groupId, limit: PAGE_SIZE });
        const first = await decodePage(latest);
        let all = first.rows;
        let older = latest.has_more;
        let nextBefore = latest.next_before;
        const saved = tabResume.read<RestoreAnchor>(resumeKey);
        const restore = saved?.conversationId === conversationId && saved.groupId === groupId ? saved : undefined;
        let guard = 0;
        while (restore && all.length > 0 && all[0]!.seq > restore.seq && older && nextBefore !== null && guard < 20) {
          const olderPage = await api.history(conversationId, { forward_group: groupId, before_seq: nextBefore, limit: PAGE_SIZE });
          const decoded = await decodePage(olderPage);
          all = [...decoded.rows, ...all];
          older = olderPage.has_more;
          nextBefore = olderPage.next_before;
          guard += 1;
        }
        if (cancelled) return;
        restoreRef.current = restore && all.some(row => row.seq === restore.seq) ? restore : undefined;
        scrollBottomRef.current = !restoreRef.current;
        setMeta(first.meta ?? { title: '', avatars: {} });
        setRows(all);
        setHasOlder(older);
        setPhase('ready');
      } catch (error) {
        if (cancelled) return;
        setPhase('error');
        setProblem(describeError(error));
      }
    })();
    return () => { cancelled = true; };
  }, [accountId, conversationId, decodePage, groupId, keys, resumeKey, tick]);

  const saveAnchor = useCallback(() => {
    const element = container.current;
    if (!element) return;
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll<HTMLElement>('[data-seq]')].find(candidate =>
      Number(candidate.dataset.seq) > 0 && candidate.getBoundingClientRect().bottom > top + 8);
    if (!row) return;
    const seq = Number(row.dataset.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    tabResume.save<RestoreAnchor>(resumeKey, { conversationId, groupId, seq, offset: row.getBoundingClientRect().top - top });
  }, [conversationId, groupId, resumeKey]);

  const loadOlder = useCallback(async () => {
    const element = container.current;
    const firstRow = rows[0];
    if (!element || !firstRow || !hasOlder || loadingOlder.current || !keys) return;
    loadingOlder.current = true;
    setBusy(true);
    setPageProblem('');
    try {
      const page = await api.history(conversationId, { forward_group: groupId, before_seq: firstRow.seq, limit: PAGE_SIZE });
      const decoded = await decodePage(page);
      if (!decoded.rows.length) { setHasOlder(false); return; }
      const anchorRow = element.querySelector<HTMLElement>(`[data-seq="${firstRow.seq}"]`);
      if (anchorRow) prependRef.current = { seq: firstRow.seq, top: anchorRow.getBoundingClientRect().top };
      setRows(previous => [...decoded.rows, ...previous]);
      setHasOlder(page.has_more);
      if (decoded.meta) setMeta(previous => ({ ...previous, ...decoded.meta, avatars: { ...previous.avatars, ...decoded.meta!.avatars } }));
    } catch (error) {
      setPageProblem(describeError(error));
    } finally {
      loadingOlder.current = false;
      setBusy(false);
    }
  }, [conversationId, decodePage, groupId, hasOlder, keys, rows]);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element || phase !== 'ready') return;
    if (restoreRef.current) {
      const anchor = restoreRef.current;
      restoreRef.current = undefined;
      const row = element.querySelector<HTMLElement>(`[data-seq="${anchor.seq}"]`);
      if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset;
      return;
    }
    if (prependRef.current) {
      const anchor = prependRef.current;
      prependRef.current = undefined;
      const row = element.querySelector<HTMLElement>(`[data-seq="${anchor.seq}"]`);
      if (row) element.scrollTop += row.getBoundingClientRect().top - anchor.top;
      return;
    }
    if (scrollBottomRef.current) {
      scrollBottomRef.current = false;
      element.scrollTop = element.scrollHeight;
    }
  }, [phase, rows]);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        saveAnchor();
        if (phase === 'ready' && hasOlder && !busy && element.scrollTop <= 32) void loadOlder();
      });
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      element.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [busy, hasOlder, loadOlder, phase, saveAnchor]);

  useEffect(() => () => saveAnchor(), [saveAnchor]);

  const displayRows = useMemo(() => buildDisplayRows(rows, { timeZone: browserTimeZone() }), [rows]);
  const floating = useTimelineClock(container, displayRows, now);
  const copyMessage = useCallback((message: TimelineMessage) => {
    if (!navigator.clipboard?.writeText) { toast.notify('error', '复制失败', '浏览器未授予剪贴板权限'); return; }
    void navigator.clipboard.writeText(normalizeMessageEnding(message.text, true))
      .then(() => toast.success('已复制消息'))
      .catch(() => toast.notify('error', '复制失败', '浏览器未授予剪贴板权限'));
  }, [toast]);
  const openGroup = useCallback((id: string) => {
    navigate('/messages/' + conversationId + '/forward/' + encodeURIComponent(id));
  }, [conversationId]);
  const openImage = useCallback((id: string) => setViewer({ id, open: true }), []);
  const parts = groupId.split(':');
  const parent = parts.length > 1
    ? '/messages/' + conversationId + '/forward/' + encodeURIComponent(parts.slice(0, -1).join(':'))
    : '/messages/' + conversationId;
  return <>
    <PageHeader title={<span className={styles.headerTitle}>
      <Button appearance="secondary" size="small" onClick={() => navigate(parent)}>返回</Button>
      <span className={styles.ellipsis} data-forward-title>{meta.title || '聊天记录'}</span>
    </span>} />
    <div className={styles.scroller} data-forward-route={groupId} ref={container}>
      <div className={styles.clockLayer} aria-hidden="true">
        <span ref={floating} hidden className={styles.dividerText} data-floating-time="" />
      </div>
      <div data-forward-body="">
        {phase === 'loading' ? <LoadingState label="正在读取聊天记录" /> : null}
        {phase === 'error' ? <ErrorState message={problem || '聊天记录暂时无法读取'} onRetry={() => setTick(value => value + 1)} /> : null}
        {phase === 'ready' && hasOlder ? <div className={styles.pager}>
          <Button appearance="secondary" size="small" disabled={busy}
            icon={busy ? <Spinner size="tiny" /> : null} onClick={() => void loadOlder()}>加载更早的消息</Button>
        </div> : null}
        {pageProblem ? <div className={styles.pager} role="alert"><Text className={styles.muted}>{pageProblem}</Text>
          <Button appearance="secondary" size="small" onClick={() => void loadOlder()}>重试</Button></div> : null}
        {phase === 'ready' && rows.length === 0 ? <Text className={styles.muted}>这份聊天记录没有可显示的消息。</Text> : null}
        {phase === 'ready' ? displayRows.map(row => {
          if (row.kind === 'divider') return <TimelineDivider key={row.key} separator={row.separator} at={row.at} now={now} />;
          if (row.kind !== 'message') return null;
          const message = row.message;
          return <div key={row.key} className={styles.rowWrap}>
            <ReadOnlyMessage message={message} now={now} senderName={message.forward_sender_name ?? '参与者'}
              avatar={meta.avatars[message.forward_sender_name ?? ''] ?? null}
              onOpenGroup={openGroup} onCopy={copyMessage} onOpenImage={openImage} />
          </div>;
        }) : null}
      </div>
    </div>
    {viewer ? <ImageViewer key={viewer.id} id={viewer.id} open={viewer.open}
      onClose={() => setViewer({ ...viewer, open: false })} onExited={() => setViewer(undefined)} /> : null}
  </>;
});
