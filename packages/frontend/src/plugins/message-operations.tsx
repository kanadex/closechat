import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Button, Checkbox, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  Field, Text, makeStyles, tokens } from '@fluentui/react-components';
import type { AccessMode, AccessResult, MessageOperation } from '@closechat/shared/plugins';
import { useAppToast } from '../feedback.tsx';
import { protectMessages } from '../secure-projection.ts';
import { AppDialog } from '../surface-motion.tsx';
import { CredentialInput } from '../ui.tsx';
import { getPasskeyAssertion, passkeysSupported } from './passkeys.ts';
import { readPluginLocal } from './preferences.ts';
import { pluginState, usePluginEntries, type Entry } from './runtime.ts';

type Row = { seq:number; protected_by?:string | undefined };
type Review = NonNullable<AccessResult['review']>;
type Request = {
  entry:Entry; operation:MessageOperation; review:Review; signal:AbortSignal;
  finish:(ticket:string|null)=>void;
};

const styles=makeStyles({
  fields:{display:'grid',gap:tokens.spacingVerticalM},
  error:{color:tokens.colorPaletteRedForeground1},
});

function supports(entry:Entry, type:MessageOperation['type']) {
  return entry.active && entry.hasServer && entry.bundle.access?.effects?.includes(type);
}

function command(entry:Entry, kind:AccessMode) {
  const action=entry.bundle.access?.operations.find(op=>op.kind===kind)?.name;
  if(!action)throw Error('plugin_invalid');
  return action;
}

function Verification({request,open,exited}:{request:Request;open:boolean;exited:()=>void}) {
  const css=styles();
  const {entry,review:{prompt,revision},signal,operation,finish}=request;
  const {id,name,client}=entry.bundle;
  const [secret,setSecret]=useState('');
  const [choice,setChoice]=useState(prompt.choice?.initial);
  const [confirmed,setConfirmed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const needsConfirmation=!!prompt.confirmUnchecked && !choice;
  const disabled=busy || !open || (needsConfirmation && !confirmed);
  const allowKey=()=>prompt.passkey && passkeysSupported() &&
    !(client?.blurPreference && readPluginLocal(id)[client.blurPreference]);

  async function verify(withKey:boolean) {
    if(disabled || signal.aborted)return;
    setBusy(true);
    setError('');
    setSecret('');
    const input={operation,revision,...(choice!==undefined?{choice}:{}),...(needsConfirmation?{confirmed:true}:{})};
    try {
      let result:AccessResult;
      if(withKey){
        if(!allowKey())throw Error('access_passkey');
        const start=await protectMessages(id,{action:command(entry,'authorizeChallenge'),...input});
        if(signal.aborted)return;
        if(!start.passkeyAssertion)throw Error('access_passkey');
        const credential=await getPasskeyAssertion(start.passkeyAssertion,signal);
        if(signal.aborted)return;
        if(!allowKey())throw Error('access_passkey');
        result=await protectMessages(id,{action:command(entry,'authorizeKey'),...input,credential});
      }else{
        result=await protectMessages(id,{action:command(entry,'authorize'),...input,secret});
      }
      if(!result.permit)throw Error('plugin_response');
      if(!signal.aborted)finish(result.permit);
    }catch(e){
      if(signal.aborted)return;
      const code=e instanceof Error?e.message:'';
      setError(code==='plugin_stale'?'设置已变化，请取消后重试':code==='rate_limited'?'操作频繁，请稍后重试':
        withKey?'系统验证未完成，请重试或使用口令':'验证失败，请检查口令或重新选择消息');
    }finally{if(!signal.aborted)setBusy(false);}
  }

  return <AppDialog open={open} onExited={exited} onOpenChange={(_,data)=>{if(!data.open)finish(null);}}>
    <DialogSurface><DialogBody>
      <DialogTitle>{prompt.title}</DialogTitle>
      <DialogContent><div className={css.fields}>
        <Text>{name} · {prompt.hint}</Text>
        {prompt.choice && <Checkbox label={prompt.choice.label} checked={!!choice} disabled={busy}
          onChange={(_,data)=>{setChoice(!!data.checked);setConfirmed(false);}}/>}
        {needsConfirmation && prompt.confirmUnchecked && <Checkbox label={prompt.confirmUnchecked} checked={confirmed} disabled={busy}
          onChange={(_,data)=>setConfirmed(!!data.checked)}/>}
        {allowKey() && <Button disabled={disabled} onClick={()=>void verify(true)}>使用通行密钥验证</Button>}
        <Field label="独立口令"><CredentialInput autoComplete="off" maxLength={128} value={open?secret:''} disabled={busy}
          onChange={(_,data)=>setSecret(data.value)}
          onKeyDown={event=>{if(event.key==='Enter' && secret.length>=10)void verify(false);}}/></Field>
        {error && <Text role="alert" className={css.error}>{error}</Text>}
      </div></DialogContent>
      <DialogActions>
        <Button onClick={()=>finish(null)}>取消</Button>
        <Button appearance="primary" disabled={disabled || secret.length<10} onClick={()=>void verify(false)}>验证并继续</Button>
      </DialogActions>
    </DialogBody></DialogSurface>
  </AppDialog>;
}

export function useMessageOperations(conversation:string) {
  const entries=usePluginEntries();
  const toast=useAppToast();
  const [request,setRequest]=useState<Request>();
  const [open,setOpen]=useState(false);
  const current=useRef<AbortController>();
  const available=useCallback((row:Row,type:MessageOperation['type'])=>!row.protected_by ||
    entries.some(e=>e.bundle.id===row.protected_by && supports(e,type)),[entries]);
  useLayoutEffect(()=>{
    const cancel=()=>current.current?.abort();
    const hide=()=>{if(document.hidden)cancel();};
    document.addEventListener('visibilitychange',hide);
    return ()=>{document.removeEventListener('visibilitychange',hide);cancel();};
  },[conversation]);

  const authorize=useCallback(async (operation:MessageOperation, rows:readonly Row[])=>{
    const owners=new Set(rows.filter(row=>row.protected_by && operation.seqs.includes(row.seq)).map(row=>row.protected_by!));
    if(!owners.size)return [];
    if(current.current)return null;
    const controller=new AbortController();
    const {signal}=controller;
    current.current=controller;
    try{
      const tickets:string[]=[];
      for(const id of owners){
        const entry=pluginState.get().entries.find(e=>e.bundle.id===id && supports(e,operation.type));
        if(!entry)throw Error('plugin_disabled');
        const {review}=await protectMessages(id,{action:command(entry,'review'),operation});
        if(signal.aborted)return null;
        if(!review)throw Error('plugin_response');
        if(review.prompt.blocked){
          toast.notify('error',entry.bundle.name,review.prompt.hint);
          return null;
        }
        // The timeline projects a single provider. A row may have other owners.
        for(const provider of review.providers)owners.add(provider);
        const ticket=await new Promise<string|null>(resolve=>{
          const abort=()=>finish(null);
          function finish(value:string|null) {
            signal.removeEventListener('abort',abort);
            setOpen(false);
            resolve(value);
          }
          signal.addEventListener('abort',abort,{once:true});
          setRequest({entry,review,operation,signal,finish});
          setOpen(true);
        });
        if(!ticket || signal.aborted)return null;
        tickets.push(ticket);
      }
      return tickets;
    }catch{
      if(!signal.aborted)toast.notify('error','无法授权操作','请检查保护插件和操作范围，刷新会话后重试');
      return null;
    }finally{
      controller.abort();
      current.current=undefined;
    }
  },[toast]);
  return {authorize,available,dialog:request && <Verification key={request.entry.bundle.id}
    request={request} open={open} exited={()=>setRequest(old=>old===request?undefined:old)}/>};
}
