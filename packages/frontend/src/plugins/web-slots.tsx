/*
 * Each protection provider has an independent conversation scope. Guest
 * selection sees sequence numbers and guard identities only, never the text.
 */
import {createContext,useContext,useLayoutEffect,useState,useEffect,useRef,useMemo,type ReactNode} from 'react';
import {Button,DialogActions,DialogBody,DialogContent,DialogSurface,DialogTitle,Field,MenuItem,MenuList,
  MenuPopover,MenuTrigger,Text,makeStyles,tokens} from '@fluentui/react-components';
import {LockClosedRegular,LockOpenRegular,SettingsRegular,EyeRegular,FingerprintRegular} from '@fluentui/react-icons';
import {AppDialog,AppMenu} from '../surface-motion.tsx';
import {CredentialInput} from '../ui.tsx';
import {navigate,usePath} from '../router.tsx';
import {useAppToast} from '../feedback.tsx';
import {protectMessages} from '../secure-projection.ts';
import {useContribution,usePluginRuntime,type Entry} from './runtime.ts';
import {getPasskeyAssertion,passkeysSupported} from './passkeys.ts';
import {useExpiry,usePublicComputer,passkeyFailure} from '../plugin-web.tsx';
import type {ClientBindings} from '../../../plugin-loader/registry.ts';
import {selectProtectedRows} from '../../../plugin-loader/isolate.ts';
import type {TimelineMessage} from '../pages/chat-timeline.ts';
import type {VeilCommand} from '@closechat/shared/plugins';

const useStyles = makeStyles({
  stack:{ display:'grid',gap:'12px',minWidth:0 },
  row:{display:'flex',alignItems:'center',flexWrap:'wrap',gap:'8px'},
  muted:{color:tokens.colorNeutralForeground3},
  mark:{display:'inline-flex',verticalAlign:'middle',marginRight:'6px',fontSize:'16px'},
  revealed:{whiteSpace:'pre-wrap',overflowWrap:'anywhere',userSelect:'none'},
  code:{fontFamily:tokens.fontFamilyMonospace,fontSize:'16px',backgroundColor:tokens.colorNeutralBackground3,
    padding:'4px 8px',borderRadius:tokens.borderRadiusMedium,userSelect:'all',overflowWrap:'anywhere'},
});
type Protection = NonNullable<ClientBindings['protection']>;
const fallbackLabels = {lock:'上锁', reveal:'临时查看', release:'移除保护'} as const;
type Request = { action:keyof typeof fallbackLabels; seqs:number[] };
type Scope = { entry:Entry;  conversation:string; messages:TimelineMessage[]; protection:Protection; request:(r:Request)=>void;
  visible:Map<number,string>; close:()=>void };
const Scopes = createContext<Scope[]>([]);

type Props={conversation:string;messages:TimelineMessage[];children:ReactNode};
type Publish = (change:(scopes:Scope[])=>Scope[])=>void;
function Layer({entry,conversation,messages,publish}:Omit<Props,'children'> & {entry:Entry;publish:Publish}) {
  const {id:pluginId,name}=entry.bundle;
  const send=(command:VeilCommand)=>protectMessages(pluginId,command);
  const binding=usePluginRuntime(pluginId);
  const protection=binding?.protection;
  const active=Boolean(protection);
  const [publicComputer]=usePublicComputer(pluginId);
  const canUsePasskeys=passkeysSupported();
  const [pending,request]=useState<Request>();
  const [secret,setSecret]=useState('');
  const [busy,setBusy]=useState(false);
  const [passkeyCount,setPasskeyCount]=useState(0);
  const [visible,show]=useState(new Map<number,string>());
  const toast=useAppToast();
  const styles=useStyles();
  const epoch=useRef(0);
  const path=usePath();
  function close() {
    epoch.current++; show(new Map()); request(undefined); setSecret(''); setBusy(false); setPasskeyCount(0);
  }
  useExpiry(close,visible.size>0 || Boolean(pending),protection?.lifetimeMs ?? 60_000,publicComputer);
  useEffect(() => {
    close();
    return () => { epoch.current++; };
  },[active,path,conversation]);
  useEffect(()=>{
    if(!pending || pending.action==='lock' || publicComputer || !canUsePasskeys){setPasskeyCount(0);return;}
    let live=true;
    void send({action:'status'}).then(result=>{if(live)setPasskeyCount(result.passkeys?.length ?? 0);})
      .catch(()=>{if(live)setPasskeyCount(0);});
    return ()=>{live=false;};
  },[pending,publicComputer,canUsePasskeys]);
  async function confirm() {
    if (!pending || busy) return;
    const {action,seqs}=pending;
    const ticket=++epoch.current;
    setBusy(true);
    setSecret('');
    try {
      const result=await send(action==='lock' ? {action,conversation,seqs} : {action,conversation,seqs,secret});
      if (ticket!==epoch.current || document.hidden) return;
      close();
      if (action==='reveal') show(new Map(result.rows?.map(r=>[r.seq,r.text])));
      else {
        window.dispatchEvent(new CustomEvent('closechat:protection',{detail:{conversation,seqs,pluginId,locked:action==='lock'}}));
        toast.success(action==='lock' ? '消息已上锁' : '已移除保护');
      }
    } catch (error) {
      if (ticket===epoch.current) { setBusy(false); toast.error(name,error); }
    }
  }
  async function confirmPasskey() {
    if(!pending || pending.action==='lock' || busy)return;
    const {action,seqs}=pending;
    const ticket=++epoch.current;
    setBusy(true); setSecret('');
    try {
      const start=await send({action:'passkeyUnlockStart'});
      if(!start.passkeyAssertion)throw Error('plugin_response');
      const credential=await getPasskeyAssertion(start.passkeyAssertion);
      if(ticket!==epoch.current || document.hidden)return;
      const result=await send(action==='reveal'
        ? {action:'passkeyReveal',conversation,seqs,credential}
        : {action:'passkeyRelease',conversation,seqs,credential});
      if(ticket!==epoch.current || document.hidden)return;
      close();
      if(action==='reveal')show(new Map(result.rows?.map(r=>[r.seq,r.text])));
      else {
        window.dispatchEvent(new CustomEvent('closechat:protection',{detail:{conversation,seqs,pluginId,locked:false}}));
        toast.success('已移除保护');
      }
    } catch(error){
      if(ticket===epoch.current){setBusy(false);toast.notify('error',name,passkeyFailure(error));}
    }
  }
  const labels=protection?.labels ?? fallbackLabels;
  const privacy=protection?.description ?? '';
  useLayoutEffect(()=>{
    if(!protection)return;
    const scope={entry,conversation,messages,protection,request,visible,close};
    publish(current=>[...current,scope]);
    return ()=>publish(current=>current.filter(item=>item!==scope));
  },[entry,conversation,messages,protection,visible,publish]);
  return <AppDialog open={Boolean(active && pending)} onOpenChange={(_,d)=>{if (!d.open) close();}}>
      <DialogSurface><DialogBody>
        <DialogTitle>{pending ? labels[pending.action]+'，'+pending.seqs.length+' 条消息' : name}</DialogTitle>
        <DialogContent><div className={styles.stack}>
          <Text>{pending?.action==='lock' ? '仅对自己的账号生效，所有设备都将隐藏这些消息。首次使用请先设置独立口令。' :
            pending?.action==='release' ? '这些消息将恢复常规显示，可在所有设备上搜索和查看。' : privacy}</Text>
          {pending?.action!=='lock' && <Field label={name+'口令'}><CredentialInput value={secret} autoComplete="off" maxLength={128}
            onChange={(_,d)=>setSecret(d.value)} onKeyDown={e=>{if (e.key==='Enter' && secret.length>=10) void confirm();}} /></Field>}
          {pending && pending.action!=='lock' && publicComputer && <Text className={styles.muted}>公用电脑模式：当前浏览器不使用通行密钥，切换窗口会清除临时明文。</Text>}
          {pending && pending.action!=='lock' && !publicComputer && canUsePasskeys && passkeyCount>0 &&
            <div><Button icon={<FingerprintRegular/>} disabled={busy} onClick={()=>void confirmPasskey()}>
              {pending.action==='reveal'?'用通行密钥查看':'用通行密钥移除保护'}</Button></div>}
          <Button appearance="transparent" icon={<SettingsRegular/>} onClick={()=>navigate('/settings/plugins/'+pluginId+'?conversation='+conversation)}>口令与规则</Button>
        </div></DialogContent>
        <DialogActions><Button onClick={close}>取消</Button>
          <Button appearance="primary" disabled={busy || !pending || (pending.action!=='lock' && secret.length<10)} onClick={()=>void confirm()}>
            {pending ? labels[pending.action] : '确认'}</Button></DialogActions>
      </DialogBody></DialogSurface>
    </AppDialog>;
}

export function MessageTextSlot({seq,protectedBy}:{seq:number;protectedBy?:string|undefined}) {
  const ctx=useContext(Scopes).find(c=>c.entry.bundle.id===protectedBy);
  const styles=useStyles();
  const text=ctx?.visible.get(seq);
  return <span className={styles.revealed}>
    <span className={styles.mark} aria-label={text===undefined ? '已上锁' : '临时解锁'}>
      {text===undefined ? <LockClosedRegular/> : <LockOpenRegular/>}
    </span>{text ?? '消息已上锁'}
  </span>;
}
function MessageMenu({message,ctx}:{message:TimelineMessage;ctx:Scope}) {
  const {name,id}=ctx.entry.bundle;
  if(message.status!=='sent'||(message.protected_by&&message.protected_by!==id))return null;
  if (!ctx || message.system || message.is_recalled) return null;
  const seqs=[message.seq];
  return message.protected_by ? <>
    <MenuItem icon={<EyeRegular/>} onClick={()=>ctx.request({action:'reveal',seqs})}>{ctx.protection.labels.reveal}</MenuItem>
    <MenuItem icon={<LockOpenRegular/>} onClick={()=>ctx.request({action:'release',seqs})}>{ctx.protection.labels.release}</MenuItem>
  </> : <MenuItem icon={<LockClosedRegular/>} onClick={()=>ctx.request({action:'lock',seqs})}>{name+' · '+ctx.protection.labels.lock}</MenuItem>;
}
function Actions({ctx,selection}:{ctx:Scope;selection?:TimelineMessage[]|undefined}) {
  const {bundle}=ctx.entry;
  const rows=selection??ctx.messages;
  const facts=useMemo(()=>rows.filter(m=>m.status==='sent'&&!m.system&&!m.is_recalled)
    .map(m=>({seq:m.seq,...(m.protected_by?{protected_by:m.protected_by}:{})})),[rows]);
  const [result,setResult]=useState<{facts:typeof facts;locked:number[];other:number[]}>();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    let live=true;
    void selectProtectedRows(bundle,facts).then(value=>{if(live){setResult({facts,...value});setFailed(false);}})
      .catch(()=>{if(live)setFailed(true);});
    return ()=>{live=false;};
  },[bundle,facts]);
  const {locked,other}=result?.facts===facts?result:{locked:[],other:[]};
  if(failed)return <Button disabled title="插件选择失败">{bundle.name}</Button>;
  return <AppMenu>
    <MenuTrigger disableButtonEnhancement><Button appearance="subtle" aria-label={bundle.name} title={bundle.name}
      icon={ctx.visible.size ? <LockOpenRegular/> : <LockClosedRegular/>}/></MenuTrigger>
    <MenuPopover><MenuList>
      {ctx.visible.size>0 && <MenuItem icon={<LockClosedRegular/>} onClick={ctx.close}>立即重锁</MenuItem>}
      {selection && <MenuItem disabled={!other.length || other.length>100} icon={<LockClosedRegular/>}
        onClick={()=>ctx.request({action:'lock',seqs:other})}>上锁，{other.length}</MenuItem>}
      <MenuItem disabled={!locked.length} icon={<EyeRegular/>} onClick={()=>ctx.request({action:'reveal',seqs:locked.slice(-100)})}>
        {selection ? '查看所选' : '查看本页'}，{Math.min(100,locked.length)}</MenuItem>
      {selection && <MenuItem disabled={!locked.length || locked.length>100} icon={<LockOpenRegular/>}
        onClick={()=>ctx.request({action:'release',seqs:locked})}>移除保护，{locked.length}</MenuItem>}
      <MenuItem icon={<SettingsRegular/>} onClick={()=>navigate('/settings/plugins/'+bundle.id+'?conversation='+ctx.conversation)}>本会话规则与口令</MenuItem>
    </MenuList></MenuPopover>
  </AppMenu>;
}


export function ChatScopeSlot({children,...props}:Props){
  const entries=useContribution('message.badge');
  // Keep the composer mounted when a late catalog changes the number of providers.
  const [scopes,publish]=useState<Scope[]>([]);
  const ordered=entries.flatMap(entry=>scopes.filter(item=>item.entry===entry));
  return <Scopes.Provider value={ordered}>
    {children}
    {entries.map(entry=><Layer key={entry.bundle.id+entry.bundle.version+props.conversation} entry={entry} {...props} publish={publish}/>)}
  </Scopes.Provider>;
}
export function ChatToolbarSlot(){
  return <>{useContext(Scopes).map(ctx=><Actions key={ctx.entry.bundle.id} ctx={ctx}/>)}</>;
}
export function SelectionToolbarSlot({selection}:{selection:TimelineMessage[]}){
  return <>{useContext(Scopes).map(ctx=><Actions key={ctx.entry.bundle.id} ctx={ctx} selection={selection}/>)}</>;
}
export function MessageMenuSlot({message}:{message:TimelineMessage}){
  return <>{useContext(Scopes).map(ctx=><MessageMenu key={ctx.entry.bundle.id} ctx={ctx} message={message}/>)}</>;
}
export function useHasPluginMessageMenu(){return useContext(Scopes).length>0;}
