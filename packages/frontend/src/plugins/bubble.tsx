import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button, Portal, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { BookmarkRegular, CheckmarkRegular, EyeRegular, InfoRegular, LockClosedRegular,
  LockOpenRegular, ShieldRegular, StarRegular } from '@fluentui/react-icons';
import type { MotionJob, MotionResponse } from './motion-worker.ts';
import { trace } from './runtime.ts';
import {PluginFault} from '../../../plugin-loader/diagnostics.ts';
import { renderMotion } from '../../../plugin-loader/isolate.ts';
import type { Bundle } from '../../../plugin-loader/registry.ts';
import type { BubbleBinding, MotionScene } from '@closechat/shared/plugins';

const icons = { lock:LockClosedRegular, unlock:LockOpenRegular, eye:EyeRegular, info:InfoRegular,
  bookmark:BookmarkRegular, star:StarRegular, shield:ShieldRegular, check:CheckmarkRegular };
export function Glyph({name}: {name?:keyof typeof icons | undefined}) {
  const Icon = icons[name ?? 'info'];
  return <Icon/>;
}

const useStyles = makeStyles({
  subtle:{backgroundColor:tokens.colorNeutralBackground3,color:tokens.colorNeutralForeground2,
    boxShadow:'inset 0 0 0 1px '+tokens.colorNeutralStroke2},
  outline:{boxShadow:'inset 0 0 0 1px '+tokens.colorBrandStroke1},
  accent:{backgroundColor:tokens.colorBrandBackground2,color:tokens.colorNeutralForeground1},
  round:{borderRadius:'18px'}, compact:{borderRadius:tokens.borderRadiusSmall},
  button:{flexShrink:0,minWidth:'30px',width:'30px',height:'30px',padding:0,
    backgroundColor:tokens.colorNeutralBackground2,color:tokens.colorBrandForeground1,
    boxShadow:'inset 0 0 0 1px '+tokens.colorNeutralStroke2,
    ':hover':{backgroundColor:tokens.colorNeutralBackground2Hover,color:tokens.colorBrandForeground1},
    '@media (pointer: coarse)':{minWidth:'36px',width:'36px',height:'36px'}},
  bottom:{alignSelf:'flex-end'},
  quiet:{'@media (hover: hover) and (pointer: fine)':{opacity:0}},
  icon:{display:'inline-flex',fontSize:'20px',color:tokens.colorNeutralForeground3},
  veil:{position:'fixed',inset:0,display:'grid',placeItems:'center',pointerEvents:'none',
    backgroundColor:'rgba(0,0,0,.42)',color:'white',zIndex:999999,opacity:0,
    '@media (prefers-reduced-motion: reduce)':{display:'none'}},
  stage:{position:'fixed',inset:0,boxSizing:'border-box',border:0,margin:0,padding:0,
    width:'100%',height:'100%',maxWidth:'none',maxHeight:'none',overflow:'visible',zIndex:999999,
    backgroundColor:'transparent',pointerEvents:'none',color:tokens.colorBrandBackground,
    '&::backdrop':{backgroundColor:'transparent'},'&[open]':{pointerEvents:'auto'}},
  shade:{position:'absolute',inset:0,backgroundColor:'rgba(0,0,0,.56)',
    animationName:{from:{opacity:0},to:{opacity:1}},animationDuration:'180ms',animationTimingFunction:'ease-out',
    '@media (prefers-reduced-motion: reduce)':{animationName:'none'}},
  canvas:{position:'absolute',top:'50%',left:'50%',transform:'translate(-50%,-50%)',
    width:'min(480px, 92vw, 53dvh)',pointerEvents:'none',
    '& svg':{width:'100%',height:'100%',display:'block',overflow:'visible'}},
  shadow:{position:'absolute',top:'78%',left:'50%',width:'40%',height:'4.2%',filter:'blur(7px)',
    backgroundImage:'radial-gradient(ellipse closest-side,color-mix(in srgb,currentColor 25%,transparent),transparent)'},
  receipt:{position:'absolute',top:'calc(50% + min(132px,26vw,15dvh))',left:'50%',transform:'translateX(-50%)',
    color:'white',textShadow:'0 1px 6px rgba(0,0,0,.7)',textAlign:'center',display:'grid',justifyItems:'center',
    gap:'12px',maxHeight:'31dvh',overflowY:'auto',width:'min(86vw,360px)',padding:'4px',
    fontWeight:tokens.fontWeightSemibold,fontSize:tokens.fontSizeBase400,
    '& button':{minWidth:'112px'}},
  disk:{display:'grid',placeItems:'center',width:'104px',height:'104px',borderRadius:'50%',
    backgroundColor:'rgba(28,28,30,.84)',boxShadow:tokens.shadow28,
    '& path':{transformOrigin:'center',transformBox:'fill-box'}},
});

export function useBubbleAppearance(style:BubbleBinding['incoming'], run?:(target:HTMLElement)=>void) {
  const css=useStyles();
  const badge=style?.badge;
  const icon=badge ? <Glyph name={badge.icon}/> : null;
  const adornment=!badge ? null : !badge.action
    ? <span title={badge.label} aria-label={badge.label} role="img" className={mergeClasses(css.icon,badge.align==='bottom'&&css.bottom)}>{icon}</span>
    : run ? <Button size="small" shape="circular" appearance="subtle" icon={icon}
      data-bubble-action={badge.action} title={badge.label} aria-label={badge.label}
      className={mergeClasses(css.button,badge.align==='bottom'&&css.bottom,badge.hover && css.quiet,badge.hover && 'closechat-message-actions')}
      onClick={event=>{event.stopPropagation();run(event.currentTarget);}}/> : null;
  return {adornment, className:mergeClasses(style?.tone && css[style.tone],style?.shape && css[style.shape])};
}

export type Effect=NonNullable<BubbleBinding['feedback']>['marked'];
// One non-interactive, time-limited overlay. Guests cannot receive input, capture focus or run animation code.
function ClassicFeedback({effect}: {effect:Exclude<Effect,{clip:string}>}) {
  const overlay=useRef<HTMLDivElement>(null);
  const css=useStyles();
  useLayoutEffect(()=>{
    const root=overlay.current;
    if(!root || !root.animate || matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    const duration=effect.duration;
    const animations=[root.animate([{opacity:0},{opacity:1,offset:.22},{opacity:1,offset:.66},{opacity:0}],duration),
      root.firstElementChild!.animate([{transform:'scale(.84)'},{transform:'scale(1.04)',offset:.32},
        {transform:'scale(1)',offset:.49},{transform:'scale(.96)'}],{duration,easing:'ease-out'})];
    root.querySelectorAll('path').forEach((node,i)=>{
      const frames=effect.layers[i]?.frames;
      if(frames)animations.push(node.animate(frames.map(([x,y,r,opacity])=>({
        transform:'translate('+x+'px,'+y+'px) rotate('+r+'deg)',opacity
      })),{duration,easing:'ease-in-out'}));
    });
    return ()=>animations.forEach(animation=>animation.cancel());
  },[effect]);
  return <Portal><div ref={overlay} aria-hidden="true" data-plugin-feedback="" className={css.veil}>
    <div className={css.disk}><svg viewBox="0 0 64 64" width="60" height="60" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round">
      {effect.layers.map((layer,i)=><path key={i} d={layer.path} fill={layer.fill?'currentColor':'none'}
        stroke={layer.fill?'none':effect.layers[i-1]?.fill?'#292929':'currentColor'}/>)}
    </svg></div>
  </div></Portal>;
}

// Only bounded, validated vector data crosses the VM boundary. A clip has no
// DOM, clock, event handlers, network access or user-controlled markup.
type Clip=Extract<Effect,{clip:string}>;
// Warm only a requested clip. Cache validated, account-independent geometry
// by bundle identity and evict rejected promises so a later attempt can retry.
let animator:Worker|undefined,idle:number|undefined,sequence=0;
const jobs=new Map<number,{timer:number;settle:(value:MotionScene|null,frames?:string[])=>void}>();
function stopAnimator(){
  animator?.terminate();animator=undefined;
  window.clearTimeout(idle);
  for(const {timer,settle} of jobs.values()){window.clearTimeout(timer);settle(null);}
  jobs.clear();
}
function compute(bundle:Bundle,clip:string):Promise<MotionScene>{
  if(!bundle.client?.program||!bundle.client.motion||!bundle.permissions.includes('ui.feedback.v1'))
    return Promise.reject(Error('plugin_invalid'));
  if(typeof Worker==='undefined')return renderMotion(bundle,clip);
  if(!animator){
    try{animator=new Worker(new URL('./motion-worker.ts',import.meta.url),{type:'module'});}
    catch{return renderMotion(bundle,clip);}
    animator.onmessage=({data}:MessageEvent<MotionResponse>)=>{
      const job=jobs.get(data.id);
      if(!job)return;
      jobs.delete(data.id);window.clearTimeout(job.timer);
      job.settle(data.scene,data.frames);
      if(!jobs.size)idle=window.setTimeout(stopAnimator,30_000);
    };
    animator.onerror=animator.onmessageerror=stopAnimator;
  }
  window.clearTimeout(idle);
  const job:MotionJob={id:++sequence,clip,entry:{
    permissions:['ui.feedback.v1'],client:{slots:['message.bubble'],motion:true,program:bundle.client.program}
  }};
  return new Promise((resolve,reject)=>{
    jobs.set(job.id,{timer:window.setTimeout(stopAnimator,5000),
      settle:(value,frames)=>value?resolve(value):reject(frames?.length?new PluginFault('plugin_execution',frames):Error('plugin_response'))});
    try{animator!.postMessage(job);}catch{stopAnimator();}
  });
}
const scenes=new WeakMap<Bundle,Map<string,Promise<MotionScene>>>();
function geometry(bundle:Bundle,clip:string){
  let cache=scenes.get(bundle);
  if(!cache){cache=new Map();scenes.set(bundle,cache);}
  const hit=cache.get(clip);
  if(hit)return hit;
  const started=performance.now();
  const work=compute(bundle,clip);
  cache.set(clip,work);
  void work.then(()=>trace(bundle,'反馈场景已生成 · '+clip,started),error=>{
    cache.delete(clip);
    trace(bundle,'反馈场景生成失败 · '+clip,started,'warning',error);
  });
  return work;
}

export function warmFeedback(bundle:Bundle,effect?:Effect){
  if(!effect||!('clip' in effect))return;
  const load=()=>{void geometry(bundle,effect.clip);};
  if(typeof window.requestIdleCallback==='function'){
    const id=window.requestIdleCallback(load);
    return ()=>window.cancelIdleCallback(id);
  }
  const timer=window.setTimeout(load,220);
  return ()=>window.clearTimeout(timer);
}

export function Feedback({bundle,effect,done,waiting=false}:{bundle:Bundle;effect:Effect;done:()=>void;waiting?:boolean}){
  const end=useRef(done);
  end.current=done;
  useLayoutEffect(()=>{
    if('clip' in effect)return;
    const timer=setTimeout(()=>end.current(),effect.duration);
    return ()=>clearTimeout(timer);
  },[effect]);
  return 'clip' in effect?<SceneFeedback waiting={waiting} bundle={bundle} effect={effect} done={()=>end.current()}/>:<ClassicFeedback effect={effect}/>;
}

function SceneFeedback({bundle,effect,done,waiting}:{waiting:boolean;bundle:Bundle;effect:Clip;done:()=>void}){
  const css=useStyles();
  const prefix='scene'+useId().replace(/[^a-z0-9]/gi,'');
  const [scene,load]=useState<MotionScene>();
  const [ended,finish]=useState(false);
  const container=useRef<HTMLDialogElement>(null);
  const artwork=useRef<SVGSVGElement>(null);
  const shadow=useRef<HTMLDivElement>(null);
  const receipt=useRef<HTMLDivElement>(null);
  const end=useRef(done);
  end.current=done;
  const ack=effect.acknowledge;
  useLayoutEffect(()=>{
    let live=true;
    const dialog=container.current;
    if(dialog&&!dialog.open)dialog.showModal();
    void geometry(bundle,effect.clip).then(data=>{if(live)load(data);},()=>{
      // A failed decorative scene must never repeat the underlying operation.
      if(live)finish(true);
    });
    const hide=()=>{if(document.hidden)end.current();};
    document.addEventListener('visibilitychange',hide);
    return ()=>{live=false;dialog?.close();document.removeEventListener('visibilitychange',hide);};
  },[bundle,effect,ack]);
  useLayoutEffect(()=>{
    const svg=artwork.current;
    if(!scene||!svg)return;
    const gradient=svg.querySelector('linearGradient')!;
    const groups=Array.from(svg.querySelectorAll('mask > g'),g=>({g,paths:Array.from(g.querySelectorAll('path'))}));
    let raf=0,last=-1,start:number|undefined;
    const set=(el:Element,key:string,value:string)=>{
      if(el.getAttribute(key)!==value)el.setAttribute(key,value);
    };
    const reduce=matchMedia('(prefers-reduced-motion: reduce)');
    function draw(index:number){
      if(last===index)return;
      last=index;
      const frame=scene!.frames[index]!;
      set(gradient,'gradientTransform','translate(0 '+frame.shift+')');
      if(shadow.current){
        shadow.current.style.opacity=String(frame.shadow[0]);
        shadow.current.style.transform='translateX(-50%) scaleX('+frame.shadow[1]+')';
      }
      groups.forEach(({g,paths},i)=>{
        const group=frame.groups[i];
        set(g,'display',group?'inline':'none');
        if(!group)return;
        const [x,y,r,s]=group.pose;
        set(g,'transform','translate('+x+' '+y+') rotate('+r+') scale('+s+')');
        paths.forEach((path,j)=>{
          const node=group.paths[j];
          if(!node){if(path.hasAttribute('d'))path.removeAttribute('d');return;}
          const ink=node.cut?'black':'white';
          set(path,'d',node.d);
          set(path,'fill',node.stroke===undefined?ink:'none');
          set(path,'stroke',node.outline?'black':ink);
          set(path,'stroke-width',String(node.stroke??node.outline??0));
        });
      });
    }
    const tick=(now:number)=>{
      start??=now;
      const p=reduce.matches?1:Math.min(1,(now-start)/scene.duration);
      draw(Math.round((scene.frames.length-1)*p));
      if(p<1)raf=requestAnimationFrame(tick);
      else finish(true);
    };
    draw(0);
    raf=requestAnimationFrame(tick);
    return ()=>cancelAnimationFrame(raf);
  },[scene]);
  // Network and artwork have separate finish lines. Switching from pending
  // to committed must not restart the clip or advance an authorization.
  const complete=ended&&!waiting;
  useLayoutEffect(()=>{
    if(!complete||ack)return;
    const stage=artwork.current?.parentElement?.parentElement;
    if(!stage||matchMedia('(prefers-reduced-motion: reduce)').matches){end.current();return;}
    const fade=stage.animate([{opacity:1},{opacity:0}],{duration:160,fill:'forwards'});
    fade.onfinish=()=>end.current();
    return ()=>{fade.onfinish=null;fade.cancel();};
  },[complete,ack]);
  useLayoutEffect(()=>{
    const node=receipt.current;
    if(!complete||!node)return;
    node.querySelector('button')?.focus({preventScroll:true});
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches)
      node.animate([{opacity:0},{opacity:1}],{duration:200,easing:'ease-out',fill:'both'});
  },[complete]);
  const content=<>
    <div aria-hidden="true" className={css.shade}/>
    {scene&&<div className={css.canvas} aria-hidden="true" style={{
      aspectRatio:scene.viewBox[2]+' / '+scene.viewBox[3],maxHeight:'53dvh',
    }}>
      <div ref={shadow} className={css.shadow}/>
      <svg ref={artwork} viewBox={scene.viewBox.join(' ')} data-duration={scene.duration}>
        <defs>
          <linearGradient id={prefix+'tone'} x1={scene.gradient[0]} y1={scene.gradient[1]} x2={scene.gradient[2]} y2={scene.gradient[3]} gradientUnits="userSpaceOnUse">
            <stop stopColor="color-mix(in srgb,currentColor 62%,white)"/>
            <stop offset=".51" stopColor="currentColor"/>
            <stop offset="1" stopColor="color-mix(in srgb,currentColor 83%,black)"/>
          </linearGradient>
          <mask id={prefix+'art'} maskUnits="userSpaceOnUse" x={scene.viewBox[0]-scene.viewBox[2]/2} y={scene.viewBox[1]-scene.viewBox[3]/2}
            width={scene.viewBox[2]*2} height={scene.viewBox[3]*2} style={{maskType:'luminance'}}>
            {Array.from({length:4},(_,i)=><g key={i} strokeLinecap="round" strokeLinejoin="round">
              {Array.from({length:8},(_,j)=><path key={j} paintOrder="stroke fill"/>)}
            </g>)}
          </mask>
        </defs>
        <rect x={scene.viewBox[0]-scene.viewBox[2]/2} y={scene.viewBox[1]-scene.viewBox[3]/2}
          width={scene.viewBox[2]*2} height={scene.viewBox[3]*2}
          fill={'url(#'+prefix+'tone)'} mask={'url(#'+prefix+'art)'}/>
      </svg>
    </div>}
    {ack&&complete&&<div ref={receipt} className={css.receipt}>
      <span role="status">{ack.message}</span><Button appearance="primary" onClick={done}>{ack.button}</Button>
    </div>}
  </>;
  return <Portal>{ack?
    <dialog ref={container} className={css.stage} aria-label={bundle.name} data-plugin-feedback={effect.clip}
      data-playback={ended?(waiting?'waiting':'complete'):'playing'} data-request={waiting?'pending':'complete'}
      onCancel={event=>{event.preventDefault();if(complete)done();}}>{content}</dialog>:
    <div className={css.stage} aria-hidden="true" data-plugin-feedback={effect.clip}
      data-playback={ended?(waiting?'waiting':'complete'):'playing'} data-request={waiting?'pending':'complete'}>{content}</div>}</Portal>;
}
