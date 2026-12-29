import assert from 'node:assert/strict';
import { runSchemaCommand } from '../src/schema-cli.ts';
import { linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { resolveDatabaseTargets } from '../src/database.ts';
import { chatMessageExtensionColumns, databaseSchema } from '../src/schema.ts';
import { communityPlan, reactionsReady, type Snapshot, checkStartupSchema, SchemaReviewRequired, isDeferredMessageColumn, isPendingChatMessageExtension,
  planSchema, pluginTableNames } from '../src/schema-reconcile.ts';
import type { TableDefinition } from '../src/schema.ts';



test('sparse read receipts are an additive business upgrade and never permit other drift', () => {
  const action = planSchema('mysql', databaseSchema.business, new Map()).actions.find(row => row.table === 'message_seen')!;
  assert.match(action.sql, /PRIMARY KEY/);
  assert.doesNotThrow(() => checkStartupSchema('business', {actions:[action], blockers:[]}));
  assert.throws(() => checkStartupSchema('business', {actions:[{...action,sql:'ALTER TABLE message_seen DROP COLUMN seq'}], blockers:[]}), SchemaReviewRequired);
});

test('admin plan and runtime recheck use the installer reaction table without exposing message columns', () => {
  const parent = {columns:new Map(),primary:[],uniques:[],constraints:new Set<string>(),engine:'InnoDB'};
  const snapshot:Snapshot = new Map([['messages',parent],['conversation_members',parent]]);
  const {plan,definitions}=communityPlan(snapshot);
  const reaction=definitions.find(row=>row.name==='message_reactions')!;
  assert.ok(reaction && !definitions.some(row=>row.name==='messages'));
  const action=plan.actions.find(row=>row.table===reaction.name)!;
  assert.deepEqual(action,planSchema('mysql',databaseSchema.business,new Map()).actions.find(row=>row.table===reaction.name));
  assert.doesNotThrow(()=>checkStartupSchema('business',{actions:[action],blockers:[]}));
  assert.equal(reactionsReady(snapshot),false);
  const columns=new Map(Object.entries(reaction.columns).map(([key,type])=>[key,{
    type:type.split(' NOT NULL')[0]!.replace(/ NULL$/,''),required:type.includes('NOT NULL'),
  }]));
  snapshot.set(reaction.name,{...parent,columns,primary:['conversation_id','seq','account_id'],
    constraints:new Set(['reaction_member_fk','reaction_message_fk'])});
  assert.equal(reactionsReady(snapshot),true);
  assert.ok(!communityPlan(snapshot).plan.actions.some(row=>row.table===reaction.name));
  snapshot.get(reaction.name)!.constraints.clear();
  assert.equal(reactionsReady(snapshot),false);
  assert.ok(communityPlan(snapshot).plan.blockers.length);
});

test('schema ownership stays separate across renderers', () => {
  for (const client of ['mysql', 'postgresql', 'sqlite'] as const) {
    const business = planSchema(client, databaseSchema.business, new Map());
    const keys = planSchema(client, databaseSchema.keys, new Map());
    const audit = planSchema(client, databaseSchema.audit, new Map());
    assert.ok(business.actions.some(action => action.table === 'devices'));
    assert.ok(business.actions.some(action => action.table === 'chat_refresh_sessions'));
    assert.ok(business.actions.some(action => action.table === 'stickers'));
    assert.ok(business.actions.some(action => action.table === 'message_reactions'));
    assert.ok(!keys.actions.some(action => action.table === 'message_reactions'));
    assert.ok(!business.actions.some(action => action.table === 'device_auth_keys' || action.table === 'account_message_keys'));
    assert.ok(keys.actions.some(action => action.table === 'device_auth_keys'));
    assert.ok(audit.actions.every(action => action.table === 'admin_audit_events'));
    for (const action of [...business.actions, ...keys.actions, ...audit.actions]) {
      assert.match(action.sql, /^CREATE (?:TABLE|(?:UNIQUE )?INDEX) /);
    }
  }
});

test('the legacy runtime permits only the named additive media upgrade', () => {
  for (const column of Object.keys(chatMessageExtensionColumns)) {
    assert.equal(isPendingChatMessageExtension({ table: 'messages', sql: 'ALTER TABLE `messages` ADD COLUMN `' + column + '` NULL' }), true);
  }
  assert.equal(isPendingChatMessageExtension({ table: 'messages', sql: 'CREATE TABLE IF NOT EXISTS messages' }), false);
  assert.equal(isPendingChatMessageExtension({ table: 'media_objects', sql: 'CREATE TABLE IF NOT EXISTS media_objects' }), true);
  assert.equal(isPendingChatMessageExtension({ table: 'media_objects', sql: 'ALTER TABLE media_objects DROP COLUMN descriptor' }), false);
});

test('a missing desktop sticker switch allows history and media but no arbitrary user schema drift', () => {
  const sql = 'ALTER TABLE `users` ADD COLUMN `desktop_sticker_direct` BOOLEAN NOT NULL DEFAULT FALSE';
  assert.equal(isPendingChatMessageExtension({ table: 'users', sql }), true);
  assert.equal(isPendingChatMessageExtension({ table: 'users', sql: sql.replace('ADD', 'DROP') }), false);
  assert.equal(isPendingChatMessageExtension({ table: 'users', sql: sql.replace('desktop_sticker_direct', 'status') }), false);
});

test('the anchor column degrades one display rule instead of the whole media upgrade', () => {
  const anchor = { table: 'messages', sql: 'ALTER TABLE `messages` ADD COLUMN `anchor_seq` BIGINT UNSIGNED NULL' };
  assert.equal(isDeferredMessageColumn(anchor), true);
  assert.equal(isPendingChatMessageExtension(anchor), true);
  assert.equal(isDeferredMessageColumn({ table: 'messages', sql: 'ALTER TABLE `messages` ADD COLUMN `content_format` TINYINT UNSIGNED NOT NULL DEFAULT 0' }), false);
  assert.equal(isDeferredMessageColumn({ table: 'media_objects', sql: 'CREATE TABLE IF NOT EXISTS media_objects' }), false);
});

test('startup identifies mandatory session columns and keeps optional upgrades separate', () => {
  const table = 'chat_refresh_sessions';
  const columns = ['login_ip', 'last_seen_at'];
  const actions = columns.map(column => ({ table, sql: 'ALTER TABLE `chat_refresh_sessions` ADD COLUMN `' + column + '` VARCHAR(45) NULL' }));
  const optional = { table: 'messages', sql: 'ALTER TABLE `messages` ADD COLUMN `anchor_seq` BIGINT UNSIGNED NULL' };
  assert.throws(() => checkStartupSchema('business', { actions: [...actions, optional], blockers: [] }), error => {
    assert.ok(error instanceof SchemaReviewRequired);
    for (const column of columns) assert.ok(error.message.includes(table + '.' + column));
    assert.match(error.message, /pnpm run db:plan/);
    assert.doesNotMatch(error.message, /ALTER TABLE|anchor_seq/);
    return true;
  });
  assert.equal(checkStartupSchema('business', { actions: [optional], blockers: [] }).pluginsReady, true);
  assert.throws(() => checkStartupSchema('keys', { actions: [optional], blockers: [] }), SchemaReviewRequired);
  assert.throws(() => checkStartupSchema('audit', { actions: [], blockers: ['incompatible index'] }), SchemaReviewRequired);
  const core = pluginTableNames.map(table => ({ table, sql: 'CREATE TABLE IF NOT EXISTS `' + table + '` (id INT)' }));
  assert.equal(checkStartupSchema('business', { actions: core, blockers: [] }).pluginsReady, false);
  assert.throws(() => checkStartupSchema('business', { actions: core.slice(1), blockers: [] }), SchemaReviewRequired);
});

test('incremental planner keeps existing rows and flags unsafe additions', () => {
  const table: TableDefinition = { name: 'items', columns: {
    id: 'INT NOT NULL', memo: 'VARCHAR(30) NULL', visible: 'BOOLEAN NOT NULL DEFAULT TRUE', account: 'BINARY(16) NOT NULL',
  }, constraints: ['PRIMARY KEY (id)'] };
  const snapshot = new Map([['items', { columns: new Map([['id', { type: 'int', required: true }]]), engine: 'InnoDB', primary: ['id'], uniques: [], constraints: new Set<string>() }]]);
  const plan = planSchema('mysql', [table], snapshot);
  assert.equal(plan.blockers.length, 1);
  assert.match(plan.blockers[0]!, /account.*backfill/);
  assert.equal(plan.actions.length, 2);
  for (const action of plan.actions) assert.match(action.sql, /^ALTER TABLE .* ADD COLUMN /);
});

test('configuration rejects shared role databases unless the single layout is chosen', () => {
  const env = {
    CLOSECHAT_DB_CLIENT: 'sqlite', CLOSECHAT_DB_SQLITE_FILE: './one.db',
    CLOSECHAT_KEY_DB_CLIENT: 'sqlite', CLOSECHAT_KEY_DB_SQLITE_FILE: './one.db',
    CLOSECHAT_AUDIT_DB_CLIENT: 'sqlite', CLOSECHAT_AUDIT_DB_SQLITE_FILE: './three.db',
  };
  assert.throws(() => resolveDatabaseTargets(env), /不同数据库/);
  const single = resolveDatabaseTargets({ ...env, CLOSECHAT_DB_LAYOUT: 'single' }, false, ['business', 'keys']);
  assert.equal(single.length, 2);
  assert.equal(single[0]!.client === 'sqlite' && single[0]!.file, single[1]!.client === 'sqlite' && single[1]!.file);
});

test('schema commands fall back to the deployment account instead of demanding a second one', () => {
  const operator = resolveDatabaseTargets({
    CLOSECHAT_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_DB_MYSQL_PORT: '3306',
    CLOSECHAT_DB_MYSQL_USER: 'runtime', CLOSECHAT_DB_MYSQL_PASSWORD: 'fixture', CLOSECHAT_DB_MYSQL_DATABASE: 'tenant_chat',
  }, true, ['business']);
  assert.equal(operator[0]!.client === 'mysql' && operator[0]!.user, 'runtime');
  assert.equal(operator[0]!.client === 'mysql' && operator[0]!.password, 'fixture');
});

test('SQLite CLI plans read-only and syncs reviewed changes on populated stores', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'closechat-schema-'));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    CLOSECHAT_DB_CLIENT: 'sqlite', CLOSECHAT_DB_SQLITE_FILE: join(cwd, 'business.db'),
    CLOSECHAT_KEY_DB_CLIENT: 'sqlite', CLOSECHAT_KEY_DB_SQLITE_FILE: join(cwd, 'keys.db'),
    CLOSECHAT_AUDIT_DB_CLIENT: 'sqlite', CLOSECHAT_AUDIT_DB_SQLITE_FILE: join(cwd, 'audit.db'),
  };
  const run = async (...args: string[]) => {
    const output: string[] = [];
    await runSchemaCommand(args, cwd, env, message => output.push(message));
    return output.join('\n');
  };
  const digest = async () => {
    const output = await run('plan');
    const match = /sha256=([a-f0-9]{64})/.exec(output);
    assert.ok(match, output);
    return match[1]!;
  };
  try {
    for (const file of [env.CLOSECHAT_DB_SQLITE_FILE, env.CLOSECHAT_KEY_DB_SQLITE_FILE, env.CLOSECHAT_AUDIT_DB_SQLITE_FILE]) new DatabaseSync(file).close();
    const initial = await digest();
    await assert.rejects(run('sync', '--digest=' + '0'.repeat(64)), /--digest=/);
    assert.equal(await digest(), initial);
    assert.match(await run('sync', '--digest=' + initial), /applied=[1-9]/);
    const current = await run('check');
    assert.equal((current.match(/add=0 blockers=0/g) ?? []).length, 3);
    const db = new DatabaseSync(env.CLOSECHAT_DB_SQLITE_FILE);
    try {
      db.exec("INSERT INTO users (account_id, username, nickname, joined_at) VALUES (zeroblob(16), 'fixture-dev', 'Fixture', CURRENT_TIMESTAMP)");
      db.exec('ALTER TABLE users DROP COLUMN bio');
      db.exec('DROP INDEX accounts_status_joined');
    } finally { db.close(); }
    assert.match(await run('sync', '--digest=' + await digest()), /applied=2 /);
    const updated = new DatabaseSync(env.CLOSECHAT_DB_SQLITE_FILE, { readOnly: true });
    try {
      assert.deepEqual({ ...updated.prepare('SELECT username, bio FROM users').get() }, { username: 'fixture-dev', bio: '' });
      assert.deepEqual(updated.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all('accounts_status_joined').map(row => row.name), ['status', 'joined_at']);
    }
    finally { updated.close(); }
    assert.match(await run('sync', '--digest=' + await digest()), /applied=0 /);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('different SQLite path spellings may not point to the same database', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'closechat-schema-alias-'));
  try {
    const business = join(cwd, 'business.db');
    const keys = join(cwd, 'linked.db');
    new DatabaseSync(business).close();
    linkSync(business, keys);
    assert.throws(() => resolveDatabaseTargets({
      CLOSECHAT_DB_CLIENT: 'sqlite', CLOSECHAT_DB_SQLITE_FILE: business,
      CLOSECHAT_KEY_DB_CLIENT: 'sqlite', CLOSECHAT_KEY_DB_SQLITE_FILE: keys,
    }, true, ['business', 'keys']), /不同数据库/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
