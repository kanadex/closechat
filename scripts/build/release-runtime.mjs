// Installed beside the entry points. This module must work before node_modules exists.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const dist = dirname(fileURLToPath(import.meta.url));
const root = resolve(dist, '../../..');
const state = join(root, 'node_modules', '.closechat-production');
const lock = join(root, '.closechat-install.lock');
const read = file => readFileSync(join(root, file), 'utf8');
const require = createRequire(import.meta.url);
const packageFiles = ['package.json', ...['api-server', 'shared', 'ws-server', 'frontend'].map(name => 'packages/' + name + '/package.json')];

function fingerprint() {
  // Exclude scripts, .env, operator credentials and application bundles.
  const hash = createHash('sha256');
  const add = value => hash.update(JSON.stringify(value)).update('\n');
  const libc = process.platform === 'linux' && process.report?.getReport().header.glibcVersionRuntime ? 'glibc' : 'other';
  add([1, process.platform, process.arch, process.versions.modules, libc]);
  for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc']) add(read(file).replaceAll('\r\n','\n'));
  for (const file of packageFiles) {
    const {name,version,packageManager,dependencies,optionalDependencies,peerDependencies,devDependencies,pnpm} = JSON.parse(read(file));
    add({name,version,packageManager,dependencies,optionalDependencies,peerDependencies,devDependencies,pnpm});
  }
  return hash.digest('hex');
}

function missingEntry() {
  // Never let the checkout or an ancestor's node_modules satisfy an incomplete install.
  const modules = process.platform === 'win32' ? join(root, 'node_modules') : resolve(dist, '../node_modules');
  for (const [mode, specifier] of JSON.parse(readFileSync(join(dist, 'runtime-imports.json'), 'utf8'))) {
    const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    try {
      if (!statSync(join(modules, name, 'package.json')).isFile()) return specifier;
      const entry = mode === 'require' ? require.resolve(specifier) : fileURLToPath(import.meta.resolve(specifier));
      const path = relative(root, entry);
      if (isAbsolute(path) || path.startsWith('..') || !statSync(entry).isFile()) return specifier;
    } catch { return specifier; }
  }
}
function pending(expected) {
  // The other process can remove a stale marker between a stat and a read.
  try {
    if (readFileSync(state, 'utf8') !== expected) return '依赖清单或运行平台已变化';
  } catch (error) {
    if (error.code === 'ENOENT') return '未完成生产依赖安装';
    throw error;
  }
  const missing = missingEntry();
  return missing ? '缺少依赖入口 ' + missing : '';
}

function install() {
  const pinned = JSON.parse(read('package.json')).packageManager;
  if (!/^pnpm@10\.\d+\.\d+$/.test(pinned)) throw Error('发布包缺少固定的 pnpm 10 版本');
  const windows = process.platform === 'win32';
  const run = (cmd, args, stdio, env = process.env) => {
    // Only constant arguments and the validated version reach cmd.exe.
    const program = windows ? 'cmd.exe' : cmd;
    const argv = windows ? ['/d','/s','/c',[cmd, ...args].join(' ')] : args;
    return spawnSync(program, argv, {cwd:root, stdio, env, windowsHide:true, encoding:'utf8'});
  };
  const version = run('pnpm', ['--version'], 'pipe', {...process.env, COREPACK_ENABLE_NETWORK:'0'});
  const local = version.status === 0 && version.stdout.trim() === pinned.slice(5);
  // The browser applications are prebuilt. Do not install React and all icon
  // packages on a production machine to run the API.
  const args = ['--filter', '@closechat/api-server...', 'install', '--prod', '--frozen-lockfile'];
  // A silent parent script must not suppress the installer's own progress or warnings.
  const interactive = process.stderr.isTTY && process.env.TERM !== 'dumb';
  const command = local ? 'pnpm' : 'npx';
  const commandArgs = local ? args : ['-y', pinned, ...args];
  console.error('  ' + (local ? pinned : 'npx  ' + pinned) + '    Node.js ' + process.version);
  console.error('  ' + [command, ...commandArgs].join(' '));
  const reporter = interactive ? 'default' : 'append-only';
  const result = run(command, [...commandArgs, '--reporter=' + reporter, '--loglevel=info'], ['ignore',2,2]);
  if (result.error || result.status !== 0) throw Error('生产依赖安装失败，已停止启动。' +
    (result.error?.message ?? '退出码 ' + (result.status ?? result.signal)));
}

export async function ensureDependencies({checkOnly = false, installing = false} = {}) {
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    if (!existsSync(lock)) {
      const expected = fingerprint();
      const reason = pending(expected);
      if (!reason && !existsSync(lock)) return;
      if (checkOnly) throw Error(reason || '依赖安装中');
      try {
        writeFileSync(lock, String(process.pid), {flag:'wx',mode:0o600});
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        continue;
      }
      try {
        // A concurrent launcher may already have completed while we waited.
        const current = fingerprint();
        const change = pending(current);
        if (!change) return;
        if (!installing) console.error('[deps:install] ' + change + '，按锁文件安装生产依赖');
        if (existsSync(state)) unlinkSync(state);
        install();
        const missing = missingEntry();
        if (missing) throw Error('安装后仍缺少 ' + missing + '，请检查发布目录完整性并重新执行 pnpm run deps:ensure');
        if (current !== fingerprint()) throw Error('安装期间发布文件发生变化，请完成部署后重新启动');
        const temp = state + '.' + randomUUID();
        writeFileSync(temp, current, {flag:'wx'});
        renameSync(temp, state);
        return;
      } finally { unlinkSync(lock); }
    }
    if (checkOnly || Date.now() >= deadline) throw Error('依赖安装锁仍存在：' + lock + '，请核实锁内 PID 对应的安装进程');
    await delay(250);
  }
}

// Keep Node as the service process so service managers retain the same PID and signals.
export async function launch(entry) {
  process.chdir(root);
  await ensureDependencies({checkOnly: existsSync(join(root,'.clct-native'))});
  process.argv[1] = fileURLToPath(entry);
  await import(entry.href);
}
if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  try {
    const installing=process.argv.includes('--install');
    await ensureDependencies({checkOnly:process.argv.includes('--check'),installing});
    if (!installing) console.log('[deps] 生产依赖已就绪');
  } catch (error) {
    console.error('[deps] ' + error.message);
    process.exitCode = 1;
  }
}
