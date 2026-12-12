/*
 * Focused queue gate: the grouping, ordering, badge and cancel rules run as pure tests.
 * The browser scenario registry is not implemented yet; this script does not pretend it is.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(process.execPath, ['--test', '--test-timeout=30000', 'tests/s0/upload-queue.test.ts'],
  { cwd: root, stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);
console.log('[test:queue] 队列规则用例通过；浏览器场景注册表尚未实现');
