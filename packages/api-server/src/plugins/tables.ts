/*
 * Declared plugin tables are the only relational data a guest command can reach.
 * The host owns identifiers, account scoping, parameter binding and value limits;
 * one call runs inside the command transaction and every mutation requires a
 * command declared as mutating so the existing audit path stays authoritative.
 */
import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';
import type { Bundle } from '../../../plugin-loader/registry.ts';
import { pluginTableName } from '../../../plugin-loader/registry.ts';

type Table = NonNullable<NonNullable<Bundle['storage']>['tables']>[number];
type Column = Table['columns'][number];
type Row = Record<string, unknown>;
type Condition = { column: string; op: 'eq' | 'in'; value: unknown };
type SqlValue = string | number | boolean | null | Buffer;

const quote = (name: string) => '`' + name + '`';
const identifier = /^[a-z][a-z0-9_]{0,32}$/;

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('plugin_input');
  return value as Row;
}

function knownKeys(row: Row, allowed: Set<string>) {
  for (const key of Object.keys(row)) if (!allowed.has(key)) throw Error('plugin_input');
}

/** Bounded CRUD over the manifest's declared tables, always scoped by the host. */
export class PluginTables {
  readonly account: string | null;
  readonly canWrite: boolean;
  readonly enabled: boolean;
  readonly tables = new Map<string, { sql: string; scope: 'account' | 'global'; columns: Map<string, Column> }>();
  readonly db: PoolConnection;

  constructor(db: PoolConnection, bundle: Bundle, account: string | null, mutates: boolean) {
    this.db = db; this.account = account; this.canWrite = mutates;
    this.enabled = Boolean(bundle.storage?.data && bundle.storage.tables?.length);
    for (const table of bundle.storage?.tables ?? []) {
      // The sealed account row is only available to the verified access bridge.
      if (table.name === bundle.access?.table) continue;
      this.tables.set(table.name, {
        sql: quote(pluginTableName(bundle.id, table.name)),
        scope: table.scope === 'global' ? 'global' : 'account',
        columns: new Map(table.columns.map(column => [column.name, column])),
      });
    }
  }

  private table(name: unknown) {
    if (!this.enabled || typeof name !== 'string') throw Error('plugin_invalid');
    const table = this.tables.get(name);
    if (!table) throw Error('plugin_invalid');
    return table;
  }

  private column(table: { columns: Map<string, Column> }, name: unknown): { name: string; column: Column } {
    if (typeof name !== 'string' || !identifier.test(name)) throw Error('plugin_input');
    const column = table.columns.get(name);
    if (!column) throw Error('plugin_input');
    return { name, column };
  }

  private value(column: Column, value: unknown): SqlValue {
    if (value === null) {
      if (column.nullable) return null;
      throw Error('plugin_input');
    }
    if (value === undefined) throw Error('plugin_input');
    switch (column.type) {
      case 'string':
        if (typeof value !== 'string' || value.length > 255) throw Error('plugin_input');
        return value;
      case 'text':
        if (typeof value !== 'string' || value.length > 16384) throw Error('plugin_input');
        return value;
      case 'integer':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw Error('plugin_input');
        return value;
      case 'boolean':
        if (typeof value !== 'boolean') throw Error('plugin_input');
        return value ? 1 : 0;
      case 'timestamp':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('plugin_input');
        return value;
      case 'json': {
        let text: string;
        try { text = JSON.stringify(value); } catch { throw Error('plugin_input'); }
        if (text === undefined || text.length > 8192) throw Error('plugin_input');
        return text;
      }
      case 'blob': {
        if (typeof value !== 'string' || value.length > 131072 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Error('plugin_input');
        const bytes = Buffer.from(value, 'base64');
        if (bytes.length > 65536 || bytes.toString('base64') !== value) throw Error('plugin_input');
        return bytes;
      }
    }
  }

  private stored(column: Column, value: unknown): unknown {
    if (value === null) return null;
    switch (column.type) {
      case 'boolean': return Boolean(Number(value));
      case 'integer':
      case 'timestamp': return Number(value);
      case 'json':
        if (typeof value === 'string') { try { return JSON.parse(value); } catch { throw Error('plugin_storage'); } }
        return value;
      case 'blob':
        if (Buffer.isBuffer(value)) return value.toString('base64');
        return typeof value === 'string' ? value : '';
      default: return value;
    }
  }

  private conditions(table: { scope: 'account' | 'global'; columns: Map<string, Column> }, input: unknown, required: boolean) {
    if (input === undefined) input = [];
    if (!Array.isArray(input) || input.length > 8) throw Error('plugin_input');
    if (required && !input.length) throw Error('plugin_input');
    const sql: string[] = [];
    const params: SqlValue[] = [];
    if (table.scope === 'account') {
      if (!this.account) throw Error('plugin_invalid');
      sql.push(quote('plugin_account_id') + '=UUID_TO_BIN(?)'); params.push(this.account);
    }
    for (const raw of input) {
      const item = object(raw);
      knownKeys(item, new Set(['column', 'op', 'value']));
      const { name, column } = this.column(table, item.column);
      if (item.op === 'eq') {
        if (item.value === null) {
          if (!column.nullable) throw Error('plugin_input');
          sql.push(quote(name) + ' IS NULL');
        } else {
          sql.push(quote(name) + '=?'); params.push(this.value(column, item.value));
        }
      } else if (item.op === 'in') {
        if (!Array.isArray(item.value) || item.value.length < 1 || item.value.length > 100) throw Error('plugin_input');
        sql.push(quote(name) + ' IN (' + item.value.map(() => '?').join(',') + ')');
        for (const value of item.value) params.push(this.value(column, value));
      } else throw Error('plugin_input');
    }
    return { sql, params };
  }

  private async run(sql: string, params: SqlValue[]) {
    try { return await this.db.execute(sql, params); }
    catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'ER_NO_SUCH_TABLE') throw Error('plugin_storage_missing');
      if (code === 'ER_DUP_ENTRY') throw Error('plugin_duplicate');
      throw Error('plugin_storage');
    }
  }

  async execute(method: string, raw: unknown): Promise<unknown> {
    if (!this.enabled) throw Error('plugin_invalid');
    const input = object(raw);
    if (method === 'tables.query') {
      knownKeys(input, new Set(['table', 'where', 'order', 'limit', 'offset']));
      const table = this.table(input.table);
      const where = this.conditions(table, input.where, false);
      const order = input.order === undefined ? [] : input.order;
      if (!Array.isArray(order) || order.length > 2) throw Error('plugin_input');
      const ordering = order.map(rawItem => {
        const item = object(rawItem);
        knownKeys(item, new Set(['column', 'direction']));
        const { name } = this.column(table, item.column);
        if (item.direction !== 'asc' && item.direction !== 'desc') throw Error('plugin_input');
        return quote(name) + ' ' + item.direction.toUpperCase();
      });
      const limit = input.limit === undefined ? 50 : input.limit;
      const offset = input.offset === undefined ? 0 : input.offset;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('plugin_input');
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 10000) throw Error('plugin_input');
      const columns = [...table.columns.keys()].map(quote).join(',');
      const sql = 'SELECT ' + columns + ' FROM ' + table.sql
        + (where.sql.length ? ' WHERE ' + where.sql.join(' AND ') : '')
        + (ordering.length ? ' ORDER BY ' + ordering.join(', ') : '') + ' LIMIT ? OFFSET ?';
      const [rows] = await this.run(sql, [...where.params, limit, offset]);
      return (rows as Row[]).map(row => {
        const value: Row = {};
        for (const [name, column] of table.columns) value[name] = this.stored(column, row[name]);
        return value;
      });
    }
    if (!this.canWrite) throw Error('plugin_invalid');
    if (method === 'tables.insert') {
      knownKeys(input, new Set(['table', 'rows']));
      const table = this.table(input.table);
      if (table.scope === 'account' && !this.account) throw Error('plugin_invalid');
      if (!Array.isArray(input.rows) || input.rows.length < 1 || input.rows.length > 20) throw Error('plugin_input');
      const names = [...table.columns.keys()];
      const columns = names.map(quote);
      if (table.scope === 'account') columns.push(quote('plugin_account_id'));
      const params: SqlValue[] = [];
      const values = input.rows.map(rawRow => {
        const row = object(rawRow);
        knownKeys(row, new Set(names));
        const placeholders = names.map(name => {
          const column = table.columns.get(name)!;
          if (!(name in row)) {
            if (column.nullable) { params.push(null); return '?'; }
            throw Error('plugin_input');
          }
          params.push(this.value(column, row[name]));
          return '?';
        });
        if (table.scope === 'account') { placeholders.push('UUID_TO_BIN(?)'); params.push(this.account!); }
        return '(' + placeholders.join(',') + ')';
      });
      await this.run('INSERT INTO ' + table.sql + ' (' + columns.join(',') + ') VALUES ' + values.join(','), params);
      return { inserted: input.rows.length };
    }
    if (method === 'tables.update') {
      knownKeys(input, new Set(['table', 'values', 'where']));
      const table = this.table(input.table);
      const values = object(input.values);
      const names = Object.keys(values);
      if (names.length < 1) throw Error('plugin_input');
      const params: SqlValue[] = [];
      const assignments = names.map(name => {
        const { column } = this.column(table, name);
        params.push(this.value(column, values[name]));
        return quote(name) + '=?';
      });
      const where = this.conditions(table, input.where, true);
      const [result] = await this.run('UPDATE ' + table.sql + ' SET ' + assignments.join(',')
        + ' WHERE ' + where.sql.join(' AND '), [...params, ...where.params]);
      return { updated: Number((result as ResultSetHeader).affectedRows ?? 0) };
    }
    if (method === 'tables.delete') {
      knownKeys(input, new Set(['table', 'where']));
      const table = this.table(input.table);
      const where = this.conditions(table, input.where, true);
      const [result] = await this.run('DELETE FROM ' + table.sql + ' WHERE ' + where.sql.join(' AND '), where.params);
      return { deleted: Number((result as ResultSetHeader).affectedRows ?? 0) };
    }
    throw Error('plugin_invalid');
  }
}
