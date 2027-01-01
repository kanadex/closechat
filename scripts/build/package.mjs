/* Build a source-free release. Installation belongs to the target OS.
 * --skip-build reuses the frontend and server bundles; configuration CLIs
 * are always bundled from the same schema as the shipped template.
 */
import { createHash } from 'node:crypto';
import { readBuild } from './revision.ts';
import { installationOrigin, releaseOrigin } from './installers.mjs';
import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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

const sourceManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = sourceManifest.version;
const name = 'closechat-' + version + '-' + platform;
const releases = join(root,'release');
mkdirSync(releases,{recursive:true});
const trial = option('--trial-dir','');
if (trial && !/^build-[a-zA-Z0-9]{6}$/.test(trial)) throw Error('试装目录无效');
const output = trial ? join(root,'.local','trial-build',platform,trial)
  : flag('--isolated') ? mkdtempSync(join(releases, 'verify-')) : releases;
if (trial && readdirSync(output).length) throw Error('试装构建需要空目录');
const releaseRoot = join(output, name);
const archiveBase = join(output, name);
const archive = archiveBase + (platform === 'windows' ? '.zip' : '.tar.gz');

if (!flag('--skip-build') && !flag('--reuse-frontend')) {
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
  clct: 'node packages/api-server/dist/cli.js',
  closechat: 'node packages/api-server/dist/cli.js',
  'env:init': sourceManifest.scripts['env:init'],
  'env:example': sourceManifest.scripts['env:example'],
  'check:env': sourceManifest.scripts['check:env'],
  'deps:ensure': 'node packages/api-server/dist/release-runtime.mjs',
  'deps:check': 'node packages/api-server/dist/release-runtime.mjs --check',
  start: 'node packages/api-server/dist/server.js',
  admin: 'node packages/api-server/dist/admin-server.js',
  'secrets:init': sourceManifest.scripts['secrets:init'],
  'db:check': 'node packages/api-server/dist/schema-cli.js check',
  'db:plan': 'node packages/api-server/dist/schema-cli.js plan',
  'db:sync': 'node packages/api-server/dist/schema-cli.js sync',
  'admin:reset-mfa': 'node packages/api-server/dist/reset-mfa-cli.js',
};
for (const key of Object.keys(sourceManifest.scripts)) {
  if (/^(?:env:|secrets:|db:|admin:|check:env$)/.test(key) && !deployScripts[key]) {
    throw Error('发布包缺少运维命令 ' + key);
  }
}
const manifest = {...sourceManifest, clctBuild:readBuild(root), clctPlatform:platform,
  clctInstallSite:installationOrigin(process.env.CLCT_INSTALL_BASE), clctReleaseOrigin:releaseOrigin, scripts:deployScripts};
writeFileSync(join(releaseRoot, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
// Stamp the release version only in the archive. Keep dependency fields unchanged
// for pnpm --frozen-lockfile. The workspace code is already bundled in dist.
for (const dir of ['shared', 'ws-server', 'api-server', 'frontend']) {
  mkdirSync(join(releaseRoot, 'packages', dir), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  manifest.version = version;
  // No source-only Vite or tsc commands. API operators can run the same
  // commands from the subdirectory, including secrets:init and db:plan.
  delete manifest.scripts;
  if (dir === 'api-server') manifest.scripts = Object.fromEntries(
    Object.keys(deployScripts).map(key => [key, 'pnpm --dir ../.. run ' + key])
  );
  writeFileSync(join(releaseRoot, 'packages', dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}
// Copy only indexed versions. Development builds may have left older versions on disk.
const { loadPacks } = await import('../../packages/api-server/src/media/sticker-archive.ts');
const { catalog } = loadPacks(join(root, 'stickers/dist'));
copy('stickers/dist/index.json', 'stickers/dist/index.json');
copy('packages/shared/node_modules/@sentry/core/LICENSE', 'licenses/sentry-core.txt');
copy('packages/frontend/node_modules/web-vitals/LICENSE', 'licenses/web-vitals.txt');
copy('packages/frontend/src/assets/brand/lobe-icons.LICENSE', 'licenses/lobe-icons.txt');
copy('packages/frontend/node_modules/lottie-web/LICENSE.md', 'licenses/lottie-web.md');
for (const { revision } of catalog.values()) {
  const path = 'stickers/dist/' + revision + '.ccpack';
  copy(path, path);
}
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
const apiDist = 'packages/api-server/dist';
const runtime = join(releaseRoot, apiDist);
copy(apiDist, apiDist);
copy('scripts/build/release-runtime.mjs', apiDist + '/release-runtime.mjs');
copy('deploy/transfer.mjs', apiDist + '/transfer.mjs');
if (!existsSync(join(runtime,'runtime-imports.json'))) throw Error('缺少依赖清单，请重新运行 pnpm run build:server');
// A static import would resolve external packages before the installer ran.
// Keep existing node .../dist/*.js invocations working for service managers.
for (const entry of ['server','admin-server','schema-cli','reset-mfa-cli']) {
  const target = join(runtime, entry + '.js');
  renameSync(target, join(runtime, entry + '.runtime.js'));
  writeFileSync(target, "import { launch } from './release-runtime.mjs';\n" +
    "await launch(new URL('./" + entry + ".runtime.js', import.meta.url));\n");
}
await build({
  absWorkingDir:root, entryPoints:['scripts/init-env.mjs','scripts/init-secrets.mjs'],
  outdir:runtime, outExtension:{'.js':'.mjs'},
  platform:'node', target:'node22', format:'esm', bundle:true,
});
mkdirSync(join(releaseRoot,'scripts'),{recursive:true});
for (const name of ['init-env','init-secrets']) {
  writeFileSync(join(releaseRoot,'scripts',name+'.mjs'), "import '../packages/api-server/dist/"+name+".mjs';\n");
}
await build({
  absWorkingDir:root, entryPoints:['scripts/build-env-example.mjs'],
  outdir:join(releaseRoot,'scripts'), outExtension:{'.js':'.mjs'},
  platform:'node', target:'node22', format:'esm', bundle:true,
});
copy('packages/frontend/index.html', 'packages/frontend/index.html');
copy('packages/frontend/admin.html', 'packages/frontend/admin.html');
copy('packages/frontend/dist', 'packages/frontend/dist');
copy('packages/frontend/dist-admin', 'packages/frontend/dist-admin');
for (const file of ['LICENSE', 'COPYING.LESSER', 'LICENSING.md', 'sentry.json', 'docs/PRIVACY.md', 'docs/TERMS.md', 'docs/operations/SENTRY.md', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.env.example', 'scripts/provision-databases.sql']) {
  mkdirSync(dirname(join(releaseRoot, file)), { recursive: true });
  copy(file, file);
}

if (platform === 'windows') {
  // A private Windows runtime may create junctions that Node cannot resolve.
  // Hoisting considers every importer, including tools that aren't shipped.
  const serverPackages = ['packages/api-server', 'packages/shared', 'packages/ws-server'];
  const selected = new Set(['.', ...serverPackages]);
  const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8').replaceAll('\r\n', '\n');
  const begin = lock.indexOf('\nimporters:\n');
  const end = lock.indexOf('\npackages:\n', begin);
  if (begin < 0 || end < 0 || !lock.startsWith("lockfileVersion: '9.0'"))
    throw Error('请核对部署锁文件的格式。');
  const importers = lock.slice(begin + 1, end).split(/\n(?=  \S)/);
  const header = importers.shift();
  const retained = importers.filter(block => selected.delete(block.slice(2, block.indexOf(':'))));
  if (header.trimEnd() !== 'importers:' || selected.size) throw Error('部署锁文件缺少服务端工作区。');
  writeFileSync(join(releaseRoot, 'pnpm-lock.yaml'),
    lock.slice(0, begin + 1) + [header, ...retained].join('\n') + lock.slice(end));
  const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8').replaceAll('\r\n', '\n');
  if (!workspace.startsWith('packages:\n  - ')) throw Error('请核对部署工作区的格式。');
  writeFileSync(join(releaseRoot, 'pnpm-workspace.yaml'),
    workspace.replace(/^packages:\n(?:  - .+\n)+/, 'packages:\n' + serverPackages.map(dir => '  - ' + dir + '\n').join('')));
  const npmrc = readFileSync(join(root, '.npmrc'), 'utf8').trimEnd();
  writeFileSync(join(releaseRoot, '.npmrc'), npmrc + '\nnode-linker=hoisted\nsymlink=false\n');
}

for (const name of ['clct','closechat']) {
  writeFileSync(join(releaseRoot,name), '#!/bin/sh\nexec node "$(dirname "$0")/packages/api-server/dist/cli.js" "$@"\n',{mode:0o755});
  writeFileSync(join(releaseRoot,name+'.cmd'), '@echo off\r\nnode "%~dp0packages\\api-server\\dist\\cli.js" %*\r\nexit /b %errorlevel%\r\n');
}
// All launchers enter the same dependency gate, including direct Node invocations.
for (const [command,entry] of [['start','server'],['admin','admin-server']]) {
  const script = 'packages/api-server/dist/' + entry + '.js';
  const shell = ['#!/bin/sh','set -eu','cd "$(dirname "$0")"','exec node ' + script,''].join('\n');
  for (const extension of ['sh','command']) {
    writeFileSync(join(releaseRoot, command + '.' + extension), shell, {mode:0o755});
  }
  writeFileSync(join(releaseRoot, command + '.cmd'), [
    '@echo off','setlocal','cd /d "%~dp0" || exit /b 1','node ' + script,'exit /b %errorlevel%','',
  ].join('\r\n'));
}
for (const [key,command] of Object.entries(deployScripts)) {
  const entry = /^node ([^ ]+)/.exec(command)?.[1];
  if (!entry || !existsSync(join(releaseRoot,entry))) throw Error('生产命令缺少入口 ' + key);
}
execFileSync(process.execPath,['scripts/build-env-example.mjs','--check'],{
  cwd:releaseRoot, env:{...process.env,CLOSECHAT_ROOT:releaseRoot},stdio:'inherit',
});

writeFileSync(join(releaseRoot, 'README.txt'), [
  'CloseChat ' + manifest.clctBuild.display,
  '首次安装可执行 ./clct install（Windows 使用 .\\clct.cmd install）。手动部署用 clct help 查看命令。',
  ...(platform==='windows'?[]:['以 root 安装时，聊天和管理服务以 root 身份随系统启动。普通用户安装时，两项服务由当前用户托管。']),
  '一键安装会启动管理面板。确认同步数据库后自动启动两项服务。用 clct admin token 获取根管理员初始化令牌。',
  '修复和升级会自动恢复原先运行的托管服务。用 clct service status 查看服务管理命令。',
  '仅手动部署新实例时运行 clct init、clct setup。先核对实例目录，已有配置与密钥请从同一恢复点保留。',
  '',
  '启动前请阅读 docs/PRIVACY.md 和 docs/TERMS.md。遥测默认开启，接收方与本机覆盖见 docs/operations/SENTRY.md。',
  '手动部署',
  '1. 使用 Node.js >=22.18 且 <25 和 pnpm 10。在发布根运行 pnpm run env:init，填写 .env。首次运行 pnpm run secrets:init，保留 .local。',
  '2. 手动覆盖升级前先停止自行托管的进程。运行 pnpm run deps:ensure，再用 pnpm run deps:check 核对。按需审阅 pnpm run db:plan。',
  '3. 聊天使用 pnpm start 或 start.sh / start.command / start.cmd。管理端使用 pnpm run admin 或 admin.sh / admin.command / admin.cmd。',
  '4. 直接用 node 运行 packages/api-server/dist/server.js 或 admin-server.js 同样检查生产依赖，安装失败时停止启动。',
  '5. 换平台请用对应归档。不要跨机复制 node_modules。请核对服务对实例目录的读写权限。',
  '',
].join('\n'));

// 入口在打包前就核对：归档格式各不相同，用 tar 去读 zip 只会得到假错误。
for (const entry of ['start.sh', 'start.command', 'start.cmd', 'admin.sh', 'admin.command', 'admin.cmd']) {
  if (!existsSync(join(releaseRoot, entry))) throw new Error('缺少启动入口：' + entry);
}

console.log('[package] 归档 ' + archive);
rmSync(archive, { force: true });
// 归档根就是部署根：解压即得到 start.sh、packages/ 等，不再多套一层以版本命名的目录，
// 也不用 ./ 前缀，任何解压工具展开都得到同样的相对路径。
const hashes = {};
for (const entry of readdirSync(releaseRoot,{recursive:true,withFileTypes:true})) {
  if (!entry.isFile()) continue;
  const path=join(entry.parentPath,entry.name);
  hashes[path.slice(releaseRoot.length+1).replaceAll('\\','/')] = createHash('sha256').update(readFileSync(path)).digest('hex');
}
writeFileSync(join(releaseRoot,'release-files.json'),JSON.stringify(hashes)+'\n');
const entries = readdirSync(releaseRoot);
const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/tar.exe') : 'tar';
// Windows bsdtar may lose non-ASCII parent directories in its arguments.
const archivePath = relative(releaseRoot, archive);
if (platform === 'windows') {
  execFileSync(tar, ['-a', '-c', '-f', archivePath, ...entries], { cwd: releaseRoot, stdio: 'inherit' });
} else if (process.platform === 'win32') {
  // NTFS does not preserve the POSIX mode given to writeFileSync. Let
  // libarchive read the four launchers with explicit modes via mtree.
  const launchers = ['start.sh','start.command','admin.sh','admin.command','closechat','clct'];
  const input = '#mtree\n' + launchers.map(file => file + ' type=file mode=0755 contents=' + file + '\n').join('');
  execFileSync(tar, ['-czf',archivePath,...entries.filter(file => !launchers.includes(file)),'@-'],
    {cwd:releaseRoot,input,stdio:['pipe','inherit','inherit']});
} else {
  execFileSync(tar, ['-czf', archive, '-C', releaseRoot, ...entries], { stdio: 'inherit' });
}
console.log('[package] 完成：' + archive);
