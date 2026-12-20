/**
 * Worker threads only evaluate JSON in fresh QuickJS contexts. SQL and object
 * sessions stay on the parent thread. A timeout must not free a transaction
 * while its last host operation is still in flight.
 */
import {PluginFault,framesOf} from '../../../plugin-loader/diagnostics.ts';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { invokeHostedCommand, type HostCall, type HostCallHandler } from '../../../plugin-loader/isolate.ts';

type Result=Awaited<ReturnType<typeof invokeHostedCommand>>;
type Request={program:string;command:string;input:unknown;state:unknown;network:boolean};
type Reply={call:HostCall}|{result:Result}|{failure:string;frames:string[]};
const marker='closechat.command.v1';
if(parentPort&&workerData===marker){
  const port=parentPort;
  port.on('message',async (request:Request)=>{
    if(!request.program)return;
    try{
      const result=await invokeHostedCommand(request.program,request.command,request.input,request.state,
        call=>new Promise(resolve=>{
          port.once('message',({value})=>resolve(value));
          port.postMessage({call});
        }),{network:request.network});
      port.postMessage({result});
    }catch(error){
      const code=error instanceof Error?error.message:'';
      port.postMessage({frames:framesOf(error),failure:/^plugin_[a-z_]{1,40}$/.test(code)?code:'plugin_execution'});
    }
  });
}

type Slot={worker:Worker;idle?:NodeJS.Timeout|undefined;job?:((error:Error)=>void)|undefined;closed:boolean};
const pool=new Set<Slot>();
function retire(slot:Slot){
  if(slot.closed)return;
  slot.closed=true;
  clearTimeout(slot.idle);
  void slot.worker.terminate().catch(()=>{});
}
function acquire(){
  const free=[...pool].find(s=>!s.closed&&!s.job);
  if(free){clearTimeout(free.idle);return free;}
  // A child RPC must not sit in a queue behind its own parent transaction.
  if(pool.size>=8)throw Error('plugin_capacity');
  const file=import.meta.url.endsWith('.ts')?new URL(import.meta.url):new URL('./plugin-worker.js',import.meta.url);
  const worker=new Worker(file,{workerData:marker,env:{},resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:12}});
  const slot:Slot={worker,closed:false};
  pool.add(slot);
  worker.on('error',()=>{retire(slot);slot.job?.(Error('plugin_execution'));});
  worker.once('exit',()=>{
    slot.closed=true;
    pool.delete(slot);
    clearTimeout(slot.idle);
    slot.job?.(Error('plugin_execution'));
  });
  return slot;
}

export async function runIsolatedCommand(program:string,command:string,input:unknown,state:unknown,
  handler:HostCallHandler,options?:{network?:boolean}):Promise<Result>{
  if(!program||program.length>24576)throw Error('plugin_size');
  const slot=acquire(),worker=slot.worker;
  worker.ref();
  return new Promise<Result>((resolve,reject)=>{
    let pending=false,finished=false,failed:Error|undefined;
    const timeout=setTimeout(()=>fail(Error('plugin_execution')),options?.network?12500:3000);
    function finish(result?:Result){
      if(finished||pending)return;
      finished=true;
      clearTimeout(timeout);
      worker.off('message',receive);
      slot.job=undefined;
      if(!slot.closed){
        slot.idle=setTimeout(()=>retire(slot),30000).unref();
        worker.unref();
      }
      if(failed||!result)reject(failed??Error('plugin_execution'));
      else resolve(result);
    }
    function fail(error:Error){
      if(finished)return;
      failed??=error;
      retire(slot);
      finish();
    }
    async function receive(reply:Reply){
      if(finished||failed)return;
      if(pending){fail(Error('plugin_execution'));return;}
      if('failure' in reply){failed=new PluginFault(reply.failure,reply.frames);finish();return;}
      if('result' in reply){finish(reply.result);return;}
      pending=true;
      try{
        const value=await handler(reply.call);
        if(!failed)worker.postMessage({value:value??null});
      }catch(error){fail(error instanceof Error?error:Error('plugin_execution'));}
      finally{pending=false;if(failed)finish();}
    }
    slot.job=fail;
    worker.on('message',receive);
    try{worker.postMessage({program,command,input,state,network:!!options?.network});}
    catch{fail(Error('plugin_input'));}
  });
}
