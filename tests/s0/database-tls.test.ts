import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveDatabaseTargets, resolveTls } from '../../packages/api-server/src/database.ts';

function fixture(overrides: Record<string, string> = {}) {
  const base: Record<string, string> = {
    NODE_ENV: 'development',
    CLOSECHAT_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_DB_MYSQL_PORT: '3306', CLOSECHAT_DB_MYSQL_USER: 'fixture_user', CLOSECHAT_DB_MYSQL_PASSWORD: 'pw',
    CLOSECHAT_DB_MYSQL_DATABASE: 'tenant_chat',
    CLOSECHAT_KEY_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_KEY_DB_MYSQL_PORT: '3306', CLOSECHAT_KEY_DB_MYSQL_USER: 'fixture_user', CLOSECHAT_KEY_DB_MYSQL_PASSWORD: 'pw',
    CLOSECHAT_KEY_DB_MYSQL_DATABASE: 'tenant_chat_keys',
    CLOSECHAT_AUDIT_DB_MYSQL_HOST: '127.0.0.1', CLOSECHAT_AUDIT_DB_MYSQL_PORT: '3306', CLOSECHAT_AUDIT_DB_MYSQL_USER: 'fixture_user', CLOSECHAT_AUDIT_DB_MYSQL_PASSWORD: 'pw',
    CLOSECHAT_AUDIT_DB_MYSQL_DATABASE: 'tenant_chat_audit',
  };
  return { ...base, ...overrides };
}

test('loopback databases run without a CA and without any switch', () => {
  const targets = resolveDatabaseTargets(fixture());
  assert.deepEqual(targets.map(target => (target.client === 'mysql' ? target.tls : 'file')), ['disabled', 'disabled', 'disabled']);
});

test('a private network database needs an explicit development opt-out', () => {
  const lan = { CLOSECHAT_DB_MYSQL_HOST: '10.20.30.40' };
  assert.throws(() => resolveDatabaseTargets(fixture(lan)), /SSL_CA_FILE/);
  const targets = resolveDatabaseTargets(fixture({ ...lan, CLOSECHAT_DB_MYSQL_TLS: 'off' }));
  assert.equal(targets[0]!.client === 'mysql' && targets[0]!.tls, 'disabled');
});

test('the opt-out is honoured everywhere and only warns', () => {
  const lan = { CLOSECHAT_DB_MYSQL_HOST: '10.20.30.40', CLOSECHAT_DB_MYSQL_TLS: 'off' };
  // 生产与公网地址都不再阻止启动：显式选择就照办，运维看那一行警告自己判断。
  for (const env of [fixture({ ...lan, NODE_ENV: 'production' }), fixture({ ...lan, CLOSECHAT_DB_MYSQL_HOST: '203.0.113.10' })]) {
    const target = resolveDatabaseTargets(env)[0]!;
    assert.equal(target.client === 'mysql' && target.tls, 'disabled');
  }
});

test('a CA file always wins and forces verified TLS', () => {
  const result = resolveTls({ base: 'CLOSECHAT_DB_MYSQL', host: '203.0.113.10', ca: 'ca.pem', env: { NODE_ENV: 'production' } });
  assert.equal(result, 'required');
  const target = resolveDatabaseTargets(fixture({
    CLOSECHAT_DB_MYSQL_HOST: '203.0.113.10',
    CLOSECHAT_DB_MYSQL_SSL_CA_FILE: 'ca.pem',
  }))[0]!;
  assert.equal(target.client === 'mysql' && target.tls, 'required');
  assert.equal(target.client === 'mysql' && target.ca, 'ca.pem');
});

test('unknown TLS settings fail closed', () => {
  assert.throws(() => resolveDatabaseTargets(fixture({
    CLOSECHAT_DB_MYSQL_HOST: '10.20.30.40', CLOSECHAT_DB_MYSQL_TLS: 'prefer',
  })), /未知的数据库 TLS 设置/);
});

test('single layout places all three table groups in the one existing database', () => {
  const targets = resolveDatabaseTargets(fixture({ CLOSECHAT_DB_LAYOUT: 'single' }));
  assert.deepEqual(targets.map(target => (target.client === 'mysql' ? target.name : 'file')), ['tenant_chat', 'tenant_chat', 'tenant_chat']);
  assert.equal(new Set(targets.map(target => (target.client === 'mysql' ? target.name : 'file'))).size, 1);
});

test('schema commands fall back to the deployment account when no schema account is configured', () => {
  const operator = resolveDatabaseTargets(fixture({ CLOSECHAT_DB_LAYOUT: 'single' }), true);
  assert.equal(operator[0]!.client === 'mysql' && operator[0]!.user, 'fixture_user');
  assert.equal(operator[0]!.client === 'mysql' && operator[0]!.password, 'pw');
});

test('an unknown database layout fails closed', () => {
  assert.throws(() => resolveDatabaseTargets(fixture({ CLOSECHAT_DB_LAYOUT: 'merged' })), /未知的数据库布局/);
});

test('custom database targets are independent of the deployment and never inferred from the role', () => {
  for (const NODE_ENV of ['development', 'production']) {
    const env = fixture({ NODE_ENV, CLOSECHAT_DB_MYSQL_DATABASE: 'team_7', CLOSECHAT_DB_MYSQL_PORT: '13306' });
    const [target] = resolveDatabaseTargets(env);
    assert.ok(target?.client === 'mysql' && target.name === 'team_7' && target.port === 13306);
    assert.throws(() => resolveDatabaseTargets({ ...env, CLOSECHAT_KEY_DB_MYSQL_DATABASE: '' }), /KEY_DB_MYSQL_DATABASE/);
    assert.throws(() => resolveDatabaseTargets({ ...env, CLOSECHAT_KEY_DB_MYSQL_DATABASE: 'team_7' }), /不同数据库/);
    assert.throws(() => resolveDatabaseTargets({ ...env, CLOSECHAT_DB_MYSQL_DATABASE: 'bad-name' }), /数据库名称/);
  }
});
