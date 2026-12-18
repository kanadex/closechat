/*
 * Sandboxed plugin surfaces. Author HTML/CSS/JS runs in an opaque-origin frame
 * with a closed CSP; commands, theme, navigation, storage and size cross a
 * narrow message bridge and never expose host objects or credentials.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Text, makeStyles } from '@fluentui/react-components';
import type { ClientSurface } from '@closechat/shared/plugins';
import { sealSurfaceDocument } from '../../../plugin-loader/ui-surface.ts';
import { PageHeader, SettingsBody } from '../ui.tsx';
import { navigate, usePath } from '../router.tsx';
import { useAppToast } from '../feedback.tsx';
import { useThemeMode } from '../theme.tsx';
import { themeFor } from '../theme-ramp.ts';
import { invokeClientHostCall, PluginSettingsPage } from '../plugin-web.tsx';
import { pluginState, type Entry } from './runtime.ts';
import { conversationsStore, useStore } from '../stores.ts';
import { usePluginLocal, readPluginLocal, setPluginLocal } from './preferences.ts';
import { passkeysSupported } from './passkeys.ts';


const surfaceKey = 'closechat.plugin.surface.';
const preferenceKey = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const fallbackStorage = new Map<string, string>();
const useStyles = makeStyles({ frame:{ width:'100%', display:'block', border:'none', backgroundColor:'transparent' } });

function errorCode(error: unknown) {
  return error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(error.message) ? error.message : 'plugin_error';
}

function loadPreference(key: string): unknown {
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { /* Private mode keeps the tab-local copy. */ }
  raw ??= fallbackStorage.get(key) ?? null;
  if (raw === null) return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

function savePreference(key: string, value: unknown): boolean {
  const text = JSON.stringify(value ?? null);
  if (typeof text !== 'string' || text.length > 4096) throw Error('plugin_limit');
  fallbackStorage.set(key, text);
  try { localStorage.setItem(key, text); } catch { /* The in-memory copy still covers this page. */ }
  return true;
}

type FrameProps = { entry: Entry; surface: ClientSurface; minHeight?: number };

export function PluginSurface({ entry, surface, minHeight = 120 }: FrameProps) {
  const classes = useStyles();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(minHeight);
  const ready = useRef(false);
  const lastTheme = useRef('');
  const toast = useAppToast();
  const { mode, accent, accentOptions, isDark, setAccent } = useThemeMode();
  const pluginId = entry.bundle.id;
  const path = usePath();
  const scope = new URLSearchParams(path.split('?')[1] ?? '').get('conversation');
  const conversations = useStore(conversationsStore).conversations;
  const local = usePluginLocal(pluginId);
  const canConversations = Boolean(entry.bundle.permissions.includes('client.conversations.v1') && entry.bundle.client?.context?.includes('conversations'));
  const context = useMemo(() => ({
    scope,
    conversations: canConversations ? conversations.map(conversation => ({
      id: conversation.conversation_id,
      label: conversation.peer_nickname || conversation.peer_username || '会话',
      peerId: conversation.peer_account_id,
    })) : [],
    local,
    passkeysSupported: passkeysSupported(),
  }), [scope, canConversations, conversations, local]);
  const document = useMemo(() => {
    try { return sealSurfaceDocument(surface.html ?? ''); } catch { return null; }
  }, [surface.html]);
  const theme = useMemo(() => {
    const fluent = themeFor(accent, isDark, accentOptions);
    const tokens: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(fluent as unknown as Record<string, unknown>)) {
      if ((typeof value === 'string' && value.length <= 400) || typeof value === 'number') tokens[key] = value;
    }
    return { mode: isDark ? 'dark' : 'light', preference: mode, accent,
      options: accentOptions.slice(0, 32).map(option => ({ id: option.id, label: option.label, color: option.color })), tokens };
  }, [accent, accentOptions, isDark, mode]);
  const latest = useRef({ theme, context, entry, surface, toast, setAccent, accentOptions });
  latest.current = { theme, context, entry, surface, toast, setAccent, accentOptions };

  useEffect(() => {
    ready.current = false;
    lastTheme.current = '';
    setHeight(minHeight);
  }, [pluginId, surface.id, document, minHeight]);

  useEffect(() => {
    if (!ready.current || !frame.current?.contentWindow) return;
    const encoded = JSON.stringify(theme);
    if (encoded === lastTheme.current) return;
    lastTheme.current = encoded;
    frame.current.contentWindow.postMessage({ source: 'closechat.host', type: 'event', event: 'theme', data: theme }, '*');
  }, [theme]);

  useEffect(() => {
    if (!document) return;
    const send = (message: unknown) => {
      const target = frame.current?.contentWindow;
      if (target) target.postMessage(message, '*');
      return Boolean(target);
    };
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      const message = event.data as { source?: unknown; type?: unknown; id?: unknown; method?: unknown; args?: unknown } | null;
      if (!message || message.source !== 'closechat.plugin') return;
      if (message.type === 'ready') {
        ready.current = true;
        const current = latest.current;
        lastTheme.current = JSON.stringify(current.theme);
        send({ source: 'closechat.host', type: 'event', event: 'init', data: {
          plugin: { id: current.entry.bundle.id, name: current.entry.bundle.name, version: current.entry.bundle.version },
          surface: { id: current.surface.id, title: current.surface.title },
          theme: current.theme,
          context: current.context,
        } });
        return;
      }
      if (message.type !== 'request' || !Number.isInteger(message.id) || typeof message.id !== 'number'
        || message.id < 1 || message.id > 0x7fffffff || typeof message.method !== 'string') return;
      const id = message.id;
      const method = message.method;
      const args = message.args && typeof message.args === 'object' && !Array.isArray(message.args)
        ? message.args as Record<string, unknown> : {};
      const reply = (ok: boolean, value: unknown, error?: string) => send(ok
        ? { source: 'closechat.host', type: 'response', id, ok: true, value }
        : { source: 'closechat.host', type: 'response', id, ok: false, error: error ?? 'plugin_error' });
      void (async () => {
        try {
          const current = latest.current;
          if (method === 'command') {
            const name = typeof args.name === 'string' ? args.name : '';
            if (!/^[a-z][a-zA-Z0-9-]{0,40}$/.test(name)) throw Error('plugin_invalid');
            const payload = JSON.stringify(args.input ?? null);
            if (!payload || payload.length > 8192) throw Error('plugin_input');
            reply(true, await invokeClientHostCall(current.entry, { method: 'command', args: { name, input: args.input ?? null } }));
            return;
          }
          if (method === 'theme.get') { reply(true, current.theme); return; }
          if (method === 'passkey.create' || method === 'passkey.get') {
            reply(true, await invokeClientHostCall(current.entry, { method, args }));
            return;
          }
          if (method === 'local.get' || method === 'local.set') {
            if (typeof args.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,30}$/.test(args.key)) throw Error('plugin_invalid');
            if (method === 'local.get') reply(true, readPluginLocal(current.entry.bundle.id)[args.key] === true);
            else {
              if (typeof args.value !== 'boolean') throw Error('plugin_input');
              setPluginLocal(current.entry.bundle.id, args.key, args.value);
              reply(true, true);
            }
            return;
          }
          if (method === 'theme.setAccent') {
            if (!current.entry.bundle.permissions.includes('theme.palette.v1') || typeof args.id !== 'string'
              || !args.id.startsWith(current.entry.bundle.id + '/') || !current.accentOptions.some(option => option.id === args.id)) throw Error('plugin_invalid');
            current.setAccent(args.id);
            reply(true, true);
            return;
          }
          if (method === 'navigate') {
            if (typeof args.to !== 'string' || args.to.length > 200 || !/^\/(?!\/)[^\u0000-\u001f\s]*$/.test(args.to)
              || /^\/(?:login|register)(?:\/|\?|$)/.test(args.to)) throw Error('plugin_invalid');
            navigate(args.to);
            reply(true, true);
            return;
          }
          if (method === 'toast') {
            const tones = ['success', 'info', 'warning', 'error'] as const;
            const tone = tones.find(item => item === args.tone);
            if (!tone || typeof args.message !== 'string' || !args.message.trim() || args.message.length > 300) throw Error('plugin_invalid');
            const text = args.message.trim();
            if (tone === 'success') current.toast.success(current.entry.bundle.name, text);
            else current.toast.notify(tone, current.entry.bundle.name, text);
            reply(true, true);
            return;
          }
          if (method === 'copy') {
            if (typeof args.text !== 'string' || !args.text || args.text.length > 2048) throw Error('plugin_input');
            await navigator.clipboard.writeText(args.text);
            reply(true, true);
            return;
          }
          if (method === 'resize') {
            if (typeof args.height !== 'number' || !Number.isFinite(args.height)) throw Error('plugin_invalid');
            setHeight(Math.max(60, Math.min(4000, Math.round(args.height))));
            reply(true, true);
            return;
          }
          if (method === 'storage.get' || method === 'storage.set') {
            if (typeof args.key !== 'string' || !preferenceKey.test(args.key)) throw Error('plugin_invalid');
            const key = surfaceKey + current.entry.bundle.id + '.' + args.key;
            if (method === 'storage.get') reply(true, loadPreference(key));
            else reply(true, savePreference(key, args.value));
            return;
          }
          throw Error('plugin_invalid');
        } catch (error) { console.error('plugin surface call failed', method, error); reply(false, null, errorCode(error)); }
      })();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [document]);

  if (!document) return <Text role="alert">此插件的界面无法加载。</Text>;
  return <iframe ref={frame} className={classes.frame} srcDoc={document} sandbox="allow-scripts"
    referrerPolicy="no-referrer" title={entry.bundle.name + ' · ' + surface.title}
    data-plugin-surface={entry.bundle.id + ':' + surface.id} style={{ height }} />;
}

function SurfacePage({ entry, surface, settings }: { entry: Entry; surface: ClientSurface; settings: boolean }) {
  const ancestors = settings ? [{ label: '设置', to: '/settings' }] : undefined;
  return <>
    <PageHeader title={surface.title} subtitle={entry.bundle.name} {...(ancestors ? { ancestors } : {})} />
    <SettingsBody>
      <PluginSurface key={entry.bundle.id + ':' + surface.id} entry={entry} surface={surface} minHeight={settings ? 160 : 320} />
    </SettingsBody>
  </>;
}

/** Settings route dispatcher: surface pages belong to the plugin, legacy view pages keep their host. */
export function PluginSettingsEntry({ section }: { section: string }) {
  const state = useStore(pluginState);
  const raw = section.startsWith('plugins/') ? section.slice('plugins/'.length) : '';
  const [pluginId, surfaceId] = raw.split('/');
  const known = pluginId ? state.entries.find(item => item.bundle.id === pluginId) : undefined;
  const surface = known?.bundle.client?.surfaces?.find(item => item.slot === 'settings.page' && (!surfaceId || item.id === surfaceId));
  if (known && !surfaceId && !surface) return <PluginSettingsPage pluginId={pluginId!} />;
  if (surface && known) {
    if (known.active && known.storageReady !== false) return <SurfacePage entry={known} surface={surface} settings />;
    return <>
      <PageHeader title={surface.title} ancestors={[{ label: '设置', to: '/settings' }]} />
      <SettingsBody>{state.pending ? '正在装载插件' : state.failed ? '无法同步插件目录，请检查连接后刷新。'
        : !state.ready ? '服务器的插件存储尚未就绪，请联系管理员完成基础表升级。'
          : known.storageReady === false ? '数据表尚未同步，插件已停止加载。'
            : known.fault ? '插件入口装载失败，已暂停此版本。'
              : known.blocked ? '插件缺少已启用的依赖 ' + known.blocked + '。' : '此插件当前未启用。'}</SettingsBody>
    </>;
  }
  return <>
    <PageHeader title="插件设置" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>{state.pending ? '正在装载插件' : state.failed ? '无法同步插件目录，请检查连接后刷新。'
      : !state.ready ? '服务器的插件存储尚未就绪，请联系管理员完成基础表升级。'
        : '此插件当前未启用或没有设置页面。'}</SettingsBody>
  </>;
}

export function PluginPrimaryPage({ pluginId, surfaceId }: { pluginId: string; surfaceId: string }) {
  const state = useStore(pluginState);
  const entry = state.entries.find(item => item.bundle.id === pluginId);
  const surface = entry?.bundle.client?.surfaces?.find(item => item.id === surfaceId && item.slot === 'primary.navigation');
  if (entry && surface && entry.active && entry.storageReady !== false) return <SurfacePage entry={entry} surface={surface} settings={false} />;
  return <>
    <PageHeader title={surface?.title ?? '插件页面'} ancestors={[{ label: '插件管理', to: '/plugins' }]} />
    <SettingsBody>{state.pending ? '正在装载插件' : !entry ? '此插件当前不可用，请返回插件管理。'
      : '此页面当前不可用。'}</SettingsBody>
  </>;
}
