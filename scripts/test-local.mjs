/*
 * Run the same release gate as CI before provisioning fixtures. Then check the client
 * build and run integration tests. Windows can use WSL, or pass all four test URLs
 * explicitly to select an already provisioned loopback environment.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const databases = ['closechat_test', 'closechat_keys_test', 'closechat_audit_test'];
const fixtureSql = [
  ...databases.flatMap(name => ['DROP DATABASE IF EXISTS ' + name + ';', 'CREATE DATABASE ' + name + ';']),
  "CREATE USER IF NOT EXISTS 'fixture'@'%' IDENTIFIED BY 'pw';",
  "ALTER USER 'fixture'@'%' IDENTIFIED WITH mysql_native_password BY 'pw';",
  ...databases.map(name => "GRANT ALL PRIVILEGES ON " + name + ".* TO 'fixture'@'%';"),
  'FLUSH PRIVILEGES;',
].join('\n');

// 本机没有 Playwright 自带 Chromium 时用系统 Edge；CI 不设这个键，仍用内置浏览器。
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const fixtureEnv = {
  CLOSECHAT_TEST_DATABASE_URL: 'mysql://fixture:pw@127.0.0.1:3306/closechat_test',
  CLOSECHAT_TEST_KEY_DATABASE_URL: 'mysql://fixture:pw@127.0.0.1:3306/closechat_keys_test',
  CLOSECHAT_TEST_AUDIT_DATABASE_URL: 'mysql://fixture:pw@127.0.0.1:3306/closechat_audit_test',
  CLOSECHAT_TEST_REDIS_URL: 'redis://127.0.0.1:6379/15',
  CLOSECHAT_TEST_BROWSER: '1',
  ...(process.platform === 'win32' && existsSync(edge) ? { CLOSECHAT_TEST_BROWSER_CHANNEL: 'msedge' } : {}),
};

function step(message) { console.log('[test:local] ' + message); }

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: 'inherit', ...options });
  if (result.status !== 0) {
    const code = result.status ?? 'signal';
    throw new Error(command + ' 失败（exit ' + code + '）');
  }
}

function wslDistributions() {
  if (process.platform !== 'win32') return [];
  try {
    const raw = execFileSync('wsl.exe', ['-l', '-q'], { encoding: 'buffer' });
    return raw.toString('utf16le').split(/\r?\n/u).map(line => line.replace(/\u0000/g, '').trim()).filter(Boolean);
  } catch { return []; }
}

function wsl(distro, script, options = {}) {
  return execFileSync('wsl.exe', ['-d', distro, '-e', 'bash', '-lc', script], { encoding: 'utf8', ...options });
}

function portOpen(port) {
  return new Promise(done => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
    socket.once('timeout', () => { socket.destroy(); done(false); });
  });
}

async function waitForPort(port, label) {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await portOpen(port)) return;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(label + ' 端口 ' + port + ' 在 15 秒内没有监听');
}

async function provisionWsl() {
  const configured = process.env.CLOSECHAT_TEST_WSL_DISTRO;
  const distros = wslDistributions();
  const distro = configured || distros[0];
  if (!distro) {
    throw new Error(process.platform === 'win32'
      ? '没有可用的 WSL 发行版；安装一个，或设置 CLOSECHAT_TEST_WSL_DISTRO，或直接提供 CLOSECHAT_TEST_* URL'
      : '此平台不探测 WSL；请在本机启动 MySQL 与 Redis 并提供 CLOSECHAT_TEST_* URL');
  }
  const tools = wsl(distro, 'command -v mysqladmin; command -v mysql; command -v redis-server').trim().split(/\r?\n/u).filter(Boolean);
  if (tools.length < 3) {
    throw new Error('WSL 缺少 MySQL 或 Redis 客户端：在 ' + distro + ' 内执行 sudo apt-get install -y mysql-server redis-server');
  }
  step('WSL 夹具  发行版=' + distro);
  wsl(distro, 'service mysql start >/dev/null 2>&1 || sudo -n mysqld_safe --user=mysql >/tmp/mysqld.log 2>&1 & '
    + 'command -v redis-server >/dev/null && (redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes --port 6379); true');
  // A cold MySQL can create its local socket after the service command returns.
  const alive = wsl(distro, 'for i in {1..30}; do mysqladmin ping 2>/dev/null && exit 0; sleep 0.5; done; '
    + 'mysqladmin ping 2>&1 || true').trim();
  if (!alive.includes('alive')) throw new Error('WSL 内 MySQL 未启动：' + alive);
  await waitForPort(3306, 'MySQL');
  await waitForPort(6379, 'Redis');
  step('重建隔离数据库 ' + databases.join('、'));
  wsl(distro, 'mysql -uroot', { input: fixtureSql, stdio: ['pipe', 'ignore', 'inherit'] });
}

function fingerprint(workspace, paths) {
  const hash = createHash('sha256');
  function visit(file) {
    const data = readFileSync(file);
    hash.update(JSON.stringify([file, data.length])).update(data);
  }
  for (const input of paths) {
    const base = join(workspace, input);
    if (!input.endsWith('/')) { visit(base); continue; }
    const entries = readdirSync(base, { recursive: true, withFileTypes: true });
    for (const file of entries.filter(item => item.isFile()).map(item => join(item.parentPath, item.name)).sort()) visit(file);
  }
  return hash.digest('hex');
}

export function ensureClient(workspace, build) {
  // 构建中保存的源码可能早于 index.html 写盘，却没有进入本次分块。
  const inputs = ['packages/frontend/src/', 'packages/shared/src/', 'packages/plugin-loader/',
    'packages/frontend/index.html', 'packages/frontend/vite.config.ts', 'packages/frontend/tsconfig.json',
    'packages/frontend/package.json', 'package.json', 'pnpm-lock.yaml', 'scripts/build/build-frontend.mjs'];
  const output = ['packages/frontend/dist/'];
  const stamp = join(workspace, '.local', 'test-client.sha256');
  const before = fingerprint(workspace, inputs);
  if (existsSync(stamp) && existsSync(join(workspace, output[0], 'index.html')) &&
      readFileSync(stamp, 'utf8') === before + ':' + fingerprint(workspace, output)) {
    step('聊天前端源码与产物摘要一致');
    return;
  }
  step('构建聊天前端产物');
  build();
  if (before !== fingerprint(workspace, inputs)) throw new Error('构建期间前端输入发生变化，请保存后重新执行测试');
  mkdirSync(dirname(stamp), { recursive: true });
  writeFileSync(stamp, before + ':' + fingerprint(workspace, output));
}

export function fixtureTargets(environment) {
  const urls = Object.keys(fixtureEnv).filter(key => key.endsWith('_URL'));
  const supplied = urls.filter(key => environment[key]);
  if (supplied.length && supplied.length !== urls.length) {
    throw new Error('隔离夹具需要同时提供三个 MySQL URL 和一个 Redis URL，已提供 ' + supplied.join(', '));
  }
  for (const key of supplied) {
    let actual;
    try { actual = new URL(environment[key]); }
    catch { throw Error(key + ' 不是有效的夹具地址'); }
    const expected = new URL(fixtureEnv[key]);
    if (actual.hostname !== '127.0.0.1' || !/^(?:mysql|redis):\/\/(?:[^@/?#]*@)?127\.0\.0\.1(?::[1-9]\d{0,4})?\/\w+$/.test(environment[key]) || actual.protocol !== expected.protocol || actual.pathname !== expected.pathname
      || actual.search || actual.hash || actual.protocol==='mysql:' && (!actual.username || !actual.password)
      || actual.protocol==='redis:' && (actual.username || actual.password || !actual.port)) throw new Error(key + ' 必须指向指定的回环测试库');
  }
  return supplied.length ? Object.fromEntries(urls.map(key=>[key,environment[key]])) : undefined;
}

// Publish the PID and the lock together. Reclaim only a dead owner's marker,
// never a replacement lock acquired by another terminal during cleanup.
export function acquireFixtureLock(lock) {
  mkdirSync(dirname(lock), {recursive:true, mode:0o700});
  const staging=mkdtempSync(lock+'-');
  const marker=String(process.pid);
  function remove(folder,owner) {
    try {
      unlinkSync(join(folder,owner));
      rmdirSync(folder);
    } catch (error) {
      if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error;
    }
  }
  try {
    writeFileSync(join(staging,marker),'',{mode:0o600});
    for (;;) {
      // Windows can replace a regular file with a directory. Inspect legacy
      // records before attempting the directory rename.
      if (!lstatSync(lock,{throwIfNoEntry:false})) {
        try {
          renameSync(staging,lock);
          break;
        } catch (error) {
          if (!['ENOTEMPTY','EEXIST','ENOTDIR','EPERM','EACCES'].includes(error.code)) throw error;
          if (!existsSync(lock)) throw error;
        }
      }
      try {
        const info=lstatSync(lock);
        // Older launchers used a plain file containing the PID.
        const owner=info.isFile()?readFileSync(lock,'utf8').trim():info.isDirectory()?readdirSync(lock).join(','):'';
        if (!/^[1-9]\d{0,9}$/.test(owner) || Number(owner)>2147483647)
          throw Error('无法识别测试夹具锁，请核对 '+lock);
        try { process.kill(Number(owner),0); }
        catch (error) {
          if (error.code==='EPERM' || error.code==='EACCES')
            throw Error('无权检查测试进程（PID '+owner+'），已保留夹具锁。请在原终端结束试装。');
          if (error.code!=='ESRCH') throw error;
          if (info.isDirectory()) remove(lock,owner);
          else unlinkSync(lock);
          continue;
        }
        throw Error('测试夹具正在使用中（PID '+owner+'），请等待该进程退出。');
      } catch (error) {
        if (error.code!=='ENOENT') throw error;
      }
    }
  } catch (error) {
    remove(staging,marker);
    throw error;
  }
  let released=false;
  return () => {
    if (!released) remove(lock,marker);
    released=true;
  };
}

async function main() {
  if (flag('--install-dev')) {
    const options=args.slice(1).filter(value=>value!=='--');
    if (!flag('--update') && !flag('--repair')) {
      const cli=join(root,'packages/api-server/src/operations/cli.ts');
      const result=spawnSync(process.execPath,[cli,'install','--dev',...options],{stdio:'inherit',windowsHide:true});
      if (result.error) throw result.error;
      process.exitCode=result.status ?? 130;
      return;
    }
    if (options.some(arg=>!['--update','--repair','--before-setup','--dry-run'].includes(arg)) ||
        flag('--update') && flag('--repair')) throw Error('请选择 --update 或 --repair，可加 --before-setup 或 --dry-run。');
    args.splice(0,args.length,'--installed','--wizard',...options);
  }
  const supplied = fixtureTargets(process.env);
  if (flag('--installed') && flag('--dry-run')) return runTests(supplied);
  const release=acquireFixtureLock(join(root,'.local','test-fixtures.lock'));
  process.once('exit', release);
  try { await runTests(supplied); }
  finally {
    release();
    process.off('exit', release);
  }
  if (flag('--installed') && flag('--wizard') && !flag('--smoke')) {
    const {progress}=await import('../packages/api-server/src/operations/native-services.ts');
    progress('试装结束，临时实例已清理。','ok');
  }
}

async function runTests(supplied) {
  if (flag('--installed')) {
    const {runInstalled}=await import('../tests/s1/instance.mjs');
    const shared=flag('--wizard') ? undefined : {defaults:fixtureTargets(fixtureEnv),provisionWsl};
    return runInstalled({urls:supplied,shared,
      args:args.filter(value=>value!=='--installed' && value!=='--')});
  }
  if (!supplied && flag('--no-wsl')) throw new Error('未设置 CLOSECHAT_TEST_*，且指定了 --no-wsl');
  if (!flag('--skip-offline')) {
    step('发布门禁 · pnpm run check');
    // A fixed command lets Windows resolve pnpm.cmd. No CLI arguments go to the shell.
    run('pnpm run check', [], {shell:true,env:{...process.env,CLOSECHAT_BROWSER_REQUIRE_WEBKIT:'1'}});
  }
  if (!supplied) {
    await provisionWsl();
    for (const [key, value] of Object.entries(fixtureEnv)) if (!process.env[key]) process.env[key] = value;
  } else step('使用已提供的 CLOSECHAT_TEST_* 配置');

  ensureClient(root, () => run(process.execPath, [join(root, 'scripts', 'build', 'build-frontend.mjs'), '--chat']));
  if (flag('--skip-offline')) {
    run(process.execPath,['scripts/build/stickers.mjs']);
    run(process.execPath,['scripts/build/plugins.mjs','--check']);
  }
  if(flag('--plugin-matrix')){
    step('历史与当前客户端、服务端四组交叉');
    run(process.execPath,['packages/api-server/tests/identity.mysql.integration.test.ts','--plugin-matrix']);
    return;
  }
  step('完整集成');
  const integration = readdirSync(join(root,'packages','api-server','tests'))
    .filter(name => name.endsWith('.integration.test.ts'))
    .map(name => join(root,'packages','api-server','tests',name));
  if (!integration.length) throw new Error('缺少集成夹具');
  run(process.execPath, ['--test', '--test-timeout=420000', ...integration]);
  step('全部通过');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  console.error('[test:local] ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
