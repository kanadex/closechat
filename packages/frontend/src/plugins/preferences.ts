/*
 * Browser-local plugin preferences are shared across tabs of the same browser.
 * They never leave the device, are namespaced by plugin ID and stay bounded to boolean values.
 */
import { useEffect, useState } from 'react';

const prefix = 'closechat.plugin.local.';
const seed: Record<string, boolean> = {};
const memory = new Map<string, Record<string, boolean>>();
const storageKey = (pluginId: string) => prefix + pluginId;
const keyPattern = /^[a-z][a-zA-Z0-9_-]{0,30}$/;

function read(pluginId: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(storageKey(pluginId));
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const values: Record<string, boolean> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (keyPattern.test(key) && typeof value === 'boolean') values[key] = value;
        }
        return values;
      }
    }
  } catch { /* Storage can be blocked; the in-memory copy still applies to this tab. */ }
  return { ...(memory.get(pluginId) ?? seed) };
}

export function readPluginLocal(pluginId: string): Record<string, boolean> {
  return read(pluginId);
}

export function setPluginLocal(pluginId: string, key: string, value: boolean): void {
  const next = { ...read(pluginId), [key]: value };
  memory.set(pluginId, next);
  try { localStorage.setItem(storageKey(pluginId), JSON.stringify(next)); } catch { /* In-memory only. */ }
  window.dispatchEvent(new CustomEvent('closechat:plugin-local', { detail: { pluginId } }));
}

export function usePluginLocal(pluginId: string): Record<string, boolean> {
  const [value, setValue] = useState(() => read(pluginId));
  useEffect(() => {
    const update = (event: Event) => {
      if (event.type === 'storage' && (event as StorageEvent).key !== storageKey(pluginId)) return;
      const detail = (event as CustomEvent<{ pluginId?: string } | undefined>).detail;
      if (detail?.pluginId && detail.pluginId !== pluginId) return;
      setValue(read(pluginId));
    };
    window.addEventListener('storage', update);
    window.addEventListener('closechat:plugin-local', update);
    update(new Event('init'));
    return () => {
      window.removeEventListener('storage', update);
      window.removeEventListener('closechat:plugin-local', update);
    };
  }, [pluginId]);
  return value;
}

export function usePluginPreference(pluginId: string, name: string) {
  const values = usePluginLocal(pluginId);
  const update = (next: boolean) => setPluginLocal(pluginId, name, next);
  return [values[name] === true, update] as const;
}
