/* 文件和关联记录各自保存查询与视口。恢复时重新取授权数据，不缓存解包后的列表。 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Field, Input, MenuItem, MenuList, MenuPopover, MenuTrigger, ProgressBar, Select, Switch, Text, makeStyles, tokens } from '@fluentui/react-components';
import { DeleteRegular, DeleteDismissRegular, LinkRegular, MoreHorizontalRegular } from '@fluentui/react-icons';
import type { CloudPage } from '@closechat/shared/protocol';
import { api, ApiError, describeError } from '../api.ts';
import { navigate, tabResume } from '../router.tsx';
import { AppMenu } from '../surface-motion.tsx';
import { useAppToast } from '../feedback.tsx';
import { formatClock, formatDayDivider, startOfDay } from '../format.ts';
import { currentDeviceKey, openDeviceValue } from '../secure-projection.ts';
import { conversationsStore, useStore } from '../stores.ts';
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, PageHeader } from '../ui.tsx';
import { ImageFrame, ImageViewer } from './chat-images.tsx';

type Item = CloudPage['items'][number];
type Filter = { scope: 'all' | 'sent' | 'received'; conversationId: string; start: string; end: string };
const initial: Filter = { scope: 'all', conversationId: '', start: '', end: '' };
type FileView = { draft: Filter; filter: Filter; pages: number; top: number; anchor?: { id: string; offset: number } };
type Action = { cursor?: string; remove?: string; revision?: string; auto?: boolean };

const useStyles = makeStyles({
  panel: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, flexGrow: 1 },
  scroll: { minHeight: 0, overflowY: 'auto', flex: '1 1 auto', scrollbarGutter: 'stable', scrollPaddingTop: '46px' },
  loading: { display: 'grid', placeItems: 'center', minHeight: '100%' },
  body: { maxWidth: 'max(960px, calc(100% - 560px))', boxSizing: 'border-box', marginInline: 'auto', padding: '12px 16px 28px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '12px' },
  controls: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'end', '& > div': { flex: '1 1 155px', minWidth: 0 } },
  control: { width: '100%', minWidth: 0, '& select': { width: '100%', minWidth: 0, textOverflow: 'ellipsis' } },
  usage: { display: 'grid', gap: '8px' },
  day: { position: 'sticky', top: 0, zIndex: 2, margin: 0, paddingBlock: '10px', textAlign: 'start',
    fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase300, fontWeight: tokens.fontWeightSemibold,
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1 },
  cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 410px), 1fr))', gap: '12px', paddingBottom: '12px' },
  row: { display: 'grid', gridTemplateColumns: 'clamp(60px, 20%, 84px) minmax(0, 1fr) auto', alignItems: 'center', gap: '8px', padding: '10px',
    backgroundColor: tokens.colorNeutralBackground1, borderRadius: tokens.borderRadiusLarge,
    border: '1px solid ' + tokens.colorNeutralStroke2, boxShadow: tokens.shadow2 },
  meta: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px', overflowWrap: 'anywhere' },
  muted: { color: tokens.colorNeutralForeground2 },
  actions: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 },
  locate: { minWidth: 'unset', paddingInline: '10px', whiteSpace: 'nowrap' },
  remove: { color: tokens.colorPaletteRedForeground1 },
});

function size(bytes: number) {
  const unit = bytes >= 2 ** 30 ? 3 : bytes >= 2 ** 20 ? 2 : bytes >= 1024 ? 1 : 0;
  return Number((bytes / 1024 ** unit).toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
}

function query(filter: Filter) {
  const { scope, conversationId, start, end } = filter;
  const until = new Date(end + 'T00:00');
  // 结束日包含全天，按本地日历进位可以跨过夏令时切换
  return { scope, ...(conversationId && { conversationId }),
    ...(start && { since: new Date(start + 'T00:00').getTime() }),
    ...(end && { until: until.setDate(until.getDate() + 1) }) };
}

function viewport(root: HTMLDivElement, draft: Filter, filter: Filter, pages: number): FileView {
  const top = root.scrollTop;
  const bounds = root.getBoundingClientRect();
  const view: FileView = { draft, filter, pages, top };
  if (!top) return view;
  for (const card of root.querySelectorAll<HTMLElement>('[data-file-id]')) {
    const box = card.getBoundingClientRect();
    if (box.bottom <= bounds.top + 42) continue;
    if (box.top < bounds.bottom) view.anchor = { id: card.dataset.fileId!, offset: box.top - bounds.top };
    break;
  }
  return view;
}

export function FilesPage({ related }: { related?: string }) {
  const styles = useStyles();
  const toast = useAppToast();
  const route = related ? '/files/related/' + related : '/files';
  const [saved] = useState(() => tabResume.read<FileView>(route));
  const scroll = useRef<HTMLDivElement>(null);
  const restore = useRef<FileView | undefined>(saved);
  const pages = useRef(1);
  const departed = useRef(false);
  const conversations = useStore(conversationsStore).conversations;
  const names = new Map(conversations.map(c => [c.conversation_id, c.peer_username]));
  const [draft, setDraft] = useState(saved?.draft ?? initial);
  const [filter, setFilter] = useState(saved?.filter ?? initial);
  const [page, setPage] = useState<CloudPage>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<(Item & { all?: boolean }) | 'auto'>();
  const [viewer, setViewer] = useState<{ id: string; open: boolean }>();
  const active = useRef<AbortController>();
  const invalid = draft.start && draft.end && draft.start > draft.end;

  function leaveRelated() {
    departed.current = true;
    tabResume.drop(route);
    navigate('/files', { replace: true });
  }

  async function load(next: Filter, action: Action = {}, replay = 1) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    setFilter(next);
    if (next !== filter) {
      restore.current = undefined;
      setPage(undefined);
      if (scroll.current) scroll.current.scrollTop = 0;
    }
    try {
      const key = currentDeviceKey();
      if (!key) throw new Error('device_unknown');
      const scope = { ...query(next), ...(related && { related }) };
      const fetchPage = async (body: Parameters<typeof api.cloudFiles>[0]) => {
        const { packet } = await api.cloudFiles(body, signal);
        return openDeviceValue<CloudPage>(key, { ciphertext: packet });
      };
      // A removal may invalidate the related anchor. Never replay a mutation with a paging request.
      const result = await fetchPage(action.remove ? { ...query(next), ...action } : { ...scope, ...action });
      if (signal.aborted) return;
      if (action.remove) {
        toast.success('已移除图片');
        if (related && (action.remove === related || action.revision)) { leaveRelated(); return; }
      }
      if (action.auto !== undefined) toast.success(result.auto ? '已开启自动清理' : '已关闭自动清理');
      let data = related && action.remove ? await fetchPage(scope) : result;
      const items = action.cursor && page ? [...page.items, ...data.items] : [...data.items];
      let depth = action.cursor ? pages.current + 1 : 1;
      while (!signal.aborted && depth < replay && data.next) {
        data = await fetchPage({ ...scope, cursor: data.next });
        items.push(...data.items);
        depth++;
      }
      if (signal.aborted) return;
      pages.current = depth;
      setPage({ ...data, items });
    } catch (reason) {
      if (signal.aborted) return;
      if (related && reason instanceof ApiError && reason.code === 'not_found') { leaveRelated(); return; }
      const message = describeError(reason, '无法读取文件，请稍后重试');
      if (!page || next !== filter) setError(message);
      else toast.error(action.remove ? '未能确认移除结果' : action.auto !== undefined ? '未能确认清理设置' : '文件加载失败', message);
    } finally {
      if (!signal.aborted) { active.current = undefined; setBusy(false); }
    }
  }

  useEffect(() => {
    void load(filter, {}, saved?.pages);
    return () => { active.current?.abort(); active.current = undefined; };
  }, []);

  useLayoutEffect(() => {
    const root = scroll.current;
    const view = restore.current;
    if (!root || !page || !view) return;
    restore.current = undefined;
    const card = view.anchor && root.querySelector<HTMLElement>(`[data-file-id="${CSS.escape(view.anchor.id)}"]`);
    root.scrollTop = card && view.anchor
      ? root.scrollTop + card.getBoundingClientRect().top - root.getBoundingClientRect().top - view.anchor.offset
      : view.top;
  }, [page]);

  const latest = useRef({ draft, filter, page });
  useLayoutEffect(() => { latest.current = { draft, filter, page }; });
  useLayoutEffect(() => {
    const root = scroll.current;
    return () => {
      if (departed.current || !root) return;
      const state = latest.current;
      if (state.page) tabResume.save(route, viewport(root, state.draft, state.filter, pages.current));
    };
  }, [route]);


  const days = new Map<number, Item[]>();
  for (const item of page?.items ?? []) {
    const day = startOfDay(item.time);
    const group = days.get(day);
    if (group) group.push(item);
    else days.set(day, [item]);
  }
  const now = Date.now();
  const removal = confirm && confirm !== 'auto' ? confirm : undefined;
  return <section className={styles.panel} aria-label="文件管理">
    <PageHeader title={related ? '关联记录' : '文件'}
      {...(related && { ancestors: [{ label: '文件', to: '/files' }] })}
      actions={<Button disabled={busy} onClick={() => void load(filter, {}, pages.current)}>刷新</Button>} />
    <div className={styles.scroll} ref={scroll} data-files-scroll="" aria-busy={busy}>
    {busy && !page ? <div className={styles.loading}><LoadingState label="正在加载文件" /></div> : <div className={styles.body}>
      {page && <div className={styles.usage}>
        <Text weight="semibold">已用 {size(page.used)} / {size(page.quota)}，剩余 {size(Math.max(0, page.quota - page.used))}</Text>
        <ProgressBar aria-label="已用空间" value={Math.min(1, page.used / page.quota)} />
        <Switch label="空间不足时自动清理" checked={page.auto} disabled={busy}
          onChange={(_, data) => data.checked ? setConfirm('auto') : void load(filter, { auto: false })} />
      </div>}
      <form className={styles.controls} onSubmit={event => { event.preventDefault(); if (!invalid) void load(draft); }}>
        {!related && <Field label="方向"><Select className={styles.control} value={draft.scope}
          onChange={(_, data) => setDraft({ ...draft, scope: data.value as Filter['scope'] })}>
          <option value="all">全部</option><option value="sent">已发送</option><option value="received">已接收</option>
        </Select></Field>}
        <Field label="会话"><Select className={styles.control} value={draft.conversationId}
          onChange={(_, data) => setDraft({ ...draft, conversationId: data.value })}>
          <option value="">全部会话</option>
          {Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
        </Select></Field>
        <Field label="开始日期"><Input className={styles.control} type="date" value={draft.start}
          onChange={(_, data) => setDraft({ ...draft, start: data.value })} /></Field>
        <Field label="结束日期" validationMessage={invalid ? '结束日期不能早于开始日期' : null}>
          <Input className={styles.control} type="date" value={draft.end} onChange={(_, data) => setDraft({ ...draft, end: data.value })} />
        </Field>
        <Button type="submit" appearance="primary" disabled={busy || !!invalid}>筛选</Button>
        <Button type="button" disabled={busy} onClick={() => { setDraft(initial); void load(initial); }}>清空筛选</Button>
      </form>
      {error && <ErrorState message={error} onRetry={() => void load(filter)} />}
      {page && !page.items.length && <EmptyState title="没有匹配的文件" description="调整筛选条件，或在聊天中发送图片。" />}
      <div>{Array.from(days, ([day, items]) => <section key={day} data-file-day={day}>
        <h3 className={styles.day}>{formatDayDivider(day, now)}</h3>
        <div className={styles.cards}>
          {items.map(item => <article key={item.image.id} className={styles.row} data-file-id={item.image.id}
            data-file-direction={item.sent ? 'sent' : 'received'}>
            <ImageFrame thumbnail attachment={item.image} onOpen={() => setViewer({ id: item.image.id, open: true })} />
            <div className={styles.meta}>
              <Text weight="semibold">{item.sent ? '发给' : '来自'} {names.get(item.conversationId) ?? '历史会话'}</Text>
              <Text size={200} className={styles.muted}>{formatClock(item.time)}　{size(item.image.bytes)}</Text>
              <Text size={200} className={styles.muted}>{item.image.width} × {item.image.height}　WebP</Text>
              <Text size={200}>{item.sent ? item.reclaim ? '可释放 ' + size(item.reclaim) : `已发 ${item.refs} 次，单条释放 0 B` : '不占空间'}</Text>
            </div>
            <div className={styles.actions}>
              <Button className={styles.locate} appearance="secondary" onClick={() => navigate(`/messages/${item.conversationId}?from=files&seq=${item.seq}&media=${item.image.id}`)}>定位</Button>
              {item.sent && <AppMenu>
                <MenuTrigger disableButtonEnhancement>
                  <Button appearance="subtle" disabled={busy} aria-label="文件操作" icon={<MoreHorizontalRegular />} />
                </MenuTrigger>
                <MenuPopover><MenuList>
                  {!related && item.refs > 1 && <MenuItem icon={<LinkRegular />}
                    onClick={() => navigate(`/files/related/${item.image.id}`)}>查看关联</MenuItem>}
                  <MenuItem icon={<DeleteRegular />} className={styles.remove} onClick={() => setConfirm(item)}>移除</MenuItem>
                  {item.refs > 1 && <MenuItem icon={<DeleteDismissRegular />} className={styles.remove}
                    onClick={() => setConfirm({ ...item, all: true })}>全部移除</MenuItem>}
                </MenuList></MenuPopover>
              </AppMenu>}
            </div>
          </article>)}
        </div>
      </section>)}</div>
      {busy && <div className={styles.loading}><LoadingState label="正在加载文件" /></div>}
      {page?.next && <Button disabled={busy} onClick={() => void load(filter, { cursor: page.next! })}>加载更多</Button>}
    </div>}
    </div>
    <ConfirmDialog open={!!confirm} options={removal ? {
      title: removal.all ? '移除我的全部关联记录？' : '移除这张图片？', danger: true, confirmLabel: removal.all ? '全部移除' : '移除',
      message: removal.all
        ? `将移除你在所有会话发送的 ${removal.refs} 份相同附件，释放 ${size(removal.image.bytes)}。双方不能再从这些消息下载。其他人独立发送的副本不受影响。此操作无法撤销。`
        : `双方将无法再从这条消息下载图片，其他消息不受影响。预计释放 ${size(removal.reclaim)}。此操作无法撤销。`,
    } : {
      title: '开启自动清理？', danger: true, confirmLabel: '开启',
      message: '空间不足时，按最后发送时间从早到晚移除你发送的整组重复附件，直到空间足够。双方将无法再从这些消息下载，且无法恢复。其他人独立发送的附件不受影响。',
    }} onCancel={() => setConfirm(undefined)} onConfirm={() => {
      setConfirm(undefined);
      void load(filter, removal ? { remove: removal.image.id,
        ...(removal.all && removal.revision ? { revision: removal.revision } : {}) } : { auto: true }, pages.current);
    }} />
    {viewer && <ImageViewer id={viewer.id} open={viewer.open} onClose={() => setViewer({ ...viewer, open: false })}
      onExited={() => setViewer(undefined)} />}
  </section>;
}
