/*
 * One directory for contacts, requests and account discovery. Cursor history and
 * the search term stay in tab memory. Avatar data is fetched once per device/tag.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  Button, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  MenuGroup, MenuGroupHeader, MenuItem, MenuList, MenuPopover, MenuTrigger, Text, Tooltip, makeStyles, tokens,
} from '@fluentui/react-components';
import {
  ArrowClockwiseRegular, ChatRegular, CheckmarkRegular, ChevronLeftRegular, ChevronRightRegular,
  DeleteRegular, DismissRegular, MailRegular, MoreHorizontalRegular, PersonAddRegular,
  ArrowUpRightRegular, ChevronDownRegular, ChevronUpRegular, PersonRegular, SearchRegular, SendRegular,
} from '@fluentui/react-icons';
import { effectiveDiscovery, privacyUpdateTitle, privacySummary, type NoticeState, type ReceiptChoice, type ServiceNotice,
  type DirectoryEntry, type DirectoryPage, type DirectoryScope, type FriendAction } from '@closechat/shared/profile';
import { AppCollapse, AppDialog, AppMenu, useDialogContent } from '../surface-motion.tsx';
import { PrivacyGroups } from '../profile-fields.tsx';
import { useFriendRequest, useProfileCard } from './profile.tsx';
import { api, describeError } from '../api.ts';
import { currentDeviceKey, directory, friendAction, openConversation, refreshDirectory } from '../secure-projection.ts';
import { useAppToast } from '../feedback.tsx';
import { friendsStore, incomingRequests, upsertConversation, useStore } from '../stores.ts';
import { navigate, tabResume, useRouteScroll } from '../router.tsx';
import { formatClock, formatDayDivider, startOfDay } from '../format.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import { SearchField } from '../search/search.tsx';
import {
  AvatarView, ConfirmDialog, DayHeading, useShellStyles, EmptyState, ErrorState, LoadingState, PageHeader, NavigationBadge, PresenceBadge, SettingsBody,
} from '../ui.tsx';

const useStyles = makeStyles({
  noticeText: { margin: 0, overflowWrap: 'anywhere' },
  noticeGroups: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXL, marginBlockStart: tokens.spacingVerticalL },
  list: { display: 'block', '--day-inset': '24px', '&[data-settings-content]': { paddingTop: 0 },
    '@media (max-width: 600px)': { '--day-inset': '12px' } },
  shortcut: { display: 'inline-flex', position: 'relative' },
  // 吸顶日期会向上遮住两个像素，组末的底线要留在遮罩外。
  requestGroup: { '& + &': { marginBlockStart: tokens.spacingVerticalXS } },
  application: { display: 'flex', alignItems: 'flex-start', gap: tokens.spacingHorizontalM, minWidth: 0,
    '& + & > [data-request-body]': { borderTop: '1px solid ' + tokens.colorNeutralStroke2 },
    ':last-child': { borderBottom: '1px solid ' + tokens.colorNeutralStroke3 } },
  requestBody: { flex: '1 1 auto', minWidth: 0, paddingBlock: tokens.spacingVerticalM },
  requestHead: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) max-content', gridTemplateRows: '20px',
    gap: tokens.spacingHorizontalS, alignItems: 'center' },
  portrait: { display: 'inline-flex', padding: 0, backgroundColor: 'transparent', cursor: 'pointer', border: 0,
    flexShrink: 0, borderRadius: tokens.borderRadiusCircular, marginTop: tokens.spacingVerticalM },
  status: { display: 'inline-flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, flexShrink: 0,
    whiteSpace: 'nowrap', color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200, '& svg': { fontSize: tokens.fontSizeBase400 } },
  statusAction: { flexShrink: 0, whiteSpace: 'nowrap', minWidth: 0, marginInlineEnd: '-6px', paddingInline: '6px',
    color: tokens.colorBrandForegroundLink },
  preview: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalXS, height: '18px', marginTop: '2px',
    color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200, lineHeight: tokens.lineHeightBase200 },
  expand: { minWidth: 0, flexShrink: 0, color: tokens.colorBrandForegroundLink },
  full: { paddingBlock: tokens.spacingVerticalXS, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
  row: { display: 'flex', alignItems: 'center', gap: '8px', paddingBlock: '10px',
    borderBottom: '1px solid ' + tokens.colorNeutralStroke3, minWidth: 0 },
  person: { display: 'flex', alignItems: 'center', gap: '12px', padding: 0, minWidth: 0, flexGrow: 1,
    cursor: 'pointer', backgroundColor: 'transparent', border: 'none', color: 'inherit', textAlign: 'left' },
  identity: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px' },
  names: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  nickname: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '50%', color: tokens.colorNeutralForeground3 },
  group: { display: 'flex', alignItems: 'baseline', gap: '12px', position: 'sticky', top: 0, zIndex: 2, paddingBlock: '8px', color: tokens.colorNeutralForeground3,
    backgroundColor: tokens.colorNeutralBackground1, fontWeight: tokens.fontWeightSemibold },
  danger: { color: tokens.colorPaletteRedForeground1 },
  paging: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', paddingBlock: '12px' },
  dialog: { display: 'flex', flexDirection: 'column', width: 'min(640px, 90vw)', maxWidth: 'none',
    height: 'min(680px, 86dvh)', padding: 0, overflow: 'hidden',
    '& [data-settings-content]': { paddingInline: '20px', '--day-inset': '20px' } },
  title: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px 0' },
  input: { padding: '12px 20px', '@media (max-width: 600px)': { paddingInline: '12px' } },
  actions: { display: 'flex', alignItems: 'center', flexShrink: 0, gap: '4px' },
});

const avatarCaches = new WeakMap<Uint8Array, Map<string,Promise<string>>>();
function portrait(item: DirectoryEntry, scope: DirectoryScope, text: string) {
  const device = currentDeviceKey();
  const tag = item.tag;
  if (!device || !tag) return;
  const cache = avatarCaches.get(device) ?? new Map<string, Promise<string>>();
  avatarCaches.set(device,cache);
  const value = cache.get(tag) ?? directory<{ avatar: string }>({ action: 'avatar', scope, text, tag, username: item.username })
    .then(response => response.avatar).catch(error => { cache.delete(tag); throw error; });
  cache.delete(tag);
  cache.set(tag,value);
  if (cache.size > 96) cache.delete(cache.keys().next().value!);
  return value;
}

function Portrait({ item, scope, text }: { item: DirectoryEntry; scope: DirectoryScope; text: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const request = portrait(item,scope,text);
    void request?.then(url => { if (active) setSrc(url); }).catch(() => undefined);
    return () => { active = false; };
  },[item,scope,text]);
  return <AvatarView name={item.nickname || item.username} src={src} size={40} />;
}

function Verification({ item }: { item: DirectoryEntry }) {
  const styles = useStyles();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const preview = useRef<HTMLSpanElement>(null);
  const id = useId();
  const outgoing = item.request?.outgoing ?? item.relationship === 'pending_out';
  const message = item.request?.verification ?? '';
  const label = outgoing ? '我发出的验证信息' : '收到的验证信息';
  const text = (outgoing ? '我：' : '') + (message || '请求添加你为好友');
  useLayoutEffect(() => {
    const node = preview.current;
    if (!node || expanded) return;
    const container = node.parentElement!;
    const measure = () => setClipped(node.scrollWidth > container.clientWidth || message.includes('\n'));
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => observer.disconnect();
  }, [expanded, text, message]);
  return <>
    <div className={styles.preview}>
      <span ref={preview} className={styles.name}>{expanded ? label : text}</span>
      {clipped && <Button id={id} size="small" className={styles.expand} appearance="subtle"
        aria-controls={id+'-note'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        iconPosition="after" icon={expanded ? <ChevronUpRegular/> : <ChevronDownRegular/>}>
        {expanded ? '收起' : '展开'}
      </Button>}
    </div>
    {clipped && <AppCollapse open={expanded} id={id+'-note'} labelledBy={id}>
      <div className={styles.full}>{text}</div>
    </AppCollapse>}
  </>;
}

function RequestStatus({ item, busy, choose }: {
  item: DirectoryEntry; busy: boolean; choose: (action: 'accept' | 'reject' | 'request' | 'cancel') => void;
}) {
  const styles = useStyles();
  const outgoing = item.request?.outgoing ?? item.relationship === 'pending_out';
  const time = (outgoing ? '发出于 ' : '收到于 ') + formatClock(item.requested_at);
  const arrow = outgoing && <ArrowUpRightRegular aria-hidden="true"/>;
  if (item.relationship === 'friend') return <Tooltip content={time} relationship="description">
    <span className={styles.status} aria-label={time+'，已添加'}>{arrow}已添加</span>
  </Tooltip>;
  const incoming = item.relationship === 'pending_in';
  const status = item.request?.expired ? '已过期' : outgoing ? '已发送' : '待处理';
  return <AppMenu positioning={{position:'below',align:'end'}}>
    <MenuTrigger disableButtonEnhancement>
      <Button className={styles.statusAction} appearance="subtle" size="small" disabled={busy}
        aria-label={status+'，申请操作'} icon={outgoing ? <ArrowUpRightRegular/> : <ChevronDownRegular/>}>{status}</Button>
    </MenuTrigger>
    <MenuPopover>
      <MenuList>
        <MenuGroup>
          <MenuGroupHeader>{time}</MenuGroupHeader>
          {incoming ? <>
            <MenuItem icon={<CheckmarkRegular/>} onClick={() => choose('accept')}>接受</MenuItem>
            <MenuItem icon={<DismissRegular/>} onClick={() => choose('reject')}>拒绝</MenuItem>
          </> : <>
            <MenuItem icon={<ArrowClockwiseRegular/>} onClick={() => choose('request')}>重新申请</MenuItem>
            {item.relationship === 'pending_out' &&
              <MenuItem icon={<DismissRegular/>} onClick={() => choose('cancel')}>撤销申请</MenuItem>}
          </>}
        </MenuGroup>
      </MenuList>
    </MenuPopover>
  </AppMenu>;
}

const labels = { contacts: '搜索好友', people: '添加好友', requests: '好友申请' };
function DirectoryList({ scope, query, main = false }: { scope: DirectoryScope; query: string; main?: boolean }) {
  const styles = useStyles();
  const state = useStore(friendsStore);
  const now = useCalendarClock();
  const { card, show } = useProfileCard();
  const request = useFriendRequest();
  const toast = useAppToast();
  const term = query.trim();
  const storage = 'directory:pages:' + (main ? 'main' : scope);
  const [history, setHistory] = useState<string[]>(() => {
    const saved = tabResume.read<{term: string; history: string[]}>(storage);
    return saved?.term === term ? saved.history : [];
  });
  const [page, setPage] = useState<DirectoryPage>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [removing, setRemoving] = useState<DirectoryEntry | null>(null);
  const [busy, setBusy] = useState('');
  const scroll = useRouteScroll({ anchor: 'data-friend', ready: !!page, shared: storage + ':' + term });
  const cursor = history.at(-1);
  const empty = scope === 'people' && !term;
  useEffect(() => {
    if (empty) return;
    let current = true;
    setError('');
    const timer = setTimeout(() => {
      void directory<DirectoryPage>({ action: scope, text: term, cursor }).then(result => {
        if (!current) return;
        if (!result.items.length && cursor) { setHistory([]); return; }
        setPage(result);
        tabResume.save(storage,{ term, history });
      }).catch(reason => { if (current) setError(describeError(reason)); });
    },term ? 250 : 0);
    return () => { current = false; clearTimeout(timer); };
  },[term,scope,cursor,state.revision,reload,empty,history,storage]);
  function step(next: string[]) {
    scroll.current?.scrollTo(0,0);
    setPage(undefined);
    setHistory(next);
  }
  function apply(item: DirectoryEntry) {
    request.start({username:item.username, nickname:item.nickname,
      previous:item.request?.outgoing ? item.request.verification : undefined,
      portrait:<Portrait item={item} scope={scope} text={term} />});
  }
  async function act(item: DirectoryEntry, action: Exclude<FriendAction,'request'> | 'message') {
    if (busy) return;
    setBusy(item.account_id);
    try {
      if (action === 'message') {
        const opened = await api.openConversation(item.username);
        const key = currentDeviceKey();
        if (opened.conversation && key) upsertConversation(await openConversation(key, opened.conversation));
        navigate('/messages/' + opened.conversation_id + '?from=friends');
      } else {
        const result = await friendAction(action,item.username);
        toast.success(result.status === 'accepted' ? '已成为好友'
          : action === 'cancel' ? '已撤销申请' : action === 'reject' ? '已拒绝申请' : '已删除好友');
        if (scope === 'requests') step([]);
        setReload(n => n+1);
      }
    } catch (reason) { toast.error('好友操作失败', reason); }
    finally { setRemoving(null); setBusy(''); }
  }
  // Preserve server priority and cursor order when a later group crosses the same calendar day.
  const groups: { title: string; items: DirectoryEntry[] }[] = [];
  for (const item of page?.items ?? []) {
    const initial = item.username[0]!.toUpperCase();
    const title = scope === 'requests' ? formatDayDivider(startOfDay(item.requested_at),now)
      : scope === 'people' ? '' : /[A-Z]/.test(initial) ? initial : '#';
    const last = groups.at(-1);
    if (last?.title === title) last.items.push(item);
    else groups.push({title,items:[item]});
  }
  function requestActions(item: DirectoryEntry) {
    if (item.relationship === 'pending_in') return <>
      <Button appearance="subtle" icon={<CheckmarkRegular/>} title="接受" aria-label="接受" disabled={!!busy} onClick={() => void act(item,'accept')} />
      <Button appearance="subtle" icon={<DismissRegular/>} title="拒绝" aria-label="拒绝" disabled={!!busy} onClick={() => void act(item,'reject')} />
    </>;
    const retry = item.relationship === 'pending_out' || item.request?.expired;
    return <>
      <Button appearance="subtle" icon={retry ? <ArrowClockwiseRegular/> : <SendRegular/>}
        title={retry ? '重新申请' : '发送申请'} aria-label={retry ? '重新申请' : '发送申请'} disabled={!!busy} onClick={() => apply(item)} />
      {item.relationship === 'pending_out' && <Button appearance="subtle" icon={<DismissRegular/>} title="撤销申请"
        aria-label="撤销申请" disabled={!!busy} onClick={() => void act(item,'cancel')} />}
    </>;
  }
  const presence = new Map(state.friends.map(friend => [friend.account_id, friend.presence]));
  return <>
    <SettingsBody bodyRef={scroll} className={styles.list} data-friends-list="">
      {empty ? <EmptyState title="查找用户" description="输入用户名或昵称" /> :
        error ? <ErrorState message={error} onRetry={() => { step([]); setReload(n => n+1); }} /> :
        !page ? <LoadingState label="正在加载" /> :
        !page.total ? <EmptyState title={term ? '没有匹配结果' : scope === 'requests' ? '暂无好友申请' : '暂无好友'}
          description={term ? '试试其他用户名或昵称' : '可以通过添加好友查找用户'} /> :
        groups.map(({title,items}) => <section className={scope === 'requests' ? styles.requestGroup : undefined} key={items[0]!.account_id}>
          {title && (scope === 'requests' ? <DayHeading muted>{title}</DayHeading> :
            <div className={styles.group} data-directory-group>{title}</div>)}
          {items.map(item => {
            const portrait = <Portrait key={item.tag} item={item} scope={scope} text={term} />;
            const names = <span className={styles.names}>
              <Text className={styles.name} weight="semibold">{item.username}</Text>
              {item.nickname && item.nickname !== item.username && <Text className={styles.nickname} size={200}>{item.nickname}</Text>}
            </span>;
            if (scope === 'requests') {
              return <div className={styles.application} key={item.account_id} data-friend={item.account_id}>
                <button type="button" className={styles.portrait} aria-label={'查看 '+item.username+' 的资料'}
                  onClick={event => show(item.username,event.currentTarget)}>{portrait}</button>
                <div className={styles.requestBody} data-request-body="">
                  <div className={styles.requestHead}>
                    <button type="button" className={styles.person} onClick={event => show(item.username,event.currentTarget)}>{names}</button>
                    <RequestStatus item={item} busy={!!busy}
                      choose={action => action === 'request' ? apply(item) : void act(item,action)} />
                  </div>
                  <Verification key={item.requested_at} item={item}/>
                </div>
              </div>;
            }
            return <div className={styles.row} key={item.account_id} data-friend={item.account_id}>
              <button type="button" className={styles.person} onClick={event => show(item.username,event.currentTarget)}>
                {portrait}
                <span className={styles.identity}>
                  {names}
                  {item.relationship === 'friend' ? <PresenceBadge presence={presence.get(item.account_id) ?? item.presence}/> :
                    <Text size={200}>{{pending_out:'已申请',pending_in:'等待你处理',self:'我',available:'可添加'}[item.relationship]}</Text>}
                </span>
              </button>
              <div className={styles.actions}>
                {item.relationship === 'friend' && <>
                  <Button appearance="subtle" disabled={!!busy} aria-label="发消息" title="发消息" icon={<ChatRegular/>}
                    onClick={() => void act(item,'message')} />
                  <AppMenu><MenuTrigger disableButtonEnhancement>
                    <Button appearance="subtle" aria-label="更多" title="更多" icon={<MoreHorizontalRegular/>} />
                  </MenuTrigger><MenuPopover><MenuList>
                    <MenuItem icon={<PersonRegular/>} onClick={() => show(item.username,
                      scroll.current!.querySelector<HTMLElement>('[data-friend="'+item.account_id+'"] button')!)}>查看资料</MenuItem>
                    <MenuItem className={styles.danger} icon={<DeleteRegular/>} onClick={() => setRemoving(item)}>删除好友</MenuItem>
                  </MenuList></MenuPopover></AppMenu>
                </>}
                {item.relationship !== 'friend' && item.relationship !== 'self' && requestActions(item)}
              </div>
            </div>;
          })}
        </section>)}
      {main && !!page?.total && !page.next && !history.length && <div className={styles.paging}>
        <Text size={200}>{page.total} 位联系人</Text>
      </div>}
      {page && (page.next || history.length>0) && <nav aria-label="翻页" className={styles.paging}>
        <Button appearance="subtle" icon={<ChevronLeftRegular/>} aria-label="上一页" disabled={!cursor} onClick={() => step(history.slice(0,-1))}/>
        <Text>第 {history.length+1} 页</Text><Text size={200}>共 {page.total} 人</Text>
        <Button appearance="subtle" icon={<ChevronRightRegular/>} aria-label="下一页" disabled={!page.next} onClick={() => step([...history,page.next!])}/>
      </nav>}
    </SettingsBody>
    {request.dialog}
    {card}
    <ConfirmDialog open={!!removing} options={{ title:'删除好友',message:'删除 '+removing?.username+' 后将无法继续发送消息，已有记录仍保留。',confirmLabel:'删除',danger:true,busy:!!busy }}
      onCancel={() => setRemoving(null)} onConfirm={() => { if (removing) void act(removing,'remove'); }} />
  </>;
}

export function directoryScope(path: string) {
  return path === '/friends/add' ? 'people' : path === '/friends/requests' ? 'requests'
    : path === '/friends/search' ? 'contacts' : undefined;
}

export function DirectorySearch({ scope, wide = false }: { scope: DirectoryScope; wide?: boolean }) {
  const styles = useStyles();
  const [closing,setClosing] = useState(false);
  const [query,setQuery] = useState(() => tabResume.read<string>('directory:query') ?? '');
  const origin = tabResume.read<string>('directory:origin') ?? '/friends';
  function close() {
    tabResume.drop('directory:query');
    tabResume.drop('directory:origin');
    navigate(origin,{replace:true,intent:'back'});
  }
  const content = <>
    <div className={styles.input}><SearchField value={query} change={value => {
      setQuery(value); tabResume.save('directory:query',value);
    }} focus={wide} label="用户名或昵称" onEscape={() => wide ? setClosing(true) : close()} /></div>
    <DirectoryList scope={scope} key={scope+query} query={query} />
  </>;
  const title = labels[scope];
  return wide ? <AppDialog open={!closing} onExited={close} onOpenChange={(_,data) => setClosing(!data.open)}>
    <DialogSurface className={styles.dialog} aria-label={title}>
      <DialogTitle className={styles.title}>{title}
        <Button appearance="subtle" icon={<DismissRegular/>} aria-label="关闭搜索" onClick={() => setClosing(true)}/>
      </DialogTitle>
      {content}
    </DialogSurface>
  </AppDialog> : <>
    <PageHeader title={title} ancestors={[{label: origin.startsWith('/messages') ? '消息' : '好友',to:origin}]}/>
    {content}
  </>;
}

export function FriendsPage({ path }: { path: string }) {
  const shell = useShellStyles();
  const styles = useStyles();
  const state = useStore(friendsStore);
  const scope = directoryScope(path);
  const incoming = incomingRequests(state);
  function open(name: string) {
    tabResume.drop('directory:query');
    tabResume.save('directory:origin','/friends');
    navigate('/friends/'+name);
  }
  if (scope) return <DirectorySearch scope={scope}/>;
  return <>
    <PageHeader title="好友" actions={<div className={shell.brandActions} data-friend-actions="">
      <Tooltip content="搜索好友" relationship="label">
        <Button appearance="subtle" icon={<SearchRegular/>} aria-label="搜索好友" onClick={() => open('search')} />
      </Tooltip>
      <span className={styles.shortcut}>
        <Tooltip content="好友申请" relationship="label">
          <Button appearance="subtle" icon={<MailRegular/>} aria-label="好友申请" onClick={() => open('requests')} />
        </Tooltip>
        <NavigationBadge position="shortcut" value={incoming} label={'收到的申请 '+incoming}/>
      </span>
      <Tooltip content="添加好友" relationship="label">
        <Button appearance="subtle" icon={<PersonAddRegular/>} aria-label="添加好友" onClick={() => open('add')} />
      </Tooltip>
    </div>}/>
    <DirectoryList scope="contacts" query="" main />
  </>;
}

function receiptFor({ id, version, setting }: ServiceNotice, value: NoticeState): ReceiptChoice {
  switch (setting) {
    case 'discovery': return { id, version, discovery: effectiveDiscovery(value) };
    case 'scopes': return { id, version, scopes: value.scopes };
    case 'heatmap': return { id, version, enabled: value.heatmap };
    default: return { id, version };
  }
}

export function ClctNotices() {
  const styles = useStyles();
  const options = useStore(friendsStore).summary?.options;
  const pending = options?.pending.length ? options : null;
  const { content, onExited } = useDialogContent(pending);
  const first = content?.pending[0];
  const privacy = first?.kind === 'privacy' && !!first.setting;
  const items = privacy && content ? content.pending.filter(item => item.kind === 'privacy' && item.setting) : first ? [first] : [];
  const settings = new Set(items.map(item => item.setting));
  const key = JSON.stringify([content?.revision, items.map(item => [item.id, item.version])]);
  const [draft, edit] = useState<{ key: string; changes: Partial<NoticeState> }>();
  const selected = draft?.key === key ? draft.changes : undefined;
  const value = content && { ...content, ...selected };
  function change(patch: Partial<NoticeState>) {
    edit(previous => ({ key, changes: { ...(previous?.key === key && previous.changes), ...patch } }));
  }
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();
  async function confirm() {
    if (!pending || !first || !value || busy) return;
    setBusy(true);
    try {
      const revision = pending.revision;
      await directory(privacy
        ? { action: 'acknowledgePrivacy', revision, items: items.map(item => receiptFor(item, value)) }
        : { action: 'acknowledge', revision, ...receiptFor(first, value) });
      refreshDirectory();
    } catch (reason) { toast.error('通知确认失败', reason); refreshDirectory(); }
    finally { setBusy(false); }
  }

  return <AppDialog open={!!pending} modalType="alert" onExited={onExited}>
    <DialogSurface><DialogBody>
      <DialogTitle>{privacy ? privacyUpdateTitle : first?.title}</DialogTitle>
      <DialogContent>
        <p className={styles.noticeText} data-notice-summary="" aria-live="polite">
          {items.map(item => {
            const preview = selected && item.setting && value && content
              ? privacySummary(item.setting, value, content) : item.description;
            const description = preview !== item.description ? '保存后，' + preview : preview;
            return (item.introduction ?? '') + description + (item.note ?? '');
          }).join('')}
        </p>
        {privacy && value && <div className={styles.noticeGroups}>
          <PrivacyGroups disabled={busy} change={change}
            discovery={settings.has('discovery') ? value : undefined}
            scopes={settings.has('scopes') ? value.scopes : undefined}
            heatmap={settings.has('heatmap') ? value.heatmap : undefined}/>
        </div>}
      </DialogContent>
      <DialogActions><Button appearance="primary" disabled={busy} onClick={() => void confirm()}>
        {privacy ? '确认设置' : '我已阅读'}
      </Button></DialogActions>
    </DialogBody></DialogSurface>
  </AppDialog>;
}
