/*
 * Minimal history router: path matching, pushState navigation and a subscription the
 * page chrome uses for transition and progress. The product has a fixed route table,
 * so a full router dependency would add weight without removing work.
 */
import { useCallback, useEffect, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';

const listeners = new Set<() => void>();

import { currentPath } from './route-path.ts';
export { currentPath, tabResume } from './route-path.ts';

function notify(): void { for (const listener of listeners) listener(); }


export function navigate(to: string, options: { replace?: boolean; returnTo?: string } = {}): void {
  if (typeof window === 'undefined') return;
  if (options.replace) window.history.replaceState(null, '', to);
  else window.history.pushState(options.returnTo ? { returnTo: options.returnTo } : { internal: true }, '', to);
  notify();
}

export function usePath(): string {
  const subscribe = useCallback((listener: () => void) => {
    const handler = () => listener();
    listeners.add(handler);
    window.addEventListener('popstate', handler);
    return () => { listeners.delete(handler); window.removeEventListener('popstate', handler); };
  }, []);
  return useSyncExternalStore(subscribe, currentPath, () => '/');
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

export function Link({ to, children, className, onNavigate, label, current, 'data-forward-source': dataForwardSource }: {
  to: string; children: ReactNode; className?: string; onNavigate?: () => void; label?: string; current?: boolean;
  'data-forward-source'?: string;
}) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
    onNavigate?.();
  };
  return <a href={to} className={className} aria-label={label} title={label} aria-current={current ? 'page' : undefined}
    data-forward-source={dataForwardSource} onClick={handle}>{children}</a>;
}

/** Keeps document.title in step with the active page. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    const previous = document.title;
    document.title = title ? title + ' · CloseChat' : 'CloseChat';
    return () => { document.title = previous; };
  }, [title]);
}
