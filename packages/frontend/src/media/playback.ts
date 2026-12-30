/** Hold background players at their last frame while a media surface covers them.
 * A portal can be outside its React parent's DOM subtree. Track the actual mounted surfaces. */
import { useCallback, useRef } from 'react';

const surfaces = new Set<HTMLElement>();
const players = new Map<Element, (active:boolean)=>void>();

// A grid row can leave the viewport and return without React replacing any of
// its players. Apply the visibility change to that row on the observer turn.
const hiddenRows = new WeakSet<Element>();
const rowPlayers = new WeakMap<Element, Set<Element>>();

function allowed(node: Element, foreground: HTMLElement | undefined) {
  const row = node.closest('[data-pack-row]');
  return !document.hidden && (!row || !hiddenRows.has(row)) && (!foreground || foreground.contains(node));
}

export function setRowPlayback(row: Element, visible: boolean) {
  if (visible) hiddenRows.delete(row);
  else hiddenRows.add(row);
  const foreground = [...surfaces].at(-1);
  for (const node of rowPlayers.get(row) ?? []) players.get(node)?.(allowed(node,foreground));
}

function update() {
  const foreground = [...surfaces].at(-1);
  for (const [node,play] of players) play(allowed(node,foreground));
}

export function observePlayback(node:Element, play:(active:boolean)=>void) {
  if (!players.size) document.addEventListener('visibilitychange',update);
  const row = node.closest('[data-pack-row]');
  if (row) {
    const set = rowPlayers.get(row) ?? new Set<Element>();
    set.add(node);
    rowPlayers.set(row,set);
  }
  players.set(node,play);
  play(allowed(node,[...surfaces].at(-1)));
  return () => {
    if (row) rowPlayers.get(row)?.delete(node);
    players.delete(node);
    if (!players.size) document.removeEventListener('visibilitychange',update);
  };
}

// Playback follows the actual portal stack. An entering or exiting viewer is
// still visible, so its own animation is never put on hold for a transition.
export function usePlaybackSurface() {
  const mounted = useRef<HTMLElement>();
  return useCallback((node: HTMLDivElement | null) => {
    if (mounted.current) surfaces.delete(mounted.current);
    mounted.current = node ?? undefined;
    if (node) surfaces.add(node);
    update();
  }, []);
}
