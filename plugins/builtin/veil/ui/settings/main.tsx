import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Rule, SurfaceInit, VeilPasskeySummary, VeilResult } from '@closechat/plugin-sdk';
import { Actions, Button, Code, Confirm, Field, Group, Hint, Input, Panel, PluginRoot, Row, Select, Switch } from '@closechat/plugin-sdk/ui';

type ViewState = { configured?: boolean; revision?: number; recoveryAvailable?: boolean; recoveryCode?: string; rules?: Rule[]; passkeys?: VeilPasskeySummary[]; recovering?: boolean };
const host = window.closechat;
const errorLabels: Record<string, string> = {
  veil_denied: '口令不正确',
  veil_setup: '请先设置独立口令',
  veil_passkey: '当前无法使用通行密钥',
  veil_unavailable: '所选消息已不在可保护范围',
  plugin_stale: '设置已变化，请重新读取规则后再保存',
  plugin_conflict: '该操作与现有状态冲突',
  plugin_input: '请检查输入内容',
  plugin_invalid: '当前操作不可用',
  plugin_response: '插件返回了无法识别的结果',
  plugin_disabled: '插件当前已停用',
  plugin_storage_missing: '数据表尚未同步',
};

function errorText(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code && errorLabels[code]) return errorLabels[code];
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return '通行密钥验证已取消或未完成';
  if (code === 'passkey_unsupported') return '此浏览器或连接不支持通行密钥';
  return '操作未完成，请稍后重试';
}

function mergeState(current: ViewState, result: VeilResult, clearRecoveryCode: boolean): ViewState {
  return {
    ...current,
    ...(result.configured !== undefined ? { configured: result.configured } : {}),
    ...(result.revision !== undefined ? { revision: result.revision } : {}),
    ...(result.recoveryAvailable !== undefined ? { recoveryAvailable: result.recoveryAvailable } : {}),
    ...(result.recoveryCode !== undefined ? { recoveryCode: result.recoveryCode } : clearRecoveryCode ? { recoveryCode: undefined } : {}),
    ...(result.rules !== undefined ? { rules: result.rules } : {}),
    ...(result.passkeys !== undefined ? { passkeys: result.passkeys } : {}),
  };
}

function VeilSettings() {
  const [context, setContext] = useState<SurfaceInit['context'] | null>(null);
  const [state, setState] = useState<ViewState>({});
  const stateRef = useRef<ViewState>({});
  const [rules, setRules] = useState<Rule[]>([]);
  const [secret, setSecret] = useState('');
  const [nextSecret, setNextSecret] = useState('');
  const [recovery, setRecovery] = useState('');
  const [publicComputer, setPublicComputer] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmScan, setConfirmScan] = useState(false);
  const [scanScope, setScanScope] = useState('all');

  function updateState(result: VeilResult, clearRecoveryCode = true) {
    setState(previous => {
      const value = mergeState(previous, result, clearRecoveryCode);
      stateRef.current = value;
      return value;
    });
  }

  function clearSensitive() {
    setSecret(''); setNextSecret(''); setRecovery('');
    setState(previous => {
      const value = { ...previous, recovering: false, recoveryCode: undefined };
      stateRef.current = value;
      return value;
    });
  }

  function clearInputs(clearRecoveryCode: boolean) {
    setSecret(''); setNextSecret(''); setRecovery('');
    if (clearRecoveryCode) setState(previous => { const value = { ...previous, recoveryCode: undefined }; stateRef.current = value; return value; });
  }

  async function run(job: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try { await job(); }
    catch (error) { await host.toast('error', errorText(error)); }
    finally { setBusy(false); }
  }

  async function loadStatus() {
    setLoading(true); setLoadFailed(false); setInitialized(false); setLoadError('');
    try {
      const result = await host.command('status', {}) as VeilResult;
      const value: ViewState = { configured: result.configured, recoveryAvailable: result.recoveryAvailable, passkeys: result.passkeys };
      stateRef.current = value; setState(value); setRules([]); setInitialized(true);
    } catch (error) {
      console.error('veil status failed', error);
      setLoadError(error instanceof Error ? error.message : String(error));
      setLoadFailed(true);
    }
    finally { setLoading(false); }
  }

  useEffect(() => {
    let live = true;
    void (async () => {
      const init = await host.ready as SurfaceInit;
      if (!live) return;
      setContext(init.context);
      setPublicComputer(init.context.local.publicComputer === true);
      setScanScope(init.context.scope ?? 'all');
      await loadStatus();
    })();
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!(secret || nextSecret || recovery || state.recoveryCode)) return;
    const timer = window.setTimeout(clearSensitive, 60_000);
    return () => window.clearTimeout(timer);
  }, [secret, nextSecret, recovery, state.recoveryCode]);

  useEffect(() => {
    const hide = () => { if (document.hidden) clearSensitive(); };
    const pagehide = () => clearSensitive();
    const blur = () => { if (publicComputer) clearSensitive(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('blur', blur);
    return () => { document.removeEventListener('visibilitychange', hide); window.removeEventListener('pagehide', pagehide); window.removeEventListener('blur', blur); };
  }, [publicComputer]);

  useEffect(() => {
    const resize = () => { const height = Math.ceil(document.body.getBoundingClientRect().height); if (height > 0) host.resize(height); };
    resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(document.body);
    window.addEventListener('resize', resize);
    return () => { observer?.disconnect(); window.removeEventListener('resize', resize); };
  }, []);

  const conversations = context?.conversations ?? [];
  const scope = context?.scope ?? null;
  const passkeysSupported = context?.passkeysSupported ?? false;
  const configured = initialized && state.configured === true;
  const unconfigured = initialized && state.configured === false;
  const recovering = configured && state.recovering === true;
  const passkeys = state.passkeys ?? [];
  const conversationOptions = [{ value: '', label: '全部会话' }, ...conversations.map(item => ({ value: item.id, label: item.label }))];
  const senderOptions = [{ value: 'all', label: '所有人' }, { value: 'self', label: '自己' }, { value: 'peer', label: '对方' }, ...conversations.map(item => ({ value: item.peerId, label: item.label }))];

  async function setupSecret() {
    await run(async () => {
      const result = await host.command('setup', { secret }) as VeilResult;
      updateState(result, false);
      const loaded = await host.command('settings', { secret }) as VeilResult;
      updateState(loaded, false);
      if (loaded.rules) setRules(loaded.rules.map(rule => ({ ...rule })));
      clearInputs(false);
      await host.toast('success', '已生成口令与恢复码，请立即保存恢复码。');
    });
  }

  async function loadRules() {
    await run(async () => {
      const result = await host.command('settings', { secret }) as VeilResult;
      updateState(result, true);
      if (result.rules) setRules(result.rules.map(rule => ({ ...rule })));
      clearInputs(true);
      await host.toast('info', '已读取规则');
    });
  }

  async function saveRules() {
    await run(async () => {
      const payload = rules.map(rule => ({ keyword: rule.keyword.trim(), match: rule.match === 'fuzzy' ? 'fuzzy' : 'exact', sender: rule.sender || 'all', conversation: rule.conversation || null }));
      const result = await host.command('configure', { secret, rules: payload, revision: stateRef.current.revision ?? 0 }) as VeilResult;
      updateState(result, true);
      clearInputs(true);
      await host.toast('success', '规则已保存');
    });
  }

  async function rotateSecret() {
    await run(async () => {
      const result = await host.command('rotate', { secret, next: nextSecret }) as VeilResult;
      updateState(result, false);
      clearInputs(false);
      await host.toast('success', '口令与恢复码已更新，请保存新的恢复码。');
    });
  }

  async function resetRecovery() {
    await run(async () => {
      const result = await host.command('newRecovery', { secret }) as VeilResult;
      updateState(result, false);
      clearInputs(false);
      await host.toast('success', '已生成新的恢复码，请保存。');
    });
  }

  async function recoverSecret() {
    const newSecret = secret;
    await run(async () => {
      const result = await host.command('recover', { recovery, secret: newSecret }) as VeilResult;
      updateState(result, false);
      setState(previous => { const value = { ...previous, recovering: false }; stateRef.current = value; return value; });
      clearInputs(false);
      const loaded = await host.command('settings', { secret: newSecret }) as VeilResult;
      updateState(loaded, false);
      if (loaded.rules) setRules(loaded.rules.map(rule => ({ ...rule })));
      await host.toast('success', '口令已重置，请保存新的恢复码。');
    });
  }

  async function scanHistory(targetScope: string) {
    await run(async () => {
      const result = await host.command('scan', { secret, scope: targetScope }) as VeilResult;
      setConfirmScan(false);
      clearInputs(false);
      await host.toast('success', '已检查 ' + (result.scanned ?? 0) + ' 条，上锁 ' + (result.locked ?? 0) + ' 条' + (result.limited ? '；已达本次上限，可再次扫描' : ''));
    });
  }

  async function registerPasskey() {
    if (publicComputer) { await host.toast('error', '公用电脑模式下不登记通行密钥'); return; }
    if (secret.length < 10 || nextSecret.length > 0) { await host.toast('error', '请输入当前口令，并清空新口令'); return; }
    await run(async () => {
      const start = await host.command('passkeyRegisterStart', { secret }) as VeilResult;
      if (!start.passkeyRegistration) throw Error('plugin_response');
      const credential = await host.passkey.create(start.passkeyRegistration);
      const finish = await host.command('passkeyRegisterFinish', { credential }) as VeilResult;
      updateState(finish, true);
      clearInputs(true);
      await host.toast('success', '本机通行密钥已登记');
    });
  }

  async function removePasskey(id: string) {
    await run(async () => {
      const result = await host.command('passkeyRemove', { secret, id }) as VeilResult;
      updateState(result, true);
      clearInputs(true);
      await host.toast('success', '已移除通行密钥');
    });
  }

  async function togglePublicComputer(checked: boolean) {
    try {
      await host.local.set('publicComputer', checked);
      setPublicComputer(checked);
      if (checked) clearSensitive();
    } catch { await host.toast('error', '无法保存公用电脑模式'); }
  }

  if (loading || loadFailed) {
    return <div className="stack" data-veil-load={loadFailed ? 'failed' : 'loading'} data-veil-error={loadError}><Group title="消息锁"><Panel>
      {loadFailed ? <><Hint>无法读取账号设置，请检查连接后重试。</Hint><Actions><Button onClick={() => void loadStatus()}>重试</Button></Actions></> : <Hint>正在读取账号设置…</Hint>}
    </Panel></Group></div>;
  }

  return <div className="stack">
    <Group title="公用电脑模式" rows><Row title="此浏览器使用公用电脑模式"
      hint="启用后不登记通行密钥、不能复制恢复码，切换窗口或超时自动清除临时内容。该设置只保存在当前浏览器，并在所有标签页共享。">
      <Switch aria-label="此浏览器使用公用电脑模式" checked={publicComputer} disabled={busy} onChange={event => void togglePublicComputer(event.target.checked)} />
    </Row></Group>

    {unconfigured && !recovering ? <Group title="设置独立口令"><Panel>
      <Hint>10 至 128 个字符，请与登录密码区分。表单与恢复码会在一分钟后、切到后台或离开页面时清空。</Hint>
      <Field label="新口令"><Input type="password" autoComplete="new-password" maxLength={128} value={secret} onChange={event => setSecret(event.target.value)} /></Field>
      <Field label="再次输入新口令"><Input type="password" autoComplete="new-password" maxLength={128} value={nextSecret} onChange={event => setNextSecret(event.target.value)} /></Field>
      <Actions><Button appearance="primary" disabled={busy || secret.length < 10 || nextSecret !== secret} onClick={() => void setupSecret()}>设置口令</Button>
        <Button disabled={busy} onClick={() => clearInputs(true)}>清空</Button></Actions>
    </Panel></Group> : null}

    {recovering ? <Group title="用恢复码重置口令"><Panel>
      <Hint>请输入 32 位恢复码和 10 至 128 个字符的新口令。重置后旧口令与旧恢复码同时失效。</Hint>
      <Field label="恢复码"><Input type="text" autoComplete="off" spellCheck={false} maxLength={32} value={recovery} onChange={event => setRecovery(event.target.value.trim())} /></Field>
      <Field label="新口令"><Input type="password" autoComplete="new-password" maxLength={128} value={secret} onChange={event => setSecret(event.target.value)} /></Field>
      <Field label="再次输入新口令"><Input type="password" autoComplete="new-password" maxLength={128} value={nextSecret} onChange={event => setNextSecret(event.target.value)} /></Field>
      <Actions><Button appearance="primary" disabled={busy || recovery.length !== 32 || secret.length < 10 || nextSecret !== secret} onClick={() => void recoverSecret()}>重置口令</Button>
        <Button disabled={busy} onClick={() => { setState(previous => { const value = { ...previous, recovering: false }; stateRef.current = value; return value; }); clearInputs(true); }}>取消</Button></Actions>
    </Panel></Group> : null}

    {configured && !recovering ? <><Group title="验证口令"><Panel>
      <Hint>验证口令只用于本插件的上锁与解锁，与登录密码分开。</Hint>
      <Field label="当前口令"><Input type="password" autoComplete="current-password" maxLength={128} value={secret} onChange={event => setSecret(event.target.value)} /></Field>
      <Field label="更换口令时填写新口令"><Input type="password" autoComplete="new-password" maxLength={128} value={nextSecret} onChange={event => setNextSecret(event.target.value)} /></Field>
      <Actions>
        <Button disabled={busy || secret.length < 10} onClick={() => void loadRules()}>读取规则</Button>
        <Button disabled={busy || secret.length < 10 || nextSecret.length < 10 || secret === nextSecret} onClick={() => void rotateSecret()}>更换口令</Button>
        <Button disabled={busy || secret.length < 10} onClick={() => void resetRecovery()}>重置恢复码</Button>
      </Actions>
      <Actions>
        <Button disabled={busy} onClick={() => { setState(previous => { const value = { ...previous, recovering: true }; stateRef.current = value; return value; }); clearInputs(true); }}>用恢复码重置口令</Button>
        <Button disabled={busy} onClick={clearSensitive}>立即清空</Button>
      </Actions>
    </Panel></Group>

    {state.recoveryCode ? <Group title="恢复码"><Panel>
      <Hint>恢复码只显示一次，请立即保存；忘记口令时可用它重置。</Hint>
      <div className="cc-code-row"><span data-plugin-recovery><Code>{state.recoveryCode}</Code></span>
        {!publicComputer ? <Button disabled={busy} onClick={() => void (async () => { try { await host.copy(state.recoveryCode ?? ''); await host.toast('success', '恢复码已复制'); } catch { await host.toast('error', '无法写入剪贴板'); } })()}>复制</Button> : null}</div>
      {publicComputer ? <Hint>公用电脑模式下不提供复制恢复码操作。</Hint> : null}
    </Panel></Group> : null}

    <Group title={'通行密钥（' + passkeys.length + '）'}><Panel>
      <Hint>登记或移除前请在上方输入当前口令，仅在私人设备上登记。</Hint>
      {publicComputer ? <Hint>公用电脑模式下不登记也不使用通行密钥。</Hint>
        : !passkeysSupported ? <Hint>此浏览器不支持通行密钥，请使用独立口令。</Hint>
        : <><div className="passkey-list">
          {passkeys.length ? passkeys.map((key, index) => <div className="passkey-row" key={key.id}>
            <span>通行密钥 {index + 1}，登记于 {new Date(key.createdAt).toLocaleDateString()}</span>
            <Button appearance="subtle" disabled={busy || secret.length < 10 || nextSecret.length > 0} onClick={() => void removePasskey(key.id)}>移除</Button>
          </div>) : <Hint>尚未登记通行密钥。</Hint>}
        </div><Actions><Button disabled={busy || secret.length < 10 || nextSecret.length > 0} onClick={() => void registerPasskey()}>登记本机通行密钥</Button></Actions></>}
    </Panel></Group>

    {state.rules !== undefined ? <Group title={'自动上锁（' + rules.length + ' / 32）'}><Panel>
      <Hint>仅对新消息生效。精确匹配连续原文，模糊匹配允许字符间隔；任一规则命中即上锁。</Hint>
      <div>
        {rules.map((rule, index) => <div className="rule-grid" key={index}>
          <div className="rule-keyword"><Field label="关键词"><Input type="text" maxLength={64} placeholder="关键词" value={rule.keyword} disabled={busy} onChange={event => setRules(previous => previous.map((item, current) => current === index ? { ...item, keyword: event.target.value } : item))} /></Field></div>
          <Select label="匹配方式" value={rule.match} disabled={busy} options={[{ value: 'exact', label: '精确' }, { value: 'fuzzy', label: '模糊' }]} onChange={value => setRules(previous => previous.map((item, current) => current === index ? { ...item, match: value === 'fuzzy' ? 'fuzzy' : 'exact' } : item))} />
          <Select label="会话" value={rule.conversation ?? ''} disabled={busy} options={conversationOptions} onChange={value => setRules(previous => previous.map((item, current) => current === index ? { ...item, conversation: value || null } : item))} />
          <Select label="发送人" value={rule.sender} disabled={busy} options={senderOptions} onChange={value => setRules(previous => previous.map((item, current) => current === index ? { ...item, sender: value || 'all' } : item))} />
          <Button appearance="subtle" disabled={busy} onClick={() => setRules(previous => previous.filter((_item, current) => current !== index))}>删除</Button>
        </div>)}
      </div>
      <Actions><Button disabled={busy || rules.length >= 32} onClick={() => setRules(previous => [...previous, { keyword: '', match: 'exact', sender: 'all', conversation: scope ?? null }])}>新增规则</Button>
        <Button appearance="primary" disabled={busy || secret.length < 10 || rules.some(rule => !rule.keyword.trim())} onClick={() => void saveRules()}>保存规则</Button></Actions>
    </Panel></Group> : null}

    <Group title="历史消息"><Panel>
      <Hint>只检查最近 1000 条未保护消息；可以再次扫描，结果只影响你的账号。</Hint>
      <Select label="扫描范围" value={scanScope} disabled={busy} options={[{ value: 'all', label: '全部会话' }, ...(scope ? [{ value: scope, label: '当前会话' }] : [])]} onChange={setScanScope} />
      <Actions><Button disabled={busy || secret.length < 10} onClick={() => setConfirmScan(true)}>扫描历史消息</Button></Actions>
    </Panel>
    <Confirm open={confirmScan} title="扫描历史消息" confirmLabel="开始扫描" busy={busy}
      onCancel={() => setConfirmScan(false)} onConfirm={() => void scanHistory(scanScope)}>
      <Hint>按服务器当前保存的规则检查最近 1000 条未保护消息，命中后只为你自己的账号上锁。</Hint>
    </Confirm>
    </Group></> : null}
  </div>;
}

const root = document.getElementById('root');
if (!root) throw Error('missing_root');
createRoot(root).render(<PluginRoot><VeilSettings /></PluginRoot>);
