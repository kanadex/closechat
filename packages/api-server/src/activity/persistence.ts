/*
 * Activity is committed together with the business operation. Workers on different
 * Redis deployments share the same queue in the business database. A transaction
 * consumes a bounded batch, moves the rolling unique-user histogram and writes
 * counts together. Only the optional cardinality sketch depends on Redis.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Redis } from 'ioredis';
import { calendarDay, localDayStart, resolveTimeZone } from '@closechat/shared/time-format';
import { activityFirstYear, activityMonthEnd, type ActivityCalendar, type ActivityWindow, type ConversationActivity } from '@closechat/shared/profile';
import { DirectoryError } from '../clct.notices.ts';
import { readableBy } from '../plugins/loader.ts';
import { activityClockSql, type AccountActivity as LegacyCache } from './accounts.ts';

const zone = resolveTimeZone();
const fields = ['text_count','media_count','attachments','read_count','added','removed'] as const;
type Counts = Record<typeof fields[number], number>;
type Traffic = { start: number; inbound: number; outbound: number };
type Sample = { accounts: string[]; hours: Traffic[] };
const zero = (): Counts => ({ text_count: 0, media_count: 0, attachments: 0, read_count: 0, added: 0, removed: 0 });
const batchSize = 256;
const sent = (item: Counts) => item.text_count + item.media_count;
const active = (item: Counts) => sent(item) + item.read_count > 0;

export async function recordDelta(db: PoolConnection, account: string, at: number, change: Partial<Counts>, conversation?: string) {
  await db.execute(`INSERT INTO activity_delta(zone,day_ms,event_id,account_id,${fields.join(',')})
    VALUES(?,?,UUID_TO_BIN(?),UUID_TO_BIN(?),?,?,?,?,?,?)`,
  [zone,localDayStart(at),randomUUID(),account,...fields.map(key => change[key] ?? 0)]);
  if (conversation && (change.read_count || change.added || change.removed)) {
    await db.execute(`INSERT INTO activity_context(zone,account_id,day_ms,conversation_id,read_count,added,removed)
      VALUES(?,UUID_TO_BIN(?),?,UUID_TO_BIN(?),?,?,?) ON DUPLICATE KEY UPDATE
      read_count=read_count+VALUES(read_count),added=added+VALUES(added),removed=removed+VALUES(removed)`,
    [zone,account,localDayStart(at),conversation,change.read_count ?? 0,change.added ?? 0,change.removed ?? 0]);
  }
}

export function activityLevel(item: Counts & { minutes: number }) {
  const score = sent(item) + item.attachments + item.added + item.removed + Math.ceil(item.read_count / 10)
    + Math.ceil(item.minutes / 30);
  return score >= 40 ? 4 : score >= 12 ? 3 : score >= 4 ? 2 : score > 0 ? 1 : 0;
}

function counts(row?: RowDataPacket) {
  const result = zero();
  if (row) for (const key of fields) result[key] = Number(row[key]);
  return result;
}

// Only the three Redis membership bits imply activity by themselves. The
// fourth bit records that message counts are a lower bound, not another event.
const recoveredMessages = 8;
export function transitions(before: Counts, delta: Counts, previousFlags = 0, recoveredFlags = 0) {
  previousFlags &= 7;
  const next = previousFlags | (recoveredFlags & 7);
  return {
    active: Number(!active(before) && !previousFlags && (active(delta) || !!next)),
    senders: Number(!sent(before) && !(previousFlags & 1) && (!!sent(delta) || !!(next & 1))),
    readers: Number(!before.read_count && !(previousFlags & 2) && (!!delta.read_count || !!(next & 2))),
  };
}

type Group = { counts: Counts; online: boolean; recovered?: number };
async function aggregateDay(db: PoolConnection, start: number, entries: Map<string, Group>, minute: number) {
  const ids = [...entries.keys()].sort();
  if (!ids.length) return [];
  const slots = ids.map(() => 'UUID_TO_BIN(?)').join(',');
  const [daily] = await db.execute<RowDataPacket[]>(`SELECT *,BIN_TO_UUID(account_id) id FROM activity_daily
    WHERE zone=? AND day_ms=? AND account_id IN (${slots}) FOR UPDATE`, [zone,start,...ids]);
  const prior = new Map(daily.map(row => [row.id,row]));
  const [latest] = await db.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(account_id) id, day_ms FROM activity_latest
    WHERE zone=? AND account_id IN (${slots}) FOR UPDATE`, [zone,...ids]);
  const last = new Map(latest.map(row => [row.id,Number(row.day_ms)]));
  const departures = new Map<number,number>();
  const arrivals: string[] = [];
  const first: string[] = [];
  const totals = { ...zero(), active: 0, senders: 0, readers: 0, minutes: 0 };
  const params: (number|string)[] = [];
  for (const id of ids) {
    const row = prior.get(id);
    const { counts: delta, online } = entries.get(id)!;
    const recovered = entries.get(id)!.recovered ?? 0;
    const diff = transitions(counts(row),delta,Number(row?.legacy_flags ?? 0),recovered);
    const minutes = Number(online && minute > Number(row?.last_minute ?? 0));
    params.push(zone,id,start,...fields.map(key => delta[key]),minutes,online ? minute : 0,recovered);
    totals.minutes += minutes;
    totals.active += diff.active;
    totals.readers += diff.readers;
    totals.senders += diff.senders;
    for (const key of fields) totals[key] += delta[key];
    if (!diff.active) continue;
    first.push(id);
    const previous = last.get(id);
    if (previous && previous >= start) continue;
    arrivals.push(id);
    if (previous) departures.set(previous,(departures.get(previous) ?? 0)+1);
  }
  const additive = (keys: string[]) => keys.map(key => key+'='+key+'+VALUES('+key+')').join(',');
  await db.execute(`INSERT INTO activity_daily(zone,account_id,day_ms,${fields.join(',')},minutes,last_minute,legacy_flags)
    VALUES ${ids.map(() => '(?,UUID_TO_BIN(?),?,?,?,?,?,?,?,?,?,?)').join(',')}
    ON DUPLICATE KEY UPDATE ${additive([...fields,'minutes'])},last_minute=GREATEST(last_minute,VALUES(last_minute)),
      legacy_flags=legacy_flags | VALUES(legacy_flags)`, params);
  if (arrivals.length) {
    await db.execute(`INSERT INTO activity_latest(zone,day_ms,account_id)
      VALUES ${arrivals.map(() => '(?,?,UUID_TO_BIN(?))').join(',')}
      ON DUPLICATE KEY UPDATE day_ms=GREATEST(day_ms,VALUES(day_ms))`, arrivals.flatMap(id => [zone,start,id]));
    for (const [day,total] of departures) {
      await db.execute('UPDATE activity_totals SET latest=latest-? WHERE zone=? AND day_ms=?',[total,zone,day]);
    }
  }
  const keys = Object.keys(totals);
  await db.execute(`INSERT INTO activity_totals(zone,day_ms,latest,${keys.join(',')})
    VALUES(?,?,?,${keys.map(() => '?').join(',')}) ON DUPLICATE KEY UPDATE latest=latest+VALUES(latest),${additive(keys)}`,
  [zone,start,arrivals.length,...Object.values(totals)]);
  return first;
}

async function sampleTraffic(db: PoolConnection, writer: string, now: number, hours: Traffic[]) {
  const today = localDayStart(now);
  await db.execute(`INSERT INTO activity_totals(zone,day_ms,samples,last_sample) VALUES(?,?,1,?)
    ON DUPLICATE KEY UPDATE samples=samples+(FLOOR(last_sample/60000)<FLOOR(VALUES(last_sample)/60000)),
    last_sample=GREATEST(last_sample,VALUES(last_sample))`, [zone,today,now]);
  for (const item of hours) {
    if (item.start < now-7200000 || !(item.inbound || item.outbound)) continue;
    const point = [zone,localDayStart(item.start),writer,item.start];
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT inbound,outbound FROM activity_writers
      WHERE zone=? AND day_ms=? AND writer=UUID_TO_BIN(?) AND hour_ms=? FOR UPDATE`,point);
    const incoming = Math.max(0,item.inbound-Number(rows[0]?.inbound ?? 0));
    const outgoing = Math.max(0,item.outbound-Number(rows[0]?.outbound ?? 0));
    if (!(incoming || outgoing)) continue;
    await db.execute(`INSERT INTO activity_writers(zone,day_ms,writer,hour_ms,inbound,outbound)
      VALUES(?,?,UUID_TO_BIN(?),?,?,?) ON DUPLICATE KEY UPDATE inbound=inbound+VALUES(inbound),outbound=outbound+VALUES(outbound)`,
    [...point,incoming,outgoing]);
    await db.execute(`INSERT INTO activity_totals(zone,day_ms,inbound,outbound) VALUES(?,?,?,?)
      ON DUPLICATE KEY UPDATE inbound=inbound+VALUES(inbound),outbound=outbound+VALUES(outbound)`,[zone,localDayStart(item.start),incoming,outgoing]);
  }
  await db.execute('DELETE FROM activity_writers WHERE zone=? AND day_ms<? LIMIT 256',[zone,localDayStart(today,-2)]);
}

// The lock is connection scoped. No other worker can advance an account's last day
// between our read and the corresponding histogram change.
async function withActivityLock<T>(pool: Pool, work: (db: PoolConnection, observedAt:number) => Promise<T>) {
  const db = await pool.getConnection();
  let locked = false;
  const lock = "CONCAT('clct.activity.',LEFT(SHA2(DATABASE(),256),40))";
  try {
    const [result] = await db.query<RowDataPacket[]>(`SELECT GET_LOCK(${lock},0) acquired,${activityClockSql} observed_at`);
    locked = Number(result[0]?.acquired) === 1;
    if (!locked) return;
    const observedAt=Number(result[0]?.observed_at);
    if (!Number.isSafeInteger(observedAt) || observedAt<=0) throw Error('activity_invalid');
    await db.beginTransaction();
    const value = await work(db,observedAt);
    await db.commit();
    return value;
  } catch (error) {
    await db.rollback().catch(() => undefined);
    throw error;
  } finally {
    if (locked) await db.query('SELECT RELEASE_LOCK('+lock+')').catch(() => db.destroy());
    db.release();
  }
}

type Archive = Awaited<ReturnType<LegacyCache['archive']>>;

async function storeArchive(pool: Pool, archive: Archive) {
  const columns = ['active','senders','readers','text_count','media_count','inbound','outbound','samples','last_sample'];
  for (const {record:day,last} of archive.days) {
    await pool.execute(`INSERT INTO activity_history(zone,day_ms,source_id,${columns.join(',')},incomplete)
      VALUES(?,?,UUID_TO_BIN(?),?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE
      completed=IF(VALUES(last_sample)>last_sample OR VALUES(active)>active,FALSE,completed),
      through_account=IF(completed,NULL,through_account),
      ${columns.map(k=>k+'=GREATEST('+k+',VALUES('+k+'))').join(',')},incomplete=incomplete OR VALUES(incomplete)`,
    [zone,day.start,archive.source,day.active,day.senders,day.readers,day.text,day.media,
      day.inbound,day.outbound,day.minutes,last,day.incomplete]);
  }
}

// A durable source has one account cursor per deployment zone. Day zero is its
// checkpoint, not an observation. Redis sources use random UUIDs and real days.
const messageSource = '00000000-0000-0000-0000-000000000000';

async function reconcileSends(db: PoolConnection, ids: string[], dates: number[], membership?: number[][]) {
  if (!ids.length || !dates.length) return;
  const slots = ids.map(()=>'UUID_TO_BIN(?)').join(',');
  // MySQL and the deployment can have different time zones. INTERVAL assigns
  // each message to one of the deployment's local days, including DST changes.
  const first = Math.min(...dates);
  const end = localDayStart(Math.max(...dates),1);
  const starts: number[] = [];
  for (let at=first; at<end; at=localDayStart(at,1)) starts.push(at);
  const [sends] = await db.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(m.sender_account_id) id,
      INTERVAL(UNIX_TIMESTAMP(m.created_at),${starts.map(()=>'?').join(',')}) bucket,
      COUNT(DISTINCT m.message_id) total, COUNT(DISTINCT IF(o.media_id IS NULL,NULL,m.message_id)) media,
      COUNT(o.media_id) attachments
    FROM messages m
    LEFT JOIN media_objects o ON o.conversation_id=m.conversation_id AND o.message_seq=m.seq
    WHERE m.sender_account_id IN (${slots}) AND m.chat_type='cloud' AND m.system_kind IS NULL
      AND m.created_at>=FROM_UNIXTIME(?) AND m.created_at<FROM_UNIXTIME(?)
    GROUP BY m.sender_account_id,bucket`, [...starts.map(at=>at/1000),...ids,first/1000,end/1000]);
  const byDay = new Map(sends.map(row=>[starts[Number(row.bucket)-1]+':'+row.id,row]));
  // Committed messages may still have matching increments in the live queue.
  const knownParams = [zone,first,starts.at(-1)!,...ids];
  const [known] = sends.length ? await db.execute<RowDataPacket[]>(`SELECT day_ms,BIN_TO_UUID(account_id) id,
    SUM(text_count) texts,SUM(media_count) media,SUM(attachments) attachments FROM (
      SELECT account_id,day_ms,text_count,media_count,attachments FROM activity_daily
        WHERE zone=? AND day_ms BETWEEN ? AND ? AND account_id IN (${slots})
      UNION ALL SELECT account_id,day_ms,text_count,media_count,attachments FROM activity_delta
        WHERE zone=? AND day_ms BETWEEN ? AND ? AND account_id IN (${slots})
    ) s GROUP BY account_id,day_ms`,[...knownParams,...knownParams]) : [[] as RowDataPacket[]];
  const seen = new Map(known.map(row=>[row.day_ms+':'+row.id,row]));
  const days = membership ? dates : [...new Set(sends.map(row=>starts[Number(row.bucket)-1]!))];
  for (const [i,start] of days.entries()) {
    const entries = new Map<string,Group>();
    for (const [j,id] of ids.entries()) {
      const recovered = membership?.[i]?.[j] ?? 0;
      const row = byDay.get(start+':'+id);
      if (!row && !recovered) continue;
      const prior = seen.get(start+':'+id);
      const delta = zero();
      if (row) {
        const uncounted = Math.max(0,Number(row.total)-Number(prior?.texts??0)-Number(prior?.media??0));
        delta.media_count = Math.min(uncounted,Math.max(0,Number(row.media)-Number(prior?.media??0)));
        delta.text_count = uncounted-delta.media_count;
        delta.attachments = Math.max(0,Number(row.attachments)-Number(prior?.attachments??0));
      }
      if (sent(delta) || delta.attachments || recovered) {
        const flags = recovered | (sent(delta) || delta.attachments ? recoveredMessages : 0);
        entries.set(id,{counts:delta,online:false,recovered:flags});
      }
    }
    if (!entries.size) continue;
    await aggregateDay(db,start,entries,0);
    if (!membership) {
      await db.execute(`INSERT INTO activity_history(zone,day_ms,source_id,incomplete,completed)
        VALUES(?,?,UUID_TO_BIN(?),TRUE,TRUE) ON DUPLICATE KEY UPDATE incomplete=TRUE`,[zone,start,messageSource]);
    }
  }
}

// The Redis archive only covers the dates it still knows. Sweep durable senders
// once, including accounts whose entire Redis history is gone. A restarted or
// concurrent worker continues from the same committed account.
export async function recoverMessageActivity(pool: Pool, stop: () => boolean) {
  const pageSize = 16;
  while (!stop()) {
    const done = await withActivityLock(pool, async db => {
      const [progress] = await db.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(through_account) cursor_id,completed
        FROM activity_history WHERE zone=? AND day_ms=0 AND source_id=UUID_TO_BIN(?)`,[zone,messageSource]);
      if (progress[0]?.completed) return true;
      const cursor = progress[0]?.cursor_id;
      const [senders] = await db.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(sender_account_id) id,
          UNIX_TIMESTAMP(MIN(created_at)) first_at, UNIX_TIMESTAMP(MAX(created_at)) last_at
        FROM messages WHERE chat_type='cloud' AND system_kind IS NULL
          ${cursor?'AND sender_account_id>UUID_TO_BIN(?)':''}
        GROUP BY sender_account_id ORDER BY sender_account_id LIMIT ${pageSize}`,cursor?[cursor]:[]);
      const ids = senders.map(row=>String(row.id));
      if (ids.length) {
        const first = localDayStart(Math.min(...senders.map(row=>Number(row.first_at)*1000)));
        const last = localDayStart(Math.max(...senders.map(row=>Number(row.last_at)*1000)));
        for (let at=first; at<=last; at=localDayStart(at,366)) {
          await reconcileSends(db,ids,[at,Math.min(last,localDayStart(at,365))]);
        }
      }
      const finished = ids.length<pageSize;
      await db.execute(`INSERT INTO activity_history(zone,day_ms,source_id,through_account,completed)
        VALUES(?,0,UUID_TO_BIN(?),UUID_TO_BIN(?),?)
        ON DUPLICATE KEY UPDATE through_account=VALUES(through_account),completed=VALUES(completed)`,
      [zone,messageSource,finished?null:ids.at(-1)!,finished]);
      return finished;
    });
    if (done) return;
    await new Promise(resolve=>setTimeout(resolve,done===undefined?250:40));
  }
}

// Each page commits its checkpoint with the projections. A crash or two workers
// processing the same page cannot double credit a message or a unique account.
export async function importActivityPage(pool: Pool, redis: Redis, cache: LegacyCache, archive: Archive) {
  if (!archive.days.length) return true;
  const [pending] = await pool.execute<RowDataPacket[]>(`SELECT day_ms,BIN_TO_UUID(through_account) cursor_id
    FROM activity_history WHERE zone=? AND source_id=UUID_TO_BIN(?) AND completed=FALSE
    ORDER BY day_ms DESC LIMIT 30`, [zone,archive.source]);
  if (!pending.length) return true;
  const cursor = pending[0]!.cursor_id as string | null;
  const dates = pending.filter(row=>row.cursor_id===cursor).map(row=>Number(row.day_ms));
  const [users] = await pool.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(account_id) id FROM users
    ${cursor?'WHERE account_id>UUID_TO_BIN(?)':''} ORDER BY account_id LIMIT ${batchSize}`,cursor?[cursor]:[]);
  const ids = users.map(row=>String(row.id));
  const finished = ids.length<batchSize;
  const membership = ids.length ? await cache.membership(redis,ids,dates) : [];
  return withActivityLock(pool,async db=>{
    await reconcileSends(db,ids,dates,membership);
    await db.execute(`UPDATE activity_history SET through_account=UUID_TO_BIN(?),completed=?
      WHERE zone=? AND source_id=UUID_TO_BIN(?) AND completed=FALSE AND through_account <=> UUID_TO_BIN(?)
      AND day_ms IN (${dates.map(()=>'?').join(',')})`,
    [finished?null:ids.at(-1)!,finished,zone,archive.source,cursor,...dates]);
    return finished && dates.length===pending.length;
  });
}

export async function recoverActivity(pool: Pool, redis: Redis, cache: LegacyCache, now: number,
  stop: () => boolean, report: (message: string) => void) {
  const archive = await cache.archive(redis,now);
  if (archive.invalid) report('跳过 '+archive.invalid+' 个无效的旧版活动日，请核查 Redis');
  if (!archive.days.length) return;
  await storeArchive(pool,archive);
  while (!stop()) {
    const done = await importActivityPage(pool,redis,cache,archive);
    if (done) {
      report('旧版活动检查完成，共 '+archive.days.length+' 个自然日');
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,done===undefined?250:40));
  }
}

export async function drainActivity(pool: Pool, writer: string, now: number, sample?: Sample) {
  return withActivityLock(pool, async (db,observedAt)=>{
    const sketch = new Map<number,string[]>();
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT *, BIN_TO_UUID(account_id) id FROM activity_delta
      WHERE zone=? ORDER BY day_ms,event_id LIMIT ${batchSize} FOR UPDATE`,[zone]);
    const groups = new Map<number, Map<string,Group>>();
    function group(start: number, account: string) {
      const day = groups.get(start) ?? new Map<string,Group>();
      groups.set(start,day);
      const item = day.get(account) ?? { counts: zero(), online: false };
      day.set(account,item);
      return item;
    }
    for (const row of rows) {
      const item = group(Number(row.day_ms),row.id);
      for (const key of fields) item.counts[key] += Number(row[key]);
    }
    if (sample) {
      await sampleTraffic(db, writer, observedAt, sample.hours);
      for (const id of sample.accounts) group(localDayStart(observedAt),id.toLowerCase()).online = true;
    }
    for (const [start,day] of groups) {
      const list = [...day];
      const ids: string[] = [];
      for (let i=0; i<list.length; i+=batchSize) {
        ids.push(...await aggregateDay(db,start,new Map(list.slice(i,i+batchSize)),Math.floor(observedAt/60000)));
      }
      if (ids.length) sketch.set(start,ids);
    }
    if (rows.length) {
      await db.execute(`DELETE FROM activity_delta WHERE zone=? AND (day_ms,event_id) IN (${rows.map(() => '(?,?)').join(',')})`,
        [zone,...rows.flatMap(row => [row.day_ms,row.event_id])]);
    }
    if (rows.length >= 64) {
      await db.execute(`INSERT INTO activity_flushes(zone,day_ms,batch_id,at_ms,events,duration_ms)
        VALUES(?,?,UUID_TO_BIN(?),?,?,?)`,[zone,localDayStart(observedAt),randomUUID(),observedAt,rows.length,Math.max(0,Date.now()-now)]);
      await db.execute('DELETE FROM activity_flushes WHERE zone=? AND day_ms<? LIMIT 128',[zone,localDayStart(observedAt,-30)]);
    }
    return { count: rows.length, sketch };
  });
}

export async function mergeSketch(pool: Pool, redis: Redis, prefix: string, secret: string, start: number, ids: string[]) {
  if (redis.status !== 'ready') return;
  const key = prefix + ':activity:hll:{' + zone + ':' + start + '}';
  const scratch = key + ':' + randomUUID();
  const digest = (id: string) => createHmac('sha256',secret).update('clct.dau.v1:' + id.toLowerCase()).digest('hex');
  const [rows] = await pool.execute<RowDataPacket[]>(`SELECT active,sketch,sketch_seen FROM activity_totals
    WHERE zone=? AND day_ms=?`,[zone,start]);
  const previous = rows[0];
  if (!previous) return;
  const active = Number(previous.active);
  const seen = Number(previous.sketch_seen);
  if (previous.sketch) {
    await redis.set(scratch, previous.sketch, 'EX', 60);
    await redis.pfmerge(key, scratch);
    await redis.del(scratch);
  }
  // A crash between a committed batch and the sketch leaves a recoverable gap.
  if (active !== seen + ids.length) {
    let cursor = '';
    for (;;) {
      const [page] = await pool.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(account_id) id FROM activity_daily
        WHERE zone=? AND day_ms=? AND account_id>IF(?='',X'00',UUID_TO_BIN(?))
        AND (text_count+media_count+read_count+(legacy_flags & 7))>0 ORDER BY account_id LIMIT 1024`, [zone,start,cursor,cursor]);
      if (!page.length) break;
      await redis.pfadd(key,...page.map(row => digest(row.id)));
      cursor = page.at(-1)!.id;
      if (page.length < 1024) break;
    }
  } else if (ids.length) await redis.pfadd(key,...ids.map(digest));
  await redis.expire(key, 3*86400);
  if (active === seen) return;
  const estimate = await redis.pfcount(key);
  const blob = await redis.getBuffer(key);
  if (!blob) return;
  await pool.execute(`UPDATE activity_totals SET sketch=?,estimate=?,sketch_seen=?
    WHERE zone=? AND day_ms=? AND active=? AND sketch_seen=?`,[blob,estimate,active,zone,start,active,seen]);
}

export function activityWorker(pool: Pool, redis: Redis, prefix: string, secret: string,
  ready: () => Promise<boolean>, snapshot: () => Sample, report: (message: string) => void, legacy?: LegacyCache) {
  let migration: Promise<void> | undefined;
  let retryAfter = 0;
  let reconciliation: Promise<void> | undefined;
  let reconcileAfter = 0;
  const writer = randomUUID();
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let sampled = 0;
  let repaired = 0;
  let warmed = 0;
  let failed = false;
  let requested = false;
  async function run(final: boolean) {
    if (!await ready()) return;
    if (!final && !reconciliation && Date.now()>=reconcileAfter) {
      reconciliation = recoverMessageActivity(pool,()=>stopped).catch(()=>{
        reconciliation = undefined;
        reconcileAfter = Date.now()+15000;
        report('历史发送记录尚未核对完毕，将从已提交的进度重试');
      });
    }
    if (legacy && !final && !migration && redis.status==='ready' && Date.now()>=retryAfter) {
      migration = recoverActivity(pool,redis,legacy,Date.now(),()=>stopped,report).catch(()=>{
        migration = undefined;
        retryAfter = Date.now()+15000;
        report('旧版活跃记录尚未完成迁移，将从已提交的进度重试');
      });
    }
    let more = true;
    for (let i=0; more && i<(final ? 32 : 4); i++) {
      const at = Date.now();
      const sample = final || at-sampled>=10000 ? snapshot() : undefined;
      const batch = await drainActivity(pool,writer,at,sample);
      if (!batch) return;
      if (sample) sampled = at;
      more = batch.count === batchSize;
      if (batch.count>=64 || failed) report('活动汇总写入 '+batch.count+' 个事件，耗时 '+(Date.now()-at)+' ms');
      if (redis.status === 'ready' && !final) {
        const today = localDayStart(at);
        if (today !== warmed && !batch.sketch.has(today)) batch.sketch.set(today,[]);
        if (at-repaired > 30000) {
          const [dirty] = await pool.execute<RowDataPacket[]>(`SELECT day_ms FROM activity_totals
            WHERE zone=? AND active<>sketch_seen ORDER BY day_ms LIMIT 4`, [zone]);
          for (const row of dirty) {
            const start = Number(row.day_ms);
            if (!batch.sketch.has(start)) batch.sketch.set(start,[]);
          }
          repaired = at;
        }
        for (const [day,ids] of batch.sketch) await mergeSketch(pool,redis,prefix,secret,day,ids);
        warmed = today;
      } else warmed = 0;
      failed = false;
    }
    requested ||= more;
  }
  function schedule(delay: number) {
    if (stopped) return;
    if (running) { requested = true; return; }
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      requested = false;
      running = run(false).catch(() => {
        if (!failed) report('活动汇总暂不可用，保留未提交增量并重试');
        failed = true;
      }).finally(() => {
        running = undefined;
        schedule(requested && !failed ? 100 : 2000);
      });
    }, delay);
    timer.unref();
  }
  return {
    wake() { if (!requested) { requested = true; schedule(100); } },
    async close() {
      stopped = true;
      clearTimeout(timer);
      await running;
      await Promise.all([migration,reconciliation]);
      await run(true).catch(() => report('关停汇总未完成，下次启动将继续处理'));
    },
  };
}

export function activitySummary(values: Counts, minutes: number, flags: number) {
  const sendEvidence = Number(!!(flags&1) && !sent(values));
  const readEvidence = Number(!!(flags&2) && !values.read_count);
  const historical = sendEvidence+readEvidence || Number(!!(flags&4) && !active(values));
  const count = sent(values)+values.attachments+values.read_count+values.added+values.removed+
    historical+Number(minutes>0);
  const level = Math.max(Number(count>0),activityLevel({...values,minutes}));
  return { count, level, historical, partial:historical>0 || !!(flags & recoveredMessages) };
}

async function visibleConversations(db: PoolConnection, pool: Pool, viewer: string, account: string,
  starts: number[], end: number) {
  const visible = new Map<number,number>();
  const conversations: Extract<ConversationActivity,{target:{kind:'direct'}}>[] = [];
  if (!starts.length) return { conversations,visible };
  const own = viewer===account;
  const start = starts[0]!;
  // Reuse three prepared statement shapes. Repeated end bounds are outside the half-open window.
  const width = starts.length===1 ? 1 : starts.length<=31 ? 31 : 366;
  const bounds = starts.concat(Array<number>(width-starts.length).fill(end));
  const slots = bounds.map(()=>'?').join(',');
  // Keep day buckets until the private remainder and friendship overlap have
  // been resolved. A pending send must not consume another day's private count.
  const [items] = await db.execute<RowDataPacket[]>(`WITH eligible AS (
      SELECT c.conversation_id,me.account_id,partner.account_id counterpart_id
      FROM conversation_members me JOIN conversation_members subject USING(conversation_id)
      JOIN conversations c USING(conversation_id)
      JOIN conversation_members partner ON partner.conversation_id=c.conversation_id
        AND partner.account_id<>subject.account_id
      WHERE me.account_id=UUID_TO_BIN(?) AND subject.account_id=UUID_TO_BIN(?) AND c.chat_type='cloud'
        AND NOT EXISTS (SELECT 1 FROM conversation_members extra
          WHERE extra.conversation_id=c.conversation_id
            AND extra.account_id NOT IN (subject.account_id,partner.account_id))
    ), events AS (
      SELECT m.conversation_id,INTERVAL(UNIX_TIMESTAMP(m.created_at),${slots}) bucket,
        COUNT(DISTINCT IF(m.system_kind IS NULL,m.seq,NULL)) messages,
        COUNT(DISTINCT IF(m.system_kind='friend_added',m.seq,NULL)) friendships,
        COUNT(IF(m.system_kind IS NULL,o.media_id,NULL)) attachments,
        0 reads_total,0 added,0 removed
      FROM eligible me JOIN messages m ON m.conversation_id=me.conversation_id
      LEFT JOIN message_visibility v ON v.conversation_id=m.conversation_id AND v.seq=m.seq AND v.account_id=UUID_TO_BIN(?)
      LEFT JOIN media_objects o ON o.conversation_id=m.conversation_id AND o.message_seq=m.seq
      WHERE m.created_at>=FROM_UNIXTIME(?/1000) AND m.created_at<FROM_UNIXTIME(?/1000)
        AND m.chat_type='cloud' AND m.recalled_at IS NULL AND v.deleted_at IS NULL
        AND ((m.system_kind IS NULL AND m.sender_account_id=UUID_TO_BIN(?)) OR m.system_kind='friend_added')
        AND (m.audience_account_id IS NULL OR m.audience_account_id=UUID_TO_BIN(?))
        ${readableBy(pool,'me.account_id')}
      GROUP BY m.conversation_id,bucket
      UNION ALL
      SELECT conversation_id,INTERVAL(day_ms,${slots}),0,0,0,read_count,added,removed
      FROM activity_context WHERE account_id=UUID_TO_BIN(?) AND zone=? AND day_ms>=? AND day_ms<? AND ?=1
    ), daily AS (
      SELECT conversation_id,bucket,SUM(messages) messages,SUM(attachments) attachments,
        SUM(reads_total) reads_total,GREATEST(SUM(friendships),SUM(added)) added,SUM(removed) removed
      FROM events GROUP BY conversation_id,bucket
    ), totals AS (
      SELECT conversation_id,SUM(messages) messages,SUM(attachments) attachments,
        SUM(reads_total) reads_total,SUM(added) added,SUM(removed) removed
      FROM daily GROUP BY conversation_id
    )
    SELECT BIN_TO_UUID(t.conversation_id) id, BIN_TO_UUID(u.account_id) counterpart_id, u.username,
      NULL bucket,t.messages,t.attachments,t.reads_total,t.added,t.removed
    FROM totals t JOIN eligible e USING(conversation_id)
    LEFT JOIN users u ON u.account_id=e.counterpart_id AND u.account_id<>e.account_id AND u.status='active'
    UNION ALL
    SELECT NULL,NULL,NULL,bucket,SUM(messages),SUM(attachments),0,SUM(added),0
    FROM daily WHERE ?=0 GROUP BY bucket`,
  [viewer,account,...bounds.map(ms=>ms/1000),viewer,start,end,account,viewer,...bounds,account,zone,start,end,Number(own),Number(own)]);
  for (const row of items) {
    if (row.bucket!=null) {
      visible.set(starts[Number(row.bucket)-1]!,Number(row.messages)+Number(row.attachments)+Number(row.added));
      continue;
    }
    conversations.push({
      id:String(row.id),
      target: {
        kind:'direct',
        counterpart: !own ? 'viewer' : row.counterpart_id
          ? {accountId:String(row.counterpart_id),username:String(row.username)}
          : null,
      },
      messages:Number(row.messages), attachments:Number(row.attachments), reads:Number(row.reads_total),
      added:Number(row.added), removed:Number(row.removed),
    });
  }
  conversations.sort((a,b)=>b.messages-a.messages || a.id.localeCompare(b.id));
  return { conversations, visible };
}

export function activityPeriod(year: number, today: string, day?: string, window?: ActivityWindow) {
  if (year>Number(today.slice(0,4)) || (day!==undefined && (window!==undefined || day>today))) {
    throw new DirectoryError('invalid_request');
  }
  if (day===undefined && window===undefined) return;
  const selection = window ?? {from:day!,to:day!};
  const month = typeof selection==='string'
    ? year===Number(today.slice(0,4)) ? today.slice(0,7) : year+'-12'
    : 'month' in selection ? selection.month : undefined;
  const range = typeof selection==='object' && 'from' in selection ? selection : undefined;
  const requested = range?.from ?? month+'-01';
  const first = +new Date(requested+'T00:00:00');
  const to = range?.to ?? activityMonthEnd(month!,today);
  const final = +new Date(to+'T00:00:00');
  if (!requested.startsWith(year+'-') || calendarDay(first)!==requested || calendarDay(final)!==to ||
      requested>to || to.slice(0,4)>today.slice(0,4)) throw new DirectoryError('invalid_request');
  // Keep any full year together, even across New Year. Longer selections page back by calendar year.
  const from = Date.parse(to)-Date.parse(requested)>=366*86400000 ? to.slice(0,4)+'-01-01' : requested;
  const start = +new Date(from+'T00:00:00');
  const monthStart = +new Date(from.slice(0,7)+'-01T00:00:00');
  // Page by the selected dates, but only build SQL buckets for days that have begun.
  const end = localDayStart(to>today ? +new Date(today+'T00:00:00') : final,1);
  const starts: number[] = [];
  for (let at=start; at<end; at=localDayStart(at,1)) starts.push(at);
  return { requested, from, to, start, end, starts, monthStart, month };
}

export function earlierActivity(period: NonNullable<ReturnType<typeof activityPeriod>>,
  beforeMonth: number | null) {
  if (period.requested<period.from) {
    return {
      rangeStart:period.requested,
      previous:{from:period.requested,to:calendarDay(localDayStart(period.start,-1))},
    };
  }
  // Calendar navigation is independent of activity. A sparse index can only offer shortcuts.
  const month = calendarDay(localDayStart(period.monthStart,-1)).slice(0,7);
  const active = beforeMonth == null ? undefined : calendarDay(beforeMonth).slice(0,7);
  return {
    ...(month>=activityFirstYear+'-01' ? {previous:{month}} : {}),
    ...(active && active!==month ? {previousActiveMonth:active} : {}),
  };
}

export async function readCalendar(pool: Pool, viewer: string, account: string, year: number,
  day?: string, window?: ActivityWindow): Promise<ActivityCalendar> {
  const now = Date.now();
  const today = calendarDay(now);
  const tomorrow = localDayStart(now,1);
  const currentYear = Number(today.slice(0,4));
  if (window==='recent' || window==='current') year = currentYear;
  const own = viewer===account;
  const period = activityPeriod(year,today,day,window);
  // The overview spans 52 complete Monday-first weeks and the current week.
  // Its conversation detail stays within this month.
  const start = window==='recent' ? localDayStart(now,-52*7-(new Date(now).getDay()+6)%7)
    : typeof window==='object' ? period!.start : +new Date(year,0,1);
  const end = typeof window==='object' ? period!.end : Math.min(tomorrow,+new Date(year+1,0,1));
  const db = await pool.getConnection();
  try {
    await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    if (!own) {
      const [access] = await db.execute<RowDataPacket[]>(`SELECT COALESCE(o.heatmap,1) enabled FROM users u
        LEFT JOIN profile_options o ON o.account_id=u.account_id
        LEFT JOIN friends f ON f.account_id=UUID_TO_BIN(?) AND f.friend_id=u.account_id
        WHERE u.account_id=UUID_TO_BIN(?) AND u.status='active' AND
        (u.profile_visibility='public' OR (u.profile_visibility='friends' AND f.status='accepted'))`,[viewer,account]);
      if (!access.length) throw new DirectoryError('not_found',404);
      if (!access[0]!.enabled) return {year,today,firstYear:currentYear,days:[],hidden:true};
    }
    const [first] = await db.execute<RowDataPacket[]>(`SELECT
      (SELECT MIN(day_ms) FROM activity_daily WHERE zone=? AND account_id=UUID_TO_BIN(?) AND day_ms<?) start,
      (SELECT day_ms FROM activity_daily WHERE zone=? AND account_id=UUID_TO_BIN(?) AND day_ms<?
        AND text_count+media_count+attachments+read_count+added+removed+minutes+(legacy_flags & 7)>0
        ORDER BY day_ms DESC LIMIT 1) earlier`,[zone,account,tomorrow,zone,account,Math.min(period?.monthStart ?? 0,tomorrow)]);
    let rows: RowDataPacket[] = [];
    if (start<end) {
      [rows] = await db.execute<RowDataPacket[]>(`SELECT day_ms,${fields.join(',')},minutes,legacy_flags
        FROM activity_daily WHERE zone=? AND account_id=UUID_TO_BIN(?) AND day_ms>=? AND day_ms<? ORDER BY day_ms`,
      [zone,account,start,end]);
    }
    const response: ActivityCalendar = {
      year,today,firstYear:new Date(Number(first[0]?.start ?? now)).getFullYear(),
      ...(window==='recent' ? {recentFrom:calendarDay(start)} : {}),
      days: rows.flatMap(row=>{
        const {count,level,partial} = activitySummary(counts(row),Number(row.minutes),Number(row.legacy_flags));
        return count ? [{ date:calendarDay(Number(row.day_ms)),count,level,partial }] : [];
      }),
    };
    if (!period) return response;
    const { conversations,visible } = await visibleConversations(db,pool,viewer,account,period.starts,period.end);
    const totals = { messages:0, attachments:0, reads:0, added:0, removed:0, minutes:0, historical:0 };
    let privateCount = 0;
    for (const row of rows) {
      const at = Number(row.day_ms);
      if (at<period.start || at>=period.end) continue;
      const values = counts(row);
      const minutes = Number(row.minutes);
      const { count,historical } = activitySummary(values,minutes,Number(row.legacy_flags));
      if (!own) {
        privateCount += Math.max(0,count-(visible.get(at) ?? 0));
        continue;
      }
      totals.messages += sent(values);
      totals.attachments += values.attachments;
      totals.reads += values.read_count;
      totals.added += values.added;
      totals.removed += values.removed;
      totals.minutes += minutes;
      totals.historical += historical;
    }
    const history = first[0]!;
    response.detail = {
      date:period.from, private:privateCount>0, privateCount, conversations,
      ...(window ? {endDate:period.to} : {}),
      ...(period.month ? {month:period.month} : {}),
      ...(window ? earlierActivity(period,history.earlier) : {}),
      ...(own ? {own:totals} : {}),
    };
    return response;
  } finally {
    await db.rollback().catch(()=>db.destroy());
    db.release();
  }
}
