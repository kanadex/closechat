/*
 * 输入区提供发送前的坐标，时间线提供本地行。两者按发件箱 ID 配对，
 * 底栏提交收起布局后在原气泡上播放一次过渡，结束或中断时归还布局。
 */
type Origin = {
  id: string; editor: HTMLElement; field: DOMRect; line: DOMRect; at: number;
  rows: Map<HTMLElement, number>; accept: () => void; released: boolean;
};
const origins = new WeakMap<HTMLElement, Origin>();
const flights = new WeakMap<HTMLElement, { bubble: HTMLElement; finish: () => void }>();
const reduceMotion = '(prefers-reduced-motion: reduce)';

// 时间、左缘收拢、上移、显现。横向运动在离开编辑区之前完成。
const trajectory = [
  [0, 0, 0, .52],
  [.07, .32, .01, .59],
  [.16, .78, .11, .72],
  [.26, .98, .32, .88],
  [.34, 1, .49, 1],
  [.48, 1, .71, 1],
  [.62, 1, .87, 1],
  [.79, 1, .98, 1],
  [1, 1, 1, 1],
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
  const field = editor.getBoundingClientRect();
  const line = firstLine(editor);
  origins.set(list, { id, editor, field, line, rows, accept, released: false, at: performance.now() });
}

// 入队应答和本地行可按任意顺序到达。引用栏、附件栏退出布局后才有真实落点。
export function composerReleased(pane: HTMLElement, id: string) {
  const list = historyOf(pane);
  if (!list) return;
  const source = origins.get(list);
  if (source?.id !== id) return;
  // 发送时由气泡接管位移。先把回复行交到收起的终点，避免在过渡中途量到旧落点。
  for (const animation of source.editor.parentElement?.getAnimations() ?? []) {
    if (animation instanceof CSSTransition && animation.transitionProperty === 'grid-template-rows') animation.finish();
  }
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
  const simple = text && end && start.height <= 42 && text.getClientRects().length === 1 &&
    !bubble.querySelector('[data-reply-to], [data-media-preview]');
  const extra = simple ? Math.max(0, end.left - line.left) : 0;
  const copy = extra > 0 ? text : null;
  const display = copy?.style.display ?? '';
  const dy = simple
    ? line.top - end.top + (line.height - end.height) / 2
    : start.bottom - target.bottom;
  const timing = { duration: 240, fill: 'both' as const };
  const animations: Animation[] = [];
  const changes: Array<[HTMLElement, number]> = [];
  for (const [previous, oldTop] of source.rows) {
    if (!previous.isConnected) continue;
    const delta = oldTop - previous.getBoundingClientRect().top;
    if (Math.abs(delta) >= 1 && Math.abs(delta) <= list.clientHeight) changes.push([previous, delta]);
  }

  const effects = new AbortController();
  const finish = () => {
    if (flights.get(list)?.finish !== finish) return;
    flights.delete(list);
    effects.abort();
    for (const animation of animations) animation.cancel();
    if (copy) copy.style.display = display;
    delete bubble.dataset.sendingMotion;
    delete source.editor.dataset.sendOrigin;
  };
  flights.set(list, { bubble, finish });
  const options = { signal: effects.signal };
  window.addEventListener('closechat:invalidate', finish, options);
  window.addEventListener('resize', finish, options);
  window.visualViewport?.addEventListener('resize', finish, options);
  document.addEventListener('visibilitychange', finish, options);
  motion.addEventListener('change', finish, options);
  list.addEventListener('pointerdown', finish, options);
  list.addEventListener('wheel', finish, options);
  try {
    // 气泡绕右缘收拢，文字绕同一气泡的左缘反向缩放。两条轨迹共用时间轴，行宽始终等于最终排版宽度。
    const frames: Keyframe[] = [];
    const letters: Keyframe[] = [];
    const inset = end ? end.left - target.left : 0;
    for (const [index, [offset, x, y, opacity]] of trajectory.entries()) {
      const scale = 1 + extra * (1 - x) / target.width;
      frames.push({ offset, transformOrigin: '0 0', opacity,
        transform: 'translate(' + (-extra * (1 - x)) + 'px,' + dy * (1 - y) + 'px) scaleX(' + scale + ')' });
      if (!copy) continue;
      const next = trajectory[index + 1];
      // 两条线性插值曲线的乘积并不恒为一。按缩放比细分倒数曲线，限制单字在收拢时的伸缩。
      const ratio = next ? scale / (1 + extra * (1 - next[1]) / target.width) : 1;
      const steps = Math.max(1, Math.ceil(Math.log(ratio) / Math.log(1.1)));
      for (let i = 0; i < steps; i++) {
        const factor = Math.pow(ratio, -i / steps);
        const progress = ratio > 1 ? (1 - factor) / (1 - 1 / ratio) : 0;
        letters.push({ offset: offset + ((next?.[0] ?? offset) - offset) * progress,
          transformOrigin: -inset + 'px center', transform: 'scaleX(' + 1 / (scale * factor) + ')' });
      }
    }
    bubble.dataset.sendingMotion = '';
    if (copy) copy.style.display = 'inline-block';
    const flight = bubble.animate(frames, timing);
    animations.push(flight);
    if (copy) animations.push(copy.animate(letters, timing));
    for (const [previous, delta] of changes) {
      animations.push(previous.animate(trajectory.map(([offset, , y]) => ({
        offset, transform: 'translateY(' + (1 - y) * delta + 'px)',
      })), timing));
    }
    const avatar = row.firstElementChild;
    const meta = holder.nextElementSibling;
    for (const accessory of [avatar, meta]) {
      if (!accessory || accessory.contains(bubble)) continue;
      const travel = Math.min(dy, view.bottom - accessory.getBoundingClientRect().bottom);
      animations.push(accessory.animate(trajectory.map(([offset, , y]) => ({
        offset, opacity: y, translate: '0px ' + (1 - y) * travel + 'px',
      })), timing));
    }
    source.editor.dataset.sendOrigin = '';
    flight.finished.then(finish, finish);
  } catch {
    finish();
  }
}
