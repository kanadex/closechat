/** Bounded geometry jobs. Never pass a catalog, account, message, DOM or
 * credentials here. Only the same QuickJS entry used by the offline gate can
 * generate frames. The worker lets the compositor keep fading during VM startup. */
import {framesOf} from '../../../plugin-loader/diagnostics.ts';
import { renderMotion } from '../../../plugin-loader/isolate.ts';

export type MotionJob={
  id:number;
  clip:string;
  entry:Parameters<typeof renderMotion>[0];
};
export type MotionResponse={id:number;frames?:string[];scene:Awaited<ReturnType<typeof renderMotion>>|null};

const queue=new Set<number>();
self.onmessage=async({data}:MessageEvent<MotionJob>)=>{
  const {id,clip,entry}=data;
  const send=(scene:MotionResponse['scene'])=>self.postMessage({id,scene} satisfies MotionResponse);
  if(!Number.isSafeInteger(id)||queue.has(id)||queue.size>=4||
    !/^[a-z][a-zA-Z0-9_-]{0,40}$/.test(clip))return send(null);
  queue.add(id);
  try{
    const scene=await renderMotion(entry,clip);
    send(scene);
  }catch(error){
    self.postMessage({id,scene:null,frames:framesOf(error)} satisfies MotionResponse);
  }finally{queue.delete(id);}
};
