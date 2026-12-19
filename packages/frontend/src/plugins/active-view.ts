/** Foreground-only projection. Neither the sandbox nor the timeline receives the visit credential. */
import {useLayoutEffect,useRef,useState} from 'react';
import type {MessageContent} from '@closechat/shared/protocol';
import {protectMessages} from '../secure-projection.ts';
import {socketStore} from '../socket.ts';
import {useStore} from '../stores.ts';

type Temporary={content:MessageContent;ticket:string|undefined};

export function useActiveView(plugin:string,conversation:string,enabled:boolean,latest:number){
  const connected=useStore(socketStore).state==='ready';
  const [rows,setRows]=useState(new Map<number,Temporary>());
  const update=useRef<()=>void>();
  const restart=useRef<()=>void>();
  useLayoutEffect(()=>{
    if(!enabled||!connected)return;
    let generation=0,ticket='',pending=false,dirty=false,activity=false;
    let next=0,until=0,last=0,idle=0,expiry=0,wake=false;
    const send=(payload:object)=>protectMessages(plugin,{action:'activeView',conversation,...payload});
    const close=(value:string)=>{if(value)void send({phase:'close',ticket:value}).catch(()=>{});};
    const foreground=()=>!document.hidden&&navigator.onLine&&socketStore.get().state==='ready';
    function stop(){
      generation++;
      window.clearTimeout(next);
      window.clearTimeout(expiry);
      setRows(old=>old.size?new Map():old);
      close(ticket);
      ticket='';
      pending=dirty=activity=false;
      until=idle=0;
    }
    function expire(){
      wake=true;
      stop();
    }
    function schedule(){
      window.clearTimeout(expiry);
      const remaining=Math.min(until,idle?last+idle:Infinity)-performance.now();
      if(remaining<=0){expire();return false;}
      expiry=window.setTimeout(expire,remaining);
      return true;
    }
    async function request(){
      if(!foreground())return stop();
      if(pending){dirty=true;return;}
      const started=performance.now();
      if(ticket&&(started>=until||(idle&&started>=last+idle)))return expire();
      pending=true;
      const current=generation;
      const command=ticket?{phase:'pulse',ticket,activity}:{phase:'open'};
      if(!ticket)last=started;
      activity=dirty=false;
      try{
        const result=await send(command);
        const lease=result.activeView;
        if(generation!==current||!foreground()){
          if(lease)close(lease.ticket);
          return;
        }
        if(!lease)return stop();
        ticket=lease.ticket;
        idle=lease.idleMs;
        until=started+lease.ttlMs;
        if(!schedule())return;
        if(result.display){
          const display=result.display;
          setRows(old=>{
            if(generation!==current)return old;
            const copy=new Map(old);
            for(const item of display.rows)copy.set(item.seq,{content:item.content,ticket:display.ticket});
            return copy;
          });
        }
        pending=false;
        // Coalesce bursts. Heartbeats keep a connection alive but never count as input.
        window.clearTimeout(next);
        next=window.setTimeout(request,dirty||result.display?.rows.length===16?300:10000);
      }catch{if(current===generation)expire();}
    }
    function refresh(){
      stop();
      wake=false;
      if(foreground())next=window.setTimeout(request,0);
    }
    function input(event:Event){
      if(!event.isTrusted||!foreground())return;
      if(wake){refresh();return;}
      if(!ticket||!idle)return;
      const now=performance.now();
      if(now>=until||now>=last+idle){refresh();return;}
      activity=true;
      last=now;
      if(until-now<11000)update.current?.();
      schedule();
    }
    update.current=()=>{
      if(!ticket){if(pending)dirty=true;return;}
      window.clearTimeout(next);
      next=window.setTimeout(request,80);
    };
    restart.current=refresh;
    const events=['keydown','pointerdown','wheel','touchstart'];
    for(const type of events)window.addEventListener(type,input,{capture:true,passive:true});
    window.addEventListener('pagehide',stop);
    window.addEventListener('offline',expire);
    window.addEventListener('pageshow',refresh);
    window.addEventListener('closechat:invalidate',refresh);
    document.addEventListener('visibilitychange',refresh);
    refresh();
    return ()=>{
      update.current=restart.current=undefined;
      for(const type of events)window.removeEventListener(type,input,true);
      window.removeEventListener('pagehide',stop);
      window.removeEventListener('offline',expire);
      window.removeEventListener('pageshow',refresh);
      window.removeEventListener('closechat:invalidate',refresh);
      document.removeEventListener('visibilitychange',refresh);
      stop();
    };
  },[plugin,conversation,enabled,connected]);
  useLayoutEffect(()=>{if(latest)update.current?.();},[latest]);
  function conceal(seq?:number){
    if(seq===undefined){restart.current?.();return;}
    const ticket=rows.get(seq)?.ticket;
    if(ticket)void protectMessages(plugin,{action:'closeDisplay',ticket,seq}).catch(()=>{});
    setRows(old=>{const copy=new Map(old);copy.delete(seq);return copy;});
  }
  return {rows,conceal};
}
