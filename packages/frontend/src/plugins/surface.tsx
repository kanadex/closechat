/*
 * Sandboxed plugin surfaces. Author HTML/CSS/JS runs in an opaque-origin frame
 * with a closed CSP; commands, theme, navigation, storage and size cross a
 * narrow message bridge and never expose host objects or credentials.
 */
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontalRegular } from '@fluentui/react-icons';
import { triggerCenter, AppMenu, frameAnchor, type Anchor } from '../surface-motion.tsx';
import { Button, MenuTrigger, MenuList, MenuItem, MenuPopover, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import {PluginFault,sourceFrames} from '../../../plugin-loader/diagnostics.ts';
import { ArchiveDay, ArchiveMessage } from '../pages/message-settings.tsx';
import { useCalendarClock } from '../calendar-clock.ts';
import { startOfDay } from '../format.ts';
import type { ClientSurface, CollectionView } from '@closechat/shared/plugins';
import { sealSurfaceDocument, surfaceLocations } from '../../../plugin-loader/ui-surface.ts';
import { PageHeader, PageSpinner, SettingsBody } from '../ui.tsx';
import { PageTransition } from '../motion.tsx';
import { ConversationPickerDialog } from '../pages/conversation-list.tsx';
import { navigate, usePath, useLivePath, currentPath } from '../router.tsx';
import { useAppToast } from '../feedback.tsx';
import { useThemeMode } from '../theme.tsx';
import { themeFor } from '../theme-ramp.ts';
import { invokeClientHostCall, PluginSettingsPage } from '../plugin-web.tsx';
import { pendingApproval, reviewEntry, requestRight, cancelRight, useConversationAccess, hasRight, conversationRight, trace, recordEvent, recordSuccess, pluginState, type Entry } from './runtime.ts';
import { sessionStore, conversationsStore, useStore } from '../stores.ts';
import { usePluginLocal, readPluginLocal, setPluginLocal } from './preferences.ts';
import { settingsAccess } from './settings-access.ts';
import { ApiError } from '../api.ts';
import { pluginSettingsTarget, settingsDocument } from '../route-path.ts';
import { passkeysSupported, passkeyAddress } from './passkeys.ts';


const surfaceKey = 'closechat.plugin.surface.';
const preferenceKey = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const fallbackStorage = new Map<string, string>();
// The settings body owns scrolling and its insets. Shrinking an iframe turns
// the insets into permanent gutters around a second, clipped scroll viewport.
const useStyles = makeStyles({
  viewport:{ width:'100%', flexShrink:0, position:'relative', overflow:'clip' },
  frame:{ display:'block', border:'none', backgroundColor:'transparent' },
  loading:{ position:'absolute', inset:0, display:'flex', zIndex:1, backgroundColor:tokens.colorNeutralBackground1 },
  embeddedLoading:{ backgroundColor:tokens.colorNeutralBackground2 },
  failure:{ display:'flex', flexDirection:'column', alignItems:'center', gap:'12px', paddingBlock:'24px' },
});

// Some emulated mobile viewports size opaque frames in physical pixels while
// sizing the page in CSS pixels. A real high-DPI display alone is not a mismatch.
// The frame cannot choose a scale. Both axes must confirm the host measurement.
function useSurfaceViewport(frame: React.RefObject<HTMLIFrameElement>, html: string | null) {
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    setScale(1);
    const node = frame.current;
    if (!node || !html || !('devicePixelContentBoxSize' in ResizeObserverEntry.prototype)) return;
    let nativeDensity = 0;
    let width = 0, height = 0;
    const reconcile = () => {
      if (!nativeDensity || !width || !height) return;
      const ratio = window.devicePixelRatio / nativeDensity;
      if (Math.abs(width - node.clientWidth) <= 1 && Math.abs(height - node.clientHeight) <= 1) {
        setScale(1);
      } else if (ratio >= 0.5 && ratio <= 4 && Math.abs(ratio - 1) > 0.01 &&
        Math.abs(width * ratio - node.clientWidth) <= 3 && Math.abs(height * ratio - node.clientHeight) <= 3) {
        setScale(ratio);
      }
    };
    const observer = new ResizeObserver(([entry]) => {
      const box = entry?.devicePixelContentBoxSize[0];
      if (!box || !entry || entry.contentRect.width < 1) return;
      nativeDensity = Math.round(box.inlineSize / entry.contentRect.width * 64) / 64;
      reconcile();
    });
    const receive = (event: MessageEvent) => {
      if (event.source !== node.contentWindow || event.data?.source !== 'closechat.plugin' || event.data.type !== 'viewport') return;
      const size = event.data.args;
      if (!Array.isArray(size) || size.length !== 2 || !size.every(n => Number.isInteger(n) && n > 0)) return;
      [width, height] = size;
      reconcile();
    };
    observer.observe(node);
    window.addEventListener('message', receive);
    return () => { observer.disconnect(); window.removeEventListener('message', receive); };
  }, [frame, html]);
  return scale;
}

function errorCode(error: unknown) {
  if (error instanceof ApiError && /^[a-z][a-z0-9_]{0,63}$/.test(error.code)) return error.code;
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') return 'passkey_cancelled';
    if (error.name === 'SecurityError') return 'passkey_origin';
    if (error.name === 'InvalidStateError') return 'passkey_exists';
    if (error.name === 'NotSupportedError' || error.name === 'ConstraintError') return 'passkey_unsupported';
  }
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

type CollectionRequest={
  path:string; scope:string;
  read:(cursor:CollectionView['cursor'])=>Promise<CollectionView>;
};

// The isolated document can choose the filter, never the message data, the
// sender identity, the media ticket or a destination outside the current page.
function NativeCollection({request}:{request:CollectionRequest}){
  const now=useCalendarClock();
  const conversations=useStore(conversationsStore).conversations;
  const [history,setHistory]=useState<CollectionView['cursor'][]>([undefined]);
  const [page,setPage]=useState<CollectionView>();
  const [error,setError]=useState(false);
  useEffect(()=>{
    let live=true;
    setError(false);
    setPage(undefined);
    queueMicrotask(()=>{
      if(live)void request.read(history.at(-1)).then(next=>{if(live)setPage(next);},()=>{if(live)setError(true);});
    });
    return ()=>{live=false;};
  },[request,history]);
  if(error)return <Button onClick={()=>setHistory([...history])}>重新加载</Button>;
  if(!page)return <PageSpinner/>;
  const days=new Map<number,CollectionView['items']>();
  for(const item of page.items){
    const day=startOfDay(item.sentAt);
    const items=days.get(day)??[];
    items.push(item);
    days.set(day,items);
  }
  const jump=(row:CollectionView['items'][number])=>{
    if(currentPath()===request.path&&conversations.some(c=>c.conversation_id===row.conversation))
      navigate('/messages/'+row.conversation+'?from=plugin&seq='+row.seq);
  };
  return <div data-plugin-collection="">
    {!page.items.length&&<Text>暂无消息</Text>}
    {Array.from(days,([day,items])=><ArchiveDay key={day} day={day} now={now}>
      {items.map(row=><ArchiveMessage key={row.conversation+':'+row.seq} conversation={row.conversation} seq={row.seq}
        sender={row.sender} at={row.sentAt} now={now} content={row.content} ticket={row.ticket}>
        <Button disabled={!conversations.some(c=>c.conversation_id===row.conversation)} onClick={()=>jump(row)}>定位</Button>
      </ArchiveMessage>)}
    </ArchiveDay>)}
    {(history.length>1||page.cursor)&&<div style={{display:'flex',gap:8,justifyContent:'flex-end',marginBlock:12}}>
      <Button disabled={history.length===1} onClick={()=>setHistory(history.slice(0,-1))}>上一页</Button>
      <Button disabled={!page.cursor} onClick={()=>setHistory([...history,page.cursor])}>下一页</Button>
    </div>}
  </div>;
}

type HeaderAction = { id:string; label:string; disabled:boolean; select:()=>void };
type FrameProps = { setMenu?:(items: HeaderAction[])=>void; onLayout?:(ready:boolean)=>void;
  entry: Entry; surface: ClientSurface; minHeight?: number; route?: string; conversation?: string | undefined };

function leavesDocument(route:string|undefined, live:string) {
  if (!route || route.split('?')[0] === live.split('?')[0]) return false;
  const entries = pluginState.get().entries;
  const from = settingsDocument(route, entries);
  return !from.startsWith('plugins/') || from !== settingsDocument(live, entries);
}

export function PluginSurface(props: FrameProps) {
  const classes = useStyles();
  const live = useLivePath();
  const leaving = leavesDocument(props.route, live);
  // Back during a fade can reuse the outgoing React tree. A retired sandbox
  // must never become interactive again, even for one frame.
  const html = props.surface.html;
  const [visit, setVisit] = useState({ leaving, html, key: 0, failed: false });
  if (visit.leaving !== leaving || visit.html !== html) {
    setVisit(leaving ? { ...visit, html, leaving } : { html, leaving, key: visit.key + 1, failed: false });
  }
  if (visit.failed) return <div role="alert" className={classes.failure}>
    <Text>插件界面未能完成初始化。</Text>
    <Button onClick={() => setVisit({ html, leaving, key: visit.key + 1, failed: false })}>重新加载</Button>
  </div>;
  return <SurfaceDocument key={JSON.stringify([props.entry.bundle.id, props.surface.id, visit.key])} {...props} leaving={leaving}
    onTimeout={() => {
      props.setMenu?.([]);
      setVisit(current => ({ ...current, failed: true }));
    }} />;
}

function SurfaceDocument({ entry, surface, route, conversation, setMenu, onLayout, minHeight = 120, leaving, onTimeout }:
  FrameProps & { leaving:boolean; onTimeout:()=>void }) {
  const classes = useStyles();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(minHeight);
  const measured = useRef(false);
  const ready = useRef(false);
  const [painted,setPainted]=useState(false);
  const revealTimer=useRef<number>();
  const mounting=useRef(performance.now());
  const loaded=useRef(false);
  const shown=useRef(false);
  const menuItems = useRef<Omit<HeaderAction,'select'>[]>([]);
  const reveal=(fallback=false)=>{
    if(shown.current || retired.current)return;
    shown.current=true;
    // A static document without resize support uses its initial layout.
    if (fallback && !measured.current) onLayout?.(true);
    trace(latest.current.entry.bundle,'界面 '+surface.id+(fallback?' · 兼容显示':' · 主题已应用'),mounting.current,
      fallback&&ready.current?'warning':'info');
    window.clearTimeout(revealTimer.current);
    setPainted(true);
  };
  const lastTheme = useRef('');
  const toast = useAppToast();
  const { mode, accent, accentOptions, isDark, setAccent } = useThemeMode();
  const pluginId = entry.bundle.id;
  const path = route ?? '';
  const [collection,setCollection]=useState<CollectionRequest>();
  useLayoutEffect(()=>{setCollection(undefined);},[path]);
  const retired = useRef(false);
  const [erased, erase] = useState(false);
  const revoke = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!leaving) return;
    // PageTransition owns the inert outgoing DOM. Close the bridge and the
    // grant now, without replacing the painted page with a password form.
    retired.current = true;
    revoke.current?.();
  }, [leaving]);
  const [picker, setPicker] = useState<{anchor:Anchor|null}>();
  const complete = useRef<((value: string | null) => void) | null>(null);
  const finishPicker = (value: string | null) => {
    const resolve = complete.current;
    complete.current = null;
    setPicker(undefined);
    resolve?.(value);
  };
  useLayoutEffect(() => { if (complete.current) finishPicker(null); }, [path]);
  const query = new URLSearchParams(path.split('?')[1]);
  const page = surface.pages?.find(item => item.id === query.get('page'))?.id ?? null;
  const conversations = useStore(conversationsStore).conversations;
  const local = usePluginLocal(pluginId);
  const canConversations = useConversationAccess(entry);
  useLayoutEffect(()=>{
    if(!canConversations&&complete.current)finishPicker(null);
  },[canConversations]);
  const requestedScope = query.get('conversation') ?? (conversation && query.get('global')==='1' ? null : conversation);
  const scope = canConversations && requestedScope && /^[a-f0-9-]{36}$/i.test(requestedScope) ? requestedScope : null;
  const context = useMemo(() => ({
    page, scope, conversationAccess:canConversations,
    conversations: canConversations ? conversations.map(conversation => ({
      id: conversation.conversation_id,
      label: conversation.peer_nickname || conversation.peer_username || '会话',
      peerId: conversation.peer_account_id,
    })) : [],
    local,
    passkeysSupported: passkeysSupported(),
    passkeyAddress: entry.bundle.permissions.includes('auth.passkey.v1') ? passkeyAddress() : null,
  }), [page, scope, canConversations, conversations, local, entry.bundle.permissions]);
  const document = useMemo(() => {
    try { return sealSurfaceDocument(surface.html ?? ''); } catch { return null; }
  }, [surface.html]);
  const scale = useSurfaceViewport(frame, document);
  useLayoutEffect(() => {
    frame.current?.contentWindow?.postMessage({source:'closechat.host',type:'raster',enabled:scale>1}, '*');
  }, [scale]);
  const theme = useMemo(() => {
    const fluent = themeFor(accent, isDark, accentOptions);
    const tokens: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(fluent as unknown as Record<string, unknown>)) {
      if ((typeof value === 'string' && value.length <= 400) || typeof value === 'number') tokens[key] = value;
    }
    if(entry.bundle.permissions.includes('theme.tokens.v1')){
      for(const [alias,key] of Object.entries(entry.bundle.client?.tokens??{}))
        if(Object.hasOwn(tokens,key))tokens[alias]=tokens[key]!;
    }
    return { mode: isDark ? 'dark' : 'light', preference: mode, accent,
      options: accentOptions.filter(option => option.id.startsWith(pluginId + '/')).slice(0, 32).map(option => ({ id: option.id, label: option.label, color: option.color })), tokens };
  }, [accent, accentOptions, isDark, mode, pluginId,entry.bundle]);
  const latest = useRef({ theme, context, entry, surface, toast, setAccent, accentOptions, path, conversation, canConversations });
  latest.current = { theme, context, entry, surface, toast, setAccent, accentOptions, path, conversation, canConversations };

  // WebKit can deliver ready before StrictMode replays effects on the same srcDoc.
  // Reattach the deadline without resetting the document's one-shot handshake.
  const armDeadline = () => {
    window.clearTimeout(revealTimer.current);
    if (!document || shown.current || retired.current) return;
    if (ready.current) {
      revealTimer.current = window.setTimeout(() => reveal(true), 500);
    } else if (loaded.current && !document.includes('<script data-closechat-runtime>')) {
      revealTimer.current = window.setTimeout(() => reveal(true), 120);
    } else revealTimer.current = window.setTimeout(() => {
      if (shown.current || retired.current) return;
      trace(latest.current.entry.bundle, '界面 '+surface.id+' · SDK 初始化超时', mounting.current, 'error');
      onTimeout();
    }, 8000);
  };
  useLayoutEffect(() => {
    if(!document)trace(latest.current.entry.bundle,'界面 '+surface.id+' · 文档校验失败',mounting.current,'error');
    if (!measured.current && !shown.current) onLayout?.(false);
    armDeadline();
    return ()=>window.clearTimeout(revealTimer.current);
  }, [pluginId, surface.id, document]);

  useEffect(() => {
    if (retired.current || !ready.current || !frame.current?.contentWindow) return;
    const encoded = JSON.stringify(theme);
    if (encoded === lastTheme.current) return;
    lastTheme.current = encoded;
    frame.current.contentWindow.postMessage({ source: 'closechat.host', type: 'event', event: 'theme', data: theme }, '*');
  }, [theme]);

  useEffect(() => {
    if (retired.current || !ready.current) return;
    frame.current?.contentWindow?.postMessage({ source: 'closechat.host', type: 'event', event: 'context', data: context }, '*');
  }, [context]);

  // A small static document may announce readiness before passive effects run.
  useLayoutEffect(() => {
    if (!document) return;
    const owner=latest.current.entry.bundle;
    let alive=true;
    const validRequest=()=>alive&&!retired.current&&ready.current&&!window.document.hidden&&
      latest.current.path===currentPath()&&latest.current.surface.slot==='settings.page';
    const send = (message: unknown) => {
      if(!alive||retired.current)return false;
      const target = frame.current?.contentWindow;
      if (target) target.postMessage(message, '*');
      return Boolean(target);
    };
    const bindMenu = () => setMenu?.(menuItems.current.map(item => ({ ...item,
      select: () => send({source:'closechat.host', type:'event', event:'menu.action', data:item.id}),
    })));
    if (menuItems.current.length) bindMenu();
    const access = settingsAccess(pluginId, entry.bundle.access, () => {
      if (!alive) return;
      if (retired.current) {
        trace(owner,'设置授权已清除 · 页面退场',mounting.current);
        return;
      }
      setCollection(undefined);
      trace(owner,'设置授权已清除 · 页面存续',mounting.current);
      send({source:'closechat.host',type:'event',event:'locked'});
    }, () => {
      const state=latest.current;
      return state.entry.bundle.permissions.includes('auth.passkey.v1') &&
        !readPluginLocal(pluginId)[state.entry.bundle.client?.blurPreference??''] &&
        state.path===currentPath() && !window.document.hidden;
    });
    revoke.current = () => {
      cancelRight(validRequest);
      access.lock();
    };
    const clear = () => {
      if (retired.current) erase(true);
      cancelRight(validRequest);
      access.lock();
    };
    const hide = () => { if (window.document.hidden) clear(); };
    window.document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', clear);
    // Focus can move between the sandbox, breadcrumbs and native controls within one window.
    const windowBlur = () => {
      if (window.document.hasFocus()) return;
      if (retired.current) { erase(true); return; }
      const preference = owner.client?.blurPreference;
      if (preference && readPluginLocal(pluginId)[preference]) access.lock();
      send({source:'closechat.host',type:'event',event:'window.blur'});
    };
    window.addEventListener('blur', windowBlur);
    let faults=0;
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (retired.current || !target || event.source !== target) return;
      const message = event.data as { source?: unknown; type?: unknown; id?: unknown; method?: unknown; args?: unknown } | null;
      if (!message || message.source !== 'closechat.plugin') return;
      if(message.type==='fault'&&alive&&document&&surface.html&&faults<12&&typeof message.args==='string'&&message.args.length<=2048){
        faults++;
        const frames=sourceFrames(surfaceLocations(message.args,surface.html),surface.html,0,surface.entry??'surface.html');
        if(frames.length)trace(owner,'界面 '+surface.id+' · 脚本异常',mounting.current,'error',new PluginFault('plugin_execution',frames));
        return;
      }
      if(message.type==='themed'&&ready.current){
        reveal();
        return;
      }
      if (message.type === 'ready') {
        if (ready.current) return;
        trace(owner,'界面 '+surface.id+' · SDK 已就绪',mounting.current);
        ready.current = true;
        const current = latest.current;
        lastTheme.current = JSON.stringify(current.theme);
        send({ source: 'closechat.host', type: 'event', event: 'init', data: {
          plugin: { id: current.entry.bundle.id, name: current.entry.bundle.name, version: current.entry.bundle.version },
          surface: { id: current.surface.id, title: current.surface.title },
          theme: current.theme,
          context: current.context,
        } });
        armDeadline();
        return;
      }
      if (message.type !== 'request' || !Number.isInteger(message.id) || typeof message.id !== 'number'
        || message.id < 1 || message.id > 0x7fffffff || typeof message.method !== 'string') return;
      const id = message.id;
      const method = message.method;
      const args = message.args && typeof message.args === 'object' && !Array.isArray(message.args)
        ? message.args as Record<string, unknown> : {};
      const started=performance.now();
      const reply = (ok:boolean,value:unknown,error?:string)=>{
        if(!alive)return;
        const visible=['settings.collection','locateMessage','settings.unlock','settings.unlockPasskey','settings.run','settings.lock','command','passkey.openLocal',
          'passkey.create','passkey.get','local.set','storage.set','theme.setAccent','pickConversation','openPage','back','navigate','copy'];
        if(visible.includes(method)||!ok){
          const name=method==='settings.run'?owner.access?.operations.find(op=>op.name===args.name)?.name:
            method==='command'?latest.current.entry.commands.find(cmd=>cmd.name===args.name)?.name:undefined;
          const outcome=!ok?'未完成':method==='pickConversation'&&!value?'已取消':'完成';
          const api=visible.includes(method)?method:'其他调用';
          trace(owner,['界面 '+surface.id,api,name,outcome].filter(Boolean).join(' · '),started,ok?'info':'warning');
        }
        return send(ok
        ? { source: 'closechat.host', type: 'response', id, ok: true, value }
        : { source: 'closechat.host', type: 'response', id, ok: false, error: error ?? 'plugin_error' });
      };
      void (async () => {
        try {
          const current = latest.current;
          if(method==='permissions.has'||method==='permissions.request'||method==='pickConversation'){
            const right=method==='pickConversation'?conversationRight:args.permission;
            if(!ready.current||typeof right!=='string'||right.length>80)throw Error('plugin_invalid');
            let granted=hasRight(current.entry,right);
            if(!granted&&method!=='permissions.has'&&validRequest()&&window.navigator.userActivation?.isActive&&
              window.document.activeElement===frame.current&&!complete.current){
              granted=await requestRight(current.entry,right,frameAnchor(frame.current,args.anchor),validRequest);
              if(!validRequest()||!hasRight(current.entry,right))granted=false;
            }
            if(method!=='pickConversation'){reply(true,granted);return;}
            if(!granted){reply(true,null);return;}
          }
          if(method==='log'){
            if(Object.keys(args).length!==1||!ready.current)throw Error('plugin_invalid');
            recordEvent(current.entry.bundle,args.event);
            reply(true,true);return;
          }
          if(method==='settings.showCollection'){
            const scope=args.scope;
            if(!validRequest()||!access.authorized()||!current.entry.bundle.access?.nativeCollection||
              !current.entry.bundle.permissions.includes('message.collection.v1')||
              !current.canConversations||!hasRight(current.entry,conversationRight)||typeof scope!=='string'||
              (scope!=='all'&&!current.context.conversations.some(c=>c.id===scope)))throw Error('plugin_invalid');
            const valid=()=>validRequest()&&latest.current.path===current.path&&hasRight(current.entry,conversationRight);
            setCollection({scope,path:current.path,read:cursor=>access.page(scope,cursor,valid)});
            reply(true,true);
            return;
          }
          if (method === 'settings.collection') {
            const input=args.input as {scope?:unknown}|undefined;
            if(!current.canConversations||!hasRight(current.entry,conversationRight)||!current.entry.bundle.permissions.includes('message.collection.v1')||
              !input||(input.scope!=='all'&&!current.context.conversations.some(item=>item.id===input.scope)))throw Error('plugin_invalid');
          }
          if (method === 'settings.collection' || method === 'settings.unlock' || method === 'settings.unlockPasskey' || method === 'settings.run' || method === 'settings.lock') {
            if (!current.entry.bundle.permissions.includes('message.protect.v1') || current.surface.slot !== 'settings.page'
              || (method !== 'settings.lock' && current.path !== currentPath())) throw Error('plugin_invalid');
            const result=await access.request(method,args);
            const kind=method==='settings.unlockPasskey'?'openKey':method==='settings.unlock'?'open':undefined;
            const operation=kind?current.entry.bundle.access?.operations.find(op=>op.kind===kind)?.name:
              method==='settings.run'&&typeof args.name==='string'?args.name:undefined;
            if(operation)recordSuccess(current.entry.bundle,operation);
            reply(true,result);
            return;
          }
          if (method === 'command') {
            const name = typeof args.name === 'string' ? args.name : '';
            if (!/^[a-z][a-zA-Z0-9_-]{0,40}$/.test(name)) throw Error('plugin_invalid');
            const payload = JSON.stringify(args.input ?? null);
            if (!payload || payload.length > 8192) throw Error('plugin_input');
            reply(true, await invokeClientHostCall(current.entry, { method: 'command', args: { name, input: args.input ?? null } }));
            return;
          }
          if (method === 'theme.get') { reply(true, current.theme); return; }
          if (method === 'passkey.openLocal') {
            const address = current.context.passkeyAddress;
            const root = '/settings/plugins/' + current.entry.bundle.id;
            const path = currentPath();
            const route = current.conversation ? root : '/settings/' + settingsDocument(path,pluginState.get().entries);
            const query = current.context.page ? '?page=' + current.context.page : '';
            const destination = pluginSettingsTarget(route + query);
            const sourceQuery=current.conversation&&!current.context.scope
              ? query+(query?'&':'?')+'global=1' : query;
            if (!current.entry.bundle.permissions.includes('auth.passkey.v1') || current.surface.slot !== 'settings.page'
              || current.path !== path || (!current.conversation && current.context.scope) || current.context.local[current.entry.bundle.client?.blurPreference ?? '']
              || address?.issue !== 'loopback' || !window.navigator.userActivation?.isActive || window.document.hidden
              || Object.keys(args).length || (route !== root && route !== root + '/' + current.surface.id)
              || window.location.search !== sourceQuery || !destination)
              throw Error('plugin_invalid');
            // Rebuild from trusted host data. No caller URL, account identifiers or session handoff.
            const link = window.document.createElement('a');
            link.href = new URL(destination, address.localOrigin).href;
            link.rel = 'noreferrer';
            link.referrerPolicy = 'no-referrer';
            access.lock();
            reply(true, true);
            link.click();
            return;
          }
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
          if (method === 'menu.set') {
            if (!setMenu || !Array.isArray(args.items) || args.items.length > 8) throw Error('plugin_invalid');
            const ids = new Set<string>();
            const actions = args.items.map(item => {
              if (!item || typeof item.id !== 'string' || !preferenceKey.test(item.id) || ids.has(item.id)
                || typeof item.label !== 'string' || !item.label.trim() || item.label.length > 40
                || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/u.test(item.label)
                || (item.disabled !== undefined && typeof item.disabled !== 'boolean')) throw Error('plugin_invalid');
              ids.add(item.id);
              return { id:item.id, label:item.label.trim(), disabled:item.disabled === true };
            });
            menuItems.current = actions;
            bindMenu();
            reply(true, true);
            return;
          }
          if (method === 'locateMessage') {
            if (!current.canConversations || !hasRight(current.entry,conversationRight) || !ready.current || current.path!==currentPath() || window.document.hidden ||
              !current.context.conversations.some(item=>item.id===args.conversation) ||
              typeof args.seq!=='number'||!Number.isSafeInteger(args.seq)||args.seq<1)throw Error('plugin_invalid');
            reply(true,true);
            navigate('/messages/'+args.conversation+'?from=plugin&seq='+args.seq);
            return;
          }
          if (method === 'pickConversation') {
            if (!hasRight(current.entry,conversationRight) || complete.current || !ready.current||current.path!==currentPath()) throw Error('plugin_invalid');
            const selected = await new Promise<string | null>(resolve => {
              complete.current = resolve;
              setPicker({anchor:frameAnchor(frame.current,args.anchor)});
            });
            reply(true, hasRight(current.entry,conversationRight)&&latest.current.context.conversations.some(item => item.id === selected) ? selected : null);
            return;
          }
          if (method === 'back') {
            if (!current.path || current.path !== currentPath()) throw Error('plugin_invalid');
            const root = window.location.pathname;
            const from = window.history.state?.returnTo;
            reply(true, true);
            if (typeof from === 'string' && (from.split('?')[0] === root ||
              current.conversation && from.split('?')[0]==='/messages/'+current.conversation)) window.history.back();
            else if (window.history.state?.internal && !current.context.page && (!current.context.scope || current.conversation))
              window.history.back();
            else if(current.context.page){
              const parent=current.surface.pages?.find(p=>p.id===current.context.page)?.parent;
              const query=new URLSearchParams();
              if(parent)query.set('page',parent);
              if(current.context.scope&&current.conversation!==current.context.scope)query.set('conversation',current.context.scope);
              if(current.conversation&&!current.context.scope)query.set('global','1');
              navigate(root+(query.size?'?'+query:''),{replace:true,intent:'back'});
            }
            else if (current.conversation) navigate('/messages/' + current.conversation, { replace: true, intent:'back' });
            else navigate(current.context.scope ? root : current.surface.slot === 'settings.page' ? '/settings' : '/plugins', { replace: true, intent:'back' });
            return;
          }
          if (method === 'openPage') {
            if (!current.path || current.path !== currentPath()) throw Error('plugin_invalid');
            const pages = current.surface.pages;
            if (!pages || (args.page !== null && !pages.some(item => item.id === args.page))) throw Error('plugin_invalid');
            const query = new URLSearchParams();
            if (typeof args.page === 'string') query.set('page', args.page);
            if (args.scope != null) {
              if (typeof args.scope !== 'string' || !current.context.conversations.some(item => item.id === args.scope)) throw Error('plugin_invalid');
              if (current.conversation !== args.scope) query.set('conversation', args.scope);
            } else if(current.conversation && current.canConversations && args.scope===null)query.set('global','1');
            reply(true, true);
            const to = window.location.pathname + (query.size ? '?' + query : '');
            if (to !== current.path) navigate(to, { returnTo: current.path });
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
            if (args.transient !== undefined && typeof args.transient !== 'boolean') throw Error('plugin_invalid');
            measured.current = true;
            setHeight(Math.max(60, Math.min(4000, Math.ceil(args.height))));
            onLayout?.(!args.transient);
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
        } catch (error) { reply(false, null, errorCode(error)); }
      })();
    };
    window.addEventListener('message', onMessage);
    return () => {
      alive=false;
      cancelRight(validRequest);
      if(ready.current||shown.current)trace(owner,'界面 '+surface.id+' · 已关闭',mounting.current);
      window.removeEventListener('message', onMessage);
      window.document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('blur', windowBlur);
      setMenu?.([]);
      revoke.current = null;
      access.lock();
    };
  }, [document, pluginId, surface.id, setMenu, onLayout, entry.bundle.access]);

  if (erased) return null;
  if (!document) return <Text role="alert">此插件的界面无法加载。</Text>;
  // The compositor also limits painting to the root raster extent. Extending
  // only the frame leaves its far edge clickable but invisible in device mode.
  return <>
    {scale > 1 && createPortal(<div aria-hidden="true" data-surface-raster=""
      style={{position:'absolute',top:0,left:0,width:scale * 100 + 'vw',height:1,pointerEvents:'none'}}/>, window.document.body)}
    <div className={classes.viewport} style={{height, minHeight:route && !painted ? '100%' : undefined}} data-plugin-viewport="">
    {!painted && <div className={mergeClasses(classes.loading, !route && classes.embeddedLoading)}><PageSpinner/></div>}
    <iframe ref={frame} className={classes.frame} srcDoc={document} sandbox="allow-scripts"
    {...(!painted ? { inert: '' } : {})}
    onLoad={()=>{
      if (loaded.current) return;
      loaded.current = true;
      if (!ready.current && !document.includes('<script data-closechat-runtime>')) armDeadline();
    }}
    referrerPolicy="no-referrer" title={surface.title}
    data-plugin-surface={entry.bundle.id + ':' + surface.id} data-themed={painted}
    style={{width:scale * 100 + '%', height:Math.ceil(height * scale), colorScheme:isDark?'dark':'light' }} />
    </div>
    {collection&&collection.path===path&&canConversations&&
      <NativeCollection key={JSON.stringify([path,collection.scope])} request={collection}/>}
    {picker && <ConversationPickerDialog anchor={picker.anchor} conversations={conversations} accountId={sessionStore.get().identity?.account_id ?? ''}
      onResult={finishPicker} />}</>;
}

function SurfacePage({ entry, surface, settings, conversation }: {
  entry: Entry; surface: ClientSurface; settings: boolean; conversation?: string | undefined;
}) {
  const path = usePath();
  const canRead=useConversationAccess(entry);
  const [menu, setMenu] = useState<HeaderAction[]>([]);
  const [scrollReady, setScrollReady] = useState(false);
  const actions = menu.length ? <AppMenu>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance="subtle" aria-label="更多操作" icon={<MoreHorizontalRegular />} />
    </MenuTrigger>
    <MenuPopover><MenuList>
      {menu.map(item => <MenuItem key={item.id} disabled={item.disabled} onClick={item.select}>{item.label}</MenuItem>)}
    </MenuList></MenuPopover>
  </AppMenu> : null;
  const [root, search] = path.split('?');
  const page = surface.pages?.find(item => item.id === new URLSearchParams(search).get('page'));
  const ancestors = conversation ? [{ label: '返回会话', to: '/messages/' + conversation }] : settings ? [{ label: '设置', to: '/settings' }] : [];
  const scope = new URLSearchParams(search).get('conversation');
  const global = conversation && new URLSearchParams(search).get('global')==='1' && !scope;
  const scoped = scope && /^[a-f0-9-]{36}$/i.test(scope);
  if (page || scoped || global) ancestors.push({ label: surface.title, to: root! });
  if (page && global) ancestors.push({label:'全局设置',to:root+'?global=1'});
  if (page && scoped) ancestors.push({ label: '指定会话', to: root + '?conversation=' + scope });
  if(settings&&(scoped||conversation&&!global)&&entry.bundle.permissions.includes(conversationRight)&&!canRead){
    return <><PageHeader title={surface.title} ancestors={ancestors}/><SettingsBody>
      <Button appearance="primary" onClick={event=>void requestRight(entry,conversationRight,
        triggerCenter(event.currentTarget),()=>currentPath()===path)}>允许访问会话列表</Button>
    </SettingsBody></>;
  }
  const parents=[];
  let parent=page?.parent;
  while(parent&&parents.length<16){
    const node=surface.pages?.find(p=>p.id===parent);
    if(!node)break;
    parents.unshift({label:node.title,to:root+'?page='+node.id+(scoped?'&conversation='+scope:global?'&global=1':'')});
    parent=node.parent;
  }
  ancestors.push(...parents);
  return <PageTransition path={search ?? ''} preserve>
    <PageHeader title={page?.title ?? (scoped ? '指定会话' : global ? '全局设置' : surface.title)} ancestors={ancestors} actions={actions} />
    <SettingsBody scrollReady={scrollReady}>
      <PluginSurface key={entry.bundle.id + ':' + surface.id} entry={entry} surface={surface} route={path} setMenu={setMenu} onLayout={setScrollReady} conversation={conversation} minHeight={settings ? 160 : 320} />
    </SettingsBody>
  </PageTransition>;
}

/** Settings route dispatcher: surface pages belong to the plugin, legacy view pages keep their host. */
export function PluginSettingsEntry({ section, conversation }: { section: string; conversation?: string }) {
  const state = useStore(pluginState);
  const raw = section.startsWith('plugins/') ? section.slice('plugins/'.length) : '';
  const [pluginId, surfaceId] = raw.split('/');
  const known = pluginId ? state.entries.find(item => item.bundle.id === pluginId) : undefined;
  const surface = known?.bundle.client?.surfaces?.find(item => item.slot === 'settings.page' && (!surfaceId || item.id === surfaceId));
  if (!conversation && known && !surfaceId && !surface) return <PluginSettingsPage pluginId={pluginId!} />;
  const ancestors = conversation ? [{ label: '返回会话', to: '/messages/' + conversation }] : [{ label: '设置', to: '/settings' }];
  if (surface && known && (!conversation || (known.bundle.permissions.includes('client.conversations.v1')
    && known.bundle.client?.context?.includes('conversations')))) {
    if (known.active && known.storageReady !== false) return <SurfacePage entry={known} surface={surface} settings conversation={conversation} />;
    return <>
      <PageHeader title={surface.title} ancestors={ancestors} />
      <SettingsBody loading={state.pending}>{pendingApproval(known)?
        <Button appearance="primary" onClick={event=>reviewEntry(known,triggerCenter(event.currentTarget))}>查看权限</Button>:state.failed ? '无法同步插件目录，请检查连接后刷新。'
        : !state.ready ? '服务器的插件存储尚未就绪，请联系管理员完成基础表升级。'
          : known.storageReady === false ? '数据表尚未同步，插件已停止加载。'
            : known.fault ? '插件入口装载失败，已暂停此版本。'
              : known.blocked ? '插件缺少已启用的依赖 ' + known.blocked + '。' : '此插件当前未启用。'}</SettingsBody>
    </>;
  }
  return <>
    <PageHeader title="插件设置" ancestors={ancestors} />
    <SettingsBody loading={state.pending}>{state.failed ? '无法同步插件目录，请检查连接后刷新。'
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
    <SettingsBody loading={state.pending}>{!entry ? '此插件当前不可用，请返回插件管理。'
      : '此页面当前不可用。'}</SettingsBody>
  </>;
}
