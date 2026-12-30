/** Share at most two renderers across chat messages, drafts and the sticker picker. */
import type { TileCommand } from './sticker-render-worker.ts';

type Task = { active:boolean; notify:(ok:boolean)=>void };
type PoolEntry = { worker:Worker; tasks:Map<number,Task>; idle?:number };
const workers = new Set<PoolEntry>();
let nextId = 0;

function dispose(entry:PoolEntry) {
  if (!workers.delete(entry)) return;
  clearTimeout(entry.idle);
  entry.worker.terminate();
  for (const task of entry.tasks.values()) task.notify(false);
  entry.tasks.clear();
}

function acquire() {
  // Opening a second layer can pause an uneven number of tasks on each renderer.
  // Balance the running animations, so one worker doesn't inherit the entire featured row.
  const load = (entry:PoolEntry) => Array.from(entry.tasks.values()).filter(task=>task.active).length;
  const least = [...workers].sort((a,b)=>load(a)-load(b) || a.tasks.size-b.tasks.size)[0];
  if (least && (!least.tasks.size || workers.size >= (navigator.hardwareConcurrency >= 4 ? 2 : 1))) return least;
  const worker = new Worker(new URL('./sticker-render-worker.ts',import.meta.url),{type:'module'});
  const entry:PoolEntry = {worker,tasks:new Map()};
  workers.add(entry);
  worker.onmessage = ({data}:MessageEvent<{id:number;ready:boolean}>)=>entry.tasks.get(data.id)?.notify(data.ready);
  worker.onerror = worker.onmessageerror = () => dispose(entry);
  return entry;
}

export function tileCanvas(width:number) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = Math.min(512,Math.ceil(width * devicePixelRatio));
  canvas.style.cssText = 'display:block;width:100%;height:100%';
  return canvas;
}

export function renderTile(host:HTMLElement, width:number, blob:Blob, notify:(ok:boolean)=>void) {
  if (!width || !HTMLCanvasElement.prototype.transferControlToOffscreen) return;
  const canvas = tileCanvas(width);
  const target = canvas.transferControlToOffscreen();
  const entry = acquire();
  const id = ++nextId;
  clearTimeout(entry.idle);
  host.append(canvas);
  const timer = window.setTimeout(()=>notify(false),5000);
  entry.tasks.set(id,{active:true,notify(ok){ clearTimeout(timer); notify(ok); }});
  const release = () => {
    clearTimeout(timer);
    canvas.remove();
    if (!entry.tasks.delete(id) || !workers.has(entry)) return;
    entry.worker.postMessage({id,stop:true} satisfies TileCommand);
    if (!entry.tasks.size) entry.idle = window.setTimeout(()=>dispose(entry),3000);
  };
  try { entry.worker.postMessage({id,blob,canvas:target} satisfies TileCommand,[target]); }
  catch { release(); return; }
  return {
    release,
    play(active:boolean) {
      const task = entry.tasks.get(id);
      if (!task || task.active === active) return;
      task.active = active;
      entry.worker.postMessage({id,active} satisfies TileCommand);
    },
  };
}
