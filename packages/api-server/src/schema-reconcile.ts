/*
 * Compares declared structure with live metadata and generates additive DDL.
 * Changes that require data migration are reported as blockers before any write.
 */
import { createHash } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { DatabaseClient } from './database.ts';
import { communityTables, reactionTables, chatMessageExtensionColumns, type TableDefinition } from './schema.ts';

export interface ColumnState { type: string; required: boolean }
export interface TableState {
  columns: Map<string, ColumnState>;
  primary: string[];
  uniques: string[][];
  indexes?: Map<string, string[]>;
  constraints: Set<string>;
  engine?: string;
}
export type Snapshot = Map<string, TableState>;
export type SchemaAction = { table: string; sql: string };
export interface SchemaPlan { actions: SchemaAction[]; blockers: string[] }

export function quote(client: DatabaseClient, name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error('Invalid schema identifier');
  const delimiter = client === 'mysql' ? String.fromCharCode(96) : '"';
  return delimiter + name + delimiter;
}

function renderColumn(client: DatabaseClient, name: string, definition: string): string {
  const q = quote(client, name);
  if (client === 'mysql') return q + ' ' + definition;
  let check: string | undefined;
  const type = definition.replace(/^ENUM\(([^)]+)\)/, (_, options: string) => {
    check = 'CHECK (' + q + ' IN (' + options + '))';
    return 'TEXT';
  }).replace(/^(VAR)?BINARY\((\d+)\)/, (_, variable: string | undefined, size: string) => {
    const length = client === 'sqlite' ? 'length' : 'octet_length';
    check = 'CHECK (' + length + '(' + q + ') ' + (variable ? '<=' : '=') + ' ' + size + ')';
    return client === 'sqlite' ? 'BLOB' : 'BYTEA';
  }).replace(/^MEDIUMBLOB/, client === 'sqlite' ? 'BLOB' : 'BYTEA')
    .replace(/^MEDIUMTEXT/, 'TEXT')
    .replace(/^DATETIME\(3\)/, client === 'sqlite' ? 'TEXT' : 'TIMESTAMP(3) WITHOUT TIME ZONE')
    .replace(/^JSON\b/, client === 'sqlite' ? 'TEXT' : 'JSONB')
    .replace(/^(BIGINT|SMALLINT|TINYINT|INT) UNSIGNED/, (_, base: string) => {
      check = 'CHECK (' + q + ' >= 0)';
      return base === 'BIGINT' ? 'BIGINT' : 'INTEGER';
    }).replace(/ CHARACTER SET ascii COLLATE ascii_bin/g, client === 'sqlite' ? ' COLLATE BINARY' : ' COLLATE "C"')
    .replace(/ ON UPDATE CURRENT_TIMESTAMP\(3\)/g, '')
    .replace(/CURRENT_TIMESTAMP\(3\)/g, client === 'sqlite' ? 'CURRENT_TIMESTAMP' : 'CURRENT_TIMESTAMP(3)');
  return q + ' ' + type + (check ? ' ' + check : '');
}

function indexDefinition(value: string) {
  const match = /^(UNIQUE )?KEY (\w+) \(([^)]+)\)$/.exec(value);
  if (!match) return null;
  return { unique: !!match[1], name: match[2]!, columns: match[3]!.split(',').map(col => col.trim()) };
}

export function createTable(client: DatabaseClient, table: TableDefinition): SchemaAction[] {
  const definitions = Object.entries(table.columns).map(([column, def]) => renderColumn(client, column, def));
  const indexes: SchemaAction[] = [];
  for (const constraint of table.constraints) {
    const index = indexDefinition(constraint);
    if (client === 'mysql' || !index) definitions.push(constraint);
    else indexes.push({ table: table.name, sql: 'CREATE ' + (index.unique ? 'UNIQUE ' : '') + 'INDEX IF NOT EXISTS ' + quote(client, index.name) + ' ON ' + quote(client, table.name) + ' (' + index.columns.map(name => quote(client, name)).join(', ') + ')' });
  }
  return [{ table: table.name, sql: 'CREATE TABLE IF NOT EXISTS ' + quote(client, table.name) + ' (\n  ' + definitions.join(',\n  ') + '\n)' + (client === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '') }, ...indexes];
}

function equalColumns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function canonicalType(type: string): string {
  return type.toLowerCase().replace(/\s+/g, '').replace(/^boolean$/, 'tinyint(1)').replace(/^integer$/, 'int').replace(/^charactervarying/, 'varchar').replace(/^timestamp\((\d+)\)withouttimezone$/, 'timestamp($1)');
}

export function planSchema(client: DatabaseClient, tables: readonly TableDefinition[], snapshot: Snapshot): SchemaPlan {
  const actions: SchemaAction[] = [];
  const blockers: string[] = [];
  for (const table of tables) {
    const actual = snapshot.get(table.name);
    if (!actual) { actions.push(...createTable(client, table)); continue; }
    if (client === 'mysql' && actual.engine !== 'InnoDB') blockers.push(table.name + ': expected InnoDB');
    const indexActions: SchemaAction[] = [];
    for (const constraint of table.constraints) {
      const primary = /^PRIMARY KEY \(([^)]+)\)$/.exec(constraint)?.[1];
      if (primary && !equalColumns(primary.split(', '), actual.primary)) blockers.push(table.name + ': primary key mismatch');
      const index = indexDefinition(constraint);
      if (index?.unique && !actual.uniques.some(columns => equalColumns(index.columns, columns))) blockers.push(table.name + ': missing unique key ' + index.name + '; inspect duplicates before adding it');
      if (index && !index.unique && actual.indexes) {
        const columns = actual.indexes.get(index.name);
        if (!columns) {
          const target = quote(client, table.name);
          const indexName = quote(client, index.name);
          const keys = index.columns.map(name => quote(client, name)).join(', ');
          indexActions.push({ table: table.name, sql: 'CREATE INDEX ' + indexName + ' ON ' + target + ' (' + keys + ')' });
        } else if (!equalColumns(index.columns, columns)) {
          blockers.push(table.name + ': incompatible index ' + index.name);
        }
      }
      const named = /^CONSTRAINT (\w+)/.exec(constraint)?.[1];
      if (named && client !== 'sqlite' && !actual.constraints.has(named)) blockers.push(table.name + ': missing constraint ' + named);
    }
    for (const [name, definition] of Object.entries(table.columns)) {
      const seen = actual.columns.get(name);
      const required = /\bNOT NULL\b/.test(definition);
      if (seen) {
        const rendered = renderColumn(client, name, definition).slice(quote(client, name).length + 1);
        const expectedType = rendered.split(/ (?:CHARACTER SET|COLLATE|NOT NULL|NULL|DEFAULT|CHECK)\b/, 1)[0]!;
        if (canonicalType(seen.type) !== canonicalType(expectedType) || seen.required !== required) blockers.push(table.name + '.' + name + ': type or nullability mismatch');
        continue;
      }
      if (required && !/\bDEFAULT\b/.test(definition) || client === 'sqlite' && /CURRENT_TIMESTAMP/.test(definition)) {
        blockers.push(table.name + '.' + name + ': explicit backfill required');
        continue;
      }
      actions.push({ table: table.name, sql: 'ALTER TABLE ' + quote(client, table.name) + ' ADD COLUMN ' + renderColumn(client, name, definition) });
    }
    actions.push(...indexActions);
  }
  return { actions, blockers };
}

export async function executeSchemaActions(actions: readonly SchemaAction[], execute: (sql: string) => Promise<void>) {
  for (const action of actions) await execute(action.sql);
  return actions.length;
}

export function reactionsReady(snapshot: Snapshot) {
  const plan = planSchema('mysql',reactionTables,snapshot);
  return !plan.actions.length && !plan.blockers.length;
}

export function describeTables(definitions:readonly TableDefinition[], snapshot:Snapshot) {
  return definitions.map(table => {
    const live = snapshot.get(table.name);
    const columns = Object.entries(table.columns).map(([name,definition]) => {
      const found = live?.columns.get(name);
      return { name,definition,actual:found?.type ?? null,required:found?.required ?? null };
    });
    return { name:table.name,exists:!!live,columns,constraints:table.constraints };
  });
}

export function communityPlan(snapshot: Snapshot) {
  // Before an initial installation the self-contained extensions can already
  // be provisioned. Foreign keys require both business tables to be visible.
  const installed = snapshot.has('users') || snapshot.has('messages') || snapshot.has('conversation_members') || snapshot.has('message_reactions');
  const definitions = installed ? [...communityTables,...reactionTables] : communityTables;
  const plan = planSchema('mysql',definitions,snapshot);
  if (installed && (!snapshot.has('messages') || !snapshot.has('conversation_members'))) {
    plan.blockers.push('message_reactions: 无法核对消息和会话成员表，请先运行 db:plan');
  }
  return {definitions,plan};
}

export async function communityCommand(pool: import('mysql2/promise').Pool, expected?: string):
Promise<import('@closechat/shared/admin').CommunityPlan> {
  const db = await pool.getConnection();
  let locked = false;
  let lock = '';
  try {
    const [rows] = await db.query('SELECT DATABASE() name');
    const name = (rows as {name:string}[])[0]!.name;
    lock = 'closechat:schema:business:'+name;
    if (expected !== undefined) {
      const [result] = await db.query('SELECT GET_LOCK(?,5) acquired',[lock]);
      locked = Number((result as {acquired:number}[])[0]?.acquired)===1;
      if (!locked) throw Error('schema_busy');
    }
    const inspect = async () => {
      const snapshot = await readMySqlSchema(db,name);
      const {definitions,plan} = communityPlan(snapshot);
      const tables = describeTables(definitions,snapshot);
      const digest = planDigest({ role:'business', name, tables:definitions, plan });
      const target = [digest.slice(0,8),digest.slice(8,12),digest.slice(12,16),digest.slice(16,20),digest.slice(20,32)].join('-');
      return { ...plan, digest, target, applied:0, tables, checkedAt:Date.now() };
    };
    const plan = await inspect();
    if (expected === undefined) return plan;
    if (plan.digest!==expected || plan.blockers.length || !plan.actions.length) throw Error('schema_changed');
    const applied = await executeSchemaActions(plan.actions,async sql => { await db.query(sql); });
    const remaining = await inspect();
    if (remaining.actions.length || remaining.blockers.length) throw Error('schema_unfinished');
    return { ...remaining, applied };
  } finally {
    if (locked) await db.query('SELECT RELEASE_LOCK(?)',[lock]).catch(() => db.destroy());
    db.release();
  }
}

/**
 * Extension columns whose absence only costs the feature they carry: text, media and
 * recall keep running, and the affected rows degrade to their own timeline slot.
 */
export const deferredMessageColumns = ['anchor_seq'] as const;

export function isDeferredMessageColumn(action: SchemaAction): boolean {
  return action.table === 'messages' && deferredMessageColumns.some(column =>
    action.sql.startsWith('ALTER TABLE ' + quote('mysql', 'messages') + ' ADD COLUMN ' + quote('mysql', column) + ' '));
}

export function isDeferredStickerSetting(action: SchemaAction): boolean {
  return action.table === 'users' && action.sql.startsWith('ALTER TABLE `users` ADD COLUMN `desktop_sticker_direct` ');
}

export function isDeferredCloudAction(action: SchemaAction): boolean {
  if (action.table === 'cloud_policy') return action.sql.startsWith('CREATE TABLE IF NOT EXISTS ');
  return action.table === 'media_objects' && /^CREATE INDEX `media_(usage|location)` ON `media_objects` /.test(action.sql);
}

export const pluginTableNames = ['plugin_registry', 'plugin_guards', 'plugin_storage', 'plugin_migrations'] as const;
export const pluginLogTable = 'plugin_logs';

/** Tables created from a plugin's declared storage schema, never core schema tables. */
export function isPluginDataTable(table: string): boolean {
  return /^plugin_[a-z0-9_]+__[a-z][a-z0-9_]*$/.test(table);
}

export function isPluginDataAction(action: SchemaAction): boolean {
  return isPluginDataTable(action.table) && /^(?:CREATE TABLE IF NOT EXISTS|CREATE (?:UNIQUE )?INDEX|ALTER TABLE )/.test(action.sql);
}

export function isPendingPlugin(action: SchemaAction): boolean {
  return ([...pluginTableNames, pluginLogTable] as readonly string[]).includes(action.table)
    && action.sql.startsWith('CREATE TABLE IF NOT EXISTS ' + quote('mysql', action.table) + ' ');
}

export function isPendingSearch(action: SchemaAction): boolean {
  if (action.table === 'search_terms' || action.table === 'search_accounts') {
    return action.sql.startsWith('CREATE TABLE IF NOT EXISTS ' + quote('mysql', action.table) + ' ');
  }
  return action.table === 'messages' && (action.sql.startsWith('ALTER TABLE `messages` ADD COLUMN `search_indexed` ')
    || action.sql.startsWith('CREATE INDEX `messages_search_backlog` ON `messages` '));
}

export function isPendingReactions(action: SchemaAction): boolean {
  return action.table === 'message_reactions' && action.sql.startsWith('CREATE TABLE IF NOT EXISTS ');
}

export function isPendingSeen(action: SchemaAction): boolean {
  return action.table === 'message_seen' && action.sql.startsWith('CREATE TABLE IF NOT EXISTS ');
}

export function isPendingPacks(action: SchemaAction): boolean {
  return action.table === 'sticker_pack_libraries' && action.sql.startsWith('CREATE TABLE IF NOT EXISTS ');
}

// Every capability is checked against its actual columns, including their types and keys.
const preferences = communityTables.find(table => table.name === 'profile_options')!;
const preferenceColumns = (...columns: string[]): TableDefinition[] => [{
  ...preferences, columns: Object.fromEntries(Object.entries(preferences.columns)
    .filter(([name]) => name === 'account_id' || name === 'revision' || columns.includes(name))),
}];
const requirements = {
  discovery: preferenceColumns('fuzzy','nickname_search'),
  scopes: preferenceColumns('details','detail_scopes'),
  heatmap: preferenceColumns('heatmap'),
  applications: communityTables.filter(table => table.name === 'friend_applications'),
  notices: communityTables.filter(table => table.name === 'notice_receipts'),
  activity: communityTables.filter(table => table.name.startsWith('activity_')),
};

export function communityCapabilities(snapshot: Snapshot) {
  function ready(tables: TableDefinition[]) {
    const plan = planSchema('mysql', tables, snapshot);
    return !plan.actions.length && !plan.blockers.length;
  }
  return {
    discovery: ready(requirements.discovery), scopes: ready(requirements.scopes),
    applications: ready(requirements.applications),
    heatmap: ready(requirements.heatmap), notices: ready(requirements.notices), activity: ready(requirements.activity),
  };
}

export function isPendingCommunity(action: SchemaAction): boolean {
  return communityTables.some(table => table.name === action.table);
}

export function isPendingChatMessageExtension(action: SchemaAction): boolean {
  if (isPendingPacks(action) || isPendingCommunity(action)) return true;
  if (isPendingSeen(action) || isPendingReactions(action)) return true;
  if (isDeferredStickerSetting(action) || isPendingPlugin(action) || isPendingSearch(action) || isDeferredCloudAction(action)) return true;
  if (action.table === 'media_objects') return action.sql.startsWith('CREATE TABLE IF NOT EXISTS ');
  if (action.table !== 'messages') return false;
  const columns = Object.keys(chatMessageExtensionColumns);
  return columns.some(column => action.sql.startsWith('ALTER TABLE ' + quote('mysql', 'messages') + ' ADD COLUMN ' + quote('mysql', column) + ' '));
}

/** A retry with the same schema cannot succeed. Keep raw DDL out of boot logs. */
export class SchemaReviewRequired extends Error {
  static readonly exitCode = 78;

  constructor(role: string, actions: SchemaAction[], blockers: string[]) {
    const missing = actions.map(({ table, sql }) => {
      const column = / ADD COLUMN `([a-z][a-z0-9_]*)` /.exec(sql)?.[1];
      const index = /^CREATE (?:UNIQUE )?INDEX `([a-z][a-z0-9_]*)` /.exec(sql)?.[1];
      return column ? table + '.' + column : index ? table + '.' + index : table;
    });
    const details = [...blockers, ...missing];
    super('数据库结构待审阅 · ' + role + ' · ' + details.slice(0, 5).join('、')
      + (details.length > 5 ? ' 等 ' + details.length + ' 项' : '') + ' · 请运行 pnpm run db:plan');
    this.name = 'SchemaReviewRequired';
  }
}

/** Both processes must agree on required tables before announcing plugin readiness. */
export function checkStartupSchema(role: string, plan: SchemaPlan) {
  const pending = plan.actions.filter(isPendingPlugin);
  const core = pending.filter(action => action.table !== pluginLogTable);
  const partial = core.length > 0 && core.length !== pluginTableNames.length;
  const required = plan.actions.filter(action => role !== 'business'
    || (!isPendingChatMessageExtension(action) && !isPluginDataAction(action))
    || (partial && core.includes(action)));
  if (required.length || plan.blockers.length) throw new SchemaReviewRequired(role, required, plan.blockers);
  return { pending, pluginsReady: core.length === 0 };
}

export function planDigest(plans: unknown): string {
  return createHash('sha256').update(JSON.stringify(plans)).digest('hex');
}

export type Row = Record<string, string | number | null>;

export async function readMySqlSchema(connection: Pick<PoolConnection, 'query'>, database: string): Promise<Snapshot> {
  const query = async (sql: string) => (await connection.query(sql, [database]))[0] as Row[];
  return collect(
    await query("SELECT t.TABLE_NAME AS table_name,t.ENGINE AS engine,c.COLUMN_NAME AS column_name,c.COLUMN_TYPE AS column_type,c.IS_NULLABLE AS nullable FROM information_schema.TABLES t JOIN information_schema.COLUMNS c USING (TABLE_SCHEMA,TABLE_NAME) WHERE t.TABLE_SCHEMA=? AND t.TABLE_TYPE='BASE TABLE'"),
    await query('SELECT TABLE_NAME AS table_name,INDEX_NAME AS index_name,COLUMN_NAME AS column_name,SEQ_IN_INDEX AS position,SUB_PART AS prefix_length,NON_UNIQUE AS non_unique FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? ORDER BY SEQ_IN_INDEX'),
    await query('SELECT TABLE_NAME AS table_name,CONSTRAINT_NAME AS constraint_name FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=?'),
  );
}

export function collect(columns: Row[], indexes: Row[], constraints: Row[]): Snapshot {
  const result: Snapshot = new Map();
  for (const row of columns) {
    const name = String(row.table_name);
    const table = result.get(name) ?? { columns: new Map(), primary: [], uniques: [], indexes: new Map(), constraints: new Set(), ...(row.engine ? { engine: String(row.engine) } : {}) };
    table.columns.set(String(row.column_name), { type: String(row.column_type), required: row.nullable === 'NO' });
    result.set(name, table);
  }
  const groups = new Map<string, { table: string; name: string; cols: string[]; unique: boolean }>();
  for (const row of indexes) {
    const table = String(row.table_name);
    const name = String(row.index_name);
    const key = table + ':' + name;
    const entry = groups.get(key) ?? { table, name, cols: [], unique: Number(row.non_unique) === 0 };
    entry.cols.push(row.prefix_length != null || row.column_name == null ? '' : String(row.column_name));
    groups.set(key, entry);
  }
  for (const { table, name, cols, unique } of groups.values()) {
    const state = result.get(table);
    if (!state) continue;
    if (name === 'PRIMARY') state.primary = cols;
    else {
      state.indexes?.set(name, cols);
      if (unique) state.uniques.push(cols);
    }
  }
  for (const row of constraints) result.get(String(row.table_name))?.constraints.add(String(row.constraint_name));
  return result;
}
