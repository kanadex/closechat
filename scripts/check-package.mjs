// Exercise the extracted artifact outside the checkout. Never inherit an
// operator's CLOSECHAT_ROOT, endpoints, .env or keys. No database is opened.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const target = process.argv[2] ?? '';
const version = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const archive = ['windows','linux','macos'].includes(target)
  ? resolve('release', 'closechat-' + version + '-' + target + (target === 'windows' ? '.zip' : '.tar.gz'))
  : resolve(target);
assert.match(basename(archive), /^closechat-[\w.-]+\.(tar\.gz|zip)$/);
const root = mkdtempSync(join(tmpdir(), 'closechat-release-'));
const tar = process.platform === 'win32' ? join(process.env.SystemRoot,'System32/tar.exe') : 'tar';
const extract = () => execFileSync(tar,['-xf',archive,'-C',root]);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(CLOSECHAT_|NODE_PATH$|NODE_OPTIONS$|VITE_)/i.test(key)));
env.NODE_ENV = 'production';
env.CLOSECHAT_DB_LAYOUT = 'invalid-test-layout'; // even a regression cannot reach MySQL
const api = join(root, 'packages/api-server');
const dist = join(api,'dist');
const read = path => readFileSync(join(root,path),'utf8');
const script = (name, ok = true, cwd = root) => {
  const proc = process.platform === 'win32' ? 'cmd.exe' : 'pnpm';
  const args = process.platform === 'win32' ? ['/d','/s','/c','pnpm run ' + name] : ['run',name];
  const result = spawnSync(proc,args,{cwd,env,encoding:'utf8',timeout:180000});
  if (result.error) throw result.error;
  const message = result.stdout + result.stderr;
  assert.equal(result.status === 0,ok, name + '\n' + message);
  return message;
};

async function refusedBoot(file) {
  try {
    await promisify(execFile)(process.execPath,[join(dist,file)],{cwd:root,env,timeout:240000});
  } catch (error) {
    const message = error.stdout + error.stderr;
    assert.match(message,/pnpm run env:init/,message);
    return message;
  }
  throw Error('missing production .env did not stop ' + file);
}

try {
  extract();
  for (const path of ['.env','.local','node_modules','packages/api-server/src']) assert.ok(!existsSync(join(root,path)),path);
  for (const file of ['LICENSE', 'COPYING.LESSER', 'LICENSING.md', 'sentry.json', 'docs/PRIVACY.md', 'docs/TERMS.md', 'docs/operations/SENTRY.md']) {
    assert.equal(read(file), readFileSync(new URL('../' + file, import.meta.url), 'utf8'), file);
  }
  const releaseManifest = JSON.parse(read('package.json'));
  assert.equal(releaseManifest.clctBuild.version, version);
  assert.ok(releaseManifest.clctBuild.release.startsWith('closechat@' + version));
  assert.ok(read('licenses/sentry-core.txt').includes('MIT'));
  assert.ok(read('licenses/web-vitals.txt').includes('Apache License'));
  assert.ok(read('licenses/lobe-icons.txt').includes('LobeHub'));
  for (const output of ['dist','dist-admin']) {
    const assets = 'packages/frontend/' + output + '/assets';
    const scripts = readdirSync(join(root,assets)).filter(name=>name.endsWith('.js'));
    for (const value of [releaseManifest.clctBuild.display,releaseManifest.clctBuild.release]) {
      assert.ok(scripts.some(name=>read(assets+'/'+name).includes(value)),output+' 版本不一致 '+value);
    }
  }
  assert.equal(releaseManifest.license, 'GPL-3.0-only');
  assert.equal(JSON.parse(read('packages/shared/package.json')).license, 'LGPL-3.0-only');
  const commands = Object.keys(releaseManifest.scripts).sort();
  assert.deepEqual(commands, ['start','admin','db:plan','db:check','db:sync','admin:reset-mfa',
    'env:init','env:example','check:env','secrets:init','deps:check','deps:ensure'].sort());
  assert.deepEqual(Object.keys(JSON.parse(read('packages/api-server/package.json')).scripts).sort(),commands);
  for(const shell of ['start','admin']) for(const ext of ['sh','cmd','command']) {
    assert.match(read(shell+'.'+ext),/node packages\/api-server\/dist\/(admin-)?server\.js/);
  }
  script('check:env');
  script('env:example');
  script('env:init');
  const template=read('.env.example');
  assert.equal(read('.env'),template);
  const inspected = JSON.parse(execFileSync(process.execPath,[join(root,'scripts/init-env.mjs'),'--inspect'],{env,cwd:root,encoding:'utf8'}));
  assert.ok(inspected.fields.some(field => field.policy==='runtime'));
  assert.ok(inspected.fields.filter(field=>field.policy==='secret').every(field=>field.value===null));
  const config = (action,body) => JSON.parse(execFileSync(process.execPath,[join(root,'scripts/init-env.mjs'),action],
    {env,cwd:root,encoding:'utf8',input:JSON.stringify(body),timeout:30000}));
  const draft = {revision:inspected.revision,changes:{CLOSECHAT_MEDIA_MULTIPART:'0'},fill:false};
  const editor = config('--document',{draft});
  assert.ok(editor.document.includes('CLOSECHAT_MEDIA_MULTIPART=0'));
  assert.equal(config('--test',{draft}).valid,true);
  const preview = config('--preview',{draft});
  assert.equal(preview.changes.length,1);
  assert.equal(read('.env'),template);
  const published = config('--apply',{draft,target:preview.target});
  assert.equal(published.changes[0].after,'0');
  assert.ok(read('.env').includes('CLOSECHAT_MEDIA_MULTIPART=0'));
  const custom='CLOSECHAT_HTTP_PORT=43210\n# keep this line\n';
  writeFileSync(join(root,'.env'),custom);
  script('env:init',true,api);
  const restored=read('.env');
  assert.ok(restored.startsWith(custom));
  assert.ok(restored.includes('CLOSECHAT_LOGIN_XFF_PROXIES='));
  script('env:init');
  assert.equal(read('.env'),restored);
  script('secrets:init');
  const keys=read('.local/keys/server-rsa.pem');
  const secrets=read('.local/secrets.env');
  script('secrets:init',true,api);
  assert.ok(read('.local/keys/server-rsa.pem')===keys && read('.local/secrets.env')===secrets);
  assert.ok(!existsSync(join(api,'.local'))&&!existsSync(join(api,'.env')));
  renameSync(join(root,'.env'),join(root,'.env.saved'));
  script('deps:check',false);
  assert.ok(!existsSync(join(root,'node_modules')));
  console.log('[release] configuration and secrets work before installation');
  const starts=await Promise.allSettled(['server.js','admin-server.js'].map(refusedBoot));
  for (const result of starts) if(result.status==='rejected') throw result.reason;
  assert.equal(starts.filter(item=>item.value.includes('按锁文件安装生产依赖')).length,1);
  assert.ok(!existsSync(join(root,'.env')));
  script('deps:check');
  assert.doesNotMatch(await refusedBoot('server.js'),/按锁文件安装生产依赖/);
  const windows = process.platform === 'win32';
  for (const name of ['start','admin']) {
    const entry = join(root, name + (process.platform === 'darwin' ? '.command' : '.sh'));
    const shell = spawnSync(windows ? 'cmd.exe' : entry,windows ? ['/d','/c',name+'.cmd'] : [],
      {cwd:root,env,encoding:'utf8',timeout:30000});
    assert.equal(shell.status,1,shell.error?.message);
    assert.match(shell.stdout+shell.stderr,/pnpm run env:init/);
    assert.doesNotMatch(shell.stdout+shell.stderr,/按锁文件安装生产依赖/);
  }
  console.log('[release] concurrent direct starts installed once and restart skipped installation');
  // Reproduce an older release without ip2region, retaining its installation
  // and successful marker when the current archive is unpacked over it.
  const lock=read('pnpm-lock.yaml');
  const oldLock=lock.replace(/\n      ip2region:\r?\n        specifier: [^\n]+\n        version: [^\n]+/,'');
  assert.notEqual(oldLock,lock);
  const oldManifest=JSON.parse(read('packages/api-server/package.json'));
  delete oldManifest.dependencies.ip2region;
  writeFileSync(join(api,'package.json'),JSON.stringify(oldManifest));
  writeFileSync(join(root,'pnpm-lock.yaml'),oldLock);
  const imports=JSON.parse(read('packages/api-server/dist/runtime-imports.json'));
  writeFileSync(join(dist,'runtime-imports.json'),JSON.stringify(imports.filter(([,id])=>!id.startsWith('ip2region/'))));
  script('deps:ensure');
  assert.ok(!existsSync(join(api,'node_modules/ip2region')));
  extract();
  assert.match(await refusedBoot('server.js'),/按锁文件安装生产依赖/);
  script('deps:check');
  assert.equal(read('.env.saved'),restored);
  console.log('[release] updated an existing installation with a newly required dependency');
  // Broken symlink after an interrupted upgrade, even with a matching marker.
  renameSync(join(api,'node_modules/ip2region'),join(api,'node_modules/old-ip2region'));
  assert.match(script('deps:check',false),/ip2region/);
  assert.match(await refusedBoot('admin-server.js'),/按锁文件安装生产依赖/);
  execFileSync(process.execPath,['--input-type=module','-e',
    "import {IP2Region} from 'ip2region/node'; await IP2Region.open();"],{cwd:api,env});
  writeFileSync(join(root,'pnpm-lock.yaml'),lock+'\n# new release\n');
  script('deps:check',false);
  assert.match(script('deps:ensure'),/按锁文件安装生产依赖/);
  assert.doesNotMatch(script('deps:ensure'),/按锁文件安装生产依赖/);
  renameSync(join(root,'.env.saved'),join(root,'.env'));
  for (const command of ['db:plan','db:check']) {
    assert.match(script(command,false),/CLOSECHAT_DB_LAYOUT/);
  }
  assert.match(script('admin:reset-mfa',false),/admin:reset-mfa.*--confirm/);
  assert.ok(!existsSync(join(root,'.local/db-plan.json')));
  const manifest=JSON.parse(read('packages/api-server/package.json'));
  manifest.dependencies.ip2region='0.0.0';
  writeFileSync(join(api,'package.json'),JSON.stringify(manifest));
  assert.match(script('deps:ensure',false),/FROZEN_LOCKFILE|OUTDATED_LOCKFILE|frozen-lockfile/i);
  assert.ok(!existsSync(join(root,'.closechat-install.lock')));
  assert.ok(!existsSync(join(root,'node_modules/.closechat-production')));
  assert.equal(read('pnpm-lock.yaml'),lock+'\n# new release\n');
  assert.ok(read('.local/keys/server-rsa.pem')===keys && read('.local/secrets.env')===secrets);
  console.log('[release] missing module, lock changes, operator commands and failed installation verified');
} finally {
  rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:200});
}
