/*
 * 输入区提供发送前的坐标，时间线提供本地行。两者按发件箱 ID 配对，
 * 底栏提交收起布局后在原气泡上播放一次过渡，结束或中断时归还布局。
 */
type Origin = {
  id: string; editor: HTMLElement; field: DOMRect; line: DOMRect; right: number; at: number;
  font: number; color: string; rows: Map<HTMLElement, number>; accept: () => void; released: boolean;
};
const origins = new WeakMap<HTMLElement, Origin>();
const flights = new WeakMap<HTMLElement, { bubble: HTMLElement; finish: () => void }>();
const reduceMotion = '(prefers-reduced-motion: reduce)';

// 时间、正文横移、气泡抬升、右缘离开输入栏、背景显色。右缘最后才让出头像的位置。
const trajectory = [
  [0, 0, 0, 0, 0],
  [.07, .24, .01, 0, .13],
  [.16, .64, .11, .01, .37],
  [.26, .89, .32, .09, .67],
  [.37, .97, .53, .36, .88],
  [.48, 1, .71, .68, 1],
  [.62, 1, .87, .94, 1],
  [.79, 1, .98, 1, 1],
  [1, 1, 1, 1, 1],
] as const;

function firstLine(element: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getClientRects()[0] ?? element.getBoundingClientRect();
}

function historyOf(pane: HTMLElement) {
  return pane.parentElement?.querySelector<HTMLElement>('[data-message-history]');
}

export function measureSend(pane: HTMLElement, editor: HTMLElement, id: string, accept: () => void) {
  const list = historyOf(pane);
  const pill = editor.parentElement;
  if (!list || !pill || matchMedia(reduceMotion).matches) return;
  cancelSendMotion(list);
  const view = list.getBoundingClientRect();
  const rows = new Map<HTMLElement, number>();
  for (const row of list.querySelectorAll<HTMLElement>('[data-timeline-row]')) {
    const box = row.getBoundingClientRect();
    if (box.bottom > view.top && box.top < view.bottom) rows.set(row, box.top);
  }
  const style = getComputedStyle(editor);
  const field = editor.getBoundingClientRect();
  const line = firstLine(editor);
  origins.set(list, { id, editor, field, line, right: pill.getBoundingClientRect().right - 4,
    font: parseFloat(style.fontSize), color: style.color, rows, accept, released: false, at: performance.now() });
}

// 入队应答和本地行可按任意顺序到达。引用栏、附件栏退出布局后才有真实落点。
export function composerReleased(pane: HTMLElement, id: string) {
  const list = historyOf(pane);
  if (!list) return;
  const source = origins.get(list);
  if (source?.id !== id) return;
  source.released = true;
  playSendMotion(list);
}

export function discardSendOrigin(pane: HTMLElement, id: string) {
  const list = historyOf(pane);
  if (list && origins.get(list)?.id === id) origins.delete(list);
}

export function cancelSendMotion(list: HTMLElement) {
  origins.delete(list);
  flights.get(list)?.finish();
}

export function playSendMotion(list: HTMLElement) {
  const active = flights.get(list);
  if (active && !list.contains(active.bubble)) active.finish();
  const source = origins.get(list);
  if (!source) return;
  if (performance.now() - source.at > 1200 || !source.editor.isConnected) { origins.delete(list); return; }
  const row = list.querySelector<HTMLElement>('[data-row-key="local:' + CSS.escape(source.id) + '"]');
  const bubble = row?.querySelector<HTMLElement>('[data-message-bubble]');
  const holder = bubble?.parentElement;
  if (!row || !bubble || !holder) return;
  if (!source.released) { source.accept(); return; }
  origins.delete(list);
  const motion = matchMedia(reduceMotion);
  if (motion.matches || document.hidden || row.dataset.sendState === 'failed') return;

  const target = bubble.getBoundingClientRect();
  const view = list.getBoundingClientRect();
  if (!target.width || target.bottom < view.top || target.top > view.bottom || target.top > source.field.bottom) return;
  const text = bubble.querySelector<HTMLElement>('[data-send-text]');
  const start = source.field;
  const line = source.line;
  const end = text && firstLine(text);
  const simple = !!end && !bubble.querySelector('[data-reply-to], [data-media-preview]');
  const style = getComputedStyle(bubble);
  const radius = parseFloat(style.borderTopLeftRadius);
  const color = style.color, fill = style.backgroundColor, font = parseFloat(style.fontSize);
  const slot = holder.getBoundingClientRect();
  const left = end ? line.left - (end.left - target.left) : start.left;
  const height = Math.min(start.height, target.height);
  const top = simple && start.height <= 42
    ? line.top + (line.height - end.height) / 2 - (end.top - target.top)
    : start.top + (start.height - height) / 2;
  const right = Math.max(source.right, left + 1);
  const timing = { duration: 240, fill: 'both' as const };
  const animations: Animation[] = [];
  const changes: Array<[HTMLElement, number]> = [];
  for (const [previous, oldTop] of source.rows) {
    if (!previous.isConnected) continue;
    const delta = oldTop - previous.getBoundingClientRect().top;
    if (Math.abs(delta) >= 1 && Math.abs(delta) <= list.clientHeight) changes.push([previous, delta]);
  }

  // 保持列表测量盒不变，让原气泡跨过滚动裁剪区。回执继续更新同一节点。
  const holderStyle = holder.getAttribute('style');
  const bubbleStyle = bubble.getAttribute('style');
  const effects = new AbortController();
  const finish = () => {
    if (flights.get(list)?.finish !== finish) return;
    flights.delete(list);
    effects.abort();
    for (const animation of animations) animation.cancel();
    if (holderStyle === null) holder.removeAttribute('style'); else holder.setAttribute('style', holderStyle);
    if (bubbleStyle === null) bubble.removeAttribute('style'); else bubble.setAttribute('style', bubbleStyle);
    delete bubble.dataset.sendingMotion;
    delete source.editor.dataset.sendOrigin;
  };
  flights.set(list, { bubble, finish });
  const options = { signal: effects.signal };
  window.addEventListener('closechat:invalidate', finish, options);
  window.addEventListener('resize', finish, options);
  document.addEventListener('visibilitychange', finish, options);
  motion.addEventListener('change', finish, options);
  list.addEventListener('pointerdown', finish, options);
  list.addEventListener('wheel', finish, options);
  try {
    Object.assign(holder.style, { width: slot.width + 'px', height: slot.height + 'px' });
    Object.assign(bubble.style, { position: 'fixed', top: '0', left: '0', zIndex: '5', pointerEvents: 'none',
      maxWidth: 'none', width: target.width + 'px', height: target.height + 'px', boxSizing: 'border-box',
      overflow: 'hidden', contain: 'layout paint', transformOrigin: 'top left' });
    const base = bubble.getBoundingClientRect();
    const mix = (a: number, b: number, t: number) => a + (b - a) * t;
    const frames = trajectory.map(([offset, x, y, edge, ink]) => {
      const l = mix(left, target.left, x);
      const r = mix(right, target.right, edge);
      const t = mix(top, target.top, y);
      return {
        offset, transform: 'translate3d(' + (l - base.left) + 'px,' + (t - base.top) + 'px,0)',
        width: Math.max(1, r - l) + 'px', height: mix(height, target.height, y) + 'px',
        borderRadius: mix(Math.min(22, height / 2), radius, y) + 'px',
        backgroundColor: 'color-mix(in srgb, ' + fill + ' ' + (100 * ink) + '%, transparent)',
        color: 'color-mix(in srgb, ' + color + ' ' + (100 * x) + '%, ' + source.color + ')',
        fontSize: (simple ? mix(source.font, font, x) : font) + 'px',
      };
    });
    const flight = bubble.animate(frames, timing);
    animations.push(flight);
    for (const [previous, delta] of changes) {
      animations.push(previous.animate(trajectory.map(([offset, , y]) => ({
        offset, transform: 'translateY(' + (1 - y) * delta + 'px)',
      })), timing));
    }
    const avatar = row.firstElementChild;
    const meta = holder.nextElementSibling;
    for (const accessory of [avatar, meta]) {
      if (!accessory || accessory.contains(bubble)) continue;
      animations.push(accessory.animate(trajectory.map(([offset, , y, edge]) => ({
        offset, opacity: edge, transform: 'translateY(' + (1 - y) * (top - target.top) + 'px)',
      })), timing));
    }
    bubble.dataset.sendingMotion = '';
    source.editor.dataset.sendOrigin = '';
    flight.finished.then(finish, finish);
  } catch {
    finish();
  }
}
