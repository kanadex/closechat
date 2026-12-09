/*
 * Builds the chat and administration browser applications independently in one checked command.
 * The output paths stay owned by Vite, which keeps development and release entry points aligned.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const frontend = join(root, 'packages', 'frontend');
const vite = join(frontend, 'node_modules', 'vite', 'bin', 'vite.js');
const targets = [
  { label: '聊天前端', args: ['build'] },
  { label: '管理前端', args: ['build', '--config', 'vite.admin.config.ts'] },
];

for (const target of targets) {
  const result = spawnSync(process.execPath, [vite, ...target.args], { cwd: frontend, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(target.label + '构建失败，退出码 ' + (result.status ?? 'signal'));
}
console.log('[build:frontend] 聊天与管理入口已生成');
