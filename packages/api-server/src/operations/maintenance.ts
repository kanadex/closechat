import { setTimeout as delay } from 'node:timers/promises';
import type { SpawnSyncReturns } from 'node:child_process';

// Only the CLI's structured diagnostics are safe to display. Driver stderr can
// include credentials, connection strings or the contents of a configuration file.
export function preparationError(step:string,result:SpawnSyncReturns<string>) {
  const code=(result.error as NodeJS.ErrnoException|undefined)?.code;
  if (code==='ETIMEDOUT') return step+' 超时。';
  if (code || result.signal) return step+' 失败（'+(code || result.signal)+'）。';
  const failure=step+' 未通过（退出码 '+result.status+'）';
  if (!step.startsWith('clct ')) return failure+'。检查网络和依赖源，或指定 --registry。';
  try {
    const source=step==='clct config validate' && result.stdout.trim() ? result.stdout : result.stderr;
    const detail=JSON.parse(source.trim().split('\n').at(-1)!);
    if (detail.code===result.status && typeof detail.message==='string') return failure+'\n  '+detail.message;
    if (step==='clct config validate' && detail.valid===false && detail.fields) {
      const lines=Object.entries(detail.fields).map(([key,reason])=>'  '+key+'  '+reason);
      if (lines.length) return [failure,...lines].join('\n');
    }
  } catch { /* No structured response if Node failed to start. */ }
  return failure+'。子进程未返回有效的诊断信息。';
}

export function maintenanceAction({current,order,same,portable,repair,upgrade}:{
  current:boolean;order:number;same:boolean;portable:boolean;repair:boolean;upgrade:boolean;
}) {
  if (!current) return 'install';
  if (order<0) return 'older';
  if (order>0) return 'upgrade';
  if (!same) return 'replace';
  return upgrade || portable && !repair?'unchanged':'repair';
}

export type ServiceRole = 'chat' | 'admin';
export type ManagedService = {
  role:ServiceRole;
  stop:()=>void | Promise<void>;
  start:()=>void | Promise<void>;
  healthy:()=>Promise<boolean>;
};

type Maintenance = {
  services:ManagedService[];
  stopped:()=>Promise<void>;
  activate:()=>void;
  verify:()=>void;
  restore:()=>void;
  report:(message:string)=>void;
  signal:AbortSignal;
  timeout?:number;
};

const names = {chat:'聊天服务',admin:'管理服务'};

// Only jobs that were running when the operator confirmed the update participate.
// Program rollback never rewrites the instance or attempts to undo DDL.
export async function switchProgram({
  services, stopped, activate, verify, restore, report, signal, timeout=30000,
}:Maintenance) {
  const paused:ManagedService[]=[];
  const started:ManagedService[]=[];
  let switched=false;
  const message=(error:unknown)=>error instanceof Error?error.message:String(error);
  async function idle() {
    const until=Date.now()+(paused.length?timeout:0);
    for (;;) {
      try { await stopped(); return; }
      catch (error) {
        if (Date.now()>=until) throw error;
        await delay(300);
      }
    }
  }
  async function resume(job:ManagedService,recovering=false) {
    report('正在启动'+names[job.role]);
    await job.start();
    const until=Date.now()+timeout;
    do {
      if (!recovering) signal.throwIfAborted();
      if (await job.healthy()) {
        report(names[job.role]+'已就绪');
        return;
      }
      if (Date.now()>=until) throw Error(names[job.role]+'未通过健康检查');
      await delay(500);
    } while (true);
  }
  try {
    for (const job of [...services].reverse()) {
      signal.throwIfAborted();
      report('正在停止'+names[job.role]);
      paused.unshift(job);
      await job.stop();
    }
    await idle();
    signal.throwIfAborted();
    activate();
    switched=true;
    verify();
    for (const job of paused) {
      signal.throwIfAborted();
      started.push(job);
      await resume(job);
    }
    signal.throwIfAborted();
  } catch (error) {
    const reason=message(error);
    if (switched) {
      report('切换失败，正在恢复原版本');
      try {
        for (const job of started.reverse()) await job.stop();
        await idle();
        restore();
      } catch (recovery) {
        throw Error(reason+'。未能安全恢复原版本，运行 clct status 核对当前版本和服务。'+message(recovery));
      }
    }
    const failures:string[]=[];
    for (const job of paused) {
      try { await resume(job,true); }
      catch (failure) { failures.push(message(failure)); }
    }
    if (failures.length) throw Error(reason+'。原版本仍在使用，请运行 clct service status 核对。'+failures.join('。'));
    if (!switched && !paused.length) throw error;
    throw Error(reason+'。'+(switched?'已恢复原版本。':'未切换版本。')+(paused.length?'原服务已就绪。':''));
  }
}
