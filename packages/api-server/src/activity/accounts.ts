/*
 * Deployment-local account activity. The chat process coalesces committed
 * events, Redis merges independent workers, and management reads only counts.
 * No account lookup, device list or per-user event log is exposed.
 */
import { createHmac } from 'node:crypto';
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

  record(account:string, kind:'send'|'read', at=Date.now()) {
    const bucket = this.bucket(localDayStart(at));
    const id = createHmac('sha256',this.key).update(account.toLowerCase()).digest('base64url');
    const before = bucket.events.get(id) ?? 0;
    if (!before && bucket.events.size >= this.limit) { bucket.loss=true; return; }
    bucket.events.set(id,before | (kind === 'send' ? 1 : 2));
  }

  async flush(redis:Redis, instance:string, at:number, hours:readonly Bucket[]) {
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

function parseDay(row:unknown,start:number,at:number) {
  if (!Array.isArray(row) || row.length!==fields.length) throw Error('activity_invalid');
  const [active,senders,readers,text,media,inbound,outbound,minutes,loss,last] = row.map(count) as
    [number,number,number,number,number,number,number,number,number,number];
  const duration=(localDayStart(start,1)-start)/60_000;
  if (senders>active || readers>active || active>senders+readers || minutes>duration || loss>1 ||
      (minutes>0)!==(last>0) || last && (localDayStart(last)!==start || last>at+5000)) throw Error('activity_invalid');
  const expected=Math.min(duration,Math.floor((at-start)/60000)+1);
  const record={start,active,senders,readers,text,media,inbound,outbound,minutes,incomplete:!!loss || minutes<expected};
  return {record,last};
}

export function readActivity(at:number, rows:unknown[]): DeploymentActivity {
  if (rows.length !== 33) throw Error('activity_invalid');
  const today = localDayStart(at);
  let lastSample:number|null = null;
  const days = rows.slice(0,30).map((row,i):ActivityDay=>{
    const start=localDayStart(today,i-29);
    try {
      const {record,last}=parseDay(row,start,at);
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

export function activityReport(redis:Redis,prefix:string) {
  const base=activityNamespace(prefix);
  let cached:{at:number; result:Promise<DeploymentActivity>} | undefined;
  let lastGood:DeploymentActivity|undefined;
  async function query(now:number) {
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
