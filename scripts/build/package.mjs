/*
 * 组装可部署包并归档。产物是「源码 + 已构建前端 + 工作区清单 + 三平台启动入口」，服务器上首次启动会
 * 安装生产依赖；原生依赖（argon2、sharp）必须按目标平台装，所以归档按平台分开，Windows 用 zip、
 * 类 Unix 用 tar.gz。
 *
 *   pnpm run package                 # 当前平台
 *   pnpm run package -- --platform linux|macos|windows
 *   pnpm run package -- --skip-build # 复用已构建的前端产物
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const platform = option('--platform', process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux');
if (!['linux', 'macos', 'windows'].includes(platform)) throw new Error('未知平台：' + platform);

const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const name = 'closechat-' + version + '-' + platform;
const releaseRoot = join(root, 'release', name);
const archiveBase = join(root, 'release', 'closechat-' + version + '-' + platform);
const archive = archiveBase + (platform === 'windows' ? '.zip' : '.tar.gz');

if (!flag('--skip-build')) {
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'build', 'build-frontend.mjs')], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('前端构建失败');
} else if (!existsSync(join(root, 'packages', 'frontend', 'dist', 'index.html'))
  || !existsSync(join(root, 'packages', 'frontend', 'dist-admin', 'admin.html'))) {
  throw new Error('缺少前端产物：先运行 pnpm run build:frontend');
}

console.log('[package] 组装 ' + name);
rmSync(releaseRoot, { recursive: true, force: true });
mkdirSync(releaseRoot, { recursive: true });

const copy = (from, to) => {
  const source = join(root, from);
  if (!existsSync(source)) throw new Error('缺少必需文件：' + from);
  cpSync(source, join(releaseRoot, to), { recursive: true });
};

// 后端只发布编译产物：workspace 包已内联，npm 依赖由目标机安装。
if (!flag('--skip-build')) {
  console.log('[package] 构建后端');
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'build', 'build-server.mjs')], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw new Error('后端构建失败');
} else if (!existsSync(join(root, 'packages', 'api-server', 'dist', 'server.js'))) {
  throw new Error('缺少后端产物：先运行 pnpm run build:server');
}

const deployScripts = {
  start: 'node packages/api-server/dist/server.js',
  admin: 'node packages/api-server/dist/admin-server.js',
  'secrets:init': 'node scripts/init-secrets.mjs',
  'db:check': 'node packages/api-server/dist/schema-cli.js check',
  'db:plan': 'node packages/api-server/dist/schema-cli.js plan',
  'db:sync': 'node packages/api-server/dist/schema-cli.js sync',
  'admin:reset-mfa': 'node packages/api-server/dist/reset-mfa-cli.js',
};
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
manifest.scripts = deployScripts;
writeFileSync(join(releaseRoot, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
// Manifests keep their original dependency fields: pnpm --frozen-lockfile compares them
// with the lockfile, so only scripts may be rewritten. Workspace packages ship as
// manifests only; their code is already inside dist.
for (const dir of ['shared', 'ws-server', 'api-server', 'frontend']) {
  mkdirSync(join(releaseRoot, 'packages', dir), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  if (dir === 'api-server') Object.assign(manifest, { scripts: deployScripts });
  writeFileSync(join(releaseRoot, 'packages', dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}
// Copy only indexed versions. Development builds may have left older versions on disk.
const pluginIndex = JSON.parse(readFileSync(join(root,'plugins/dist/index.json'),'utf8'));
copy('plugins/dist/index.json','plugins/dist/index.json');
for (const {id,version,sha256} of pluginIndex) {
  const {PluginPackageStore}=await import('../../packages/api-server/src/plugins/store.ts');
  const {digest}=await import('../../packages/plugin-loader/registry.ts');
  const bundle=new PluginPackageStore(join(root,'plugins/dist')).read(id,version,true);
  if (await digest(bundle)!==sha256) throw Error('Plugin digest mismatch');
  const dir='plugins/dist/store/'+id+'/'+version;
  for(const name of ['closechat.plugin.ccplug','README.md']) copy(dir+'/'+name,dir+'/'+name);
}
copy('packages/api-server/dist', 'packages/api-server/dist');
copy('packages/frontend/index.html', 'packages/frontend/index.html');
copy('packages/frontend/admin.html', 'packages/frontend/admin.html');
copy('packages/frontend/dist', 'packages/frontend/dist');
copy('packages/frontend/dist-admin', 'packages/frontend/dist-admin');
for (const file of ['pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.env.example', 'scripts/init-secrets.mjs', 'scripts/provision-databases.sql']) {
  mkdirSync(dirname(join(releaseRoot, file)), { recursive: true });
  copy(file, file);
}

const common = [
  'set -e',
  'cd "$(dirname "$0")"',
  'if ! command -v node >/dev/null 2>&1; then echo "需要 Node.js 22.18 或更新版本"; exit 1; fi',
  'if [ ! -d node_modules ]; then',
  '  if command -v pnpm >/dev/null 2>&1; then pnpm install --prod --frozen-lockfile; else npx -y pnpm@10 install --prod --frozen-lockfile; fi',
  'fi',
  'exec node packages/api-server/dist/server.js',
].join('\n');

writeFileSync(join(releaseRoot, 'start.sh'), common + '\n', { mode: 0o755 });
writeFileSync(join(releaseRoot, 'start.command'), common + '\n', { mode: 0o755 });
writeFileSync(join(releaseRoot, 'admin.sh'), common.replace('dist/server.js', 'dist/admin-server.js') + '\n', { mode: 0o755 });

const windows = [
  '@echo off',
  'setlocal',
  'cd /d "%~dp0"',
  'where node >nul 2>nul || (echo 需要 Node.js 22.18 或更新版本 & exit /b 1)',
  'if not exist node_modules (',
  '  where pnpm >nul 2>nul && (call pnpm install --prod --frozen-lockfile) || (call npx -y pnpm@10 install --prod --frozen-lockfile)',
  ')',
  'node packages\\api-server\\dist\\server.js',
].join('\r\n');
writeFileSync(join(releaseRoot, 'start.cmd'), windows + '\r\n');
writeFileSync(join(releaseRoot, 'admin.cmd'), windows.replace('dist\\server.js', 'dist\\admin-server.js') + '\r\n');

writeFileSync(join(releaseRoot, 'README.txt'), [
  'CloseChat ' + version,
  '',
  '1. 复制 .env.example 为 .env，填 MySQL、Redis 与密钥（首次可运行 node scripts/init-secrets.mjs）。',
  '2. 启动聊天：start.sh（Linux）/ start.command（macOS）/ start.cmd（Windows）。',
  '3. 启动管理端：admin.sh / admin.cmd，独立端口。',
  '4. 首次启动会安装生产依赖；原生依赖按当前平台编译，换平台请用对应归档。',
  '5. 后端已在构建时编译为 packages/api-server/dist，服务器上直接由 node 运行，不解释 TypeScript。',
  '',
].join('\n'));

// 入口在打包前就核对：归档格式各不相同，用 tar 去读 zip 只会得到假错误。
for (const entry of ['start.sh', 'start.command', 'start.cmd', 'admin.sh', 'admin.cmd']) {
  if (!existsSync(join(releaseRoot, entry))) throw new Error('缺少启动入口：' + entry);
}

console.log('[package] 归档 ' + archive);
rmSync(archive, { force: true });
// 归档根就是部署根：解压即得到 start.sh、packages/ 等，不再多套一层以版本命名的目录，
// 也不用 ./ 前缀，任何解压工具展开都得到同样的相对路径。
const entries = readdirSync(releaseRoot);
if (platform === 'windows') {
  // Windows 自带 bsdtar 可直接产出 zip（-a 按扩展名推断格式）。
  execFileSync('tar', ['-a', '-c', '-f', archive, '-C', releaseRoot, ...entries], { stdio: 'inherit' });
} else {
  execFileSync('tar', ['-czf', archive, '-C', releaseRoot, ...entries], { stdio: 'inherit' });
}
console.log('[package] 完成：' + archive);
