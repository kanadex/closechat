/*
 * The conversation surface: header, message list, floating tools and composer.
 * The composer owns the draft text so a keystroke re-renders the input area alone; the
 * list is a separate component that only mounts the rows near the viewport.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge, Button, Checkbox, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, MenuItem, MenuList,
  MenuPopover, MenuTrigger, Spinner, Input, Text, Tooltip, makeStyles, tokens,
} from '@fluentui/react-components';
import {
  ArrowDownRegular, ArrowForwardRegular, ArrowReplyRegular, ArrowUndoRegular, ChatMultipleRegular, CopyRegular,
  ChevronDoubleUpRegular, DeleteRegular, DismissRegular,
} from '@fluentui/react-icons';
import { openMediaResult } from '../secure-projection.ts';
import { MAX_FORWARD_MESSAGES, messageSummary, type MessageReplyHeader } from '@closechat/shared/protocol';
import { useMessageOperations } from '../plugins/message-operations.tsx';
import { ChatScopeSlot, ChatToolbarSlot, SelectionToolbarSlot } from '../plugins/web-slots.tsx';
import { ShortcutToolbar, ShortcutSelectionActions } from '../plugins/shortcuts.tsx';
import { api, type Conversation } from '../api.ts';
import { BlockingErrorDialog, useAppToast } from '../feedback.tsx';
import { ChatComposer } from './chat-composer.tsx';
import { AvatarView, ConfirmDialog, PageHeader, PresenceBadge } from '../ui.tsx';
import { navigate, tabResume, usePath, useRouteKey } from '../router.tsx';
import { conversationsStore, invalidateStickers, sessionStore, useStore } from '../stores.ts';
import { AppDialog, AppMenu } from '../surface-motion.tsx';
import { ConversationPicker } from './conversation-list.tsx';
import { socketStore } from '../socket.ts';
import { useSocket } from '../socket-context.tsx';
import { useFriendRequest, useProfileCard } from './profile.tsx';
import { replyPreview, useChatTimeline, type TimelineMessage } from './chat-timeline.ts';
import { sharedChat, subscribeOutbox, subscribeOutboxAck } from '../session-channel.ts';
import { MessageListView, type MessageListHandle } from './message-list.tsx';
import { randomUuid } from '../platform-crypto.ts';
import { normalizeMessageEnding } from '../format.ts';

const useStyles = makeStyles({
  listArea: { position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  floatBar: { position: 'absolute', right: '16px', bottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' },
  countedBottom: { minWidth: '64px', paddingInline: '12px' },
  unreadAbove: {
    position: 'absolute', insetInlineEnd: '12px', top: '12px', zIndex: 2, boxShadow: tokens.shadow4,
    '@media (max-width: 767px)': { insetInlineEnd: '8px', top: '8px', minHeight: '36px' },
  },
  unreadCount: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  notice: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
    padding: '8px 16px', backgroundColor: tokens.colorNeutralBackground3, borderBottom: '1px solid ' + tokens.colorNeutralStroke2,
  },
  onlyNarrow: { display: 'none', '@media (max-width: 767px)': { display: 'flex' } },
  forwardGrid: { display: 'grid', gap: '16px', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
    '@media (max-width: 640px)': { gridTemplateColumns: 'minmax(0, 1fr)', gap: '12px',
      '& [aria-label="选择目标会话"]': { maxHeight: '26dvh' } } },
  column: { display: 'flex', minWidth: 0, flexDirection: 'column', gap: '10px' },
  preview: { padding: '12px', borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground3,
    overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
  recipient: { display: 'flex', alignItems: 'center', gap: '8px', minHeight: '36px', minWidth: 0 },
  headerTitle: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  avatarButton: { minWidth: '36px', width: '36px', height: '36px', padding: 0, flexShrink: 0 },
  selectionBar: {
    position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
    flexDirection: 'column', gap: '10px', backgroundColor: tokens.colorNeutralBackground1,
    '@media (max-width: 767px)': {
      flexDirection: 'row', justifyContent: 'space-evenly', gap: '2px', paddingBottom: 'env(safe-area-inset-bottom)',
      fontSize: tokens.fontSizeBase200,
    },
  },
  selectionActions: {
    display: 'flex', gap: 'clamp(4px, 1vw, 18px)', alignItems: 'center',
    '& button': { backgroundColor: tokens.colorNeutralBackground3, width: '40px', height: '40px' },
    '& button:hover:enabled': { backgroundColor: tokens.colorNeutralBackground3Hover },
    '& button:active:enabled': { backgroundColor: tokens.colorNeutralBackground3Pressed },
    '@media (max-width: 767px)': {
      gap: '2px', '& button': { width: '36px', minWidth: '36px', height: '36px', backgroundColor: 'transparent' },
    },
  },
  selectionCount: { whiteSpace: 'nowrap', '@media (max-width: 767px)': { fontSize: tokens.fontSizeBase200 } },

  muted: { color: tokens.colorNeutralForeground3 },
});

export const ChatPane = memo(function ChatPane({ conversation, backTo = '/messages' }: { conversation: Conversation; backTo?: string }) {
  const styles = useStyles();
  const socket = useSocket();
  const accountId = sessionStore.get().identity?.account_id ?? '';
  const keys = sessionStore.get().device!;
  const self = useStore(sessionStore).profile;
  const status = useStore(socketStore);
  const [replyLink, setReply] = useState<MessageReplyHeader>();
  const replyFocus = useRef<() => void>(null);
  const [returnTo, setReturnTo] = useState<number>();
  const [blocking, setBlocking] = useState<string | null>(null);
  const { card, show: openProfile } = useProfileCard();
  const request = useFriendRequest();
  const [selecting, setSelecting] = useState(false);
  const [selectedSeqs, setSelectedSeqs] = useState<Set<number>>(new Set());
  const [forwardRequest, setForwardRequest] = useState<{ mode: 'single' | 'group'; seqs: number[] } | null>(null);
  const [multiDeleteOpen, setMultiDeleteOpen] = useState(false);
  const toast = useAppToast();
  const lastProblem = useRef('');
  const lastNotice = useRef('');
  const listRef = useRef<MessageListHandle>(null);
  const conversationId = conversation.conversation_id;
  const peerName = conversation.peer_username;
  const selfName = self?.username ?? '';
  const canSend = status.state === 'ready' && status.synced && conversation.is_friend;
  const canRecall = status.state === 'ready' && status.synced;
  const canDelete = status.state === 'ready' && status.synced;
  const resumeKey = useRouteKey('history');
  const timeline = useChatTimeline(conversationId, accountId, keys, socket, conversation, resumeKey, status.synced);
  const {authorize,available:canOperate,dialog:verification}=useMessageOperations(conversationId);
  const { above, below, target: unreadTarget, reply: unreadReply } = timeline.reading;
  // Keep only the link in the composer. Never retain text from a temporary display.
  const target = useMemo(() => replyLink && timeline.messages.find(row => row.seq === replyLink.reply_to_msg_id),
    [replyLink, timeline.messages]);
  const recalled = !!replyLink && timeline.recalledTargets.has(replyLink.reply_to_msg_id);
  const reply = useMemo(() => replyLink && !recalled ? replyPreview(replyLink, target) : undefined, [replyLink, target, recalled]);
  useEffect(() => { if (recalled) setReply(undefined); }, [recalled]);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const startSelection = useCallback((seq: number) => {
    setSelecting(true);
    setSelectedSeqs(new Set([seq]));
  }, []);
  const selectedRef = useRef(selectedSeqs);
  selectedRef.current = selectedSeqs;
  const toggleSelection = useCallback((seq: number) => {
    if (selectedRef.current.size >= MAX_FORWARD_MESSAGES && !selectedRef.current.has(seq)) {
      toast.notify('error', '无法继续选择', '一次最多选择 ' + MAX_FORWARD_MESSAGES + ' 条消息');
      return;
    }
    setSelectedSeqs(previous => {
      const next = new Set(previous);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }, [toast]);
  const exitSelection = useCallback(() => {
    setSelecting(false);
    setSelectedSeqs(new Set());
    setForwardRequest(null);
  }, []);
  useEffect(() => {
    if (!selecting) return;
    setSelectedSeqs(previous => {
      if (!previous.size) return previous;
      const available = new Set(timeline.messages
        .filter(message => message.status === 'sent' && !message.is_recalled && !message.system)
        .map(message => message.seq));
      const next = new Set([...previous].filter(seq => available.has(seq)));
      return next.size === previous.size ? previous : next;
    });
  }, [selecting, timeline.messages]);
  useEffect(() => {
    if (selecting && selectedSeqs.size === 0) exitSelection();
  }, [exitSelection, selecting, selectedSeqs]);
  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented && !multiDeleteOpen && !forwardRequest
      && !document.querySelector('[role="menu"], [role="dialog"]')) exitSelection(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [exitSelection, selecting, multiDeleteOpen, forwardRequest]);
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
        invalid_attachment: item.content.inline_media?.some(m => m.attachment.lottie)
          ? '贴纸发送失败' : '附件已失效，请点击重试',
        quota_exceeded: '云空间不足，请到文件中清理后重试',
        invalid_image: '图片无法解码或超过尺寸限制，请重新选图',
        image_canvas_unavailable: '无法创建图片画布，请关闭其他页面后重试',
        image_webp_unavailable: '无法编码 WebP 图片，请刷新页面后重试',
        invalid_reply: '原消息已无法引用，请取消引用后重发',
      };
      if (blocking[code]) setBlocking(blocking[code]);
      else if (inline[code]) toast.notify('error',inline[code]);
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
    setReply({ reply_to_msg_id: message.seq, sender_account_id: message.own ? accountId : conversation.peer_account_id, quote_text: '' });
    replyFocus.current?.();
  }, [accountId, conversation.peer_account_id]);

  const quoteJump = useCallback((sourceSeq: number) => setReturnTo(sourceSeq), []);
  const changeMessages = useCallback(async (type:'message.delete'|'message.recall', input:number|number[])=>{
    const seqs=Array.isArray(input)?input:[input];
    const tickets=await authorize({type,conversation:conversationId,seqs},timelineRef.current.messages);
    if(!tickets)return;
    const proof=tickets.length?tickets:undefined;
    if(type==='message.delete')timelineRef.current.requestDelete(input,proof);
    else if(Array.isArray(input))timelineRef.current.requestRecallMany(input,proof);
    else timelineRef.current.requestRecall(input,proof);
  },[authorize,conversationId]);
  const deleteMessage=useCallback((seq:number)=>void changeMessages('message.delete',seq),[changeMessages]);
  const recallMessage=useCallback((seq:number)=>void changeMessages('message.recall',seq),[changeMessages]);
  const forwardMessage = useCallback((seq: number) => { setForwardRequest({ mode: 'single', seqs: [seq] }); }, []);
  const collectSticker = useCallback(async (mediaId: string) => {
    try {
      await openMediaResult(api.collectSticker(mediaId));
      invalidateStickers();
      toast.success('已添加到表情');
    } catch (error) {
      toast.error('添加表情失败', error);
    }
  }, [toast]);
  const openGroup = useCallback((groupId: string) => {
    navigate('/messages/' + conversationId + '/forward/' + encodeURIComponent(groupId));
  }, [conversationId]);
  const path = usePath();
  const params = new URLSearchParams(path.split('?')[1]);
  const back = params.get('from') === 'files' ? tabResume.destination('/files') : params.get('from') === 'friends' ? '/friends' : backTo;
  const lastJump = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (timeline.phase !== 'ready' || lastJump.current === path || path.split('?')[0] !== '/messages/' + conversationId) return;
    const query = new URLSearchParams(path.split('?')[1]);
    const seq = Number(query.get('seq')), media = query.get('media');
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    if (query.get('from') === 'search' || query.get('from') === 'plugin') {
      lastJump.current = path;
      listRef.current?.jumpTo(seq);
      return;
    }
    if (query.get('from') !== 'files' || !media || !/^[a-f0-9-]{36}$/i.test(media)) return;
    lastJump.current = path;
    listRef.current?.jumpTo(seq, media);
  }, [conversationId, path, timeline.phase]);
  const subtitle = conversation.is_friend ? undefined : <Badge size="small" appearance="outline" color="warning">非好友</Badge>;
  const blockedReason = !conversation.is_friend ? '已删除好友，无法发送消息'
    : status.state !== 'ready' ? '连接中，暂不能发送'
      : !status.synced ? '正在同步历史，稍后即可发送' : '';
  const showReturn = returnTo !== undefined;
  const showBottom = (!timeline.following || timeline.hasNewer) && timeline.busy !== 'latest';
  const selectedMessages = useMemo(() => selectedSeqs.size
    ? timeline.messages.filter(message => selectedSeqs.has(message.seq)) : [], [timeline.messages, selectedSeqs]);
  const protectedSelection = selectedMessages.some(m => m.protected_by);
  const selectedCopyable = !protectedSelection && selectedMessages.some(message => Boolean(message.text));
  const canRecallSelected = selectedSeqs.size > 0 && selectedMessages.length === selectedSeqs.size
    && selectedMessages.every(message => message.own && message.status === 'sent' && !message.is_recalled && !message.system);
  const selectedForwardSeqs = [...selectedSeqs].sort((left, right) => left - right);
  const copySelection = () => {
    const text = selectedMessages.map(message => normalizeMessageEnding(message.text, true)).filter(Boolean).join('\n');
    if (!text) { toast.notify('error', '无法复制', '所选消息没有可复制的文字'); return; }
    void navigator.clipboard.writeText(text).then(() => toast.success('已复制所选消息'))
      .catch(() => toast.notify('error', '复制失败', '浏览器没有授予剪贴板权限'));
  };

  return <ChatScopeSlot key={conversationId} conversation={conversationId} messages={timeline.messages} recalled={timeline.recalledTargets}>
    <PageHeader actions={<><ShortcutToolbar /><ChatToolbarSlot /></>}
      title={<span className={styles.headerTitle}>
        <Button className={styles.onlyNarrow} appearance="secondary" size="small"
          style={{ color: tokens.colorNeutralForeground1, textDecoration: 'none' }}
          onClick={() => navigate(back, { intent: 'back' })}>返回</Button>
        <Button appearance="subtle" className={styles.avatarButton} aria-label={'查看 ' + peerName + ' 的资料'}
          onClick={event => openProfile(peerName,event.currentTarget)}>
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
        <Button size="small" appearance="secondary" onClick={() => request.start({
          username: peerName, portrait: <AvatarView name={peerName} src={conversation.peer_avatar} size={48} />,
        })}>重新添加</Button>
      </div>
    )}
    {request.dialog}
    <div className={styles.listArea} data-chat-history-area>
      <MessageListView ref={listRef} timeline={timeline} conversation={conversation} accountId={accountId}
        selfName={selfName} selfAvatar={self?.avatar ?? null} peerName={peerName} peerAvatar={conversation.peer_avatar}
        canRecall={canRecall} canDelete={canDelete}
        onDelete={deleteMessage} onRecall={recallMessage} canOperate={canOperate}
        onForward={forwardMessage}
        onCollectSticker={collectSticker}
        selecting={selecting} selectedSeqs={selectedSeqs}
        onStartSelect={startSelection} onToggleSelect={toggleSelection}
        onOpenGroup={openGroup}
        onProfile={openProfile} onReply={startReply} onQuoteJump={quoteJump}
        onRetrySend={retryOutbox} onDiscardSend={discardOutbox} />
      {unreadTarget && !selecting ? <Button shape="circular" className={styles.unreadAbove}
        appearance={unreadReply ? 'primary' : 'secondary'} icon={<ChevronDoubleUpRegular />}
        data-unread-above={above} data-unread-target={unreadTarget}
        onPointerDown={event => event.preventDefault()} onClick={() => listRef.current?.jumpTo(unreadTarget)}>
        <span className={styles.unreadCount}>{unreadReply ? '有新回复' : above + ' 条新消息'}</span>
      </Button> : null}
      {showReturn || showBottom ? <div className={styles.floatBar} role="toolbar" aria-label="消息列表工具">
        {showReturn ? <Tooltip content="返回引用消息" relationship="label">
          <Button shape="circular" appearance="secondary" icon={<ArrowReplyRegular />} aria-label="返回引用消息"
            onPointerDown={event => event.preventDefault()}
            onClick={() => { listRef.current?.jumpTo(returnTo!); setReturnTo(undefined); }} />
        </Tooltip> : null}
        {showBottom ? <Tooltip content="回到最新消息" relationship="label">
          <Button shape="circular" appearance="secondary" icon={<ArrowDownRegular />} aria-label="回到最新消息"
            className={below ? styles.countedBottom : undefined} aria-description={below ? '下方 ' + below + ' 条未读' : undefined}
            onPointerDown={event => event.preventDefault()}
            onClick={() => listRef.current?.toBottom()}>
            {below ? <span className={styles.unreadCount} data-unread-below={below}>{below}</span> : undefined}
          </Button>
        </Tooltip> : null}
      </div> : null}
    </div>
    {card}
    <BlockingErrorDialog open={blocking !== null} title="无法完成操作" message={blocking ?? ''} onClose={() => setBlocking(null)} />
    <ChatComposer conversationId={conversationId} isFriend={conversation.is_friend} canSend={canSend}
      blockedReason={blockedReason} accountId={accountId} selfName={selfName} peerName={peerName}
      {...(reply ? { reply } : {})} replyFocus={replyFocus} onClearReply={() => setReply(undefined)}
      selection={selecting ? <div className={styles.selectionBar} role="toolbar" aria-label="已选消息操作" data-selection-bar>
      <Text aria-live="polite" className={styles.selectionCount} weight="semibold">已选择 {selectedSeqs.size} 条消息</Text>
      <div className={styles.selectionActions}>
        <SelectionToolbarSlot selection={selectedMessages} />
        <ShortcutSelectionActions rows={selectedMessages} />
        <AppMenu>
          <MenuTrigger disableButtonEnhancement>
            <Button appearance="subtle" shape="circular" icon={<ArrowForwardRegular />} aria-label="转发"
              title="转发" disabled={!canDelete || !selectedSeqs.size || selectedMessages.some(row=>!canOperate(row,'message.forward'))} />
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem icon={<ArrowForwardRegular />} onClick={() => setForwardRequest({ mode: 'single', seqs: selectedForwardSeqs })}>逐条转发</MenuItem>
              <MenuItem icon={<ChatMultipleRegular />} onClick={() => setForwardRequest({ mode: 'group', seqs: selectedForwardSeqs })}>合并转发</MenuItem>
            </MenuList>
          </MenuPopover>
        </AppMenu>
        <Button appearance="subtle" shape="circular" icon={<CopyRegular />} aria-label="复制所选消息" title="复制所选消息"
          disabled={!selectedCopyable} onClick={copySelection} />
        <Button appearance="subtle" shape="circular" icon={<ArrowUndoRegular />} aria-label="撤回所选消息" title="撤回所选消息"
          disabled={!canRecallSelected || timeline.recallBatchPending || selectedMessages.some(row=>!canOperate(row,'message.recall'))}
          onClick={() => void changeMessages('message.recall',selectedForwardSeqs)} />
        <Button appearance="subtle" shape="circular" icon={<DeleteRegular />} aria-label="删除所选消息" title="删除所选消息"
          disabled={!canDelete || timeline.deleteBatchPending || selectedMessages.some(row=>!canOperate(row,'message.delete'))} onClick={() => setMultiDeleteOpen(true)} />
        <Button appearance="subtle" shape="circular" icon={<DismissRegular />} aria-label="取消选择" title="取消选择"
          onClick={exitSelection} />
      </div>
    </div> : null} />
    <ConfirmDialog open={multiDeleteOpen} options={{
      title: '删除所选消息',
      message: '删除后消息会从你的聊天中移除并进入设置中的消息回收站，不会影响对方的聊天记录。',
      confirmLabel: '删除', danger: true, busy: timeline.deleteBatchPending,
    }} onCancel={() => setMultiDeleteOpen(false)}
      onConfirm={() => { setMultiDeleteOpen(false); void changeMessages('message.delete',selectedForwardSeqs); }} />
    {forwardRequest ? <ForwardTargetDialog authorize={authorize} mode={forwardRequest.mode} sourceConversationId={conversationId}
      seqs={forwardRequest.seqs} messages={timeline.messages} onClose={() => setForwardRequest(null)}
      onDone={() => { setForwardRequest(null); if (selecting) exitSelection(); }} /> : null}
    {verification}
  </ChatScopeSlot>;
});
function ForwardTargetDialog({ mode, sourceConversationId, seqs, messages, onClose, onDone, authorize }: {
  authorize:ReturnType<typeof useMessageOperations>['authorize'];
  messages: readonly TimelineMessage[];
  mode: 'single' | 'group'; sourceConversationId: string; seqs: number[]; onClose: () => void; onDone: () => void;
}) {
  const styles = useStyles();
  const toast = useAppToast();
  const conversations = useStore(conversationsStore).conversations.filter(conversation => conversation.is_friend);
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(true);
  const done = useRef(false);
  const recipient = conversations.find(item => item.conversation_id === target);
  const selected = messages.filter(item => seqs.includes(item.seq));
  const available = selected.length === seqs.length && selected.every(item => !item.is_recalled && !item.system);
  const preview = available ? selected.map(item=>item.protected_by?'受保护的消息':messageSummary(item)).join('、').slice(0, 180) : '所选消息已不可转发';
  const accountId = sessionStore.get().identity?.account_id ?? '';
  const [busy, setBusy] = useState(false);
  const [includeSource, setIncludeSource] = useState(true);
  const send = async () => {
    if (!recipient || !available || busy || !open) return;
    setBusy(true);
    let id = '';
    const sourceAttribution = mode === 'group' ? true : includeSource;
    const tickets=await authorize({type:'message.forward',conversation:sourceConversationId,seqs,
      target,mode,includeSource:sourceAttribution},selected);
    if(!tickets){setBusy(false);return;}
    try { id = sharedChat.forwardMessages(sourceConversationId, target, seqs, mode, sourceAttribution,tickets.length?tickets:undefined); }
    catch (error) { setBusy(false); toast.error('转发失败', error); return; }
    let settled = false;
    let stop = () => undefined as void;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true; stop(); setBusy(false);
      toast.notify('error', '转发确认超时', '请检查连接后重试');
    }, 8000);
    stop = sharedChat.subscribe(frame => {
      if ((frame.type !== 'message.forward.ack' && frame.type !== 'error') || frame.request_id !== id) return;
      if (settled) return;
      settled = true; window.clearTimeout(timer); stop(); setBusy(false);
      if (frame.type === 'error') {
        const messages: Record<string, string> = {
          not_friends: '目标会话已不可转发',
          not_a_member: '会话已不可用',
          invalid_selection: '所选消息不可转发，请重新选择',
          invalid_forward: '所选消息已不可转发，请重新选择',
          invalid_attachment: '所选图片已失效，请重新选择',
          invalid_frame: '消息内容无法验证，请刷新页面后重试',
          message_upgrade_pending: '服务端转发功能尚未启用，请联系部署者完成升级',
          quota_exceeded: '个人云空间不足，请清理后重试',
          duplicate_conflict: '转发请求冲突，请重新选择后重试',
        };
        toast.notify('error', '转发失败', messages[frame.code] ?? '转发失败，请稍后重试');
        return;
      }
      toast.success(mode === 'single' ? '已逐条转发' : '已合并转发');
      // The note is a separate outbox message and must never be queued on a rejected forward.
      if (note.trim()) void sharedChat.enqueue(target, randomUuid(), { text: note.trim(), images: [] })
        .catch(error => toast.error('转发已完成，留言未加入发件箱', error));
      done.current = true;
      setOpen(false);
    });
  };
  return <AppDialog open={open} onExited={() => done.current ? onDone() : onClose()}
    onOpenChange={(_, data) => { if (!data.open && !busy) setOpen(false); }}>
    <DialogSurface>
      <DialogBody>
        <DialogTitle>{mode === 'group' ? '合并转发' : '逐条转发'} {seqs.length} 条消息</DialogTitle>
        <DialogContent>
          <div className={styles.forwardGrid}>
            <div className={styles.column}>
              <ConversationPicker conversations={conversations} value={target} accountId={accountId}
                disabled={busy} empty="暂无可转发的会话" onChange={value => { if (!busy) setTarget(value); }} />
            </div>
            <div className={styles.column}>
              <Text weight="semibold">发送给</Text>
              <div className={styles.recipient} aria-live="polite">{recipient ? <>
                <AvatarView size={32} name={recipient.peer_nickname || recipient.peer_username} src={recipient.peer_avatar} />
                <span className={styles.ellipsis}>{recipient.peer_nickname || recipient.peer_username}</span>
                <Button appearance="subtle" size="small" aria-label="取消选择" icon={<DismissRegular />}
                  disabled={busy} onClick={() => setTarget('')} />
              </> : <Text className={styles.muted}>请选择会话</Text>}</div>
              <Text className={styles.preview}>{preview}</Text>
              <Input aria-label="留言" placeholder="留言（可选）" maxLength={500} value={note} disabled={busy}
                onChange={(_, data) => setNote(data.value)} />
              {mode === 'single' && <Checkbox checked={includeSource} disabled={busy} label="附带原作者"
                onChange={(_, data) => setIncludeSource(Boolean(data.checked))} />}
            </div>
          </div>
        </DialogContent>
        <DialogActions>
          <Button appearance="secondary" disabled={busy} onClick={() => setOpen(false)}>取消</Button>
          <Button appearance="primary" disabled={!recipient || !available || busy || !open} icon={busy ? <Spinner size="tiny" /> : null} onClick={send}>转发</Button>
        </DialogActions>
      </DialogBody>
    </DialogSurface>
  </AppDialog>;
}
