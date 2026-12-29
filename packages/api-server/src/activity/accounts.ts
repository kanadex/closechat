/*
 * Management reads shared deployment counts. Local Redis aggregates remain
 * available for recovery and installations without shared activity tables.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { ActivityDay, ActivityLimit, DeploymentActivity } from '@closechat/shared/admin';
import { localDayStart, resolveTimeZone } from '@closechat/shared/time-format';

// Only UTC can reuse the original UTC aggregates. Their per-day unique counts cannot be split.
const timeZone = resolveTimeZone();
// Workers and the console can be on different hosts. Read the shared clock
// in the same statement as the lock or the bounded list of flushes.
export const activityClockSql = 'CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS UNSIGNED)';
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
      try {
        const day=parseDay(values,localDayStart(today,i-29),at);
        if (day.record.sampleIssue) invalid++;
        else days.push(day);
      }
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
  if (senders>active || readers>active || (!historical && active>senders+readers) || loss>1) throw Error('activity_invalid');
  // Heartbeats and committed account events are independent. Never use an
  // invalid clock as a freshness watermark, or discard a valid account union.
  const sampleIssue:ActivityDay['sampleIssue'] = minutes>duration || (minutes>0)!==(last>0)
    ? 'coverage' : last && (localDayStart(last)!==start || last>at+5000) ? 'clock' : undefined;
  const expected=Math.min(duration,Math.floor((at-start)/60000)+1);
  const record:ActivityDay={start,active,senders,readers,text,media,inbound,outbound,
    minutes:sampleIssue?0:minutes,incomplete:!!sampleIssue || !!loss || minutes<expected};
  if (sampleIssue) record.sampleIssue=sampleIssue;
  return {record,last:sampleIssue?0:last};
}

// A message backfill marker has no anonymous accounts. A legacy Redis total
// can overlap the recovered accounts even if both counts happen to be equal.
type HistoryDay = { confirmedActive: number; hasLegacyTotal: boolean };

export function readActivity(at:number, rows:unknown[], archived = new Map<number,HistoryDay>()): DeploymentActivity {
  if (rows.length !== 33) throw Error('activity_invalid');
  const today = localDayStart(at);
  let lastSample:number|null = null;
  const days = rows.slice(0,30).map((row,i):ActivityDay=>{
    const start=localDayStart(today,i-29);
    try {
      const history=archived.get(start);
      const {record,last}=parseDay(row,start,at,!!history);
      if (last) lastSample=last;
      if (history) {
        record.historical=true;
        record.confirmedActive=history.confirmedActive;
      }
      return record;
    } catch {
      return {start,invalid:true,incomplete:true,active:0,senders:0,readers:0,text:0,media:0,inbound:0,outbound:0,minutes:0};
    }
  });
  if (days.every(d=>d.invalid)) throw Error('activity_invalid');
  // The rolling index may have been evicted independently of the daily records.
  // Isolate an untrustworthy count and leave the other dates usable.
  const identified = (day:ActivityDay) => day.confirmedActive ?? day.active;
  const recent = (length:number,value:unknown) => {
    const window=days.slice(-length);
    if (!window.some(d=>d.minutes || d.active)) return null;
    try {
      const total=count(value);
      if (window.some(d=>d.invalid) || count(rows[30])!==identified(days[29]!) ||
          total<Math.max(...window.map(identified)) ||
          total>window.reduce((sum,d)=>sum+identified(d),0)) return null;
      return total;
    } catch { return null; }
  };
  const weekly=recent(7,rows[31]), monthly=recent(30,rows[32]);
  const conflict=monthly!==null && weekly!==null && weekly>monthly;
  const limits: NonNullable<DeploymentActivity['limits']> = {};
  const resolve = (key:'weekly'|'monthly',total:number|null) => {
    const window=days.slice(key==='weekly' ? -7 : -30);
    const peak=Math.max(...window.map(d=>d.active));
    let limit:ActivityLimit;
    if (conflict || total===null) {
      if (!window.some(d=>d.minutes || d.active || d.invalid)) return null;
      limit={reason:window.some(d=>d.invalid)?'day':'index',minimum:peak};
    } else if (window.some(d=>archived.get(d.start)?.hasLegacyTotal)) {
      limit={reason:'history',confirmed:total,minimum:Math.max(total,peak)};
    } else {
      return total;
    }
    limits[key]=limit;
    return null;
  };
  const report:DeploymentActivity={timeZone,observedAt:at,lastSample,days,
    weekly:resolve('weekly',weekly),monthly:resolve('monthly',monthly)};
  if (limits.weekly || limits.monthly) report.limits=limits;
  return report;
}

type Business = import('mysql2/promise').Pool;
type Row = import('mysql2/promise').RowDataPacket;

export async function persistentReport(pool: Business) {
  // Keep the clock row even when the deployment has never had a large batch.
  const [logs] = await pool.execute<Row[]>(`SELECT ${activityClockSql} observed_at, batches.*
    FROM (SELECT 1) clock LEFT JOIN (
      SELECT at_ms,events,duration_ms FROM activity_flushes WHERE zone=? ORDER BY at_ms DESC LIMIT 20
    ) batches ON TRUE ORDER BY batches.at_ms DESC`,[timeZone]);
  const now=count(logs[0]?.observed_at);
  if (!now) throw Error('activity_invalid');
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
  const history = new Map<number,HistoryDay>();
  // latest is a histogram of each account's most recent day. Validate each
  // suffix against the identified daily population, before any legacy floors.
  const totals: (number|undefined)[] = [];
  let distinct: number|undefined = 0;
  for (let age=0; age<30; age++) {
    const date = localDayStart(today,-age);
    const row = byDate.get(date);
    const older = archived.get(date);
    const active=count(row?.active ?? null);
    if (older) history.set(date,{confirmedActive:active,hasLegacyTotal:count(older.active)>0});
    const floor = (key:string) => Math.max(count(row?.[key] ?? null),count(older?.[key] ?? null));
    input[29-age]=['active','senders','readers','text_count','media_count','inbound','outbound','samples'].map(floor)
      .concat(older ? 1 : 0, floor('last_sample'));
    if (distinct!==undefined && row) {
      try {
        const latest=count(row.latest);
        distinct += latest;
        if (latest>active || distinct<active || !Number.isSafeInteger(distinct)) distinct=undefined;
      } catch { distinct=undefined; }
    }
    if (age===0 || age===6 || age===29) totals.push(distinct);
  }
  const report = readActivity(now,[...input,...totals],history);
  for (const item of report.days) {
    const row = byDate.get(item.start);
    if (!row || item.invalid) continue;
    item.extra = { attachments: count(row.attachments), reads: count(row.read_count), added: count(row.added),
      removed: count(row.removed), minutes: count(row.minutes),
      estimate: count(row.sketch_seen)===item.active ? count(row.estimate) : null };
  }
  report.flushes = logs.filter(row=>row.at_ms!==null).map(row => ({
    at:count(row.at_ms), events:count(row.events), duration:count(row.duration_ms),
  }));
  return report;
}

export function activityReport(redis:Redis,prefix:string,pool?:Business) {
  const base=activityNamespace(prefix);
  let cached:{at:number; result:Promise<DeploymentActivity>} | undefined;
  let lastGood:{at:number; report:DeploymentActivity}|undefined;
  async function query(now:number) {
    if (pool) {
      try {
        const report = await persistentReport(pool);
        if (report) return report;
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
    return readActivity(now,result.map(([error,row])=>error?undefined:row));
  }
  return (now:number) => {
    // Durations use the request clock, calendar boundaries use the snapshot clock.
    const offset=lastGood ? lastGood.report.observedAt-lastGood.at : 0;
    if (!cached || now<cached.at || now-cached.at>=3000 || localDayStart(now+offset)!==localDayStart(cached.at+offset)) {
      cached={at:now,result:query(now).then(report=>{
        if (!lastGood || lastGood.at<=now) lastGood={at:now,report};
        return report;
      }).catch(error=>{
        if (lastGood) {
          const age=now-lastGood.at;
          const {report}=lastGood;
          if (age>=0 && age<=300_000 && localDayStart(report.observedAt+age)===localDayStart(report.observedAt))
            return {...report,stale:true as const};
        }
        throw error;
      })};
    }
    return cached.result;
  };
}
