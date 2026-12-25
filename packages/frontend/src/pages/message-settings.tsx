/*
 * Settings“消息”页与消息回收站。回收站沿用聊天只读气泡、设备封包与现有文件页的筛选、
 * 日期时间轴模式，不另造消息预览组件或用说明卡片替代设置列表项。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Button, Field, Input, Spinner, Switch, Text, makeStyles, tokens } from '@fluentui/react-components';
import { DeleteRegular, StickerRegular } from '@fluentui/react-icons';
import { api, describeError } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import type { SearchPreferences } from '@closechat/shared/protocol';
import { searchCloud, openTrashPage, type TrashMessage } from '../secure-projection.ts';
import { sharedChat } from '../session-channel.ts';
import { useMessagePreferences, conversationsStore, sessionStore, useStore } from '../stores.ts';
import { ChoiceMenu } from '../surface-motion.tsx';
import { navigate } from '../router.tsx';
import { EmptyState, ErrorState, LoadingState, PageHeader, SettingRow, SettingsBody, SettingsGroup } from '../ui.tsx';
import { useCalendarClock } from '../calendar-clock.ts';
import { ReadOnlyMessage } from './message-list.tsx';
import { ImageViewer, MediaAccess } from './chat-images.tsx';
import { formatClock, formatDayDivider, startOfDay } from '../format.ts';
import type { TimelineMessage } from './chat-timeline.ts';

type TrashDraft = { conversationId: string; start: string; end: string };
const emptyFilter: TrashDraft = { conversationId: '', start: '', end: '' };

const useStyles = makeStyles({
  muted: { color: tokens.colorNeutralForeground3 },
  controls: {
    display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'end',
    '& > div': { flex: '1 1 155px', minWidth: 0 }, '& [data-choice-trigger]': { minWidth: 0, width: '100%' },
  },
  control: { width: '100%', minWidth: 0 },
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

function SearchSettings() {
  const toast = useAppToast();
  const [value, setValue] = useState<SearchPreferences>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setProblem('');
    void searchCloud({ action: 'preferences' }, controller.signal).then(result => setValue(result.preferences))
      .catch(error => { if (!controller.signal.aborted) setProblem(describeError(error)); });
    return () => controller.abort();
  }, [retry]);
  async function change(patch: Partial<SearchPreferences>) {
    if (!value || busy) return;
    setBusy(true);
    try {
      const result = await searchCloud({ action: 'configure', preferences: { ...value, ...patch } });
      setValue(result.preferences);
    } catch (error) { toast.error('搜索设置保存失败', error); }
    finally { setBusy(false); }
  }
  if (problem) return <ErrorState message={problem} onRetry={() => setRetry(n => n + 1)} />;
  if (!value) return <LoadingState label="正在读取搜索设置" />;
  return <>
    <SettingRow name="search-gap" title="模糊搜索" stack hint="设置相邻两个匹配字符之间允许跳过的字数。">
      <ChoiceMenu label="模糊搜索" value={String(value.gap)} disabled={busy}
        options={[{ value: '0', label: '仅连续匹配' }, { value: '2', label: '最多间隔 2 字' }, { value: '6', label: '最多间隔 6 字' }]}
        onChange={gap => void change({ gap: gap === '6' ? 6 : gap === '2' ? 2 : 0 })} />
    </SettingRow>
    <SettingRow name="search-order" title="会话排序">
      <ChoiceMenu label="搜索会话排序" value={value.order} disabled={busy}
        options={[{ value: 'relevance', label: '相关度优先' }, { value: 'recent', label: '最新优先' }]}
        onChange={order => void change({ order })} />
    </SettingRow>
    <SettingRow name="search-groups" title="搜索合并转发内容">
      <Switch aria-label="搜索合并转发内容" checked={value.groups} disabled={busy}
        onChange={(_, d) => void change({ groups: d.checked })} />
    </SettingRow>
  </>;
}

export function MessageSettingsPage() {
  const toast = useAppToast();
  const { value, failed, retry } = useMessagePreferences(true);
  const [saving, setSaving] = useState(false);
  const forwardMode = value?.forward_privacy ? 'snapshot' : 'live';
  const save = async (patch: Parameters<typeof api.updateMessageSettings>[0]) => {
    if (saving || !value) return;
    setSaving(true);
    try {
      const result = await api.updateMessageSettings(patch);
      toast.success('forward_privacy' in patch
        ? (result.forward_privacy ? '逐条转发将使用创建时资料快照' : '逐条转发将实时同步来源资料')
        : (result.desktop_sticker_direct ? '桌面端点击表情将直接发送' : '桌面端点击表情将插入输入框'));
    } catch (error) {
      toast.error('消息设置保存失败', error);
    } finally {
      setSaving(false);
      window.dispatchEvent(new Event('closechat:message-settings'));
    }
  };
  return <>
    <PageHeader title="消息" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody data-message-settings>
      <SettingsGroup title="聊天记录" rows>
        <SettingRow to="/settings/messages/trash" icon={<DeleteRegular />} title="消息回收站" hint="按会话和日期查看、恢复已删除的消息" />
      </SettingsGroup>
      <SettingsGroup title="发送" rows>
        <SettingRow to="/settings/messages/stickers" icon={<StickerRegular />} title="贴纸与表情" hint="热门表情、我的贴纸包和显示方式" />
        <SettingRow name="desktop-sticker-direct" title="桌面端点击表情直接发送"
          hint={value && !value.sticker_setting_available ? '服务器升级后可修改。当前点击表情会插入输入框。'
            : '关闭时插入输入框。手机端点击 GIF 或贴纸始终直接发送。'}>
          {failed ? <Button onClick={retry}>重新加载</Button> :
            <Switch aria-label="桌面端点击表情直接发送" checked={!!value?.desktop_sticker_direct}
              disabled={saving || !value?.sticker_setting_available} onChange={(_, data) => void save({ desktop_sticker_direct: data.checked })} />}
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="转发" rows>
        <SettingRow name="forward-profile" title="他人转发我的消息时" stack
          hint="逐条和合并转发可显示你当前的昵称和头像，也可保留转发时的资料快照。">
          {failed ? <Text>消息设置加载失败</Text> :
            <ChoiceMenu<ForwardProfileMode> label="他人转发我的消息时显示的来源资料" value={forwardMode}
              disabled={!value || saving} {...(!value ? { selectedLabel: '正在读取…' } : {})}
              options={[{ value: 'live', label: '实时同步' }, { value: 'snapshot', label: '创建时快照' }]}
              onChange={next => void save({ forward_privacy: next === 'snapshot' })} />}
        </SettingRow>
        <SettingRow name="forward-cards" title="聊天记录卡片"
          hint="卡片保留转发时的标题和预览。打开后按需加载记录，最多展开三层。" />
      </SettingsGroup>
      <SettingsGroup title="搜索" rows><SearchSettings /></SettingsGroup>
    </SettingsBody>
  </>;
}

/** Both the recycle bin and authorized collections render the original read-only
 * timeline row. Sender details and media access stay in the authenticated host. */
export function ArchiveDay({day,now,children,trash}:{day:number;now:number;children:ReactNode;trash?:boolean}){
  const styles=useStyles();
  return <section className={styles.trashGroup} data-trash-day={trash?day:undefined} data-archive-day={day}>
    <h3 className={styles.day}>{formatDayDivider(day,now)}</h3>{children}
  </section>;
}

export function ArchiveMessage({conversation,seq,sender,at,content,now,ticket,trash,children}:{
  conversation:string;seq:number;sender:string;at:number;now:number;content:TrashMessage['content'];
  ticket?:string|undefined;trash?:boolean;children:ReactNode;
}){
  const styles=useStyles();
  const session=useStore(sessionStore);
  const peer=useStore(conversationsStore).conversations.find(c=>c.conversation_id===conversation);
  const own=sender===session.identity?.account_id;
  const senderName=own?(session.profile?.nickname||session.profile?.username||'我'):(peer?.peer_nickname||peer?.peer_username||'对方');
  const avatar=own?session.profile?.avatar??null:peer?.peer_avatar??null;
  const [viewer,setViewer]=useState<{id:string;open:boolean}>();
  const key=conversation+':'+seq;
  const row:TimelineMessage={...content,key:(trash?'trash:':'collection:')+key,seq,own,from:sender,at,status:'sent'};
  return <article className={styles.trashRow} data-trash-item={trash?key:undefined} data-archive-message={key}>
    <div className={styles.trashBubble}>
      <Text size={100} className={styles.conversationLabel}>会话　{peer?.peer_nickname||peer?.peer_username||'历史会话'}</Text>
      <ReadOnlyMessage message={row} now={now} senderName={senderName} avatar={avatar} mediaTicket={ticket}
        {...(ticket ? {onOpenImage:(id:string)=>setViewer({id,open:true})} : {})}/>
      {ticket && viewer && <MediaAccess.Provider value={ticket}>
        <ImageViewer key={viewer.id} id={viewer.id} open={viewer.open}
          onClose={()=>setViewer({...viewer,open:false})} onExited={()=>setViewer(undefined)}/>
      </MediaAccess.Provider>}
    </div>
    <div className={styles.trashAction}>{children}</div>
  </article>;
}

export function MessageTrashPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const now = useCalendarClock();
  const session = useStore(sessionStore);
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

  return <>
    <PageHeader title="消息回收站" ancestors={[{ label: '设置', to: '/settings' }, { label: '消息', to: '/settings/messages' }]}
      actions={<Button disabled={phase === 'loading'} onClick={() => setReloadTick(value => value + 1)}>刷新</Button>} />
    <SettingsBody data-message-trash>
      <SettingsGroup title="筛选条件">
        <form className={styles.controls} onSubmit={event => { event.preventDefault(); if (!invalid) setFilter({ ...draft }); }}>
          <Field label="会话"><ChoiceMenu label="会话" value={draft.conversationId}
            options={[{ value: '', label: '全部会话' }, ...conversations.map(conversation => ({
              value: conversation.conversation_id, label: conversation.peer_nickname || conversation.peer_username,
            }))]} onChange={conversationId => setDraft({ ...draft, conversationId })} /></Field>
          <Field label="开始日期"><Input className={styles.control} type="date" value={draft.start}
            onChange={(_, data) => setDraft({ ...draft, start: data.value })} /></Field>
          <Field label="结束日期" validationMessage={invalid ? '结束日期不能早于开始日期' : null}>
            <Input className={styles.control} type="date" value={draft.end}
              onChange={(_, data) => setDraft({ ...draft, end: data.value })} /></Field>
          <Button type="submit" appearance="primary" disabled={phase === 'loading' || invalid}>筛选</Button>
          <Button type="button" disabled={phase === 'loading'} onClick={() => { setDraft(emptyFilter); setFilter(emptyFilter); }}>清空筛选</Button>
        </form>
      </SettingsGroup>
      {phase === 'loading' ? <LoadingState label="正在加载消息回收站" /> : null}
      {phase === 'error' ? <ErrorState message={problem || '消息回收站加载失败'} onRetry={() => setReloadTick(value => value + 1)} /> : null}
      {phase === 'ready' && items.length === 0
        ? <EmptyState title="没有匹配的消息" description={filter.conversationId || filter.start || filter.end ? '调整筛选条件后重试' : '已删除的消息会出现在这里，并在恢复后回到原来的聊天'} /> : null}
      {phase === 'ready' ? Array.from(days, ([day, dayItems]) => <ArchiveDay key={day} day={day} now={now} trash>
        {dayItems.map(item => {
          const key = item.conversationId + ':' + item.seq;
          return <ArchiveMessage key={key} conversation={item.conversationId} seq={item.seq} sender={item.sender}
            at={item.at} now={now} content={item.content} trash>
              <Text size={100} className={styles.muted}>删除于 {formatClock(item.deletedAt)}</Text>
              <Button appearance="secondary" disabled={restoring === key} icon={restoring === key ? <Spinner size="tiny" /> : null}
                aria-label={'恢复消息 ' + item.seq} onClick={() => restore(item)}>恢复</Button>
          </ArchiveMessage>;
        })}
      </ArchiveDay>) : null}
      {phase === 'ready' && nextBefore ? <div className={styles.actions}>
        <Button appearance="secondary" disabled={loadingMore} icon={loadingMore ? <Spinner size="tiny" /> : null}
          onClick={() => void loadMore()}>加载更多</Button>
      </div> : null}
    </SettingsBody>
  </>;
}
