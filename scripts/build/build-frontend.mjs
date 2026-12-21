/*
 * Builds the chat and administration browser applications independently in one checked command.
 * The output paths stay owned by Vite, which keeps development and release entry points aligned.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const frontend = join(root, 'packages', 'frontend');
const vite = join(frontend, 'node_modules', 'vite', 'bin', 'vite.js');
const targets = [
  { entry: 'dist/index.html', label: '聊天前端', args: ['build'] },
  { entry: 'dist-admin/admin.html', label: '管理前端', args: ['build', '--config', 'vite.admin.config.ts'] },
];

const chatOnly = process.argv.includes('--chat');
for (const target of chatOnly ? targets.slice(0, 1) : targets) {
  const result = spawnSync(process.execPath, [vite, ...target.args], { cwd: frontend, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(target.label + '构建失败，退出码 ' + (result.status ?? 'signal'));
  const entry = join(frontend, target.entry);
  const html = readFileSync(entry, 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']\/?(assets\/[\w.-]+\.js)["']/gu)];
  if (!scripts.length || scripts.some(match => !statSync(join(dirname(entry), match[1])).size)) {
    throw new Error(target.label + '入口缺少可加载的脚本');
  }
  console.log('[build:frontend] 已校验 ' + target.entry + ' 及入口脚本');
}
