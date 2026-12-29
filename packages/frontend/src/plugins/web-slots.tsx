import { CoveredText } from '../pages/chat-images.tsx';
/** Each active contribution owns its interaction state. Host tickets stay inside this scope. */
import {createContext,useContext,useLayoutEffect,useState,useEffect,useRef,useMemo,type ReactNode} from 'react';
import {Button,Input,DialogActions,DialogBody,DialogContent,DialogSurface,DialogTitle,Field,MenuItem,MenuList,
  MenuPopover,MenuTrigger,Text,makeStyles} from '@fluentui/react-components';
import {SettingsRegular,FingerprintRegular} from '@fluentui/react-icons';
import {AppDialog,AppMenu,dialogAnchor,triggerCenter,type Anchor} from '../surface-motion.tsx';
import {CredentialInput} from '../ui.tsx';
import {navigate,useLivePath} from '../router.tsx';
import {ApiError} from '../api.ts';
import {useAppToast} from '../feedback.tsx';
import {protectMessages,runPluginCommand} from '../secure-projection.ts';
import {Feedback,Glyph,warmFeedback,useBubbleAppearance,type Effect} from './bubble.tsx';
import {clientBindings,useContribution,usePluginEntries,usePluginRuntime,trace,recordSuccess,type Entry} from './runtime.ts';
import {getPasskeyAssertion,passkeysSupported} from './passkeys.ts';
import {useExpiry,passkeyFailure} from '../plugin-web.tsx';
import {interact,selectProtectedRows} from '../../../plugin-loader/isolate.ts';
import type {TimelineMessage} from '../pages/chat-timeline.ts';
import { mediaSummaryLabel, projectReply, type MessageContent, type MessageReplyHeader } from '@closechat/shared/protocol';

import type {InteractionItem,Interactions,InteractionReply} from '@closechat/shared/plugins';
import {usePluginLocal} from './preferences.ts';
import {useActiveView} from './active-view.ts';
import {projectSelection} from '../../../plugin-loader/interaction.ts';

const useStyles = makeStyles({
  stack:{ display:'grid',gap:'12px',minWidth:0 },
  row:{display:'flex',alignItems:'center',flexWrap:'wrap',gap:'8px'},
});
type Dialog=Extract<InteractionReply,{kind:'dialog'}>;
type Pending={item:InteractionItem;rows:TimelineMessage[];opened:number;dialog:Dialog};
type Scope={conversation:string;whole:boolean;entry:Entry;ui:Interactions;run:(item:InteractionItem,rows:TimelineMessage[],target:HTMLElement)=>void;
  visible:Map<number,Temporary>};
type Temporary={content:MessageContent;ticket:string|undefined};
const MenuMessages=createContext<TimelineMessage[]>([]);
const Scopes = createContext<Scope[]>([]);

type Props={conversation:string;messages:TimelineMessage[];children:ReactNode};
type Publish = (change:(scopes:Scope[])=>Scope[])=>void;
function Layer({entry,conversation,messages,publish}:Omit<Props,'children'> & {entry:Entry;publish:Publish}) {
  const {id:pluginId,name}=entry.bundle;
  const {bundle}=entry;
  const send=(command:{action:string;[key:string]:unknown})=>protectMessages(pluginId,command);
  const binding=clientBindings(bundle);
  const ui=binding.interactions!;
  const effects=binding?.bubble?.feedback;
  const [motion,animate]=useState<{effect:Effect;key:number;waiting:boolean}>();
  const motionEnabled=useRef(false);
  function feedback(action:'marked'|'released'|'displayed'|'cleared',waiting=false) {
    const effect=effects?.[action];
    if(!effect||!motionEnabled.current||document.hidden)return false;
    const receipt='clip' in effect&&!!effect.acknowledge;
    if(!receipt&&matchMedia('(prefers-reduced-motion: reduce)').matches)return false;
    if(waiting&&!('clip' in effect))return false;
    animate({effect,key:performance.now(),waiting});
    return receipt;
  }
  const local=usePluginLocal(pluginId);
  const [displayBlur,setDisplayBlur]=useState(false);
  const restricted=!!local[bundle.client?.blurPreference??''];
  const [pending,request]=useState<Pending>();
  const [secret,setSecret]=useState('');
  const [busy,setBusy]=useState(false);
  const [manual,show]=useState(new Map<number,Temporary>());
  const toast=useAppToast();
  const styles=useStyles();
  const origin=useRef<Anchor|null>(null);
  const epoch=useRef(0);
  const path=useLivePath();
  const active=!!(entry.hasServer&&bundle.access?.activeView&&!restricted&&path.split('?')[0]==='/messages/'+conversation);
  let latest=0;
  if(active)for(let i=messages.length-1;i>=0;i--){
    if(messages[i]?.protected_by===pluginId){latest=messages[i]!.seq;break;}
  }
  const visit=useActiveView(pluginId,conversation,active,latest);
  const visible=useMemo(()=>active&&visit.rows.size?new Map([...visit.rows,...manual]):manual,[active,visit.rows,manual]);
  const grant=useRef<string>();
  const [windowTicket,setWindowTicket]=useState<string>();
  const excluded=useRef(new Set<number>());
  const deadline=useRef<number>();
  function revoke(ticket?:string,seq?:number) {
    if(ticket)void send({action:'closeDisplay',ticket,...(seq===undefined?{}:{seq})}).catch(()=>{ /* Server TTL is absolute. */ });
  }
  function dismiss() {
    epoch.current++; submit(false); request(undefined); setSecret(''); setBusy(false);
  }
  function clearDisplay(){
    revoke(grant.current); grant.current=undefined; deadline.current=undefined;
    setWindowTicket(undefined);excluded.current.clear();setDisplayBlur(false);
    show(current=>current.size?new Map():current);
  }
  function close() {clearDisplay();dismiss();}
  // Follow timeline membership, never its rendering frequency. Discard rows evicted
  // from the timeline. The same absolute lease covers every subsequent history page.
  const windowIds=windowTicket?messages.filter(row=>row.status==='sent'&&!row.system&&!row.is_recalled&&row.protected_by===pluginId)
    .map(row=>row.seq).join(','):'';
  useEffect(()=>{
    if(!windowTicket)return;
    let live=true;
    const ids=new Set(windowIds?windowIds.split(',').map(Number):[]);
    const missing=[...ids].filter(id=>!manual.has(id)&&!excluded.current.has(id));
    show(previous=>new Map([...previous].filter(([id])=>ids.has(id))));
    const valid=()=>live&&grant.current===windowTicket&&!document.hidden&&performance.now()<(deadline.current??0);
    const started=performance.now();
    void (async()=>{
      for(let offset=0;offset<missing.length&&valid();offset+=64){
        const seqs=missing.slice(offset,offset+64);
        const {display}=await send({action:'guardRead',conversation,ticket:windowTicket,seqs});
        if(!valid())return;
        if(!display||display.ticket!==windowTicket)throw Error('plugin_response');
        show(previous=>{
          if(grant.current!==windowTicket)return previous;
          const next=new Map(previous);
          for(const row of display.rows)if(seqs.includes(row.seq)&&!excluded.current.has(row.seq))
            next.set(row.seq,{content:row.content,ticket:windowTicket});
          return next;
        });
      }
    })().catch(error=>{
      if(!valid())return;
      clearDisplay();trace(bundle,'读取消息失败',started,'warning',error);
      toast.notify('error',name,'临时查看已结束，请重新验证');
    });
    return ()=>{live=false;};
  },[windowTicket,windowIds]);
  function conceal(seq?:number) {
    if(visit.rows.size)visit.conceal(seq);
    if(seq!==undefined && (windowTicket||visible.size>1)){
      if(windowTicket)excluded.current.add(seq);
      revoke(grant.current,seq);
      show(rows=>{const next=new Map(rows); next.delete(seq); return next;});
    }
    else close();
    if(visible.size){
      recordSuccess(bundle,'cleared');
      feedback('cleared');
    }
  }
  const mode=(action?:string)=>bundle.access?.operations.find(op=>op.name===action)?.kind;
  const [submitting,submit]=useState(false);
  const eventFor=(kind:ReturnType<typeof mode>)=>kind==='mark'?'marked':kind==='release'?'released':kind==='view'?'displayed':undefined;
  const upcoming=eventFor(mode(pending?.dialog.operation));
  useEffect(()=>{
    if(!motionEnabled.current||submitting)return;
    if(upcoming)return warmFeedback(bundle,effects?.[upcoming]);
    if(visible.size&&!motion)return warmFeedback(bundle,effects?.cleared);
  },[bundle,effects,upcoming,visible,motion,submitting]);
  useExpiry(()=>{
    if(busy && pending && ['mark','release'].includes(mode(pending.dialog.operation)!) && !document.hidden){
      clearDisplay();return;
    }
    // Late catalog invalidations may arrive after a successful commit. They
    // clear temporary content, but must not dismiss an outstanding receipt.
    if(!pending&&!busy&&!manual.size&&!windowTicket)return;
    animate(undefined);
    if(manual.size)feedback('cleared');
    close();
  },!!windowTicket || manual.size>0 || Boolean(pending) || busy,ui.lifetimeMs??60_000,restricted||displayBlur||!!pending?.dialog.blur,windowTicket||manual.size?deadline.current:undefined);
  useLayoutEffect(()=>{
    close();animate(undefined);
    return ()=>{epoch.current++;revoke(grant.current);grant.current=undefined;};
  },[bundle,path,conversation,restricted]);

  function report(error:unknown,item:InteractionItem,started:number) {
    trace(bundle,'交互 '+item.id+' · 未完成'+(error instanceof ApiError&&/^[a-z_]{1,48}$/.test(error.code)?' · '+error.code:''),started,'warning',error);
    const label=error instanceof Error ? ui.errors?.[error instanceof ApiError?error.code:error.message]:undefined;
    if(typeof label==='string')toast.notify('error',name,label);
    else toast.notify('error',name,passkeyFailure(error));
  }
  const settings=(scoped:boolean,page?:string)=>navigate((scoped?'/messages/'+conversation:'/settings')+'/plugins/'+pluginId+(page?'?page='+encodeURIComponent(page):''),{returnTo:path});
  const current=(ticket:number)=>epoch.current===ticket&&!document.hidden;
  async function run(item:InteractionItem,rows:TimelineMessage[],phase:'open'|'confirm'|'cancel'='open'){
    if(submitting)return;
    const ticket=++epoch.current;
    const started=performance.now();
    const value=secret;
    setSecret('');
    if(phase!=='cancel')setBusy(true);
    try{
      const context={conversation,rows:projectSelection(bundle,item,rows),local,
        scopedSettings:!!bundle.client?.slots.includes('settings.page')&&!!bundle.client.context?.includes('conversations'),
        passkeysSupported:!restricted&&passkeysSupported()};
      const status=phase==='open'&&ui.status&&(item.target==='owned'||(effects&&item.target==='normal'))?await send({action:ui.status}):undefined;
      if(!current(ticket))return;
      let reply=await interact(bundle,item,phase,{...context,status,...(phase==='confirm'?{value}:{})});
      if(!current(ticket)||phase==='cancel')return;
      if(reply.kind==='command'){
        const command=reply.name;
        if(!entry.hasServer||!entry.commands.some(c=>c.name===command))throw Error('plugin_invalid');
        const output=await runPluginCommand(pluginId,reply.name,reply.input??null);
        if(!current(ticket))return;
        reply=await interact(bundle,item,'result',{...context,output});
        if(!current(ticket))return;
      }
      request(undefined);
      trace(bundle,item.slot+' · '+item.id+' · '+reply.kind,started);
      switch(reply.kind){
        case 'dialog':
          motionEnabled.current=!!effects&&status?.preferences?.[effects.preference]!==false;
          request({item,rows,opened:performance.now(),dialog:reply});break;
        case 'notice':toast.success(name,reply.text);break;
        case 'settings':settings(reply.scoped,reply.page);break;
        case 'conceal':conceal(item.slot==='message.bubble'?rows[0]?.seq:undefined);break;
      }
    }catch(error){if(current(ticket)&&phase!=='cancel')report(error,item,started);}
    finally{if(current(ticket))setBusy(false);}
  }
  function cancel(){
    if(pending){
      trace(bundle,'交互 '+pending.item.id+' · 已取消，弹窗停留',pending.opened);
      void run(pending.item,pending.rows,'cancel');
    }
    dismiss();
  }
  async function confirm(withKey=false){
    if(!pending||busy)return;
    const started=performance.now();
    const {dialog,rows,item}=pending;
    if(!dialog.operation)return run(item,rows,'confirm');
    const ticket=++epoch.current;
    setBusy(true);setSecret('');
    try{
      const seqs=rows.map(row=>row.seq);
      const kind=mode(dialog.operation);
      let proof:Record<string,unknown>=kind==='mark'?{}:{secret};
      let action=dialog.operation;
      if(withKey){
        if(restricted||!dialog.key)throw Error('plugin_invalid');
        const start=await send({action:dialog.key.start,...(item.collection?{conversation,whole:true}:{})});
        if(!current(ticket))return;
        if(!start.passkeyAssertion)throw Error('plugin_response');
        proof={credential:await getPasskeyAssertion(start.passkeyAssertion)};
        if(!current(ticket))return;
        action=dialog.key.finish;
      }
      // Start only after the platform prompt. The clip is speculative, never the
      // authorization or its receipt. Keep the same mounted scene on commit.
      const event=eventFor(kind);
      const effect=event&&effects?.[event];
      const parallel=!!(event&&effect&&'clip' in effect&&motionEnabled.current&&
        (effect.acknowledge||!matchMedia('(prefers-reduced-motion: reduce)').matches));
      if(parallel){submit(true);feedback(event!,true);}
      const sent=performance.now();
      const result=await send({action,conversation,seqs,...proof,...(item.collection?{whole:true}:{}),...(kind==='view'?{display:true}:{})});
      if(!current(ticket))return revoke(result.display?.ticket);
      if(kind==='view'&&!result.display)throw Error('plugin_response');
      close();
      motionEnabled.current=!!effects && result.preferences?.[effects.preference]!==false;
      trace(bundle,'交互 '+item.id+' · '+(withKey?'系统验证 · ':'')+'完成',started);
      recordSuccess(bundle,item.id);
      if(parallel)animate(scene=>motionEnabled.current&&scene?{...scene,waiting:false}:undefined);
      if(result.display){
        const {rows,ticket,ttlMs}=result.display;
        deadline.current=sent+Math.min(ttlMs,ui.lifetimeMs??60_000);
        if(performance.now()>=deadline.current){revoke(ticket);animate(undefined);return;}
        if(item.collection)setWindowTicket(ticket);
        grant.current=ticket;setDisplayBlur(Boolean(dialog.blur));
        show(new Map(rows.map(r=>[r.seq,{content:r.content,ticket}])));
        if(!parallel)feedback('displayed');
      }else{
        window.dispatchEvent(new CustomEvent('closechat:protection',{detail:{conversation,seqs,pluginId,locked:result.marked}}));
        if(parallel ? motionEnabled.current&&effect&&'clip' in effect&&effect.acknowledge
          : feedback(result.marked?'marked':'released'))return;
      }
      if(dialog.success)toast.success(dialog.success);
    }catch(error){
      if(current(ticket)){
        animate(undefined);submit(false);setBusy(false);report(error,item,started);
      }
    }
  }
  const callback=useRef(run);
  useLayoutEffect(()=>{callback.current=run;});
  useLayoutEffect(()=>{
    const scope:Scope={conversation,whole:!!windowTicket,entry,ui,visible,run:(item,rows,target)=>{origin.current=triggerCenter(target);void callback.current(item,rows);}};
    publish(current=>[...current,scope]);
    return ()=>publish(current=>current.filter(item=>item!==scope));
  },[entry,ui,visible,publish,conversation,windowTicket]);
  // Only the shell survives dismissal. Never defer clearing input, credentials or rows.
  const leaving=useRef<Dialog>();
  useLayoutEffect(()=>{if(pending&&!submitting)leaving.current=pending.dialog;},[pending,submitting]);
  const dialog=pending?.dialog??leaving.current;
  const disabled=busy||!dialog||Boolean(dialog.operation&&dialog.field&&secret.length<10);
  return <>{motion && <Feedback waiting={motion.waiting} key={motion.key} effect={motion.effect} bundle={bundle} done={()=>animate(value=>value===motion?undefined:value)}/>}
    <AppDialog open={!!pending&&!submitting} onExited={()=>{if(!pending||submitting)leaving.current=undefined;}} onOpenChange={(_,d)=>{if(!d.open&&!submitting)cancel();}}>
      <DialogSurface ref={node=>dialogAnchor(node,origin.current)}><DialogBody>
        <DialogTitle>{dialog?.title??name}</DialogTitle>
        <DialogContent><div className={styles.stack}>
          <Text>{dialog?.hint}</Text>
          {dialog?.field && <Field label={dialog.field}>{dialog.operation?
            <CredentialInput value={secret} autoComplete="off" maxLength={128} onChange={(_,d)=>setSecret(d.value)}
              onKeyDown={e=>{if(e.key==='Enter'&&!disabled)void confirm();}}/>:
            <Input value={secret} maxLength={512} onChange={(_,d)=>setSecret(d.value)}/>}</Field>}
          {dialog?.key && !restricted && passkeysSupported() && <div><Button icon={<FingerprintRegular/>} disabled={busy}
            onClick={()=>void confirm(true)}>{dialog.key.label}</Button></div>}
          {dialog?.shortcut && <div><Button icon={<SettingsRegular/>} onClick={()=>settings(true,dialog.shortcutPage)}>{dialog.shortcut}</Button></div>}
        </div></DialogContent>
        <DialogActions><Button onClick={cancel}>取消</Button>
          <Button appearance="primary" disabled={disabled} onClick={()=>void confirm()}>{dialog?.confirm??'确认'}</Button>
        </DialogActions>
      </DialogBody></DialogSurface>
    </AppDialog></>;
}

function WithheldPreview({provider}: {provider:string}) {
  const binding = usePluginRuntime(provider);
  return <>{binding?.bubble?.masked?.placeholder || '预览不可用'}</>;
}

export function ReplyPreview({reply, showMedia = true}: {reply:MessageReplyHeader; showMedia?: boolean}) {
  if (reply.protected_by) return <WithheldPreview provider={reply.protected_by} />;
  const count = reply.image_count;
  const label = count && count > 1
    ? '[' + count + (reply.reply_media === 'sticker' ? ' 个动画表情' : reply.reply_media === 'mixed' ? ' 个附件' : ' 张图片') + ']'
    : mediaSummaryLabel(reply.reply_media);
  return <>{showMedia && label ? label + ' ' : ''}<CoveredText text={reply.quote_text} covers={reply.covers} /></>;
}
export function useTemporaryMessage(message:TimelineMessage|undefined) {
  const scopes=useContext(Scopes);
  if(message?.protected_by && !message.is_recalled)
    return scopes.find(s=>s.entry.hasServer && s.entry.bundle.id===message.protected_by)?.visible.get(message.seq);
}

export function useMessageBubble(message:TimelineMessage, interactive:boolean, readOnly=false) {
  const scopes=useContext(Scopes);
  const entries=useContribution('message.bubble');
  const owner=message.protected_by;
  const eligible=message.status==='sent' && !message.system && !message.is_recalled;
  // Authorized display works even for a provider with no bubble contribution.
  const granted=useTemporaryMessage(message);
  const temporary=eligible && !readOnly ? granted : undefined;
  const candidates=eligible ? entries.flatMap(entry=>{
    if(owner && (entry.bundle.id!==owner || !entry.hasServer))return [];
    const scope=scopes.find(s=>s.entry===entry);
    const bubble=clientBindings(entry.bundle).bubble;
    const style=owner ? temporary===undefined?bubble?.masked:bubble?.revealed
      : message.own?bubble?.outgoing:bubble?.incoming;
    if(!style)return [];
    const action=style.badge?.action;
    const item=scope?.ui.items.find(i=>i.slot==='message.bubble'&&i.id===action);
    const run=!interactive||!action||readOnly?undefined:action==='settings'?()=>navigate('/settings/plugins/'+entry.bundle.id)
      :scope&&item?(target:HTMLElement)=>scope.run(item,[message],target):undefined;
    return [{style,run,body:bubble?.masked?.placeholder}];
  }) : [];
  const first=candidates[0];
  // Keep one inline control. Appearance-only contributions do not suppress a later action.
  const badge=candidates.find(c=>c.run) ?? candidates.find(c=>c.style.badge);
  const appearance=useBubbleAppearance(first && {...first.style,badge:badge?.style.badge},badge?.run);
  return {...appearance,temporary,body:owner && !temporary ? first?.body ?? '' : undefined};
}

function MessageMenu({message,ctx}:{message:TimelineMessage;ctx:Scope}){
  if(message.status!=='sent'||message.system||message.is_recalled)return null;
  const owner=message.protected_by;
  if(owner&&owner!==ctx.entry.bundle.id)return null;
  return <>{ctx.ui.items.filter(i=>i.slot==='message.context'&&(owner?
    i.target==='owned'||i.target==='visible'&&ctx.visible.has(message.seq):i.target==='normal')).map(i=>
    <MenuItem key={i.id} icon={<Glyph name={i.icon}/>} onClick={event=>ctx.run(i,[message],event.currentTarget)}>{i.label}</MenuItem>)}</>;
}
function Actions({ctx,selection}:{ctx:Scope;selection?:TimelineMessage[]|undefined}) {
  const {bundle}=ctx.entry;
  const messages=useContext(MenuMessages);
  const rows=selection??messages;
  const [expanded,expand]=useState(false);
  const items=ctx.ui.items.filter(i=>i.slot===(selection?'selection.toolbar':'chat.toolbar'));
  const needsSelection=items.some(i=>!i.collection&&(i.target==='owned'||i.target==='normal'));
  const facts=useMemo(()=>!expanded||!needsSelection?[]:rows.filter(m=>m.status==='sent'&&!m.system&&!m.is_recalled)
    .map(m=>({seq:m.seq,...(m.protected_by?{protected_by:m.protected_by}:{})})),[expanded,rows,needsSelection]);
  const [result,setResult]=useState<{facts:typeof facts;locked:number[];other:number[]}>();
  const [failed,setFailed]=useState(false);
  const [count,setCount]=useState<{conversation:string;total?:number}>();
  // Counts are a menu-open snapshot. Timeline appends and reflows must not
  // issue new database counts or send the full timeline into the sandbox.
  const collection=!selection&&ctx.ui.items.some(item=>item.collection);
  useEffect(()=>{
    setCount(undefined);
    if(!collection||!expanded)return;
    let live=true;
    const started=performance.now();
    void protectMessages(bundle.id,{action:'guardCount',conversation:ctx.conversation}).then(({total})=>{
      if(live&&total!==undefined)setCount({conversation:ctx.conversation,total});
    }).catch(error=>{
      if(live){setCount({conversation:ctx.conversation});trace(bundle,'读取消息数量失败',started,'warning',error);}
    });
    return ()=>{live=false;};
  },[collection,bundle,expanded,ctx.conversation]);
  useEffect(()=>{
    if(!expanded||!needsSelection)return;
    let live=true;
    const started=performance.now();
    void (bundle.access?selectProtectedRows(bundle,facts):Promise.resolve({locked:[],other:facts.filter(f=>!f.protected_by).map(f=>f.seq)})).then(value=>{if(live){setResult({facts,...value});setFailed(false);}})
      .catch(error=>{if(live){setFailed(true);trace(bundle,'选择消息失败',started,'error',error);}});
    return ()=>{live=false;};
  },[bundle,facts,expanded,needsSelection]);
  const {locked,other}=result?.facts===facts?result:{locked:[],other:[]};
  if(!items.length)return null;
  return <AppMenu onOpenChange={(_,data)=>{expand(data.open);if(data.open)setFailed(false);}}>
    <MenuTrigger disableButtonEnhancement><Button appearance="subtle" aria-label={bundle.name} title={bundle.name}
      icon={<Glyph name={ctx.whole||ctx.visible.size?ctx.ui.active??ctx.ui.idle:ctx.ui.idle}/>}/></MenuTrigger>
    <MenuPopover><MenuList>{failed?<MenuItem disabled>插件选择失败</MenuItem>:items.map(item=>{
      if(item.collection){
        const total=count?.conversation===ctx.conversation?count.total:undefined;
        return <MenuItem key={item.id} disabled={total===0} icon={<Glyph name={item.icon}/>}
          onClick={event=>ctx.run(item,[],event.currentTarget)}>{item.label}({total===undefined?(count?.conversation===ctx.conversation?'读取失败':'…'):total+' 条'})</MenuItem>;
      }
      if(ctx.whole&&!selection&&item.target==='visible')return <MenuItem key={item.id} icon={<Glyph name={item.icon}/>}
        onClick={event=>ctx.run(item,[],event.currentTarget)}>{item.label}</MenuItem>;
      const limit=item.limit??100;
      const ids=new Set(item.target==='owned'?locked:item.target==='normal'?other:item.target==='visible'?ctx.visible.keys():[]);
      const eligible=rows.filter(row=>ids.has(row.seq));
      const selected=item.recent?eligible.slice(-limit):eligible;
      if(item.target==='visible'&&!selected.length)return null;
      return <MenuItem key={item.id} disabled={item.target!=='none'&&(!selected.length||selected.length>limit)}
        icon={<Glyph name={item.icon}/>} onClick={event=>ctx.run(item,selected,event.currentTarget)}>
        {item.label}{item.target==='normal'||item.target==='owned'?'，'+selected.length:''}</MenuItem>;
    })}</MenuList></MenuPopover>
  </AppMenu>;
}

export function ChatScopeSlot({children,recalled,...props}:Props & {recalled:ReadonlySet<number>}){
  const available=usePluginEntries();
  const entries=useMemo(()=>available.filter(e=>e.active&&e.bundle.client?.interactions),[available]);
  // Keep the composer mounted when a late catalog changes the number of providers.
  const [scopes,publish]=useState<Scope[]>([]);
  // A temporary view of a protected reply can outlive the page containing its original.
  const ordered=useMemo(()=>scopes.filter(scope=>entries.includes(scope.entry)).map(scope=>{
    if (!recalled.size || !scope.visible.size) return scope;
    let visible: Map<number, Temporary> | undefined;
    for (const [seq, temporary] of scope.visible) {
      const target = temporary.content.reply_to?.reply_to_msg_id;
      if (target === undefined || !recalled.has(target)) continue;
      visible ??= new Map(scope.visible);
      visible.set(seq, { ...temporary, content: projectReply(temporary.content, true) });
    }
    return visible ? { ...scope, visible } : scope;
  }),[scopes,entries,recalled]);
  return <Scopes.Provider value={ordered}>
    <MenuMessages.Provider value={props.messages}>{children}</MenuMessages.Provider>
    {entries.map(entry=><Layer key={entry.bundle.id+entry.bundle.version+props.conversation} entry={entry} messages={props.messages} conversation={props.conversation} publish={publish}/>)}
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
export function useHasPluginMessageMenu(){return useContext(Scopes).some(ctx=>ctx.ui.items.some(i=>i.slot==='message.context'));}
