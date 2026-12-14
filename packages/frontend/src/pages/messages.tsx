/*
 * Message list and conversation view. The list and the friend list use different
 * stores, different routes and different components. Connection state is shown only in
 * this list header; the chat header answers "is the peer reachable", not "is my socket up".
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Badge, Button, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { api, describeError, type Conversation } from '../api.ts';
import { conversationsStore, sessionStore, useStore } from '../stores.ts';
import { socketStore } from '../socket.ts';
import { useSocket } from '../socket-context.tsx';
import { ProfileDialog } from './profile.tsx';
import { navigate, tabResume } from '../router.tsx';
import { formatListTime } from '../format.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import { AvatarView, EmptyState, ErrorState, LoadingState, PageHeader, usePaneResize } from '../ui.tsx';
import { ChatPane } from './chat-pane.tsx';
import { currentDeviceKey, openConversations } from '../secure-projection.ts';
import { listWidthBounds, useLayoutPreference } from '../ui-preferences/layout.ts';

const chatMinPx = 260;

const useStyles = makeStyles({
  root: {
    display: 'grid', gridTemplateColumns: 'clamp(' + listWidthBounds.min + 'px, var(--list-width), calc(100% - ' + chatMinPx + 'px)) minmax(0, 1fr)', height: '100%', minHeight: 0,
    '@media (max-width: 767px)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
  listSplit: { position: 'absolute', insetBlock: 0, insetInlineEnd: '-5px', width: '9px', zIndex: 2, cursor: 'ew-resize', touchAction: 'none',
    ':focus-visible': { outline: '1px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' },
    '@media (max-width: 767px)': { display: 'none' } },
  listPane: {
    position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, containerType: 'inline-size', containerName: 'conversation-list',
    borderRight: '1px solid ' + tokens.colorNeutralStroke2,
  },
  chatPane: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, backgroundColor: tokens.colorNeutralBackground1 },
  // 窄屏时同一个 /messages/:id 直接把聊天面板铺满视口：不新增路由，也不改外壳几何。
  chatPaneFullscreen: { '@media (max-width: 767px)': { position: 'fixed', inset: 0, zIndex: 12 } },
  hiddenNarrow: { '@media (max-width: 767px)': { display: 'none' } },
  listHeader: { '@container conversation-list (max-width: 160px)': { '& > header': { paddingInline: '6px', gap: '2px', flexWrap: 'wrap' } } },
  listBody: { flexGrow: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0 },
  row: {
    position: 'relative',
    display: 'flex', alignItems: 'center', gap: '10px', width: '100%', textAlign: 'left',
    padding: '10px 14px', border: 'none', borderBottom: '1px solid ' + tokens.colorNeutralStroke3,
    background: 'transparent', color: 'inherit', cursor: 'pointer', minWidth: 0,
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
    // 窄轨道里改成头像在上、昵称在下；角标固定在右上角，不再被挤出可视区。
    '@container conversation-list (max-width: 160px)': { flexDirection: 'column', alignItems: 'center', padding: '10px 3px 6px', gap: '4px', boxSizing: 'border-box' },
  },
  rowActive: { backgroundColor: tokens.colorNeutralBackground1Selected },
  rowAvatar: { border: 'none', background: 'none', padding: 0, display: 'flex', flexShrink: 0, cursor: 'pointer', borderRadius: tokens.borderRadiusCircular },
  rowMain: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: '2px' },
  rowTitle: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 },
  compactHidden: { '@container conversation-list (max-width: 160px)': { display: 'none' } },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  rowMeta: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px', flexShrink: 0 },
  rowMetaNarrow: { '@container conversation-list (max-width: 160px)': { position: 'absolute', top: '3px', insetInlineEnd: '3px', gap: 0 } },
  rowMainNarrow: { '@container conversation-list (max-width: 160px)': { alignItems: 'center', width: '100%' } },
  rowTitleNarrow: { '@container conversation-list (max-width: 160px)': { justifyContent: 'center', width: '100%' } },
});

function ConnectionStatus() {
  const socket = useSocket();
  const status = useStore(socketStore);
  if (status.state === 'ready') return null;
  if (status.state === 'closed') {
    return <Button size="small" appearance="secondary" onClick={() => socket.reconnectNow()}>已断开，点击重连</Button>;
  }
  return <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>连接中</Text>;
}

function summaryOf(conversation: Conversation, accountId: string): string {
  const last = conversation.last_message;
  if (!last) return conversation.is_friend ? '还没有消息' : '非好友，历史保留';
  const prefix = last.sender_account_id === accountId ? '我：' : '';
  return prefix + last.text.replace(/\s+/g, ' ');
}

export function MessagesPage({ conversationId }: { conversationId?: string }) {
  const styles = useStyles();
  const now = useCalendarClock();
  const root = useRef<HTMLDivElement>(null);
  const listPane = useRef<HTMLElement>(null);
  const [width, saveWidth] = useLayoutPreference('listWidth');
  const split = usePaneResize(width, saveWidth, () => ({ value: listPane.current?.getBoundingClientRect().width ?? width, unitsPerPixel: 1 }), next => {
    const maximum = Math.min(listWidthBounds.max, (root.current?.clientWidth ?? width + chatMinPx) - chatMinPx);
    return Math.max(listWidthBounds.min, Math.min(maximum, next));
  }, 'x', 12);
  const state = useStore(conversationsStore);
  const accountId = sessionStore.get().identity?.account_id ?? '';
  const listBody = useRef<HTMLDivElement>(null);
  const listKey = `messages:list:${accountId}`;
  useLayoutEffect(() => {
    const body = listBody.current;
    if (!body) return;
    const restore = () => {
      if (!body.clientHeight || !body.querySelector('[data-conversation]')) return;
      const saved = tabResume.read<{ id: string; offset: number; top: number }>(listKey);
      if (!saved) return;
      const row = body.querySelector<HTMLElement>(`[data-conversation="${CSS.escape(saved.id)}"]`);
      body.scrollTop = row ? body.scrollTop + row.getBoundingClientRect().top - body.getBoundingClientRect().top - saved.offset : saved.top;
      tabResume.drop(listKey);
    };
    restore();
    const observer = new ResizeObserver(restore);
    observer.observe(body);
    return () => {
      observer.disconnect();
      if (!body.clientHeight || !sessionStore.get().identity) return;
      const top = body.getBoundingClientRect().top;
      const row = Array.from(body.querySelectorAll<HTMLElement>('[data-conversation]')).find(node => node.getBoundingClientRect().bottom > top);
      if (row) tabResume.save(listKey, { id: row.dataset.conversation!, offset: row.getBoundingClientRect().top - top, top: body.scrollTop });
    };
  }, [listKey, state.phase]);


  const load = useCallback(async () => {
    const current = conversationsStore.get();
    if (current.phase === 'loading') return;
    conversationsStore.set({ ...current, phase: 'loading', error: '' });
    try {
      const result = await api.conversations();
      const key = currentDeviceKey();
      if (conversationsStore.get().phase === 'loading' && key) {
        conversationsStore.set({ phase: 'ready', conversations: await openConversations(key, result.conversations), error: '' });
      }
    } catch (error) {
      const latest = conversationsStore.get();
      if (latest.phase === 'loading') conversationsStore.set({ ...latest, phase: 'error', error: describeError(error) });
    }
  }, []);

  useEffect(() => { if (state.phase === 'idle') void load(); }, [load, state.phase]);

  const active = conversationId ? state.conversations.find(entry => entry.conversation_id === conversationId) ?? null : null;
  const [listProfile, setListProfile] = useState<string | null>(null);

  return (
    <div ref={root} className={styles.root} style={{ '--list-width': split.value + 'px' } as CSSProperties}>
      {listProfile ? <ProfileDialog key={listProfile} username={listProfile} onClose={() => setListProfile(null)} /> : null}
      <section ref={listPane} aria-label="会话列表" className={mergeClasses(styles.listPane, conversationId ? styles.hiddenNarrow : '')}>
        <div className={styles.listHeader}><PageHeader title="消息" actions={<ConnectionStatus />} /></div>
        <div ref={listBody} className={styles.listBody}>
          {state.phase === 'loading' || state.phase === 'idle' ? <LoadingState label="正在加载会话" /> : null}
          {state.phase === 'error' ? <ErrorState message={state.error || '会话列表加载失败'} onRetry={() => void load()} /> : null}
          {state.phase === 'ready' && state.conversations.length === 0
            ? <EmptyState title="暂无消息" description="在好友列表中选择联系人即可开始聊天" /> : null}
          {state.conversations.map(conversation => (
            <div data-conversation={conversation.conversation_id} key={conversation.conversation_id} role="button" tabIndex={0}
              className={mergeClasses(styles.row, conversation.conversation_id === conversationId ? styles.rowActive : '')}
              aria-label={conversation.peer_username} aria-current={conversation.conversation_id === conversationId ? 'true' : undefined}
              onClick={() => navigate('/messages/' + conversation.conversation_id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); navigate('/messages/' + conversation.conversation_id); }
              }}>
              <button type="button" className={styles.rowAvatar} aria-label={'查看 ' + conversation.peer_username + ' 的资料'}
                onClick={(event) => { event.stopPropagation(); setListProfile(conversation.peer_username); }}>
                <AvatarView name={conversation.peer_nickname || conversation.peer_username} src={conversation.peer_avatar} size={40} />
              </button>
              <span className={mergeClasses(styles.rowMain, styles.rowMainNarrow)}>
                <span className={mergeClasses(styles.rowTitle, styles.rowTitleNarrow)}>
                  <Text weight="semibold" className={styles.ellipsis}>{conversation.peer_username}</Text>
                  {conversation.is_friend ? null : <Badge size="small" className={styles.compactHidden} appearance="outline" color="warning">非好友</Badge>}
                </span>
                <Text size={200} className={mergeClasses(styles.ellipsis, styles.compactHidden)} style={{ color: tokens.colorNeutralForeground3 }}>
                  {summaryOf(conversation, accountId)}
                </Text>
              </span>
              <span className={mergeClasses(styles.rowMeta, styles.rowMetaNarrow)}>
                <Text size={100} className={styles.compactHidden} style={{ color: tokens.colorNeutralForeground3 }}>{formatListTime(conversation.last_message_at, now)}</Text>
                {conversation.unread > 0 ? <Badge size="small" appearance="filled" data-unread={conversation.unread} aria-label={'未读 ' + conversation.unread}>
                  {conversation.unread > 99 ? '99+' : conversation.unread}
                </Badge> : null}
              </span>
            </div>
          ))}
        </div>
        <div className={styles.listSplit} role="separator" aria-label="调整会话列表宽度" aria-orientation="vertical" tabIndex={0}
          aria-valuemin={listWidthBounds.min} aria-valuemax={listWidthBounds.max} aria-valuenow={Math.round(split.value)} {...split.handle} />
      </section>
      <section className={mergeClasses(styles.chatPane, conversationId ? '' : styles.hiddenNarrow, conversationId ? styles.chatPaneFullscreen : '')}>
        {active
          ? <ChatPane key={active.conversation_id} conversation={active} />
          : (
            <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'center' }}>
              <EmptyState title="选择一个会话" description="消息与好友是两个独立列表，未读与在线状态各自更新" />
            </div>
          )}
      </section>
    </div>
  );
}
