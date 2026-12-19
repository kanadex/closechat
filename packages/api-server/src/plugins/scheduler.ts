/*
 * Scheduled server plugin tasks run one at a time per plugin task. The host
 * re-reads the registry on every tick so disable, removal and version changes
 * take effect without a restart; missed intervals never queue up.
 */
type TaskHost = {
  ready: boolean;
  read(): Promise<{ items: readonly { enabled: boolean; policy?:string; bundle: { id: string;version?:string; server?: { tasks?: readonly { name: string; every: number;command?:string }[] | undefined } | undefined } }[] }>;
  runTask(pluginId: string, taskName: string, scheduledAt: number, signal?:AbortSignal): Promise<unknown>;
  note(source: string, message: string, level?: 'info' | 'warning' | 'error'): Promise<void>;
};

export function startPluginScheduler(host: TaskHost, intervalMs = 5000, now = () => Date.now()) {
  const schedules = new Map<string, { every: number; next: number; signature:string }>();
  const running = new Map<string,AbortController>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  let unavailable = false;
  const overlapping = new Set<string>();
  const note = (id:string,message:string,level:'info'|'warning'='info') =>
    host.note(id,message,level).catch(()=>undefined);

  async function tick(at: number) {
    if (!host.ready) {
      for(const c of running.values())c.abort();
      schedules.clear();
      return;
    }
    let items;
    try { ({ items } = await host.read()); } catch {
      if(!unavailable)await note('host','任务目录读取失败，暂停本轮调度','warning');
      unavailable=true;
      return;
    }
    if(unavailable)await note('host','任务目录读取恢复');
    unavailable=false;
    const wanted = new Map<string, { pluginId: string; taskName: string }>();
    for (const item of items) {
      if (!item.enabled||item.policy==='forbidden') continue;
      for (const task of item.bundle.server?.tasks ?? []) {
        const key = item.bundle.id + ':' + task.name;
        wanted.set(key, { pluginId: item.bundle.id, taskName: task.name });
        const current = schedules.get(key);
        const signature=[item.bundle.version,task.command,task.every].join('/');
        if (!current || current.signature!==signature) {
          running.get(key)?.abort();
          schedules.set(key, { signature,every: task.every, next: at + task.every * 1000 });
          await note(item.bundle.id,'调度已登记 · '+task.name+' · '+task.every+' s');
        }
      }
    }
    for (const key of [...schedules.keys()]) if (!wanted.has(key)) {
      running.get(key)?.abort();
      schedules.delete(key);
      overlapping.delete(key);
      await note(key.split(':')[0]!,'调度已移除 · '+key.split(':')[1]);
    }
    for (const [key, schedule] of schedules) {
      if (schedule.next > at) continue;
      schedule.next = at + schedule.every * 1000;
      const target = wanted.get(key);
      if (!target) continue;
      if (running.has(key)) {
        if(!overlapping.has(key))await note(target.pluginId,'上轮任务尚未结束，跳过 · '+target.taskName,'warning');
        overlapping.add(key);
        continue;
      }
      const controller=new AbortController();
      running.set(key,controller);
      void host.runTask(target.pluginId, target.taskName, at,controller.signal)
        .catch(error => {
          const code = error instanceof Error ? error.message : '';
          if(code==='plugin_task_busy')return host.note(target.pluginId,'其他进程正在执行，跳过 · '+target.taskName);
          if (code === 'plugin_storage_missing' || code === 'plugin_disabled') return undefined;
          return host.note(target.pluginId, '定时任务运行失败：' + target.taskName, 'warning').catch(() => undefined);
        })
        .finally(() => { running.delete(key); overlapping.delete(key); });
    }
  }

  async function guardedTick() {
    if (busy) return;
    busy = true;
    try { await tick(now()); } finally { busy = false; }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => { void guardedTick().catch(() => undefined); }, intervalMs);
      timer.unref?.();
    },
    stop() {
      for(const controller of running.values())controller.abort();
      schedules.clear();
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
