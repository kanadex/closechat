/*
 * Deployment-local account activity. The chat process coalesces committed
 * events, Redis merges independent workers, and management reads only counts.
 * No account lookup, device list or per-user event log is exposed.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { ActivityDay, DeploymentActivity } from '@closechat/shared/admin';
import { localDayStart, resolveTimeZone } from '@closechat/shared/time-format';

// Only UTC can reuse the original UTC aggregates. Their per-day unique counts cannot be split.
const timeZone = resolveTimeZone();
export const activityNamespace = (prefix:string) => prefix + ':activity:v1:' + (timeZone === 'UTC' ? '' : timeZone + ':');
const fields = ['active','senders','readers','text','media','inbound','outbound','minutes','loss','last'];
type Bucket = Pick<ActivityDay,'start'|'text'|'media'|'inbound'|'outbound'>;
type Pending = { events:Map<string,number>; loss:boolean };

// Bits 1 and 2 record sending and reading. Late deliveries may update yesterday's
// counts but must never move the rolling window's last active date backwards.
const merge = `
local date = tonumber(ARGV[1])
local active, senders, readers = 0, 0, 0
for i = 4, #ARGV, 2 do
  local id = ARGV[i]
  local before = tonumber(redis.call('HGET',KEYS[1],id) or '0')
  local after = bit.bor(before,tonumber(ARGV[i+1]))
  if before ~= after then
    redis.call('HSET',KEYS[1],id,after)
    if before == 0 then active = active + 1 end
    if bit.band(before,1) ~= bit.band(after,1) then senders = senders + 1 end
    if bit.band(before,2) ~= bit.band(after,2) then readers = readers + 1 end
  end
  local last = redis.call('ZSCORE',KEYS[3],id)
  if not last or tonumber(last) < date then redis.call('ZADD',KEYS[3],date,id) end
end
redis.call('HINCRBY',KEYS[2],'active',active)
redis.call('HINCRBY',KEYS[2],'senders',senders)
redis.call('HINCRBY',KEYS[2],'readers',readers)
redis.call('PEXPIREAT',KEYS[1],ARGV[2])
redis.call('PEXPIREAT',KEYS[2],ARGV[3])
redis.call('PEXPIRE',KEYS[3],2678400000)
return active
`;

// Preserve a high-water mark per process/hour. Resubmitting a pipeline after a
// timeout cannot add the same bytes twice. Only observed minutes count as coverage.
const sample = `
local key = KEYS[1]
local date = tonumber(ARGV[1])
if ARGV[2] == '1' then redis.call('HSET',key,'loss',1) end
if ARGV[3] ~= '' then
  local at = tonumber(ARGV[3])
  if at > tonumber(redis.call('HGET',key,'last') or '0') then redis.call('HSET',key,'last',at) end
  local minute = math.floor((at-date)/60000)
  if redis.call('HSETNX',key,'m'..minute,1) == 1 then redis.call('HINCRBY',key,'minutes',1) end
  local old = redis.call('ZRANGEBYSCORE',KEYS[2],'-inf','('..(ARGV[4]),'LIMIT',0,512)
  if #old > 0 then redis.call('ZREM',KEYS[2],unpack(old)) end
end
for i = 6, #ARGV, 5 do
  for n,field in ipairs({'text','media','inbound','outbound'}) do
    local counter = ARGV[i]..field
    local before = tonumber(redis.call('HGET',key,counter) or '0')
    local value = tonumber(ARGV[i+n])
    if value > before then
      redis.call('HINCRBY',key,field,value-before)
      redis.call('HSET',key,counter,value)
    end
  end
end
redis.call('PEXPIREAT',key,ARGV[5])
return 1
`;

export class AccountActivity {
  private readonly pending = new Map<number,Pending>();
  private readonly key: Buffer;
  private readonly base:string;
  private readonly limit:number;

  constructor(secret:string, prefix:string, limit=20_000) {
    this.base = activityNamespace(prefix);
    this.key = createHmac('sha256',secret).update(this.base+'account').digest();
    this.limit = limit;
  }

  private bucket(date:number) {
    let bucket = this.pending.get(date);
    if (!bucket) {
      bucket = {events:new Map(),loss:false};
      this.pending.set(date,bucket);
      for (const older of this.pending.keys()) if (older < localDayStart(date,-1)) this.pending.delete(older);
    }
    return bucket;
  }

  private retired = false;

  // A new install must never create an empty v1 day on the reporter's first tick.
  usePersistentStore() {
    this.retired = true;
  }

  private member(account: string) {
    return createHmac('sha256',this.key).update(account.toLowerCase()).digest('base64url');
  }

  async archive(redis: Redis, at: number) {
    if (!this.retired) {
      if ([...this.pending.values()].some(day=>day.events.size || day.loss)) await this.flush(redis,'handoff',at,[]);
      this.usePersistentStore();
    }
    const batch = redis.pipeline();
    const today = localDayStart(at);
    for (let i=29;i>=0;i--) batch.hmget(this.base+'day:'+localDayStart(today,-i),...fields);
    const result = await batch.exec();
    if (!result) throw Error('activity_unavailable');
    const days: ReturnType<typeof parseDay>[] = [];
    let invalid = 0;
    for (const [i,[error,values]] of result.entries()) {
      if (error) throw error;
      if (!Array.isArray(values) || values.every(value=>value===null)) continue;
      try { days.push(parseDay(values,localDayStart(today,i-29),at)); }
      catch { invalid++; }
    }
    if (!days.length) return { source:'',days,invalid };
    // A prefix can exist on several independent Redis servers. Keep a random
    // source identity there for longer than any v1 key, without changing v1 data.
    const key = this.base+'archive-source';
    await redis.set(key,randomUUID(),'EX',62*86400,'NX');
    const source = await redis.get(key);
    if (!source || !/^[a-f0-9-]{36}$/.test(source)) throw Error('activity_source');
    return { source,days,invalid };
  }

  async membership(redis: Redis, accounts: string[], dates: number[]) {
    const ids = accounts.map(id=>this.member(id));
    const batch = redis.pipeline();
    for (const date of dates) batch.hmget(this.base+'members:'+date,...ids);
    for (const id of ids) batch.zscore(this.base+'last',id);
    const result = await batch.exec();
    if (!result || result.some(([error])=>error)) throw Error('activity_unavailable');
    return dates.map((date,i)=>{
      const flags = result[i]![1] as (string|null)[];
      return ids.map((_,j)=>{
        const mask = Number(flags[j]);
        if (mask===1 || mask===2 || mask===3) return mask;
        return Number(result[dates.length+j]![1])===date ? 4 : 0;
      });
    });
  }

  record(account:string, kind:'send'|'read', at=Date.now()) {
    if (this.retired) return;
    const bucket = this.bucket(localDayStart(at));
    const id = this.member(account);
    const before = bucket.events.get(id) ?? 0;
    if (!before && bucket.events.size >= this.limit) { bucket.loss=true; return; }
    bucket.events.set(id,before | (kind === 'send' ? 1 : 2));
  }

  async flush(redis:Redis, instance:string, at:number, hours:readonly Bucket[]) {
    if (this.retired) return;
    const today = localDayStart(at);
    this.bucket(today);
    const batch = redis.pipeline();
    const delivered: [Pending, [string,number][]][] = [];
    for (const [date,pending] of this.pending) {
      if (date < localDayStart(today,-1) || date > today) continue;
      const entries = Array.from(pending.events);
      const summary = this.base+'day:'+date;
      const last = this.base+'last';
      for (let i=0; i<entries.length; i+=256) {
        batch.eval(merge,3,this.base+'members:'+date,summary,last,date,localDayStart(date,2),localDayStart(date,31),...entries.slice(i,i+256).flat());
      }
      const counters = hours.filter(h=>localDayStart(h.start)===date)
        .flatMap(h=>[instance+':'+h.start+':',h.text,h.media,h.inbound,h.outbound]);
      if (entries.length || counters.length || date===today || pending.loss) {
        batch.eval(sample,2,summary,last,date,pending.loss?'1':'0',date===today?at:'',
          localDayStart(date,-29),localDayStart(date,31),...counters);
      }
      delivered.push([pending,entries]);
    }
    const result = await batch.exec();
    if (!result || result.some(([error])=>error)) throw Error('activity_write_failed');
    for (const [pending,entries] of delivered) {
      for (const [id,flags] of entries) {
        if (pending.events.get(id) === flags) pending.events.delete(id);
      }
    }
  }
}

function count(raw:unknown):number {
  if (raw === null) return 0;
  if (typeof raw !== 'number' && !(typeof raw==='string' && /^\d+$/.test(raw))) throw Error('activity_invalid');
  const value=Number(raw);
  if (!Number.isSafeInteger(value) || value<0) throw Error('activity_invalid');
  return value;
}

function parseDay(row:unknown,start:number,at:number, historical=false) {
  if (!Array.isArray(row) || row.length!==fields.length) throw Error('activity_invalid');
  const [active,senders,readers,text,media,inbound,outbound,minutes,loss,last] = row.map(count) as
    [number,number,number,number,number,number,number,number,number,number];
  const duration=(localDayStart(start,1)-start)/60_000;
  if (senders>active || readers>active || (!historical && active>senders+readers) || minutes>duration || loss>1 ||
      (minutes>0)!==(last>0) || last && (localDayStart(last)!==start || last>at+5000)) throw Error('activity_invalid');
  const expected=Math.min(duration,Math.floor((at-start)/60000)+1);
  const record={start,active,senders,readers,text,media,inbound,outbound,minutes,incomplete:!!loss || minutes<expected};
  return {record,last};
}

export function readActivity(at:number, rows:unknown[], archived = new Set<number>()): DeploymentActivity {
  if (rows.length !== 33) throw Error('activity_invalid');
  const today = localDayStart(at);
  let lastSample:number|null = null;
  const days = rows.slice(0,30).map((row,i):ActivityDay=>{
    const start=localDayStart(today,i-29);
    try {
      const {record,last}=parseDay(row,start,at,archived.has(start));
      if (last) lastSample=last;
      return record;
    } catch {
      return {start,invalid:true,incomplete:true,active:0,senders:0,readers:0,text:0,media:0,inbound:0,outbound:0,minutes:0};
    }
  });
  if (days.every(d=>d.invalid)) throw Error('activity_invalid');
  // The rolling index may have been evicted independently of the daily records.
  // Isolate an untrustworthy count and leave the other dates usable.
  const recent = (length:number,value:unknown) => {
    const window=days.slice(-length);
    if (!window.some(d=>d.minutes || d.active)) return null;
    try {
      const total=count(value);
      if (count(rows[30])!==days[29]!.active || total<Math.max(...window.map(d=>d.active)) ||
          total>window.reduce((sum,d)=>sum+d.active,0)) return null;
      return total;
    } catch { return null; }
  };
  const weekly=recent(7,rows[31]), monthly=recent(30,rows[32]);
  const conflict=monthly!==null && weekly!==null && weekly>monthly;
  return {timeZone,observedAt:at,lastSample,days,weekly:conflict?null:weekly,monthly:conflict?null:monthly};
}

type Business = import('mysql2/promise').Pool;
type Row = import('mysql2/promise').RowDataPacket;

export async function persistentReport(pool: Business, now: number) {
  const today = localDayStart(now);
  const [rows] = await pool.execute<Row[]>(`SELECT day_ms,active,senders,readers,text_count,media_count,inbound,outbound,
    samples,last_sample,latest,attachments,read_count,added,removed,minutes,estimate,sketch_seen
    FROM activity_totals WHERE zone=? AND day_ms BETWEEN ? AND ?`,[timeZone,localDayStart(today,-29),today]);
  const [archives] = await pool.execute<Row[]>(`SELECT day_ms, MAX(active) active, MAX(senders) senders, MAX(readers) readers,
    MAX(text_count) text_count, MAX(media_count) media_count, MAX(inbound) inbound, MAX(outbound) outbound,
    MAX(samples) samples, MAX(last_sample) last_sample
    FROM activity_history WHERE zone=? AND day_ms BETWEEN ? AND ? GROUP BY day_ms`,[timeZone,localDayStart(today,-29),today]);
  if (!rows.length && !archives.length) return;
  const archived = new Map(archives.map(row=>[Number(row.day_ms),row]));
  const byDate = new Map(rows.map(row => [Number(row.day_ms),row]));
  const input: unknown[] = [];
  for (let i=29; i>=0; i--) {
    const date = localDayStart(today,-i);
    const row = byDate.get(date);
    const older = archived.get(date);
    const floor = (key:string) => Math.max(count(row?.[key] ?? null),count(older?.[key] ?? null));
    input.push(['active','senders','readers','text_count','media_count','inbound','outbound','samples'].map(floor)
      .concat(older ? 1 : 0, floor('last_sample')));
  }
  for (const length of [1,7,30]) {
    input.push(rows.reduce((sum,row) => Number(row.day_ms)>=localDayStart(today,1-length) ? sum+count(row.latest) : sum,0));
  }
  const report = readActivity(now,input,new Set(archived.keys()));
  if (archives.length) {
    report.monthly=null;
    if (report.days.slice(-7).some(day=>archived.has(day.start))) report.weekly=null;
  }
  for (const item of report.days) {
    if (archived.has(item.start)) item.historical=true;
    const row = byDate.get(item.start);
    if (!row || item.invalid) continue;
    item.extra = { attachments: count(row.attachments), reads: count(row.read_count), added: count(row.added),
      removed: count(row.removed), minutes: count(row.minutes),
      estimate: count(row.sketch_seen)===item.active ? count(row.estimate) : null };
  }
  const [logs] = await pool.execute<Row[]>(`SELECT at_ms,events,duration_ms FROM activity_flushes
    WHERE zone=? ORDER BY at_ms DESC LIMIT 20`, [timeZone]);
  report.flushes = logs.map(row => ({at:count(row.at_ms), events:count(row.events), duration:count(row.duration_ms)}));
  return report;
}

export function activityReport(redis:Redis,prefix:string,pool?:Business) {
  const base=activityNamespace(prefix);
  let cached:{at:number; result:Promise<DeploymentActivity>} | undefined;
  let lastGood:DeploymentActivity|undefined;
  async function query(now:number) {
    if (pool) {
      try {
        const report = await persistentReport(pool,now);
        if (report) {
          if (!lastGood || lastGood.observedAt<=now) lastGood=report;
          return report;
        }
      } catch (error) {
        if ((error as {code?:string}).code!=='ER_NO_SUCH_TABLE') throw error;
      }
    }
    if (redis.status!=='ready') throw Error('activity_unavailable');
    const today=localDayStart(now);
    const batch=redis.multi();
    for (let i=29;i>=0;i--) batch.hmget(base+'day:'+localDayStart(today,-i),...fields);
    for (const length of [1,7,30]) batch.zcount(base+'last',localDayStart(today,1-length),today);
    const result=await batch.exec();
    if (!result) throw Error('activity_unavailable');
    const report=readActivity(now,result.map(([error,row])=>error?undefined:row));
    if (!lastGood || lastGood.observedAt<=now) lastGood=report;
    return report;
  }
  return (now:number) => {
    if (!cached || now<cached.at || now-cached.at>=3000 || localDayStart(now)!==localDayStart(cached.at)) {
      cached={at:now,result:query(now).catch(error=>{
        if (lastGood && now>=lastGood.observedAt && now-lastGood.observedAt<=300_000 &&
            localDayStart(lastGood.observedAt)===localDayStart(now)) return {...lastGood,stale:true as const};
        throw error;
      })};
    }
    return cached.result;
  };
}
