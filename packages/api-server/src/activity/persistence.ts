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
import type { ActivityCalendar, ConversationActivity } from '@closechat/shared/profile';
import { DirectoryError } from '../clct.notices.ts';
import { readableBy } from '../plugins/loader.ts';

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

// Legacy flags prove membership in a set, never a number of messages or receipts.
export function transitions(before: Counts, delta: Counts, previousFlags = 0, recoveredFlags = 0) {
  const next = previousFlags | recoveredFlags;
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
async function withActivityLock<T>(pool: Pool, work: (db: PoolConnection) => Promise<T>) {
  const db = await pool.getConnection();
  let locked = false;
  const lock = "CONCAT('clct.activity.',LEFT(SHA2(DATABASE(),256),40))";
  try {
    const [result] = await db.query<RowDataPacket[]>('SELECT GET_LOCK('+lock+',0) acquired');
    locked = Number(result[0]?.acquired) === 1;
    if (!locked) return;
    await db.beginTransaction();
    const value = await work(db);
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

type LegacyCache = import('./accounts.ts').AccountActivity;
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
    if (ids.length) {
      const slots = ids.map(()=>'UUID_TO_BIN(?)').join(',');
      const bounds = dates.map(()=> 'SELECT ? start_ms, ? end_ms').join(' UNION ALL ');
      // Read the durable messages and not-yet-consumed deltas in one snapshot.
      // Never infer a user's volume from the deployment's aggregate count.
      const [sends] = await db.execute<RowDataPacket[]>(`SELECT BIN_TO_UUID(m.sender_account_id) id, d.start_ms,
          COUNT(DISTINCT m.message_id) total, COUNT(DISTINCT IF(o.media_id IS NULL,NULL,m.message_id)) media,
          COUNT(o.media_id) attachments
        FROM messages m JOIN (${bounds}) d
          ON m.created_at>=FROM_UNIXTIME(d.start_ms/1000) AND m.created_at<FROM_UNIXTIME(d.end_ms/1000)
        LEFT JOIN media_objects o ON o.conversation_id=m.conversation_id AND o.message_seq=m.seq
        WHERE m.sender_account_id IN (${slots}) AND m.chat_type='cloud' AND m.system_kind IS NULL
        GROUP BY m.sender_account_id,d.start_ms`, [...dates.flatMap(start=>[start,localDayStart(start,1)]),...ids]);
      const byDay = new Map(sends.map(row=>[row.start_ms+':'+row.id,row]));
      const [known] = sends.length ? await db.execute<RowDataPacket[]>(`SELECT day_ms,BIN_TO_UUID(account_id) id,
        SUM(text_count) texts,SUM(media_count) media,SUM(attachments) attachments FROM (
          SELECT account_id,day_ms,text_count,media_count,attachments FROM activity_daily
            WHERE zone=? AND day_ms>=? AND account_id IN (${slots})
          UNION ALL SELECT account_id,day_ms,text_count,media_count,attachments FROM activity_delta
            WHERE zone=? AND day_ms>=? AND account_id IN (${slots})
        ) s GROUP BY account_id,day_ms`,[zone,Math.min(...dates),...ids,zone,Math.min(...dates),...ids]) : [[] as RowDataPacket[]];
      const seen = new Map(known.map(row=>[row.day_ms+':'+row.id,row]));
      for (const [i,start] of dates.entries()) {
        const entries = new Map<string,Group>();
        for (const [j,id] of ids.entries()) {
          const recovered = membership[i]![j]!;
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
          entries.set(id,{counts:delta,online:false,recovered});
        }
        await aggregateDay(db,start,entries,0);
      }
    }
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
  return withActivityLock(pool, async db=>{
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
      await sampleTraffic(db, writer, now, sample.hours);
      for (const id of sample.accounts) group(localDayStart(now),id.toLowerCase()).online = true;
    }
    for (const [start,day] of groups) {
      const list = [...day];
      const ids: string[] = [];
      for (let i=0; i<list.length; i+=batchSize) {
        ids.push(...await aggregateDay(db,start,new Map(list.slice(i,i+batchSize)),Math.floor(now/60000)));
      }
      if (ids.length) sketch.set(start,ids);
    }
    if (rows.length) {
      await db.execute(`DELETE FROM activity_delta WHERE zone=? AND (day_ms,event_id) IN (${rows.map(() => '(?,?)').join(',')})`,
        [zone,...rows.flatMap(row => [row.day_ms,row.event_id])]);
    }
    if (rows.length >= 64) {
      await db.execute(`INSERT INTO activity_flushes(zone,day_ms,batch_id,at_ms,events,duration_ms)
        VALUES(?,?,UUID_TO_BIN(?),?,?,?)`,[zone,localDayStart(now),randomUUID(),now,rows.length,Math.max(0,Date.now()-now)]);
      await db.execute('DELETE FROM activity_flushes WHERE zone=? AND day_ms<? LIMIT 128',[zone,localDayStart(now,-30)]);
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
        AND (text_count+media_count+read_count+legacy_flags)>0 ORDER BY account_id LIMIT 1024`, [zone,start,cursor,cursor]);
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
      await migration;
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
  return { count, level, historical, partial:historical>0 };
}

async function visibleConversations(db: PoolConnection, pool: Pool, viewer: string, account: string,
  start: number): Promise<ConversationActivity[]> {
  const own = viewer===account;
  // The current store creates direct conversations only. Reject broken pairs before
  // aggregation. The viewer controls access, the subject determines the counterpart.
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
    ), visible AS (
      SELECT m.conversation_id,
        COUNT(DISTINCT IF(m.system_kind IS NULL,m.seq,NULL)) messages,
        COUNT(DISTINCT IF(m.system_kind='friend_added',m.seq,NULL)) friendships,
        COUNT(IF(m.system_kind IS NULL,o.media_id,NULL)) attachments
      FROM eligible me JOIN messages m ON m.conversation_id=me.conversation_id
      LEFT JOIN message_visibility v ON v.conversation_id=m.conversation_id AND v.seq=m.seq AND v.account_id=UUID_TO_BIN(?)
      LEFT JOIN media_objects o ON o.conversation_id=m.conversation_id AND o.message_seq=m.seq
      WHERE m.created_at>=FROM_UNIXTIME(?/1000) AND m.created_at<FROM_UNIXTIME(?/1000)
        AND m.chat_type='cloud' AND m.recalled_at IS NULL AND v.deleted_at IS NULL
        AND ((m.system_kind IS NULL AND m.sender_account_id=UUID_TO_BIN(?)) OR m.system_kind='friend_added')
        AND (m.audience_account_id IS NULL OR m.audience_account_id=UUID_TO_BIN(?))
        ${readableBy(pool,'me.account_id')}
      GROUP BY m.conversation_id
    )
    SELECT BIN_TO_UUID(e.conversation_id) id, BIN_TO_UUID(u.account_id) counterpart_id, u.username,
      v.messages,v.attachments,v.friendships,a.read_count reads_total,a.added,a.removed
    FROM eligible e
    LEFT JOIN visible v USING(conversation_id)
    LEFT JOIN activity_context a ON a.conversation_id=e.conversation_id AND a.account_id=UUID_TO_BIN(?)
      AND a.zone=? AND a.day_ms=? AND ?=1
    LEFT JOIN users u ON u.account_id=e.counterpart_id AND u.account_id<>e.account_id AND u.status='active'
    WHERE v.conversation_id IS NOT NULL OR a.conversation_id IS NOT NULL
    ORDER BY messages DESC,id`,
  [viewer,account,viewer,start,localDayStart(start,1),account,viewer,account,zone,start,Number(own)]);
  return items.map((row): ConversationActivity => ({
    id: String(row.id),
    target: {
      kind: 'direct',
      counterpart: !own ? 'viewer' : row.counterpart_id
        ? {accountId: String(row.counterpart_id), username: String(row.username)}
        : null,
    },
    messages:Number(row.messages), attachments:Number(row.attachments),
    added:Math.max(Number(row.friendships),Number(row.added)), removed:Number(row.removed), reads:Number(row.reads_total),
  }));
}

export async function readCalendar(pool: Pool, viewer: string, account: string, year: number, day?: string): Promise<ActivityCalendar> {
  const today = calendarDay(Date.now());
  const currentYear = Number(today.slice(0,4));
  const own = viewer===account;
  if (day && (!day.startsWith(year+'-') || day>today || calendarDay(+new Date(day+'T12:00:00'))!==day)) {
    throw new DirectoryError('invalid_request');
  }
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
    const [first] = await db.execute<RowDataPacket[]>('SELECT MIN(day_ms) start FROM activity_daily WHERE zone=? AND account_id=UUID_TO_BIN(?)',[zone,account]);
    const [rows] = await db.execute<RowDataPacket[]>(`SELECT * FROM activity_daily
      WHERE zone=? AND account_id=UUID_TO_BIN(?) AND day_ms>=? AND day_ms<? ORDER BY day_ms`,
    [zone,account,+new Date(year,0,1),+new Date(year+1,0,1)]);
    const response: ActivityCalendar = {
      year,today,firstYear:new Date(Number(first[0]?.start ?? Date.now())).getFullYear(),
      days: rows.flatMap(row=>{
        const {count,level,partial} = activitySummary(counts(row),Number(row.minutes),Number(row.legacy_flags));
        return count ? [{ date:calendarDay(Number(row.day_ms)),count,level,partial }] : [];
      }),
    };
    if (!day) return response;
    const start = +new Date(day+'T00:00:00');
    const record = rows.find(row=>Number(row.day_ms)===start);
    const values = counts(record);
    const minutes = Number(record?.minutes??0);
    const { count,historical } = activitySummary(values,minutes,Number(record?.legacy_flags??0));
    const conversations = await visibleConversations(db,pool,viewer,account,start);
    const visible = conversations.reduce((total,c)=>total+c.messages+c.attachments+c.added+c.removed+c.reads,0);
    const privateCount = own ? 0 : Math.max(0,count-visible);
    response.detail = {
      date:day, private:privateCount>0, privateCount, conversations,
      ...(own ? { own: { messages:sent(values),attachments:values.attachments,reads:values.read_count,
        added:values.added,removed:values.removed,minutes,historical } } : {}),
    };
    return response;
  } finally {
    await db.rollback().catch(()=>db.destroy());
    db.release();
  }
}
