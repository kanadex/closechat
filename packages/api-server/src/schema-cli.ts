/*
 * Plans and applies additive schema changes for business, key and audit databases.
 * No command creates a database; sync requires the digest of a fresh reviewed plan.
 */
import { existsSync } from 'node:fs';
import type { PoolConnection } from 'mysql2/promise';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { databaseSchema, type TableDefinition } from './schema.ts';
import { mysqlPool, resolveDatabaseTargets } from './database.ts';
import type { DatabaseClient, DatabaseTarget } from './database.ts';
import { collect, describeTables, executeSchemaActions, planDigest, planSchema, readMySqlSchema, type Row, type SchemaAction, type SchemaPlan, type Snapshot } from './schema-reconcile.ts';
import { type Installation } from '../../plugin-loader/registry.ts';
import { pluginStorageBlueprint } from './plugins/schema.ts';
import { PluginPackageStore, loadInstalled, loadDistribution } from './plugins/store.ts';

interface Driver {
  client: DatabaseClient;
  snapshot(): Promise<Snapshot>;
  execute(sql: string): Promise<void>;
  query?<T>(sql: string, params: unknown[]): Promise<T[]>;
  close(): Promise<void>;
  commit(): Promise<void>;
}

async function makeDriver(target: DatabaseTarget, writing: boolean): Promise<Driver> {
  if (target.client === 'sqlite') {
    if (!existsSync(target.file)) throw new Error('SQLite 数据库文件不存在 · role=' + target.role);
    // Loaded on demand: importing node:sqlite at module scope prints an experimental warning
    // in every MySQL deployment that only needed the schema reader.
    const { DatabaseSync } = await import('node:sqlite');
    const db: SqliteDatabase = new DatabaseSync(target.file, { readOnly: !writing, enableForeignKeyConstraints: true });
    if (writing) db.exec('BEGIN IMMEDIATE');
    return {
      client: 'sqlite',
      async snapshot() {
        const result: Snapshot = new Map();
        for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
          if (!/^[a-z][a-z0-9_]*$/.test(name)) continue;
          const columns = db.prepare('SELECT * FROM pragma_table_info(?)').all(name) as Array<{ name: string; type: string; pk: number; notnull: number }>;
          const indexes = db.prepare('SELECT name, "unique" AS is_unique, origin, partial FROM pragma_index_list(?)').all(name) as { name: string; is_unique: number; origin: string; partial: number }[];
          const entries = indexes.map(index => ({ ...index, columns: index.partial ? [] : (db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name) as Array<{ name: string | null }>).map(col => col.name ?? '') }));
          result.set(name, {
            columns: new Map(columns.map(col => [col.name, { type: col.type, required: !!col.notnull }])),
            primary: columns.filter(col => col.pk > 0).sort((a,b) => a.pk - b.pk).map(col => col.name),
            uniques: entries.filter(index => index.is_unique && index.origin !== 'pk').map(index => index.columns),
            indexes: new Map(entries.map(index => [index.name, index.columns])),
            constraints: new Set(),
          });
        }
        return result;
      },
      async execute(sql) { db.exec(sql); }, async commit() { if (writing) db.exec('COMMIT'); }, async close() { db.close(); },
    };
  }
  if (target.client === 'mysql') {
    const pool = mysqlPool(target, 1);
    try {
      const connection = await pool.getConnection();
      if (writing) {
        const [rows] = await connection.query('SELECT GET_LOCK(?, 5) AS acquired', ['closechat:schema:' + target.role + ':' + target.name]);
        if ((rows as Array<{ acquired: number }>)[0]?.acquired !== 1) throw new Error('不能取得数据库结构锁');
      }
      return {
        client: 'mysql',
        snapshot: () => readMySqlSchema(connection, target.name),
        async execute(sql) { await connection.query(sql); }, async commit() {},
        async query<T>(sql: string, params: unknown[]) { return (await connection.query(sql, params))[0] as T[]; },
        async close() { connection.destroy(); await pool.end(); },
      };
    } catch (error) { await pool.end(); throw error; }
  }
  const { Client } = await import('pg');
  const pg = new Client({ host: target.host, port: target.port, database: target.name, user: target.user, password: target.password, connectionTimeoutMillis: 3000, ssl: target.ca ? { ca: await readFile(target.ca, 'utf8'), rejectUnauthorized: true } : false });
  await pg.connect();
  try {
    await pg.query('SET search_path TO public');
    if (writing) {
      await pg.query('BEGIN');
      await pg.query("SELECT pg_advisory_xact_lock(hashtext('closechat:schema'))");
    }
  } catch (error) { await pg.end(); throw error; }
  const query = async (sql: string) => (await pg.query<Row>(sql)).rows;
  return {
    client: 'postgresql',
    async snapshot() {
      return collect(
        await query("SELECT t.relname AS table_name,a.attname AS column_name,format_type(a.atttypid,a.atttypmod) AS column_type,CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS nullable FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid WHERE n.nspname='public' AND t.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped"),
        await query("SELECT t.relname AS table_name,CASE WHEN i.indisprimary THEN 'PRIMARY' ELSE x.relname END AS index_name,a.attname AS column_name,k.position,CASE WHEN i.indisunique THEN 0 ELSE 1 END AS non_unique,CASE WHEN i.indpred IS NOT NULL OR i.indexprs IS NOT NULL OR NOT i.indisvalid THEN 1 ELSE NULL END AS prefix_length FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class x ON x.oid=i.indexrelid CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,position) LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum WHERE n.nspname='public' AND k.position<=i.indnkeyatts ORDER BY k.position"),
        await query("SELECT t.relname AS table_name,c.conname AS constraint_name FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'"),
      );
    },
    async execute(sql) { await pg.query(sql); },
    async commit() { if (writing) await pg.query('COMMIT'); },
    async close() { await pg.end(); },
  };
}

async function planWithPlugins(target: DatabaseTarget, driver: Driver, snapshot: Snapshot): Promise<SchemaPlan & {plugins?:readonly TableDefinition[]}> {
  const base = planSchema(target.client, databaseSchema[target.role], snapshot);
  if (target.role !== 'business' || target.client !== 'mysql' || !driver.query) return base;
  try {
    const rows = snapshot.has('plugin_registry')
      ? await driver.query<{ catalog: Installation[] | string }>('SELECT catalog FROM plugin_registry WHERE slot=1', [])
      : [];
    const saved = rows[0]?.catalog;
    const items = !saved ? [] : typeof saved === 'string' ? JSON.parse(saved) as Installation[] : saved;
    const packages = new PluginPackageStore();
    const bundles = loadDistribution();
    for (const item of items) {
      if (!item.preinstalled && !bundles.some(b => b.id === item.bundle.id)) bundles.push(loadInstalled(item,packages));
    }
    const plugins = pluginStorageBlueprint(bundles).tables;
    const pluginPlan = planSchema('mysql', plugins, snapshot);
    return { plugins, actions: [...base.actions, ...pluginPlan.actions], blockers: [...base.blockers, ...pluginPlan.blockers] };
  } catch (error) {
    return { actions: base.actions, blockers: [...base.blockers, 'plugin storage declarations: ' + (error instanceof Error ? error.message : 'invalid')] };
  }
}

export async function runSchemaCommand(args: string[], cwd: string, env: NodeJS.ProcessEnv, output = console.log): Promise<void> {
  const command = args[0];
  if (!['check', 'plan', 'sync'].includes(command ?? '')) throw new Error('用法: pnpm db:check | db:plan | db:sync --digest=<plan sha256>');
  const targets = resolveDatabaseTargets(env, true);
  const plans: Array<{ role: string; client: string; name: string; actions: SchemaAction[]; blockers: string[] }> = [];
  const drivers: Driver[] = [];
  const tables:Record<string,ReturnType<typeof describeTables>>|undefined =
    command==='plan' && args.includes('--inspect') ? {} : undefined;
  try {
    for (const target of targets) {
      const driver = await makeDriver(target, command === 'sync');
      drivers.push(driver);
      const snapshot = await driver.snapshot();
      const plan = await planWithPlugins(target, driver, snapshot);
      if (tables) tables[target.role]=describeTables([...databaseSchema[target.role],...plan.plugins??[]],snapshot);
      plans.push({ role: target.role, client: target.client, name: 'name' in target ? JSON.stringify([target.host, target.port, target.name]) : target.file, actions: plan.actions, blockers: plan.blockers });
    }
    const digest = planDigest(plans);
    if (command === 'check') {
      for (const plan of plans) output('[db:check] role=' + plan.role + ' client=' + plan.client + ' target=' + plan.name + ' add=' + plan.actions.length + ' blockers=' + plan.blockers.length);
      if (plans.some(plan => plan.blockers.length)) throw new Error('结构存在不安全差异，已停止；请审查 blocker。');
      if (args.includes('--require-ready') && plans.some(plan=>plan.actions.length)) throw Error('仍有待应用结构，请先审阅 db plan。');
      return;
    }
    if (command === 'plan') {
      const file = resolve(cwd, '.local/db-plan.json');
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ createdAt: new Date().toISOString(), digest, plans, tables }, null, 2), { mode: 0o600 });
      output('[db:plan] sha256=' + digest + ' path=' + file);
      for (const plan of plans) {
        for (const action of plan.actions) output('[' + plan.role + '] ' + action.table + ' ' + action.sql);
        for (const blocker of plan.blockers) console.error('[blocker] ' + plan.role + ' ' + blocker);
      }
      return;
    }
    const expected = args.find(argument => argument.startsWith('--digest='))?.slice('--digest='.length);
    if (!expected || expected !== digest) throw new Error('db:sync 需要本次审阅的 --digest=' + digest);
    if (plans.some(plan => plan.blockers.length)) throw new Error('检测到不安全结构差异；未应用任何语句。');
    const approved = JSON.parse(await readFile(resolve(cwd, '.local/db-plan.json'), 'utf8')) as { digest?: string; plans?: unknown };
    if (approved.digest !== digest || planDigest(approved.plans ?? null) !== digest) throw new Error('已审阅计划缺失或发生变化');

    let applied = 0;
    for (const [index, plan] of plans.entries()) {
      applied += await executeSchemaActions(plan.actions,sql => drivers[index]!.execute(sql));
    }
    for (const [index, target] of targets.entries()) {
      const remaining = await planWithPlugins(target, drivers[index]!, await drivers[index]!.snapshot());
      if (remaining.actions.length || remaining.blockers.length) {
        throw new Error('结构应用后复查失败 · role=' + target.role + ' · ' + remaining.blockers.join(', '));
      }
    }
    for (const driver of drivers) await driver.commit();
    output('[db:sync] applied=' + applied + ' sha256=' + digest + ' destructive=0');
  } finally {
    await Promise.allSettled(drivers.map(driver => driver.close()));
  }
}

async function main(): Promise<void> {
  const { instanceRoot } = await import('./local-paths.ts');
  const envPath = resolve(instanceRoot, '.env');
  const { parseEnv } = await import('node:util');
  const env = { ...(existsSync(envPath) ? parseEnv(await readFile(envPath, 'utf8')) : {}), ...process.env };
  await runSchemaCommand(process.argv.slice(2), instanceRoot, env);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) void main().catch(error => {
  console.error('[db] failed: ' + (error instanceof Error ? error.message : 'unknown error'));
  process.exitCode = 1;
});
