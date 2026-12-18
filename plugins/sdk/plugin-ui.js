/*
 * Browser-side bridge injected into every compiled plugin surface. It never
 * receives host objects; requests are small JSON messages with one response id.
 */
(() => {
  'use strict';
  if (window.closechat) return;
  const pending = new Map();
  const themeListeners = new Set();
  let sequence = 0;
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  const post = (message) => window.parent.postMessage(message, '*');
  const fail = (id, error) => {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    item.reject(Error(typeof error === 'string' ? error : 'plugin_network'));
  };
  const call = (method, args) => ready.then(() => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => fail(id, 'plugin_timeout'), 30000);
    pending.set(id, { resolve, reject, timer });
    post({ source: 'closechat.plugin', type: 'request', id, method, args });
  }));
  const notify = (method, args) => { void call(method, args).catch(() => undefined); };
  const applyTheme = (theme) => {
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    if (theme.mode === 'light' || theme.mode === 'dark') {
      root.dataset.theme = theme.mode;
      root.style.colorScheme = theme.mode;
    }
    if (theme.tokens && typeof theme.tokens === 'object') {
      for (const [key, value] of Object.entries(theme.tokens)) {
        if (typeof value !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(key)) continue;
        root.style.setProperty('--cc-' + key, value);
        root.style.setProperty('--' + key, value);
      }
    }
    for (const listener of [...themeListeners]) {
      try { listener(theme); } catch { /* A listener cannot break the bridge. */ }
    }
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.source !== 'closechat.host') return;
    if (data.type === 'response') {
      const item = pending.get(data.id);
      if (!item) return;
      pending.delete(data.id);
      clearTimeout(item.timer);
      if (data.ok) item.resolve(data.value);
      else item.reject(Error(typeof data.error === 'string' ? data.error : 'plugin_response'));
      return;
    }
    if (data.type === 'event' && data.event === 'init') {
      applyTheme(data.data && data.data.theme);
      const start = () => { markReady(data.data || {}); };
      start();
      return;
    }
    if (data.type === 'event' && data.event === 'theme') applyTheme(data.data);
  });
  const announce = () => post({ source: 'closechat.plugin', type: 'ready' });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', announce, { once: true });
  else queueMicrotask(announce);
  const api = {
    ready,
    command: (name, input) => call('command', { name, input: input === undefined ? null : input }),
    navigate: (to) => call('navigate', { to }),
    toast: (tone, message) => call('toast', { tone, message }),
    resize: (height) => notify('resize', { height }),
    theme: {
      get: () => call('theme.get', null),
      setAccent: (id) => call('theme.setAccent', { id }),
      onChange: (listener) => {
        if (typeof listener !== 'function') throw TypeError('listener');
        themeListeners.add(listener);
        return () => themeListeners.delete(listener);
      },
    },
    storage: {
      get: (key) => call('storage.get', { key }),
      set: (key, value) => call('storage.set', { key, value }),
    },
    passkey: {
      create: (options) => call('passkey.create', options),
      get: (options) => call('passkey.get', options),
    },
    local: {
      get: (key) => call('local.get', { key }),
      set: (key, value) => call('local.set', { key, value }),
    },
    copy: (text) => call('copy', { text }),
  };
  Object.defineProperty(window, 'closechat', { value: Object.freeze(api), enumerable: true, configurable: false });
})();
