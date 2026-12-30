/*
 * Settings use the host route for public navigation. Credentials, recovery codes
 * and drafts live only in the current surface and expire together.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FingerprintRegular, LockClosedRegular, SettingsRegular } from '@fluentui/react-icons';
import { Spinner } from '@fluentui/react-components';
import { createRoot } from 'react-dom/client';
import type { SurfaceContext, SurfaceInit } from '@closechat/plugin-sdk';
import { defaultRule, errorLabels, passkeyActions, type ForwardPolicy, type Rule, type Timing, type VeilResult } from '../../src/protocol.ts';
import { Actions, ActionRow, Button, Choice, Code, Field, Group, Hint, Input, Password, PluginRoot, Row, Switch } from '@closechat/plugin-sdk/ui';

const host = window.closechat;

function errorText(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code && errorLabels[code]) return errorLabels[code];
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return '通行密钥验证已取消或未完成';
  if (code === 'passkey_unsupported') return '此浏览器或连接不支持通行密钥';
  return '操作未完成，请稍后重试';
}

type Status = Pick<VeilResult, 'configured' | 'restricted' | 'passkeys' | 'recoveryAvailable'>;
type Scan = Pick<VeilResult, 'cursor' | 'scanned' | 'locked'>;
type Work = 'unlock' | 'device' | 'setup' | 'password' | 'recover' | 'reissue' | 'save' | 'scan' | 'register' | 'remove';
const labels: Record<Work,string> = {
  device: '启用限制', setup: '设置口令', password: '更换口令', recover: '重置口令', reissue: '生成新恢复码',
  unlock: '解锁设置', save: '保存规则', scan: '开始扫描', register: '添加通行密钥', remove: '移除通行密钥',
};

function Settings() {
  const [context, setContext] = useState<SurfaceContext>();
  const [access, setAccess] = useState<VeilResult>();
  const [status, setStatus] = useState<Status>();
  const [savingChat, setSavingChat] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reload, retry] = useState(0);
  const [session, reset] = useState(0);
  const [scan, setScan] = useState<Scan>();
  const [code, setCode] = useState('');
  const [keyId, selectKey] = useState('');
  const isPublic = context?.local.publicComputer === true || status?.restricted === true;
  const page = context?.page;
  const scope = context?.scope ?? null;
  const chat = context?.conversations.find(item => item.id === scope);
  const keys = status?.passkeys ?? [];
  const current = useRef(0);

  const clear = useCallback(() => {
    current.current++;
    setCode('');
    reset(value => value + 1);
  }, []);

  const forget = useCallback(() => {
    clear();
    setAccess(undefined);
    setScan(undefined);
    selectKey('');
  }, [clear]);
  const lock = useCallback(() => {
    forget();
    void host.settings.lock().catch(() => {});
  }, [forget]);
  const unlocked = Boolean(access);
  const canRecover = Boolean(status?.configured && status.recoveryAvailable && !code && page !== 'recover');
  useEffect(() => {
    const stop = host.menu.onAction(id => {
      if (id === 'lock' && unlocked) {
        lock();
        void host.log('manualLock').catch(()=>{});
      }
      if (id === 'recover' && canRecover) {
        lock();
        go('recover', scope);
      }
    });
    const items = [];
    if (unlocked) items.push({id:'lock', label:'立即上锁'});
    if (canRecover) items.push({id:'recover', label:'用恢复码重置口令'});
    void host.menu.set(items).catch(() => { if (unlocked) lock(); });
    return () => { stop(); };
  }, [unlocked, canRecover, scope, lock]);
  useEffect(() => {
    const unsubscribe = host.settings.onLock(forget);
    return () => { unsubscribe(); };
  }, [forget]);

  useEffect(() => {
    let live = true;
    let unsubscribe: () => boolean = () => false;
    void host.ready.then(value => {
      if (!live) return;
      const init = value as SurfaceInit;
      setContext(init.context);
      unsubscribe = host.onContext(setContext);
    });
    return () => { live = false; unsubscribe(); current.current++; };
  }, []);

  // The credential prompt and one-time result share the route, not the list's
  // reading position. Report a change of screen even if its height is unchanged.
  const transient = failed || !status || !context || !!code || (status.configured && !unlocked && page !== 'recover');
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      host.resize(Math.ceil(document.body.getBoundingClientRect().height), { transient });
    });
    observer.observe(document.body);
    return () => observer.disconnect();
  }, [transient]);

  useEffect(() => {
    let live = true;
    setFailed(false);
    void host.command('status', {}).then(value => {
      if(!live)return;
      setStatus(value as Status);
      void host.log('settingsReady').catch(()=>{});
    }, () => {
      if(!live)return;
      setFailed(true);
      void host.log('settingsUnavailable').catch(()=>{});
    });
    return () => { live = false; };
  }, [reload]);

  useLayoutEffect(() => {
    current.current++;
    setCode('');
    setScan(undefined);
    if (page !== 'keys' && page !== 'remove') selectKey('');
  }, [page, scope, isPublic]);

  useEffect(() => {
    const hide = () => { if (document.hidden) lock(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', lock);
    const unsubscribe = isPublic ? host.settings.onWindowBlur(lock) : undefined;
    const timer = code ? window.setTimeout(clear, 60_000) : undefined;
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', lock);
      unsubscribe?.();
      window.clearTimeout(timer);
    };
  }, [isPublic, code]);

  function go(next: string | null, conversation: string | null = null) {
    clear();
    void host.openPage(next, conversation).catch(() => host.toast('error', '无法打开页面，请重新选择会话'));
  }
  function back() {
    clear();
    void host.back().catch(() => host.toast('error', '无法返回，请使用页面导航'));
  }
  async function changeChat(change: {preferences:{motion:boolean}} | {forwardPolicy:ForwardPolicy}) {
    if (!access?.rules || savingChat) return;
    const ticket = current.current;
    setSavingChat(true);
    try {
      const result = await host.settings.run<VeilResult>('configure', {revision: access.revision, rules: access.rules, ...change});
      if (ticket === current.current) {
        setAccess(previous => previous && { ...previous, ...result });
        setScan(undefined);
      }
    } catch {
      if (ticket === current.current) void host.toast('error', '无法保存聊天设置，请重新进入设置后重试');
    } finally { setSavingChat(false); }
  }
  async function choose() {
    try {
      const id = await host.pickConversation();
      if (id) go(null, id);
    } catch { void host.toast('error', '无法选择会话'); }
  }
  function finish(result: VeilResult, work: Work) {
    clear();
    setStatus(previous => ({ restricted: result.restricted ?? previous?.restricted, configured: result.configured, passkeys: result.passkeys ?? previous?.passkeys,
      recoveryAvailable: result.recoveryAvailable ?? previous?.recoveryAvailable }));
    if (work === 'unlock') { setAccess(result); return; }
    if (work === 'recover' || work === 'password') setAccess(undefined);
    else if (result.revision !== undefined) setAccess(previous => previous ? {
      ...previous, revision:result.revision, rules:result.rules ?? previous.rules, timing:result.timing ?? previous.timing,
    } : undefined);
    if (result.recoveryCode) setCode(result.recoveryCode);
    else if (work === 'scan') setScan(previous => ({ cursor: result.cursor,
      scanned: (previous?.scanned ?? 0) + (result.scanned ?? 0), locked: (previous?.locked ?? 0) + (result.locked ?? 0) }));
    else if (work === 'device') {
      void host.toast('success', result.restricted ? '已限制本设备' : '已解除本设备限制');
      back();
    }
    else if (work === 'save') { void host.toast('success', '规则已保存'); back(); }
    else {
      void host.toast('success', work === 'register' ? '通行密钥已登记' : '通行密钥已移除');
      back();
    }
  }

  if (failed) return <Group title="无法读取设置"><Actions><Button onClick={() => retry(n => n + 1)}>重试</Button></Actions></Group>;
  if (!status || !context) return <div className="waiting"><Spinner size="medium" aria-label="正在加载" /></div>;
  const task: Work | undefined = !status.configured ? 'setup'
    : page === 'recover' ? 'recover' : !access ? 'unlock'
    : page === 'device' || page === 'register' || page === 'remove' ? page : page === 'rules' ? 'save' : page === 'password' || page === 'reissue' || page === 'scan' ? page : undefined;
  const local = <Group title="此浏览器" rows>
    <Row title="公用电脑模式" hint={isPublic ? '不使用通行密钥，切换窗口时清空临时内容。' : '仅影响此浏览器的所有标签页。'}>
      <Switch aria-label="此浏览器使用公用电脑模式" disabled={status.restricted === true} checked={isPublic} onChange={e => {
        clear();
        void host.local.set('publicComputer', e.target.checked).catch(() => host.toast('error', '无法保存设置'));
      }} />
    </Row>
    {status.configured && <ActionRow title="服务端设备限制" hint={status.restricted ? '已限制本设备的通行密钥' : '未限制'} onClick={() => go('device')} />}
  </Group>;
  const workflow = (work?: Work) => <Workflow key={JSON.stringify([session,page,scope,isPublic])} work={work}
    access={access} context={context} status={status} scan={scan} current={current} finish={finish} cancel={back} clear={clear}
    keyId={keyId} manageKey={id => { selectKey(id ?? ''); go(id ? 'remove' : 'register'); }} />;

  return <div className="stack" key={page ?? 'home'}>
    {code ? <Group title="恢复码">
      <Hint>请保存这份恢复码。离开页面或 60 秒后将无法再次查看。</Hint>
      <div className="recovery" data-plugin-recovery><Code>{code}</Code></div>
      <Actions>{!isPublic && <Button onClick={() => void host.copy(code).then(() => host.toast('success','已复制恢复码'),
        () => host.toast('error','无法写入剪贴板'))}>复制</Button>}
        <Button appearance="primary" onClick={page ? back : () => go(null, scope)}>已保存</Button></Actions>
    </Group> : !status.configured ? <>{workflow(task)}{local}</> :
      !access ? workflow(task) :
      scope && !chat ? <Group title="会话不可用"><Actions><Button onClick={back}>返回</Button></Actions></Group>
      : page === 'remove' && !keys.some(key => key.id === keyId) ?
        <Group title="请重新选择通行密钥"><Actions><Button onClick={() => go('keys')}>查看列表</Button></Actions></Group>
      : page === 'register' && (isPublic || !context.passkeysSupported) ? workflow()
      : task || page === 'keys' ? workflow(task)
      : page === 'locked' && context.conversationAccess === false ?
        <Group title="上锁消息列表"><Actions>
          <Button appearance="primary" onClick={()=>void host.permissions.request('client.conversations.v1')
            .catch(()=>host.toast('error','无法申请会话列表权限'))}>允许访问会话列表</Button>
        </Actions></Group>
      : page === 'locked' ? <LockedMessages key={scope??'all'} context={context} />
      : scope ? <><Group title={chat!.label} rows>
          <ActionRow title="本会话规则" onClick={() => go('rules', scope)} />
          <ActionRow title="扫描本会话" onClick={() => go('scan', scope)} />
          <ActionRow title="上锁消息列表" onClick={() => go('locked', scope)} />
        </Group>
        <Group title="消息锁" rows><ActionRow title="全局设置" onClick={() => go(null)} /></Group></>
      : <>
        <Group title="消息" rows><ActionRow title="上锁消息列表" onClick={() => go('locked')} /></Group>
        <Group title="自动上锁" rows>
          <ActionRow title="全局规则" hint="适用于所有会话" onClick={() => go('rules')} />
          <ActionRow title="指定会话" onClick={choose} />
          <ActionRow title="扫描历史消息" onClick={() => go('scan')} />
        </Group>
        <Group title="验证方式" rows>
          <ActionRow title="更换口令" onClick={() => go('password')} />
          <ActionRow title="通行密钥" hint={keys.length ? '已登记 ' + keys.length + ' 个' : '尚未登记'} onClick={() => go('keys')} />
        </Group>
        <Group title="恢复访问" rows>
          <ActionRow title={status.recoveryAvailable ? '重置恢复码' : '生成恢复码'} onClick={() => go('reissue')} />
        </Group>
        <Group title="聊天" rows>
          <Row title="逐条转发上锁消息" stack
            hint="转发前需验证。只影响你的副本，对方按自己的设置接收。合并转发时另选是否给整份记录上锁。">
            <Choice label="逐条转发上锁消息" value={access.forwardPolicy ?? 'always'} disabled={savingChat}
              options={[
                {value:'always',label:'我的副本继续上锁'},
                {value:'crossScopeOnly',label:'仅在原会话转发并上锁'},
                {value:'never',label:'确认后不沿用原锁'},
              ]} onChange={value => void changeChat({forwardPolicy:value as ForwardPolicy})} />
          </Row>
          <Row title="上锁与解锁动画">
            <Switch aria-label="上锁与解锁动画" checked={access.preferences?.motion !== false}
              disabled={savingChat} onChange={event => void changeChat({preferences:{motion:event.target.checked}})} />
          </Row>
        </Group>
        {local}
      </>}
  </div>;
}

// Only the current page holds previews. History holds cursors, never text or credentials.
function LockedMessages({context}:{context:SurfaceContext}) {
  const [scope,filter]=useState(context.scope);
  const [failed,setFailed]=useState(false);
  const [reload,retry]=useState(0);
  const [busy,setBusy]=useState(false);
  const name=context.conversations.find(item=>item.id===scope)?.label;
  useEffect(()=>{
    let live=true;
    setFailed(false);
    queueMicrotask(()=>{
      if(live)void host.settings.showCollection(scope).catch(()=>{if(live)setFailed(true);});
    });
    return ()=>{live=false;};
  },[scope,reload]);
  async function choose(){
    setBusy(true);
    try{
      const selected=await host.pickConversation();
      if(selected)filter(selected);
    }catch{void host.toast('error','无法选择会话');}
    finally{setBusy(false);}
  }
  return <>
    <Group title="筛选条件" rows>
      <Row title={<span className="summary">{scope?name??'指定会话':'全部会话'}</span>}>
        <div className="filterActions">
          <Button disabled={busy} onClick={()=>void choose()}>选择会话</Button>
          {scope&&<Button disabled={busy} onClick={()=>filter(null)}>全部会话</Button>}
        </div>
      </Row>
      {scope&&name&&<ActionRow title="本会话设置" onClick={()=>void host.openPage(null,scope)}/>}
      <ActionRow title="全局设置" onClick={()=>void host.openPage(null,null)}/>
    </Group>
    {failed&&<Actions><Button onClick={()=>retry(n=>n+1)}>重新加载</Button></Actions>}
  </>;
}

function Workflow({ work, access, context, status, current, scan, finish, cancel, clear, keyId, manageKey }: {
  keyId: string; manageKey: (id?:string) => void;
  access?: VeilResult | undefined; work?: Work; context: SurfaceContext; status: Status; current: { current: number }; scan?: Scan;
  finish: (result: VeilResult, action: Work) => void; cancel: () => void; clear: () => void;
}) {
  const action = work;
  const [secret, password] = useState('');
  const [next, change] = useState('');
  const [repeat, confirm] = useState('');
  const [recovery, recover] = useState('');
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState('');
  const [rules, setRules] = useState<Rule[]>(() => access?.rules?.filter(rule => rule.conversation === context.scope) ?? []);
  const scope = context.scope;
  const timingKey=scope?.toLowerCase()??'all';
  const [when,setWhen]=useState<Timing[string]|'inherit'>(access?.timing?.[timingKey]??(scope?'inherit':'now'));
  const title = context.conversations.find(item => item.id === scope)?.label ?? '全部会话';
  const keys = status.passkeys ?? [];
  const editing = action === 'save';
  const creates = action === 'setup' || action === 'recover' || action === 'password';
  const needsSecret = action === 'unlock';
  const canSubmit = !busy && (!needsSecret || secret.length >= 10)
    && (!creates || (next.trim().length > 0 && next.length >= 10 && next === repeat && next !== secret))
    && (action !== 'recover' || /^[a-f0-9]{32}$/.test(recovery));
  const isPublic = context.local.publicComputer || status.restricted;
  const editor = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!matchMedia('(pointer: coarse)').matches) editor.current?.querySelector('input')?.focus({ preventScroll: true });
  }, [action]);
  useEffect(() => {
    if (!secret && !next && !repeat && !recovery && !editing) return;
    const timer = window.setTimeout(clear, 60_000);
    return () => window.clearTimeout(timer);
  }, [secret, next, repeat, recovery, editing, rules]);

  const {passkey:canUseKey, passkeySetup} = passkeyActions(keys,
    !needsSecret || !!isPublic || !context.passkeysSupported);
  async function submit(withKey=false) {
    if (!action || busy || (withKey ? !canUseKey : !canSubmit)) return;
    const ticket = ++current.current;
    const live = () => current.current === ticket && !document.hidden;
    const call = host.settings.run<VeilResult>;
    setBusy(true); setInvalid('');
    try {
      let result: VeilResult;
      switch (action) {
        case 'unlock': {
          if(withKey)password('');
          result=withKey?await host.settings.unlockPasskey<VeilResult>():await host.settings.unlock<VeilResult>(secret);
          if(!live())await host.settings.lock();
          break;
        }
        case 'setup': result = await host.command('setup', {secret:next}) as VeilResult; break;
        case 'recover': result = await host.command('recover', {recovery,secret:next}) as VeilResult; break;
        case 'password': result = await call('rotate', {next}); break;
        case 'reissue': result = await call('newRecovery'); break;
        case 'register': {
          if (isPublic || await host.local.get('publicComputer')) throw Error('access_passkey');
          const start = await call('passkeyRegisterStart');
          if (!live()) return;
          if (!start.passkeyRegistration) throw Error('plugin_response');
          const credential = await host.passkey.create(start.passkeyRegistration);
          if (!live() || await host.local.get('publicComputer')) return;
          result = await call('passkeyRegisterFinish', {credential});
          break;
        }
        case 'device': result = await call('devicePolicy', {restricted:!status.restricted}); break;
        case 'remove': result = await call('passkeyRemove', {id:keyId}); break;
        case 'scan': result = await call('scan', {scope:scope ?? 'all',cursor:scan?.cursor}); break;
        case 'save': {
          if (!access?.rules || access.revision === undefined) throw Error('plugin_expired');
          const merged = [...access.rules.filter(rule => rule.conversation !== scope), ...rules];
          const timing={...access.timing};
          if(when==='inherit')delete timing[timingKey];else timing[timingKey]=when;
          result = await call('configure', {rules:merged,revision:access.revision,timing});
          result.timing=timing;
          result.rules = merged;
          break;
        }
      }
      if (live()) finish(result,action);
    } catch (error) {
      if (!live()) {
        if (!document.hidden && error instanceof Error && ['plugin_expired','plugin_stale','rate_limited','access_passkey'].includes(error.message))
          await host.toast('error', errorText(error));
        return;
      }
      password('');
      if(withKey){setInvalid(errorText(error));return;}
      if (action === 'register' && error instanceof Error && error.message === 'passkey_origin') {
        setInvalid(context.passkeyAddress?.issue === 'loopback' ? '浏览器不接受此 IP，请切换到 localhost。'
          : context.passkeyAddress?.issue === 'ip' ? '浏览器不接受此 IP，请使用 HTTPS 域名。' : '浏览器拒绝了本站的登记请求，请检查域名和权限。');
        return;
      }
      if (error instanceof Error && error.message === 'access_denied') setInvalid(action === 'recover' ? '恢复码不正确' : '口令不正确');
      else {
        if (error instanceof Error && error.message === 'plugin_stale') cancel();
        await host.toast('error', errorText(error));
      }
    } finally { if (live()) setBusy(false); }
  }

  const address = context.passkeyAddress;
  if (!action) return <Group title="已登记的通行密钥" rows>
    {keys.length ? keys.map((key,index) => <Row key={key.id} title={'通行密钥 ' + (index + 1)}
      hint={'登记于 ' + new Date(key.createdAt).toLocaleString() + (key.currentSite===false?'（其他站点）':key.currentDevice === undefined ? '' : key.currentDevice ? '（本设备）' : '（其他设备）')}>
      <Button onClick={() => manageKey(key.id)}>移除</Button>
    </Row>) : <Row title="尚未登记通行密钥" />}
    {isPublic ? <Row title="公用电脑模式下不登记也不使用通行密钥" /> :
      !context.passkeysSupported ? <Row title="当前环境不支持通行密钥"
        hint={address?.issue === 'insecure' ? '浏览器未提供安全上下文，请通过 HTTPS 访问。' : '请检查浏览器的通行密钥支持。'} /> :
      <ActionRow title="添加通行密钥" disabled={keys.length >= 16} onClick={() => manageKey()} />}
  </Group>;

  if (editing) {
    const remaining = 32 - (access?.rules?.filter(rule => rule.conversation !== scope).length ?? 0) - rules.length;
    const senders = [{value:'all',label:'所有人'},{value:'self',label:'自己'},{value:'peer',label:'对方'},
      ...context.conversations.filter(item => !scope || item.id === scope).map(item => ({value:item.peerId,label:item.label}))];
    return <>
      <Group title={title} rows>
        <Row title="上锁时机" hint="仅影响当前打开的会话中新命中的消息。离开或隐藏页面立即上锁，公用设备始终立即上锁。">
          <Choice label="上锁时机" value={when} options={[
            ...(scope?[{value:'inherit',label:'跟随全局'}]:[]),
            {value:'now',label:'立即'},{value:'leave',label:'离开会话时'},
            {value:'60',label:'闲置 1 分钟'},{value:'300',label:'闲置 5 分钟'},{value:'900',label:'闲置 15 分钟'},
          ]} onChange={value=>setWhen(value as typeof when)}/>
        </Row>
        <Row title="自动上锁" hint="任一规则命中新消息时生效。模糊匹配允许字符之间有间隔。">
          <Button disabled={!remaining} onClick={() => setRules([...rules,{...defaultRule,conversation:scope}])}>新增规则</Button>
        </Row>
      </Group>
      {rules.map((rule,index) => {
        const patch = (values:Partial<Rule>) => setRules(items => items.map((item,i) => i === index ? {...item,...values} : item));
        const options = senders.some(item => item.value === rule.sender) ? senders :
          [...senders,{value:rule.sender,label:context.conversations.find(item => item.peerId === rule.sender)?.label ?? '指定账号'}];
        return <Group title={'规则 ' + (index + 1)} key={index} rows>
          <Row title="消息类型"><Choice label="消息类型" value={rule.kind ?? 'keyword'} options={[
            {value:'keyword',label:'包含关键词'},{value:'attachment',label:'图片和附件'},
            {value:'record',label:'合并聊天记录'},{value:'any',label:'所有消息'}]}
            onChange={value=>patch({kind:value==='keyword'?undefined:value as Rule['kind'],keyword:''})}/></Row>
          {!rule.kind && <><Row title="关键词"><Input aria-label="关键词" maxLength={64} value={rule.keyword} onChange={e => patch({keyword:e.target.value})} /></Row>
          <Row title="匹配方式"><Choice label="匹配方式" value={rule.match} options={[{value:'exact',label:'精确'},{value:'fuzzy',label:'模糊'}]}
            onChange={value => patch({match:value === 'exact' ? 'exact' : 'fuzzy'})} /></Row></>}
          <Row title="发送人"><Choice label="发送人" value={rule.sender} options={options} onChange={sender => patch({sender})} /></Row>
          <Row title="删除此规则"><Button onClick={() => setRules(rules.filter((_,i) => i !== index))}>删除</Button></Row>
        </Group>;
      })}
      <Actions><Button disabled={busy} onClick={cancel}>取消</Button><Button appearance="primary"
        disabled={busy || rules.some(rule => !rule.kind && !rule.keyword.trim())} onClick={() => void submit()}>保存规则</Button></Actions>
    </>;
  }

  if (action === 'register') {
    const local = address?.issue === 'loopback';
    return <div className="credential">
      <h2>{local ? '在 localhost 登记' : '添加通行密钥'}</h2>
      {invalid ? <div role="alert"><Hint>{invalid}</Hint></div>
        : local ? <Hint>切换后需重新登录。</Hint> : null}
      <div className="credentialActions">
        <Button disabled={busy} onClick={cancel}>取消</Button>
        {local ? <Button appearance="primary" disabled={busy} onClick={() => {
          void host.passkey.openLocal().catch(() => setInvalid('请打开 ' + address.localOrigin + ' 重新登录。'));
        }}>打开 localhost</Button> : <Button appearance="primary" disabled={!canSubmit}
          onClick={() => void submit()}>{busy ? '验证中…' : '登记'}</Button>}
      </div>
      {local && !invalid && <Button appearance="subtle" disabled={!canSubmit}
        onClick={() => void submit()}>在当前地址尝试</Button>}
    </div>;
  }
  const description = action === 'scan' ? title + '，每次最多检查 1000 条未上锁消息。'
    : action === 'unlock' ? (scope ? title : '') : action === 'remove' ? '移除通行密钥 ' + (1 + keys.findIndex(key => key.id === keyId))
    : action === 'device' ? status.restricted ? '允许此登录设备重新登记和使用通行密钥。已移除的密钥不会恢复。'
      : '禁止此登录设备登记和使用通行密钥，并移除能确认由此设备登记的密钥。旧版登记的密钥请单独移除。'
    : action === 'recover' ? '将撤销所有已登记的通行密钥，并更换恢复码。'
    : action === 'reissue' || action === 'password' ? '操作成功后，旧恢复码立即失效。' : '';
  const label = action === 'device' && status.restricted ? '解除限制' : action === 'scan' && scan?.cursor ? '继续扫描' : labels[action];
  return <form ref={editor} className="stack" onSubmit={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing) {
        event.preventDefault();
        void submit();
      }
    }}>
    {scan && <Group title={scan.cursor ? '扫描进度' : '扫描完成'} rows>
      <Row title={'已检查 ' + scan.scanned + ' 条'} hint={'已上锁 ' + scan.locked + ' 条'} />
    </Group>}
    {!scan || scan.cursor ? <div className="credential">
      {(needsSecret || creates) && <span className="emblem" aria-hidden="true"><LockClosedRegular /></span>}
      <h2>{action === 'setup' ? '设置独立口令' : action === 'unlock' ? '消息锁' : label}</h2>
      {description && <Hint>{description}</Hint>}
      {action === 'recover' && <Field label="恢复码" error={invalid}><Password autoComplete="off" maxLength={32} value={recovery}
        onChange={e => {recover(e.target.value.trim()); setInvalid('');}} /></Field>}
      {needsSecret && <Field label="当前口令" error={invalid}><Password autoComplete="off" maxLength={128} value={secret}
        onChange={e => {password(e.target.value); setInvalid('');}} /></Field>}
      {creates && <>
        <Field label="新口令" hint="10 至 128 个字符，请与登录密码区分。" error={next && next === secret ? '请使用不同的新口令' : ''}>
          <Password autoComplete="new-password" maxLength={128} value={next} onChange={e => change(e.target.value)} /></Field>
        <Field label="再次输入新口令" error={repeat && repeat !== next ? '两次口令不一致' : ''}>
          <Password autoComplete="new-password" maxLength={128} value={repeat} onChange={e => confirm(e.target.value)} /></Field>
      </>}
      <div className="credentialActions">
        {action !== 'setup' && <Button type="button" disabled={busy} onClick={cancel}>取消</Button>}
        <Button type="button" onClick={() => void submit()} appearance="primary" disabled={!canSubmit}>{busy ? '处理中…' : label}</Button>
      </div>
      {(canUseKey || (passkeySetup && context.page !== 'register')) && <div className="alternateAuth">
        {canUseKey && <Button type="button" appearance="subtle" icon={<FingerprintRegular/>}
          disabled={busy} onClick={() => void submit(true)}>使用通行密钥</Button>}
        {passkeySetup && context.page !== 'register' && <Button type="button" appearance="subtle"
          icon={<SettingsRegular/>} disabled={busy} onClick={() => manageKey()}>{passkeySetup.label}</Button>}
      </div>}
    </div> : <Actions><Button type="button" onClick={cancel}>完成</Button></Actions>}
  </form>;
}

const root = document.getElementById('root');
if (!root) throw Error('missing_root');
createRoot(root).render(<PluginRoot><Settings /></PluginRoot>);
