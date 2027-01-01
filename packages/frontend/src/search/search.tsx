/*
 * 消息页搜索入口、分组结果与路由预览。导航只携带维度和会话身份，
 * 检索词只保留在当前登录会话的内存里。浏览记录不会推进已读游标。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Button, DialogSurface, DialogTitle, Input, MenuItem, MenuList, MenuPopover, MenuTrigger, PopoverSurface,
  Spinner, Text, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { AddRegular, ArrowRightRegular, ChevronRightRegular, DeleteRegular, DismissRegular, PersonAddRegular, SearchRegular } from '@fluentui/react-icons';
import { MAX_SEARCH_TEXT, type SearchCommand, type SearchHit, type SearchPeer, type SearchResult } from '@closechat/shared/protocol';
import { api, describeError } from '../api.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import { useAppToast } from '../feedback.tsx';
import { browserTimeZone } from '../format.ts';
import { PageTransition } from '../motion.tsx';
import type { SearchRoute } from '../route-path.ts';
import { currentPath, navigate, tabResume } from '../router.tsx';
import { currentDeviceKey, openConversation, searchCloud } from '../secure-projection.ts';
import { conversationsStore, sessionStore, upsertConversation, useStore } from '../stores.ts';
import { sharedChat } from '../session-channel.ts';
import { AppDialog, AppMenu, AppPopover } from '../surface-motion.tsx';
import { AvatarView, ErrorState, PageHeader } from '../ui.tsx';
import { desktopLayout } from '../ui-preferences/layout.ts';
import { Highlight, ReadOnlyMessage, TimelineDivider, useTimelineClock } from '../pages/message-list.tsx';
import { ImageViewer } from '../pages/chat-images.tsx';
import { buildDisplayRows } from '../pages/timeline-rows.ts';
import type { TimelineMessage } from '../pages/chat-timeline.ts';

const useStyles = makeStyles({
  entry: { display: 'flex', padding: '10px 12px', gap: '8px', alignItems: 'center', flexShrink: 0,
    '@container conversation-list (max-width: 170px)': { paddingInline: '6px', gap: '4px' },
    '@container conversation-list (max-width: 85px)': { flexDirection: 'column' } },
  field: { flex: '1 1 auto', minWidth: 0, width: '100%', backgroundColor: tokens.colorNeutralBackground3,
    '& input': { minWidth: 0 }, borderRadius: tokens.borderRadiusLarge },
  compact: { display: 'none', '@container conversation-list (max-width: 170px)': { display: 'inline-flex', flexGrow: 1 } },
  expanded: { minWidth: 0, flexGrow: 1, '@container conversation-list (max-width: 170px)': { display: 'none' } },
  pop: { width: 'min(370px, 100vw - 20px)', padding: '8px', maxHeight: 'min(640px, 72dvh)', overflowY: 'auto',
    borderRadius: tokens.borderRadiusXLarge, backgroundColor: tokens.colorNeutralBackground1 },
  compactField: { marginBottom: '6px' },
  heading: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px', minHeight: '36px',
    paddingInline: '8px', color: tokens.colorNeutralForeground2, flexShrink: 0 },
  separator: { borderTop: '1px solid ' + tokens.colorNeutralStroke2, marginTop: '6px', paddingTop: '6px' },
  item: { display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 },
  peer: { width: '100%', display: 'flex', alignItems: 'center', gap: '12px', textAlign: 'start',
    padding: '9px 10px', backgroundColor: 'transparent', border: 'none', color: 'inherit',
    borderRadius: tokens.borderRadiusLarge, cursor: 'pointer', minWidth: 0,
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' },
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } },
    ':active': { backgroundColor: tokens.colorNeutralBackground2Pressed } },
  lookup: { boxSizing: 'border-box', minHeight: '38px', gap: tokens.spacingHorizontalM,
    '& > svg': { flexShrink: 0, fontSize: '20px', color: tokens.colorNeutralForeground2 } },
  recentIcon: { boxSizing: 'border-box', width: '40px', height: '24px', paddingInline: '8px' },
  query: { color: tokens.colorBrandForegroundLink },
  selected: { backgroundColor: tokens.colorNeutralBackground3Selected },
  details: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px' },
  line: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  muted: { color: tokens.colorNeutralForeground3 },
  notice: { display: 'flex', justifyContent: 'center', gap: '8px', color: tokens.colorNeutralForeground3, padding: '18px 8px' },
  dialog: { width: 'min(920px, 92vw)', maxWidth: '92vw', height: 'min(760px, 84dvh)', minHeight: 0, padding: '16px',
    display: 'flex', flexDirection: 'column', gap: '12px', overflow: 'hidden' },
  title: { position: 'relative', textAlign: 'center', fontSize: tokens.fontSizeBase400, lineHeight: '32px' },
  close: { position: 'absolute', right: 0, top: 0 },
  mobile: { position: 'absolute', inset: 0, zIndex: 14, display: 'flex', flexDirection: 'column',
    backgroundColor: tokens.colorNeutralBackground1, minWidth: 0, minHeight: 0 },
  mobileInput: { padding: '10px 12px' },
  split: { display: 'grid', gridTemplateColumns: 'minmax(220px, 34%) minmax(0, 1fr)', minHeight: 0, flexGrow: 1 },
  single: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1 },
  list: { overflowY: 'auto', minHeight: 0, minWidth: 0, paddingInline: '6px', flex: '1 1 auto' },
  preview: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, flexGrow: 1,
    '@media (min-width: 768px)': { borderLeft: '1px solid ' + tokens.colorNeutralStroke2 } },
  scroll: { overflowY: 'auto', position: 'relative', flexGrow: 1, minHeight: 0, padding: '0 14px 14px' },
  clock: { position: 'sticky', top: '12px', height: 0, zIndex: 2, display: 'flex', justifyContent: 'center', alignItems: 'start',
    pointerEvents: 'none' },
  pill: { fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3, padding: '2px 8px',
    backgroundColor: tokens.colorNeutralBackground2, borderRadius: tokens.borderRadiusCircular },
  hit: { display: 'flex', flexDirection: 'column', gap: '6px', paddingBlock: '8px', cursor: 'pointer',
    borderRadius: tokens.borderRadiusMedium,
    '& button, & a': { pointerEvents: 'none' },
    '& [data-media-preview] button': { pointerEvents: 'auto' },
    '& .closechat-message-stamp': { opacity: 1, visibility: 'visible' },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1 },
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } } },
  snapshot: { marginInline: '18px', paddingInline: '10px', borderLeft: '2px solid ' + tokens.colorBrandStroke1,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
});

type Scope = Extract<SearchCommand, { action: 'query' }>['scope'];
type Page = { data?: SearchResult; error?: string; loading?: boolean };

function useResults(enabled: boolean, text: string, scope: Scope, conversation?: string) {
  const [page, setPage] = useState<Page>({});
  const [rev, setRev] = useState(0);
  const task = useRef<AbortController>();
  useEffect(() => {
    const invalidate = () => {
      task.current?.abort();
      setPage({});
      setRev(n => n + 1);
    };
    window.addEventListener('closechat:invalidate', invalidate);
    // Anchored system rows can invalidate even a quote whose target is outside the result page.
    const stop = enabled && scope === 'hits' && conversation ? sharedChat.subscribe(frame => {
      const rows = frame.type === 'message.new' ? [frame.message] : frame.type === 'message.batch' ? frame.messages : [];
      if (rows.some(row => row.conversation_id === conversation && row.anchor_seq !== undefined)) invalidate();
    }) : undefined;
    return () => { stop?.(); window.removeEventListener('closechat:invalidate', invalidate); };
  }, [enabled, scope, conversation]);
  const term = text.trim();
  async function request(previous?: SearchResult) {
    task.current?.abort();
    const controller = new AbortController();
    task.current = controller;
    const signal = controller.signal;
    setPage({ loading: true, ...(previous ? { data: previous } : {}) });
    const command: SearchCommand = term ? { action: 'query', scope, text: term,
      ...(previous?.next ? { cursor: previous.next } : {}), ...(conversation ? { conversation } : {}) } : { action: 'recent' };
    try {
      let data;
      do {
        signal.throwIfAborted();
        data = await searchCloud(command, signal);
        signal.throwIfAborted();
        if (data.indexing) {
          setPage({ loading: true, data });
          await new Promise(resolve => window.setTimeout(resolve, 400));
        }
      } while (data.indexing);
      if (signal.aborted) return;
      if (previous) {
        if (scope === 'hits') data.hits = [...data.hits, ...previous.hits];
        if (scope === 'contacts' || scope === 'records') {
          const rows = new Map([...previous[scope], ...data[scope]].map(row => [row.id, row]));
          data[scope] = [...rows.values()];
        }
      }
      setPage({ data });
    } catch (error) {
      if (!signal.aborted) setPage({ error: describeError(error), ...(previous ? { data: previous } : {}) });
    }
  }
  useLayoutEffect(() => {
    setPage({ loading: enabled });
    if (!enabled) return;
    const timer = window.setTimeout(() => void request(), term && scope !== 'hits' ? 300 : 0);
    return () => { window.clearTimeout(timer); task.current?.abort(); };
  }, [enabled, term, scope, conversation, rev]);
  return { ...page, more: () => void request(page.data), refresh: () => setRev(n => n + 1) };
}

function PageStatus({ page, empty, older = false }: { page: ReturnType<typeof useResults>; empty: string; older?: boolean }) {
  const styles = useStyles();
  if (page.error) return <ErrorState message={page.error} onRetry={page.data ? page.more : page.refresh} />;
  if (page.loading) return <div className={styles.notice}><Spinner size="tiny" label={page.data?.indexing ? '正在整理历史消息' : '正在搜索'} /></div>;
  if (page.data?.next) return <div className={styles.notice}><Button size="small" onClick={page.more}>{older ? '加载更早的结果' : '加载更多'}</Button></div>;
  return empty && page.data ? <div className={styles.notice} role="status">{empty}</div> : null;
}

function Results({ peers, records, active, choose, remove }: {
  peers: SearchPeer[]; records: boolean; active?: string | undefined;
  choose: (id: string) => void; remove?: (id: string) => void;
}) {
  const styles = useStyles();
  const conversations = useStore(conversationsStore).conversations;
  return <>{peers.map(peer => {
    const avatar = conversations.find(row => row.conversation_id === peer.id)?.peer_avatar;
    return <div key={peer.id} className={styles.item}>
      <button type="button" className={mergeClasses(styles.peer, active === peer.id && styles.selected)}
        aria-current={active === peer.id || undefined} data-search-peer={peer.id} onClick={() => choose(peer.id)}>
        <AvatarView name={peer.username} src={avatar ?? null} size={40} />
        <span className={styles.details}>
          <Text weight="semibold" className={styles.line}><Highlight text={peer.username} ranges={peer.usernameRanges} /></Text>
          {records ? <Text size={200} className={styles.muted}>{peer.count} 条相关聊天记录</Text>
            : peer.nickname !== peer.username ? <Text size={200} className={mergeClasses(styles.line, styles.muted)}>
              <Highlight text={peer.nickname} ranges={peer.nicknameRanges} /></Text> : null}
        </span>
      </button>
      {remove ? <Button appearance="subtle" icon={<DismissRegular />} aria-label={'移除 ' + peer.username} onClick={() => remove(peer.id)} /> : null}
    </div>;
  })}</>;
}

function useOpenChat() {
  const toast = useAppToast();
  const pending = useRef(false);
  return async (conversation: string, seq?: number) => {
    if (pending.current) return;
    const key = currentDeviceKey(), origin = currentPath();
    if (!key) return;
    pending.current = true;
    try {
      if (!conversationsStore.get().conversations.some(c => c.conversation_id === conversation)) {
        const page = await api.history(conversation, { limit: 1 });
        const state = await openConversation(key, page.conversation);
        if (key !== currentDeviceKey() || origin !== currentPath()) return;
        upsertConversation(state);
      }
      await searchCloud({ action: 'remember', conversation }).catch(error => toast.error('最近搜索保存失败', error));
      if (key === currentDeviceKey() && origin === currentPath()) {
        navigate('/messages/' + conversation + (seq ? '?from=search&seq=' + seq : ''));
      }
    } catch (error) { toast.error('无法打开会话', error); }
    finally { pending.current = false; }
  };
}

export function SearchField({ value, change, label, focus = false, onFocus, onEscape, onEnter }: {
  value: string; change: (value: string) => void; label: string; focus?: boolean;
  onFocus?: () => void; onEscape?: () => void; onEnter?: () => void;
}) {
  const styles = useStyles();
  const field = useRef<HTMLInputElement | null>(null);
  const composing = useRef(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => { if (!composing.current) setDraft(value); }, [value]);
  return <Input className={styles.field} appearance="filled-darker" contentBefore={<SearchRegular />} value={draft}
    ref={(input: HTMLInputElement | null) => { field.current = input; }} aria-label={label} placeholder="搜索" autoComplete="off" maxLength={MAX_SEARCH_TEXT} autoFocus={focus}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={event => { composing.current = false; change(event.currentTarget.value); }}
    onChange={(_, data) => { setDraft(data.value); if (!composing.current) change(data.value); }}
    onFocus={onFocus} onClick={onFocus}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') onEscape?.();
      if (event.key === 'Enter' && value.trim()) onEnter?.();
    }}
    contentAfter={value ? <Button appearance="transparent" size="small" icon={<DismissRegular />} aria-label="清除关键词"
      onClick={() => { change(''); field.current?.focus(); }} /> : null} />;
}

export function SearchBox({ active }: { active: boolean }) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [compact, setCompact] = useState(false);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toast = useAppToast();
  useEffect(() => {
    if (active) { setOpen(false); setText(''); }
  }, [active]);
  const page = useResults(open && !active, text, 'all');
  const recent = !text.trim();
  const { contacts = [], records = [] } = page.data ?? {};
  const chat = useOpenChat();
  function addFriend(query = '') {
    setOpen(false);
    if (query) tabResume.save('directory:query', query);
    else tabResume.drop('directory:query');
    // On phones Back must reach the Friends tab before returning to Messages.
    if (!matchMedia(desktopLayout).matches) navigate('/friends', { intent: 'tab' });
    tabResume.save('directory:origin', currentPath());
    navigate('/friends/add');
  }
  function expand(scope: SearchRoute['scope'], id?: string) {
    tabResume.save('search:text', text);
    tabResume.save('search:origin', currentPath().split('?')[0]);
    setOpen(false);
    navigate('/messages/search/' + scope + (id ? '/' + id : ''));
    if (id) void searchCloud({ action: 'remember', conversation: id }).catch(error => toast.error('最近搜索保存失败', error));
  }
  async function forget(id?: string) {
    if (busy) return;
    setBusy(true);
    try {
      await searchCloud(id ? { action: 'forget', conversation: id } : { action: 'clear' });
      page.refresh();
    } catch (error) { toast.error('移除最近搜索失败', error); }
    finally { setBusy(false); }
  }
  return <div className={styles.entry} ref={root} data-search-box>
    <div className={styles.expanded}>
      <SearchField label="搜索联系人和聊天记录" value={text} change={v => { setText(v); setOpen(true); }}
        onFocus={() => {
          if (!root.current?.hasAttribute('data-restoring')) { setCompact(false); setOpen(true); }
        }} onEscape={() => setOpen(false)} onEnter={() => expand('records')} />
    </div>
    <Button className={styles.compact} icon={<SearchRegular />} aria-label="打开搜索" onClick={() => { setCompact(true); setOpen(true); }} />
    <AppPopover open={open && !active} unstable_disableAutoFocus={!compact}
      positioning={{ target: root.current, position: 'below', align: 'start', offset: -4 }}
      onOpenChange={(event, data) => {
        if (!data.open && event.target instanceof Node && root.current?.contains(event.target)) return;
        setOpen(data.open);
      }}>
      <PopoverSurface className={styles.pop} aria-label="搜索结果" data-search-results>
        {compact ? <div className={styles.compactField}><SearchField label="搜索联系人和聊天记录" value={text} change={setText}
          focus onEscape={() => setOpen(false)} onEnter={() => expand('records')} /></div> : null}
        {recent ? <div className={styles.heading}>最近搜索
          {contacts.length ? <Button appearance="subtle" size="small" icon={<DeleteRegular />} disabled={busy}
            aria-label="清空最近搜索" onClick={() => void forget()} /> : null}
        </div> : null}
        {(['contacts', 'records'] as const).map(scope => {
          const peers = scope === 'contacts' ? contacts : records;
          if (!peers.length) return null;
          const title = scope === 'contacts' ? '联系人' : '聊天记录';
          return <section key={scope} data-search-section={scope}
            className={scope === 'records' && contacts.length ? styles.separator : undefined}>
            {!recent ? <div className={styles.heading}>{title}
              <Button icon={<ChevronRightRegular />} iconPosition="after" appearance="subtle" size="small"
                aria-label={'更多' + title} onClick={() => expand(scope)}>更多</Button>
            </div> : null}
            <Results peers={peers} records={scope === 'records'} choose={id => {
              if (scope === 'records') expand(scope, id);
              else { setOpen(false); void chat(id); }
            }} {...(recent ? { remove: (id: string) => void forget(id) } : {})} />
          </section>;
        })}
        <PageStatus page={page} empty={contacts.length || records.length ? '' : recent ? '暂无最近搜索' : '没有匹配结果，试试更短的关键词'} />
        <section data-search-section="people" className={styles.separator} aria-label={recent ? '综合搜索' : '搜索用户'}>
          {!recent && <div className={styles.heading}>搜索用户</div>}
          <button type="button" className={mergeClasses(styles.peer, styles.lookup)}
            aria-label={recent ? '进入综合搜索' : '搜索用户 ' + text.trim()} onClick={() => addFriend(text)}>
            <SearchRegular className={mergeClasses(recent && styles.recentIcon)} aria-hidden="true" />
            {recent ? (
              <span className={styles.details}>
                <Text weight="semibold">进入综合搜索</Text>
                <Text size={200} className={styles.muted}>按用户名或昵称查找</Text>
              </span>
            ) : (
              <Text dir="auto" className={mergeClasses(styles.line, styles.query)}>{text.trim()}</Text>
            )}
          </button>
        </section>
      </PopoverSurface>
    </AppPopover>
    <AppMenu>
      <MenuTrigger disableButtonEnhancement>
        <Button icon={<AddRegular />} aria-label="添加" title="添加" onClick={() => setOpen(false)} />
      </MenuTrigger>
      <MenuPopover><MenuList><MenuItem icon={<PersonAddRegular />} onClick={() => addFriend()}>添加好友</MenuItem></MenuList></MenuPopover>
    </AppMenu>
  </div>;
}
function Records({ id, text }: { id: string; text: string }) {
  const styles = useStyles();
  const now = useCalendarClock();
  const chat = useOpenChat();
  const page = useResults(!!text.trim(), text, 'hits', id);
  const peer = page.data?.records[0];
  const container = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<{ id: string; open: boolean }>();
  const session = useStore(sessionStore);
  useLayoutEffect(() => { if (!page.data) setViewer(undefined); }, [page.data]);
  const conversation = useStore(conversationsStore).conversations.find(row => row.conversation_id === id);
  const rows = useMemo(() => {
    const messages = (page.data?.hits ?? []).map((hit): TimelineMessage => ({
      ...hit.content, key: id + ':' + hit.seq, seq: hit.seq, own: hit.sender === session.identity?.account_id,
      from: hit.sender, at: hit.at, status: 'sent',
    }));
    return buildDisplayRows(messages, { timeZone: browserTimeZone() });
  }, [page.data, id, session.identity?.account_id]);
  const floating = useTimelineClock(container, rows, now);
  const hits = new Map<number, SearchHit>(page.data?.hits.map(hit => [hit.seq, hit]));
  const previous = useRef<{ height: number; id: string }>();
  useLayoutEffect(() => {
    const el = container.current;
    const last = previous.current;
    if (!el || !rows.length) return;
    const key = id + ':' + text;
    if (last?.id === key) el.scrollTop += el.scrollHeight - last.height;
    else el.scrollTop = el.scrollHeight;
    previous.current = { id: key, height: el.scrollHeight };
  }, [id, text, rows]);
  return <>
  <section className={styles.preview} aria-label="聊天记录预览">
    <div className={styles.heading}>
      <Text className={styles.line}>{peer ? peer.username + '，共 ' + peer.count + ' 条记录' : '聊天记录'}</Text>
      <Button appearance="subtle" size="small" icon={<ArrowRightRegular />} iconPosition="after"
        disabled={!peer} onClick={() => void chat(id)}>进入聊天</Button>
    </div>
    <div className={styles.scroll} ref={container} data-search-timeline>
      <div className={styles.clock} aria-hidden="true"><span ref={floating} className={styles.pill} hidden data-floating-time /></div>
      <PageStatus page={page} older empty={rows.length ? '' : '此会话中没有匹配的消息'} />
      {rows.map(row => {
        if (row.kind === 'divider') return <TimelineDivider key={row.key} separator={row.separator} at={row.at} now={now} />;
        if (row.kind !== 'message') return null;
        const msg = row.message, hit = hits.get(msg.seq)!;
        const sender = msg.own ? session.profile?.username : peer?.username;
        const snapshot = hit.snapshot;
        return <div className={styles.hit} role="button" key={row.key} tabIndex={0} data-search-hit={msg.seq}
          onClickCapture={e => {
            if (e.target instanceof Element && e.target.closest('[data-media-preview] button')) return;
            e.preventDefault(); e.stopPropagation(); void chat(id, msg.seq);
          }}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void chat(id, msg.seq); }
          }}>
          <ReadOnlyMessage message={msg} now={now} senderName={sender ?? ''} ranges={snapshot ? [] : hit.ranges}
            replyName={(msg.reply_to?.sender_account_id === session.identity?.account_id ? session.profile?.username : peer?.username) ?? ''}
            avatar={msg.own ? session.profile?.avatar ?? null : conversation?.peer_avatar ?? null}
            onOpenImage={imageId => setViewer({ id: imageId, open: true })} />
          {snapshot ? <div className={styles.snapshot}>
            <Text size={200} className={styles.muted}>第 {snapshot.path.map(n => n + 1).join(' / ')} 条　{snapshot.name}
              {snapshot.matches > 1 ? '，共 ' + snapshot.matches + ' 条匹配' : ''}</Text>
            <div><Highlight text={snapshot.text} ranges={hit.ranges} /></div>
          </div> : null}
        </div>;
      })}
    </div>
  </section>;
  {viewer ? <ImageViewer key={viewer.id} id={viewer.id} open={viewer.open}
    onClose={() => setViewer({ ...viewer, open: false })} onExited={() => setViewer(undefined)} /> : null}
  </>;
}

export function SearchWorkspace({ route }: { route: SearchRoute }) {
  const styles = useStyles();
  const toast = useAppToast();
  const [text, setText] = useState(() => tabResume.read<string>('search:text') ?? '');
  const [wide, setWide] = useState(() => matchMedia(desktopLayout).matches);
  const [closing, setClosing] = useState(false);
  const records = route.scope === 'records';
  const title = records ? '聊天记录' : '联系人';
  const origin = tabResume.read<string>('search:origin') ?? '/messages';
  const mobile = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = mobile.current;
    if (!node?.parentElement || wide) return;
    const behind = Array.from(node.parentElement.children).filter((el): el is HTMLElement =>
      el !== node && el instanceof HTMLElement && !el.inert);
    for (const el of behind) el.inert = true;
    return () => { for (const el of behind) el.inert = false; };
  }, [wide]);
  const mobileDetail = !wide && !!route.conversation;
  const page = useResults(!mobileDetail && !!text.trim(), text, route.scope);
  const peers = page.data?.[route.scope] ?? [];
  const active = route.conversation ?? (wide && records ? peers[0]?.id : undefined);
  const chat = useOpenChat();
  useEffect(() => {
    const media = matchMedia(desktopLayout);
    function update() { setWide(media.matches); }
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  function change(next: string) {
    setText(next);
    tabResume.save('search:text', next);
    if (route.conversation) navigate('/messages/search/records', { replace: true });
  }
  function select(id: string) {
    if (!records) { void chat(id); return; }
    navigate('/messages/search/records/' + id, { replace: wide && !!route.conversation });
    void searchCloud({ action: 'remember', conversation: id }).catch(error => toast.error('最近搜索保存失败', error));
  }
  function close() {
    navigate(origin, { replace: true, intent: 'back' });
    requestAnimationFrame(() => {
      const box = document.querySelector('[data-search-box]');
      const trigger = Array.from(box?.querySelectorAll<HTMLElement>('input,button') ?? []).find(el => el.offsetWidth);
      box?.setAttribute('data-restoring', '');
      trigger?.focus({ preventScroll: true });
      box?.removeAttribute('data-restoring');
    });
  }
  const field = <SearchField label={'搜索' + title} value={text} change={change} focus={wide} />;
  const content = <div className={wide && records ? styles.split : styles.single}>
    {!mobileDetail ? <div className={styles.list} data-search-list>
      <Results peers={peers} records={records} active={active} choose={select} />
      {!text.trim() ? <div className={styles.notice}>输入关键词搜索{title}</div> :
        <PageStatus page={page} empty={peers.length ? '' : '没有匹配结果，试试更短的关键词'} />}
    </div> : null}
    {active && text.trim() ? <Records key={active} id={active} text={text} /> : null}
  </div>;
  if (wide) return <AppDialog open={!closing} onOpenChange={(_, data) => setClosing(!data.open)} onExited={close}>
    <DialogSurface className={styles.dialog} aria-label={title}>
      <DialogTitle className={styles.title}>{title}
        <Button className={styles.close} appearance="subtle" icon={<DismissRegular />} aria-label="关闭搜索" onClick={() => setClosing(true)} />
      </DialogTitle>
      <div data-search-input>{field}</div>
      {content}
    </DialogSurface>
  </AppDialog>;
  return <div ref={mobile} className={styles.mobile} data-search-page>
    <PageTransition path={route.conversation ?? route.scope}>
      <PageHeader title={mobileDetail ? '记录预览' : title}
        ancestors={[{ label: '消息', to: origin }, ...(mobileDetail ? [{ label: title, to: '/messages/search/records' }] : [])]} />
      <div className={styles.mobileInput}>{field}</div>
      {content}
    </PageTransition>
  </div>;
}
