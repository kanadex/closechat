import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderEnvExample } from '../packages/api-server/src/config-schema.ts';

const root = process.env.CLOSECHAT_ROOT?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(root, '.env.example');
const expected = renderEnvExample();
if (process.argv.includes('--check')) {
  const actual = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
  if (actual !== expected) {
    console.error('[env] .env.example 与 config-schema.ts 不一致，请运行 node scripts/build-env-example.mjs');
    process.exit(1);
  }
  console.log('[env] .env.example 与 schema 一致');
} else {
  writeFileSync(target, expected, 'utf8');
  console.log('[env] 已根据 config-schema.ts 写出 .env.example');
}
