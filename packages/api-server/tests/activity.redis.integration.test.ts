/*
 * Redis 15 only. Every test owns a random namespace and removes only its own
 * known keys. Run independently of the MySQL lifecycle as well as in CI.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAdmissionRedis } from '../src/rate-limit.ts';
import { AccountActivity, activityReport, activityNamespace } from '../src/activity/accounts.ts';
import { ChatReporter, chatMonitor } from '../src/activity/telemetry.ts';

import { localDayStart } from '@closechat/shared/time-format';
const address = process.env.CLOSECHAT_TEST_REDIS_URL;
test('daily activity merges nodes and retries, preserves earlier days and limits storage',async t=>{
  const redis=await openFixture();
  const prefix='usage-fixture:'+randomUUID();
  const base=activityNamespace(prefix);
  const now=Date.now();
  const today=localDayStart(now);
  const yesterday=localDayStart(today,-1);
  const keys=[base+'last',...[today,yesterday].flatMap(d=>[base+'day:'+d,base+'members:'+d])];
  t.after(async()=>{
    try { await redis.del(...keys,base+'day:'+(localDayStart(today,-7))); } finally { redis.disconnect(); }
  });
  const secret=randomUUID(), account=randomUUID(), peer=randomUUID();
  const a=new AccountActivity(secret,prefix);
  const b=new AccountActivity(secret,prefix);
  const read=()=>activityReport(redis,prefix)(now);
  const empty=await read();
  assert.equal(empty.lastSample,null);
  assert.equal(empty.weekly,null);
  assert.equal(empty.days.length,30);
  const hour={start:today,text:3,media:1,inbound:2036,outbound:6789};
  a.record(account,'send',now);
  a.record(account,'send',now);
  b.record(account.toUpperCase(),'read',now);
  b.record(peer,'read',now);
  await Promise.all([a.flush(redis,'a',now,[hour]),b.flush(redis,'b',now,[hour])]);
  a.record(account,'send',now);
  await a.flush(redis,'a',now,[hour]);
  hour.media++;
  await a.flush(redis,'a',now,[hour]);
  const late=new AccountActivity(secret,prefix);
  late.record(account,'read',today-1);
  late.record(randomUUID(),'send',today-1);
  await late.flush(redis,'late',today-1,[]);
  const result=await read();
  const current=result.days.at(-1)!;
  assert.equal(current.minutes,1);
  assert.equal(current.active,2);
  assert.equal(current.senders,1);
  assert.equal(current.readers,2);
  assert.equal(current.text,6);
  assert.equal(current.media,3);
  assert.equal(current.inbound,4072);
  assert.equal(current.outbound,13578);
  assert.equal(result.days.at(-2)!.active,2);
  assert.equal(result.weekly,3);
  assert.equal(result.monthly,3);
  assert.equal(result.lastSample,now);
  const members=await redis.hkeys(base+'members:'+today);
  assert.equal(members.length,2);
  for (const key of keys) assert.ok(await redis.pttl(key)>0,key);
  assert.ok(await redis.ttl(base+'members:'+today)<=(localDayStart(today,2)-today)/1000);
  for (const value of [account,peer,secret]) assert.ok(!JSON.stringify(members).includes(value));
  for (const id of members) assert.ok(!JSON.stringify(result).includes(id));
  const overflow=new AccountActivity(secret,prefix,1);
  overflow.record(account,'read',now);
  overflow.record(randomUUID(),'send',now);
  await overflow.flush(redis,'limited',now,[]);
  assert.equal(await redis.hget(base+'day:'+today,'loss'),'1');
  assert.equal((await read()).days.at(-1)!.active,2);
  await redis.zadd(base+'last',localDayStart(today,-7),'week',localDayStart(today,-30),'expired');
  await redis.hset(base+'day:'+(localDayStart(today,-7)),'active','1','senders','1');
  await a.flush(redis,'a',now,[]);
  assert.equal(await redis.zscore(base+'last','expired'),null);
  assert.equal((await read()).monthly,4);
  assert.equal((await read()).weekly,3);
  await redis.del(base+'last');
  const partial=await read();
  assert.equal(partial.monthly,null);
  assert.equal(partial.weekly,null);
  assert.equal(partial.days.at(-1)!.active,2);
  await redis.del(base+'day:'+yesterday);
  await redis.set(base+'day:'+yesterday,'wrong-type','EX',60);
  const broken=await read();
  assert.equal(broken.days.at(-2)!.invalid,true);
  assert.equal(broken.days.at(-1)!.active,2);
});

async function openFixture() {
  if (!address || !/^redis:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/15$/.test(address))
    throw Error('Redis fixture must use loopback database 15');
  const redis=createAdmissionRedis(address);
  await redis.connect();
  return redis;
}

test('a malformed hourly key and a broken process sample leave daily counts and healthy samples intact',async t=>{
  const redis=await openFixture();
  const prefix='monitor-fixture:'+randomUUID();
  const live=prefix+':telemetry:v1:';
  const daily=activityNamespace(prefix);
  const now=Date.now();
  const today=localDayStart(now);
  const start=Math.floor(now/3600000)*3600000;
  const badId=randomUUID();
  const failed=live+'hour:'+start;
  const previous=live+'hour:'+(start-3600000);
  const counts=new AccountActivity(randomUUID(),prefix);
  const node=new ChatReporter(redis,prefix,()=>({
    connections:5,hours:[{start,text:4,media:2,inbound:128,outbound:64}],
  }),counts);
  t.after(async()=>{
    try {
      await redis.del(failed);
      await node.close();
      await redis.del(live+'live',live+badId,failed,previous,daily+'last',daily+'members:'+today,
        daily+'day:'+today,daily+'day:'+(localDayStart(today,1)));
    } finally { redis.disconnect(); }
  });
  await redis.set(failed,'wrong-type','EX',60);
  await redis.hset(previous,'minutes',1,'text',6);
  await redis.expire(previous,60);
  await redis.set(live+badId,'invalid','EX',60);
  await redis.zadd(live+'live',now,badId);
  counts.record(randomUUID(),'send',now);
  await assert.rejects(node.publish(),/telemetry_unavailable/);
  const result=await chatMonitor(redis,prefix)(now);
  assert.equal(result?.partialNodes,true);
  assert.equal(result?.nodes.length,1);
  assert.equal(result?.nodes[0]?.connections,5);
  assert.equal(result?.hours.at(-1)?.invalid,true);
  assert.equal(result?.hours.at(-2)?.text,6);
  const current=async()=>(await activityReport(redis,prefix)(Date.now())).days.find(d=>d.start===today);
  assert.equal((await current())?.active,1);
  assert.equal((await current())?.media,2);
  await redis.del(failed);
  await redis.zrem(live+'live',badId);
  await node.publish();
  const retry=await chatMonitor(redis,prefix)(now);
  assert.equal(retry?.partialNodes,undefined);
  assert.equal(retry?.hours.at(-1)?.media,2);
  assert.equal((await current())?.media,2);
});
