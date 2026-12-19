/*
 * Declarative plugin storage never touches core tables. It expands the reviewed
 * manifest into prefixed tables and lets the same additive planner produce the DDL
 * and blockers. DDL is applied only by an explicit administrator action.
 */
import { createHash } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { Bundle } from '../../../plugin-loader/registry.ts';
import { canonical, pluginStorageTables, pluginTableName } from '../../../plugin-loader/registry.ts';
import { packageDigest } from './store.ts';
import type { PluginRegistry } from './loader.ts';
import type { TableDefinition } from '../schema.ts';
import { planDigest, planSchema, readMySqlSchema, type SchemaPlan } from '../schema-reconcile.ts';

type StorageColumn = NonNullable<NonNullable<Bundle['storage']>['tables']>[number]['columns'][number];

export interface PluginStorageBlueprint {
  tables: TableDefinition[];
  plugins: Array<{ id: string; digest: string; tables: number; columns: number }>;
}

const columnTypes: Record<string, string> = {
  string: 'VARCHAR(255)', text: 'TEXT', integer: 'INT', boolean: 'TINYINT(1)', json: 'JSON', timestamp: 'BIGINT', blob: 'MEDIUMBLOB',
};

function columnDefinition(column: StorageColumn) {
  const type = columnTypes[column.type];
  if (!type) throw new Error('plugin_invalid');
  return type + (column.nullable ? ' NULL' : ' NOT NULL');
}

/** Expands every installed bundle's declared tables into deterministic TableDefinitions. */
export function pluginStorageBlueprint(bundles: readonly Bundle[]): PluginStorageBlueprint {
  const tables: TableDefinition[] = [];
  const plugins: PluginStorageBlueprint['plugins'] = [];
  const seen = new Set<string>();
  for (const bundle of bundles) {
    const declared = pluginStorageTables(bundle);
    if (!declared.length) continue;
    const own: TableDefinition[] = [];
    for (const table of declared) {
      const name = pluginTableName(bundle.id, table.name);
      if (seen.has(name)) throw new Error('plugin_conflict');
      seen.add(name);
      const columns: Record<string, string> = {};
      // Account-scoped tables keep the viewer key outside the author's schema so
      // every query and write is filtered by the host-owned primary key prefix.
      const accountScoped = table.scope !== 'global';
      if (accountScoped) columns.plugin_account_id = 'BINARY(16) NOT NULL';
      for (const column of table.columns) columns[column.name] = columnDefinition(column);
      const primary = accountScoped ? ['plugin_account_id', ...table.primary] : table.primary;
      const constraints = ['PRIMARY KEY (' + primary.join(', ') + ')'];
      for (const index of table.indexes ?? []) {
        const indexed = accountScoped ? ['plugin_account_id', ...index.columns] : index.columns;
        constraints.push((index.unique ? 'UNIQUE KEY ' : 'KEY ') + index.name + ' (' + indexed.join(', ') + ')');
      }
      own.push({ name, columns, constraints });
    }
    tables.push(...own);
    plugins.push({
      id: bundle.id,
      digest: createHash('sha256').update(canonical(own)).digest('hex'),
      tables: own.length,
      columns: own.reduce((sum, table) => sum + Object.keys(table.columns).length, 0),
    });
  }
  return { tables, plugins };
}

function reviewedDigest(bundles:readonly Bundle[],revision:number,plan:SchemaPlan) {
  return planDigest({revision,packages:bundles.map(b=>({id:b.id,version:b.version,hash:packageDigest(b)})),actions:plan.actions,blockers:plan.blockers});
}

export async function planPluginStorage(pool: Pool, bundles: readonly Bundle[],revision=0): Promise<{ plan: SchemaPlan; blueprint: PluginStorageBlueprint; digest: string }> {
  const blueprint = pluginStorageBlueprint(bundles);
  const connection = await pool.getConnection();
  try {
    const snapshot = await readMySqlSchema(connection, await currentDatabase(connection));
    const plan = planSchema('mysql', blueprint.tables, snapshot);
    return { plan, blueprint, digest: reviewedDigest(bundles,revision,plan) };
  } finally { connection.release(); }
}

async function currentDatabase(connection: PoolConnection): Promise<string> {
  const [rows] = await connection.query('SELECT DATABASE() AS name');
  const name = (rows as Array<{ name?: string }>)[0]?.name;
  if (!name) throw new Error('Database not selected');
  return name;
}

export interface PluginStorageApplyResult { applied: number; digest: string; blockers: string[]; }

/** Applies only the actions covered by the reviewed digest under one advisory lock. */
export async function applyPluginStorage(pool: Pool, bundles: readonly Bundle[], expectedDigest: string,
  review?: {registry:PluginRegistry; revision:number}): Promise<PluginStorageApplyResult> {
  const connection = await pool.getConnection();
  try {
    const [lock] = await connection.query('SELECT GET_LOCK(?, 5) AS acquired', ['closechat:plugin-schema']);
    if ((lock as Array<{ acquired: number }>)[0]?.acquired !== 1) throw new Error('plugin_schema_busy');
    try {
      if(review){
        const current=await review.registry.read(connection);
        const installed=current.items.find(entry=>entry.bundle.id===bundles[0]?.id);
        if(current.revision!==review.revision || bundles.length!==1 || !installed)throw Error('plugin_schema_stale');
        bundles=[installed.bundle];
      }
      const snapshot = await readMySqlSchema(connection, await currentDatabase(connection));
      const blueprint = pluginStorageBlueprint(bundles);
      const plan = planSchema('mysql', blueprint.tables, snapshot);
      const digest = reviewedDigest(bundles,review?.revision??0,plan);
      if (plan.blockers.length) return { applied: 0, digest, blockers: plan.blockers };
      if (digest !== expectedDigest) throw new Error('plugin_schema_stale');
      let applied = 0;
      for (const action of plan.actions) {
        await connection.query(action.sql);
        applied++;
      }
      const remaining = planSchema('mysql', blueprint.tables, await readMySqlSchema(connection, await currentDatabase(connection)));
      if (remaining.actions.length || remaining.blockers.length) throw new Error('plugin_schema_incomplete');
      for (const plugin of blueprint.plugins) {
        await connection.execute('INSERT INTO plugin_migrations (plugin_id,digest,applied_at,tables_count,columns_count) VALUES (?,?,?,?,?)'
          + ' ON DUPLICATE KEY UPDATE digest=VALUES(digest),applied_at=VALUES(applied_at),tables_count=VALUES(tables_count),columns_count=VALUES(columns_count)',
          [plugin.id, plugin.digest, Date.now(), plugin.tables, plugin.columns]);
      }
      return { applied, digest, blockers: [] };
    } finally {
      await connection.query('SELECT RELEASE_LOCK(?)', ['closechat:plugin-schema']);
    }
  } finally { connection.release(); }
}

export type { PluginStorageBlueprint as PluginStorageSchema };
