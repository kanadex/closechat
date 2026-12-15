/*
 * Settings“消息”页与消息回收站。回收站沿用聊天只读气泡、设备封包与现有文件页的筛选、
 * 日期时间轴模式，不另造消息预览组件或用说明卡片替代设置列表项。
 */
import { useEffect, useState } from 'react';
import { Button, Field, Input, Select, Spinner, Text, makeStyles, tokens } from '@fluentui/react-components';
import { ChatRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { api, describeError } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { openTrashPage, type TrashMessage } from '../secure-projection.ts';
import { sharedChat } from '../session-channel.ts';
import { conversationsStore, sessionStore, useStore } from '../stores.ts';
import { Link, navigate } from '../router.tsx';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../ui.tsx';
import { useCalendarClock } from '../calendar-clock.ts';
import { ReadOnlyMessage } from './message-list.tsx';
import { formatClock, formatDayDivider, startOfDay } from '../format.ts';
import type { TimelineMessage } from './chat-timeline.ts';

type TrashDraft = { conversationId: string; start: string; end: string };
const emptyFilter: TrashDraft = { conversationId: '', start: '', end: '' };

const useStyles = makeStyles({
  body: {
    flexGrow: 1, overflowY: 'auto', padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px',
    maxWidth: '960px', width: '100%', margin: '0 auto', boxSizing: 'border-box',
  },
  list: { display: 'flex', flexDirection: 'column', width: '100%', maxWidth: '760px' },
  row: {
    display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0, padding: '14px 4px',
    borderBottom: '1px solid ' + tokens.colorNeutralStroke3,
  },
  linkRow: {
    display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0, padding: '12px 8px', color: 'inherit',
    textDecoration: 'none', borderRadius: tokens.borderRadiusMedium,
    borderBottom: '1px solid ' + tokens.colorNeutralStroke3,
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
  },
  rowMain: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flexGrow: 1 },
  rowIcon: { fontSize: '20px', color: tokens.colorNeutralForeground2, flexShrink: 0 },
  rowChevron: { color: tokens.colorNeutralForeground3, flexShrink: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
  controls: {
    display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'end',
    '& > div': { flex: '1 1 155px', minWidth: 0 },
  },
  control: { width: '100%', minWidth: 0, '& select': { width: '100%', minWidth: 0, textOverflow: 'ellipsis' } },
  day: {
    position: 'sticky', top: 0, zIndex: 2, margin: 0, paddingBlock: '10px', textAlign: 'start',
    fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase300, fontWeight: tokens.fontWeightSemibold,
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1,
  },
  trashGroup: { display: 'flex', flexDirection: 'column' },
  trashRow: {
    display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', minWidth: 0,
    flexWrap: 'wrap', padding: '4px 0 12px', borderBottom: '1px solid ' + tokens.colorNeutralStroke3,
  },
  trashBubble: { flexGrow: 1, minWidth: '240px', display: 'flex', flexDirection: 'column', gap: '2px' },
  conversationLabel: { color: tokens.colorNeutralForeground3, paddingLeft: '44px' },
  trashAction: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px', paddingTop: '4px' },
  actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
});

function trashQuery(filter: TrashDraft): { conversationId?: string; since?: number; until?: number } {
  const until = filter.end ? new Date(filter.end + 'T00:00') : undefined;
  return {
    ...(filter.conversationId ? { conversationId: filter.conversationId } : {}),
    ...(filter.start ? { since: new Date(filter.start + 'T00:00').getTime() } : {}),
    ...(until ? { until: until.setDate(until.getDate() + 1) } : {}),
  };
}

type ForwardProfileMode = 'live' | 'snapshot';

export function MessageSettingsPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const session = useStore(sessionStore);
  const [forwardMode, setForwardMode] = useState<ForwardProfileMode>('live');
  const [settingsPhase, setSettingsPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (session.phase !== 'authenticated') return;
    let disposed = false;
    setSettingsPhase('loading');
    void api.messageSettings().then(result => {
      if (disposed) return;
      setForwardMode(result.forward_privacy ? 'snapshot' : 'live');
      setSettingsPhase('ready');
    }).catch(error => {
      if (disposed) return;
      setSettingsPhase('error');
      toast.error('消息设置加载失败', error);
    });
    return () => { disposed = true; };
  }, [session.phase, toast]);
  const changeForwardMode = async (next: ForwardProfileMode) => {
    if (saving || settingsPhase !== 'ready') return;
    const previous = forwardMode;
    setForwardMode(next);
    setSaving(true);
    try {
      const result = await api.updateMessageSettings(next === 'snapshot');
      setForwardMode(result.forward_privacy ? 'snapshot' : 'live');
      toast.success(next === 'snapshot' ? '逐条转发将使用创建时资料快照' : '逐条转发将实时同步来源资料');
    } catch (error) {
      setForwardMode(previous);
      toast.error('消息设置保存失败', error);
    } finally { setSaving(false); }
  };
  return <>
    <PageHeader title="消息" ancestors={[{ label: '设置', to: '/settings' }]} />
    <div className={styles.body}>
      <div className={styles.list} data-message-settings>
        <Link to="/settings/messages/trash" className={styles.linkRow}>
          <ChatRegular className={styles.rowIcon} aria-hidden="true" />
          <span className={styles.rowMain}>
            <Text weight="semibold">消息回收站</Text>
            <Text size={200} className={styles.muted}>按会话和日期查看、恢复已删除的消息</Text>
          </span>
          <ChevronRightRegular className={styles.rowChevron} aria-hidden="true" />
        </Link>
        <div className={styles.row} data-setting-row="forward-profile">
          <div className={styles.rowMain}>
            <Text weight="semibold">他人转发我的消息时</Text>
            <Text size={200} className={styles.muted}>控制别人逐条转发或合并转发你发送的消息时如何显示你的资料：实时同步读取你当前昵称和头像；创建时快照保存转发时的名称和头像，不随之后修改变化。原作者署名可进入资料主页，主页可见性仍由对方的资料隐私设置决定。合并转发的卡片标题与预览仍是创建时摘要，打开记录后的子消息按此设置显示你的资料。</Text>
            {settingsPhase === 'error' ? <Text size={200} className={styles.muted}>设置暂时无法加载，请刷新页面后重试。</Text> : null}
          </div>
          <Select className={styles.control} aria-label="他人逐条转发我的消息时显示的来源资料" data-forward-profile-mode
            value={forwardMode} disabled={settingsPhase !== 'ready' || saving}
            onChange={(_, data) => { void changeForwardMode(data.value as ForwardProfileMode); }}>
            <option value="live">实时同步</option>
            <option value="snapshot">创建时快照</option>
          </Select>
        </div>
        <div className={styles.row} data-setting-row="forward-cards">
          <div className={styles.rowMain}>
            <Text weight="semibold">聊天记录卡片</Text>
            <Text size={200} className={styles.muted}>合并转发在聊天中显示为聊天记录卡片，正文按需加载，最多打开三层。</Text>
          </div>
        </div>
      </div>
    </div>
  </>;
}

export function MessageTrashPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const now = useCalendarClock();
  const session = useStore(sessionStore);
  const accountId = session.identity?.account_id ?? '';
  const deviceKey = session.device?.authKey;
  const conversations = useStore(conversationsStore).conversations;
  const [draft, setDraft] = useState<TrashDraft>(emptyFilter);
  const [filter, setFilter] = useState<TrashDraft>(emptyFilter);
  const [items, setItems] = useState<TrashMessage[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [problem, setProblem] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [restoring, setRestoring] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const invalid = Boolean(draft.start && draft.end && draft.start > draft.end);

  useEffect(() => {
    if (!deviceKey) return;
    let disposed = false;
    setPhase('loading');
    setProblem('');
    (async () => {
      try {
        const page = await openTrashPage(deviceKey, await api.trash(trashQuery(filter)));
        if (disposed) return;
        setItems(page.items);
        setNextBefore(page.nextBefore);
        setPhase('ready');
      } catch (error) {
        if (disposed) return;
        setPhase('error');
        setProblem(describeError(error));
      }
    })();
    return () => { disposed = true; };
  }, [deviceKey, filter, reloadTick]);

  useEffect(() => sharedChat.subscribe(frame => {
    if (frame.type !== 'message.restored') return;
    const removed = new Set(frame.seqs);
    setItems(previous => previous.filter(item => !(item.conversationId === frame.conversation_id && removed.has(item.seq))));
  }), []);

  const loadMore = async () => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    try {
      if (!deviceKey) throw new Error('设备密钥尚未就绪，请重新登录');
      const page = await openTrashPage(deviceKey, await api.trash({ before: nextBefore, ...trashQuery(filter) }));
      setItems(previous => [...previous, ...page.items]);
      setNextBefore(page.nextBefore);
    } catch (error) { toast.error('加载更多失败', error); }
    finally { setLoadingMore(false); }
  };

  const restore = (item: TrashMessage) => {
    const key = item.conversationId + ':' + item.seq;
    if (restoring) return;
    let id = '';
    let settled = false;
    let stop = () => undefined as void;
    const finish = () => { if (!settled) { settled = true; stop(); setRestoring(''); } };
    const timer = window.setTimeout(() => { if (settled) return; finish(); toast.notify('error', '恢复确认超时', '请检查连接后重试'); }, 8000);
    try {
      id = sharedChat.restoreMessages(item.conversationId, [item.seq]);
    } catch (error) { toast.error('恢复失败', error); return; }
    setRestoring(key);
    stop = sharedChat.subscribe(frame => {
      if (frame.type === 'message.restore.ack' && frame.request_id === id) {
        window.clearTimeout(timer);
        finish();
        setItems(previous => previous.filter(entry => !(entry.conversationId === item.conversationId && entry.seq === item.seq)));
        toast.success('消息已恢复');
      } else if (frame.type === 'error' && frame.request_id === id) {
        window.clearTimeout(timer);
        finish();
        const message = frame.code === 'not_a_member' ? '这个会话已不可用' : '恢复失败，请重试';
        toast.notify('error', '恢复消息失败', message);
      }
    });
  };

  const days = new Map<number, TrashMessage[]>();
  for (const item of items) {
    const day = startOfDay(item.deletedAt);
    const group = days.get(day);
    if (group) group.push(item);
    else days.set(day, [item]);
  }
  const names = new Map(conversations.map(conversation => [conversation.conversation_id,
    conversation.peer_nickname || conversation.peer_username]));

  return <>
    <PageHeader title="消息回收站" ancestors={[{ label: '设置', to: '/settings' }, { label: '消息', to: '/settings/messages' }]}
      actions={<Button disabled={phase === 'loading'} onClick={() => setReloadTick(value => value + 1)}>刷新</Button>} />
    <div className={styles.body} data-message-trash>
      <form className={styles.controls} onSubmit={event => { event.preventDefault(); if (!invalid) setFilter({ ...draft }); }}>
        <Field label="会话"><Select className={styles.control} value={draft.conversationId}
          onChange={(_, data) => setDraft({ ...draft, conversationId: data.value })}>
          <option value="">全部会话</option>
          {conversations.map(conversation => <option key={conversation.conversation_id} value={conversation.conversation_id}>
            {conversation.peer_nickname || conversation.peer_username}
          </option>)}
        </Select></Field>
        <Field label="开始日期"><Input className={styles.control} type="date" value={draft.start}
          onChange={(_, data) => setDraft({ ...draft, start: data.value })} /></Field>
        <Field label="结束日期" validationMessage={invalid ? '结束日期不能早于开始日期' : null}>
          <Input className={styles.control} type="date" value={draft.end}
            onChange={(_, data) => setDraft({ ...draft, end: data.value })} /></Field>
        <Button type="submit" appearance="primary" disabled={phase === 'loading' || invalid}>筛选</Button>
        <Button type="button" disabled={phase === 'loading'} onClick={() => { setDraft(emptyFilter); setFilter(emptyFilter); }}>清空筛选</Button>
      </form>
      {phase === 'loading' ? <LoadingState label="正在加载消息回收站" /> : null}
      {phase === 'error' ? <ErrorState message={problem || '消息回收站加载失败'} onRetry={() => setReloadTick(value => value + 1)} /> : null}
      {phase === 'ready' && items.length === 0
        ? <EmptyState title="没有匹配的消息" description={filter.conversationId || filter.start || filter.end ? '调整筛选条件后重试' : '已删除的消息会出现在这里，并在恢复后回到原来的聊天'} /> : null}
      {phase === 'ready' ? Array.from(days, ([day, dayItems]) => <section key={day} className={styles.trashGroup} data-trash-day={day}>
        <h3 className={styles.day}>{formatDayDivider(day, now)}</h3>
        {dayItems.map(item => {
          const key = item.conversationId + ':' + item.seq;
          const peer = conversations.find(conversation => conversation.conversation_id === item.conversationId);
          const own = item.sender === accountId;
          const senderName = own ? (session.profile?.nickname || session.profile?.username || '我')
            : (peer?.peer_nickname || peer?.peer_username || '对方');
          const avatar = own ? session.profile?.avatar ?? null : peer?.peer_avatar ?? null;
          const row: TimelineMessage = {
            ...item.content, key: 'trash:' + key, seq: item.seq, own, from: item.sender, at: item.at, status: 'sent',
          };
          return <article key={key} className={styles.trashRow} data-trash-item={key}>
            <div className={styles.trashBubble}>
              <Text size={100} className={styles.conversationLabel}>{'会话 · ' + (names.get(item.conversationId) ?? '历史会话')}</Text>
              <ReadOnlyMessage message={row} now={now} senderName={senderName} avatar={avatar} />
            </div>
            <div className={styles.trashAction}>
              <Text size={100} className={styles.muted}>删除于 {formatClock(item.deletedAt)}</Text>
              <Button appearance="secondary" disabled={restoring === key} icon={restoring === key ? <Spinner size="tiny" /> : null}
                aria-label={'恢复消息 ' + item.seq} onClick={() => restore(item)}>恢复</Button>
            </div>
          </article>;
        })}
      </section>) : null}
      {phase === 'ready' && nextBefore ? <div className={styles.actions}>
        <Button appearance="secondary" disabled={loadingMore} icon={loadingMore ? <Spinner size="tiny" /> : null}
          onClick={() => void loadMore()}>加载更多</Button>
      </div> : null}
    </div>
  </>;
}
