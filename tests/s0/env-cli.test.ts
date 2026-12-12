import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { envSections, renderEnvExample } from '../../packages/api-server/src/config-schema.ts';
import { bootstrapEnvironment } from '../../packages/api-server/src/config.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temp = () => mkdtempSync(join(tmpdir(), 'closechat-envcli-'));
const run = (script, env, args = []) => execFileSync(process.execPath, [join(root, 'scripts', script), ...args],
  { env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe' });

test('the shipped template is exactly what the schema renders', () => {
  assert.equal(readFileSync(join(root, '.env.example'), 'utf8').replace(/\r\n/g, '\n'), renderEnvExample());
  assert.equal(run('build-env-example.mjs', {}, ['--check']).includes('一致'), true);
});

test('env:init creates a full .env in an empty root', () => {
  const dir = temp();
  run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  const text = readFileSync(join(dir, '.env'), 'utf8');
  assert.equal(text, renderEnvExample());
  assert.equal(parseEnv(text).CLOSECHAT_PUBLIC_ORIGINS, 'self');
});

test('env:init restores a missing key together with its schema comments', () => {
  const dir = temp();
  const schema = renderEnvExample();
  // 删掉一个带注释的键（连同它的注释行），模拟“旧版本 .env 不认识新键”。
  const victim = envSections.flatMap(section => section.entries).find(entry => entry.comments.length > 0)!.key;
  const kept = schema.split('\n').filter(line => !line.includes(victim + '=')).join('\n');
  writeFileSync(join(dir, '.env'), kept + '\n', 'utf8');
  writeFileSync(join(dir, '.env'), readFileSync(join(dir, '.env'), 'utf8')
    .split('\n').filter(line => !(line.startsWith('#') && line.includes(victim))).join('\n'), 'utf8');
  const before = readFileSync(join(dir, '.env'), 'utf8');
  assert.ok(!before.includes(victim + '='), 'the key is genuinely missing');

  run('init-env.mjs', { CLOSECHAT_ROOT: dir });

  const after = readFileSync(join(dir, '.env'), 'utf8');
  const entry = envSections.flatMap(section => section.entries).find(item => item.key === victim)!;
  assert.ok(after.includes(victim + '=' + entry.value), 'the key comes back with its default');
  for (const comment of entry.comments) assert.ok(after.includes(comment), 'its schema comment travels with it');
  assert.equal(after.match(new RegExp(victim + '=', 'g'))?.length, 1, 'it is appended once, not twice');
  assert.ok(after.startsWith(before.split('\n')[0]!), 'existing first line is untouched');
});

test('env:init is idempotent', () => {
  const dir = temp();
  run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  const first = readFileSync(join(dir, '.env'), 'utf8');
  run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), first);
});

test('production without .env refuses to boot and names the command', () => {
  const dir = temp();
  assert.throws(() => bootstrapEnvironment(dir, { NODE_ENV: 'production' } as NodeJS.ProcessEnv),
    /pnpm run env:init/);
  assert.equal(existsSync(join(dir, '.env')), false, 'no file is invented on the server');
});

test('the chat process exits 1 on production without .env, naming the command', () => {
  const dir = temp();
  const result = spawnSync(process.execPath, [join(root, 'packages/api-server/src/server.ts')], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, CLOSECHAT_ROOT: dir, NODE_ENV: 'production' },
    timeout: 60_000,
  });
  assert.notEqual(result.status, 0, 'the process must not start');
  assert.match(String(result.stderr) + String(result.stdout), /pnpm run env:init/);
  assert.equal(existsSync(join(dir, '.env')), false);
});

// 日志是运维接口：断言动作与键名，不断言时间戳或整句措辞。
const boot = (dir, env) => spawnSync(process.execPath, ['--input-type=module', '-e',
  "import { bootstrapEnvironment } from './packages/api-server/src/config.ts'; bootstrapEnvironment();"],
  { cwd: root, encoding: 'utf8', env: { ...process.env, CLOSECHAT_ROOT: dir, ...env }, timeout: 60_000 });

test('a development boot says it created .env', () => {
  const dir = temp();
  const result = boot(dir, { NODE_ENV: 'development' });
  assert.match(String(result.stdout) + String(result.stderr), /按开发默认值创建/);
});

test('a boot that fills missing keys reports the names it added', () => {
  const dir = temp();
  const entry = envSections.flatMap(section => section.entries).find(item => item.comments.length > 0 && item.key !== 'NODE_ENV')!;
  const kept = renderEnvExample().split('\n').filter(line => !line.includes(entry.key + '=')).join('\n');
  writeFileSync(join(dir, '.env'), kept + '\n', 'utf8');
  const result = boot(dir, { NODE_ENV: 'development' });
  const output = String(result.stdout) + String(result.stderr);
  assert.match(output, /补齐缺失项/);
  assert.ok(output.includes(entry.key), 'the operator learns which key was appended');
});

test('env:init distinguishes created, appended and unchanged', () => {
  const dir = temp();
  assert.match(run('init-env.mjs', { CLOSECHAT_ROOT: dir }), /已创建/);
  const entry = envSections.flatMap(section => section.entries).find(item => item.comments.length > 0 && item.key !== 'NODE_ENV')!;
  const kept = renderEnvExample().split('\n').filter(line => !line.includes(entry.key + '=')).join('\n');
  writeFileSync(join(dir, '.env'), kept + '\n', 'utf8');
  assert.match(run('init-env.mjs', { CLOSECHAT_ROOT: dir }), /已补齐缺失键/);
  assert.match(run('init-env.mjs', { CLOSECHAT_ROOT: dir }), /未做改动/);
});

test('a commented key is reported instead of being silently counted as configured', () => {
  const dir = temp();
  const entry = envSections.flatMap(section => section.entries).find(item => item.key === 'CLOSECHAT_PUBLIC_ORIGINS')!;
  const kept = renderEnvExample().split('\n').map(line => line === entry.key + '=' + entry.value ? '# ' + line : line).join('\n');
  writeFileSync(join(dir, '.env'), kept, 'utf8');
  const output = run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  assert.match(output, /只有注释行，当前不生效/);
  assert.ok(output.includes(entry.key), 'the operator learns which key is dormant');
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), kept, 'the comment is left untouched');
});
