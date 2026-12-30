/*
 * 时间线使用真实行高和浏览器原生滚动。翻页、显式定位与多选重排按消息身份
 * 一次性校正位置，滚动过程中不逐帧改写 scrollTop。
 */
import { flushSync } from 'react-dom';
import { MessageMenuSlot, ReplyPreview, useMessageBubble, useTemporaryMessage, useHasPluginMessageMenu } from '../plugins/web-slots.tsx';
import { ShortcutMessageItems } from '../plugins/shortcuts.tsx';
import { ReactionStrip, ReactionPicker, moveReactionRows } from './message-reactions.tsx';
import { cancelSendMotion, playSendMotion } from './send-motion.ts';
import {
  Fragment, forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import {
  Button,
  MenuItem, MenuList, MenuPopover, MenuTrigger, Spinner, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import {
  ArrowForwardRegular, ArrowReplyRegular, ArrowUpRegular, ArrowUndoRegular, ChatRegular, CheckmarkRegular, CopyRegular, DeleteRegular,
  ChevronDownRegular, ChevronUpRegular, ImageRegular, MoreHorizontalRegular, StickerAddRegular,
} from '@fluentui/react-icons';
import { placedImages, type SearchRange, type ImageAttachment } from '@closechat/shared/protocol';
import { api, type Conversation } from '../api.ts';
import { currentDeviceKey, openProfileView } from '../secure-projection.ts';
import { currentPath, tabResume, Link } from '../router.tsx';
import { profileHref } from '../route-path.ts';
import { useAppToast } from '../feedback.tsx';
import { AppMenu } from '../surface-motion.tsx';
import { AvatarView, ConfirmDialog, EmptyState, ErrorState, LoadingState } from '../ui.tsx';
import { separatorLabel, type SeparatorKind } from '@closechat/shared/time-format';
import { browserTimeZone, formatMessageStamp, normalizeMessageEnding } from '../format.ts';
import type { ChatTimeline, TimelineMessage } from './chat-timeline.ts';
import { ImageFrame, ReplyImage, ImageViewer, MediaAccess } from './chat-images.tsx';
import { buildDisplayRows, readingShift, type RowExtent, type DisplayRow } from './timeline-rows.ts';
import { TimelineLayout, type HistorySlot } from './timeline-layout.ts';
import { useLargeEmoji } from '../media/sticker-library.ts';
import { bubbleMenuOffset, isBareImageMessage, isLargeEmoji } from './message-presentation.ts';
import { useCalendarClock } from '../calendar-clock.ts';

interface ForwardSourceProfile {
  nickname?: string;
  avatar: string | null;
}

const forwardSourceProfiles = new Map<string, { value: ForwardSourceProfile; at: number }>();
const forwardSourceRequests = new Map<string, Promise<ForwardSourceProfile>>();
const FORWARD_SOURCE_PROFILE_TTL = 30_000;

function fetchForwardSourceProfile(username: string): Promise<ForwardSourceProfile> {
  const cached = forwardSourceProfiles.get(username);
  if (cached && Date.now() - cached.at < FORWARD_SOURCE_PROFILE_TTL) return Promise.resolve(cached.value);
  const pending = forwardSourceRequests.get(username);
  if (pending) return pending;
  const request = (async () => {
    const key = currentDeviceKey();
    if (!key) throw new Error('设备密钥尚未就绪');
    const view = await openProfileView(key, await api.profileOf(username, true));
    const value: ForwardSourceProfile = {
      ...(view.nickname ? { nickname: view.nickname } : {}),
      avatar: view.avatar,
    };
    forwardSourceProfiles.set(username, { value, at: Date.now() });
    return value;
  })().finally(() => { forwardSourceRequests.delete(username); });
  forwardSourceRequests.set(username, request);
  return request;
}

function useForwardSourceProfile(username: string | undefined): ForwardSourceProfile | undefined {
  const [profile, setProfile] = useState<ForwardSourceProfile | undefined>(() =>
    username ? forwardSourceProfiles.get(username)?.value : undefined);
  useEffect(() => {
    if (!username) { setProfile(undefined); return; }
    let cancelled = false;
    const load = (fresh: boolean) => {
      if (fresh) forwardSourceProfiles.delete(username);
      void fetchForwardSourceProfile(username).then(value => {
        if (!cancelled) setProfile(value);
      }).catch(() => { /* 资料不可见时保留消息中的显示名快照，不把行渲染成错误态。 */ });
    };
    const cached = forwardSourceProfiles.get(username);
    if (cached) setProfile(cached.value);
    load(false);
    const refresh = () => load(true);
    window.addEventListener('focus', refresh);
    window.addEventListener('closechat-profile-updated', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
      window.removeEventListener('closechat-profile-updated', refresh);
    };
  }, [username]);
  return profile;
}

const touchMenuQuery = '(pointer: coarse), (max-width: 767px)';
type MenuAnchor = HTMLElement | { contextElement: HTMLElement; getBoundingClientRect: () => DOMRect };

const quoteFeedback = (hover: string, pressed: string) => ({
  '@media (min-width: 768px) and (hover: hover) and (pointer: fine)': {
    ':has(> button:hover)': { backgroundColor: hover },
    ':has(> button:active)': { backgroundColor: pressed },
  },
});

const useStyles = makeStyles({
  scroller: {
    // 滚动条常驻占位：宽度变化会让文字重新换行，行高跟着抖动，测出的高度就失去意义。
    overflowAnchor: 'none', scrollbarGutter: 'stable', flexGrow: 1, overflowY: 'auto', minHeight: 0, padding: '0 16px',
    position: 'relative',
    '@media (max-width: 767px)': {
      marginBottom: 'calc(0px - var(--chat-overlap, 0px))', paddingBottom: 'var(--chat-overlap, 0px)',
      scrollPaddingBottom: 'var(--chat-overlap, 0px)',
    },
  },
  // Use real sizes. Only this list owns anchoring, so native compensation
  // cannot double-apply the same insertion or deletion.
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
  readOnlyRow: { '& .closechat-message-stamp': { visibility: 'visible', opacity: 1 } },
  bubbleRowOwn: { alignSelf: 'flex-end', flexDirection: 'row-reverse' },
  bubbleStack: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, width: 'fit-content' },
  decorated:{display:'flex',alignItems:'center',gap:'6px',maxWidth:'100%',minWidth:0},
  decoratedOwn:{flexDirection:'row-reverse'},
  protectedContent: { userSelect: 'none', ':empty': {
    display: 'inline-block', minWidth: '1em', minHeight: tokens.lineHeightBase300, verticalAlign: 'top',
  } },
  bubbleStackOwn: { alignItems: 'flex-end' },
  avatarButton: { minWidth: '36px', width: '36px', height: '36px', padding: 0, flexShrink: 0 },
  avatarStatic: { minWidth: '36px', width: '36px', height: '36px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  bubble: {
    padding: '8px 12px', borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground2,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: tokens.fontSizeBase300,
    width: 'fit-content', maxWidth: '100%',
    '&[data-sending-motion]': { position: 'relative', zIndex: 5, pointerEvents: 'none' },
  },
  touchBubble: { '@media (pointer: coarse), (max-width: 767px)': {
    userSelect: 'none', WebkitTouchCallout: 'none', '& img': { WebkitUserDrag: 'none' },
  } },
  picker: { padding:0, width:'min(344px, calc(100vw - 16px))', maxWidth:'none', minWidth:0, border:0,
    overflow:'visible',backgroundColor:'transparent',boxShadow:'none',
    '&[data-follow-history]':{pointerEvents:'none','& [data-reaction-surface]':{pointerEvents:'auto'}} },
  systemButton:{border:0,cursor:'pointer',fontFamily:'inherit',':hover':{backgroundColor:tokens.colorNeutralBackground3}},
  systemStack:{display:'flex',flexDirection:'column',alignItems:'center'},
  menu: { maxHeight: 'calc(100dvh - 24px)', overflowY: 'auto' },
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
  menuDanger: { color: tokens.colorPaletteRedForeground1 },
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
  selectedRow: { backgroundColor: tokens.colorNeutralBackground3Selected },
  selectableRow: {
    position: 'relative', alignSelf: 'stretch', maxWidth: 'none', cursor: 'pointer', userSelect: 'none',
    marginInline: '-16px', padding: '4px 16px 4px 46px', marginBlock: '-4px',
    '& button, & a': { pointerEvents: 'none' },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' },
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground3Hover } },
  },
  pick: {
    position: 'absolute', left: '14px', top: '12px', width: '18px', height: '18px', borderRadius: tokens.borderRadiusCircular,
    border: '1px solid ' + tokens.colorNeutralStrokeAccessible, display: 'grid', placeItems: 'center',
  },
  checked: { border: '1px solid ' + tokens.colorBrandBackground, backgroundColor: tokens.colorBrandBackground, color: tokens.colorNeutralForegroundOnBrand },
  selectionStack: { maxWidth: 'min(78%, 33rem)' },
  match: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground2, fontWeight: tokens.fontWeightSemibold },
  forwardSource: {
    display: 'flex', alignItems: 'center', gap: '6px', justifySelf: 'flex-start', minHeight: 0, height: 'auto',
    padding: '2px 4px', margin: '-2px -4px 4px', borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase100, lineHeight: tokens.lineHeightBase100,
    color: tokens.colorNeutralForeground3, fontWeight: tokens.fontWeightRegular, textDecorationLine: 'none',
  },
  forwardSourceLink: {
    cursor: 'pointer',
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover, color: tokens.colorNeutralForeground2 },
    ':active': { backgroundColor: tokens.colorNeutralBackground2Pressed },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '2px' },
  },
  forwardSourceLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  forwardCard: {
    display: 'flex', flexDirection: 'column', gap: '3px', minWidth: '200px', maxWidth: '100%',
    border: 0, background: 'transparent', padding: 0, color: 'inherit', font: 'inherit',
    textAlign: 'left', whiteSpace: 'normal', cursor: 'pointer',
  },
  forwardLine: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: tokens.fontSizeBase200 },
  forwardDivider: { display: 'block', height: '1px', backgroundColor: tokens.colorNeutralStroke2, margin: '6px 0 4px' },
  forwardLabel: { fontSize: tokens.fontSizeBase100, color: tokens.colorNeutralForeground3 },
  systemActor: { border: 0, background: 'none', color: tokens.colorBrandForegroundLink, cursor: 'pointer', padding: 0, font: 'inherit' },
  quote: {
    position: 'relative', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '4px',
    boxSizing: 'border-box', maxWidth: '100%', minWidth: 0, padding: '7px 10px', marginBottom: '6px',
    backgroundColor: tokens.colorNeutralShadowAmbientLighter, borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase200, lineHeight: '18px', whiteSpace: 'normal', textAlign: 'start',
  },
  quotePeer: quoteFeedback(tokens.colorNeutralBackground2Hover, tokens.colorNeutralBackground2Pressed),
  quoteOwn: quoteFeedback(tokens.colorBrandBackground2Hover, tokens.colorBrandBackground2Pressed),
  quoteHeading: { display: 'flex', alignItems: 'baseline', gap: '6px', paddingInlineEnd: '26px', minWidth: 0,
    '& time': { whiteSpace: 'nowrap', flexShrink: 0, opacity: 0.8 } },
  quoteJump: {
    position: 'absolute', inset: 0, display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start',
    backgroundColor: 'transparent', color: 'inherit', border: 0, borderRadius: 'inherit',
    padding: '7px 8px', fontSize: '18px', cursor: 'pointer',
    opacity: 0.75, ':hover': { opacity: 1 },
    ':focus-visible': { outline: '2px solid currentColor', outlineOffset: '-2px' },
    '@media (pointer: coarse), (max-width: 767px)': { insetInlineStart: 'auto', bottom: 'auto', width: '36px', height: '36px' },
  },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  mediaCopy: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  bubbleImage: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', padding: '9px', width: 'max-content', minWidth: 0,
    '& > * + :not([data-reaction-slot])':{marginTop:'7px'},
    '& [data-reaction-strip]':{marginTop:'7px'} },
  bigSymbols: { fontSize:'32px',lineHeight:'1.4', backgroundColor:'transparent', padding:'2px' },
  bubbleBare: {
    padding: 0, backgroundColor: 'transparent', borderRadius: 0,
    // 窄屏没有悬浮操作按钮：透明留白保留点按消息菜单的触区，图片本身仍直接打开查看器。
    '@media (max-width: 767px)': { padding: '6px' },
  },
});

interface MessageRowProps {
  peerId?: string;
  conversationId?: string;
  message: TimelineMessage;
  /** Reference instant for calendar labels; changes only when the local day changes. */
  now: number;
  replyName?: string;
  highlighted: boolean;
  canReply?: boolean;
  canRecall?: boolean;
  recallPending?: boolean;
  accountId: string;
  selfName: string;
  selfAvatar: string | null;
  peerName: string;
  peerAvatar: string | null;
  onProfile?: (username: string, anchor: HTMLElement) => void;
  onReply?: (message: TimelineMessage) => void;
  onRecall?: (seq: number) => void;
  onDelete?: (seq: number) => void;
  onForward?: (seq: number) => void;
  canForward?: boolean;
  canDelete?: boolean;
  deletePending?: boolean;
  selecting?: boolean;
  selected?: boolean;
  ranges?: SearchRange[];
  onStartSelect?: (seq: number) => void;
  onToggleSelect?: (seq: number) => void;
  onOpenGroup?: (groupId: string) => void;
  onRetry?: (message: TimelineMessage) => void;
  onDiscard?: (message: TimelineMessage) => void;
  onCopy?: (message: TimelineMessage) => void;
  onQuoteJump?: (sourceSeq: number, targetSeq: number) => void;
  onOpenImage?: (id: string, seq: number, quote?: boolean) => void;
  onCollectSticker?: (mediaId: string) => void;
  /** Read-only bubbles are shared by chat-record and message-trash previews; capabilities come from available handlers. */
  readOnly?: boolean;
  mediaTicket?:string | undefined;
  displayName?: string;
  avatarOverride?: string | null;
  /** 来源资料主页链接；转发来源与聊天记录发送者通过它走正常资料页隐私投影。 */
  profileLink?: string;
}

export function Highlight({ text, ranges, offset = 0 }: { text: string; ranges: SearchRange[]; offset?: number }) {
  const styles = useStyles();
  let end = 0;
  const parts = [];
  for (const [a, b] of ranges) {
    const start = Math.max(0, a - offset), stop = Math.min(text.length, b - offset);
    if (stop <= start) continue;
    parts.push(text.slice(end, start), <mark key={a} className={styles.match}>{text.slice(start, stop)}</mark>);
    end = stop;
  }
  return <>{parts}{text.slice(end)}</>;
}

type ScrollClock = new (options:{source:HTMLElement; axis:'block'}) => AnimationTimeline;

// Fluent resolves the initial side and viewport collisions. Only the inner
// surface follows subsequent history scroll, independently of flyout motion.
function followHistory(button: HTMLElement, menu: HTMLElement) {
  const history = button.closest<HTMLElement>('[data-message-history]');
  const root = menu.querySelector<HTMLElement>('[data-reaction-surface]');
  const panel = menu.querySelector<HTMLElement>('[data-reaction-picker]');
  if (!history || !root || !panel) return;
  menu.dataset.followHistory = '';
  let origin = button.getBoundingClientRect().top;
  const placement = new DOMMatrixReadOnly(menu.style.transform).m42;
  const clock = (window as Window & {ScrollTimeline?:ScrollClock}).ScrollTimeline;
  let animation:Animation|undefined;
  let baseline = 0, min = 0, max = 0;
  const offset = (top:number) => '0px ' + Math.min(max,Math.max(min,baseline-top)) + 'px';
  const scroll = () => { root.style.translate = offset(history.scrollTop); };
  const update = () => {
    const expanded = panel.dataset.expanded === 'true';
    const dy = expanded ? parseFloat(panel.style.getPropertyValue('--reaction-shift')) || 0 : 0;
    const height = expanded ? parseFloat(panel.style.getPropertyValue('--reaction-height')) || panel.offsetHeight : menu.offsetHeight;
    const range = history.scrollHeight - history.clientHeight;
    baseline = history.scrollTop + button.getBoundingClientRect().top - origin;
    min = 8 - placement - dy;
    max = Math.max(min,innerHeight - 8 - placement - dy - height);
    animation?.cancel();
    history.removeEventListener('scroll',scroll);
    if (clock && range>0) {
      try {
        const stops = [0,baseline-max,baseline-min,range].filter(t=>t>=0 && t<=range);
        const frames = stops.map(t=>({offset:t/range,translate:offset(t)}));
        animation = root.animate(frames,{timeline:new clock({source:history,axis:'block'}),fill:'both'});
        return;
      } catch { /* Some engines only support CSS scroll timelines. */ }
    }
    scroll();
    history.addEventListener('scroll',scroll,{passive:true});
  };
  const resize = new ResizeObserver(update);
  resize.observe(history);
  resize.observe(button);
  const body = history.querySelector('[data-history-body]');
  if (body) resize.observe(body);
  const mode = new MutationObserver(() => {
    // Preserve the last constrained position through expansion and reversal.
    const current = Math.min(max,Math.max(min,baseline-history.scrollTop));
    origin = button.getBoundingClientRect().top - current;
    update();
  });
  mode.observe(panel,{attributes:true,attributeFilter:['data-expanded']});
  update();
  return () => {
    history.removeEventListener('scroll',scroll);
    resize.disconnect();
    mode.disconnect();
    animation?.cancel();
    root.style.removeProperty('translate');
    delete menu.dataset.followHistory;
  };
}

function useMessageMenuScroll(visible:boolean) {
  const [trigger,setTrigger] = useState<Exclude<MenuAnchor,HTMLElement>>();
  const element = useRef<HTMLElement|null>(null);
  const detach = useRef<()=>void>();
  const attach = useCallback((node:HTMLDivElement|null) => {
    if (element.current !== node) {
      detach.current?.();
      detach.current = undefined;
      element.current = node;
    }
  },[]);
  useLayoutEffect(()=>{
    if (element.current) element.current.inert = !visible;
  },[visible]);
  function start(original:EventTarget|null) {
    const button = original instanceof Element ? original.closest('button') : null;
    if (!button || !button.closest('[data-message-history]') || window.matchMedia(touchMenuQuery).matches) {
      setTrigger(undefined);
      return;
    }
    setTrigger({contextElement:button,getBoundingClientRect:()=>button.getBoundingClientRect()});
  }
  const positioning = trigger ? {
    target:trigger,
    onPositioningEnd(event:CustomEvent) {
      if (!(event.target instanceof HTMLElement)) return;
      detach.current?.();
      detach.current = followHistory(trigger.contextElement,event.target);
    },
  } : {};
  return {start,attach,positioning};
}

interface ActionHandle {
  show: (target: MenuAnchor) => void;
  trigger: () => void;
  close: () => void;
}

// Keep the mounted row as a stable child across opening, selection and dismissal.
const MessageActionMenu = forwardRef<ActionHandle, {
  children: React.ReactElement;
  actions: React.ReactElement;
  target: import('../reactions.ts').Target | undefined;
  selecting: boolean;
}>(function MessageActionMenu({children,actions,target,selecting},ref) {
  const styles = useStyles();
  const [anchor, setAnchor] = useState<MenuAnchor>();
  const [open,setOpen] = useState(false);
  const visible = open && !selecting;
  const scroll = useMessageMenuScroll(visible);
  const close = () => setOpen(false);
  useImperativeHandle(ref,()=>({
    show(next) { setAnchor(next); setOpen(true); },
    trigger() { if (!open) setAnchor(undefined); },
    close,
  }),[open]);
  useEffect(()=>{ if (selecting) setOpen(false); },[selecting]);
  return <AppMenu open={visible} onOpenChange={(event, data) => {
    if (data.open && target) scroll.start(event.target);
    setOpen(data.open);
  }}
    positioning={anchor && !(anchor instanceof HTMLElement)
      ? {target:anchor,position:'below',align:'center',offset:6,overflowBoundaryPadding:8}
      : {...(anchor ? {target:anchor,align:'center' as const} : target ? scroll.positioning : {}),overflowBoundaryPadding:8}}>
    {children}
    <MenuPopover className={target ? styles.picker : styles.menu}
      ref={scroll.attach}
      data-bubble-menu={anchor ? anchor instanceof HTMLElement ? 'bubble' : 'point' : 'trigger'}>
      {target ? <ReactionPicker {...target} close={close}>{actions}</ReactionPicker> : actions}
    </MenuPopover>
  </AppMenu>;
});

/* 一行只按自己的数据重渲染：输入框里的每个字都不该碰到这里。 */
const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { message:source, now, highlighted, recallPending, accountId, selfName, selfAvatar, peerName, peerAvatar } = props;
  const contribution=useMessageBubble(source,!props.readOnly && !props.selecting,props.readOnly);
  // Render through the normal row without writing the revealed content into history or forwarding it to actions.
  const message=contribution.temporary ? {...source,...contribution.temporary.content} : source;
  // 浏览器夹具可安装的只读探针：验证拖动会话宽度时消息行没有整列重渲染。生产环境默认不存在。
  const rowRenderProbe = typeof window === 'undefined' ? undefined
    : (window as Window & { __closechatRowRenderProbe?: (seq: number) => void }).__closechatRowRenderProbe;
  rowRenderProbe?.(message.seq);
  const styles = useStyles();
  const own = message.own;
  const name = props.displayName ?? (own ? selfName : peerName);
  const avatarSrc = props.avatarOverride !== undefined ? props.avatarOverride : own ? selfAvatar : peerAvatar;
  const avatarContent = <AvatarView name={name} src={avatarSrc} size={32} />;
  const avatar = props.profileLink
    ? <Link to={props.profileLink} className={styles.avatarStatic} label={'查看 ' + name + ' 的主页'}>{avatarContent}</Link>
    : props.readOnly || props.selecting || !props.onProfile
      ? <span className={styles.avatarStatic} aria-hidden="true">{avatarContent}</span>
      : <Button appearance="subtle" className={styles.avatarButton} aria-label={'查看 ' + name + ' 的资料'}
        disabled={!name} onClick={event => props.onProfile?.(name,event.currentTarget)}>
        {avatarContent}
      </Button>;
  const quote = message.reply_to;
  const quoteName = props.replyName ?? (quote?.sender_account_id === accountId ? selfName : peerName);
  const images = placedImages(message);
  const emoji = !message.reply_to && !message.forward_group && !message.protected_by && isLargeEmoji(message.text)
    && images.every(({attachment}) => attachment.lottie);
  const large = useLargeEmoji(emoji || !!images[0]?.attachment.lottie);
  const bareImage = isBareImageMessage(message) && (!images[0]?.attachment.lottie || large);
  const bigSymbols = emoji && large && !bareImage;
  const after = (index:number) => {
    const entry = images[index];
    return entry ? entry.offset + (entry.attachment.lottie?.alt.length ?? 0) : 0;
  };
  const forwardSource = message.forward_source;
  const forwardSourceMode = forwardSource?.source_mode
    ?? (forwardSource?.account_username ? 'live' : 'snapshot');
  const forwardProfile = useForwardSourceProfile(forwardSourceMode === 'live' ? forwardSource?.account_username : undefined);
  const forwardSourceName = forwardSource
    ? (forwardSourceMode === 'live' ? forwardProfile?.nickname ?? forwardSource.display_name : forwardSource.display_name)
    : '';
  const forwardSourceAvatar = forwardSource
    ? (forwardSourceMode === 'live' ? forwardProfile?.avatar ?? null : forwardSource.avatar ?? null)
    : null;
  const forwardSourceUsername = forwardSource?.account_username;
  const forwardSourceHref = forwardSourceUsername ? profileHref(forwardSourceUsername) : undefined;
  const menu = useRef<ActionHandle>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const press = useRef<{ timer: number; x: number; y: number; id: number }>();
  const suppressTap = useRef(false);
  const releaseClickGuard = useRef<{ swallow: (event: MouseEvent) => void; down: () => void; release: (event: PointerEvent) => void; timer?: number }>();
  const clearPress = useCallback(() => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = undefined;
  }, []);
  const clearReleaseClickGuard = useCallback(() => {
    const guard = releaseClickGuard.current;
    if (!guard) return;
    window.clearTimeout(guard.timer);
    window.removeEventListener('click', guard.swallow, true);
    window.removeEventListener('pointerdown', guard.down, true);
    window.removeEventListener('pointerup', guard.release, true);
    window.removeEventListener('pointercancel', guard.release, true);
    releaseClickGuard.current = undefined;
  }, []);
  const guardReleaseClick = useCallback((pointer: number) => {
    clearReleaseClickGuard();
    const swallow = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      suppressTap.current = false;
      clearReleaseClickGuard();
    };
    const down = () => clearReleaseClickGuard();
    const release = (event: PointerEvent) => {
      const guard = releaseClickGuard.current;
      if (guard && event.pointerId === pointer) {
        window.clearTimeout(guard.timer);
        guard.timer = window.setTimeout(clearReleaseClickGuard, 1200);
      }
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('click', swallow, true);
    window.addEventListener('pointerdown', down, true);
    releaseClickGuard.current = { swallow, down, release };
  }, [clearReleaseClickGuard]);
  const hasPluginMessageMenu = useHasPluginMessageMenu();
  const sent = message.status === 'sent';
  const selecting = Boolean(props.selecting);
  const selectable = selecting && sent && !message.is_recalled && !!props.onToggleSelect;
  useEffect(() => clearPress, [clearPress, selecting, message.seq, sent]);
  useEffect(() => clearReleaseClickGuard, [clearReleaseClickGuard]);
  const copy = (text: string, offset: number) => props.ranges
    ? <Highlight text={text} ranges={props.ranges} offset={offset} /> : text;
  const target = props.conversationId && sent && !source.is_recalled && !props.readOnly
    ? {conversation:props.conversationId,seq:source.seq} : undefined;
  const hasMenuActions = Boolean(sent && !selecting && (
    props.onReply || (props.onCopy && message.text) || props.onForward
    || (images.length > 0 && (props.onOpenImage || props.onCollectSticker)) || (own && props.onRecall)
    || props.onStartSelect || props.onDelete || hasPluginMessageMenu || (message.forward_group?.group_id && props.onOpenGroup)
  ));
  function openFromBubble(bubble: HTMLElement, point?: { x: number; y: number }) {
    if (!hasMenuActions) return;
    const history = bubble.closest('[data-message-history]');
    let anchor: MenuAnchor = bubble;
    if (history && window.matchMedia(touchMenuQuery).matches) {
      const rect = bubble.getBoundingClientRect();
      const bounds = history.getBoundingClientRect();
      const view = window.visualViewport;
      const top = view?.offsetTop ?? 0;
      const offsetY = bubbleMenuOffset(rect, {
        top: Math.max(top, bounds.top),
        bottom: Math.min(top + (view?.height ?? window.innerHeight), bounds.bottom),
      }, point?.y);
      if (offsetY !== undefined) {
        const offsetX = point ? point.x - rect.left : rect.width / 2;
        anchor = { contextElement: bubble, getBoundingClientRect: () => {
          const current = bubble.getBoundingClientRect();
          return new DOMRect(current.left + offsetX, current.top + offsetY, 0, 0);
        } };
      }
    }
    bubble.focus({ preventScroll: true });
    menu.current?.show(anchor);
  }
  const actions = <MenuList>
      {props.onReply ? <MenuItem icon={<ArrowReplyRegular />} disabled={Boolean(!props.canReply)}
        onClick={() => props.onReply?.(source)}>回复</MenuItem> : null}
      {sent && !props.readOnly ? <MessageMenuSlot message={source} /> : null}
      {sent && !props.readOnly && !message.protected_by ? <ShortcutMessageItems text={message.text} /> : null}
      {!message.protected_by && props.onCopy && message.text ? <MenuItem icon={<CopyRegular />} onClick={() => props.onCopy?.(message)}>复制</MenuItem> : null}
      {props.onForward ? <MenuItem icon={<ArrowForwardRegular />} disabled={!props.canForward} onClick={() => props.onForward?.(message.seq)}>转发</MenuItem> : null}
      {images.map(({ attachment }, index) => props.onOpenImage ? <MenuItem key={attachment.id} icon={<ImageRegular />} onClick={() => props.onOpenImage?.(attachment.id, message.seq)}>
        {attachment.lottie ? '查看贴纸 ' + attachment.lottie.alt : attachment.presentation === 'sticker'
          ? images.length === 1 ? '查看动画表情' : '查看第 ' + (index + 1) + ' 个动画表情'
          : images.length === 1 ? '查看大图' : '查看第 ' + (index + 1) + ' 张图片'}
      </MenuItem> : null)}
      {sent && !message.protected_by && props.onCollectSticker ? images.filter(entry => !entry.attachment.lottie).map(({ attachment }, index) => <MenuItem key={'sticker:' + attachment.id}
        icon={<StickerAddRegular />} onClick={() => props.onCollectSticker?.(attachment.id)}>
        {images.length === 1 ? '添加到表情' : '添加第 ' + (index + 1) + ' 张到表情'}
      </MenuItem>) : null}
      {own && props.onRecall ? <MenuItem icon={<ArrowUndoRegular />} disabled={Boolean(!props.canRecall || recallPending)} onClick={() => props.onRecall?.(message.seq)}>撤回</MenuItem> : null}
      {!message.protected_by && message.forward_group?.group_id && props.onOpenGroup ? <MenuItem icon={<ChatRegular />} onClick={() => props.onOpenGroup?.(message.forward_group!.group_id)}>打开聊天记录</MenuItem> : null}
      {props.onStartSelect ? <MenuItem icon={<CheckmarkRegular />} onClick={() => { menu.current?.close(); props.onStartSelect?.(message.seq); }}>选择消息</MenuItem> : null}
      {props.onDelete ? <MenuItem icon={<DeleteRegular />} className={styles.menuDanger} disabled={Boolean(!props.canDelete || props.deletePending)} onClick={() => setDeleteOpen(true)}>删除</MenuItem> : null}
    </MenuList>;
  return <><MessageActionMenu ref={menu} actions={actions} selecting={selecting} target={props.canReply ? target : undefined}>
    <div className={mergeClasses(styles.bubbleRow, styles.messageInteractive, own && styles.bubbleRowOwn, highlighted && styles.highlighted,
      selectable && styles.selectableRow, selectable && props.selected && styles.selectedRow)}
      role={selectable ? 'checkbox' : undefined} aria-checked={selectable ? !!props.selected : undefined}
      onClickCapture={selectable ? event => {
        event.preventDefault();
        event.stopPropagation();
        props.onToggleSelect?.(message.seq);
      } : undefined}
      onPointerDownCapture={() => { suppressTap.current = false; }}
      onKeyDown={selectable ? event => {
        if (event.key !== ' ' && event.key !== 'Enter') return;
        event.preventDefault();
        if (!event.repeat) props.onToggleSelect?.(message.seq);
      } : undefined}
      tabIndex={selectable ? 0 : -1} data-message-at={message.at} data-seq={message.seq} data-row-key={message.key}
      data-incoming={own ? undefined : ''}
      data-send-state={message.status} data-awaiting-reply={message.awaitingReplyProjection}>
      {selectable ? <span aria-hidden="true" data-selection-check className={mergeClasses(styles.pick, props.selected && styles.checked)}>
        {props.selected ? <CheckmarkRegular /> : null}
      </span> : null}
      {avatar}
      <div className={mergeClasses(styles.bubbleStack, own && styles.bubbleStackOwn, selectable && styles.selectionStack)}
      >
        <div className={mergeClasses(styles.decorated,own && styles.decoratedOwn)}>
        <div data-message-bubble="" className={mergeClasses(styles.bubble, hasMenuActions && styles.touchBubble, own && styles.bubbleOwn, images.some(entry => !entry.attachment.lottie) && !images.some(entry => entry.attachment.lottie) && styles.bubbleImage, bareImage && styles.bubbleBare, bigSymbols && styles.bigSymbols, contribution.className)}
          tabIndex={hasMenuActions ? 0 : undefined} aria-haspopup={hasMenuActions ? 'menu' : undefined}
          onClickCapture={event => {
            if (suppressTap.current) { suppressTap.current = false; event.preventDefault(); event.stopPropagation(); return; }
            if (selecting || !hasMenuActions) return;
            if (!window.matchMedia(touchMenuQuery).matches) return;
            if (event.target instanceof Element && event.target.closest('button, a, [data-reply-to]')) return;
            const selection = window.getSelection();
            if (selection?.rangeCount && !selection.isCollapsed) {
              // 选取聊天记录时保留原生操作。编辑器中的草稿选区不占用气泡的点击。
              const node = selection.getRangeAt(0).commonAncestorContainer;
              if (!(node instanceof Element ? node : node.parentElement)?.closest('[data-chat-composer] [contenteditable="true"]')) return;
            }
            event.preventDefault();
            event.stopPropagation();
            openFromBubble(event.currentTarget, event.detail ? { x: event.clientX, y: event.clientY } : undefined);
          }} onKeyDown={event => {
            if (!hasMenuActions) return;
            if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'ContextMenu')) return;
            event.preventDefault();
            openFromBubble(event.currentTarget);
          }}
          onContextMenu={event => {
            if (hasMenuActions && window.matchMedia(touchMenuQuery).matches) event.preventDefault();
          }}
          onPointerDown={event => {
            clearPress();
            if (event.target instanceof Element && event.target.closest('[data-reaction-strip]')) return;
            if (!hasMenuActions || !event.isPrimary || event.button !== 0 || !window.matchMedia(touchMenuQuery).matches) return;
            const bubble = event.currentTarget;
            const { clientX: x, clientY: y, pointerId: id } = event;
            const timer = window.setTimeout(() => {
              press.current = undefined;
              if (!bubble.isConnected) return;
              suppressTap.current = true;
              // 长按打开菜单后，松手会产生一次 click；必须在到达 Fluent 菜单的
              // document 捕获监听前吞掉，否则刚打开的菜单会被当成外部点击关闭。
              guardReleaseClick(id);
              openFromBubble(bubble, { x, y });
            }, 480);
            press.current = { timer, x, y, id };
          }}
          onPointerMove={event => {
            const start = press.current;
            if (!start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 10) return;
            clearPress();
            suppressTap.current = true;
          }}
          onPointerUp={clearPress} onPointerCancel={clearPress} onPointerLeave={clearPress}>
          {forwardSource ? (forwardSourceHref && !selecting ? (
            <Link to={forwardSourceHref} className={mergeClasses(styles.forwardSource, styles.forwardSourceLink)} data-forward-source={forwardSourceMode}
              label={'查看 ' + forwardSourceName + ' 的主页'}>
              <AvatarView name={forwardSourceName} src={forwardSourceAvatar} size={20} />
              <span className={styles.forwardSourceLabel}>转发自 {forwardSourceName}</span>
            </Link>
          ) : (
            <span className={styles.forwardSource} data-forward-source={forwardSourceMode}>
              <AvatarView name={forwardSourceName} src={forwardSourceAvatar} size={20} />
              <span className={styles.forwardSourceLabel}>转发自 {forwardSourceName}</span>
            </span>
          )) : null}
          {contribution.body!==undefined ? <span className={styles.protectedContent}>{contribution.body}</span> : message.forward_group ? (
            <button type="button" className={styles.forwardCard} tabIndex={selecting ? -1 : undefined}
              data-forward-card={message.forward_group.group_id || 'closed'}
              disabled={Boolean(contribution.temporary) || (!message.forward_group.group_id && !props.selecting) || Boolean(props.readOnly && !props.onOpenGroup)}
              aria-label={contribution.temporary ? '聊天记录预览' : message.forward_group.group_id ? '打开聊天记录' : '聊天记录已达可打开层级上限'}
              onClick={() => {
                if (message.forward_group?.group_id) props.onOpenGroup?.(message.forward_group.group_id);
              }}>
              {message.forward_group.preview.map((line, index) => <span key={index} className={styles.forwardLine}>
                <strong>{line.name}：</strong>{line.text}
              </span>)}
              <span className={styles.forwardDivider} />
              <span className={styles.forwardLabel}>{message.forward_group.depth >= 3 ? '聊天记录（已达打开层级上限）' : '聊天记录'}</span>
            </button>
          ) : <>
            {quote && <div className={mergeClasses(styles.quote, own ? styles.quoteOwn : styles.quotePeer)} data-reply-to={quote.reply_to_msg_id}>
              {message.reply_recalled ? '原消息已撤回' : <>
                <div className={styles.quoteHeading}>
                  <span className={styles.ellipsis}>{quoteName}</span>
                  {quote.at && <time>{formatMessageStamp(quote.at, now)}</time>}
                </div>
                <MediaAccess.Provider value={props.mediaTicket ?? contribution.temporary?.ticket}>
                  {(!quote.image || quote.quote_text) && <span className={styles.ellipsis}>
                    <ReplyPreview reply={quote} showMedia={!quote.image} />
                  </span>}
                  {quote.image && !quote.protected_by && <ReplyImage image={quote.image}
                    {...(sent && !selecting && props.onOpenImage && !props.readOnly
                      ? { onOpen: () => props.onOpenImage!(quote.image!.id, message.seq, true) } : {})} />}
                </MediaAccess.Provider>
                {!selecting && props.onQuoteJump && <button type="button" className={styles.quoteJump} aria-label="定位原消息"
                  onClick={() => props.onQuoteJump?.(message.seq, quote.reply_to_msg_id)}>
                  <ArrowUpRegular />
                </button>}
              </>}
            </div>}
            {images.map(({ attachment, offset }, index) => {
              const text = message.text.slice(after(index - 1), offset);
              const sourceId = !sent && attachment.lottie && message.stickerSources?.[index];
              const preview = sourceId ? {...attachment,id:sourceId} : attachment;
              // A pack preview and the committed attachment have different media IDs.
              // Keep the placement mounted across ACK. Removing its box even within
              // one commit lets WebKit clamp the scroller before the replacement.
              const item = attachment.lottie;
              const slot = item ? 'sticker:' + item.pack + ':' + item.item : attachment.id;
              return <Fragment key={slot + ':' + index}>
                {text ? <span data-send-text className={styles.mediaCopy}>{copy(text, after(index - 1))}</span> : null}
                <MediaAccess.Provider value={props.mediaTicket??contribution.temporary?.ticket}>
                {sent && props.onOpenImage ? <ImageFrame attachment={attachment} passive={selecting} inline={!!attachment.lottie && !bareImage}
                  onOpen={() => props.onOpenImage!(attachment.id, message.seq)} />
                  : <ImageFrame attachment={preview} inline={!!attachment.lottie && !bareImage} />}
                </MediaAccess.Provider>
              </Fragment>;
            })}
            {message.text.length > after(images.length - 1) ? <span data-send-text className={styles.mediaCopy}>
              {copy(message.text.slice(after(images.length - 1)), after(images.length - 1))}
            </span> : null}
          </>}
          {target && <ReactionStrip {...target} own={own} disabled={selecting || !props.canReply} bare={bareImage || bigSymbols}
            people={[{id:accountId,name:selfName,avatar:selfAvatar},{id:props.peerId ?? '',name:peerName,avatar:peerAvatar}]}/>}
        </div>
        {contribution.adornment}
        </div>
        <div data-message-meta className={mergeClasses(styles.bubbleMeta, own && styles.bubbleMetaOwn)}>
          {/* 精确时间只在桌面端悬浮时出现：移动端没有指针，靠分隔条定位即可。 */}
          <time className={mergeClasses(styles.messageStamp, 'closechat-message-stamp')}
            dateTime={Number.isFinite(message.at) ? new Date(message.at).toISOString() : undefined}>
            {formatMessageStamp(message.at, now)}
          </time>
          {!props.readOnly && (message.status === 'uploading' || message.status === 'sending')
            ? <span role="status" className={styles.bubbleSpinner}
              aria-label={message.status === 'uploading' && images.some(item => item.attachment.presentation !== 'sticker') ? '正在上传图片' : '正在发送消息'}>
              <Spinner size="tiny" />
            </span> : null}
          {!props.readOnly && message.status === 'failed' ? <>
            <button type="button" className={styles.retry} disabled={!props.canReply}
              onClick={() => props.onRetry?.(message)}>发送失败，点击重试</button>
            {props.onDiscard ? <button type="button" className={styles.retry} onClick={() => props.onDiscard!(message)}>删除</button> : null}
          </> : null}
          {sent && !selecting && (props.onReply || hasMenuActions) ? <span className={mergeClasses(styles.messageActions, 'closechat-message-actions')}>
            {props.onReply ? <Button appearance="subtle" size="small" icon={<ArrowReplyRegular />} aria-label="回复" title="回复"
              disabled={Boolean(!props.canReply)} onPointerDown={event => event.preventDefault()}
              onClick={() => props.onReply?.(source)} /> : null}
            {hasMenuActions ? <MenuTrigger disableButtonEnhancement>
              <Button appearance="subtle" data-subtle-menu-trigger="true" size="small" icon={<MoreHorizontalRegular />} aria-label="更多消息操作"
                onPointerDown={() => menu.current?.trigger()}
                onFocus={() => menu.current?.trigger()} />
            </MenuTrigger> : null}
          </span> : null}
        </div>
      </div>
    </div>
    {/* 退场期间仍保留菜单，但不能让 Fluent 菜单项在鼠标移动时重新聚焦。 */}
  </MessageActionMenu>
  {props.onDelete ? <ConfirmDialog open={deleteOpen} options={{
    title: '删除消息',
    message: '删除后消息会从你的聊天中移除并进入设置中的消息回收站，不会影响对方的聊天记录。',
    confirmLabel: '删除',
    danger: true, busy: Boolean(props.deletePending),
  }} onCancel={() => setDeleteOpen(false)} onConfirm={() => { setDeleteOpen(false); props.onDelete?.(message.seq); }} /> : null}
  </>;
});

export function ReadOnlyMessage({ message, now, ranges, senderName, replyName, avatar = null, onOpenGroup, onCopy, onOpenImage, mediaTicket }: {
  mediaTicket?:string | undefined;
  replyName?: string;
  message: TimelineMessage; now: number; ranges?: SearchRange[]; senderName: string; avatar?: string | null;
  onOpenGroup?: (groupId: string) => void;
  onCopy?: (message: TimelineMessage) => void;
  onOpenImage?: (id: string, seq: number) => void;
}) {
  const senderMode = message.forward_sender_source_mode
    ?? (message.forward_sender_account_username ? 'live' : 'snapshot');
  const liveSender = useForwardSourceProfile(senderMode === 'live' ? message.forward_sender_account_username : undefined);
  const resolvedName = senderMode === 'live' ? liveSender?.nickname ?? senderName : senderName;
  const resolvedAvatar = senderMode === 'live' ? liveSender?.avatar ?? avatar : avatar;
  const profileLink = message.forward_sender_account_username
    ? profileHref(message.forward_sender_account_username) : undefined;
  // 只传当前语境真正可用的动作；菜单会按传入的能力动态裁剪，而不是另造一套简化消息行。
  return <MessageRow mediaTicket={mediaTicket} message={message} now={now} {...(ranges ? { ranges } : {})} highlighted={false} accountId=""
    selfName={resolvedName} selfAvatar={resolvedAvatar} peerName={resolvedName} peerAvatar={resolvedAvatar} readOnly
    displayName={resolvedName} avatarOverride={resolvedAvatar}
    {...(replyName !== undefined ? { replyName } : {})}
    {...(profileLink ? { profileLink } : {})}
    {...(onOpenGroup ? { onOpenGroup } : {})}
    {...(onCopy ? { onCopy } : {})}
    {...(onOpenImage ? { onOpenImage } : {})} />;
}
export function TimelineDivider({ separator, at, now }: { separator: SeparatorKind; at: number; now: number }) {
  const styles = useStyles();
  return <div className={styles.divider} data-separator-at={at} data-separator={separator}>
    <span className={styles.dividerText}>{separatorLabel(separator, at, { now })}</span>
  </div>;
}

/** 聊天与转发记录共用同一吸顶时钟判定，时间分隔行保持原位参与滚动锚定。 */
export function useTimelineClock(container: { readonly current: HTMLElement | null }, rows: unknown, now: number) {
  const floating = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = container.current, pill = floating.current;
    if (!root || !pill) return;
    const markers = root.querySelectorAll<HTMLElement>('[data-separator]');
    const messages = root.querySelectorAll<HTMLElement>('[data-message-at]');
    let previous: HTMLElement | undefined;
    let stamp: number | undefined;
    let frame = 0;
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
  return floating;
}


interface NoticeRowProps {
  accountId: string;
  selfAvatar: string | null;
  peerAvatar: string | null;
  conversation: Conversation;
  selecting: boolean;
  row: Extract<DisplayRow, { kind: 'notice' }>;
  selfName: string;
  peerName: string;
  onProfile: (username: string, anchor: HTMLElement) => void;
}

const NoticeRow = memo(function NoticeRow({ row, conversation, selecting, accountId, selfName, selfAvatar, peerName, peerAvatar, onProfile }: NoticeRowProps) {
  const styles = useStyles();
  const name = row.own ? selfName : peerName;
  const [open,setOpen] = useState(false);
  const scroll = useMessageMenuScroll(open && !selecting && conversation.is_friend);
  if (row.system.kind === 'friend_added') {
    const target = {conversation:conversation.conversation_id,seq:row.seq};
    const disabled = selecting || !conversation.is_friend;
    return <div className={mergeClasses(styles.divider,styles.systemStack)} data-row-key={row.key} data-seq={row.seq} tabIndex={-1}>
      <AppMenu open={open && !disabled} positioning={scroll.positioning} onOpenChange={(event,data) => {
        if (data.open) scroll.start(event.target);
        setOpen(data.open);
      }}>
        <MenuTrigger disableButtonEnhancement>
          <button type="button" className={mergeClasses(styles.dividerText,styles.systemButton)} disabled={disabled}>你们已成为好友</button>
        </MenuTrigger>
        <MenuPopover ref={scroll.attach} className={styles.picker} data-bubble-menu="notice">
          <ReactionPicker {...target} close={() => setOpen(false)}/>
        </MenuPopover>
      </AppMenu>
      <ReactionStrip {...target} disabled={disabled} bare people={[{id:accountId,name:selfName,avatar:selfAvatar},
        {id:conversation.peer_account_id,name:peerName,avatar:peerAvatar}]}/>
    </div>;
  }
  if (row.system.kind === 'not_friends') return <div className={styles.divider} data-row-key={row.key} data-seq={row.seq} tabIndex={-1}>
    <span className={styles.dividerText}>发送失败，请先添加对方为好友</span>
  </div>;
  return <div className={styles.divider} data-row-key={row.key} data-seq={row.seq} tabIndex={-1}>
    <span className={styles.dividerText}>
      <button className={styles.systemActor} type="button" onClick={event => onProfile(name,event.currentTarget)}>{row.own ? '你' : name}</button>撤回了一条消息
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
  onProfile: (username: string, anchor: HTMLElement) => void;
  onReply: (message: TimelineMessage) => void;
  onQuoteJump: (sourceSeq: number) => void;
  onRetrySend?: (clientMsgId: string) => void;
  onDiscardSend?: (clientMsgId: string) => void;
  canRecall: boolean;
  canDelete: boolean;
  onDelete: (seq: number) => void;
  onRecall: (seq: number) => void;
  canOperate: (row:TimelineMessage,type:import('@closechat/shared/plugins').MessageOperation['type'])=>boolean;
  onForward: (seq: number) => void;
  onCollectSticker?: (mediaId: string) => void;
  selecting: boolean;
  selectedSeqs: ReadonlySet<number>;
  onStartSelect: (seq: number) => void;
  onToggleSelect: (seq: number) => void;
  onOpenGroup: (groupId: string) => void;
}

// Keep viewer transitions local. A click must not reconcile the entire timeline or
// mark hidden messages read while the exit animation is still covering the scroller.
type ViewerHandle = { open(id: string, seq: number, quote?: boolean): void };
const TimelineViewer = forwardRef<ViewerHandle, {
  container: React.RefObject<HTMLDivElement>;
  timeline: ChatTimeline;
  rows: readonly HistorySlot[];
  onCollectSticker: MessageListViewProps['onCollectSticker'];
}>(function TimelineViewer({container, timeline, rows, onCollectSticker}, ref) {
  const [viewer, setViewer] = useState<{ id: string; seq: number; open: boolean; quote: boolean }>();
  useImperativeHandle(ref, () => ({open: (id, seq, quote = false) => setViewer({id,seq,quote,open:true})}), []);
  const covered = !!viewer;
  const reportWindow = timeline.reading.reportWindow;
  const trackUnread = timeline.reading.tracking;
  useLayoutEffect(() => {
    const root = container.current;
    if (!root || !trackUnread || covered || timeline.phase !== 'ready') return;
    const intersecting = new Set<HTMLElement>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (entry.isIntersecting && entry.intersectionRect.height > 0) intersecting.add(node);
        else intersecting.delete(node);
      }
      const incoming: number[] = [];
      let first = Infinity, last = 0;
      for (const node of intersecting) {
        const seq = Number(node.dataset.seq);
        if (!node.isConnected || !Number.isSafeInteger(seq) || seq <= 0 || seq === Number.MAX_SAFE_INTEGER) continue;
        first = Math.min(first, seq);
        last = Math.max(last, seq);
        if (node.hasAttribute('data-incoming')) incoming.push(seq);
      }
      if (last) reportWindow({ first, last, incoming });
    }, { root, rootMargin: '-8px 0px', threshold: [0, 0.01] });
    for (const node of root.querySelectorAll<HTMLElement>('[data-message-at][data-seq]')) observer.observe(node);
    return () => observer.disconnect();
  }, [reportWindow, rows, timeline.phase, trackUnread, covered, container]);

  const viewed=viewer && timeline.messages.find(message=>message.seq===viewer.seq);
  const temporary=useTemporaryMessage(viewed);
  const viewerTicket=temporary?.ticket;
  const content=temporary?.content ?? viewed;
  const unavailable = Boolean((viewer && !viewed) || viewed?.is_recalled || (viewed?.protected_by && !viewerTicket)
    || (viewer?.quote && (content?.reply_recalled || content?.reply_to?.image?.id !== viewer.id)));
  useLayoutEffect(() => {
    if (!viewer) return;
    const close = () => setViewer(undefined);
    window.addEventListener('closechat:invalidate', close);
    if (unavailable) close();
    return () => window.removeEventListener('closechat:invalidate', close);
  }, [unavailable, viewer]);
  if (!viewer || unavailable || !viewed) return null;
  const media = viewer.quote ? undefined : placedImages(viewed).find(({attachment}) => attachment.id === viewer.id)?.attachment;
  return <MediaAccess.Provider value={viewerTicket}>
    <ImageViewer key={viewer.id} id={viewer.id} open={viewer.open} sticker={viewer.quote ? content?.reply_to?.reply_media === 'sticker' : media?.presentation === 'sticker'}
      onClose={() => setViewer({ ...viewer, open: false })} onExited={() => setViewer(undefined)}
      {...(!viewed.protected_by && media && !media.lottie && onCollectSticker ? { onCollect: () => onCollectSticker(viewer.id) } : {})} />
  </MediaAccess.Provider>;
});

export const MessageListView = forwardRef<MessageListHandle, MessageListViewProps>(function MessageListView(props, ref) {
  const { timeline, conversation, accountId, selfName, selfAvatar, peerName, peerAvatar } = props;
  const styles = useStyles();
  const toast = useAppToast();
  // One clock for every label on this screen, so a divider and its bubbles cannot disagree.
  const now = useCalendarClock();
  const container = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<number>();
  const historyBody = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<number>();
  const viewer = useRef<ViewerHandle>(null);
  const focusedTarget = useRef<number>();
  const lastScrollTop = useRef(0);
  // A scrollTop write cancels the native fling and the iOS rubber band. These refs keep the
  // content effects out of the way while a finger or momentum owns the scroller.
  const touching = useRef(false);
  const lastScrollAt = useRef(0);
  const pinnedTop = useRef<number>();
  const atBottom = useRef(true);
  const extents = useRef<RowExtent[]>([]);
  const pendingShift = useRef(0);
  const closingAtBottom = (element:HTMLElement) => !touching.current && pinnedTop.current !== undefined &&
    element.scrollTop < pinnedTop.current && !!element.querySelector('[data-reaction-exit]');
  const observer = useRef<ResizeObserver>();
  // Paging and route restoration own the same message until the reader moves.
  // A snapshot may arrive before the first size records or in several later batches.
  const reader = useRef<{row:HTMLElement; offset:number}>();
  const discardShift = () => {
    reader.current = undefined;
    extents.current = [];
    pendingShift.current = 0;
    // Rebaseline even when locating another row in an unchanged window.
    const body = historyBody.current;
    if (body && observer.current) {
      observer.current.unobserve(body);
      observer.current.observe(body);
    }
  };
  const glowTimer = useRef(0);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;

  // Keep the old DOM throughout a native drag/fling. A page remains in flight
  // until its rows and the retained message's visual offset commit together.
  const moving = useRef(false);
  const outside = (node:HTMLElement) => node.scrollTop<0 || node.scrollTop>Math.max(0,node.scrollHeight-node.clientHeight)+1;
  useLayoutEffect(()=>{
    const element=container.current;
    if(!element)return;
    let timer=0;
    let waiting:(()=>void)|undefined;
    const settle=()=>{
      window.clearTimeout(timer);
      if(touching.current||outside(element))return;
      moving.current=false;
      if(pendingShift.current){
        element.scrollTop+=pendingShift.current;
        pendingShift.current=0;
        lastScrollTop.current=element.scrollTop;
      }
      waiting?.();
    };
    const releasePin=(event:Event)=>{
      reader.current = undefined;
      if (event.type==='pointerdown' && event.target!==element) return;
      pinnedTop.current=undefined;
    };
    const scrolling=()=>{
      if (closingAtBottom(element)) return;
      if (!touching.current && element.scrollTop === lastScrollTop.current && !moving.current) return;
      moving.current=true;
      window.clearTimeout(timer);
      // WebKit versions without scrollend, and gesture ends with no scrolling.
      timer=window.setTimeout(settle,180);
    };
    const start=()=>{touching.current=true;window.clearTimeout(timer);};
    const end=(event:TouchEvent)=>{
      if(event.touches.length)return;
      touching.current=false;
      if (!moving.current && element.scrollTop===lastScrollTop.current) settle();
      else scrolling();
    };
    const gate=timeline.commitOlder;
    gate.current=(signal,commit)=>new Promise<void>((resolve,reject)=>{
      const cancel=()=>{waiting=undefined;resolve();};
      const insert=()=>{
        waiting=undefined;
        signal.removeEventListener('abort',cancel);
        if(signal.aborted){resolve();return;}
        try{
          const top = element.getBoundingClientRect().top;
          const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-seq]'))
            .find(node => node.getBoundingClientRect().bottom > top);
          const before=anchor?.getBoundingClientRect().top;
          const oldHeight=element.scrollHeight;
          const origin=element.scrollTop;
          discardShift();
          flushSync(commit);
          const delta=anchor&&element.contains(anchor)&&before!==undefined
            ?anchor.getBoundingClientRect().top-before:element.scrollHeight-oldHeight;
          if(Math.abs(delta)>0.01)element.scrollTop=origin+delta;
          if (anchor && before !== undefined) reader.current = {row:anchor,offset:before-top};
          lastScrollTop.current=element.scrollTop;
          atBottom.current=element.scrollHeight-element.clientHeight-element.scrollTop<=2;
          timelineRef.current.follow(!timelineRef.current.hasNewer&&atBottom.current);
          resolve();
        }catch(error){reject(error);}
      };
      if(touching.current||moving.current||outside(element)){
        waiting=insert;
        signal.addEventListener('abort',cancel,{once:true});
      }else insert();
    });
    element.addEventListener('wheel',releasePin,{passive:true});
    element.addEventListener('touchmove',releasePin,{passive:true});
    element.addEventListener('pointerdown',releasePin);
    element.addEventListener('keydown',releasePin);
    element.addEventListener('touchstart',start,{passive:true});
    element.addEventListener('touchend',end,{passive:true});
    element.addEventListener('touchcancel',end,{passive:true});
    element.addEventListener('scroll',scrolling,{passive:true});
    element.addEventListener('scrollend',settle);
    return ()=>{
      gate.current=undefined;
      window.clearTimeout(timer);
      element.removeEventListener('wheel',releasePin);
      element.removeEventListener('touchmove',releasePin);
      element.removeEventListener('pointerdown',releasePin);
      element.removeEventListener('keydown',releasePin);
      element.removeEventListener('touchstart',start);
      element.removeEventListener('touchend',end);
      element.removeEventListener('touchcancel',end);
      element.removeEventListener('scroll',scrolling);
      element.removeEventListener('scrollend',settle);
    };
  },[timeline.commitOlder]);

  const rows = useMemo(() => {
    const body = buildDisplayRows(timeline.messages, { timeZone: browserTimeZone() });
    if (!body.length) return body;
    const edge: DisplayRow = { kind: 'edge', edge: timeline.hasOlder ? 'older' : 'start',
      key: 'edge:' + (timeline.hasOlder ? 'older' : 'start'), at: body[0]!.at };
    return [edge, ...body];
  }, [timeline.hasOlder, timeline.messages]);
  const selectionAnchor = useRef<{ bubble: HTMLElement; top: number }>();
  const measured = useRef<TimelineLayout>();
  const layout = useMemo(() => new TimelineLayout(rows, measured.current), [rows]);
  useLayoutEffect(() => {
    measured.current = layout;
    if (historyBody.current) historyBody.current.style.minHeight = layout.measuredHeight + 'px';
  }, [layout]);
  const [visible, setVisible] = useState<ReadonlySet<string>>();
  const slots = useMemo(() => layout.slots(visible, target), [layout, visible, target]);
  const floating = useTimelineClock(container, slots, now);

  const renderViewport = useCallback((element: HTMLElement, jumped = false) => {
    const keys = measured.current?.viewport(element.scrollTop, element.clientHeight);
    if (!keys) return;
    // A focused control, open menu or native text selection must not be removed
    // just because the user scrolled. Multi-selection itself lives in ChatPane.
    const selection = window.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : undefined;
    for (const row of element.querySelectorAll<HTMLElement>('[data-timeline-row]')) {
      if (row.contains(document.activeElement) || row.querySelector('[aria-expanded="true"]') ||
          row.contains(selectionAnchor.current?.bubble ?? null) || range?.intersectsNode(row)) {
        keys.add(row.dataset.timelineRow!);
      }
    }
    // WebKit may defer a non-urgent render beyond the next paint on a scrollbar jump.
    if (jumped) flushSync(() => setVisible(keys));
    else setVisible(keys);
  }, []);
  const mediaTarget = useRef<string | undefined>(undefined);
  const jumpTo = useCallback((seq: number, media?: string) => {
    discardShift();
    mediaTarget.current = media;
    focusedTarget.current = undefined;
    setTarget(seq);
    timelineRef.current.locate(seq);
  }, []);

  useImperativeHandle(ref, () => ({
    jumpTo,
    toBottom() {
      discardShift();
      setTarget(undefined);
      const element = container.current;
      if (timelineRef.current.needsLatest()) {
        // The latest page advances pinTick on commit. Never pin the old page while it is in flight.
        void timelineRef.current.load('latest');
        return;
      }
      if (element) {
        element.scrollTop = element.scrollHeight;
        renderViewport(element);
        lastScrollTop.current = element.scrollTop;
        pinnedTop.current = element.scrollTop;
      }
      // A programmatic move emits no movement of its own, so the follow state is set here.
      atBottom.current = true;
      timelineRef.current.follow(true);
    },
  }), [jumpTo, renderViewport]);

  function scrolled(): void {
    const element = container.current;
    if (!element) return;
    // When content shrinks beyond the old scroll range the UA can report its
    // clamp before ResizeObserver. It isn't a user scroll or a paging intent.
    if (closingAtBottom(element)) return;
    const limit = element.scrollHeight - element.clientHeight;
    if (!touching.current && lastScrollTop.current > limit+1 &&
        Math.abs(element.scrollTop-limit) <= 1 && extents.current.length) return;
    if(outside(element))return;
    const movement = element.scrollTop - lastScrollTop.current;
    renderViewport(element, Math.abs(movement) >= element.clientHeight);
    if (movement) {
      pinnedTop.current = undefined;
      reader.current = undefined;
    }
    // 自己写入的滚动位置已同步到 ref。事件到达时可见高度可能已经是下一帧的值。
    if (movement === 0) return;
    if (movement && !props.selecting && anchorFrame.current !== undefined) {
      window.cancelAnimationFrame(anchorFrame.current);
      anchorFrame.current = undefined;
      selectionAnchor.current = undefined;
    }
    lastScrollTop.current = element.scrollTop;
    lastScrollAt.current = performance.now();
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
    if (movement !== 0) timeline.scroll(element, movement);
  }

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
      if (!destination || /^\/(?:login|register)(?:\/|$)/.test(destination)) return;
      // The visit key belongs to this mounted window. Only a return to this
      // visit can consume it, even if a fresh conversation has the same URL.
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
    const requested = timeline.pinTick !== lastPinTick.current;
    lastPinTick.current = timeline.pinTick;
    const anchor = restoring.current;
    if (anchor) {
      if (timeline.phase !== 'ready' && !requested) return;
      restoring.current = undefined;
      if (!requested && target === undefined && !touching.current) {
        const row = element.querySelector<HTMLElement>(`[data-seq="${anchor.seq}"]`);
        if (row) {
          discardShift();
          reader.current = {row,offset:anchor.offset};
          element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset;
          lastScrollTop.current = element.scrollTop;
          atBottom.current = !timeline.hasNewer && element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
          timeline.follow(atBottom.current);
          return;
        }
      }
    }
    const settled = performance.now() - lastScrollAt.current > 160;
    // 贴底写入也会产生 scroll。只有位置仍和上一次写入相等时，连续来信才可沿用该次贴底。
    const followingPin = pinnedTop.current === element.scrollTop && timeline.following;
    const pin = requested || initial || (grew && (followingPin || (settled && !moving.current)) &&
      !outside(element) && !touching.current && atBottom.current && !timeline.hasNewer);
    if (!pin) return;
    discardShift();
    element.scrollTop = element.scrollHeight;
    renderViewport(element);
    lastScrollTop.current = element.scrollTop;
    pinnedTop.current = element.scrollTop;
    atBottom.current = !timeline.hasNewer;
  }, [rows, timeline.hasNewer, timeline.pinTick, timeline.phase, timeline.follow, timeline.following, target, renderViewport]);

  useLayoutEffect(() => {
    if (container.current) playSendMotion(container.current);
  }, [rows, timeline.pinTick]);
  useLayoutEffect(() => {
    const list = container.current;
    return () => { if (list) cancelSendMotion(list); };
  }, [conversationId]);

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
      discardShift();
      focusedTarget.current = target;
      const media = mediaTarget.current ? node.querySelector<HTMLElement>(`[data-media-preview="${CSS.escape(mediaTarget.current)}"]`) : null;
      (media ?? node).scrollIntoView({ block: 'center' });
      lastScrollTop.current = element!.scrollTop;
      atBottom.current = false;
      media?.animate([{ outline: '3px solid Highlight' }, { outline: '3px solid transparent' }], 1600);
      node.focus({ preventScroll: true });
      renderViewport(element!);
      setHighlight(target);
      window.clearTimeout(glowTimer.current);
      glowTimer.current = window.setTimeout(() => setHighlight(undefined), 1500);
      setTarget(undefined);
    }
  }, [target, rows, timeline.pageError, renderViewport]);

  const anchorFrame = useRef<number>();
  const correctSelectionAnchor = useCallback(() => {
    const anchor = selectionAnchor.current;
    const element = container.current;
    if (!element || !anchor || !element.contains(anchor.bubble)) return;
    const delta = anchor.bubble.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) < 0.01) return;
    element.scrollTop += delta;
    lastScrollTop.current = element.scrollTop;
    pendingShift.current = 0;
    atBottom.current = !timelineRef.current.hasNewer && element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
    timelineRef.current.follow(atBottom.current);
  }, []);
  const startSelection = useCallback((seq: number) => {
    if (anchorFrame.current !== undefined) {
      window.cancelAnimationFrame(anchorFrame.current);
      anchorFrame.current = undefined;
    }
    const bubble = container.current?.querySelector<HTMLElement>(`[data-seq="${seq}"] [data-message-bubble]`);
    selectionAnchor.current = bubble ? { bubble, top: bubble.getBoundingClientRect().top } : undefined;
    props.onStartSelect(seq);
  }, [props.onStartSelect]);

  // 选择态保持触发消息的气泡顶部在屏幕上的物理像素位置。滚动时更新锚点屏幕位置，
  // 退出时用同一锚点补偿，避免用户中途滚动后被拉回进入选择前的位置。
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const remember = () => {
      const anchor = selectionAnchor.current;
      if (anchor && element.contains(anchor.bubble)) anchor.top = anchor.bubble.getBoundingClientRect().top;
    };
    element.addEventListener('scroll', remember, { passive: true });
    return () => element.removeEventListener('scroll', remember);
  }, []);

  // One observer for the entire window. Its border-box records already contain
  // the sizes, including row padding. No layout scan on scroll or text updates.
  const observed = useRef(new Set<HTMLElement>());
  const locating = useRef(false);
  useLayoutEffect(() => {
    const element = container.current;
    const body = historyBody.current;
    if (!element || !body) return;
    let width = element.clientWidth;
    let visibleHeight = element.parentElement?.clientHeight ?? element.clientHeight;
    const reactionHeights = new Map<string, number>();
    const watch = new ResizeObserver(changes => {
      const history = measured.current;
      if (!history) return;
      let reactionResize = false;
      const heights: [string, number][] = [];
      for (const change of changes) {
        const node = change.target as HTMLElement;
        if (!observed.current.has(node)) continue;
        const strip = node.querySelector<HTMLElement>('[data-reaction-strip]');
        const height = strip && !strip.closest('[data-reaction-exit]') ? strip.offsetHeight : 0;
        const key = node.dataset.timelineRow!;
        if ((reactionHeights.get(key) ?? 0) !== height) reactionResize = true;
        if (height) reactionHeights.set(key,height);
        else reactionHeights.delete(key);
        heights.push([node.dataset.timelineRow!, change.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height]);
      }
      const viewport = changes.find(entry => entry.target === element);
      const resized = viewport && Math.abs(visibleHeight - viewport.contentRect.height) > .01;
      const overlap = element.style.getPropertyValue('--chat-overlap');
      const previousGap = resized && overlap ? element.scrollHeight - parseFloat(overlap) - visibleHeight - lastScrollTop.current : Infinity;
      if (viewport) visibleHeight = viewport.contentRect.height;
      // 面板连续改变可读高度。上一帧的跟随滚动不能使下一帧丢失贴底意图。
      const followResize = resized && overlap &&
        (atBottom.current || Math.abs(previousGap) <= 2) && !timelineRef.current.hasNewer &&
        !touching.current && !pendingShift.current &&
        !selectionAnchor.current && !locating.current && !restoring.current && !outside(element);
      if (followResize) {
        atBottom.current = true;
        element.scrollTop = element.scrollHeight;
        lastScrollTop.current = element.scrollTop;
      }
      if (!history.measure(heights)) return;
      // React removes old rows before inserting their spacers. A layout read in
      // between can make WebKit clamp scrollTop to that transient shorter list.
      if (history.extents !== extents.current) body.style.minHeight = history.measuredHeight + 'px';
      renderViewport(element);
      const next = history.extents;
      const before = extents.current;
      extents.current = next;
      const reflow = width !== element.clientWidth;
      width = element.clientWidth;
      if (before === next && !resized) return;
      const retained = reader.current;
      if (selectionAnchor.current && element.contains(selectionAnchor.current.bubble)) {
        correctSelectionAnchor();
        return;
      }
      if (followResize || reflow || !width || locating.current || restoring.current) return;
      // The last row has no successor for readingShift. A device snapshot can arrive
      // before the first observation or in the same scroll turn as our own pin.
      const following = !timelineRef.current.hasNewer && atBottom.current &&
        pinnedTop.current !== undefined && Math.abs(pinnedTop.current-lastScrollTop.current)<=1 &&
        (Math.abs(element.scrollTop-lastScrollTop.current)<=1 || element.scrollHeight-element.clientHeight<lastScrollTop.current);
      if (retained && element.contains(retained.row) &&
          !touching.current && !moving.current && !outside(element) && !following) {
        const delta = retained.row.getBoundingClientRect().top - element.getBoundingClientRect().top - retained.offset;
        const previousTop = element.scrollTop;
        if (Math.abs(delta) >= .5) element.scrollTop = Math.round(previousTop + delta);
        lastScrollTop.current = element.scrollTop;
        if (reactionResize && before.length && !resized) moveReactionRows(element,before,next,element.scrollTop-previousTop);
        return;
      }
      if (!before.length) {
        if (following && !touching.current && !moving.current && !outside(element)) {
          element.scrollTop = element.scrollHeight;
          pinnedTop.current = lastScrollTop.current = element.scrollTop;
        }
        return;
      }
      const top = lastScrollTop.current + pendingShift.current;
      const delta = readingShift(before, next, top + visibleHeight, reactionResize ? top : undefined);
      const pinned = atBottom.current && !timelineRef.current.hasNewer && !touching.current &&
        (following || performance.now() - lastScrollAt.current > 160);
      if (touching.current || moving.current || outside(element) || pendingShift.current) {
        pendingShift.current += delta;
        return;
      }
      // The browser may already have clamped scrollTop after a large removal.
      const previousTop = lastScrollTop.current;
      const desired = pinned ? element.scrollHeight - element.clientHeight : lastScrollTop.current + delta;
      if ((pinned || Math.abs(delta) >= 0.01) && Math.abs(desired-element.scrollTop) >= 0.01) {
        element.scrollTop = desired;
      }
      if (pinned || delta) reader.current = undefined;
      if (pinned) pinnedTop.current = element.scrollTop;
      if (reactionResize && !resized) moveReactionRows(element,before,next,element.scrollTop-previousTop);
      lastScrollTop.current = element.scrollTop;
      atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
      timelineRef.current.follow(!timelineRef.current.hasNewer && atBottom.current);
    });
    watch.observe(element);
    watch.observe(body);
    observer.current = watch;
    return () => {
      observer.current = undefined;
      watch.disconnect();
      observed.current.clear();
      discardShift();
    };
  }, [conversationId, correctSelectionAnchor, renderViewport]);
  useLayoutEffect(() => {
    locating.current = target !== undefined;
    const body = historyBody.current;
    const watch = observer.current;
    if (!body || !watch) return;
    const nodes = body.querySelectorAll<HTMLElement>(':scope > [data-timeline-row]');
    const current = new Set(Array.from(nodes));
    for (const node of observed.current) if (!current.has(node)) watch.unobserve(node);
    for (const node of current) {
      if (!observed.current.has(node)) watch.observe(node, {box:'border-box'});
    }
    observed.current = current;
  }, [slots, target, conversationId]);
  useEffect(() => () => {
    if (anchorFrame.current !== undefined) window.cancelAnimationFrame(anchorFrame.current);
  }, []);

  // 进入和退出选择态都可能改变行宽并触发布局重排；比较触发消息气泡在提交前后的
  // 位置再校正 scrollTop。退出后的延迟重排保留锚点到随后几帧结束。
  useLayoutEffect(() => {
    const anchor = selectionAnchor.current;
    const element = container.current;
    if (!element || !anchor || !element.contains(anchor.bubble)) {
      selectionAnchor.current = undefined;
      return;
    }
    correctSelectionAnchor();
    if (props.selecting) {
      if (anchorFrame.current !== undefined) {
        window.cancelAnimationFrame(anchorFrame.current);
        anchorFrame.current = undefined;
      }
      anchor.top = anchor.bubble.getBoundingClientRect().top;
      anchor.bubble.closest<HTMLElement>('[role="checkbox"]')?.focus({ preventScroll: true });
    } else {
      if (anchorFrame.current !== undefined) window.cancelAnimationFrame(anchorFrame.current);
      let remaining = 4;
      const settle = () => {
        correctSelectionAnchor();
        remaining -= 1;
        if (remaining > 0) anchorFrame.current = window.requestAnimationFrame(settle);
        else {
          anchorFrame.current = undefined;
          selectionAnchor.current = undefined;
        }
      };
      anchorFrame.current = window.requestAnimationFrame(settle);
    }
  }, [correctSelectionAnchor, props.selecting]);

  const callbacks = useMemo(() => ({
    retry: (message: TimelineMessage) => { if (message.clientMsgId) props.onRetrySend?.(message.clientMsgId); },
    discard: (message: TimelineMessage) => { if (message.clientMsgId) props.onDiscardSend?.(message.clientMsgId); },
    copy: (message: TimelineMessage) => {
      void navigator.clipboard.writeText(normalizeMessageEnding(message.text, true)).then(() => toast.success('已复制消息'))
        .catch(() => toast.notify('error', '复制失败', '浏览器没有授予剪贴板权限'));
    },
    openImage: (id: string, seq: number, quote?: boolean) => viewer.current?.open(id, seq, quote),
    quote: (sourceSeq: number, targetSeq: number) => { props.onQuoteJump(sourceSeq); jumpTo(targetSeq); },
  }), [jumpTo, props.onQuoteJump, toast]);

  function renderRow(row: DisplayRow) {
    if (row.kind === 'edge') {
      return <div key={row.key} className={row.edge === 'older' ? styles.hanchor : styles.divider} data-row-key={row.key}>
        {row.edge === 'older'
          ? <Button size="small" appearance="subtle" aria-label="加载更早的消息" disabled={Boolean(timeline.busy)}
              onClick={()=>void timeline.load('older')} icon={timeline.busy==='older'?<Spinner size="tiny"/>:<ChevronUpRegular/>}/>
          : <span className={styles.dividerText}>没有更多</span>}
      </div>;
    }
    if (row.kind === 'divider') return <TimelineDivider key={row.key} separator={row.separator} at={row.at} now={now} />;
    if (row.kind === 'notice') return <NoticeRow key={row.key} row={row} conversation={conversation} selecting={props.selecting}
      accountId={accountId} selfName={selfName} selfAvatar={selfAvatar} peerName={peerName} peerAvatar={peerAvatar} onProfile={props.onProfile} />;
    return <MessageRow key={row.key} peerId={conversation.peer_account_id} conversationId={conversationId} message={row.message} now={now} highlighted={highlight === row.message.seq}
      canReply={conversation.is_friend} canRecall={props.canRecall && props.canOperate(row.message,'message.recall')} recallPending={timeline.recallPending === row.message.seq}
      canDelete={props.canDelete && props.canOperate(row.message,'message.delete')} deletePending={timeline.deletePending === row.message.seq} onDelete={props.onDelete}
      onForward={props.onForward} canForward={props.canDelete && props.canOperate(row.message,'message.forward')}
      selecting={props.selecting} selected={props.selectedSeqs.has(row.message.seq)}
      onStartSelect={startSelection} onToggleSelect={props.onToggleSelect} onOpenGroup={props.onOpenGroup}
      accountId={accountId} selfName={selfName} selfAvatar={selfAvatar} peerName={peerName} peerAvatar={peerAvatar}
      onProfile={props.onProfile} onReply={props.onReply} onRecall={props.onRecall} onRetry={callbacks.retry}
      {...(props.onDiscardSend ? { onDiscard: callbacks.discard } : {})}
      onCopy={callbacks.copy} onQuoteJump={callbacks.quote} onOpenImage={callbacks.openImage}
      {...(props.onCollectSticker ? { onCollectSticker: props.onCollectSticker } : {})} />;
  }

  const empty = timeline.phase === 'ready' && timeline.messages.length === 0;

  return <>
    <div className={styles.scroller} ref={container} data-message-history="" onScroll={scrolled} aria-label="消息历史" aria-busy={Boolean(timeline.busy)}>
      <div className={styles.clockLayer} aria-hidden="true">
        <span ref={floating} hidden className={styles.dividerText} data-floating-time="" />
      </div>
      <div ref={historyBody} data-history-body="">
      {timeline.phase === 'loading' ? <LoadingState label="正在加载历史" /> : null}
      {timeline.phase === 'error' ? <ErrorState message={timeline.problem || '历史消息加载失败'} onRetry={() => void timeline.load('latest')} /> : null}
      {empty ? <EmptyState title="发条消息开始聊天" description={conversation.is_friend ? '按 Enter 发送，Shift+Enter 换行' : '重新成为好友后才能发送'} /> : null}
      {slots.map(row => row.kind === 'space'
        ? <div key={row.key} aria-hidden="true" data-history-space="" style={{ height: row.height }} />
        : <div key={row.key} className={styles.measuredRow} data-timeline-row={row.key}>
            {renderRow(row)}
          </div>)}
      {timeline.hasNewer ? <div className={styles.hanchor}>
        <Button size="small" appearance="subtle" aria-label="加载更新的消息" disabled={Boolean(timeline.busy)}
          icon={<ChevronDownRegular />} onClick={() => void timeline.load('newer')} />
      </div> : null}
      </div>
      {timeline.busy==='newer'?<div style={{position:'sticky',bottom:12,height:0,display:'flex',justifyContent:'center',pointerEvents:'none'}}><Spinner size="small" aria-label="加载更新的消息" style={{transform:'translateY(-100%)'}}/></div>:null}
    </div>
    {timeline.pageError ? <ErrorState message={timeline.pageError.message}
      onRetry={() => { const error = timeline.pageError!; if (error.direction === 'around') setTarget(error.seq); void timeline.load(error.direction, error.seq); }} /> : null}
    <TimelineViewer ref={viewer} container={container} timeline={timeline} rows={slots} onCollectSticker={props.onCollectSticker} />
  </>;
});
