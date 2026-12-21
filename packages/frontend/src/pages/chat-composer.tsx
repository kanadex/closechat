/*
 * Owns the bottom split pane, browser editing selection and staged image files.
 * The editable DOM belongs to the browser so React updates never interrupt IME or move the caret.
 * Images are atomic editor nodes and are serialized with UTF-16 offsets on send.
 */
import { useEffect, useRef, useState, type ClipboardEvent, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { Button, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ChevronDownRegular, DismissRegular, ImageRegular } from '@fluentui/react-icons';
import { MAX_IMAGE_UPLOAD_BYTES, MAX_MESSAGE_IMAGES, MAX_MESSAGE_TEXT, type MessageReplyHeader } from '@closechat/shared/protocol';
import { useAppToast } from '../feedback.tsx';
import { normalizeMessageEnding } from '../format.ts';
import { randomUuid } from '../platform-crypto.ts';
import { sharedChat } from '../session-channel.ts';
import { AppMenu } from '../surface-motion.tsx';
import { ReplyPreview } from '../plugins/web-slots.tsx';

import { croppedPreviewImage, previewSize } from './chat-images.tsx';
import { StickerPicker } from './sticker-panel.tsx';

import { usePaneResize } from '../ui.tsx';
import { composerHeightBounds, useLayoutPreference } from '../ui-preferences/layout.ts';
import { enterSends, useSendMode } from '../ui-preferences/send.ts';

const desktopPreviewScale = 0.28;
const mobilePreviewScale = 0.22;
const draftPreviewFrame = { position: 'relative', width: 'var(--preview-width)', aspectRatio: 'var(--preview-ratio)',
  overflow: 'hidden', borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground3 } as const;
const draftPreviewImage = { ...croppedPreviewImage, position: 'absolute', inset: 0 } as const;

const mobileQuery = '(max-width: 767px)';
const narrow = '@media ' + mobileQuery;
const minimumHeight = composerHeightBounds.min;
const minimumHistory = 130;
const useStyles = makeStyles({
  pane: { position: 'relative', flexShrink: 0, display: 'flex', flexDirection: 'column',
    height: 'var(--chat-composer-height)', minHeight: minimumHeight + 'px', maxHeight: '65dvh', borderTop: '1px solid ' + tokens.colorNeutralStroke2,
    [narrow]: { height: 'auto', minHeight: 0, maxHeight: '42dvh' } },
  selecting: {
    '& > :not([data-selection-bar])': { visibility: 'hidden', pointerEvents: 'none' },
    [narrow]: { minHeight: 'calc(56px + env(safe-area-inset-bottom))' },
  },
  split: { position: 'absolute', zIndex: 1, insetInline: 0, top: '-5px', height: '9px', cursor: 'ns-resize', touchAction: 'none',
    ':focus-visible': { outline: '1px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' },
    [narrow]: { display: 'none' } },
  editing: { display: 'grid', flex: '1 1 auto', minHeight: 0, minWidth: 0, gap: '4px 8px', padding: '2px 12px 8px',
    gridTemplateAreas: '"tools tools" "editor send"', gridTemplateColumns: 'minmax(0, 1fr) auto', gridTemplateRows: 'auto minmax(0, 1fr)',
    [narrow]: { paddingTop: '8px', gridTemplateAreas: '"tools editor send"', gridTemplateColumns: 'auto minmax(0, 1fr) auto', gridTemplateRows: 'minmax(0, 1fr)', alignItems: 'end' } },
  tools: { gridArea: 'tools', justifySelf: 'start', display: 'flex', alignItems: 'center', gap: '2px',
    [narrow]: { width: '72px', minWidth: '72px', height: '36px', padding: 0 } },
  toolButton: { [narrow]: { width: '36px', minWidth: '36px', height: '36px', padding: 0 } },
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
    [narrow]: { boxSizing: 'border-box', minHeight: '36px', maxHeight: '24dvh', lineHeight: '20px', padding: '7px 8px',
      border: '1px solid ' + tokens.colorNeutralStroke1, borderRadius: tokens.borderRadiusMedium,
      '& [data-draft-image]': { display: 'none' } } },
  attachmentStrip: { display: 'flex', alignItems: 'flex-start', flexShrink: 0, gap: '6px', overflowX: 'auto', padding: '4px 12px',
    '&:not(:has([data-shelf-image]))': { display: 'none', [narrow]: { display: 'flex' } },
    '& > :not([data-shelf-image])': { display: 'none', [narrow]: { display: 'block' } } },
  attachmentTile: { ...draftPreviewFrame, flex: 'none' },
  attachmentImage: draftPreviewImage,
  removeImage: { position: 'absolute', top: 0, insetInlineEnd: 0, minWidth: '24px', minHeight: '24px', width: '24px', height: '24px', padding: 0 },
  accessory: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, padding: '0 12px', backgroundColor: tokens.colorNeutralBackground2 },
  quoteName: { color: tokens.colorBrandForeground1, fontWeight: tokens.fontWeightSemibold, flexShrink: 0 },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
});

type DraftImage = { file: File; url: string; onShelf?: boolean; width?: number; height?: number };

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
  onClearReply: () => void;
}

export function ChatComposer({ selection, conversationId, isFriend, canSend, blockedReason, accountId, selfName, peerName, reply, onClearReply }: ComposerProps) {
  const styles = useStyles();
  const toast = useAppToast();
  const [hasDraft, setHasDraft] = useState(false);
  const [draftImages, setDraftImages] = useState<Array<{ id: string; image: DraftImage }>>([]);
  const [height, saveHeight] = useLayoutPreference('composerHeight');
  const [sendMode, setSendMode] = useSendMode();
  const pane = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageFiles = useRef(new Map<string, DraftImage>());
  const nextImage = useRef(0);
  const savedRange = useRef<Range>();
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
    setHasDraft(false);
    onClearReply();
  }

  function focusEditorAtSavedRange() {
    const element = editor.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    const range = savedRange.current;
    if (!range || !element.contains(range.commonAncestorContainer)) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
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
      const selection = window.getSelection();
      if (selection?.rangeCount && editor.current?.contains(selection.getRangeAt(0).commonAncestorContainer)) {
        savedRange.current = selection.getRangeAt(0).cloneRange();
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

  // 引用消息是用户点的「回复」，下一步就是打字：把焦点还给编辑区，光标落在正文末尾。
  // 与「进入会话」「发送后」的静默聚焦不同，这里是一次明确的操作意图。
  // 更新引用预览不代表用户重新点了回复，不能抢回焦点或移动正在输入的光标。
  const replySeq = reply?.reply_to_msg_id;
  useEffect(() => {
    if (replySeq === undefined) return;
    const element = editor.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
    savedRange.current = range.cloneRange();
  }, [replySeq]);

  const replyLatest = useRef(reply);
  replyLatest.current = reply;
  const clearReplyLatest = useRef(onClearReply);
  clearReplyLatest.current = onClearReply;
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
    const element = editor.current;
    if (!element) return;
    for (const [id, image] of imageFiles.current) {
      if (image.onShelf || element.querySelector('[data-draft-image="' + id + '"]')) continue;
      URL.revokeObjectURL(image.url);
      imageFiles.current.delete(id);
      updateImages = true;
    }
    const draft = readDraft(element, imageFiles.current);
    setHasDraft(Boolean(draft.text.trim() || imageFiles.current.size));
    if (updateImages) setDraftImages(Array.from(imageFiles.current, ([id, image]) => ({ id, image })));
  }

  function insertImages(files: readonly File[]) {
    const element = editor.current;
    if (!element || !isFriend || !files.length) return;
    if (files.some(file => !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > MAX_IMAGE_UPLOAD_BYTES)) {
      toast.notify('error', '无法选择图片', '请选择 10 MiB 以内的 JPEG、PNG 或 WebP 图片');
      return;
    }
    const selection = window.getSelection();
    const liveRange = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    let range = liveRange && element.contains(liveRange.commonAncestorContainer) ? liveRange.cloneRange() : savedRange.current;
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
      imageFiles.current.set(id, { file, url, onShelf: mobile });
      const chip = mobile ? undefined : document.createElement('span');
      if (chip) {
        chip.dataset.draftImage = id;
        chip.contentEditable = 'false';
      }
      // 解码在插入时进行：blob 可能先于挂载完成，只靠 load 事件会漏掉尺寸。
      void createImageBitmap(file).then(bitmap => {
        const entry = imageFiles.current.get(id);
        if (!entry) { bitmap.close(); return; }
        entry.width = bitmap.width;
        entry.height = bitmap.height;
        if (chip) sizeDraftPreview(chip, desktopPreviewScale, bitmap.width, bitmap.height);
        bitmap.close();
        if (entry.onShelf) setDraftImages(Array.from(imageFiles.current, ([key, item]) => ({ id: key, image: item })));
      }).catch(() => undefined);
      if (!chip) continue;
      const preview = document.createElement('img');
      preview.src = url;
      preview.alt = file.name || '待发送图片';
      chip.append(preview);
      fragment.append(chip);
    }
    if (mobile) {
      updateDraft(true);
      return;
    }
    const caret = document.createTextNode('');
    fragment.append(caret);
    range.insertNode(fragment);
    range.setStart(caret, 0);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    savedRange.current = range.cloneRange();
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

  async function submit() {
    const element = editor.current;
    if (!element || !canSend) return;
    const { text: rawText, placements: inline } = readDraft(element, imageFiles.current);
    const placements = [...inline, ...Array.from(imageFiles.current.values()).filter(image => image.onShelf)
      .map(image => ({ image, offset: rawText.length }))];
    const mobile = window.matchMedia(mobileQuery).matches;
    const text = mobile || !inline.length || inline.at(-1)!.offset < rawText.length
      ? normalizeMessageEnding(rawText) : rawText;
    if (!text.trim() && !placements.length) return;
    if (text.length > MAX_MESSAGE_TEXT) { toast.notify('error', '消息过长', '请缩短文字后再发送'); return; }
    const clientMsgId = randomUuid();
    const images = await Promise.all(placements.map(async ({ image, offset }) => ({
      // Safari 无法在 MessagePort 上克隆 File，端口只送字节。
      data: await image.file.arrayBuffer(),
        name: image.file.name || '图片',
      offset: mobile ? text.length : Math.min(offset, text.length),
      width: image.width ?? 0,
      height: image.height ?? 0,
    })));
    const draft = { text, ...(reply ? { reply } : {}), images };
    try {
      await sharedChat.enqueue(conversationId, clientMsgId, draft);
      clearDraft(element);
    } catch (error) {
      toast.error('消息发送失败', error);
    }
  }

  return <div ref={pane} className={mergeClasses(styles.pane, !!selection && styles.selecting)} style={{ '--chat-composer-height': split.value + 'px' } as CSSProperties} data-chat-composer
    onClick={selection ? undefined : focusEditorFromBlank}>
    <div className={styles.split} role="separator" aria-label="调整发送区域高度" aria-orientation="horizontal" tabIndex={0}
      aria-valuemin={composerHeightBounds.min} aria-valuemax={composerHeightBounds.max} aria-valuenow={Math.round(split.value)} {...split.handle} />
    {blockedReason ? <Text size={200} className={styles.accessory}>{blockedReason}</Text> : null}
    {reply ? <div className={styles.accessory}>
      <span className={styles.quoteName}>{reply.sender_account_id === accountId ? selfName : peerName}</span>
      <span className={styles.ellipsis}><ReplyPreview reply={reply} /></span>
      <Button appearance="subtle" size="small" icon={<DismissRegular />} aria-label="取消回复" onClick={onClearReply} />
    </div> : null}
    {draftImages.length ? <div className={styles.attachmentStrip} aria-label="待发送图片">
      {draftImages.map(({ id, image }, index) => <div key={id} className={styles.attachmentTile} data-shelf-image={image.onShelf || undefined}
        style={previewSize(image.width ?? 0, image.height ?? 0, mobilePreviewScale) as CSSProperties}>
        <img className={styles.attachmentImage} src={image.url} alt={image.file.name || '待发送图片'} />
        <Button className={styles.removeImage} shape="circular" size="small" icon={<DismissRegular />}
          aria-label={'移除第 ' + (index + 1) + ' 张图片'} onClick={() => {
            editor.current?.querySelector('[data-draft-image="' + id + '"]')?.remove();
            URL.revokeObjectURL(image.url);
            imageFiles.current.delete(id);
            updateDraft(true);
          }} />
      </div>)}
    </div> : null}
    <div className={styles.editing}>
      <input hidden type="file" multiple accept="image/jpeg,image/png,image/webp" ref={fileInput}
        onChange={event => { insertImages(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
      <div className={styles.tools}>
        <Button className={styles.toolButton} appearance="subtle" icon={<ImageRegular />} aria-label="选择图片" title="选择图片"
          disabled={!isFriend} onPointerDown={event => event.preventDefault()} onClick={() => fileInput.current?.click()} />
        <StickerPicker className={styles.toolButton} conversationId={conversationId} canSend={canSend} disabled={!isFriend} />
      </div>
      <div ref={editor} className={styles.editor} contentEditable={isFriend} role="textbox"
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
        <Button className={styles.send} appearance="primary" disabled={!canSend || !hasDraft}
          onPointerDown={event => event.preventDefault()} onClick={() => void submit()}>发送</Button>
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
          <MenuPopover><MenuList>
            <MenuItemRadio name="sendMode" value="enter">按 Enter 发送</MenuItemRadio>
            <MenuItemRadio name="sendMode" value="ctrl-enter">按 Ctrl+Enter 发送</MenuItemRadio>
          </MenuList></MenuPopover>
        </AppMenu>
      </div>
    </div>
    {selection}
  </div>;
}
