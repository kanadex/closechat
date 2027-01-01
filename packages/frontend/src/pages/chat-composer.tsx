/*
 * Owns the bottom split pane, browser editing selection and staged image files.
 * The editable DOM belongs to the browser so React updates never interrupt IME or move the caret.
 * Images are atomic editor nodes and are serialized with UTF-16 offsets on send.
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ClipboardEvent, type CSSProperties, type MouseEvent, type ReactNode, type Ref } from 'react';
import { Button, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, Text, makeStyles, mergeClasses, tokens, useMenuContext_unstable, useMergedRefs } from '@fluentui/react-components';
import { ArrowReplyRegular, ChevronDownRegular, ChevronUpRegular, DismissRegular, Image28Regular, ImageRegular, SoundWaveCircleRegular } from '@fluentui/react-icons';
import { imageSelectionError, imageTypes, type ImageAttachment, MAX_MESSAGE_IMAGES, MAX_MESSAGE_TEXT, type MessageReplyHeader } from '@closechat/shared/protocol';
import { useAppToast } from '../feedback.tsx';
import { formatMessageStamp, normalizeMessageEnding } from '../format.ts';
import { useCalendarClock } from '../calendar-clock.ts';
import { randomUuid } from '../platform-crypto.ts';
import { createPortal } from 'react-dom';
import { DraftSticker } from '../media/sticker-assets.tsx';
import { stickerPart } from '../outbox.ts';
import { decodeImage } from '../image-upload.ts';
import { sharedChat } from '../session-channel.ts';
import { AppMenu } from '../surface-motion.tsx';
import { ReplyPreview } from '../plugins/web-slots.tsx';

import { croppedPreviewImage, previewSize } from './chat-images.tsx';
import { DesktopDrop } from './composer-interactions.tsx';
import { composerReleased, discardSendOrigin, measureSend } from './send-motion.ts';
import { InputPanel, useInputPanel } from './mobile-input.tsx';

import { usePaneResize } from '../ui.tsx';
import { composerHeightBounds, useLayoutPreference } from '../ui-preferences/layout.ts';
import { enterSends, useSendMode } from '../ui-preferences/send.ts';

const desktopPreviewScale = 0.28;
const mobilePreviewScale = 0.22;
const draftPreviewFrame = { position: 'relative', width: 'var(--preview-width)', aspectRatio: 'var(--preview-ratio)',
  overflow: 'hidden', borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground3 } as const;
const draftPreviewImage = { ...croppedPreviewImage, position: 'absolute', inset: 0 } as const;

const mobileQuery = '(max-width: 767px)';
const touchInputQuery = mobileQuery + ', (pointer: coarse)';
const narrow = '@media ' + mobileQuery;
const minimumHeight = composerHeightBounds.min;
const minimumHistory = 130;
const useStyles = makeStyles({
  pane: { position: 'relative', flexShrink: 0, display: 'flex', flexDirection: 'column',
    height: 'var(--chat-composer-height)', minHeight: minimumHeight + 'px', maxHeight: '65dvh', borderTop: '1px solid ' + tokens.colorNeutralStroke2,
    '@media (min-width: 768px)': { '&[data-replying]': { minHeight: '136px' } },
    [narrow]: { height: 'auto', minHeight: 0, maxHeight: 'calc(100% - 64px)', borderTop: 0,
      pointerEvents: 'none', '& > *': { pointerEvents: 'auto' },
      '--picker-edge': '6px',
      '@media (display-mode: standalone), (display-mode: fullscreen)': {
         '--picker-edge': 'max(6px, calc(env(safe-area-inset-bottom) - var(--chat-crop)))',
      },
      '::before': { content: '""', position: 'absolute', inset: 0, pointerEvents: 'none',
        backgroundImage: 'linear-gradient(transparent, color-mix(in srgb, ' + tokens.colorNeutralBackground1 + ' 48%, transparent))' } } },
  selecting: {
    '& > :not([data-selection-bar])': { visibility: 'hidden', pointerEvents: 'none' },
    [narrow]: { minHeight: 'calc(50px + var(--picker-edge))' },
  },
  split: { position: 'absolute', zIndex: 1, insetInline: 0, top: '-5px', height: '9px', cursor: 'ns-resize', touchAction: 'none',
    ':focus-visible': { outline: '1px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' },
    [narrow]: { display: 'none' } },
  editing: { display: 'grid', flex: '1 1 auto', minHeight: 0, minWidth: 0, columnGap: '8px', padding: '2px 12px 8px',
    gridTemplateAreas: '"tools tools" "reply reply" "editor send"', gridTemplateColumns: 'minmax(0, 1fr) auto',
    gridTemplateRows: 'auto 0px minmax(0, 1fr)',
    '&[data-replying]': { gridTemplateRows: 'auto 54px minmax(0, 1fr)' },
    '@media (prefers-reduced-motion: no-preference)': {
      transitionProperty: 'grid-template-rows', transitionDuration: tokens.durationFaster, transitionTimingFunction: tokens.curveDecelerateMid,
    },
    [narrow]: { position: 'relative', margin: '6px 7px var(--picker-edge)', padding: '3px', borderRadius: '24px', columnGap: '2px',
      backgroundColor: 'color-mix(in srgb, ' + tokens.colorNeutralBackground3 + ' 77%, transparent)',
      backdropFilter: 'blur(18px) saturate(135%)', border: '1px solid ' + tokens.colorNeutralStroke2,
      '&[data-panel-open]': { marginBottom: '6px' },
      gridTemplateAreas: '"reply reply reply reply" "tools editor image send"', gridTemplateColumns: '40px minmax(0, 1fr) auto 40px',
      gridTemplateRows: '0px minmax(40px, auto)', alignItems: 'end', flexShrink: 0,
      '&[data-replying]': { gridTemplateRows: '52px minmax(40px, auto)' } } },
  tools: { gridArea: 'tools', justifySelf: 'start', display: 'flex', alignItems: 'center', gap: '2px', marginBottom: '4px',
    [narrow]: { width: '40px', minWidth: '40px', height: '40px', padding: 0, marginBottom: 0 } },
  toolButton: { position: 'relative', [narrow]: { width: '40px', minWidth: '40px', height: '40px', padding: 0, borderRadius: '50%' } },
  mobileImageIcon: { width: '28px', height: '28px', fontSize: '28px', flexShrink: 0,
    '& svg': { width: '28px', height: '28px', flexShrink: 0 } },
  mobileImage: { gridArea: 'image', overflow: 'hidden', transitionProperty: 'width, opacity, transform, min-width', transitionDuration: '170ms' },
  collapsed: { [narrow]: { width: 0, minWidth: 0, opacity: 0, transform: 'scale(.5) rotate(15deg)', pointerEvents: 'none' } },
  round: { position: 'relative', borderRadius: '50%', clipPath: 'circle(50%)', overflow: 'hidden', width: '40px', minWidth: '40px', height: '40px', padding: 0,
    '&:disabled': { color: tokens.colorNeutralForegroundOnBrand, backgroundColor: tokens.colorBrandBackground, border: 0 } },
  face: { position: 'relative', display: 'block', boxSizing: 'border-box', width: '21px', height: '21px',
    borderRadius: '50%', border: '1.65px solid currentColor', color: tokens.colorNeutralForeground2, pointerEvents: 'none',
    transitionProperty: 'width, height, border-radius', transitionDuration: '165ms', transitionTimingFunction: 'cubic-bezier(.3,0,.2,1)',
    '& svg': { position: 'absolute', top: '50%', left: '50%', width: '12px', height: '6px', transformOrigin: '50% 25%',
      transform: 'translate(-50%, 0)', transitionProperty: 'transform', transitionDuration: '155ms' },
    '& i': { position: 'absolute', width: '2px', height: '2px', backgroundColor: 'currentColor', borderRadius: '50%',
      left: 'calc(50% - 1px)', top: 'calc(50% - 1px)', transform: 'translate(-3px, -3px)', transitionDuration: '155ms',
      transitionProperty: 'transform, box-shadow', boxShadow: '6px 0 currentColor' } },
  // Keep the same face and keycap mounted. The turned corner unfolds as the keys spread out.
  fold: { position: 'absolute', bottom: '-1px', right: '-1px', width: '7px', height: '7px',
    borderTop: '1.6px solid currentColor', borderLeft: '1.6px solid currentColor', borderTopLeftRadius: '5px',
    opacity: 0, transform: 'scale(.1)', transformOrigin: 'bottom right',
    transitionProperty: 'opacity, transform', transitionDuration: '145ms', transitionTimingFunction: 'cubic-bezier(.3,0,.2,1)' },
  turned: { opacity: 1, transform: 'scale(1)' },
  packFace: { borderRadius: '7px 7px 11px 7px',
    '& svg': { transform: 'translate(-62%, -1px) scale(.82)' },
    '& i': { transform: 'translate(-4px, -4px) scaleY(1.35)' } },
  keyboard: { width: '23px', height: '17px', borderRadius: '4px',
    '& svg': { transform: 'translate(-50%, 3px) scaleY(.22)' },
    '& i': { transform: 'translate(-6px,-3px)', boxShadow: '12px 0 currentColor, 3px 0 currentColor, 6px 0 currentColor, 9px 0 currentColor, 0 3px currentColor, 3px 3px currentColor, 6px 3px currentColor, 9px 3px currentColor, 12px 3px currentColor' } },
  gifFace: { width: '23px', height: '19px', borderRadius: '6px',
    '& i': { transform: 'scale(0)' }, '& svg': { transform: 'translate(-50%, 0) scale(0)' } },
  gifLabel: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '9px',
    lineHeight: '12px', fontWeight: tokens.fontWeightSemibold, opacity: 0, transform: 'scale(.6)',
    transitionProperty: 'opacity, transform', transitionDuration: '145ms' },
  gifVisible: { opacity: 1, transform: 'scale(1)' },
  symbol: { display: 'grid', position: 'absolute', inset: 0, placeItems: 'center', transitionDuration: '150ms', pointerEvents: 'none',
    transitionProperty: 'opacity, transform', transitionTimingFunction: 'cubic-bezier(.2,.8,.2,1)', '& svg': { fontSize: '24px' } },
  hidden: { transform: 'translateY(10px) scale(.5) rotate(-18deg)', opacity: 0 },
  hiddenWave: { transform: 'translateY(-10px) scale(.5)', opacity: 0 },
  expandSymbol: { transitionProperty: 'transform, opacity', transitionDuration: '170ms' },
  expanded: { transform: 'rotate(180deg)' },
  panel: { position: 'relative', overflow: 'clip', flex: '0 1 auto', minHeight: 0,
    '--cc-panel-size': 'var(--chat-crop, 0px)',
    '&[data-panel-open]': { '--cc-panel-size': 'min(300px, calc(var(--chat-span) * .52))' },
    '&[data-panel-open][data-expanded]': { '--cc-panel-size': 'calc(var(--chat-span) * .7)' },
    height: '0px',
    '&[data-present]': { height: 'max(0px, calc(var(--cc-panel-size) - var(--chat-crop)))' },
    '&:has(input[type="search"]:focus)': { height: 'min(var(--cc-panel-size), calc(var(--chat-visible, 100dvh) * .62))' },
    '@media (prefers-reduced-motion: no-preference)': { '&[data-present]': { transitionProperty: '--cc-panel-size', transitionDuration: '200ms' },
      transitionTimingFunction: 'cubic-bezier(.18,.8,.23,1)' } },
  panelBody: { height: '100%', overflow: 'hidden' },
  sendArea: { gridArea: 'send', alignSelf: 'end', display: 'inline-flex', justifyContent: 'stretch', position: 'relative', verticalAlign: 'middle' },
  send: { whiteSpace: 'nowrap', borderTopRightRadius: 0, borderBottomRightRadius: 0,
    borderRightColor: tokens.colorNeutralStrokeOnBrand, ':hover': { borderRightColor: tokens.colorNeutralStrokeOnBrand },
    ':hover:active, :active:focus-visible': { borderRightColor: tokens.colorNeutralStrokeOnBrand },
    [narrow]: { height: '36px' } },
  sendMode: { minWidth: '24px', width: '28px', padding: 0, borderLeftWidth: 0, borderTopLeftRadius: 0, borderBottomLeftRadius: 0,
    [narrow]: { display: 'none' } },
  editor: { gridArea: 'editor', minWidth: 0, minHeight: 0, overflowY: 'auto', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap',
    lineHeight: '22px', padding: '2px 0', caretColor: tokens.colorNeutralForeground1, outline: 'none',
    '& [data-draft-image]': { ...draftPreviewFrame, display: 'inline-block', verticalAlign: 'baseline',
      maxWidth: '100%', marginInlineEnd: '5px' },
    '& [data-draft-image] img': { ...draftPreviewImage, pointerEvents: 'none' },
    '& [data-draft-image][data-draft-sticker]': { backgroundColor:'transparent', borderRadius:0 },
    [narrow]: { boxSizing: 'border-box', minHeight: '40px', maxHeight: 'min(19dvh, 144px)', fontSize: '16px', lineHeight: '22px', padding: '9px 2px',
      '&:empty::before': { content: '"输入消息"', pointerEvents: 'none', color: tokens.colorNeutralForeground4 },
      '&[data-send-origin]:empty::before': { animationName: {
        '0%': { opacity: 0 }, '25%': { opacity: .08 }, '100%': { opacity: 1 },
      }, animationDuration: '165ms', animationTimingFunction: 'ease-out' },
      '& [data-draft-image]': { display: 'none' } } },
  attachmentStrip: { position: 'relative', display: 'flex', alignItems: 'flex-start', flexShrink: 0, gap: '6px', overflowX: 'auto', padding: '4px 12px',
    '&:not(:has([data-shelf-image]))': { display: 'none', [narrow]: { display: 'flex' } },
    '& > :not([data-shelf-image])': { display: 'none', [narrow]: { display: 'block' } } },
  attachmentTile: { ...draftPreviewFrame, flex: 'none' },
  attachmentImage: draftPreviewImage,
  removeImage: { position: 'absolute', top: 0, insetInlineEnd: 0, minWidth: '24px', minHeight: '24px', width: '24px', height: '24px', padding: 0 },
  accessory: { position: 'relative', display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, padding: '0 12px', backgroundColor: tokens.colorNeutralBackground2 },
  replySlot: { gridArea: 'reply', minWidth: 0, minHeight: 0, alignSelf: 'stretch', overflow: 'hidden' },
  reply: {
    display: 'grid', gridTemplateColumns: '36px minmax(0, 1fr) 36px', alignItems: 'center',
    backgroundColor: tokens.colorNeutralBackground4, borderRadius: tokens.borderRadiusLarge,
    width: 'fit-content', maxWidth: '100%', height: '48px', color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase300, lineHeight: '20px',
    '& > svg': { color: tokens.colorBrandForeground1, fontSize: '24px', justifySelf: 'center' },
    '& > button': { justifySelf: 'center' },
    [narrow]: { width: '100%', gridTemplateColumns: '40px minmax(0, 1fr) 40px', height: '52px',
      columnGap: '4px', backgroundColor: 'transparent', '& > button': { width: '40px', height: '40px' } },
  },
  replyHeading: { display: 'flex', alignItems: 'baseline', gap: '8px', color: tokens.colorNeutralForeground1,
    '& time': { flexShrink: 0, fontSize: tokens.fontSizeBase200, color: tokens.colorNeutralForeground3, whiteSpace: 'nowrap' } },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
});

type DraftImage = { chip?: HTMLElement; file: File; sticker?: ImageAttachment; url: string; onShelf?: boolean; width?: number; height?: number; dimensions?: Promise<void> };

function sizeDraftPreview(frame: HTMLElement | null, scale: number, width = 0, height = 0) {
  if (!frame) return;
  const size = previewSize(width, height, scale);
  for (const [name, value] of Object.entries(size)) frame.style.setProperty(name, value);
}

function readDraft(root: Node, images: ReadonlyMap<string, DraftImage>) {
  let text = '';
  const placements: Array<{ offset: number; image: DraftImage }> = [];
  function append(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) { text += node.textContent ?? ''; return; }
    if (node instanceof HTMLElement) {
      const id = node.dataset.draftImage;
      if (id) {
        const image = images.get(id);
        if (image) placements.push({ offset: text.length, image });
        return;
      }
      if (node.tagName === 'BR') { if (node.nextSibling) text += '\n'; return; }
      if ((node.tagName === 'DIV' || node.tagName === 'P') && node.previousSibling && node.previousSibling.nodeName !== 'BR') text += '\n';
    }
    node.childNodes.forEach(append);
  }
  root.childNodes.forEach(append);
  return { text, placements };
}

function editorRange(element: HTMLElement) {
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
  return range && element.contains(range.commonAncestorContainer) ? range : undefined;
}

// 回复行会缩短桌面编辑区。只滚动编辑器，不移动选区、会话或整个页面。
function revealCaret(element: HTMLElement | null) {
  if (!element || element !== document.activeElement || element.scrollHeight <= element.clientHeight) return;
  if (matchMedia(touchInputQuery).matches) return;
  const selection = window.getSelection();
  if (!selection?.focusNode || !element.contains(selection.focusNode)) return;
  const end = document.createRange();
  end.setStart(selection.focusNode, selection.focusOffset);
  const caret = end.getBoundingClientRect();
  if (!caret.height) {
    if (end.startContainer === element && end.startOffset === element.childNodes.length) element.scrollTop = element.scrollHeight;
    return;
  }
  const box = element.getBoundingClientRect();
  if (caret.top < box.top) element.scrollTop -= box.top - caret.top;
  else if (caret.bottom > box.bottom) element.scrollTop += caret.bottom - box.bottom;
}

// 光标在编辑区内容的最开头（折叠选区、前面没有文字、图片或换行）。
function caretAtDraftStart(element: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer)) return false;
  const before = range.cloneRange();
  before.selectNodeContents(element);
  before.setEnd(range.startContainer, range.startOffset);
  const content = before.cloneContents();
  return !content.querySelector('[data-draft-image], br') && (content.textContent ?? '').length === 0;
}

function SendModePopover() {
  const open = useMenuContext_unstable(context => context.open);
  // 退场时仍保留菜单画面，点击应交给下方的输入区。
  return <MenuPopover ref={(node: HTMLDivElement | null) => { if (node) node.inert = !open; }}>
    <MenuList>
      <MenuItemRadio name="sendMode" value="enter">按 Enter 发送</MenuItemRadio>
      <MenuItemRadio name="sendMode" value="ctrl-enter">按 Ctrl+Enter 发送</MenuItemRadio>
    </MenuList>
  </MenuPopover>;
}

interface ComposerProps {
  selection?: ReactNode;
  conversationId: string;
  isFriend: boolean;
  canSend: boolean;
  blockedReason: string;
  accountId: string;
  selfName: string;
  peerName: string;
  reply?: MessageReplyHeader;
  replyFocus?: Ref<() => void>;
  onClearReply: () => void;
}

export function ChatComposer({ selection, conversationId, isFriend, canSend, blockedReason, accountId, selfName, peerName, reply, replyFocus, onClearReply }: ComposerProps) {
  const styles = useStyles();
  const toast = useAppToast();
  const [hasText, setHasText] = useState(false);
  const [draftImages, setDraftImages] = useState<Array<{ id: string; image: DraftImage }>>([]);
  const hasDraft = hasText || draftImages.length > 0;
  const [height, saveHeight] = useLayoutPreference('composerHeight');
  const now = useCalendarClock();
  const [sendMode, setSendMode] = useSendMode();
  const pane = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const savedRange = useRef<Range>();
  const composing = useRef(false);
  const focusEditorAtSavedRange = useCallback((options: FocusOptions = { preventScroll: true }) => {
    const element = editor.current;
    if (!element) return;
    element.focus(options);
    const range = savedRange.current;
    if (!range || !element.contains(range.commonAncestorContainer)) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, []);
  const panel = useInputPanel(editor, fileInput, focusEditorAtSavedRange, !!selection || !isFriend);
  useLayoutEffect(() => {
    const root = pane.current;
    const pill = editor.current?.parentElement;
    const history = root?.parentElement?.querySelector<HTMLElement>('[data-message-history]');
    if (!panel.mobile || !pill || !root || !history || selection) return;
    const measure = () => {
      const style = getComputedStyle(pill);
      const height = pill.getBoundingClientRect().height + parseFloat(style.marginBlockStart) + parseFloat(style.marginBlockEnd);
      history.style.setProperty('--chat-overlap', height + 'px');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pill, { box: 'border-box' });
    return () => {
      observer.disconnect();
      history.style.removeProperty('--chat-overlap');
    };
  }, [panel.mobile, panel.open, selection]);
  const [releasedId, setReleasedId] = useState<string>();
  useLayoutEffect(() => {
    if (releasedId && pane.current) composerReleased(pane.current, releasedId);
  }, [releasedId]);
  const sending = useRef(false);
  const revision = useRef(0);
  const imageFiles = useRef(new Map<string, DraftImage>());
  const nextImage = useRef(0);
  const split = usePaneResize(height, saveHeight, () => ({ value: pane.current?.getBoundingClientRect().height ?? height, unitsPerPixel: 1 }), next => {
    const available = pane.current?.parentElement?.clientHeight ?? window.innerHeight;
    return Math.max(minimumHeight, Math.min(next, available - minimumHistory, window.innerHeight * 0.65, composerHeightBounds.max));
  }, 'y', 16);

  function clearImages() {
    for (const image of imageFiles.current.values()) URL.revokeObjectURL(image.url);
    imageFiles.current.clear();
  }

  function clearDraft(element: HTMLElement) {
    element.replaceChildren();
    clearImages();
    setDraftImages([]);
    savedRange.current = undefined;
    setHasText(false);
    onClearReply();
  }

  // 桌面端发送按钮上方是编辑区右列的空白：点它也算点输入区，聚焦编辑区并回到之前的光标。
  function focusEditorFromBlank(event: MouseEvent<HTMLDivElement>) {
    if (!isFriend || window.matchMedia(mobileQuery).matches) return;
    const target = event.target;
    if (!(target instanceof Node) || editor.current?.contains(target)) return;
    if (target instanceof Element && target.closest('button, a, input, [role="menuitem"], [role="separator"]')) return;
    focusEditorAtSavedRange();
  }

  useEffect(() => {
    function rememberSelection() {
      const element = editor.current;
      if (!element) return;
      const range = editorRange(element);
      if (range) {
        savedRange.current = range.cloneRange();
        return;
      }
      // 编辑器仍有焦点但没有选区时，Chromium 可能在下一次点击前自动跳到行首。
      // 只补回当前桌面草稿的有效选区，不夺取焦点或干涉输入法组字。
      const saved = savedRange.current;
      if (document.activeElement !== element || composing.current || !saved || !element.contains(saved.commonAncestorContainer)) return;
      const selection = window.getSelection();
      if (selection?.rangeCount === 0 && !matchMedia(touchInputQuery).matches) {
        selection.addRange(saved.cloneRange());
      }
    }
    document.addEventListener('selectionchange', rememberSelection);
    return () => {
      document.removeEventListener('selectionchange', rememberSelection);
      clearImages();
    };
  }, []);

  // 桌面端切换到会话时默认选中输入区；移动端必须由用户点击唤起系统输入法。
  useEffect(() => {
    if (!window.matchMedia(mobileQuery).matches) editor.current?.focus();
  }, []);

  // 在菜单点击的用户激活期间请求键盘。重复引用同一条消息也会再次执行，预览刷新不会。
  useImperativeHandle(replyFocus, () => () => {
    if (panel.mobile || matchMedia('(pointer: coarse)').matches) return panel.requestKeyboard();
    const element = editor.current;
    if (!element || (composing.current && document.activeElement === element)) return;
    if (document.activeElement !== element || !editorRange(element)) {
      focusEditorAtSavedRange();
      if (!editorRange(element)) window.getSelection()?.collapse(element, element.childNodes.length);
    }
  }, [panel.mobile, panel.requestKeyboard, focusEditorAtSavedRange]);

  useLayoutEffect(() => {
    if (reply && !panel.mobile) revealCaret(editor.current);
  }, [reply, panel.mobile]);

  const replyLatest = useRef(reply);
  replyLatest.current = reply;
  const clearReplyLatest = useRef(onClearReply);
  clearReplyLatest.current = onClearReply;

  const dismissReply = useMergedRefs<HTMLButtonElement>();
  const replying = !!reply;
  useLayoutEffect(() => {
    const button = dismissReply.current;
    if (!button) return;
    // Android 可能在合成轻点时为仍有焦点的正文重开键盘。只在 × 上处理这次触摸，
    // 不改正文焦点和选区。React 的委托 touchstart 是被动监听，不能取消默认手势。
    let finger: number | undefined;
    const start = (event: TouchEvent) => {
      finger = undefined;
      if (button.ownerDocument.activeElement !== editor.current || !event.cancelable || event.touches.length !== 1) return;
      event.preventDefault();
      finger = event.touches[0]!.identifier;
    };
    const end = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      if (!touch || touch.identifier !== finger) return;
      finger = undefined;
      if (!event.touches.length && button.contains(button.ownerDocument.elementFromPoint(touch.clientX, touch.clientY))) {
        clearReplyLatest.current();
      }
    };
    button.addEventListener('touchstart', start, { passive: false });
    button.addEventListener('touchend', end, { passive: true });
    return () => {
      button.removeEventListener('touchstart', start);
      button.removeEventListener('touchend', end);
    };
  }, [dismissReply, replying]);

  // 移动端软键盘的退格有时在 keydown 里拿不到 Backspace（keyCode 229），用 beforeinput 兜底；
  // 桌面端已由 keydown 处理并 preventDefault，不会走到这里。
  useEffect(() => {
    const element = editor.current;
    if (!element) return;
    const beforeInput = (event: Event) => {
      const input = event as InputEvent;
      if (input.inputType !== 'deleteContentBackward' || input.isComposing) return;
      if (!replyLatest.current || !element || !caretAtDraftStart(element)) return;
      event.preventDefault();
      clearReplyLatest.current();
    };
    element.addEventListener('beforeinput', beforeInput);
    return () => element.removeEventListener('beforeinput', beforeInput);
  }, []);

  function updateDraft(updateImages = false) {
    revision.current++;
    const element = editor.current;
    if (!element) return;
    for (const [id, image] of imageFiles.current) {
      if (image.onShelf || element.querySelector('[data-draft-image="' + id + '"]')) continue;
      URL.revokeObjectURL(image.url);
      imageFiles.current.delete(id);
      updateImages = true;
    }
    const draft = readDraft(element, imageFiles.current);
    setHasText(Boolean(draft.text.trim()));
    if (updateImages) setDraftImages(Array.from(imageFiles.current, ([id, image]) => ({ id, image })));
  }

  function insertImages(files: readonly File[], sticker?: ImageAttachment) {
    const element = editor.current;
    if (!element || !isFriend || !files.length) return;
    const problem = imageSelectionError(files, MAX_MESSAGE_IMAGES);
    if (problem) { toast.notify('error', '无法选择图片', problem); return; }
    let range = editorRange(element)?.cloneRange() ?? savedRange.current;
    if (!range || !element.contains(range.commonAncestorContainer)) {
      range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
    }
    const mobile = window.matchMedia(mobileQuery).matches;
    const replaced = mobile ? 0 : range.cloneContents().querySelectorAll('[data-draft-image]').length;
    if (imageFiles.current.size - replaced + files.length > MAX_MESSAGE_IMAGES) {
      toast.notify('error', '图片数量超限', '一条消息最多发送 ' + MAX_MESSAGE_IMAGES + ' 张图片');
      return;
    }
    if (!mobile) range.deleteContents();
    const fragment = document.createDocumentFragment();
    for (const file of files) {
      const id = String(++nextImage.current);
      const url = URL.createObjectURL(file);
      const entry: DraftImage = { file, url, onShelf: mobile, ...(sticker ? { sticker } : {}) };
      imageFiles.current.set(id, entry);
      const chip = mobile ? undefined : document.createElement('span');
      if (chip) {
        chip.dataset.draftImage = id;
        chip.contentEditable = 'false';
        if (sticker) chip.dataset.draftSticker = '';
        if (sticker?.lottie) entry.chip = chip;
      }
      // 解码在插入时进行：blob 可能先于挂载完成，只靠 load 事件会漏掉尺寸。
      entry.dimensions = decodeImage(file).then(bitmap => {
        if (imageFiles.current.get(id) !== entry) { bitmap.close(); return; }
        entry.width = bitmap.width;
        entry.height = bitmap.height;
        if (chip) sizeDraftPreview(chip, desktopPreviewScale, sticker?.width ?? bitmap.width, sticker?.height ?? bitmap.height);
        bitmap.close();
        if (entry.onShelf) setDraftImages(Array.from(imageFiles.current, ([key, item]) => ({ id: key, image: item })));
      }).catch(() => undefined);
      if (!chip) continue;
      if (!entry.chip) {
        const preview = document.createElement('img');
        preview.src = url;
        preview.alt = file.name || '待发送图片';
        chip.append(preview);
      }
      fragment.append(chip);
    }
    if (mobile) {
      updateDraft(true);
      return;
    }
    const last = fragment.lastChild!;
    range.insertNode(fragment);
    range.setStartAfter(last);
    range.collapse(true);
    savedRange.current = range.cloneRange();
    focusEditorAtSavedRange();
    updateDraft(true);
  }

  function paste(event: ClipboardEvent<HTMLDivElement>) {
    event.preventDefault();
    const images = Array.from(event.clipboardData.files);
    if (images.length) { insertImages(images); return; }
    const text = event.clipboardData.getData('text/plain');
    if (text) document.execCommand('insertText', false, text);
    updateDraft();
  }

  function removePreviousImage(): boolean {
    const element = editor.current;
    const selection = window.getSelection();
    if (!element || !selection?.rangeCount || !selection.isCollapsed || !element.contains(selection.anchorNode)) return false;
    const before = selection.getRangeAt(0).cloneRange();
    before.setStart(element, 0);
    const prefix = readDraft(before.cloneContents(), imageFiles.current);
    const previous = prefix.placements.at(-1);
    if (!previous || previous.offset !== prefix.text.length) return false;
    const chips = element.querySelectorAll<HTMLElement>('[data-draft-image]');
    chips[prefix.placements.length - 1]?.remove();
    updateDraft();
    return true;
  }

  function enterEmoji(value: string) {
    const root = editor.current;
    if (!root || !isFriend) return;
    const range = savedRange.current?.cloneRange() ?? document.createRange();
    if (!root.contains(range.commonAncestorContainer)) { range.selectNodeContents(root); range.collapse(false); }
    if (!value && range.collapsed) {
      if (!panel.mobile) {
        focusEditorAtSavedRange();
        if (removePreviousImage()) return;
      }
      const before = range.cloneRange();
      before.setStart(root, 0);
      const prefix = before.toString();
      if (!prefix) { if (reply) onClearReply(); return; }
      const start = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(prefix).containing(prefix.length - 1);
      if (!start) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let offset = start.index;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const size = node.textContent?.length ?? 0;
        if (offset < size) { range.setStart(node, offset); break; }
        offset -= size;
      }
    }
    range.deleteContents();
    if (value) {
      const node = document.createTextNode(value);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
    }
    savedRange.current = range.cloneRange();
    root.normalize();
    if (!panel.mobile) focusEditorAtSavedRange();
    updateDraft(true);
    root.scrollTop = root.scrollHeight;
  }

  async function submit() {
    const element = editor.current;
    if (!element || !canSend || sending.current) return;
    const { text: rawText, placements: inline } = readDraft(element, imageFiles.current);
    const placements = [...inline, ...Array.from(imageFiles.current.values()).filter(image => image.onShelf)
      .map(image => ({ image, offset: rawText.length }))];
    const mobile = window.matchMedia(mobileQuery).matches;
    const text = mobile || !inline.length || inline.at(-1)!.offset < rawText.length
      ? normalizeMessageEnding(rawText) : rawText;
    if (!text.trim() && !placements.length) return;
    if (text.length > MAX_MESSAGE_TEXT) { toast.notify('error', '消息过长', '请缩短文字后再发送'); return; }
    const clientMsgId = randomUuid();
    sending.current = true;
    const version = revision.current;
    try {
      const images = await Promise.all(placements.map(async ({ image, offset }) => {
        const position = mobile ? text.length : Math.min(offset, text.length);
        if (image.sticker) return stickerPart(image.sticker, position);
        const [data] = await Promise.all([image.file.arrayBuffer(), mobile ? image.dimensions : undefined]);
        return { data, name: image.file.name || '图片', offset: position, width: image.width ?? 0, height: image.height ?? 0 };
      }));
      if (!element.isConnected || editor.current !== element || version !== revision.current) return;
      // 发件箱快照与入队应答走不同的消息，先到的一方接管当前草稿。
      let accepted = false;
      const accept = () => {
        if (accepted) return;
        accepted = true;
        if (version !== revision.current || editor.current !== element) {
          if (mobile && pane.current) discardSendOrigin(pane.current, clientMsgId);
          return;
        }
        clearDraft(element);
        if (mobile) setReleasedId(clientMsgId);
      };
      if (mobile && pane.current) measureSend(pane.current, element, clientMsgId, accept);
      await sharedChat.enqueue(conversationId, clientMsgId, { text, ...(reply ? { reply } : {}), images });
      accept();
    } catch (error) {
      if (mobile && pane.current) discardSendOrigin(pane.current, clientMsgId);
      toast.error('消息发送失败', error);
    } finally { sending.current = false; }
  }

  const pickImage = <Button className={mergeClasses(styles.toolButton, panel.mobile && styles.mobileImage,
    panel.mobile && hasText && styles.collapsed)} appearance="subtle"
    icon={panel.mobile ? { className: styles.mobileImageIcon, children: <Image28Regular /> } : <ImageRegular />}
    aria-label="选择图片" title="选择图片" disabled={!isFriend || (panel.mobile && (hasText || draftImages.length >= MAX_MESSAGE_IMAGES))}
    onPointerDown={event => event.preventDefault()} onClick={panel.pickImage} />;
  const picker = <InputPanel editor={editor} tab={panel.tab} switchTab={panel.setTab}
    conversationId={conversationId} canSend={canSend} close={panel.close} expand={panel.expand} input={enterEmoji}
    {...(!panel.mobile && { desktop: { className: styles.toolButton, disabled: !isFriend, onOpen: panel.refresh,
      onInsert: (sticker: ImageAttachment, preview: File) => insertImages([preview], sticker) } })} />;
  const showGif = panel.tab === 'gif' && !hasDraft && !panel.open;
  const showPack = panel.tab === 'packs' && !panel.open;
  const expandButton = panel.open && !hasDraft && (panel.tab !== 'symbols' || panel.expanded);
  return <div ref={pane} className={mergeClasses(styles.pane, !!selection && styles.selecting)} style={{ '--chat-composer-height': split.value + 'px' } as CSSProperties} data-chat-composer data-replying={replying || undefined}
    onClick={selection ? undefined : focusEditorFromBlank}>
    <div className={styles.split} role="separator" aria-label="调整发送区域高度" aria-orientation="horizontal" tabIndex={0}
      aria-valuemin={composerHeightBounds.min} aria-valuemax={composerHeightBounds.max} aria-valuenow={Math.round(split.value)} {...split.handle} />
    {blockedReason ? <Text size={200} className={styles.accessory}>{blockedReason}</Text> : null}
    {draftImages.map(({id,image}) => image.chip && image.sticker
      ? createPortal(<DraftSticker item={image.sticker} poster={image.url}/>,image.chip,id) : null)}
    {draftImages.length ? <div className={styles.attachmentStrip} aria-label="待发送图片">
      {draftImages.map(({ id, image }, index) => <div key={id} className={styles.attachmentTile} data-shelf-image={image.onShelf || undefined}
        style={previewSize(image.width ?? 0, image.height ?? 0, mobilePreviewScale) as CSSProperties}>
        <img className={styles.attachmentImage} src={image.url} alt={image.file.name || '待发送图片'} />
        <Button className={styles.removeImage} shape="circular" size="small" icon={<DismissRegular />}
          aria-label={'移除第 ' + (index + 1) + ' 张图片'}
          onPointerDown={event => event.preventDefault()} onClick={() => {
            editor.current?.querySelector('[data-draft-image="' + id + '"]')?.remove();
            URL.revokeObjectURL(image.url);
            imageFiles.current.delete(id);
            updateDraft(true);
          }} />
      </div>)}
    </div> : null}
    <div className={styles.editing} data-input-pill data-replying={replying || undefined} data-panel-open={panel.open || undefined}
      onTransitionEnd={reply && !panel.mobile ? event => {
        if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows') revealCaret(editor.current);
      } : undefined}>
      <input hidden type="file" multiple accept={imageTypes.join(',')} ref={fileInput}
        onChange={event => { insertImages(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
      <div className={styles.tools}>
        {panel.mobile ? <Button appearance="subtle" className={styles.toolButton} disabled={!isFriend}
          aria-label={panel.open ? '切换到键盘' : '表情'} aria-expanded={panel.open}
          onPointerDown={event => event.preventDefault()} onClick={() => {
            if (panel.open) panel.requestKeyboard();
            else panel.show();
          }}>
          <span aria-hidden data-input-symbol className={mergeClasses(styles.face, showGif && styles.gifFace,
            showPack && styles.packFace, panel.open && styles.keyboard)}>
            <span className={mergeClasses(styles.gifLabel, showGif && styles.gifVisible)}>GIF</span>
            <span data-sticker-fold className={mergeClasses(styles.fold, showPack && styles.turned)} />
            <i /><svg viewBox="0 0 12 6" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6">
              <path d="M2 1.5 Q6 6.4 10 1.5" />
            </svg>
          </span>
        </Button> : <>{pickImage}
          {picker}
        </>}
      </div>
      <div className={styles.replySlot}>
        {reply && <div className={styles.reply} data-composer-reply>
          <ArrowReplyRegular aria-hidden />
          <div>
            <div className={styles.replyHeading}>
              <strong className={styles.ellipsis}>回复 {reply.sender_account_id === accountId ? selfName : peerName}</strong>
              {reply.at && <time>{formatMessageStamp(reply.at, now)}</time>}
            </div>
            <div className={styles.ellipsis}><ReplyPreview reply={reply} /></div>
          </div>
          <Button ref={dismissReply} appearance="subtle" shape="circular" icon={<DismissRegular />} aria-label="取消回复"
            onPointerDown={event => event.preventDefault()} onClick={onClearReply} />
        </div>}
      </div>
      {panel.mobile && pickImage}
      <div ref={editor} className={styles.editor} contentEditable={isFriend} role="textbox"
        onFocus={panel.open ? panel.keyboard : undefined}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        aria-multiline="true" aria-label="输入消息" aria-disabled={!isFriend}
        onInput={() => updateDraft()} onPaste={paste} onDrop={event => event.preventDefault()} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Backspace') {
            if (!window.matchMedia(mobileQuery).matches && removePreviousImage()) { event.preventDefault(); return; }
            // 同 QQ：引用着消息时，在输入区最开头退格是取消引用，不删正文。
            if (reply && editor.current && caretAtDraftStart(editor.current)) {
              event.preventDefault();
              onClearReply();
              return;
            }
          }
          // 移动端保持原样（Enter 发送），桌面端由发送按钮旁的下拉框决定。
          const mobile = window.matchMedia(mobileQuery).matches;
          if (enterSends(mobile ? 'enter' : sendMode, event)) { event.preventDefault(); void submit(); }
        }} />
      {/* 发送按钮不能抢走编辑区焦点：iOS 会因此收起键盘，桌面端也会丢失光标。 */}
      <div className={styles.sendArea}>
        {panel.mobile ? <Button className={styles.round} shape="circular" appearance={expandButton ? 'subtle' : 'primary'}
          aria-label={expandButton ? panel.expanded ? '收起面板' : '展开面板' : '发送'}
          disabled={!expandButton && (!canSend || !hasDraft)} onPointerDown={event => event.preventDefault()}
          onClick={() => expandButton ? panel.expand(!panel.expanded) : void submit()}>
          <span aria-hidden className={mergeClasses(styles.symbol, (hasDraft || expandButton) && styles.hiddenWave)}>
            <SoundWaveCircleRegular />
          </span>
          <span aria-hidden className={mergeClasses(styles.symbol, styles.expandSymbol, !expandButton && styles.hiddenWave, expandButton && panel.expanded && styles.expanded)}>
            <ChevronUpRegular />
          </span>
          <span aria-hidden className={mergeClasses(styles.symbol, !hasDraft && styles.hidden)} data-send-symbol>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
              <path d="M3.1 3.7a1 1 0 0 1 1.38-1.18l16.64 8.52a1.08 1.08 0 0 1 0 1.92L4.48 21.48a1 1 0 0 1-1.38-1.18L5.28 13l9.32-1-9.32-1z" />
            </svg>
          </span>
        </Button> : <Button className={styles.send} appearance="primary" disabled={!canSend || !hasDraft}
          onPointerDown={event => event.preventDefault()} onClick={() => void submit()}>发送</Button>}
        <AppMenu positioning={{ position: 'above', align: 'end' }}
          checkedValues={{ sendMode: [sendMode] }} onCheckedValueChange={(_, data) => {
            const next = data.checkedItems[0];
            if (next !== 'enter' && next !== 'ctrl-enter') return;
            setSendMode(next);
            focusEditorAtSavedRange();
          }}>
          <MenuTrigger disableButtonEnhancement>
            <Button className={styles.sendMode} appearance="primary" icon={<ChevronDownRegular />}
              aria-label="发送方式" title="发送方式" />
          </MenuTrigger>
          <SendModePopover />
        </AppMenu>
      </div>
    </div>
    {panel.mobile ? <div ref={panel.surface} className={styles.panel} data-panel-open={panel.open || undefined}
      style={panel.heldSize === undefined ? undefined : { '--cc-panel-size': panel.heldSize + 'px' } as CSSProperties}
      data-present={panel.present || undefined} data-expanded={panel.expanded || undefined}>
      {panel.present && <div className={styles.panelBody} {...(!panel.open ? { inert: '' } : {})}>
        {picker}
      </div>}
    </div> : <DesktopDrop pane={pane} conversationId={conversationId} peerName={peerName} canSend={canSend}
      allowInsert={isFriend && !selection} insert={insertImages} />}
    {selection}
  </div>;
}
