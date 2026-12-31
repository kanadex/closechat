import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { mkdtempSync, writeFileSync, readFileSync as read } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserBoundaryErrors, validateEnvironment } from '../../scripts/check-workspace.ts';
import { reconcileEnvFile } from '../../packages/api-server/src/env-reconcile.ts';
import { envSections } from '../../packages/api-server/src/config-schema.ts';

const fixture = () => parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));

test('browser entries share UI and contracts but exclude the other client and server runtimes', () => {
  const shared = ['packages/shared/src/admin.ts', 'packages/frontend/src/login-device-list.tsx'];
  const chat = 'packages/frontend/src/session-owner.ts';
  const admin = 'packages/frontend/src/admin/admin-api.ts';
  assert.deepEqual(browserBoundaryErrors('chat', [...shared, chat]), []);
  assert.deepEqual(browserBoundaryErrors('admin', [...shared, admin]), []);
  assert.equal(browserBoundaryErrors('admin', [chat, '@closechat/api-server']).length, 2);
  assert.equal(browserBoundaryErrors('chat', [admin, 'packages/ws-server/src/server.ts']).length, 2);
});

test('example satisfies the development configuration contract', () => {
  assert.deepEqual(validateEnvironment(fixture()), []);
});

test('media download mode must be present and use one of the documented values', () => {
  const env = fixture();
  assert.equal(env.CLOSECHAT_MEDIA_DOWNLOAD_MODE, 'direct');
  const fault = (message: string) => message.includes('CLOSECHAT_MEDIA_DOWNLOAD_MODE');
  for (const value of ['', 'relay ', 'Relay', 'proxy']) {
    env.CLOSECHAT_MEDIA_DOWNLOAD_MODE = value;
    assert.equal(validateEnvironment(env).filter(fault).length, 1, 'rejects ' + JSON.stringify(value));
  }
  env.CLOSECHAT_MEDIA_DOWNLOAD_MODE = 'relay';
  assert.deepEqual(validateEnvironment(env), []);
  delete (env as Record<string, string>).CLOSECHAT_MEDIA_DOWNLOAD_MODE;
  assert.equal(validateEnvironment(env).filter(fault).length, 1, 'a missing key is a defect, not a default');
});

test('rejects listener collisions, overlapping paths and shared origins', () => {
  const env = fixture();
  env.CLOSECHAT_DEV_ADMIN_PORT = env.CLOSECHAT_DEV_HTTP_PORT;
  env.CLOSECHAT_ADMIN_PATH = '/api/v1/admin';
  // Self-hosted deployments carry a port; the origin rule must accept it and still reject a duplicate.
  env.CLOSECHAT_PUBLIC_URL = 'https://chat.example.test:8443';
  env.CLOSECHAT_ADMIN_URL = env.CLOSECHAT_PUBLIC_URL;
  assert.equal(validateEnvironment(env).length, 3);
});

test('accepts a production origin with a custom port and rejects a non-HTTPS one', () => {
  const env = fixture();
  env.CLOSECHAT_PUBLIC_URL = 'https://chat.example.test:8443';
  env.CLOSECHAT_ADMIN_URL = 'https://admin.example.test:9443';
  assert.deepEqual(validateEnvironment(env).filter(message => message.includes('origin')), []);
  env.CLOSECHAT_ADMIN_URL = 'http://admin.example.test:9443';
  assert.equal(validateEnvironment(env).filter(message => message.includes('origin')).length, 1);
});

test('rejects invalid ports and a bind value that is not an address', () => {
  const env = fixture();
  env.CLOSECHAT_HOST = 'not-an-address';
  env.CLOSECHAT_HTTP_PORT = '65536';
  assert.equal(validateEnvironment(env).length, 2);
  // Public binding is a deployment choice, not a configuration error.
  const publicBind = fixture();
  publicBind.CLOSECHAT_HOST = '0.0.0.0';
  publicBind.CLOSECHAT_ADMIN_HOST = '0.0.0.0';
  assert.deepEqual(validateEnvironment(publicBind), []);
});

test('a local installation can choose its database and omit object storage', () => {
  const env = { ...fixture(), CLOSECHAT_DB_MYSQL_DATABASE: 'team_7', CLOSECHAT_DB_MYSQL_PASSWORD: 'fixture-only' };
  assert.deepEqual(validateEnvironment(env, true), []);
  const bucket = { ...env, CLOSECHAT_S3_BUCKET: 'private-files' };
  assert.equal(validateEnvironment(bucket, true).filter(message => message.includes('S3_')).length, 2);
  for (const key of ['ENDPOINT', 'BASE_URL', 'ACCESS_URL', 'REGION']) {
    const name = 'CLOSECHAT_S3_' + key;
    assert.ok(validateEnvironment({ ...fixture(), [name]: 'https://storage.example.org' }).some(message => message.includes(name)));
  }
});

test('rejects invalid database names and populated example secrets', () => {
  const env = fixture();
  env.CLOSECHAT_DB_MYSQL_DATABASE = 'invalid-name';
  env.CLOSECHAT_DB_MYSQL_PASSWORD = 'fixture-only';
  env.CLOSECHAT_REDIS_URL = 'redis://fixture:fixture@localhost:6379';
  env.CLOSECHAT_AUDIT_DSN = 'fixture-only';
  assert.equal(validateEnvironment(env).length, 4);
});

test('environment reconcile appends missing keys with their schema comments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'closechat-env-'));
  // 本地只保留一个键，并把另一个键注释掉；注释掉的键算“已出现”。
  writeFileSync(join(dir, '.env'), 'NODE_ENV=production\n# CLOSECHAT_REDIS_PREFIX=closechat:\n');
  const result = reconcileEnvFile(dir);
  assert.ok(result.added.includes('CLOSECHAT_HOST'), 'a missing key is appended');
  assert.ok(!result.added.includes('CLOSECHAT_REDIS_PREFIX'), 'a commented key counts as present');
  const after = read(join(dir, '.env'), 'utf8');
  assert.equal(after.match(/^NODE_ENV=production$/gm)?.length, 1, 'the existing value line is kept');
  assert.ok(after.includes('NODE_ENV=production'), 'its value is untouched even when a managed block is inserted above');
  assert.ok(after.includes('# ---------- 运行时 ----------'), 'the section header travels with its keys');
  const extra = envSections.flatMap(section => section.entries).find(entry => entry.key === 'CLOSECHAT_PUBLIC_ORIGINS')!;
  for (const line of extra.comments) assert.ok(after.includes(line), 'the key keeps the comment defined in the schema');
  assert.equal(after.match(/CLOSECHAT_REDIS_PREFIX=/g)?.length, 1, 'the commented key is not appended twice');
  assert.ok(after.includes('CLOSECHAT_PUBLIC_ORIGINS=self'), 'the optional list ships an explicit default');
  const again = reconcileEnvFile(dir);
  assert.deepEqual(again.added, [], 'a second run adds nothing');
  assert.ok(again.commented.includes('CLOSECHAT_REDIS_PREFIX'), 'a commented key is reported as not in effect');
});

test('the template cannot select a deployment database, and local configuration requires a database and password', () => {
  const env = fixture();
  assert.equal(env.CLOSECHAT_DB_MYSQL_DATABASE, '');
  assert.equal(validateEnvironment(env, true).length, 2);
  env.CLOSECHAT_DB_MYSQL_DATABASE = 'team_7';
  assert.ok(validateEnvironment(env).some(message => message.includes('DB_MYSQL_DATABASE')));
  assert.equal(validateEnvironment(env, true).length, 1);
  env.CLOSECHAT_DB_MYSQL_PASSWORD = 'fixture-only';
  assert.deepEqual(validateEnvironment(env, true), []);
});
