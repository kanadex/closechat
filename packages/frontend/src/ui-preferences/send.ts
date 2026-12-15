/* Persists the desktop send-shortcut preference. Mobile keeps Enter sending and never reads it. */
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
