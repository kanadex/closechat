/*
 * Minimal history router: path matching, pushState navigation and a subscription the
 * page chrome uses for transition and progress. The product has a fixed route table,
 * so a full router dependency would add weight without removing work.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { currentPath, routeVisits, tabResume, type RouteVisit } from './route-path.ts';
import { captureScroll, restoreScroll, type ScrollSnapshot } from './scroll-resume.ts';

const listeners = new Set<() => void>();
const beforeRender = new Set<() => void>();

export { currentPath, tabResume } from './route-path.ts';

function notify(): void {
  // Capture geometry before any subscriber can replace content, e.g. when
  // revoking a plugin session immediately changes a long page to a short form.
  for (const capture of beforeRender) capture();
  for (const listener of listeners) listener();
}


function onPop() {
  routeVisits.move(currentPath(), 'open', window.history.state?.visit);
  notify();
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener('popstate', onPop);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('popstate', onPop);
  };
}

type NavigationOptions = { samePage?: boolean; replace?: boolean; returnTo?: string; intent?: 'tab' | 'back' };
export function navigate(to: string, options: NavigationOptions = {}): void {
  if (typeof window === 'undefined') return;
  const history = window.history;
  if (!options.replace && history.state?.visit !== routeVisits.get().id) {
    history.replaceState({ ...history.state, visit: routeVisits.get().id }, '');
  }
  const url = new URL(to, window.location.href);
  if (url.origin !== window.location.origin) throw new Error('只能在站内导航');
  const path = url.pathname + url.search;
  if (path === currentPath() && !options.replace) return;
  const samePage = options.samePage && url.pathname===window.location.pathname;
  const entry = routeVisits.move(path, options.intent ?? (options.replace ? 'replace' : 'open'),
    samePage ? routeVisits.get().id : undefined);
  const state = samePage ? { ...history.state, visit:entry.id }
    : { visit: entry.id, ...(options.returnTo ? { returnTo: options.returnTo } : !options.replace && !options.intent ? { internal: true } : {}) };
  if (options.replace) history.replaceState(state, '', to);
  else history.pushState(state, '', to);
  notify();
}

// Descendants of a leaving transition still belong to the displayed visit.
// Access revocation must always observe the live location, including during fade.
export const RouteScope = createContext<RouteVisit | null>(null);
const passive = () => () => {};
export function useRouteVisit(): RouteVisit {
  const displayed = useContext(RouteScope);
  const live = useSyncExternalStore(displayed ? passive : subscribe, routeVisits.get, routeVisits.get);
  return displayed ?? live;
}
export function useLivePath() {
  return useSyncExternalStore(subscribe, currentPath, () => '/');
}
export function usePath() { return useRouteVisit().path; }

export function useRouteKey(slot: string) {
  return 'visit:' + useRouteVisit().id + ':' + slot;
}

/** One scroll owner per pane. Specialised paged lists supply their own row anchor. */
export function useRouteScroll({ anchor, ready = true, shared }: {
  anchor?: string; ready?: boolean; shared?: string;
} = {}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useRouteVisit().id;
  const visit = shared ? 0 : id;
  const key = shared ?? 'visit:' + visit + ':scroll';
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !ready) return;
    const saved = tabResume.read<ScrollSnapshot>(key);
    let cancel: (() => void) | undefined;
    if (saved?.top) cancel = resumeScroll(root, saved, anchor);
    else if (root.scrollTop) root.scrollTop = 0;
    let leaving = false;
    function save(root: HTMLDivElement) {
      if (!root.clientHeight) return;
      const snapshot = anchor ? captureScroll(root, '[' + anchor + ']', anchor) : { top: root.scrollTop };
      if (snapshot.top > 0) tabResume.save(key, snapshot);
      else tabResume.drop(key);
    }
    const capture = () => {
      if (routeVisits.get().id === visit) { leaving = false; return; }
      if (!leaving) save(root);
      leaving = true;
    };
    if (!shared) beforeRender.add(capture);
    return () => {
      beforeRender.delete(capture);
      cancel?.();
      if (!leaving) save(root);
    };
  }, [key, anchor, ready, shared, visit]);
  return ref;
}

// A shell, spinner or sandbox may initially be shorter than the saved offset.
// Wait for actual layout changes and yield permanently on the first user input.
function resumeScroll(root: HTMLElement, saved: ScrollSnapshot, anchor?: string) {
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  const observer = new ResizeObserver(apply);
  const children = new MutationObserver(observe);
  function stop() {
    observer.disconnect();
    children.disconnect();
    for (const event of inputs) root.removeEventListener(event, stop, true);
  }
  function apply() {
    if (!root.clientHeight) return;
    if (anchor && restoreScroll(root, saved, '[' + anchor + ']', anchor)) return stop();
    root.scrollTop = saved.top;
    if (root.scrollHeight - root.clientHeight >= saved.top) stop();
  }
  function observe() {
    observer.disconnect();
    observer.observe(root);
    for (const child of root.children) observer.observe(child);
    apply();
  }
  for (const event of inputs) root.addEventListener(event, stop, { capture: true, passive: true });
  children.observe(root, { childList: true });
  observe();
  return stop;
}

export interface RouteMatch {
  path: string;
  params: Record<string, string>;
}

/** First matching pattern wins; :param segments match one path segment. */
export function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split('/').filter(Boolean);
  const got = path.split('?')[0]!.split('/').filter(Boolean);
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < want.length; index++) {
    const segment = want[index]!;
    const value = got[index]!;
    if (segment.startsWith(':')) {
      try { params[segment.slice(1)] = decodeURIComponent(value); } catch { return null; }
    }
    else if (segment !== value) return null;
  }
  return params;
}

export function Link({ to, children, className, onNavigate, label, current, intent, 'data-forward-source': dataForwardSource }: {
  to: string; children: ReactNode; className?: string; onNavigate?: () => void; label?: string; current?: boolean;
  'data-forward-source'?: string;
  intent?: 'tab' | 'back';
}) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to, intent ? { intent } : {});
    onNavigate?.();
  };
  return <a href={to} className={className} aria-label={label} title={label} aria-current={current ? 'page' : undefined}
    data-forward-source={dataForwardSource} onClick={handle}>{children}</a>;
}

/** Keeps document.title in step with the active page. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    const previous = document.title;
    document.title = title ? title + ' — CloseChat' : 'CloseChat';
    return () => { document.title = previous; };
  }, [title]);
}
