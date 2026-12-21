/*
 * Only primitive JSON enters or leaves a fresh QuickJS runtime. No native
 * functions, module resolver, browser globals, handles or asynchronous jobs
 * are installed. A rejected message check fails closed until an operator intervenes.
 */
import { motionScene, bubbleBindingSchema,interactionSchema,interactionReply,type InteractionItem,viewSchema, type PluginView } from '../shared/src/plugins.ts';
import {PluginFault,sourceFrames} from './diagnostics.ts';
import type { QuickJSWASMModule, QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core';
import type { Bundle, ClientBindings } from './registry.ts';

export type HostLog = { level: 'info' | 'warning' | 'error'; message: string };
export type HostCall = { method: 'tables.query' | 'tables.insert' | 'tables.update' | 'tables.delete' | 'network.fetch' | 'rpc.call' | 'rpc.discover' | 'objects.request'; args: unknown };
export type HostCallHandler = (call: HostCall) => Promise<unknown>;
const hostMethods = new Set<string>(['tables.query', 'tables.insert', 'tables.update', 'tables.delete', 'network.fetch', 'rpc.call', 'rpc.discover', 'objects.request']);
const encoder = new TextEncoder();

function byteLength(text: string) { return encoder.encode(text).byteLength; }

function executionFault(context:QuickJSContext,error:QuickJSHandle,program:string,prefix=1){
  try{
    if(context.typeof(error)==='object'){
      const stack=context.getProp(error,'stack');
      try{
        if(context.typeof(stack)==='string')return new PluginFault('plugin_execution',sourceFrames(context.getString(stack),program,prefix));
      }finally{stack.dispose();}
    }
  }catch{/* The guest may throw a primitive or a hostile getter. */}
  finally{error.dispose();}
  return Error('plugin_execution');
}

let engine: Promise<QuickJSWASMModule> | undefined;
async function vm() {
  return engine ??= Promise.all([
    import('quickjs-emscripten-core'), import('@jitl/quickjs-singlefile-mjs-release-sync'),
  ]).then(([core,variant])=>core.newQuickJSWASMModuleFromVariant(variant.default));
}

export async function invoke(program:string, method:'exports'|'activate'|'run'|'inspect'|'activeView'|'motion'|'selection'|'interact'|'view'|'render', input:unknown):Promise<unknown> {
  if (!program || program.length>24576) throw Error('plugin_size');
  const argument=JSON.stringify(input);
  if (!argument || argument.length>(method==='activeView'||method==='inspect'||method==='view'||method==='render'?131072:32768)) throw Error('plugin_input');
  const module=await vm();
  const runtime=module.newRuntime();
  try {
    runtime.setMemoryLimit(4*1024*1024);
    runtime.setMaxStackSize(256*1024);
    const context=runtime.newContext();
    // The budget covers guest code only; creating the context and loading the WebAssembly module stays outside it.
    const end=performance.now()+(method==='motion'?160:50);
    runtime.setInterruptHandler(()=>performance.now()>=end);
    try {
      const expression=method==='exports'
        ? argument+'.every(key=>typeof CloseChatExtension[key]==="function")'
        : 'CloseChatExtension.'+method+'('+argument+')';
      const result=context.evalCode('"use strict";\n'+program+'\n;JSON.stringify('+expression+')','plugin.js',{type:'global'});
      if (result.error) {
        throw executionFault(context,result.error,program);
      }
      try {
        if (context.typeof(result.value)!=='string') throw Error('plugin_response');
        const text=context.getString(result.value);
        if (text.length>(method==='motion'?262144:method==='view'||method==='render'?65536:16384)) throw Error('plugin_response');
        return JSON.parse(text);
      } finally { result.value.dispose(); }
    } finally { context.dispose(); }
  } finally { runtime.dispose(); }
}

/**
 * Server commands receive JSON facts and an account-scoped state document. The host
 * owns persistence; the guest only returns a new bounded state or leaves it unchanged.
 */
export async function invokeCommand(program: string, command: string, input: unknown, state: unknown): Promise<{ output: unknown; state?: unknown }> {
  if (!program || program.length > 24576) throw Error('plugin_size');
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(command)) throw Error('plugin_invalid');
  if (!input || JSON.stringify(input).length > 8192) throw Error('plugin_input');
  const args = JSON.stringify([command, input ?? null, state ?? null]);
  if (!args || args.length > 131072) throw Error('plugin_input');
  const module = await vm();
  const runtime = module.newRuntime();
  try {
    runtime.setMemoryLimit(4 * 1024 * 1024);
    runtime.setMaxStackSize(256 * 1024);
    const context = runtime.newContext();
    const end = performance.now() + 100;
    runtime.setInterruptHandler(() => performance.now() >= end);
    try {
      const result = context.evalCode('"use strict";\n' + program + '\n;JSON.stringify(CloseChatExtension.command.apply(null, ' + args + '))', 'plugin.js', { type: 'global' });
      if (result.error) {
        throw executionFault(context,result.error,program);
      }
      try {
        if (context.typeof(result.value) !== 'string') throw Error('plugin_response');
        const text = context.getString(result.value);
        if (text.length > 262144) throw Error('plugin_response');
        const value = JSON.parse(text) as { output?: unknown; state?: unknown } | null;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('plugin_response');
        if (Object.keys(value).some(key => key !== 'output' && key !== 'state')) throw Error('plugin_response');
        if (value.state !== undefined && JSON.stringify(value.state).length > 65536) throw Error('plugin_response');
        if (JSON.stringify(value.output ?? null).length > 16384) throw Error('plugin_response');
        return { output: value.output ?? null, ...(value.state !== undefined ? { state: value.state } : {}) };
      } finally { result.value.dispose(); }
    } finally { context.dispose(); }
  } finally { runtime.dispose(); }
}

/**
 * Runs one guest entry with the bounded replay host bridge. The guest can only
 * ask for named data operations; the host performs them in its transaction and
 * re-enters the guest with JSON results. Previous calls replay by position so a
 * nondeterministic program cannot silently consume a different result.
 */
async function runHosted(program: string, method: string, args: string, handle: HostCallHandler, maxResult = 16384, budgetMs = 500): Promise<{ result: unknown; logs: HostLog[] }> {
  if (!program || program.length > 24576) throw Error('plugin_size');
  const module = await vm();
  const replayCalls: Array<{ method: string; args: string }> = [];
  const replayValues: unknown[] = [];
  let replayBytes = 0;
  const deadline = performance.now() + budgetMs;
  const invokedAt = Date.now();
  for (let turn = 0; turn < 9; turn++) {
    if (performance.now() > deadline) throw Error('plugin_execution');
    const runtime = module.newRuntime();
    try {
      runtime.setMemoryLimit(4 * 1024 * 1024);
      runtime.setMaxStackSize(256 * 1024);
      const context = runtime.newContext();
      const end = performance.now() + 100;
      runtime.setInterruptHandler(() => performance.now() >= end || performance.now() >= deadline);
      try {
        const prelude = '"use strict";\n'
          + 'var __closechatReplay=' + JSON.stringify(replayValues) + ';\n'
          + 'var __closechatCalls=' + JSON.stringify(replayCalls) + ';\n'
          + 'var __closechatIndex=0,__closechatLogs=[],__closechatPending=null;\n'
          + 'var __closechatLevels={info:true,warning:true,error:true};\n'
          + 'function __closechatCall(method,value){\n'
          + '  var serialized=JSON.stringify(value);\n'
          + '  if(serialized===undefined)serialized="null";\n'
          + '  if(__closechatIndex<__closechatCalls.length){\n'
          + '    var seen=__closechatCalls[__closechatIndex];\n'
          + '    if(!seen||seen.method!==method||seen.args!==serialized)throw new Error("__closechat_replay__");\n'
          + '    __closechatIndex++;return __closechatReplay[__closechatIndex-1];\n'
          + '  }\n'
          + '  __closechatPending=JSON.stringify({method:method,args:serialized});\n'
          + '  throw new Error("__closechat_host_call__");\n'
          + '}\n'
          + 'var __closechatHost={now:' + invokedAt + ',log:function(level,message){\n'
          + '  if(__closechatLogs.length<12&&__closechatLevels[level]&&typeof message==="string"&&message.length>0)__closechatLogs.push({level:level,message:message.slice(0,300)});\n'
          + '},tables:{\n'
          + '  query:function(value){return __closechatCall("tables.query",value)},\n'
          + '  insert:function(value){return __closechatCall("tables.insert",value)},\n'
          + '  update:function(value){return __closechatCall("tables.update",value)},\n'
          + '  delete:function(value){return __closechatCall("tables.delete",value)}\n'
          + '},network:{\n'
          + '  fetch:function(value){return __closechatCall("network.fetch",value)}\n'
          + '},objects:{\n'
          + '  request:function(input){return __closechatCall("objects.request",input)}\n'
          + '},rpc:{\n'
          + '  discover:function(){return __closechatCall("rpc.discover",{})},\n'
          + '  call:function(plugin,service,input){return __closechatCall("rpc.call",{plugin:plugin,service:service,input:input})}\n'
          + '}};\n';
        const tail = '\n;JSON.stringify((function(){var result=CloseChatExtension["' + method + '"].apply(null,' + args + '.concat([__closechatHost]));return {result:result,logs:__closechatLogs};})())';
        const result = context.evalCode(prelude + program + tail, 'plugin.js', { type: 'global' });
        if (result.error) {
          const pendingHandle = context.getProp(context.global, '__closechatPending');
          let pendingText: string | null = null;
          try {
            if (context.typeof(pendingHandle) === 'string') pendingText = context.getString(pendingHandle);
          } finally { pendingHandle.dispose(); }
          if (!pendingText) throw executionFault(context,result.error,program,prelude.split('\n').length-1);
          result.error.dispose();
          let pending: { method?: unknown; args?: unknown };
          try { pending = JSON.parse(pendingText); } catch { throw Error('plugin_execution'); }
          if (typeof pending.method !== 'string' || typeof pending.args !== 'string' || !hostMethods.has(pending.method)) throw Error('plugin_invalid');
          if (byteLength(pending.args) > 8192) throw Error('plugin_input');
          if (replayCalls.length >= 8) throw Error('plugin_host_limit');
          let callArgs: unknown;
          try { callArgs = JSON.parse(pending.args); } catch { throw Error('plugin_input'); }
          if (performance.now() > deadline) throw Error('plugin_execution');
          const value = await handle({ method: pending.method as HostCall['method'], args: callArgs });
          const serialized = JSON.stringify(value ?? null);
          if (!serialized || serialized.length > 32768) throw Error('plugin_response');
          replayBytes += serialized.length;
          if (replayBytes > 131072) throw Error('plugin_response');
          replayCalls.push({ method: pending.method, args: pending.args });
          replayValues.push(JSON.parse(serialized) as unknown);
          continue;
        }
        try {
          const pendingHandle = context.getProp(context.global, '__closechatPending');
          let swallowed = false;
          try { swallowed = context.typeof(pendingHandle) === 'string'; } finally { pendingHandle.dispose(); }
          if (swallowed) throw Error('plugin_execution');
          if (context.typeof(result.value) !== 'string') throw Error('plugin_response');
          const text = context.getString(result.value);
          if (text.length > maxResult) throw Error('plugin_response');
          const parsed = JSON.parse(text) as { result?: unknown; logs?: unknown } | null;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('plugin_response');
          const logs: HostLog[] = [];
          for (const entry of Array.isArray(parsed.logs) ? parsed.logs.slice(0, 12) : []) {
            if (!entry || typeof entry !== 'object') continue;
            const log = entry as { level?: unknown; message?: unknown };
            if ((log.level === 'info' || log.level === 'warning' || log.level === 'error')
              && typeof log.message === 'string' && log.message.length > 0 && log.message.length <= 300) {
              logs.push({ level: log.level, message: log.message });
            }
          }
          return { result: parsed.result, logs };
        } finally { result.value.dispose(); }
      } finally { context.dispose(); }
    } finally { runtime.dispose(); }
  }
  throw Error('plugin_host_limit');
}

export async function invokeHostedCommand(program: string, command: string, input: unknown, state: unknown, handle: HostCallHandler, options?: { network?: boolean }): Promise<{ output: unknown; state?: unknown; logs: HostLog[] }> {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(command)) throw Error('plugin_invalid');
  if (!input || JSON.stringify(input).length > 8192) throw Error('plugin_input');
  const args = JSON.stringify([command, input ?? null, state ?? null]);
  if (!args || args.length > 131072) throw Error('plugin_input');
  const { result, logs } = await runHosted(program, 'command', args, handle, 16384, options?.network ? 10_000 : 500);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('plugin_response');
  if (Object.keys(result).some(key => key !== 'output' && key !== 'state')) throw Error('plugin_response');
  const record = result as { output?: unknown; state?: unknown };
  if (record.state !== undefined && JSON.stringify(record.state).length > 65536) throw Error('plugin_response');
  if (JSON.stringify(record.output ?? null).length > 16384) throw Error('plugin_response');
  return { output: record.output ?? null, ...(record.state !== undefined ? { state: record.state } : {}), logs };
}

/** Message hooks only receive JSON facts and the same bounded host bridge. */
export async function invokeHostedHook(program: string, hook: 'message.beforeSend' | 'message.afterSend', input: unknown, handle: HostCallHandler): Promise<{ result?: { allow?: boolean; text?: string }; logs: HostLog[] }> {
  if (hook !== 'message.beforeSend' && hook !== 'message.afterSend') throw Error('plugin_invalid');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('plugin_input');
  const args = JSON.stringify([input]);
  if (!args || args.length > 32768) throw Error('plugin_input');
  const { result, logs } = await runHosted(program, hook === 'message.beforeSend' ? 'beforeSend' : 'afterSend', args, handle, 32768);
  if (result === undefined || result === null) return { logs };
  if (typeof result !== 'object' || Array.isArray(result)) throw Error('plugin_response');
  if (hook === 'message.afterSend') return { logs };
  const record = result as { allow?: unknown; text?: unknown };
  if (Object.keys(record).some(key => key !== 'allow' && key !== 'text')) throw Error('plugin_response');
  if (record.allow !== undefined && typeof record.allow !== 'boolean') throw Error('plugin_response');
  if (record.text !== undefined && (typeof record.text !== 'string' || record.text.length > 16384)) throw Error('plugin_response');
  return { result: { ...(record.allow !== undefined ? { allow: record.allow } : {}), ...(record.text !== undefined ? { text: record.text } : {}) }, logs };
}


const hex=/^#[0-9a-f]{6}$/i;
function short(value:unknown,max:number):value is string {
  return typeof value==='string' && value.length>0 && value.length<=max;
}
/** Inspect the declared server entry points inside a fresh VM without running
 * a command, simulating a send, or providing account and storage bindings. */
export async function checkServerEntry(bundle:Bundle){
  const server=bundle.server;
  if(!server?.program)return;
  const methods=[
    ...(!server.guard||server.validateSend?['activate']:[]),
    ...(server.guard?['protect','inspect']:[]),
    ...(bundle.access?.activeView?['activeView']:[]),
    ...(server.commands?.length?['command']:[]),
    ...(server.hooks??[]).map(h=>h==='message.beforeSend'?'beforeSend':'afterSend'),
  ];
  if(await invoke(server.program,'exports',methods)!==true)throw Error('plugin_execution');
}

export async function activateClient(bundle: Bundle):Promise<ClientBindings> {
  if (!bundle.client?.program) return {};
  const {id,name,version,permissions}=bundle;
  const {program,...client}=bundle.client;
  const activationClient=client.surfaces?{...client,surfaces:client.surfaces.map(surface=>({
    id:surface.id,title:surface.title,...(surface.description?{description:surface.description}:{}),
    ...(surface.icon?{icon:surface.icon}:{}),slot:surface.slot,...(surface.entry?{entry:surface.entry}:{}),
  }))}:client;
  const value=await invoke(program,'activate',{id,name,version,permissions,client:activationClient});
  if (!value || typeof value!=='object' || Array.isArray(value) ||
      Object.keys(value).some(k=>k!=='appearance' && k!=='page' && k!=='bubble' && k!=='interactions')) throw Error('plugin_response');
  const {appearance,page,interactions,bubble}=value as ClientBindings;
  const additions:ClientBindings={};
  if(client.interactions){
    const parsed=interactionSchema.safeParse(interactions);
    if(!parsed.success || !permissions.includes('ui.interaction.v1'))throw Error('plugin_response');
    const {items,status}=parsed.data;
    const ids=new Set<string>();
    for(const item of items){
      const key=item.slot+':'+item.id;
      if(!client.slots.includes(item.slot) || ids.has(key)
        || (!bundle.access && (item.target==='visible'||item.target==='owned'))
        || (item.collection && (!bundle.access?.collection || item.slot!=='chat.toolbar' || item.target!=='owned' || item.recent))
        || (item.target==='none' && ['message.bubble','message.context'].includes(item.slot)))throw Error('plugin_response');
      ids.add(key);
    }
    if(status && !bundle.access?.operations.some(op=>op.kind==='status'&&op.name===status))throw Error('plugin_response');
    additions.interactions=parsed.data;
  }else if(interactions!==undefined)throw Error('plugin_response');
  if(client.slots.includes('message.bubble')){
    const parsed=bubbleBindingSchema.safeParse(bubble);
    if(!parsed.success || !permissions.includes('ui.message.bubble.v1'))throw Error('plugin_response');
    const b=parsed.data;
    const owner=permissions.includes('message.protect.v1');
    if(((b.masked?.badge||b.revealed?.badge)&&!client.slots.includes('message.badge')) || (!owner && (b.masked || b.revealed)) || Boolean(b.feedback)!==Boolean(client.feedback)
      || (b.feedback && (!owner || !permissions.includes('ui.feedback.v1'))))throw Error('plugin_response');
    for(const [style,allowed] of [[b.incoming,'normal'],[b.outgoing,'normal'],[b.masked,'owned'],[b.revealed,'visible']] as const){
      const action=style?.badge?.action;
      if(action && (action==='settings' ? !client.slots.includes('settings.page') : !additions.interactions?.items.some(i=>i.slot==='message.bubble'&&i.target===allowed&&i.id===action)))throw Error('plugin_response');
    }
    if(b.feedback){
      const {preference,...effects}=b.feedback;
      if(Object.values(effects).some(effect=>effect && ('clip' in effect)!==Boolean(client.motion)))throw Error('plugin_response');
    }
    additions.bubble=b;
  }else if(bubble!==undefined)throw Error('plugin_response');
  if (client.page!==undefined ? !short(page,4096) : page!==undefined) throw Error('plugin_response');
  if (client.colors) {
    if (!appearance || !short(appearance.title,80) || !short(appearance.hint,300) ||
        !Array.isArray(appearance.choices) || appearance.choices.length!==client.colors.length) throw Error('plugin_response');
    for (const [index,choice] of appearance.choices.entries()) {
      const [key,label,color]=client.colors[index]!;
      if (choice.id!==key || choice.label!==label || choice.color!==color || !hex.test(color)) throw Error('plugin_response');
      choice.id=id+'/'+key;
      if (!choice.ramp && key===appearance.initial && choice.ramp===undefined) continue;
      if (!choice.ramp) throw Error('plugin_response');
      const levels=Object.entries(choice.ramp);
      if (levels.length!==16 || levels.some(([k,v])=>!/^([1-9]|1[0-6])0$/.test(k) || typeof v!=='string' || !hex.test(v))) throw Error('plugin_response');
    }
    appearance.initial=id+'/'+appearance.initial;
    if (!appearance.choices.some(c=>c.id===appearance.initial)) throw Error('plugin_response');
    return {...additions,appearance:{title:appearance.title,hint:appearance.hint,initial:appearance.initial,choices:appearance.choices},...(page?{page}:{})};
  }
  if (appearance) throw Error('plugin_response');
  return page ? {...additions,page} : additions;
}

export async function runTool(bundle:Bundle,input:string) {
  if (!bundle.client?.program || !bundle.client.page || input.length>4096) throw Error('plugin_input');
  const output=await invoke(bundle.client.program,'run',input);
  if (typeof output!=='string' || output.length>8192) throw Error('plugin_response');
  return output;
}

type MessageFacts={length:number;images:number;forwarded:boolean};
const failures=new Map<string,number>();
export async function validateMessage(bundle:Bundle,facts:MessageFacts) {
  if (!bundle.server?.program) return true;
  const key=bundle.id+'@'+bundle.version;
  if ((failures.get(key)??0)>=3) throw Error('plugin_suspended');
  try {
    const decision=await invoke(bundle.server.program,'activate',facts);
    if (typeof decision!=='boolean') throw Error('plugin_response');
    failures.delete(key);
    return decision;
  } catch (error) {
    if (failures.size>=128) failures.clear();
    failures.set(key,(failures.get(key)??0)+1);
    throw error;
  }
}

/*
 * A command can await one JSON request at a time. Resume the same isolated
 * continuation after each response so credential operations and writes run once.
 * All messages, including the apparent completion, are untrusted guest output.
 */
export async function invokeProtection(program:string, input:unknown,
  handle:(method:string,args:unknown)=>Promise<unknown>):Promise<unknown> {
  const request=JSON.stringify(input);
  if (!request || request.length>32768 || !program || program.length>24576) throw Error('plugin_input');
  const runtime=(await vm()).newRuntime();
  runtime.setMemoryLimit(8*1024*1024);
  runtime.setMaxStackSize(256*1024);
  const context=runtime.newContext();
  const deadline=performance.now()+10000;
  let end=0, remaining=500;
  runtime.setInterruptHandler(()=>performance.now()>=end);
  function evaluate(code:string) {
    const result=context.evalCode(code,'plugin.js',{type:'global'});
    if(result.error)throw executionFault(context,result.error,program);
    try { return context.typeof(result.value)==='string'?context.getString(result.value):''; }
    finally { result.value.dispose(); }
  }
  let code='"use strict";\n'+program+'\n'+
    'let pending, resume; function call(method,args){return new Promise(resolve=>{'+
    'if(resume)throw Error("plugin_execution");resume=resolve;pending=JSON.stringify({method,args});});}'+
    'Promise.resolve(CloseChatExtension.protect('+request+',call)).then('+
    'value=>{pending=JSON.stringify({value})},err=>{pending=JSON.stringify({error:err&&typeof err.message==="string"?err.message:"plugin_execution",frames:err&&typeof err.stack==="string"?err.stack.slice(0,8192):""})});void 0';
  try {
    for(let turn=0;turn<=128;turn++){
      const start=performance.now();
      end=Math.min(start+100,start+remaining,deadline);
      if(start>=end) throw Error('plugin_execution');
      evaluate(code);
      const jobs=runtime.executePendingJobs(256);
      if(jobs.error){jobs.error.dispose();throw Error('plugin_execution');}
      if(runtime.hasPendingJob())throw Error('plugin_host_limit');
      const text=evaluate('pending');
      remaining-=performance.now()-start;
      if(!text || text.length>131072) throw Error('plugin_response');
      const response=JSON.parse(text);
      if(!response || typeof response!=='object' || Array.isArray(response)) throw Error('plugin_response');
      if(typeof response.error==='string'){
        const safe=['access_unconfigured','access_denied','access_passkey','access_unavailable','plugin_conflict','plugin_invalid','plugin_limit','plugin_stale'];
        if(safe.includes(response.error))throw Error(response.error);
        throw new PluginFault('plugin_execution',sourceFrames(response.frames,program));
      }
      if(Object.hasOwn(response,'value')) return response.value;
      if(typeof response.method!=='string' || turn===128) throw Error('plugin_host_limit');
      const data=JSON.stringify((await handle(response.method,response.args)) ?? null);
      if(data.length>262144) throw Error('plugin_response');
      code='(function(fn){resume=pending=undefined;fn(JSON.parse('+JSON.stringify(data)+'));})(resume)';
    }
    throw Error('plugin_host_limit');
  } finally { context.dispose(); runtime.dispose(); }
}

export type ClientHostCall = { method: 'command' | 'passkey.create' | 'passkey.get'; args: unknown };
export type ClientHostHandler = (call: ClientHostCall) => Promise<unknown>;
export type PageEventResult = { state: unknown; form: Record<string, unknown>; notice?: { tone: 'success' | 'info' | 'warning' | 'error'; text: string } };

/** Renders a plugin page from state, form values and host-provided context without any host bridge. */
export async function renderPluginPage(program: string, input: unknown): Promise<PluginView> {
  if (!program || program.length > 24576) throw Error('plugin_size');
  const parsed = viewSchema.safeParse(await invoke(program, 'render', input));
  if (!parsed.success) throw Error('plugin_response');
  return parsed.data;
}

function pageEventResult(value: unknown): PageEventResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('plugin_response');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== 'state' && key !== 'form' && key !== 'notice')) throw Error('plugin_response');
  const stateText = JSON.stringify(record.state ?? null);
  if (stateText === undefined || stateText.length > 65536) throw Error('plugin_response');
  const form = record.form ?? {};
  if (!form || typeof form !== 'object' || Array.isArray(form)) throw Error('plugin_response');
  const formText = JSON.stringify(form);
  if (!formText || formText.length > 32768) throw Error('plugin_response');
  let notice: PageEventResult['notice'];
  if (record.notice !== undefined) {
    const raw = record.notice;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('plugin_response');
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some(key => key !== 'tone' && key !== 'text')) throw Error('plugin_response');
    if (item.tone !== 'success' && item.tone !== 'info' && item.tone !== 'warning' && item.tone !== 'error') throw Error('plugin_response');
    if (typeof item.text !== 'string' || item.text.length < 1 || item.text.length > 200) throw Error('plugin_response');
    notice = { tone: item.tone, text: item.text };
  }
  return { state: record.state ?? null, form: form as Record<string, unknown>, ...(notice ? { notice } : {}) };
}

/** Runs one page event with a bounded asynchronous host bridge for commands and passkeys. */
export async function invokePageEvent(program: string, input: unknown, handle: ClientHostHandler): Promise<PageEventResult> {
  if (!program || program.length > 24576) throw Error('plugin_size');
  const request = JSON.stringify(input);
  if (!request || request.length > 131072) throw Error('plugin_input');
  const runtime = (await vm()).newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const context = runtime.newContext();
  let remaining = 500;
  let end = 0;
  runtime.setInterruptHandler(() => performance.now() >= end);
  function evaluate(code: string) {
    const result = context.evalCode(code, 'plugin.js', { type: 'global' });
    if(result.error)throw executionFault(context,result.error,program);
    try { return context.typeof(result.value) === 'string' ? context.getString(result.value) : ''; }
    finally { result.value.dispose(); }
  }
  let code = '"use strict";\n' + program + '\n'
    + 'var __ccPending=null,__ccResume=null;\n'
    + 'function __ccCall(method,args){return new Promise(function(resolve){if(__ccResume)throw Error("plugin_execution");__ccResume=resolve;__ccPending=JSON.stringify({method:method,args:args});});}\n'
    + 'var __ccHost={command:function(name,input){return __ccCall("command",{name:name,input:input});},passkey:{create:function(options){return __ccCall("passkey.create",options);},get:function(options){return __ccCall("passkey.get",options);}}};\n'
    + 'Promise.resolve(CloseChatExtension.event(' + request + ', __ccHost)).then(function(value){__ccPending=JSON.stringify(value===undefined?{value:null}:{value:value});},function(err){var message=err&&typeof err.message==="string"?err.message:"plugin_execution";if(!/^[a-z][a-z0-9_]{0,40}$/.test(message))message="plugin_execution";__ccPending=JSON.stringify({error:message,frames:err&&typeof err.stack==="string"?err.stack.slice(0,8192):""});});\n'
    + 'void 0';
  try {
    for (let turn = 0; turn <= 16; turn++) {
      if (remaining <= 0) throw Error('plugin_execution');
      const start = performance.now();
      end = start + Math.min(100, remaining);
      evaluate(code);
      const jobs = runtime.executePendingJobs(256);
      if (jobs.error) { jobs.error.dispose(); throw Error('plugin_execution'); }
      if (runtime.hasPendingJob()) throw Error('plugin_host_limit');
      const text = evaluate('__ccPending');
      remaining -= performance.now() - start;
      if (!text || text.length > 131072) throw Error('plugin_response');
      const response = JSON.parse(text) as { value?: unknown; error?: unknown; frames?:unknown; method?: unknown; args?: unknown };
      if (!response || typeof response !== 'object' || Array.isArray(response)) throw Error('plugin_response');
      if (typeof response.error === 'string') throw new PluginFault(response.error,sourceFrames(response.frames,program));
      if (Object.hasOwn(response, 'value')) return pageEventResult(response.value);
      if ((response.method !== 'command' && response.method !== 'passkey.create' && response.method !== 'passkey.get') || turn === 16) throw Error('plugin_host_limit');
      const data = JSON.stringify((await handle({ method: response.method, args: response.args })) ?? null);
      if (!data || data.length > 65536) throw Error('plugin_response');
      code = '(function(fn){__ccResume=__ccPending=null;fn(JSON.parse(' + JSON.stringify(data) + '));})(__ccResume)';
    }
    throw Error('plugin_host_limit');
  } finally { context.dispose(); runtime.dispose(); }
}

/** Validate guest intent independently from the UI, before any host effect. */
export async function interact(bundle:Bundle,item:InteractionItem,phase:'open'|'confirm'|'result'|'cancel',context:unknown) {
  const client=bundle.client;
  if(!client?.interactions || !client.program || !client.slots.includes(item.slot)
    || !bundle.permissions.includes('ui.interaction.v1'))throw Error('plugin_invalid');
  const parsed=interactionReply.safeParse(await invoke(client.program,'interact',{id:item.id,slot:item.slot,phase,context}));
  if(!parsed.success)throw Error('plugin_response');
  const reply=parsed.data;
  const mode=(name:string)=>bundle.access?.operations.find(op=>op.name===name)?.kind;
  if((phase==='result'||phase==='cancel') && reply.kind!=='notice')throw Error('plugin_response');
  if(reply.kind==='conceal' && item.target!=='visible')throw Error('plugin_response');
  const page=reply.kind==='settings'?reply.page:reply.kind==='dialog'?reply.shortcutPage:undefined;
  if(page&&!client.surfaces?.some(s=>s.slot==='settings.page'&&s.pages?.some(p=>p.id===page)))throw Error('plugin_response');
  if(reply.kind==='settings' && (!client.slots.includes('settings.page') || (reply.scoped&&!client.context?.includes('conversations'))))
    throw Error('plugin_response');
  if(reply.kind==='dialog'){
    const kind=reply.operation?mode(reply.operation):undefined;
    if((item.collection && kind!=='view') || (reply.shortcut && (!client.slots.includes('settings.page')||!client.context?.includes('conversations')))
      || (reply.operation && !(item.target==='normal' ? kind==='mark' : item.target==='owned' && (kind==='view'||kind==='release')))
      || (reply.operation && Boolean(reply.field)!==(kind!=='mark'))
      || (reply.key && (mode(reply.key.start)!=='challenge' || !(kind==='view'||kind==='release') ||
        mode(reply.key.finish)!==(kind==='view'?'viewKey':'releaseKey'))))throw Error('plugin_response');
  }
  return reply;
}

export async function renderMotion(bundle:Pick<Bundle,'permissions'|'client'>,clip:string){
  if(!bundle.client?.motion||!bundle.client.program||!bundle.permissions.includes('ui.feedback.v1'))throw Error('plugin_invalid');
  const result=motionScene.safeParse(await invoke(bundle.client.program,'motion',clip));
  if(!result.success)throw Error('plugin_response');
  return result.data;
}

export async function selectProtectedRows(bundle:Bundle,rows:{seq:number;protected_by?:string}[]) {
  if(!bundle.client?.program||!bundle.permissions.includes('message.protect.v1'))throw Error('plugin_invalid');
  const id=bundle.id;
  const result=await invoke(bundle.client.program,'selection',{id,rows}) as {locked:number[];other:number[]};
  const known=new Map(rows.map(row=>[row.seq,row.protected_by]));
  for(const key of ['locked','other'] as const){
    const seqs=result?.[key];
    if(!Array.isArray(seqs)||seqs.length>rows.length||new Set(seqs).size!==seqs.length||
      seqs.some(seq=>!known.has(seq)||known.get(seq)!==(key==='locked'?id:undefined)))throw Error('plugin_response');
  }
  return result;
}
