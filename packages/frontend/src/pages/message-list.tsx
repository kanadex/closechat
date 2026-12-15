/*
 * Renders the loaded history and lets the browser own the scroller. Off-screen rows are
 * skipped with content-visibility, so momentum, rubber banding and scroll anchoring stay
 * native. Script moves the scroller for exactly two intents: pinning to the newest row and
 * jumping to a quoted row.
 */
import {
  Fragment, forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import {
  Button,
  MenuItem, MenuList, MenuPopover, MenuTrigger, Spinner, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { ArrowReplyRegular, MoreHorizontalRegular } from '@fluentui/react-icons';
import { placedImages, type ImageAttachment } from '@closechat/shared/protocol';
import type { Conversation } from '../api.ts';
import { currentPath, tabResume } from '../router.tsx';
import { useAppToast } from '../feedback.tsx';
import { AppMenu } from '../surface-motion.tsx';
import { AvatarView, EmptyState, ErrorState, LoadingState } from '../ui.tsx';
import { separatorLabel } from '@closechat/shared/time-format';
import { browserTimeZone, formatMessageStamp, normalizeMessageEnding } from '../format.ts';
import type { ChatTimeline, TimelineMessage } from './chat-timeline.ts';
import { ImageFrame, ImageViewer } from './chat-images.tsx';
import { buildDisplayRows, type DisplayRow } from './timeline-rows.ts';
import { isBareImageMessage } from './message-presentation.ts';
import { useCalendarClock } from '../calendar-clock.ts';

const useStyles = makeStyles({
  scroller: {
    // 滚动条常驻占位：宽度变化会让文字重新换行，行高跟着抖动，测出的高度就失去意义。
    scrollbarGutter: 'stable', flexGrow: 1, overflowY: 'auto', minHeight: 0, padding: '0 16px',
    position: 'relative',
  },
  // Rows keep their real height: placeholder heights would make scrollHeight wrong and
  // break the browser's own scroll anchoring, which is what caused the iOS rubber band snap.
  measuredRow: { display: 'flex', flexDirection: 'column', paddingBottom: '8px' },
  clockLayer: { position: 'sticky', top: '12px', height: 0, zIndex: 2, display: 'flex', justifyContent: 'center',
    alignItems: 'flex-start', pointerEvents: 'none', overflowAnchor: 'none' },
  spacer: { flexShrink: 0 },
  divider: { display: 'flex', justifyContent: 'center', margin: '8px 0 4px' },
  dividerText: {
    fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3,
    backgroundColor: tokens.colorNeutralBackground2, padding: '2px 8px', borderRadius: tokens.borderRadiusCircular,
  },
  hanchor: { display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap', padding: '4px 0' },
  bubbleRow: { display: 'flex', alignSelf: 'flex-start', alignItems: 'flex-start', gap: '8px', maxWidth: 'min(92%, 36rem)' },
  bubbleRowOwn: { alignSelf: 'flex-end', flexDirection: 'row-reverse' },
  bubbleStack: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, width: 'fit-content' },
  bubbleStackOwn: { alignItems: 'flex-end' },
  avatarButton: { minWidth: '36px', width: '36px', height: '36px', padding: 0, flexShrink: 0 },
  bubble: {
    padding: '8px 12px', borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground2,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: tokens.fontSizeBase300,
    width: 'fit-content', maxWidth: '100%',
  },
  bubbleOwn: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorNeutralForeground1 },
  // 这一行的高度必须与发出去之后一致：发送中只有转圈，发送后多出操作按钮，
  // 高度一旦变化，上面所有消息都会被顶动。
  bubbleMeta: {
    fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3, marginTop: '2px',
    display: 'flex', gap: '6px', alignItems: 'center', minHeight: '24px',
  },
  bubbleMetaOwn: { flexDirection: 'row-reverse' },
  bubbleSpinner: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '24px', height: '24px' },
  retry: { fontSize: tokens.fontSizeBase100, color: tokens.colorPaletteRedForeground1, cursor: 'pointer', background: 'none', border: 'none', padding: 0, textDecoration: 'underline' },
  messageActions: {
    display: 'inline-flex', alignItems: 'center',
    '@media (hover: hover) and (pointer: fine)': { opacity: 0 },
    '@media (pointer: coarse), (max-width: 767px)': { display: 'none' },
  },
  messageStamp: {
    // 桌面端由悬浮控制可见性；移动端只隐藏文字，盒子与行高保持不变，避免气泡区变矮。
    '@media (pointer: coarse), (max-width: 767px)': { visibility: 'hidden' },
    '@media (hover: hover) and (pointer: fine)': { opacity: 0 },
  },
  messageInteractive: {
    ':hover': { '& .closechat-message-actions': { opacity: 1 }, '& .closechat-message-stamp': { opacity: 1 } },
    ':focus-within': { '& .closechat-message-actions': { opacity: 1 }, '& .closechat-message-stamp': { opacity: 1 } },
  },
  highlighted: { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '3px', borderRadius: tokens.borderRadiusMedium },
  systemActor: { border: 0, background: 'none', color: tokens.colorBrandForegroundLink, cursor: 'pointer', padding: 0, font: 'inherit' },
  quote: {
    display: 'flex', justifyContent: 'flex-start', gap: '6px', alignItems: 'center', lineHeight: '20px',
    textAlign: 'start', width: '100%', minWidth: 0, maxWidth: '100%', fontSize: tokens.fontSizeBase200,
    backgroundColor: tokens.colorNeutralBackgroundAlpha, padding: '2px 6px', marginBottom: '4px',
  },
  quoteName: { color: tokens.colorBrandForeground1, flexShrink: 0, fontWeight: tokens.fontWeightSemibold },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  mediaCopy: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  bubbleImage: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '7px', padding: '9px', width: 'max-content', minWidth: 0 },
  bubbleBare: {
    padding: 0, backgroundColor: 'transparent', borderRadius: 0,
    // 窄屏没有悬浮操作按钮：透明留白保留点按消息菜单的触区，图片本身仍直接打开查看器。
    '@media (max-width: 767px)': { padding: '6px' },
  },
});

interface MessageRowProps {
  message: TimelineMessage;
  /** Reference instant for calendar labels; changes only when the local day changes. */
  now: number;
  highlighted: boolean;
  canReply: boolean;
  canRecall: boolean;
  recallPending: boolean;
  accountId: string;
  selfName: string;
  selfAvatar: string | null;
  peerName: string;
  peerAvatar: string | null;
  onProfile: (username: string) => void;
  onReply: (message: TimelineMessage) => void;
  onRecall: (seq: number) => void;
  onRetry: (message: TimelineMessage) => void;
  onDiscard?: (message: TimelineMessage) => void;
  onCopy: (message: TimelineMessage) => void;
  onQuoteJump: (sourceSeq: number, targetSeq: number) => void;
  onOpenImage: (id: string, seq: number) => void;
}

/* 一行只按自己的数据重渲染：输入框里的每个字都不该碰到这里。 */
const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { message, now, highlighted, recallPending, accountId, selfName, selfAvatar, peerName, peerAvatar } = props;
  const styles = useStyles();
  const own = message.own;
  const name = own ? selfName : peerName;
  const avatar = <Button appearance="subtle" className={styles.avatarButton} aria-label={'查看 ' + name + ' 的资料'}
    disabled={!name} onClick={() => props.onProfile(name)}>
    <AvatarView name={name} src={own ? selfAvatar : peerAvatar} size={32} />
  </Button>;
  const quote = message.reply_to;
  const quoteName = quote?.sender_account_id === accountId ? selfName : peerName;
  const quoteText = quote ? (quote.reply_media ? '[图片] ' : '') + quote.quote_text : '';
  const images = placedImages(message);
  const bareImage = isBareImageMessage(message);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuTarget, setMenuTarget] = useState<HTMLElement>();
  const sent = message.status === 'sent';
  function openFromBubble(bubble: HTMLElement) {
    if (!sent) return;
    bubble.focus({ preventScroll: true });
    setMenuTarget(bubble);
    setMenuOpen(true);
  }
  return <AppMenu open={menuOpen} onOpenChange={(_, data) => setMenuOpen(data.open)}
    {...(menuTarget ? { positioning: { target: menuTarget } } : {})}>
    <div className={mergeClasses(styles.bubbleRow, styles.messageInteractive, own && styles.bubbleRowOwn, highlighted && styles.highlighted)}
      tabIndex={-1} data-message-at={message.at} data-seq={message.seq} data-row-key={message.key} data-send-state={message.status}>
      {avatar}
      <div className={mergeClasses(styles.bubbleStack, own && styles.bubbleStackOwn)}>
        <div className={mergeClasses(styles.bubble, own && styles.bubbleOwn, images.length > 0 && styles.bubbleImage, bareImage && styles.bubbleBare)}
          tabIndex={sent ? 0 : undefined} aria-haspopup={sent ? 'menu' : undefined}
          onClickCapture={event => {
            if (!sent || !window.matchMedia('(pointer: coarse), (max-width: 767px)').matches) return;
            if (event.target instanceof Element && event.target.closest('button:not([aria-label="查看大图"])')) return;
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed) return;
            event.preventDefault();
            event.stopPropagation();
            openFromBubble(event.currentTarget);
          }} onKeyDown={event => {
            if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'ContextMenu')) return;
            event.preventDefault();
            openFromBubble(event.currentTarget);
          }}>
          {quote ? <Button appearance="subtle" size="small" className={styles.quote} disabled={Boolean(message.reply_recalled)}
            onClick={() => props.onQuoteJump(message.seq, quote.reply_to_msg_id)}>
            <span className={styles.quoteName}>{quoteName}</span>
            <span className={styles.ellipsis}>{message.reply_recalled ? '原消息已撤回 · ' : ''}{quoteText}</span>
          </Button> : null}
          {images.map(({ attachment, offset }, index) => {
            const text = message.text.slice(images[index - 1]?.offset ?? 0, offset);
            return <Fragment key={attachment.id}>
              {text ? <span className={styles.mediaCopy}>{text}</span> : null}
              {sent ? <ImageFrame attachment={attachment} onOpen={() => props.onOpenImage(attachment.id, message.seq)} />
                : <ImageFrame attachment={attachment} />}
            </Fragment>;
          })}
          {message.text.length > (images.at(-1)?.offset ?? 0) ? <span className={styles.mediaCopy}>
            {message.text.slice(images.at(-1)?.offset ?? 0)}
          </span> : null}
        </div>
        <div className={mergeClasses(styles.bubbleMeta, own && styles.bubbleMetaOwn)}>
          {/* 精确时间只在桌面端悬浮时出现：移动端没有指针，靠分隔条定位即可。 */}
          <time className={mergeClasses(styles.messageStamp, 'closechat-message-stamp')}
            dateTime={Number.isFinite(message.at) ? new Date(message.at).toISOString() : undefined}>
            {formatMessageStamp(message.at, now)}
          </time>
          {message.status === 'uploading' || message.status === 'sending'
            ? <span role="status" className={styles.bubbleSpinner}
              aria-label={message.status === 'uploading' ? '正在上传图片' : '正在发送消息'}>
              <Spinner size="tiny" />
            </span> : null}
          {message.status === 'failed' ? <>
            <button type="button" className={styles.retry} disabled={!props.canReply}
              onClick={() => props.onRetry(message)}>发送失败，点击重试</button>
            {props.onDiscard ? <button type="button" className={styles.retry} onClick={() => props.onDiscard!(message)}>删除</button> : null}
          </> : null}
          {sent ? <span className={mergeClasses(styles.messageActions, 'closechat-message-actions')}>
            <Button appearance="subtle" size="small" icon={<ArrowReplyRegular />} aria-label="回复" title="回复"
              disabled={!props.canReply} onClick={() => props.onReply(message)} />
            <MenuTrigger disableButtonEnhancement>
              <Button appearance="subtle" data-subtle-menu-trigger="true" size="small" icon={<MoreHorizontalRegular />} aria-label="更多消息操作"
                onPointerDown={() => setMenuTarget(undefined)} onFocus={() => { if (!menuOpen) setMenuTarget(undefined); }} />
            </MenuTrigger>
          </span> : null}
        </div>
      </div>
    </div>
    <MenuPopover><MenuList>
      <MenuItem disabled={!props.canReply} onClick={() => props.onReply(message)}>回复</MenuItem>
      {message.text ? <MenuItem onClick={() => props.onCopy(message)}>复制</MenuItem> : null}
      {images.map(({ attachment }, index) => <MenuItem key={attachment.id} onClick={() => props.onOpenImage(attachment.id, message.seq)}>
        {images.length === 1 ? '查看大图' : '查看第 ' + (index + 1) + ' 张图片'}
      </MenuItem>)}
      {own ? <MenuItem disabled={!props.canRecall || recallPending} onClick={() => props.onRecall(message.seq)}>撤回</MenuItem> : null}
    </MenuList></MenuPopover>
  </AppMenu>;
});

interface NoticeRowProps {
  row: Extract<DisplayRow, { kind: 'notice' }>;
  selfName: string;
  peerName: string;
  onProfile: (username: string) => void;
}

const NoticeRow = memo(function NoticeRow({ row, selfName, peerName, onProfile }: NoticeRowProps) {
  const styles = useStyles();
  const name = row.own ? selfName : peerName;
  if (row.system.kind === 'friend_added') return <div className={styles.divider} data-row-key={row.key} data-seq={row.seq} tabIndex={-1}>
    <span className={styles.dividerText}>你们已成为好友</span>
  </div>;
  if (row.system.kind === 'not_friends') return <div className={styles.divider} data-row-key={row.key} data-seq={row.seq} tabIndex={-1}>
    <span className={styles.dividerText}>发送失败，请先添加对方为好友</span>
  </div>;
  return <div className={styles.divider} data-row-key={row.key} data-seq={row.seq} tabIndex={-1}>
    <span className={styles.dividerText}>
      <button className={styles.systemActor} type="button" onClick={() => onProfile(name)}>{row.own ? '你' : name}</button>撤回了一条消息
    </span>
  </div>;
});

export interface MessageListHandle {
  jumpTo(seq: number, media?: string): void;
  toBottom(): void;
}

export interface MessageListViewProps {
  timeline: ChatTimeline;
  conversation: Conversation;
  accountId: string;
  selfName: string;
  selfAvatar: string | null;
  peerName: string;
  peerAvatar: string | null;
  onProfile: (username: string) => void;
  onReply: (message: TimelineMessage) => void;
  onQuoteJump: (sourceSeq: number) => void;
  onRetrySend?: (clientMsgId: string) => void;
  onDiscardSend?: (clientMsgId: string) => void;
  canRecall: boolean;
}

export const MessageListView = forwardRef<MessageListHandle, MessageListViewProps>(function MessageListView(props, ref) {
  const { timeline, conversation, accountId, selfName, selfAvatar, peerName, peerAvatar } = props;
  const styles = useStyles();
  const toast = useAppToast();
  // One clock for every label on this screen, so a divider and its bubbles cannot disagree.
  const now = useCalendarClock();
  const container = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<number>();
  const [highlight, setHighlight] = useState<number>();
  const [viewer, setViewer] = useState<{ id: string; seq: number; open: boolean }>();
  const focusedTarget = useRef<number>();
  const lastScrollTop = useRef(0);
  // A scrollTop write cancels the native fling and the iOS rubber band. These refs keep the
  // content effects out of the way while a finger or momentum owns the scroller.
  const touching = useRef(false);
  const lastScrollAt = useRef(0);
  const atBottom = useRef(true);
  const forcePin = useRef(false);
  const glowTimer = useRef(0);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let settle = 0;
    const start = () => { touching.current = true; window.clearTimeout(settle); };
    const end = () => {
      touching.current = false;
      lastScrollAt.current = performance.now();
      window.clearTimeout(settle);
      // The bounce settles after the finger lifts; shift then, not during the drag.
      settle = window.setTimeout(() => {
        const element = container.current;
        if (!element || !pendingShift.current) return;
        element.scrollTop += pendingShift.current;
        pendingShift.current = 0;
        lastScrollTop.current = element.scrollTop;
      }, 220);
    };
    element.addEventListener('touchstart', start, { passive: true });
    element.addEventListener('touchend', end, { passive: true });
    element.addEventListener('touchcancel', end, { passive: true });
    element.addEventListener('pointerdown', start);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    return () => {
      window.clearTimeout(settle);
      element.removeEventListener('touchstart', start);
      element.removeEventListener('touchend', end);
      element.removeEventListener('touchcancel', end);
      element.removeEventListener('pointerdown', start);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
  }, []);

  const rows = useMemo(() => {
    const body = buildDisplayRows(timeline.messages, { timeZone: browserTimeZone() });
    if (!body.length) return body;
    const edge: DisplayRow = { kind: 'edge', edge: timeline.hasOlder ? 'older' : 'start',
      key: 'edge:' + (timeline.hasOlder ? 'older' : 'start'), at: body[0]!.at };
    return [edge, ...body];
  }, [timeline.hasOlder, timeline.messages]);
  const floating = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = container.current, pill = floating.current;
    if (!root || !pill) return;
    const markers = root.querySelectorAll<HTMLElement>('[data-separator]');
    const messages = root.querySelectorAll<HTMLElement>('[data-message-at]');
    let previous: HTMLElement | undefined;
    let stamp: number | undefined;
    let frame = 0;
    // Both lists are in visual order. The original markers keep their space for scroll anchoring.
    function firstAfter(nodes: NodeListOf<HTMLElement>, edge: number, side: 'top' | 'bottom') {
      let low = 0, high = nodes.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (nodes[mid]!.getBoundingClientRect()[side] <= edge) low = mid + 1;
        else high = mid;
      }
      return low;
    }
    const update = () => {
      frame = 0;
      const box = root.getBoundingClientRect();
      const pin = box.top + 12;
      const index = firstAfter(markers, pin, 'top');
      const marker = markers[index - 1];
      const next = markers[index]?.getBoundingClientRect().top ?? Infinity;
      const message = messages[firstAfter(messages, box.top, 'bottom')];
      const at = message && message.getBoundingClientRect().top < Math.min(next, box.bottom)
        ? Number(message.dataset.messageAt) : Number(marker?.dataset.separatorAt);
      if (previous !== marker) {
        if (previous) previous.style.visibility = '';
        if (marker) marker.style.visibility = 'hidden';
        previous = marker;
      }
      pill.hidden = !marker;
      if (!marker) return;
      if (stamp !== at) {
        pill.textContent = formatMessageStamp(at, now);
        stamp = at;
      }
      pill.style.transform = `translateY(${Math.min(0, next - pin - pill.offsetHeight - 4)}px)`;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    if (pill.parentElement?.nextElementSibling) observer.observe(pill.parentElement.nextElementSibling);
    root.addEventListener('scroll', schedule, { passive: true });
    update();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      root.removeEventListener('scroll', schedule);
      if (previous) previous.style.visibility = '';
    };
  }, [rows, now]);

  const mediaTarget = useRef<string | undefined>(undefined);
  const jumpTo = useCallback((seq: number, media?: string) => {
    mediaTarget.current = media;
    focusedTarget.current = undefined;
    setTarget(seq);
    timelineRef.current.locate(seq);
  }, []);

  useImperativeHandle(ref, () => ({
    jumpTo,
    toBottom() {
      setTarget(undefined);
      const element = container.current;
      if (timelineRef.current.hasNewer) {
        // Wait for the newer page; the pin lands as soon as those rows exist.
        forcePin.current = true;
        void timelineRef.current.load('latest');
      } else if (element) {
        element.scrollTop = element.scrollHeight;
        lastScrollTop.current = element.scrollTop;
      }
      // A programmatic move emits no movement of its own, so the follow state is set here.
      atBottom.current = true;
      timelineRef.current.follow(true);
    },
  }), [jumpTo]);

  function scrolled(): void {
    const element = container.current;
    if (!element) return;
    const movement = element.scrollTop - lastScrollTop.current;
    lastScrollTop.current = element.scrollTop;
    lastScrollAt.current = performance.now();
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
    if (movement !== 0) timeline.scroll(element, movement);
  }

  // One compensation per prepend: when older rows arrive while the reader sits at the top,
  // add exactly the height they inserted. This is a single write, never a per-frame loop.
  const beforeRows = useRef({ height: 0, count: 0 });
  const pendingShift = useRef(0);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const previous = beforeRows.current;
    const grew = rows.length > previous.count;
    if (grew && previous.count > 0 && element.scrollTop < 80) {
      const inserted = element.scrollHeight - previous.height;
      // Writing scrollTop while a finger owns the scroller ends the iOS rubber band mid-drag,
      // so the adjustment waits for the bounce to settle and then keeps the reading anchor.
      if (inserted > 0) {
        if (touching.current) pendingShift.current += inserted;
        else element.scrollTop += inserted;
      }
    }
    beforeRows.current = { height: element.scrollHeight, count: rows.length };
  }, [rows]);

  // Pinning is an explicit intent, never a consequence of being near the bottom: a fling must
  // not turn into a jump, and the iOS bounce must survive. Rows pin only when they actually
  // grew while the viewport sat at the bottom and the scroller has settled.
  const restoring = useRef(timeline.resume);
  const conversationId = conversation.conversation_id;
  const { resumeKey } = timeline;
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    return () => {
      const destination = currentPath().split('?')[0];
      if (!destination || /^\/(?:messages|login|register)(?:\/|$)/.test(destination)) return;
      if (restoring.current) {
        tabResume.save(resumeKey, restoring.current);
        return;
      }
      if (!element.clientHeight || (!timelineRef.current.hasNewer && element.scrollHeight - element.scrollTop - element.clientHeight <= 2)) return;
      const viewport = element.getBoundingClientRect();
      const rows = element.querySelectorAll<HTMLElement>('[data-seq]');
      for (const row of Array.from(rows)) {
        const seq = Number(row.dataset.seq);
        if (!Number.isSafeInteger(seq) || seq <= 0 || seq === Number.MAX_SAFE_INTEGER) continue;
        const rect = row.getBoundingClientRect();
        if (rect.top >= viewport.bottom) break;
        if (rect.bottom <= viewport.top) continue;
        tabResume.save(resumeKey, { conversationId, seq, offset: rect.top - viewport.top });
        break;
      }
    };
  }, [conversationId, resumeKey]);

  const pinCount = useRef(0);
  const lastPinTick = useRef(timeline.pinTick);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const grew = rows.length > pinCount.current;
    // The first filled render has no reader position yet: it opens at the newest row.
    const initial = pinCount.current === 0 && rows.length > 0 && !timeline.hasNewer;
    pinCount.current = rows.length;
    // A send (or the explicit button) pins regardless of where the reader was; ordinary row
    // growth only pins when the viewport already sat at the bottom and the scroller settled.
    const requested = forcePin.current || timeline.pinTick !== lastPinTick.current;
    forcePin.current = false;
    lastPinTick.current = timeline.pinTick;
    const anchor = restoring.current;
    if (anchor) {
      if (timeline.phase !== 'ready' && !requested) return;
      restoring.current = undefined;
      if (!requested && target === undefined && !touching.current) {
        const row = element.querySelector<HTMLElement>(`[data-seq="${anchor.seq}"]`);
        if (row) {
          element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset;
          lastScrollTop.current = element.scrollTop;
          atBottom.current = !timeline.hasNewer && element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
          timeline.follow(atBottom.current);
          return;
        }
      }
    }
    const settled = performance.now() - lastScrollAt.current > 160;
    const pin = requested || initial || (grew && settled && !touching.current && atBottom.current && !timeline.hasNewer);
    if (!pin) return;
    element.scrollTop = element.scrollHeight;
    lastScrollTop.current = element.scrollTop;
  }, [rows, timeline.hasNewer, timeline.pinTick, timeline.phase, timeline.follow, target]);

  // A jump is the only case that moves the scroller towards a row.
  useLayoutEffect(() => {
    if (target === undefined) return;
    const element = container.current;
    const node = element?.querySelector<HTMLElement>('[data-seq="' + target + '"]');
    if (!node) {
      if (timeline.pageError?.direction === 'around') setTarget(undefined);
      return;
    }
    if (focusedTarget.current !== target) {
      focusedTarget.current = target;
      const media = mediaTarget.current ? node.querySelector<HTMLElement>(`[data-media-preview="${CSS.escape(mediaTarget.current)}"]`) : null;
      (media ?? node).scrollIntoView({ block: 'center' });
      media?.animate([{ outline: '3px solid Highlight' }, { outline: '3px solid transparent' }], 1600);
      node.focus({ preventScroll: true });
      setHighlight(target);
      window.clearTimeout(glowTimer.current);
      glowTimer.current = window.setTimeout(() => setHighlight(undefined), 1500);
      setTarget(undefined);
    }
  }, [target, rows, timeline.pageError]);

  const callbacks = useMemo(() => ({
    retry: (message: TimelineMessage) => { if (message.clientMsgId) props.onRetrySend?.(message.clientMsgId); },
    discard: (message: TimelineMessage) => { if (message.clientMsgId) props.onDiscardSend?.(message.clientMsgId); },
    recall: (seq: number) => timelineRef.current.requestRecall(seq),
    copy: (message: TimelineMessage) => {
      void navigator.clipboard.writeText(normalizeMessageEnding(message.text, true)).then(() => toast.success('已复制消息'))
        .catch(() => toast.notify('error', '复制失败', '浏览器没有授予剪贴板权限'));
    },
    openImage: (id: string, seq: number) => setViewer({ id, seq, open: true }),
    quote: (sourceSeq: number, targetSeq: number) => { props.onQuoteJump(sourceSeq); jumpTo(targetSeq); },
  }), [jumpTo, props.onQuoteJump, toast]);

  function renderRow(row: DisplayRow) {
    if (row.kind === 'edge') {
      return <div key={row.key} className={row.edge === 'older' ? styles.hanchor : styles.divider} data-row-key={row.key}>
        {row.edge === 'older'
          ? <Button size="small" appearance="secondary" disabled={Boolean(timeline.busy)} onClick={() => void timeline.load('older')}
            icon={timeline.busy === 'older' ? <Spinner size="tiny" /> : null}>加载更早的消息</Button>
          : <span className={styles.dividerText}>没有更多</span>}
      </div>;
    }
    if (row.kind === 'divider') return <div key={row.key} className={styles.divider} data-row-key={row.key}
      data-separator-at={row.at} data-separator={row.separator}>
      <span className={styles.dividerText}>
        {separatorLabel(row.separator, row.at, { now })}
      </span>
    </div>;
    if (row.kind === 'notice') return <NoticeRow key={row.key} row={row}
      selfName={selfName} peerName={peerName} onProfile={props.onProfile} />;
    return <MessageRow key={row.key} message={row.message} now={now} highlighted={highlight === row.message.seq}
      canReply={conversation.is_friend} canRecall={props.canRecall} recallPending={timeline.recallPending === row.message.seq}
      accountId={accountId} selfName={selfName} selfAvatar={selfAvatar} peerName={peerName} peerAvatar={peerAvatar}
      onProfile={props.onProfile} onReply={props.onReply} onRecall={callbacks.recall} onRetry={callbacks.retry}
      {...(props.onDiscardSend ? { onDiscard: callbacks.discard } : {})}
      onCopy={callbacks.copy} onQuoteJump={callbacks.quote} onOpenImage={callbacks.openImage} />;
  }

  useEffect(() => {
    if (viewer && timeline.messages.some(message => message.seq === viewer.seq && message.is_recalled)) setViewer(undefined);
  }, [timeline.messages, viewer]);

  const empty = timeline.phase === 'ready' && timeline.messages.length === 0;

  return <>
    <div className={styles.scroller} ref={container} onScroll={scrolled} aria-label="消息历史" aria-busy={Boolean(timeline.busy)}>
      <div className={styles.clockLayer} aria-hidden="true">
        <span ref={floating} hidden className={styles.dividerText} data-floating-time="" />
      </div>
      <div data-history-body="">
      {timeline.phase === 'loading' ? <LoadingState label="正在加载历史" /> : null}
      {timeline.phase === 'error' ? <ErrorState message={timeline.problem || '历史消息加载失败'} onRetry={() => void timeline.load('latest')} /> : null}
      {empty ? <EmptyState title="发条消息开始聊天" description={conversation.is_friend ? '按 Enter 发送，Shift+Enter 换行' : '重新成为好友后才能发送'} /> : null}
      {rows.map(row => <div key={row.key} className={styles.measuredRow} data-timeline-row={row.key}>
        {renderRow(row)}
      </div>)}
      </div>
    </div>
    {timeline.pageError ? <ErrorState message={timeline.pageError.message}
      onRetry={() => { const error = timeline.pageError!; if (error.direction === 'around') setTarget(error.seq); void timeline.load(error.direction, error.seq); }} /> : null}
    {viewer ? <ImageViewer key={viewer.id} id={viewer.id} open={viewer.open}
      onClose={() => setViewer({ ...viewer, open: false })} onExited={() => setViewer(undefined)} /> : null}
  </>;
});
