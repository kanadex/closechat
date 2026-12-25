/*
 * Redis-backed admission budgets for registration, profile lookup, rename and admin login.
 * Counters are keyed by an HMAC of the source network and subject so Redis never holds
 * raw addresses or usernames. Registration fails closed when Redis is unavailable. A
 * degraded limiter takes over after the startup probe fails: it keeps those checks on
 * in-process windows, which bound one process the way a single Redis node would, and
 * reports its state so the caller can log it once.
 */
import { createHmac } from 'node:crypto';
import { Redis } from 'ioredis';
import { currentMediaPolicy, mediaPolicy } from './env-command.ts';
import ipaddr from 'ipaddr.js';

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface Budget {
  global: number;
  source: number;
  pair: number;
}

const consumeScript = [
  'local retry = 0',
  'for i, key in ipairs(KEYS) do',
  '  local count = tonumber(redis.call("GET", key) or "0")',
  '  local ttl = redis.call("PTTL", key)',
  '  if ttl == -1 then return redis.error_reply("missing budget expiry") end',
  '  if count >= tonumber(ARGV[i]) then retry = math.max(retry, ttl, 1) end',
  'end',
  'if retry > 0 then return retry end',
  'for _, key in ipairs(KEYS) do',
  '  if redis.call("INCR", key) == 1 then redis.call("PEXPIRE", key, ARGV[4]) end',
  'end',
  'return 0',
].join('\n');

const defaults = mediaPolicy({});
export const mediaDownloadBudget = { global: 6000, source: defaults.source, pair: defaults.pair } as const;

const budgets = {
  registration: { global: 120, source: 12, pair: 5 },
  plugin: { global: 120, source: 24, pair: 8 },
  pluginPasskey: { global: 120, source: 24, pair: 8 },
  // Pre-decryption admission remains the common ceiling for all traffic classes.
  pluginEnvelope: { global: 1200, source: 240, pair: 80 },
  pluginPresence: { global: 600, source: 120, pair: 40 },
  pluginCollection: { global: 600, source: 120, pair: 40 },
  pluginPacket: { global: 600, source: 120, pair: 40 },
  pluginRoute: { global: 2400, source: 360, pair: 180 },
  search: { global: 2400, source: 360, pair: 180 },
  lookup: { global: 600, source: 60, pair: 20 },
  mediaUpload: { global: 120, source: 24, pair: 12 },
  stickerLibrary: { global: 120, source: 24, pair: 12 },
  mediaDownload: mediaDownloadBudget,
  mediaRelay: mediaDownloadBudget,
  chatLogin: { global: 600, source: 60, pair: 12 },
  adminLogin: { global: 60, source: 10, pair: 5 },
} as const;

export type AdmissionScope = keyof typeof budgets;

export function createAdmissionRedis(url: string): Redis {
  if (!['redis:', 'rediss:'].includes(new URL(url).protocol)) throw new Error('Invalid Redis scheme');
  return new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 2000,
    commandTimeout: 1000,
  });
}

export interface AdmissionBudget {
  registration(remoteAddress: string, inviteCode: string): Promise<RateLimitDecision>;
  lookup(remoteAddress: string, username: string): Promise<RateLimitDecision>;
  mediaUpload(remoteAddress: string, accountId: string): Promise<RateLimitDecision>;
  mediaDownload(remoteAddress: string, accountId: string, relay: boolean): Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
}

export type AdmissionMode = 'redis' | 'memory';

const windowMs = 60_000;
const dayMs = 24 * 60 * 60 * 1000;
const maxTrackedKeys = 20_000;

export class AdmissionLimiter implements AdmissionBudget {
  private readonly key: Buffer;

  private readonly prefix: string;

  private readonly redis: Pick<Redis, 'eval'> | null;

  private readonly windows = new Map<string, { bucket: number; count: number }>();

  private readonly renames = new Map<string, { day: number; count: number }>();

  private mode: AdmissionMode;

  constructor(redis: Pick<Redis, 'eval'> | null, secret: string, prefix: string, degraded = false) {
    this.redis = redis;
    this.mode = degraded ? 'memory' : 'redis';
    this.key = Buffer.from(secret, 'base64url');
    if (this.key.byteLength !== 32 || this.key.toString('base64url') !== secret) {
      throw new Error('Admission secret must encode exactly 32 bytes in base64url');
    }
    if (!/^[a-zA-Z0-9:_-]{1,64}$/.test(prefix)) throw new Error('Invalid Redis namespace');
    this.prefix = prefix;
  }

  get currentMode(): AdmissionMode { return this.mode; }

  /** The startup probe failed: budgets move to this process and the caller logs it once. */
  degrade(): void {
    this.mode = 'memory';
  }

  registration(remoteAddress: string, inviteCode: string): Promise<RateLimitDecision> {
    // 注册和敏感插件命令在限流后端不可用时拒绝执行。
    if (this.mode === 'memory') return Promise.reject(new Error('admission_degraded'));
    return this.consume('registration', remoteAddress, inviteCode);
  }

  async pluginOperation(address: string, account: string, passkey = false) {
    if (!this.redis || this.mode !== 'redis') throw Error('admission_unavailable');
    return (await this.consume(passkey?'pluginPasskey':'plugin',address,account)).allowed;
  }

  async pluginTraffic(address:string,account:string,traffic:boolean|'collection'){
    if(!this.redis||this.mode!=='redis')throw Error('admission_unavailable');
    return (await this.consume(traffic==='collection'?'pluginCollection':traffic?'pluginPresence':'pluginPacket',address,account)).allowed;
  }

  async pluginCommand(address: string, account: string, packet: string) {
    if (!this.redis || this.mode !== 'redis') throw Error('admission_unavailable');
    const budget = await this.consume('pluginEnvelope',address,account);
    if (!budget.allowed) return false;
    const key = this.prefix + 'plugin:once:' + createHmac('sha256',this.key).update(packet).digest('hex');
    return Number(await this.redis.eval("return redis.call('SET',KEYS[1],'1','NX','EX',610) and 1 or 0",1,key)) === 1;
  }

  search(remoteAddress: string, accountId: string): Promise<RateLimitDecision> {
    return this.consume('search', remoteAddress, accountId);
  }

  lookup(remoteAddress: string, username: string): Promise<RateLimitDecision> {
    return this.consume('lookup', remoteAddress, username);
  }

  pluginRoute(remoteAddress: string, subject: string): Promise<RateLimitDecision> {
    return this.consume('pluginRoute', remoteAddress, subject);
  }

  stickerLibrary(remoteAddress: string, accountId: string): Promise<RateLimitDecision> {
    return this.consume('stickerLibrary', remoteAddress, accountId);
  }

  mediaUpload(remoteAddress: string, accountId: string): Promise<RateLimitDecision> {
    return this.consume('mediaUpload', remoteAddress, accountId);
  }

  mediaDownload(remoteAddress: string, accountId: string, relay: boolean): Promise<RateLimitDecision> {
    return this.consume(relay ? 'mediaRelay' : 'mediaDownload', remoteAddress, accountId);
  }

  chatLogin(address:string,username:string){
    return this.consume('chatLogin',address,username.trim().toLowerCase());
  }
  adminLogin(remoteAddress: string, username: string): Promise<RateLimitDecision> {
    return this.consume('adminLogin', remoteAddress, username);
  }

  /**
   * Renames allowed per account per rolling day. Pass consume=false to read the remaining
   * budget without spending it, which is what the settings screen needs.
   */
  async usernameChange(accountId: string, consume = true): Promise<{ allowed: boolean; remaining: number }> {
    if (this.mode === 'memory') {
      // 降级时只看得到本进程：按固定日历日计三次，不阻断改名界面。
      const day = Math.floor(Date.now() / dayMs);
      for (const [stored, entry] of this.renames) if (entry.day !== day) this.renames.delete(stored);
      const key = this.digest('username', 'account', accountId);
      const used = this.renames.get(key)?.count ?? 0;
      // 拒绝判定写在扣减之前：先看是否已用满，再决定能否再改一次。
      if (consume && used >= 3) return { allowed: false, remaining: 0 };
      const next = consume ? used + 1 : used;
      if (consume) this.renames.set(key, { day, count: next });
      return { allowed: true, remaining: Math.max(0, 3 - next) };
    }
    const key = this.prefix + '{username}:' + this.digest('username', 'account', accountId);
    const script = [
      'local used = tonumber(redis.call("GET", KEYS[1]) or "0")',
      'if ARGV[2] == "1" then',
      '  if used >= tonumber(ARGV[3]) then return {used, 0} end',
      '  used = redis.call("INCR", KEYS[1])',
      '  if used == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end',
      'end',
      'return {used, 1}',
    ].join(String.fromCharCode(10));
    const reply = await this.redis!.eval(script, 1, key, dayMs, consume ? '1' : '0', '3');
    const used = Number((reply as number[])[0]);
    // 第二个返回值表示本次是否真正扣减；0 表示已用满。
    const granted = Number((reply as number[])[1]) === 1;
    if (!Number.isSafeInteger(used)) throw new Error('Invalid Redis budget reply');
    return { allowed: granted, remaining: Math.max(0, 3 - used) };
  }

  private async consume(scope: AdmissionScope, remoteAddress: string, subjectValue: string): Promise<RateLimitDecision> {
    const policy = scope === 'mediaRelay' || scope === 'mediaDownload' ? currentMediaPolicy() : undefined;
    const budget: Budget = policy ? { global: mediaDownloadBudget.global, source: policy.source, pair: policy.pair } : budgets[scope];
    if (this.mode === 'memory') return this.consumeLocal(scope, remoteAddress, subjectValue, budget);
    const address = ipaddr.process(remoteAddress);
    const network = address.kind() === 'ipv6' ? address.toByteArray().slice(0, 8).join('.') : address.toString();
    const namespace = this.prefix + '{' + scope + '}:';
    const source = this.digest(scope, 'source', network);
    const pair = this.digest(scope, 'pair', network, subjectValue);
    const reply = await this.redis!.eval(consumeScript, 3, namespace + 'global', namespace + 'source:' + source,
      namespace + 'pair:' + pair, budget.global, budget.source, budget.pair, 60_000);
    if (typeof reply !== 'number' || !Number.isSafeInteger(reply) || reply < 0 || reply > 60_000) {
      throw new Error('Invalid Redis admission result');
    }
    return reply === 0 ? { allowed: true } : { allowed: false, retryAfterSeconds: Math.ceil(reply / 1000) };
  }

  /**
   * Per-process budgets for a Redis outage. The pair budget is enforced, matching the
   * Redis script's tightest limit. Keys are digests of scope, source network and subject;
   * the map is capped so an outage cannot grow memory without bound.
   */
  private consumeLocal(scope: AdmissionScope, remoteAddress: string, subjectValue: string, budget: Budget): RateLimitDecision {
    const address = ipaddr.process(remoteAddress);
    const network = address.kind() === 'ipv6' ? address.toByteArray().slice(0, 8).join('.') : address.toString();
    const bucket = Math.floor(Date.now() / windowMs);
    const retryAfterSeconds = Math.max(1, Math.ceil(((bucket + 1) * windowMs - Date.now()) / 1000));
    for (const [stored, entry] of this.windows) if (entry.bucket !== bucket) this.windows.delete(stored);
    const key = this.digest(scope, 'source', network) + ':' + this.digest(scope, 'pair', network, subjectValue);
    const current = this.windows.get(key);
    const used = current?.bucket === bucket ? current.count : 0;
    if (used >= budget.pair) return { allowed: false, retryAfterSeconds };
    // Every hit is counted; when the map is full the oldest pair is forgotten rather than
    // letting memory grow with the number of subjects seen during the outage.
    if (!current && this.windows.size >= maxTrackedKeys) this.windows.delete(this.windows.keys().next().value!);
    this.windows.set(key, { bucket, count: used + 1 });
    return { allowed: true };
  }

  private digest(...fields: string[]): string {
    return createHmac('sha256', this.key).update(JSON.stringify(fields)).digest('hex');
  }
}
