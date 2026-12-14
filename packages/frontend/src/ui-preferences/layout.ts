/* Persists desktop layout preferences and the settings pane width. Storage failures leave the current layout usable. */
import { useSyncExternalStore } from 'react';

export const layoutStorageKey = 'closechat.ui-layout.v1';
const formerListMinimum = 180;
export const listWidthBounds = { min: formerListMinimum / 3, max: 1200 } as const;
export const composerHeightBounds = { min: 104, max: 1200 } as const;
export const settingsPaneWidthBounds = { min: 180, max: 480 } as const;
/** Bottom account row of the shell. Settings reuses the same height so both top borders line up. */
export const accountBarHeight = 57;
export const desktopLayout = '(min-width: 768px)';

type Layout = { sidebarCollapsed: boolean; listWidth: number; composerHeight: number; settingsPaneWidth: number };
type LayoutStorage = Pick<Storage, 'getItem' | 'setItem'>;
const defaults: Layout = { sidebarCollapsed: true, listWidth: Math.round(formerListMinimum * 0.52), composerHeight: 132,
  settingsPaneWidth: 252 };

function bounded(value: unknown, bounds: { min: number; max: number }, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(bounds.min, Math.min(bounds.max, value))) : fallback;
}

function project(value: unknown): Layout {
  const layout = value && typeof value === 'object' ? value as Partial<Layout> : {};
  return {
    sidebarCollapsed: typeof layout.sidebarCollapsed === 'boolean' ? layout.sidebarCollapsed : defaults.sidebarCollapsed,
    listWidth: bounded(layout.listWidth, listWidthBounds, defaults.listWidth),
    composerHeight: bounded(layout.composerHeight, composerHeightBounds, defaults.composerHeight),
    settingsPaneWidth: bounded(layout.settingsPaneWidth, settingsPaneWidthBounds, defaults.settingsPaneWidth),
  };
}

export function createLayoutPreferences(storage: () => LayoutStorage | undefined) {
  let current = defaults;
  try { current = project(JSON.parse(storage()?.getItem(layoutStorageKey) ?? 'null')); }
  catch { /* Access can be denied even when the browser exposes localStorage. */ }
  const listeners = new Set<() => void>();
  return {
    get: <K extends keyof Layout>(key: K): Layout[K] => current[key],
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set<K extends keyof Layout>(key: K, value: Layout[K]) {
      if (!Object.hasOwn(defaults, key)) return;
      const next = project({ ...current, [key]: value });
      if (next[key] === current[key]) return;
      current = next;
      try { storage()?.setItem(layoutStorageKey, JSON.stringify(next)); } catch { /* Keep the in-memory value. */ }
      for (const listener of listeners) listener();
    },
  };
}

const preferences = createLayoutPreferences(() => typeof window === 'undefined' ? undefined : window.localStorage);

export function useLayoutPreference<K extends keyof Layout>(key: K) {
  const value = useSyncExternalStore(preferences.subscribe, () => preferences.get(key), () => defaults[key]);
  return [value, (next: Layout[K]) => preferences.set(key, next)] as const;
}