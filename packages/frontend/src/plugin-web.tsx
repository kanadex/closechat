/*
 * Generic client-plugin page host. Plugins return validated view documents and handle
 * actions through a bounded host bridge; this file owns rendering, form state and expiry.
 * No plugin identity is special-cased here.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Field, Input, Switch, Text, Textarea, makeStyles, tokens } from '@fluentui/react-components';
import { CopyRegular } from '@fluentui/react-icons';
import { ChoiceMenu } from './surface-motion.tsx';
import { CredentialInput, ErrorState, LoadingState, SettingsBody, SettingsGroup, PageHeader, ConfirmDialog } from './ui.tsx';
import { usePath } from './router.tsx';
import { useAppToast } from './feedback.tsx';
import { conversationsStore, useStore } from './stores.ts';
import { protectMessages, runPluginCommand } from './secure-projection.ts';
import { describeError } from './api.ts';
import { trace,recordSuccess, pluginState, type Entry } from './plugins/runtime.ts';
import { createPasskey, getPasskeyAssertion, passkeysSupported } from './plugins/passkeys.ts';
import { usePluginLocal, readPluginLocal, setPluginLocal } from './plugins/preferences.ts';
import type { PluginView, PluginViewControl, PluginViewLeaf } from '@closechat/shared/plugins';
import { invokePageEvent, renderPluginPage, type ClientHostCall, type PageEventResult } from '../../plugin-loader/isolate.ts';

type PageContext = {
  scope: string | null;
  conversations: { id: string; label: string; peerId: string }[];
  local: Record<string, boolean>;
  passkeysSupported: boolean;
};
type PageModel = { state: unknown; form: Record<string, unknown>; view: PluginView | null; busy: boolean; error: string; ready: boolean };
type PageButton = Extract<PluginViewLeaf, { type: 'button' }>;

/** Shared browser bridge for trusted page events and sandboxed surface frames. */
export async function invokeClientHostCall(entry: Entry, call: ClientHostCall): Promise<unknown> {
  if (call.method === 'command') {
    const request = call.args as { name?: unknown; input?: unknown } | null;
    if (!request || typeof request !== 'object' || typeof request.name !== 'string'
      || !/^[a-z][a-zA-Z0-9_-]{0,40}$/.test(request.name)) throw Error('plugin_invalid');
    const payload = JSON.stringify(call.args && (request.input ?? null));
    if (!payload || payload.length > 8192) throw Error('plugin_input');
    if (entry.bundle.permissions.includes('message.protect.v1') && !entry.commands.some(item=>item.name===request.name)) {
      if (!request.input || typeof request.input !== 'object' || Array.isArray(request.input)) throw Error('plugin_input');
      const input = request.input as Record<string, unknown>;
      if ('display' in input || request.name==='closeDisplay' || 'begin' in input || typeof input.secret === 'object' || request.name === 'closeSettings') throw Error('plugin_invalid');
      const op=entry.bundle.access?.operations.find(item=>item.name===request.name);
      if(!op || ['openKey','openChallenge','view','viewKey','release','releaseKey','mark'].includes(op.kind))throw Error('plugin_invalid');
      const {grant,display,...data}=await protectMessages(entry.bundle.id,{...input,action:request.name});
      recordSuccess(entry.bundle,request.name);
      return data;
    }
    if (!entry.commands.some(command => command.name === request.name)) throw Error('plugin_invalid');
    const value=await runPluginCommand(entry.bundle.id,request.name,request.input??null);
    recordSuccess(entry.bundle,request.name);
    return value;
  }
  if (!entry.bundle.permissions.includes('auth.passkey.v1')) throw Error('plugin_invalid');
  const preference=entry.bundle.client?.blurPreference;
  if(preference && readPluginLocal(entry.bundle.id)[preference])throw Error('access_passkey');
  if (call.method === 'passkey.create') {
    if (!call.args || typeof call.args !== 'object' || Array.isArray(call.args)) throw Error('plugin_input');
    return createPasskey(call.args as Parameters<typeof createPasskey>[0]);
  }
  if (call.method === 'passkey.get') {
    if (!call.args || typeof call.args !== 'object' || Array.isArray(call.args)) throw Error('plugin_input');
    return getPasskeyAssertion(call.args as Parameters<typeof getPasskeyAssertion>[0]);
  }
  throw Error('plugin_invalid');
}

const useStyles = makeStyles({
  stack: { display: 'grid', gap: '12px', minWidth: 0, justifyItems: 'stretch' },
  description: { color: tokens.colorNeutralForeground3, lineHeight: '1.55' },
  muted: { color: tokens.colorNeutralForeground3 },
  warning: { color: tokens.colorStatusWarningForeground1 },
  danger: { color: tokens.colorStatusDangerForeground1 },
  toggleRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '14px', minHeight: '40px', minWidth: 0 },
  inlineRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '8px', minWidth: 0 },
  inlineInput: { width: '150px', minWidth: 0 },
  button: { justifySelf: 'flex-start' },
  dangerButton: { color: tokens.colorStatusDangerForeground1 },
  codeRow: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', minWidth: 0 },
  code: { fontFamily: tokens.fontFamilyMonospace, fontSize: '16px', backgroundColor: tokens.colorNeutralBackground3,
    padding: '4px 8px', borderRadius: tokens.borderRadiusMedium, userSelect: 'all', overflowWrap: 'anywhere' },
  notice: { display: 'flex', alignItems: 'center', gap: '8px' },
});


export function passkeyFailure(error: unknown) {
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return '通行密钥验证已取消或未完成';
  if (error instanceof DOMException && error.name === 'SecurityError') return '当前页面无法使用通行密钥，请检查浏览器地址与站点设置';
  if (error instanceof Error && error.message === 'passkey_unsupported') return '此浏览器或连接不支持通行密钥';
  return describeError(error);
}

export function useExpiry(clear: () => void, armed: boolean, lifetimeMs: number, clearOnBlur = false, deadline?:number) {
  const latest = useRef(clear);
  latest.current = clear;
  useEffect(() => {
    const reset = () => latest.current();
    const hide = () => { if (document.hidden) reset(); };
    const timer = armed ? window.setTimeout(reset, deadline===undefined ? lifetimeMs : Math.max(0,deadline-performance.now())) : undefined;
    window.addEventListener('closechat:invalidate', reset);
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', reset);
    if (clearOnBlur) window.addEventListener('blur', reset);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pagehide', reset);
      window.removeEventListener('closechat:invalidate', reset);
      document.removeEventListener('visibilitychange', hide);
      if (clearOnBlur) window.removeEventListener('blur', reset);
    };
  }, [armed, lifetimeMs, clearOnBlur, deadline]);
}

function readBind(source: unknown, bind: string): unknown {
  let current: unknown = source;
  for (const part of bind.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function writeBind(source: Record<string, unknown>, bind: string, value: unknown): Record<string, unknown> {
  const next = JSON.parse(JSON.stringify(source ?? {})) as Record<string, unknown>;
  const parts = bind.split('.');
  let cursor = next;
  for (let index = 0; index < parts.length - 1; index++) {
    const part = parts[index]!;
    const child = parts[index + 1]!;
    const current = cursor[part];
    if (current === null || current === undefined || typeof current !== 'object') {
      cursor[part] = /^\d+$/.test(child) ? [] : {};
    }
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
  return next;
}

function isSensitive(view: PluginView, form: Record<string, unknown>): boolean {
  const leaf = (control: PluginViewLeaf): boolean => {
    if (control.type === 'code') return Boolean(control.secret && control.text);
    if (control.type === 'input' && control.secret) {
      const value = readBind(form, control.bind);
      return typeof value === 'string' && value.length > 0;
    }
    return false;
  };
  for (const section of view.sections) {
    for (const control of section.controls) {
      if (control.type === 'row') { if (control.controls.some(leaf)) return true; }
      else if (leaf(control)) return true;
    }
  }
  return false;
}

async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

function PluginPage({ entry }: { entry: Entry }) {
  const pluginId = entry.bundle.id;
  const program = entry.bundle.client?.program ?? '';
  const toast = useAppToast();
  const toastRef = useRef(toast); toastRef.current = toast;
  const styles = useStyles();
  const conversations = useStore(conversationsStore).conversations;
  const local = usePluginLocal(pluginId);
  const scope = new URLSearchParams(usePath().split('?')[1] ?? '').get('conversation');
  const canConversations = Boolean(entry.bundle.permissions.includes('client.conversations.v1')
    && entry.bundle.client?.context?.includes('conversations'));
  const context = useMemo<PageContext>(() => ({
    scope,
    conversations: canConversations ? conversations.map(conversation => ({
      id: conversation.conversation_id,
      label: conversation.peer_nickname || conversation.peer_username || '会话',
      peerId: conversation.peer_account_id,
    })) : [],
    local,
    passkeysSupported: passkeysSupported(),
  }), [scope, canConversations, conversations, local]);
  const contextRef = useRef(context); contextRef.current = context;
  const [model, setModel] = useState<PageModel>({ state: null, form: {}, view: null, busy: false, error: '', ready: false });
  const modelRef = useRef(model); modelRef.current = model;
  const actionSeq = useRef(0);
  const renderSeq = useRef(0);
  const alive = useRef(true);
  const initRef = useRef<{ key: string; promise: Promise<PageEventResult> } | null>(null);
  const [dialog, setDialog] = useState<PageButton | null>(null);

  const hostCall = (call: ClientHostCall) => invokeClientHostCall(entry, call);

  async function rerender(nextState: unknown, nextForm: Record<string, unknown>) {
    const renderStart=performance.now();
    const ticket = ++renderSeq.current;
    try {
      const view = await renderPluginPage(program, { state: nextState, form: nextForm, context: contextRef.current });
      if (!alive.current || ticket !== renderSeq.current) return;
      const next = { ...modelRef.current, state: nextState, form: nextForm, view, error: '', ready: true };
      modelRef.current = next; setModel(next);
    } catch(error) {
      if (!alive.current || ticket !== renderSeq.current) return;
      trace(entry.bundle,'设置页渲染失败',renderStart,'error',error);
      const next = { ...modelRef.current, error: '插件页面渲染失败，请检查插件版本。' };
      modelRef.current = next; setModel(next);
    }
  }

  function updateForm(bind: string, value: unknown) {
    const form = writeBind(modelRef.current.form, bind, value);
    const next = { ...modelRef.current, form };
    modelRef.current = next; setModel(next);
    void rerender(next.state, form);
  }

  async function dispatch(type: 'init' | 'action' | 'reset', action?: string, index?: number) {
    const actionStart=performance.now();
    const ticket = ++actionSeq.current;
    renderSeq.current++;
    const current = modelRef.current;
    setModel(previous => ({ ...previous, busy: true, error: '' }));
    try {
      const input = { type, ...(action !== undefined ? { action } : {}), ...(index !== undefined ? { index } : {}),
        state: current.state, form: current.form, context: contextRef.current };
      let result: PageEventResult;
      if (type === 'init') {
        const key = entry.bundle.id + '@' + entry.bundle.version + '|' + (contextRef.current.scope ?? '');
        if (initRef.current?.key === key) result = await initRef.current.promise;
        else {
          const promise = invokePageEvent(program, input, hostCall);
          initRef.current = { key, promise };
          promise.catch(() => { if (initRef.current?.promise === promise) initRef.current = null; });
          result = await promise;
        }
      } else {
        result = await invokePageEvent(program, input, hostCall);
      }
      if (!alive.current || ticket !== actionSeq.current) return;
      const form = result.form ?? {};
      const view = await renderPluginPage(program, { state: result.state ?? null, form, context: contextRef.current });
      if (!alive.current || ticket !== actionSeq.current) return;
      const next = { state: result.state ?? null, form, view, busy: false, error: '', ready: true };
      modelRef.current = next; setModel(next);
      if (result.notice) {
        const target = toastRef.current;
        if (result.notice.tone === 'success') target.success(entry.bundle.name, result.notice.text);
        else target.notify(result.notice.tone, entry.bundle.name, result.notice.text);
      }
    } catch (error) {
      if (!alive.current || ticket !== actionSeq.current) return;
      trace(entry.bundle,'设置页事件失败',actionStart,'error',error);
      if (type === 'init') {
        const next = { ...modelRef.current, busy: false, error: describeError(error), ready: false };
        modelRef.current = next; setModel(next);
        toastRef.current.error(entry.bundle.name, error);
      } else {
        const next = { ...modelRef.current, busy: false };
        modelRef.current = next; setModel(next);
        toastRef.current.error(entry.bundle.name, error);
      }
    }
  }

  useEffect(() => {
    alive.current = true;
    const initial: PageModel = { state: null, form: {}, view: null, busy: true, error: '', ready: false };
    modelRef.current = initial; setModel(initial);
    void dispatch('init');
    return () => { alive.current = false; actionSeq.current++; renderSeq.current++; };
  }, [entry.bundle.id, entry.bundle.version, scope]);

  useEffect(() => {
    if (!modelRef.current.ready) return;
    void rerender(modelRef.current.state, modelRef.current.form);
  }, [context]);

  const armed = Boolean(model.view && isSensitive(model.view, model.form));
  useExpiry(() => { void dispatch('reset'); }, armed, 60_000, local[entry.bundle.client?.blurPreference ?? ''] === true);

  const copy = async (text: string) => {
    try { await copyText(text); toast.success(entry.bundle.name, '已复制'); }
    catch { toast.notify('error', entry.bundle.name, '无法写入剪贴板'); }
  };

  const leaf = (control: PluginViewLeaf, inRow: boolean, key: number | string): ReactNode => {
    switch (control.type) {
      case 'text': return <Text key={key} className={control.tone === 'muted' ? styles.muted : control.tone === 'warning' ? styles.warning : control.tone === 'danger' ? styles.danger : undefined}>{control.text}</Text>;
      case 'input': {
        const value = readBind(model.form, control.bind);
        const text = typeof value === 'string' ? value : '';
        const set = (next: string) => updateForm(control.bind, next);
        if (inRow) return <Input key={key} className={styles.inlineInput} aria-label={control.label} placeholder={control.placeholder ?? control.label}
          maxLength={control.maxLength} disabled={control.disabled || model.busy} value={text} onChange={(_, data) => set(data.value)} />;
        return <Field key={key} label={control.label}>
          {control.multiline ? <Textarea aria-label={control.label} placeholder={control.placeholder} maxLength={control.maxLength}
            disabled={control.disabled || model.busy} value={text} onChange={(_, data) => set(data.value)} />
            : control.secret ? <CredentialInput aria-label={control.label} autoComplete="off" placeholder={control.placeholder}
              maxLength={control.maxLength} disabled={control.disabled || model.busy} value={text} onChange={(_, data) => set(data.value)} />
              : <Input aria-label={control.label} placeholder={control.placeholder} maxLength={control.maxLength}
                disabled={control.disabled || model.busy} value={text} onChange={(_, data) => set(data.value)} />}
        </Field>;
      }
      case 'select': {
        const value = readBind(model.form, control.bind);
        const selected = typeof value === 'string' && control.options.some(option => option.value === value)
          ? value : (control.options[0]?.value ?? '');
        const menu = <ChoiceMenu key={key} label={control.label} disabled={control.disabled || model.busy} value={selected}
          options={control.options} onChange={next => updateForm(control.bind, next)} />;
        return inRow ? menu : <Field key={key} label={control.label}>{menu}</Field>;
      }
      case 'switch': {
        const value = readBind(model.form, control.bind);
        return <div key={key} className={styles.toggleRow}><Text>{control.label}</Text>
          <Switch aria-label={control.label} checked={value === true} disabled={control.disabled || model.busy}
            onChange={(_, data) => updateForm(control.bind, data.checked)} /></div>;
      }
      case 'localSwitch': return <div key={key} className={styles.toggleRow}><Text>{control.label}</Text>
        <Switch aria-label={control.label} checked={local[control.key] === true} disabled={control.disabled || model.busy}
          onChange={(_, data) => setPluginLocal(pluginId, control.key, data.checked)} /></div>;
      case 'button': {
        const appearance = control.appearance === 'danger' ? 'secondary' : (control.appearance ?? (control.primary ? 'primary' : 'secondary'));
        return <Button key={key} className={(inRow ? '' : styles.button) + (control.appearance === 'danger' ? ' ' + styles.dangerButton : '')}
          appearance={appearance} disabled={control.disabled || model.busy} onClick={() => {
            if (control.confirm) setDialog(control);
            else void dispatch('action', control.action, control.index);
          }}>{control.label}</Button>;
      }
      case 'code': return <div key={key} className={styles.codeRow}><code className={styles.code} data-plugin-code="">{control.text}</code>
        {control.copy ? <Button icon={<CopyRegular />} aria-label="复制" onClick={() => void copy(control.text)}>复制</Button> : null}</div>;
    }
  };

  const control = (item: PluginViewControl, key: number | string): ReactNode => {
    if (item.type === 'row') return <div key={key} className={styles.inlineRow}>{item.controls.map((child, index) => leaf(child, true, index))}</div>;
    return leaf(item, false, key);
  };

  return <>
    <PageHeader title={entry.bundle.name} ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>
      {model.error ? <ErrorState message={model.error} onRetry={() => void dispatch('init')} /> : null}
      {!model.view && !model.error ? <LoadingState label="正在读取设置" /> : null}
      {model.view?.sections.map((section, index) => (
        <SettingsGroup key={section.title + index} title={section.title}>
          {section.description ? <Text className={styles.description}>{section.description}</Text> : null}
          <div className={styles.stack}>{section.controls.map((item, itemIndex) => control(item, itemIndex))}</div>
        </SettingsGroup>
      ))}
    </SettingsBody>
    <ConfirmDialog open={Boolean(dialog)}
      options={dialog?.confirm ? { title: dialog.confirm.title, message: dialog.confirm.message, confirmLabel: dialog.confirm.confirmLabel, busy: model.busy } : { title: '', message: '', confirmLabel: '', busy: model.busy }}
      onCancel={() => setDialog(null)}
      onConfirm={() => { const target = dialog; setDialog(null); if (target) void dispatch('action', target.action, target.index); }} />
  </>;
}

export function PluginSettingsPage({ pluginId }: { pluginId: string }) {
  const state = useStore(pluginState);
  const known = state.entries.find(item => item.bundle.id === pluginId);
  const entry = known?.bundle.client?.view && known.active ? known : undefined;
  if (!entry) return <>
    <PageHeader title="插件设置" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>{state.pending ? '正在装载插件' : state.failed ? '无法同步插件目录，请检查连接后刷新。'
      : !state.ready ? '服务器的插件存储尚未就绪，请联系管理员完成基础表升级。'
        : known?.storageReady === false ? '数据表尚未同步，插件已停止加载。'
          : known?.fault ? '插件入口装载失败，已暂停此版本。'
            : known?.blocked ? '插件缺少已启用的依赖 ' + known.blocked + '。'
              : '此插件当前未启用或没有设置页面。'}</SettingsBody>
  </>;
  return <PluginPage key={pluginId + entry.bundle.version} entry={entry} />;
}
