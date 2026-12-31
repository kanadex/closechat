/*
 * Optional interactive front end to the system curl. Keep redirect headers out
 * of the terminal. The output file measures bytes written, including retries.
 * The installer can still bootstrap Node.js with curl's own transfer meter.
 */
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const MiB = 1024 * 1024;
const units = n => (n / MiB).toFixed(2);
const duration = n => {
  if (!Number.isFinite(n)) return '--:--';
  const time = Math.max(0,Math.ceil(n));
  const parts = [Math.floor(time / 60) % 60,time % 60];
  if (time >= 3600) parts.unshift(Math.floor(time / 3600));
  return parts.map(part=>String(part).padStart(2,'0')).join(':');
};

export function progressLine(done,total,speed,columns,elapsed) {
  const fraction = total ? Math.min(done / total,1) : 0;
  const percent = total ? Math.floor(fraction*100)+'%' : '--%';
  const rate = speed>=MiB ? units(speed)+' MiB/s' : (speed/1024).toFixed(1)+' KiB/s';
  const remaining = elapsed!=null ? duration(elapsed) : total && speed ? duration((total-done)/speed) : '--:--';
  const amount = units(done)+(total?'/'+units(total):'')+' MiB';
  const prefix = '  '+percent.padStart(4);
  const suffix = '  '+amount.padStart(16)+'  '+rate.padStart(12)+(elapsed!=null?'  in  ':'  ETA ')+remaining;
  const width = Math.min(40,columns-prefix.length-suffix.length-6);
  if (width<8) {
    const choices=[prefix+suffix,percent+' '+units(done)+'M '+rate+' '+remaining,percent+' '+rate,percent];
    return choices.find(line=>line.length<columns)??'';
  }
  const full = Math.floor(fraction*width);
  const bar = '='.repeat(full)+(full<width?'>':'');
  return prefix+'  ['+bar.padEnd(width)+']'+suffix;
}

async function transfer() {
  const [target,expected,url,...flags] = process.argv.slice(2);
  const stream=process.stderr;
  const ansi=stream.isTTY && process.env.TERM!=='dumb';
  const color=ansi && !process.env.NO_COLOR;
  const format='%{remote_ip} %{remote_port} %{http_code} %{size_download} %{speed_download} %{time_total}';
  const child=spawn(process.platform==='win32'?'curl.exe':'curl',[
    ...flags,'-sSv','-o',target,'--write-out',format,url,
  ],{stdio:['ignore','pipe','pipe'],windowsHide:true});
  let total=Number(expected), peer='', status='', summary='', partial='', active=false;
  let previous=0, speed=0, tick=performance.now(), interrupted=0;
  const erase=()=>{ if (active) stream.write('\r\x1b[2K'); active=false; };
  const line=message=>{ erase(); stream.write('  '+message+'\n'); };
  const render=()=>{
    if (!ansi || interrupted) return;
    const size=statSync(target,{throwIfNoEntry:false})?.size??0;
    const now=performance.now();
    if (size<previous) speed=0;
    const sample=Math.max(0,size-previous)*1000/Math.max(1,now-tick);
    speed=speed ? speed*.65 + sample*.35 : sample;
    previous=size;
    tick=now;
    if (!size) return;
    const view=progressLine(size,total,speed,stream.columns||80);
    stream.write('\r\x1b[2K'+(color?'\x1b[36m'+view+'\x1b[0m':view));
    active=true;
  };
  const endpoint=new URL(url);
  const clock=()=>new Date().toTimeString().slice(0,8);
  const step=message=>stream.write('['+clock()+'] [CloseChat] '+(color?'\x1b[36m'+message+'\x1b[0m':message)+'\n');
  step('正在下载 '+endpoint.pathname.split('/').at(-1));
  line(endpoint.href);
  let response='', type='', length=0, details=false;
  function body() {
    if (details || status!=='200') return;
    details=true;
    if (length) total=length;
    const count=length ? length+' 字节  ('+units(length)+' MiB)' : total ? '预计 '+units(total)+' MiB' : '分块传输';
    line('长度  '+count+(type?'  '+type:''));
    line('保存  '+target);
  }
  function header(value) {
    const text=value.trimEnd();
    const address=/^\* +IPv[46]: ([0-9a-f:., ]+)$/i.exec(text);
    const connected=/^\* (?:Connected to|Established connection to) (\S+) \(([0-9a-f:.]+)\)? port (\d+)/i.exec(text);
    const reply=/^< (HTTP\/[\d.]+) (\d{3})(?: ([a-zA-Z ]+))?/i.exec(text);
    const size=/^< content-length:\s*(\d+)/i.exec(text);
    const mime=/^< content-type:\s*([\w.+-]+\/[\w.+-]+)/i.exec(text);
    if (address) line('解析  '+address[1]);
    if (connected) {
      const [,name,ip,port]=connected;
      peer=(ip.includes(':')?'['+ip+']':ip)+':'+port;
      line('连接  '+(/^[\w.-]+$/.test(name) && name!==ip?name+'  ':'')+peer);
    }
    if (reply && !/connection established/i.test(text)) {
      status=reply[2];
      response=reply[1]+'  '+status+(reply[3]?' '+reply[3]:'');
      line('响应  '+response);
      type=''; length=0; details=false;
    }
    if (size) length=Number(size[1]);
    if (mime) type=mime[1];
    if (text==='<') body();
  }
  child.stderr.setEncoding('utf8').on('data',data=>{
    const lines=(partial+data).split(/\r?\n/);
    partial=lines.pop().slice(0,4096);
    for (const item of lines) header(item);
  });
  child.stdout.setEncoding('utf8').on('data',data=>{summary+=data;});
  const stop=signal=>{
    interrupted=signal==='SIGINT'?130:143;
    if (child.exitCode===null) child.kill();
  };
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.on(signal,stop);
  const timer=setInterval(render,200);
  if (ansi) stream.write('\x1b[?25l');
  try {
    const code=await new Promise(resolve=>{
      child.on('error',()=>resolve(127));
      child.on('close',(rc,signal)=>resolve(signal?130:rc));
    });
    if (interrupted || code) {
      if (!interrupted) line('curl  '+code);
      process.exitCode=interrupted||code;
      return;
    }
    const [ip,port,http,size,rate,elapsed]=summary.trim().split(/\s+/);
    if (!peer) line('连接  '+(ip.includes(':')?'['+ip+']':ip)+':'+port);
    if (!status) { status=http; line('响应  HTTP '+http); }
    body();
    erase();
    if (ansi) stream.write(progressLine(Number(size),total||Number(size),Number(rate),stream.columns||80,Number(elapsed))+"\n");
    if (!ansi) line('传输  '+units(Number(size))+' MiB   '+units(Number(rate))+' MiB/s   '+Number(elapsed).toFixed(2)+' s');
  } finally {
    clearInterval(timer);
    erase();
    if (ansi) stream.write('\x1b[?25h');
    for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.off(signal,stop);
  }
}

// Node 23 and early 24 lack import.meta.main. TMPDIR may pass through a symlink.
if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  await transfer();
}
