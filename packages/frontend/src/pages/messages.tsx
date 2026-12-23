/*
 * Message list and conversation view. The list and the friend list use different
 * stores, different routes and different components. Connection state is shown only in
 * this list header; the chat header answers "is the peer reachable", not "is my socket up".
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Button, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { api, describeError, type Conversation } from '../api.ts';
import { conversationsStore, sessionStore, mergeConversationPage, useStore } from '../stores.ts';
import { socketStore } from '../socket.ts';
import { useSocket } from '../socket-context.tsx';
import { ProfileDialog } from './profile.tsx';
import { navigate, tabResume } from '../router.tsx';
import { useCalendarClock } from '../calendar-clock.ts';
import { EmptyState, ErrorState, LoadingState, PageHeader, usePaneResize } from '../ui.tsx';
import { SearchBox, SearchWorkspace } from '../search/search.tsx';
import type { SearchRoute } from '../route-path.ts';
import { ChatPane } from './chat-pane.tsx';
import { ForwardRecordPane } from './forward-record.tsx';
import { ConversationRow } from './conversation-list.tsx';
import { currentDeviceKey, openConversations } from '../secure-projection.ts';
import { listWidthBounds, useLayoutPreference } from '../ui-preferences/layout.ts';

const chatMinPx = 260;

const useStyles = makeStyles({
  root: {
    position: 'relative', display: 'grid', gridTemplateColumns: 'clamp(' + listWidthBounds.min + 'px, var(--list-width), calc(100% - ' + chatMinPx + 'px)) minmax(0, 1fr)', height: '100%', minHeight: 0,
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
  chatStage: { display: 'contents', '@media (max-width: 767px)': { display: 'block', position: 'fixed',
    inset: 0, zIndex: 12, overflow: 'clip', backgroundColor: tokens.colorNeutralBackground1 } },
  hiddenNarrow: { '@media (max-width: 767px)': { display: 'none' } },
  listHeader: { '@container conversation-list (max-width: 160px)': { '& > header': { paddingInline: '6px', gap: '2px', flexWrap: 'wrap' } } },
  listBody: { flexGrow: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0 },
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

export function MessagesPage({ conversationId, forwardGroupId, search }: { search?: SearchRoute; conversationId?: string; forwardGroupId?: string }) {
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


  const request = useRef<AbortController>();
  const load = useCallback(async () => {
    const key = currentDeviceKey();
    if (!key || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const current = conversationsStore.get();
    if (current.phase !== 'ready') conversationsStore.set({ ...current, phase: 'loading', error: '' });
    try {
      const result = await api.conversations(controller.signal);
      const opened = await openConversations(key, result.conversations);
      if (!controller.signal.aborted && currentDeviceKey() === key) mergeConversationPage(opened);
    } catch (error) {
      if (controller.signal.aborted || currentDeviceKey() !== key) return;
      const latest = conversationsStore.get();
      if (latest.phase === 'loading') conversationsStore.set({ ...latest, phase: 'error', error: describeError(error) });
    } finally {
      if (request.current === controller) request.current = undefined;
    }
  }, []);

  useEffect(() => {
    void load();
    const resume = () => { if (document.visibilityState === 'visible') void load(); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', restore);
    document.addEventListener('visibilitychange', resume);
    return () => {
      request.current?.abort();
      request.current = undefined;
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [load]);

  const active = conversationId ? state.conversations.find(entry => entry.conversation_id === conversationId) ?? null : null;
  const [listProfile, setListProfile] = useState<string | null>(null);
  const openConversation = useCallback((id: string) => navigate('/messages/' + id), []);

  return (
    <div ref={root} className={styles.root} style={{ '--list-width': split.value + 'px' } as CSSProperties}>
      {search ? <SearchWorkspace route={search} /> : null}
      {listProfile ? <ProfileDialog key={listProfile} username={listProfile} onClose={() => setListProfile(null)} /> : null}
      <section ref={listPane} aria-label="会话列表" className={mergeClasses(styles.listPane, conversationId ? styles.hiddenNarrow : '')}>
        <div className={styles.listHeader}><PageHeader title="消息" actions={<ConnectionStatus />} /></div>
        <SearchBox active={!!search} />
        <div ref={listBody} className={styles.listBody}>
          {state.phase === 'loading' || state.phase === 'idle' ? <LoadingState label="正在加载会话" /> : null}
          {state.phase === 'error' ? <ErrorState message={state.error || '会话列表加载失败'} onRetry={() => void load()} /> : null}
          {state.phase === 'ready' && state.conversations.length === 0
            ? <EmptyState title="暂无消息" description="在好友列表中选择联系人即可开始聊天" /> : null}
          {state.conversations.map(conversation => <ConversationRow key={conversation.conversation_id}
            conversation={conversation} accountId={accountId} now={now}
            active={conversation.conversation_id === conversationId}
            onOpen={openConversation}
            onProfile={setListProfile} />)}
        </div>
        <div className={styles.listSplit} role="separator" aria-label="调整会话列表宽度" aria-orientation="vertical" tabIndex={0}
          aria-valuemin={listWidthBounds.min} aria-valuemax={listWidthBounds.max} aria-valuenow={Math.round(split.value)} {...split.handle} />
      </section>
      <div data-chat-stage className={mergeClasses(styles.chatStage, !conversationId && styles.hiddenNarrow)}>
        <section data-chat-viewport className={styles.chatPane}>
          {active
            ? forwardGroupId
              ? <ForwardRecordPane key={forwardGroupId} conversation={active} groupId={forwardGroupId} />
              : <ChatPane key={active.conversation_id} conversation={active} />
            : (
              <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'center' }}>
                <EmptyState title="选择一个会话" description="消息与好友是两个独立列表，未读与在线状态各自更新" />
              </div>
            )}
        </section>
      </div>
    </div>
  );
}
