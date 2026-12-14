/*
 * Scroll snapshots for tab resume. The browser owns the live scroll position; this module only
 * records which row the reader was on so the same view can be put back after a route round trip.
 * Files, the settings cache list and the conversation list all use the same arithmetic.
 */
export interface ScrollAnchor {
  /** Value of the row's stable data attribute; row index is not stable across reloads. */
  key: string;
  /** Row top relative to the scroll container's top edge, in pixels. */
  offset: number;
}

export interface ScrollSnapshot {
  top: number;
  anchor?: ScrollAnchor;
}

/** Sticky headers sit above the first readable row, so anchoring starts below this height. */
export const anchorHeadroom = 42;

export function captureScroll(root: HTMLElement, itemSelector: string, keyAttribute: string): ScrollSnapshot {
  const top = root.scrollTop;
  const bounds = root.getBoundingClientRect();
  const snapshot: ScrollSnapshot = { top };
  if (!top) return snapshot;
  for (const item of root.querySelectorAll<HTMLElement>(itemSelector)) {
    const box = item.getBoundingClientRect();
    if (box.bottom <= bounds.top + anchorHeadroom) continue;
    if (box.top < bounds.bottom) {
      const key = item.getAttribute(keyAttribute);
      if (key) snapshot.anchor = { key, offset: box.top - bounds.top };
    }
    break;
  }
  return snapshot;
}

/** Uses the anchor when that row still exists, otherwise falls back to the recorded offset. */
export function anchoredScrollTop(currentTop: number, itemTop: number | undefined, rootTop: number,
  offset: number | undefined, fallback: number): number {
  if (itemTop === undefined || offset === undefined) return fallback;
  return Math.max(0, currentTop + itemTop - rootTop - offset);
}

/** Returns true when the row anchor was found; a false result means the pixel offset was used. */
export function restoreScroll(root: HTMLElement, snapshot: ScrollSnapshot, itemSelector: string, keyAttribute: string): boolean {
  const anchor = snapshot.anchor;
  const item = anchor?.key
    ? root.querySelector<HTMLElement>(itemSelector + '[' + keyAttribute + '="' + CSS.escape(anchor.key) + '"]')
    : null;
  root.scrollTop = anchoredScrollTop(root.scrollTop, item?.getBoundingClientRect().top,
    root.getBoundingClientRect().top, anchor?.offset, snapshot.top);
  return Boolean(item);
}
