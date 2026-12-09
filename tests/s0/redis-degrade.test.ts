/* Redis outage policy: registration stays closed, the other budgets move into the process. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdmissionLimiter, createAdmissionRedis } from '../../packages/api-server/src/rate-limit.ts';

const secret = Buffer.alloc(32, 7).toString('base64url');
const offline = () => createAdmissionRedis('redis://127.0.0.1:1/0');

test('with Redis down registration stays closed while other budgets run in the process', async () => {
  const redis = offline();
  try { await redis.ping(); assert.fail('a closed port must reject the probe'); }
  catch { /* expected */ }
  finally { redis.disconnect(); }
  const limiter = new AdmissionLimiter(redis, secret, 'fixture:', true);
  await assert.rejects(limiter.registration('192.0.2.7', 'invite'), /admission_degraded/);
  assert.equal((await limiter.lookup('192.0.2.7', 'peer')).allowed, true);
  assert.equal((await limiter.mediaUpload('192.0.2.7', 'account')).allowed, true);
  assert.equal((await limiter.usernameChange('account')).allowed, true);
  assert.equal(limiter.currentMode, 'memory');
});

test('without an explicit degradation a broken connection is reported, never assumed healthy', async () => {
  const redis = offline();
  const limiter = new AdmissionLimiter(redis, secret, 'fixture:');
  try { await limiter.lookup('192.0.2.10', 'peer'); assert.fail('lookup must reject while Redis is unavailable'); }
  catch (error) { assert.ok(error instanceof Error); }
  finally { redis.disconnect(); }
  assert.equal(limiter.currentMode, 'redis');
});

test('degraded budgets keep distinct source networks apart in the same window', async () => {
  const limiter = new AdmissionLimiter(null, secret, 'fixture:', true);
  // 查询的 pair 预算是 20：第 21 次才拒绝，另一个来源仍然独立计数。
  for (let attempt = 0; attempt < 20; attempt++) assert.equal((await limiter.lookup('198.51.100.1', 'peer')).allowed, true);
  assert.equal((await limiter.lookup('198.51.100.1', 'peer')).allowed, false);
  assert.equal((await limiter.lookup('198.51.100.2', 'peer')).allowed, true);
});

test('a degradation switched on at runtime applies to the next request', async () => {
  const redis = offline();
  const limiter = new AdmissionLimiter(redis, secret, 'fixture:');
  try { await limiter.lookup('192.0.2.11', 'peer'); assert.fail('must reject before degrading'); }
  catch { /* expected */ }
  finally { redis.disconnect(); }
  limiter.degrade();
  assert.equal(limiter.currentMode, 'memory');
  assert.equal((await limiter.lookup('192.0.2.11', 'peer')).allowed, true);
});

test('degraded rename budget stops at three instead of letting every later call through', async () => {
  const limiter = new AdmissionLimiter(null, secret, 'fixture:', true);
  assert.deepEqual(await limiter.usernameChange('account-limit'), { allowed: true, remaining: 2 });
  assert.deepEqual(await limiter.usernameChange('account-limit'), { allowed: true, remaining: 1 });
  assert.deepEqual(await limiter.usernameChange('account-limit'), { allowed: true, remaining: 0 });
  // 第 4 次必须被拒；旧的 used <= 3 判据会一直返回 true。
  assert.deepEqual(await limiter.usernameChange('account-limit'), { allowed: false, remaining: 0 });
  assert.deepEqual(await limiter.usernameChange('account-limit'), { allowed: false, remaining: 0 });
  // 读取不消耗额度，另一个账号不受影响。
  assert.deepEqual(await limiter.usernameChange('account-limit', false), { allowed: true, remaining: 0 });
  assert.deepEqual(await limiter.usernameChange('account-other'), { allowed: true, remaining: 2 });
});
