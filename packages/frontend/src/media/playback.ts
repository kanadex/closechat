/** Hold background players at their last frame while a media surface covers them.
 * A portal can be outside its React parent's DOM subtree. Track the actual mounted surfaces. */
import { useCallback, useRef } from 'react';

const surfaces = new Set<HTMLElement>();
const players = new Map<Element, (active:boolean)=>void>();

function allowed(node: Element, foreground: HTMLElement | undefined) {
  return !document.hidden && (!foreground || foreground.contains(node));
}

function update() {
  const foreground = [...surfaces].at(-1);
  for (const [node,play] of players) play(allowed(node,foreground));
}

export function observePlayback(node:Element, play:(active:boolean)=>void) {
  if (!players.size) document.addEventListener('visibilitychange',update);
  players.set(node,play);
  play(allowed(node,[...surfaces].at(-1)));
  return () => {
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
