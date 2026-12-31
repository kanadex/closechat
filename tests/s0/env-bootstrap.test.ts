import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporary-directory.ts';
import { join } from 'node:path';
import { ensureEnvFile } from '../../packages/api-server/src/env-reconcile.ts';
import { parseEnv } from 'node:util';


test('a development host without .env gets one generated from the schema', t => {
  const root = temporaryDirectory(t, 'boot');
  assert.equal(ensureEnvFile(root, { NODE_ENV: 'development' } as NodeJS.ProcessEnv), 'created');
  const text = readFileSync(join(root, '.env'), 'utf8');
  assert.ok(text.startsWith('# 本文件由'), 'the generated banner explains where it came from');
  const env = parseEnv(text);
  assert.equal(env.NODE_ENV, 'development');
  assert.equal(env.CLOSECHAT_PUBLIC_ORIGINS, 'self');
  assert.equal(ensureEnvFile(root, { NODE_ENV: 'development' } as NodeJS.ProcessEnv), 'existing', 'a second boot leaves it alone');
});

test('production never invents a .env file', t => {
  const root = temporaryDirectory(t, 'boot');
  assert.equal(ensureEnvFile(root, { NODE_ENV: 'production' } as NodeJS.ProcessEnv), 'refused');
  assert.equal(existsSync(join(root, '.env')), false, 'no file is written');
});

test('an existing .env is never touched', t => {
  const root = temporaryDirectory(t, 'boot');
  writeFileSync(join(root, '.env'), 'NODE_ENV=development\nCLOSECHAT_HOST=127.0.0.1\n', 'utf8');
  assert.equal(ensureEnvFile(root, { NODE_ENV: 'development' } as NodeJS.ProcessEnv), 'existing');
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'NODE_ENV=development\nCLOSECHAT_HOST=127.0.0.1\n');
});
