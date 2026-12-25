/*
 * 本机输入偏好只接受固定枚举。桌面快捷键与两端共用的面板页签独立存储，
 * 表情点击是否直接发送由账号设置决定。
 */
import { useSyncExternalStore } from 'react';

export const sendStorageKey = 'closechat.ui-send.v1';
export type SendMode = 'enter' | 'ctrl-enter';
type SendStorage = Pick<Storage, 'getItem' | 'setItem'>;
type Stored = { sendMode: SendMode };
const defaults: Stored = { sendMode: 'enter' };

export function projectSendMode(value: unknown): SendMode {
  const mode = value && typeof value === 'object' ? (value as Partial<Stored>).sendMode : undefined;
  return mode === 'ctrl-enter' ? 'ctrl-enter' : 'enter';
}

export function createSendPreferences(storage: () => SendStorage | undefined) {
  let current = defaults;
  try { current = { sendMode: projectSendMode(JSON.parse(storage()?.getItem(sendStorageKey) ?? 'null')) }; }
  catch { /* Access can be denied even when the browser exposes localStorage. */ }
  const listeners = new Set<() => void>();
  return {
    get: (): SendMode => current.sendMode,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(mode: SendMode) {
      if (mode !== 'enter' && mode !== 'ctrl-enter') return;
      if (mode === current.sendMode) return;
      current = { sendMode: mode };
      try { storage()?.setItem(sendStorageKey, JSON.stringify(current)); } catch { /* Keep the in-memory value. */ }
      for (const listener of listeners) listener();
    },
  };
}

const preferences = createSendPreferences(() => typeof window === 'undefined' ? undefined : window.localStorage);

export function useSendMode() {
  const value = useSyncExternalStore(preferences.subscribe, preferences.get, () => defaults.sendMode);
  return [value, (next: SendMode) => preferences.set(next)] as const;
}

export const inputTabKey = 'closechat.ui-input-tab.v1';
export type InputTab = 'symbols' | 'gif' | 'packs';

export function createInputTabPreferences(storage: () => SendStorage | undefined) {
  let current: InputTab = 'symbols';
  const listeners = new Set<() => void>();
  let memoryOnly = false;
  function update(tab: InputTab) {
    if (current === tab) return;
    current = tab;
    for (const listener of listeners) listener();
  }
  function refresh() {
    if (memoryOnly) return;
    try {
      const tab = storage()?.getItem(inputTabKey);
      update(tab === 'gif' || tab === 'packs' ? tab : 'symbols');
    } catch { /* 禁用站点存储时保留本页选择。 */ }
  }
  refresh();
  return {
    get: () => current,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(tab: InputTab) {
      if (tab !== 'symbols' && tab !== 'gif' && tab !== 'packs') return;
      try {
        const target = storage();
        target?.setItem(inputTabKey, tab);
        memoryOnly = !target;
      } catch { memoryOnly = true; }
      update(tab);
    },
  };
}

const inputTabs = createInputTabPreferences(() => typeof window === 'undefined' ? undefined : window.localStorage);

export function useInputTab() {
  const tab = useSyncExternalStore(inputTabs.subscribe, inputTabs.get, () => 'symbols' as const);
  return { tab, setTab: inputTabs.set, refresh: inputTabs.refresh };
}

export interface EnterKey {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/** Enter-mode keeps the original shortcut: Enter sends, Shift+Enter breaks the line. */
export function enterSends(mode: SendMode, key: EnterKey): boolean {
  if (key.key !== 'Enter' || key.shiftKey) return false;
  return mode === 'ctrl-enter' ? key.ctrlKey || key.metaKey : true;
}
