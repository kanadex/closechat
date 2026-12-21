/*
 * Browser-side bridge injected into every compiled plugin surface. It never
 * receives host objects; requests are small JSON messages with one response id.
 */
(() => {
  'use strict';
  if (window.closechat) return;
  const pending = new Map();
  const menuListeners = new Set();
  const windowBlurListeners = new Set();
  const lockListeners = new Set();
  const contextListeners = new Set();
  const themeListeners = new Set();
  // Capture before focus moves or the initiating button is unmounted. No DOM
  // references, text or selectors are sent to the parent frame.
  let activation;
  document.addEventListener('click',event=>{
    const control=event.target instanceof Element && event.target.closest('button,a[href],[role=button],[role=menuitem]');
    const rect=control && control.getBoundingClientRect();
    activation=rect?{x:rect.left+rect.width/2,y:rect.top+rect.height/2}:undefined;
    const saved=activation;
    setTimeout(()=>{if(saved===activation)activation=undefined;},0);
  },true);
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
    const timer = method === 'pickConversation' || method === 'permissions.request' ? undefined : setTimeout(() => fail(id, 'plugin_timeout'), (method.startsWith('passkey.')||method==='settings.unlockPasskey') ? 305000 : 30000);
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
      markReady(data.data || {});
      // A hidden opaque frame can have its own animation frames throttled.
      // Acknowledge installed tokens here and let the visible parent time paint.
      queueMicrotask(()=>post({source:'closechat.plugin',type:'themed'}));
      return;
    }
    if (data.type === 'event' && data.event === 'menu.action') {
      for (const listener of menuListeners) listener(data.data);
    }
    if (data.type === 'event' && data.event === 'window.blur') {
      for (const listener of windowBlurListeners) listener();
    }
    if (data.type === 'event' && data.event === 'locked') {
      for (const listener of lockListeners) listener();
    }
    if (data.type === 'event' && data.event === 'context') {
      for (const listener of contextListeners) listener(data.data);
    }
    if (data.type === 'event' && data.event === 'theme') applyTheme(data.data);
  });
  const announce = () => post({ source: 'closechat.plugin', type: 'ready' });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', announce, { once: true });
  else queueMicrotask(announce);
  const api = {
    ready,
    log: event => call('log',{event}),
    command: (name, input) => call('command', { name, input: input === undefined ? null : input }),
    menu: {
      set: items => call('menu.set', {items}),
      onAction: listener => {
        if (typeof listener !== 'function') throw TypeError('listener');
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
    },
    settings: {
      showCollection: scope => call('settings.showCollection',{scope:scope??'all'}),
      collection: (scope, cursor) => call('settings.collection', {input:{scope:scope ?? 'all',cursor}}),
      unlockPasskey: () => call('settings.unlockPasskey', {}),
      unlock: secret => call('settings.unlock', { secret }),
      run: (name, input = {}) => call('settings.run', { name, input }),
      lock: () => call('settings.lock', {}),
      onWindowBlur: listener => {
        if (typeof listener !== 'function') throw TypeError('listener');
        windowBlurListeners.add(listener);
        return () => windowBlurListeners.delete(listener);
      },
      onLock: listener => {
        if (typeof listener !== 'function') throw TypeError('listener');
        lockListeners.add(listener);
        return () => lockListeners.delete(listener);
      },
    },
    back: () => call('back', {}),
    locateMessage: (conversation,seq) => call('locateMessage', {conversation,seq}),
    permissions: Object.freeze({
      has: permission => call('permissions.has',{permission}),
      request: permission => call('permissions.request',{permission,anchor:activation}),
    }),
    pickConversation: () => call('pickConversation', {anchor:activation}),
    openPage: (page, scope) => call('openPage', { page, scope }),
    onContext: listener => {
      if (typeof listener !== 'function') throw TypeError('listener');
      contextListeners.add(listener);
      return () => contextListeners.delete(listener);
    },
    navigate: (to) => call('navigate', { to }),
    toast: (tone, message) => call('toast', { tone, message }),
    resize: (height, options) => notify('resize', options?.transient === true ? { height, transient: true } : { height }),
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
      openLocal: () => call('passkey.openLocal', {}),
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
