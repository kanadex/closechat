/*
 * Declared plugin tables are created only by the administrator's explicit schema
 * sync. Callers use this lookup to report a missing table near the affected plugin
 * and to refuse loading it instead of failing later on first use.
 */
import type { Pool, PoolConnection } from 'mysql2/promise';
import { pluginStorageTables, pluginTableName, type Bundle } from '../../../plugin-loader/registry.ts';
import { planSchema, readMySqlSchema } from '../schema-reconcile.ts';
import { pluginStorageBlueprint } from './schema.ts';

export function declaredPluginTables(bundle: Bundle): string[] {
  return (pluginStorageTables(bundle)).map(table => pluginTableName(bundle.id, table.name));
}

/** Returns the missing declared tables keyed by plugin ID; no database means no tables to check. */
export async function missingPluginTables(db: Pool | PoolConnection, bundles: readonly Bundle[]): Promise<Map<string, string[]>> {
  const wanted = new Map<string, string[]>();
  for (const bundle of bundles) {
    const tables = declaredPluginTables(bundle);
    if (tables.length) wanted.set(bundle.id, tables);
  }
  if (!wanted.size) return new Map();
  const all = [...wanted.values()].flat();
  const [rows] = await db.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)', [all]);
  const existing = new Set((rows as { name: string }[]).map(row => row.name));
  const missing = new Map<string, string[]>();
  for (const [pluginId, tables] of wanted) {
    const absent = tables.filter(table => !existing.has(table));
    if (absent.length) missing.set(pluginId, absent);
  }
  return missing;
}

export type PluginStorageState = { ready: boolean; missingTables: string[]; pendingFields: number };

/** Counts pending database fields, tables and indexes for every plugin with declared tables. */
export async function pluginStorageStatus(db: Pick<PoolConnection, 'query'>, bundles: readonly Bundle[]): Promise<Map<string, PluginStorageState>> {
  const withTables = bundles.filter(bundle => pluginStorageTables(bundle).length);
  const states = new Map<string, PluginStorageState>();
  for (const bundle of withTables) states.set(bundle.id, { ready: true, missingTables: [], pendingFields: 0 });
  if (!withTables.length) return states;
  const [rows] = await db.query('SELECT DATABASE() AS name');
  const database = (rows as Array<{ name?: string }>)[0]?.name;
  if (!database) throw Error('Database not selected');
  const missing = await missingPluginTables(db as Pool | PoolConnection, withTables);
  for (const [pluginId, tables] of missing) {
    const state = states.get(pluginId);
    if (state) state.missingTables = tables;
  }
  const blueprint = pluginStorageBlueprint(withTables);
  const plan = planSchema('mysql', blueprint.tables, await readMySqlSchema(db, database));
  const tableOwner = new Map<string, { pluginId: string; columns: number }>();
  for (const bundle of withTables) {
    for (const table of pluginStorageTables(bundle)) {
      tableOwner.set(pluginTableName(bundle.id, table.name), { pluginId: bundle.id, columns: table.columns.length });
    }
  }
  for (const action of plan.actions) {
    const owner = tableOwner.get(action.table);
    const state = owner ? states.get(owner.pluginId) : undefined;
    if (!owner || !state) continue;
    state.ready = false;
    state.pendingFields += action.sql.startsWith('CREATE TABLE') ? Math.max(1, owner.columns) : 1;
  }
  for (const blocker of plan.blockers) {
    for (const [table, owner] of tableOwner) {
      if (!blocker.startsWith(table)) continue;
      const state = states.get(owner.pluginId);
      if (state) { state.ready = false; state.pendingFields += 1; break; }
    }
  }
  return states;
}
