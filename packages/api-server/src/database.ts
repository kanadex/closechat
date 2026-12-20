/*
 * Resolves database targets for the service and schema commands. Schema writers may
 * use separate credentials. Runtime pools always use the configured service identity.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPool } from 'mysql2/promise';
import { log } from './log.ts';
import type { Pool } from 'mysql2/promise';
import type { DatabaseRole } from './schema.ts';

export const databaseRoles: readonly DatabaseRole[] = ['business', 'keys', 'audit'];
export type DatabaseClient = 'mysql' | 'postgresql' | 'sqlite';
type Environment = Record<string, string | undefined>;
type NetworkTarget = { client: 'mysql' | 'postgresql'; role: DatabaseRole; host: string; port: number; name: string; user: string; password: string; ca?: string; tls: 'required' | 'disabled' };
type FileTarget = { client: 'sqlite'; role: DatabaseRole; file: string };
export type DatabaseTarget = NetworkTarget | FileTarget;

const rolePrefix = { business: 'CLOSECHAT_DB', keys: 'CLOSECHAT_KEY_DB', audit: 'CLOSECHAT_AUDIT_DB' };

export function resolveDatabaseTargets(env: Environment, operator = false, roles = databaseRoles): DatabaseTarget[] {
  const layout = (env.CLOSECHAT_DB_LAYOUT ?? 'separate').trim().toLowerCase();
  if (layout !== 'separate' && layout !== 'single') throw new Error('未知的数据库布局 CLOSECHAT_DB_LAYOUT');
  // Single layout runs all three table groups in one existing database. Table names do not
  // collide, so an installation that may only use one database still gets the full schema.
  const single = layout === 'single';
  const read = (key: string, fallback?: string) => {
    const value = env[key]?.trim() || fallback;
    if (!value) throw new Error('缺少数据库配置 ' + key);
    return value;
  };
  const targets = roles.map((role): DatabaseTarget => {
    const prefix = single ? rolePrefix.business : rolePrefix[role];
    const client = env[prefix + '_CLIENT'] || 'mysql';
    if (client === 'sqlite') {
      const file = resolve(read(prefix + '_SQLITE_FILE'));
      return { client, role, file: existsSync(file) ? realpathSync.native(file) : file };
    }
    if (client !== 'mysql' && client !== 'postgresql') throw new Error('未知数据库方言 ' + prefix + '_CLIENT');
    const base = prefix + (client === 'mysql' ? '_MYSQL' : '_PG');
    const host = read(base + '_HOST');
    const port = Number(read(base + '_PORT'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('数据库端口无效 ' + base + '_PORT');
    // An omitted role name must never select a different deployment's database.
    const name = read(base + '_DATABASE');
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(name) || name === 'cloud_notes') throw new Error('数据库名称不在允许范围');
    const ca = env[base + '_SSL_CA_FILE']?.trim();
    const tls = resolveTls({ base, host, ca, env });
    if (tls === 'required' && !ca) throw new Error('缺少数据库 CA 文件 ' + base + '_SSL_CA_FILE');
    // A separate schema account is optional; without it the deployment account applies DDL.
    const user = read(base + (operator ? '_SCHEMA_USER' : '_USER'), operator ? env[base + '_USER']?.trim() : undefined);
    const passwordKey = base + (operator ? '_SCHEMA_PASSWORD' : '_PASSWORD');
    const password = env[passwordKey] ?? (operator ? env[base + '_PASSWORD'] : undefined);
    if (!password) throw new Error('缺少数据库配置 ' + passwordKey);
    return { client, role, host, port, name, user, password, tls, ...(ca && tls === 'required' ? { ca } : {}) };
  });
  const networkNames = targets.flatMap(t => t.client === 'sqlite' ? [] : [t.name]);
  const files = targets.flatMap(target => {
    if (target.client !== 'sqlite') return [];
    if (existsSync(target.file)) {
      const stat = statSync(target.file, { bigint: true });
      if (!stat.isFile()) throw new Error('SQLite 目标必须是普通文件');
      if (stat.ino !== 0n) return [String(stat.dev) + ':' + String(stat.ino)];
    }
    return [process.platform === 'win32' ? target.file.toLowerCase() : target.file];
  });
  if (!single && (new Set(networkNames).size !== networkNames.length || new Set(files).size !== files.length)) {
    throw new Error('业务、密钥和审计必须使用不同数据库；已有一个数据库的安装可显式设置 CLOSECHAT_DB_LAYOUT=single');
  }
  return targets;
}

export function mysqlPool(target: DatabaseTarget, limit = 16): Pool {
  if (target.client !== 'mysql') throw new Error('此运行时仓储需要 MySQL');
  const { host, port, name, user, password, ca } = target;
  const verifiesTls = Boolean(ca) && target.tls === 'required';
  return createPool({
    host, port, database: name, user, password, timezone: 'Z', charset: 'utf8mb4',
    waitForConnections: true, connectionLimit: limit, queueLimit: 64, connectTimeout: 3000,
    enableKeepAlive: true, multipleStatements: false,
    // MySQL 8 默认走 caching_sha2_password：没有 TLS 时客户端要取服务器公钥才能完成认证。
    // 回环连接或显式关闭 TLS 时才走此路径。
    ...(verifiesTls && ca
      ? { ssl: { ca: readFileSync(ca, 'utf8'), rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' as const } }
      : { allowPublicKeyRetrieval: true }),
  });
}

/**
 * A configured CA always wins. Non-loopback opt-outs are logged once per target.
 */
export function resolveTls(input: { base: string; host: string; ca: string | undefined; env: Environment }): 'required' | 'disabled' {
  if (input.ca) return 'required';
  if (['127.0.0.1', '::1', 'localhost'].includes(input.host)) return 'disabled';
  const setting = (input.env[input.base + '_TLS'] ?? '').trim().toLowerCase();
  if (setting === 'off') {
    warnOnce(input.base, input.host, input.env.NODE_ENV === 'production');
    return 'disabled';
  }
  if (setting === '' || setting === 'verify') {
    throw new Error('远程数据库需要 ' + input.base + '_SSL_CA_FILE；没有证书时显式写 ' + input.base + '_TLS=off');
  }
  throw new Error('未知的数据库 TLS 设置 ' + input.base + '_TLS');
}

const warned = new Set<string>();

function warnOnce(base: string, host: string, isProduction: boolean): void {
  const key = base + '|' + host;
  if (warned.has(key)) return;
  warned.add(key);
  log('warn', '数据库连接不校验 TLS', {
    target: host, setting: base + '_TLS=off', scope: isProduction ? 'production' : 'development',
  });
}

export function isPrivateNetwork(host: string): boolean {
  if (host === 'localhost') return true;
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (parts) {
    const [a, b] = [Number(parts[1]), Number(parts[2])];
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return host === '::1' || /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe80:/i.test(host);
}
