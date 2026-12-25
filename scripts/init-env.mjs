/*
 * Without arguments this upgrades missing entries only. Explicit commands share the
 * console's validation and publication path. All input arrives on stdin.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { EnvironmentCommand, EnvironmentError } from '../packages/api-server/src/env-command.ts';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderEnvExample } from '../packages/api-server/src/config-schema.ts';
import { reconcileEnvFile } from '../packages/api-server/src/env-reconcile.ts';

const root = process.env.CLOSECHAT_ROOT?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = resolve(root, '.env');
const args = process.argv.slice(2).filter(arg => arg !== '--');
if (args.length) {
  try {
    const action = args[0];
    if (args.length !== 1 || !['--inspect', '--document', '--test', '--preview', '--apply'].includes(action)) throw new Error();
    const input = action === '--inspect' ? null : JSON.parse(readFileSync(0, 'utf8'));
    const binding = input?.binding;
    if (['--preview','--apply'].includes(action) && Object.keys(input?.draft?.replacements ?? {}).length &&
        (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding))) throw new EnvironmentError('configuration_invalid');
    const command = new EnvironmentCommand(root, process.env, binding ? Buffer.from(binding,'hex') : undefined);
    const result = action === '--inspect' ? command.snapshot(true)
      : action === '--document' ? command.document(input.draft,true) : action === '--test' ? command.test(input.draft,true)
      : action === '--preview' ? command.preview(input.draft,true) : command.apply(input.draft,input.target,'cli',true);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify(error instanceof EnvironmentError
      ? { code: error.message, fields: error.fields } : { code: 'configuration_unavailable' }));
    process.exitCode = 1;
  }
} else if (!existsSync(envPath)) {
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(envPath, renderEnvExample(), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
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
