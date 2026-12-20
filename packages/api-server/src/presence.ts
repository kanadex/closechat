/*
 * Redis presence leases shared by the WS gateway and the HTTP friend list.
 * Each device owns a short lease; an account counts as online while any lease lives,
 * so a crashed socket disappears without a manual cleanup step.
 */
import type { Redis } from 'ioredis';
import type { Presence } from '@closechat/shared/protocol';
import { presenceLeaseSeconds, type PresenceStore } from '@closechat/ws-server/src/presence.ts';

export class RedisPresence implements PresenceStore {
  private readonly redis: Pick<Redis, 'set' | 'del' | 'expire' | 'sadd' | 'srem' | 'smembers' | 'exists' | 'pipeline'>;

  private readonly prefix: string;

  constructor(redis: Pick<Redis, 'set' | 'del' | 'expire' | 'sadd' | 'srem' | 'smembers' | 'exists' | 'pipeline'>, prefix: string) {
    this.redis = redis;
    this.prefix = prefix + 'presence:';
  }

  private deviceKey(deviceId: string): string { return this.prefix + 'device:' + deviceId; }

  private accountKey(accountId: string): string { return this.prefix + 'account:' + accountId; }

  async markOnline(accountId: string, deviceId: string): Promise<void> {
    await this.redis.set(this.deviceKey(deviceId), accountId, 'EX', presenceLeaseSeconds);
    await this.redis.sadd(this.accountKey(accountId), deviceId);
  }

  async markOffline(accountId: string, deviceId: string): Promise<void> {
    await this.redis.del(this.deviceKey(deviceId));
    await this.redis.srem(this.accountKey(accountId), deviceId);
  }

  async refresh(accountId: string, deviceId: string): Promise<void> {
    if(!await this.redis.expire(this.deviceKey(deviceId), presenceLeaseSeconds))await this.markOnline(accountId,deviceId);
  }

  async deviceStatus(_account:string,deviceId:string):Promise<Presence>{
    return await this.redis.exists(this.deviceKey(deviceId))?'online':'offline';
  }
  async statusOf(accountId: string): Promise<Presence> {
    const devices = await this.redis.smembers(this.accountKey(accountId));
    if (devices.length === 0) return 'offline';
    const pipeline = this.redis.pipeline();
    for (const deviceId of devices) pipeline.exists(this.deviceKey(deviceId));
    const results = await pipeline.exec();
    const stale: string[] = [];
    let online = false;
    results?.forEach((entry, index) => {
      if (Number(entry[1]) === 1) online = true;
      else stale.push(devices[index]!);
    });
    if (stale.length) await this.redis.srem(this.accountKey(accountId), ...stale).catch(() => undefined);
    return online ? 'online' : 'offline';
  }

  async statusOfMany(accountIds: readonly string[]): Promise<Record<string, Presence>> {
    const out: Record<string, Presence> = {};
    await Promise.all(accountIds.map(async accountId => { out[accountId] = await this.statusOf(accountId); }));
    return out;
  }
}
