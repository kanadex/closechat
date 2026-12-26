/*
 * Process counters stay local. Only resource samples, policy state and hourly deltas
 * cross the deployment Redis namespace. Publication never runs on the send path.
 */
import { randomUUID } from 'node:crypto';
import { availableParallelism, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { AccountActivity } from './accounts.ts';
import type { Redis } from 'ioredis';
import type { ChatSample, ChatTelemetry, MessageHour, ProcessSample } from '@closechat/shared/admin';

const hour = 3_600_000;
const liveMs = 40_000;
const retention = 169 * 3600;
const percent = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 1000) / 10;

export class ProcessMeter {
  private previous = { cpu:process.cpuUsage(), elapsed:performance.now(), loop:performance.eventLoopUtilization() };
  private last: ProcessSample | undefined;

  read(): ProcessSample {
    const current = { cpu:process.cpuUsage(), elapsed:performance.now(), loop:performance.eventLoopUtilization() };
    const previous = this.previous;
    const interval = current.elapsed - previous.elapsed;
    if (interval < 500 && this.last) return this.last;
    const capacity = availableParallelism();
    const micros = current.cpu.system - previous.cpu.system + current.cpu.user - previous.cpu.user;
    const memory = process.memoryUsage();
    if (interval >= 500) this.previous = current;
    this.last = {
      at:Date.now(), uptime:Math.floor(process.uptime()), capacity, rss:memory.rss, heap:memory.heapUsed,
      hostMemory:totalmem(), interval:Math.round(interval),
      cpu:interval < 500 ? null : percent(micros / (interval * capacity * 1000)),
      loop:interval < 500 ? null : percent(performance.eventLoopUtilization(current.loop,previous.loop).utilization),
    };
    return this.last;
  }
}

// The first sample for a minute establishes coverage. A lost reply must not
// double count the same process on retry, including the final tick of an hour.
const updateHour = `
local id = ARGV[1]
for i, field in ipairs({'text', 'media'}) do
  local counter = id .. field
  local before = tonumber(redis.call('HGET', KEYS[1], counter) or '0')
  local current = tonumber(ARGV[i+1])
  if current > before then
    redis.call('HINCRBY', KEYS[1], field, current - before)
    redis.call('HSET', KEYS[1], counter, current)
  end
end
if ARGV[4] ~= '' and redis.call('HSETNX', KEYS[1], 'm' .. ARGV[4], '1') == 1 then
  redis.call('HINCRBY', KEYS[1], 'minutes', 1)
end
redis.call('EXPIRE', KEYS[1], ARGV[5])
return 1
`;

type Traffic = {connections:number; media?:ChatSample['media']; sentry?:ChatSample['sentry']; hours:(Omit<MessageHour,'minutes'> & {inbound:number;outbound:number})[]};
function completed(results: [Error | null,unknown][] | null) {
  if (!results || results.some(([error])=>error)) throw Error('telemetry_unavailable');
  return results.map(([,result])=>result);
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function validPercent(value:unknown): value is number | null {
  return value === null || (typeof value === 'number' && value >= 0 && value <= 100);
}
export function parseSample(raw:string, now:number): ChatSample | null {
  if (raw.length > 1024) return null;
  try {
    const { at, uptime, capacity, rss, heap, hostMemory, interval, cpu, loop, connections, media, sentry } = JSON.parse(raw);
    if (![at,uptime,capacity,rss,heap,hostMemory,interval,connections].every(validCount)
        || capacity < 1 || !validPercent(cpu) || !validPercent(loop) || at <= now-liveMs || at > now+5000) return null;
    const result: ChatSample = {at,uptime,capacity,rss,heap,hostMemory,interval,cpu,loop,connections};
    if (sentry && typeof sentry.active === 'boolean' && [sentry.accepted,sentry.failed,sentry.dropped].every(validCount)) {
      const {active,accepted,failed,dropped} = sentry;
      result.sentry = {active,accepted,failed,dropped};
    }
    if (media && ['idle','file','override','retained'].includes(media.state) &&
      (media.version===null || typeof media.version==='string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(media.version)))
      result.media = {state:media.state,version:media.version};
    return result;
  } catch { return null; }
}

export class ChatReporter {
  private readonly id = randomUUID();
  private readonly meter = new ProcessMeter();
  private readonly base: string;
  private running: Promise<void> | undefined;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private readonly redis: Redis;
  private readonly snapshot: () => Traffic;
  private readonly activity:AccountActivity | undefined;
  constructor(redis:Redis, prefix:string, snapshot:()=>Traffic, activity?:AccountActivity) {
    this.activity = activity;
    this.redis = redis;
    this.snapshot = snapshot;
    this.base = prefix + ':telemetry:v1:';
  }

  async publish() {
    if (this.redis.status !== 'ready') return;
    const process = this.meter.read();
    const {connections,hours,media,sentry} = this.snapshot();
    const now = process.at;
    const index = this.base+'live';
    const batch = this.redis.pipeline();
    batch.zremrangebyscore(index,'-inf',now-liveMs);
    batch.zadd(index,now,this.id);
    batch.expire(index,80);
    batch.set(this.base+this.id,JSON.stringify({...process,connections,media,sentry}),'PX',liveMs);
    for (const bucket of hours) {
      const start = Math.floor(bucket.start/hour)*hour;
      const minute = Math.floor((now-start)/60000);
      const writer = start === bucket.start ? this.id : this.id + ':' + bucket.start;
      if (minute < 0 || minute >= 120) continue;
      batch.eval(updateHour,1,this.base+'hour:'+start,writer,bucket.text,bucket.media,
        minute < 60 ? String(minute) : '',retention);
    }
    // Settle both writes before the next tick. A broken hourly counter must
    // not block daily account aggregation, and retries must not overlap.
    const writes = await Promise.allSettled([
      batch.exec().then(completed),
      this.activity?.flush(this.redis,this.id,now,hours),
    ]);
    if (writes.some(write=>write.status==='rejected')) throw Error('telemetry_unavailable');
  }

  start(warn:()=>void) {
    let failing = false;
    const tick = () => {
      if (this.running || this.stopped) return;
      this.running = this.publish().then(()=>{failing=false;},()=>{
        if (!failing) warn();
        failing=true;
      }).finally(()=>{this.running=undefined;});
    };
    if (this.timer || this.stopped) return;
    tick();
    this.timer = setInterval(tick,10_000);
    this.timer.unref();
  }

  async close() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
    try {
      await this.publish();
      if (this.redis.status === 'ready') await this.redis.pipeline()
        .zrem(this.base+'live',this.id).del(this.base+this.id).exec();
    } catch { /* Heartbeat expiry also handles abrupt process exit. */ }
  }
}

export function chatMonitor(redis:Redis,prefix:string) {
  const base = prefix + ':telemetry:v1:';
  let last: {at:number;result:Promise<ChatTelemetry | null>} | undefined;
  async function collect(now:number):Promise<ChatTelemetry | null> {
    if (redis.status !== 'ready') return null;
    const start = Math.floor(now/hour)*hour - 167*hour;
    const query = redis.pipeline();
    query.zrangebyscore(base+'live',now-liveMs,now+5000,'LIMIT',0,65);
    for (let i=0; i<168; i++) query.hmget(base+'hour:'+(start+i*hour),'text','media','minutes');
    const results = await query.exec();
    if (!results || results.length !== 169) return null;
    const [index, ...records] = results;
    const nodes: ChatSample[] = [];
    const ids = index && !index[0] && Array.isArray(index[1]) ? index[1] : null;
    let partialNodes = !ids || ids.length > 64;
    if (ids?.length) {
      const validIds = ids.slice(0,64).filter((id):id is string =>
        typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id));
      if (validIds.length) {
        const batch = redis.pipeline();
        for (const id of validIds) batch.get(base+id);
        const samples = await batch.exec().catch(()=>null);
        for (const [i,id] of validIds.entries()) {
          const result = samples?.[i];
          const value = result && !result[0] ? result[1] : null;
          const sample = typeof value === 'string' && parseSample(value,now);
          if (sample) nodes.push({...sample,instance:id.slice(0,8)});
        }
      }
      partialNodes ||= nodes.length !== ids.length;
    }
    const hours = records.map(([error,values],i):MessageHour=>{
      const startAt = start+i*hour;
      if (!error && Array.isArray(values) && values.length === 3 &&
          values.every(v=>v===null || (typeof v==='string' && /^\d+$/.test(v)) || validCount(v))) {
        const text=Number(values[0]), media=Number(values[1]), minutes=Number(values[2]);
        if ([text,media,minutes].every(validCount) && minutes<=60) return {start:startAt,text,media,minutes};
      }
      return {start:startAt,text:0,media:0,minutes:0,invalid:true};
    });
    nodes.sort((a,b)=>a.instance!.localeCompare(b.instance!));
    return {nodes,hours,...(partialNodes ? {partialNodes:true as const} : {})};
  }
  return (now:number) => {
    if (!last || now < last.at || now-last.at >= 3000) last = {at:now,result:collect(now).catch(()=>null)};
    return last.result;
  };
}
