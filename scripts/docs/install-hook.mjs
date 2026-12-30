import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = `#!/bin/sh
# CloseChat documentation index
if test -f scripts/docs/index.mjs; then
  exec node scripts/docs/index.mjs --staged
fi
`;

export function install(root) {
  if (!existsSync(resolve(root, '.git'))) return;
  const run = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const configured = run('config', '--get', 'core.hooksPath');
  if (configured.status !== 1) {
    console.log('[docs] 保留已有 hooks 配置。可在现有 pre-commit 中调用 node scripts/docs/index.mjs --staged');
    return;
  }
  const result = run('rev-parse', '--git-path', 'hooks/pre-commit');
  if (result.status !== 0) throw Error('无法定位本仓库的 Git hooks 目录');
  const target = resolve(root, result.stdout.trim());
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, hook, { flag: 'wx', mode: 0o755 });
    console.log('[docs] 已启用提交前文档索引');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('[docs] 保留已有 pre-commit');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && !process.env.CI) {
  try {
    install(fileURLToPath(new URL('../../', import.meta.url)));
  } catch (error) {
    console.error('[docs] ' + error.message + '。可用 pnpm run docs:hooks 重试。');
    if (process.argv[2] !== '--prepare') process.exitCode = 1;
  }
}
