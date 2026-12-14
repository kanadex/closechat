/*
 * The conversation surface: header, message list, floating tools and composer.
 * The composer owns the draft text so a keystroke re-renders the input area alone; the
 * list is a separate component that only mounts the rows near the viewport.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Badge, Button, Text, Tooltip, makeStyles, tokens,
} from '@fluentui/react-components';
import { ArrowDownRegular, ArrowReplyRegular, ChevronDownRegular } from '@fluentui/react-icons';
import { placedImages, type MessageReplyHeader } from '@closechat/shared/protocol';
import { api, type Conversation } from '../api.ts';
import { BlockingErrorDialog, useAppToast } from '../feedback.tsx';
import { ChatComposer } from './chat-composer.tsx';
import { AvatarView, PageHeader, PresenceBadge } from '../ui.tsx';
import { navigate, tabResume, usePath } from '../router.tsx';
import { sessionStore, useStore } from '../stores.ts';
import { socketStore } from '../socket.ts';
import { useSocket } from '../socket-context.tsx';
import { ProfileDialog } from './profile.tsx';
import { useChatTimeline, type TimelineMessage } from './chat-timeline.ts';
import { sharedChat, subscribeOutbox, subscribeOutboxAck } from '../session-channel.ts';
import { MessageListView, type MessageListHandle } from './message-list.tsx';

const useStyles = makeStyles({
  listArea: { position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  // 悬浮在输入区上方的工具条，自身没有底色，只有圆形按钮。
  floatBar: { position: 'absolute', right: '16px', bottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' },
  notice: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
    padding: '8px 16px', backgroundColor: tokens.colorNeutralBackground3, borderBottom: '1px solid ' + tokens.colorNeutralStroke2,
  },
  onlyNarrow: { display: 'none', '@media (max-width: 767px)': { display: 'flex' } },
  headerTitle: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  avatarButton: { minWidth: '36px', width: '36px', height: '36px', padding: 0, flexShrink: 0 },
});

export function ChatPane({ conversation, backTo = '/messages' }: { conversation: Conversation; backTo?: string }) {
  const styles = useStyles();
  const socket = useSocket();
  const accountId = sessionStore.get().identity?.account_id ?? '';
  const keys = sessionStore.get().device!;
  const self = useStore(sessionStore).profile;
  const status = useStore(socketStore);
  const [reply, setReply] = useState<MessageReplyHeader>();
  const [returnTo, setReturnTo] = useState<number>();
  const [blocking, setBlocking] = useState<string | null>(null);
  const [profileName, setProfileName] = useState<string | null>(null);
  const toast = useAppToast();
  const lastProblem = useRef('');
  const lastNotice = useRef('');
  const listRef = useRef<MessageListHandle>(null);
  const conversationId = conversation.conversation_id;
  const peerName = conversation.peer_username;
  const selfName = self?.username ?? '';
  const canSend = status.state === 'ready' && status.synced && conversation.is_friend;
  const canRecall = status.state === 'ready' && status.synced;
  const timeline = useChatTimeline(conversationId, accountId, keys, socket, conversation.last_seq);
  const applyOutbox = useRef(timeline.applyOutbox);
  applyOutbox.current = timeline.applyOutbox;
  // 首个快照里的失败是历史状态：页面刚打开时不该重放提示与对话框，
  // 只有本次会话中新发生的失败才需要用户处理。
  const failedSeen = useRef<Set<string> | null>(null);
  useEffect(() => subscribeOutbox(items => {
    applyOutbox.current(items);
    if (!failedSeen.current) {
      failedSeen.current = new Set(items.filter(item => item.status === 'failed').map(item => item.id));
      return;
    }
    for (const item of items) {
      if (item.status !== 'failed' || failedSeen.current.has(item.id)) continue;
      failedSeen.current.add(item.id);
      const code = item.error ?? '';
      const blocking: Record<string, string> = {
        not_friends: '请先添加对方为好友',
        message_upgrade_pending: '图片与引用功能尚未启用，请联系部署者完成升级',
      };
      const inline: Record<string, string> = {
        invalid_attachment: '这张图片已失效，请重新选择图片',
  quota_exceeded: '云空间不足，请到文件中清理后重试',
        invalid_reply: '原消息已无法引用，请取消引用后重发',
      };
      if (blocking[code]) setBlocking(blocking[code]);
      else if (inline[code]) toast.error(inline[code], code);
      else toast.error(item.stage === 'upload' ? '图片发送失败' : '消息发送失败', code);
    }
  }), [toast]);
  const materialize = useRef(timeline.materialize);
  materialize.current = timeline.materialize;
  useEffect(() => subscribeOutboxAck((id, seq) => materialize.current(id, seq)), []);

  const retryOutbox = useCallback((clientMsgId: string) => { void sharedChat.retryOutbox(clientMsgId).catch(() => toast.error('重试失败', '消息尚未重新进入发送队列')); }, [toast]);
  const discardOutbox = useCallback((clientMsgId: string) => { void sharedChat.discardOutbox(clientMsgId).catch(() => undefined); }, []);

  useEffect(() => {
    if (!timeline.problem || timeline.problem === lastProblem.current) return;
    lastProblem.current = timeline.problem;
    if (timeline.problemKind === 'dialog') setBlocking(timeline.problem);
    else toast.error('消息操作失败', timeline.problem);
  }, [timeline.problem, timeline.problemKind, toast]);

  useEffect(() => {
    if (!timeline.notice || timeline.notice === lastNotice.current) return;
    lastNotice.current = timeline.notice;
    toast.success(timeline.notice);
    timeline.clearNotice();
  }, [timeline, toast]);

  const startReply = useCallback((message: TimelineMessage) => {
    setReply({ reply_to_msg_id: message.seq, sender_account_id: message.own ? accountId : conversation.peer_account_id,
      quote_text: message.text.slice(0, 240), ...(placedImages(message).length ? { reply_media: 'image' as const } : {}) });
  }, [accountId, conversation.peer_account_id]);

  const openProfile = useCallback((username: string) => { if (username) setProfileName(username); }, []);
  const quoteJump = useCallback((sourceSeq: number) => setReturnTo(sourceSeq), []);
  const path = usePath();
  const params = new URLSearchParams(path.split('?')[1]);
  const back = params.get('from') === 'files' ? tabResume.destination('/files') : params.get('from') === 'friends' ? '/friends' : backTo;
  const lastFile = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (timeline.phase !== 'ready' || lastFile.current === path) return;
    const query = new URLSearchParams(path.split('?')[1]);
    const seq = Number(query.get('seq')), media = query.get('media');
    if (query.get('from') !== 'files' || !Number.isSafeInteger(seq) || seq < 1 || !media || !/^[a-f0-9-]{36}$/i.test(media)) return;
    lastFile.current = path;
    listRef.current?.jumpTo(seq, media);
  }, [path, timeline.phase]);
  const subtitle = conversation.is_friend ? undefined : <Badge size="small" appearance="outline" color="warning">非好友</Badge>;
  const blockedReason = !conversation.is_friend ? '已删除好友，无法发送消息'
    : status.state !== 'ready' ? '连接中，暂不能发送'
      : !status.synced ? '正在同步历史，稍后即可发送' : '';
  const showReturn = returnTo !== undefined;
  const showNewer = timeline.hasNewer;
  const showBottom = !timeline.following || timeline.hasNewer;

  return <>
    <PageHeader
      title={<span className={styles.headerTitle}>
        <Button className={styles.onlyNarrow} appearance="secondary" size="small"
          style={{ color: tokens.colorNeutralForeground1, textDecoration: 'none' }}
          onClick={() => navigate(back)}>返回</Button>
        <Button appearance="subtle" className={styles.avatarButton} aria-label={'查看 ' + peerName + ' 的资料'}
          onClick={() => setProfileName(peerName)}>
          <AvatarView name={peerName} src={conversation.peer_avatar} size={32} />
        </Button>
        <span className={styles.ellipsis}>{peerName}</span>
        {conversation.is_friend ? <PresenceBadge presence={status.state === 'ready' && status.synced ? conversation.presence : 'unknown'} /> : null}
      </span>}
      subtitle={subtitle}
    />
    {conversation.is_friend ? null : (
      <div className={styles.notice} role="status">
        <Text size={200}>你们已不是好友，历史消息仍然保留。</Text>
        <Button size="small" appearance="secondary" onClick={async () => {
          try { await api.friendAction('request', peerName); toast.success('好友请求已发送'); }
          catch (error) { toast.error('好友请求发送失败', error); }
        }}>重新添加</Button>
      </div>
    )}
    <div className={styles.listArea}>
      <MessageListView ref={listRef} timeline={timeline} conversation={conversation} accountId={accountId}
        selfName={selfName} selfAvatar={self?.avatar ?? null} peerName={peerName} peerAvatar={conversation.peer_avatar}
        canRecall={canRecall} onProfile={openProfile} onReply={startReply} onQuoteJump={quoteJump}
        onRetrySend={retryOutbox} onDiscardSend={discardOutbox} />
      {showReturn || showNewer || showBottom ? <div className={styles.floatBar} role="toolbar" aria-label="消息列表工具">
        {showReturn ? <Tooltip content="返回引用消息" relationship="label">
          <Button shape="circular" appearance="secondary" icon={<ArrowReplyRegular />} aria-label="返回引用消息"
            onPointerDown={event => event.preventDefault()}
            onClick={() => { listRef.current?.jumpTo(returnTo!); setReturnTo(undefined); }} />
        </Tooltip> : null}
        {showNewer ? <Tooltip content="加载更新的消息" relationship="label">
          <Button shape="circular" appearance="secondary" icon={<ChevronDownRegular />} aria-label="加载更新的消息"
            disabled={Boolean(timeline.busy)} onPointerDown={event => event.preventDefault()}
            onClick={() => void timeline.load('newer')} />
        </Tooltip> : null}
        {showBottom ? <Tooltip content="回到最新消息" relationship="label">
          <Button shape="circular" appearance="secondary" icon={<ArrowDownRegular />} aria-label="回到最新消息"
            onPointerDown={event => event.preventDefault()}
            onClick={() => listRef.current?.toBottom()} />
        </Tooltip> : null}
      </div> : null}
    </div>
    {profileName ? <ProfileDialog key={profileName} username={profileName} onClose={() => setProfileName(null)} /> : null}
    <BlockingErrorDialog open={blocking !== null} title="无法完成操作" message={blocking ?? ''} onClose={() => setBlocking(null)} />
    <ChatComposer conversationId={conversationId} isFriend={conversation.is_friend} canSend={canSend}
      blockedReason={blockedReason} accountId={accountId} selfName={selfName} peerName={peerName}
      {...(reply ? { reply } : {})} onClearReply={() => setReply(undefined)} />
  </>;
}
