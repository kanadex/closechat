/** A guest controls its exception and may replace Error.stack. Keep only locations
 * inside the actual compiled file. Never serialize the exception, its message,
 * the calling arguments, an absolute URL or the host's own JS stack. */
import { TraceMap,originalPositionFor } from '@jridgewell/trace-mapping';
import type { DebugMap } from '../shared/src/plugins.ts';

export function mappedFrames(error:unknown,file:'server.js'|'client.js',map?:DebugMap){
  const frames=framesOf(error).map(line=>line.replace('(plugin.js:', '('+file+':'));
  if(!frames.length||!map)return frames;
  try{
    const trace=new TraceMap({version:3,names:[],sources:map.sources,mappings:map.mappings});
    return frames.map(frame=>{
      const pos=/\.js:(\d+):(\d+)\)$/.exec(frame);
      if(!pos)return frame;
      const original=originalPositionFor(trace,{line:Number(pos[1]),column:Number(pos[2])-1});
      if(!original.source||original.source==='sdk-entry.js'||original.line===null||original.column===null||
        !map.sources.includes(original.source)||original.line<1||original.column<0||
        !/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.[cm]?[jt]sx?$/.test(original.source))return frame;
      return frame+' → '+original.source+':'+original.line+':'+(original.column+1);
    });
  }catch{return frames;}
}

export class PluginFault extends Error {
  readonly frames:string[];
  constructor(code:string,frames:string[]){
    super(code);
    this.frames=frames;
  }
}
export const framesOf=(error:unknown)=>error instanceof PluginFault?error.frames:[];
export function sourceFrames(raw:unknown,program:string,prefix=1,file='plugin.js'){
  if(typeof raw!=='string'||!program)return [];
  const lines=program.split(/\r\n?|\n/);
  const result:string[]=[];
  for(const line of raw.slice(0,8192).split('\n',32)){
    const hit=/^\s*at (?:(?:async )?([A-Za-z_$][\w$]{0,47}|<anonymous>|<eval>) \()?plugin\.js:(\d{1,7}):(\d{1,7})\)?\s*$/.exec(line);
    if(!hit)continue;
    const lineno=Number(hit[2])-prefix,column=Number(hit[3]);
    const source=lines[lineno-1];
    if(!source||!column||column>source.length+1)continue;
    const name=hit[1];
    const label=name&&!name.startsWith('<')&&program.includes(name)?name:'<anonymous>';
    result.push('at '+label+' ('+file+':'+lineno+':'+column+')');
    if(result.length===8)break;
  }
  return result;
}

// Persist continuation lines in existing bounded audit rows. Include the
// operation's request prefix and frame ordinal even when timestamps tie.
export function diagnosticLines(error:unknown,file:'server.js'|'client.js',version:string,id:string,map?:DebugMap){
  return mappedFrames(error,file,map).map((frame,i)=>'#'+id.slice(0,12)+' · v'+version+' · '+(i+1)+' '+frame);
}
