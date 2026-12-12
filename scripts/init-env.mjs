/*
 * Creates .env from the schema when it is missing, otherwise appends only the keys the
 * local file has never seen. Existing values are never rewritten; nothing runs at boot.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderEnvExample } from '../packages/api-server/src/config-schema.ts';
import { reconcileEnvFile } from '../packages/api-server/src/env-reconcile.ts';

const root = process.env.CLOSECHAT_ROOT?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = resolve(root, '.env');
if (!existsSync(envPath)) {
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(envPath, renderEnvExample(), { encoding: 'utf8', mode: 0o600 });
  console.log('[env] 已创建 .env（含默认值与注释），请填写凭据后启动');
} else {
  const result = reconcileEnvFile(root);
  if (result.added.length) {
    console.log('[env] 已补齐缺失键：' + result.added.join(', ') + '；重启后生效');
  } else {
    console.log('[env] 没有缺失键，未做改动');
  }
  if (result.commentsUpdated) console.log('[env] 已刷新受管注释区块（只改哨兵之间的行）');
  if (result.commented.length) {
    console.log('[env] 以下键在 .env 中只有注释行，当前不生效：' + result.commented.join(', '));
    console.log('[env] 需要启用时，去掉该行开头的 # 并按注释说明填写');
  }
}
