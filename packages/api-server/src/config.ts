/*
 * Loads the workspace .env and the machine-local secrets without depending on the
 * process working directory or on CLI flags. Existing process values always win, and an
 * empty placeholder in .env never shadows a real value from secrets.env.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { ensureEnvFile, reconcileEnvFile } from './env-reconcile.ts';
import { log } from './log.ts';

// A packaged install cannot infer its root from the module location; CLOSECHAT_ROOT is the
// only override, so every reader of .env, keys and data resolves the same directory.
export const workspaceRoot = process.env.CLOSECHAT_ROOT?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export function resolveEnvironment(root = workspaceRoot, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const file of [resolve(root, '.env'), resolve(root, '.local/secrets.env')]) {
    if (!existsSync(file)) continue;
    for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
      if (!env[key]) env[key] = value;
    }
  }
  return env;
}

/**
 * Boot-time configuration: create .env on a development host, refuse on production, then
 * load the workspace and secrets files. Exposed with an explicit root so fixtures can run
 * it against a temporary directory instead of the maintainer's workspace.
 */
export function bootstrapEnvironment(root = workspaceRoot, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const bootstrapped = ensureEnvFile(root, inherited);
  if (bootstrapped === 'refused') {
    throw new Error('缺少 .env：生产环境请先运行 pnpm run env:init 并填写凭据');
  }
  if (bootstrapped === 'created') {
    log('env', '.env 不存在，已按开发默认值创建', { path: '.env' });
  }
  const reconciled = reconcileEnvFile(root, false, true);
  if (reconciled.added.length) {
    log('env', '.env → 补齐缺失项', { count: reconciled.added.length, keys: reconciled.added.join(',') });
  }
  if (reconciled.commentsUpdated) log('env', '.env → 已刷新受管注释区块');
  if (reconciled.commented.length) {
    log('warn', '.env 中存在仅注释的键，当前不生效', { keys: reconciled.commented.join(',') });
  }
  return resolveEnvironment(root, inherited);
}

export function loadEnvironment(): void {
  Object.assign(process.env, bootstrapEnvironment());
}
