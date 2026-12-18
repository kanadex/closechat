/*
 * Scheduled server plugin tasks run one at a time per plugin task. The host
 * re-reads the registry on every tick so disable, removal and version changes
 * take effect without a restart; missed intervals never queue up.
 */
type TaskHost = {
  ready: boolean;
  read(): Promise<{ items: readonly { enabled: boolean; bundle: { id: string; server?: { tasks?: readonly { name: string; every: number }[] | undefined } | undefined } }[] }>;
  runTask(pluginId: string, taskName: string, scheduledAt: number): Promise<unknown>;
  note(source: string, message: string, level?: 'info' | 'warning' | 'error'): Promise<void>;
};

export function startPluginScheduler(host: TaskHost, intervalMs = 5000, now = () => Date.now()) {
  const schedules = new Map<string, { every: number; next: number }>();
  const running = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;

  async function tick(at: number) {
    if (!host.ready) return;
    let items;
    try { ({ items } = await host.read()); } catch { return; }
    const wanted = new Map<string, { pluginId: string; taskName: string }>();
    for (const item of items) {
      if (!item.enabled) continue;
      for (const task of item.bundle.server?.tasks ?? []) {
        const key = item.bundle.id + ':' + task.name;
        wanted.set(key, { pluginId: item.bundle.id, taskName: task.name });
        const current = schedules.get(key);
        if (!current || current.every !== task.every) schedules.set(key, { every: task.every, next: at + task.every * 1000 });
      }
    }
    for (const key of [...schedules.keys()]) if (!wanted.has(key)) schedules.delete(key);
    for (const [key, schedule] of schedules) {
      if (schedule.next > at) continue;
      schedule.next = at + schedule.every * 1000;
      if (running.has(key)) continue;
      const target = wanted.get(key);
      if (!target) continue;
      running.add(key);
      void host.runTask(target.pluginId, target.taskName, at)
        .catch(error => {
          const code = error instanceof Error ? error.message : '';
          if (code === 'plugin_storage_missing' || code === 'plugin_disabled') return undefined;
          return host.note(target.pluginId, '定时任务运行失败：' + target.taskName, 'warning').catch(() => undefined);
        })
        .finally(() => { running.delete(key); });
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
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
