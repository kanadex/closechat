/*
 * 文件页只保存当前查询的解包结果。变更后采用服务端返回的首页，
 * 避免继续使用移除前的游标和可释放空间。
 */
import { useEffect, useRef, useState } from 'react';
import { Button, Field, Input, ProgressBar, Select, Switch, Text, makeStyles, tokens } from '@fluentui/react-components';
import type { CloudPage } from '@closechat/shared/protocol';
import { api, describeError } from '../api.ts';
import { navigate } from '../router.tsx';
import { useAppToast } from '../feedback.tsx';
import { formatClock, formatDayDivider, startOfDay } from '../format.ts';
import { currentDeviceKey, openDeviceValue } from '../secure-projection.ts';
import { conversationsStore, useStore } from '../stores.ts';
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, PageHeader } from '../ui.tsx';
import { ImageFrame, ImageViewer } from './chat-images.tsx';

type Item = CloudPage['items'][number];
type Filter = { related?: string; scope: 'all' | 'sent' | 'received'; conversationId: string; start: string; end: string };
const initial: Filter = { scope: 'all', conversationId: '', start: '', end: '' };

const useStyles = makeStyles({
  panel: { minHeight: 0, flexGrow: 1, overflowY: 'auto' },
  body: { maxWidth: '960px', marginInline: 'auto', padding: '12px 16px 28px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '12px' },
  controls: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'end', '& > div': { flex: '1 1 155px', minWidth: 0 } },
  control: { width: '100%', minWidth: 0, '& select': { width: '100%', minWidth: 0, textOverflow: 'ellipsis' } },
  usage: { display: 'grid', gap: '8px' },
  day: { position: 'sticky', top: 0, zIndex: 2, margin: 0, paddingBlock: '10px', textAlign: 'start',
    fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase300, fontWeight: tokens.fontWeightSemibold,
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px', paddingBlock: '14px', borderTop: '1px solid ' + tokens.colorNeutralStroke2 },
  frame: { width: '96px', '& [data-media-preview]': { width: '100%', aspectRatio: '1' } },
  meta: { display: 'grid', flex: '1 1 140px', minWidth: 0, gap: '4px', overflowWrap: 'anywhere' },
  muted: { color: tokens.colorNeutralForeground2 },
  remove: { marginInlineStart: 'auto', color: tokens.colorPaletteRedForeground1 },
});

function size(bytes: number) {
  const unit = bytes >= 2 ** 30 ? 3 : bytes >= 2 ** 20 ? 2 : bytes >= 1024 ? 1 : 0;
  return Number((bytes / 1024 ** unit).toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
}

function query(filter: Filter) {
  const { scope, conversationId, start, end } = filter;
  const until = new Date(end + 'T00:00');
  // 结束日包含全天，按本地日历进位可以跨过夏令时切换
  return { scope, ...(filter.related && { related: filter.related }), ...(conversationId && { conversationId }),
    ...(start && { since: new Date(start + 'T00:00').getTime() }),
    ...(end && { until: until.setDate(until.getDate() + 1) }) };
}

export function FilesPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const conversations = useStore(conversationsStore).conversations;
  const names = new Map(conversations.map(c => [c.conversation_id, c.peer_username]));
  const [draft, setDraft] = useState(initial);
  const [filter, setFilter] = useState(initial);
  const [page, setPage] = useState<CloudPage>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<(Item & { all?: boolean }) | 'auto'>();
  const [viewer, setViewer] = useState<{ id: string; open: boolean }>();
  const active = useRef<AbortController>();
  const invalid = draft.start && draft.end && draft.start > draft.end;

  async function load(next: Filter, action: { cursor?: string; remove?: string; revision?: string; auto?: boolean } = {}) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    setFilter(next);
    if (next !== filter) setPage(undefined);
    try {
      const key = currentDeviceKey();
      if (!key) throw new Error('device_unknown');
      const { packet } = await api.cloudFiles({ ...query(next), ...action }, signal);
      const result = await openDeviceValue<CloudPage>(key, { ciphertext: packet });
      if (signal.aborted) return;
      setPage(action.cursor && page ? { ...result, items: [...page.items, ...result.items] } : result);
      if (action.remove) toast.success('已移除图片');
      if (action.auto !== undefined) toast.success(result.auto ? '已开启自动清理' : '已关闭自动清理');
    } catch (reason) {
      if (signal.aborted) return;
      const message = describeError(reason, '无法读取文件，请稍后重试');
      if (!page || next !== filter) setError(message);
      else toast.error(action.remove ? '未能确认移除结果' : action.auto !== undefined ? '未能确认清理设置' : '文件加载失败', message);
    } finally {
      if (!signal.aborted) { active.current = undefined; setBusy(false); }
    }
  }

  useEffect(() => {
    void load(initial);
    return () => { active.current?.abort(); active.current = undefined; };
  }, []);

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
    <PageHeader title="文件" actions={<Button disabled={busy} onClick={() => void load(filter)}>刷新</Button>} />
    <div className={styles.body}>
      {page && <div className={styles.usage}>
        <Text weight="semibold">已用 {size(page.used)} / {size(page.quota)} · 剩余 {size(Math.max(0, page.quota - page.used))}</Text>
        <ProgressBar aria-label="已用空间" value={Math.min(1, page.used / page.quota)} />
        <Switch label="空间不足时自动清理" checked={page.auto} disabled={busy}
          onChange={(_, data) => data.checked ? setConfirm('auto') : void load(filter, { auto: false })} />
      </div>}
      {filter.related && <Button onClick={() => { setDraft(initial); void load(initial); }}>关联发送记录 · 返回全部文件</Button>}
      <form className={styles.controls} onSubmit={event => { event.preventDefault(); if (!invalid) void load({ ...draft, ...(filter.related && { related: filter.related }) }); }}>
        <Field label="方向"><Select className={styles.control} value={draft.scope}
          onChange={(_, data) => setDraft({ ...draft, scope: data.value as Filter['scope'] })}>
          <option value="all">全部</option><option value="sent">已发送</option><option value="received">已接收</option>
        </Select></Field>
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
        {items.map(item => <article key={item.image.id} className={styles.row} data-file-direction={item.sent ? 'sent' : 'received'}>
          <div className={styles.frame}><ImageFrame attachment={item.image} onOpen={() => setViewer({ id: item.image.id, open: true })} /></div>
          <div className={styles.meta}>
            <Text weight="semibold">{item.sent ? '发给' : '来自'} {names.get(item.conversationId) ?? '历史会话'}</Text>
            <Text size={200} className={styles.muted}>{formatClock(item.time)} · {item.image.width} × {item.image.height} · {size(item.image.bytes)}</Text>
            <Text size={200}>{item.sent ? item.reclaim ? '可释放 ' + size(item.reclaim) : `我发送了 ${item.refs} 次 · 只移除此条释放 0 B` : '不占用我的空间'}</Text>
          </div>
          <Button appearance="subtle" onClick={() => navigate(`/messages/${item.conversationId}?from=files&seq=${item.seq}&media=${item.image.id}`)}>定位</Button>
          {item.refs > 1 && <>
            {!filter.related && <Button disabled={busy} onClick={() => {
              setDraft(initial); void load({ ...initial, related: item.image.id });
            }}>查看关联</Button>}
            <Button disabled={busy} onClick={() => setConfirm({ ...item, all: true })}>全部移除</Button>
          </>}
          {item.sent && <Button className={styles.remove} disabled={busy} onClick={() => setConfirm(item)}>移除</Button>}
        </article>)}
      </section>)}</div>
      {busy && <LoadingState label="正在加载文件" />}
      {page?.next && <Button disabled={busy} onClick={() => void load(filter, { cursor: page.next! })}>加载更多</Button>}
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
      if (removal && filter.related) setDraft(initial);
      void load(removal && filter.related ? initial : filter, removal ? { remove: removal.image.id,
        ...(removal.all && removal.revision ? { revision: removal.revision } : {}) } : { auto: true });
    }} />
    {viewer && <ImageViewer id={viewer.id} open={viewer.open} onClose={() => setViewer({ ...viewer, open: false })}
      onExited={() => setViewer(undefined)} />}
  </section>;
}
