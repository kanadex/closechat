// Exercise the extracted artifact outside the checkout. Never inherit an
// operator's CLOSECHAT_ROOT, endpoints, .env or keys. No database is opened.
import { bootstrap, installers, localArchive, node as runtimeVersion } from './build/installers.mjs';
import { withoutRuntime } from '../tests/s1/download.mjs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const args = process.argv.slice(2).filter(value => value !== '--');
const cold = args.includes('--cold');
const inputs = args.filter(value => value !== '--cold');
if (inputs.length > 1 || inputs[0]?.startsWith('-')) throw Error('用法  pnpm test:install:package [归档路径] [--cold]');
const target = inputs[0] ?? localArchive();
if (!target) throw Error('请先运行 pnpm run package，或指定归档路径。');
const version = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const archive = ['windows','linux','macos'].includes(target)
  ? resolve('release', 'closechat-' + version + '-' + target + (target === 'windows' ? '.zip' : '.tar.gz'))
  : resolve(target);
assert.match(basename(archive), /^closechat-[\w.-]+\.(tar\.gz|zip)$/);
const root = mkdtempSync(join(tmpdir(), 'closechat-release-'));
const tar = process.platform === 'win32' ? join(process.env.SystemRoot,'System32/tar.exe') : 'tar';
function extract() {
  if (process.platform !== 'win32') {
    execFileSync(tar, ['-xf', archive, '-C', root]);
    return;
  }
  // Pass an open file and a working directory, keeping both paths out of tar.exe's ANSI arguments.
  const input = openSync(archive, 'r');
  try {
    execFileSync(tar, ['-xf', '-'], {cwd: root, stdio: [input, 'pipe', 'pipe']});
  } finally {
    closeSync(input);
  }
}
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(CLOSECHAT_|NODE_PATH$|NODE_OPTIONS$|VITE_)/i.test(key)));
env.NODE_ENV = 'production';
env.CLOSECHAT_DB_LAYOUT = 'invalid-test-layout'; // even a regression cannot reach MySQL
const api = join(root, 'packages/api-server');
const dist = join(api,'dist');
const modules = join(process.platform==='win32'?root:api,'node_modules');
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

async function verifyInstaller() {
  const working = mkdtempSync(join(tmpdir(),'clct-bundle-'));
  const windows = process.platform==='win32';
  try {
    // Exercise the POSIX launcher's physical working directory even on runners without a linked TMPDIR.
    const parent=windows?working:join(working,'linked');
    if (!windows) symlinkSync(mkdtempSync(join(working,'storage-')),parent,'dir');
    const prefix=join(parent,'CloseChat Test');
    const sums=installers(working,archive);
    assert.equal(sums.length,2);
    const preview=bootstrap(working,archive,prefix,{env,dry:true});
    assert.equal(preview.status,0,preview.stderr);
    assert.ok((preview.stdout+preview.stderr).includes(sums[0].slice(0,64)));
    assert.ok(!existsSync(prefix));
    const invalid=join(working,'corrupt.zip');
    writeFileSync(invalid,'incomplete');
    const rejected=bootstrap(working,invalid,prefix,{env});
    assert.notEqual(rejected.status,0);
    assert.match(rejected.stdout+rejected.stderr,/SHA-256 mismatch/);
    assert.ok(!existsSync(prefix));
    // Load the real command as the entry module. Importing its helper directly
    // would miss cycles involving the entry point's top-level await.
    const project=fileURLToPath(new URL('../',import.meta.url));
    const command=JSON.parse(readFileSync(join(project,'package.json'),'utf8')).scripts['install:package'].split(' ');
    assert.equal(command.shift(),'node');
    console.log('[release] checking HTTPS bootstrap, archive verification and portable installation');
    const checked=spawnSync(process.execPath,[...command,'--download',...(cold?['--cold']:[]),'--verify-to',prefix,archive],
      {cwd:project,env,encoding:'utf8',windowsHide:true,timeout:600000});
    assert.equal(checked.status,0,checked.error?.message??checked.stderr);
    assert.ok(existsSync(join(prefix,'active')));
    console.log('[release] checking installed commands, repeat installation and listener conflicts');
    const active=readFileSync(join(prefix,'active'),'utf8').trim();
    assert.match(active,/^[0-9a-f-]{36}$/);
    const root=join(prefix,'instance');
    if (cold) {
      const runtime=join(prefix,'versions',active,'runtime',windows?'node.exe':'node');
      assert.equal(execFileSync(runtime,['--version'],{env,encoding:'utf8'}).trim(),'v'+runtimeVersion);
      console.log('[release] fresh installation without Node.js or pnpm on PATH verified');
    }
    const keys=readFileSync(join(root,'.local/secrets.env'));
    const bin=join(prefix,'bin');
    const binary = (name,command,expected=0,search=bin) => {
      const file=join(prefix,'bin',name);
      const result=spawnSync(windows?'cmd.exe':file,
        windows?['/d','/c',name+'.cmd '+command+' --json']:[...command.split(' '),'--json'],
        {env:{...env,PATH:search+delimiter+(env.PATH??env.Path)},cwd:working,encoding:'utf8',timeout:30000});
      assert.equal(result.status,expected,name+' '+command+'\n'+result.stderr);
      assert.ok(!result.stdout.includes(keys.toString().split('\n')[1]));
      return JSON.parse(result.stdout);
    };
    for (const command of ['--version','help','config show','path status','plugin list','--sandbox help']) {
      assert.deepEqual(binary('clct',command),binary('closechat',command));
    }
    const trial=binary('clct','--sandbox help');
    assert.ok(trial.setup && trial['deps check'] && !trial['service install'] && !trial['config set']);
    const paths=binary('closechat','path status');
    assert.ok(paths.length===2 && paths.every(entry=>entry.same && entry.intact));
    const other=mkdtempSync(join(working,'other-'));
    const shadow=join(other,windows?'clct.cmd':'clct');
    writeFileSync(shadow,'',{mode:0o755});
    const conflict=binary('closechat','path status',1,other+delimiter+bin);
    assert.deepEqual(conflict.filter(entry=>!entry.same).map(entry=>entry.found),[shadow]);
    assert.equal(binary('clct','version').version,version);
    const plugins=binary('closechat','plugin list');
    for (const item of plugins.items) {
      assert.match(item.id,/^[a-z][a-z0-9.-]+$/);
      assert.deepEqual(binary('clct','plugin info '+item.id).items,[item]);
    }
    for (const name of ['clct','closechat']) {
      const arg=windows ? ['/d','/c',name+'.cmd init --root "%CLCT_TEST_INSTANCE%" --dry-run --json'] :
        ['init','--root',root,'--dry-run','--json'];
      const checked=spawnSync(windows?'cmd.exe':join(prefix,'bin',name),arg,{
        cwd:join(prefix,'bin'),env:{...env,CLCT_TEST_INSTANCE:root},windowsVerbatimArguments:windows,encoding:'utf8',
      });
      assert.equal(checked.status,0,checked.stderr);
      assert.equal(JSON.parse(checked.stdout).root,root);
      const refused=spawnSync(windows?'cmd.exe':join(prefix,'bin',name),
        windows?['/d','/c',name+'.cmd path remove --json']:['path','remove','--json'],
        {cwd:join(prefix,'bin'),env,encoding:'utf8'});
      assert.equal(refused.status,2);
      assert.equal(refused.stdout,'');
      assert.equal(JSON.parse(refused.stderr).code,2);
    }
    assert.equal(binary('closechat','init --dry-run').root,windows?root:realpathSync(root));
    assert.ok(binary('clct','deps check').ok);
    assert.ok(binary('closechat','config show').filter(field=>field.policy==='secret').every(field=>field.value===null));
    if (!windows) {
      // The setup key must reach a terminal only. Never relay the transcript to CI.
      const session=spawnSync('python3',['-c',String.raw`
import os, pty, re, select, subprocess, sys, time, urllib.request, urllib.error, json
master, slave = pty.openpty()
process = subprocess.Popen([sys.argv[1], '--sandbox', 'setup'], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
try:
    end = time.monotonic() + 35
    transcript = b''
    selected = False
    confirmed = 0
    while time.monotonic() < end:
        if select.select([master], [], [], 1)[0]:
            transcript += os.read(master, 8192)
            # readline redraws the prompt with cursor and line-clearing sequences.
            screen = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', transcript)
            if not selected and re.search(rb'(?m)^ +Q +[^\n]+\n +[^\n]+  \Z',screen):
                os.write(master, b'1\n')
                selected = True
            elif selected and len(re.findall(rb'\[\d{1,5}\]  ',screen)) > confirmed:
                os.write(master, b'\n')
                confirmed += 1
            if b'setup --stop' in transcript:
                break
    assert selected and confirmed == 2, (selected, confirmed)
    assert len(set(re.findall(rb'http://127\.0\.0\.1:(\d+)/',transcript))) == 2
    assert b'MySQL' in transcript and b'Redis' in transcript
    if os.environ.get('TERM') != 'dumb':
        assert '-你 的 对 话　　由 你 托 管-'.encode() in transcript
        assert b'________' in transcript and b'\x1b[3J' not in transcript
    match = re.search(rb'http://127\.0\.0\.1:(\d+)/admin/', transcript)
    assert match and transcript.index(b'MySQL') < match.start()
    assert re.search(rb'(?m)^  [A-Za-z0-9_-]{43}\r?$', transcript)
    assert process.wait(timeout=10)==0
    base = 'http://127.0.0.1:' + match[1].decode()
    with urllib.request.urlopen(base+'/health/live', timeout=5) as reply:
        assert json.load(reply)['data']['service']=='setup'
    with urllib.request.urlopen(base+'/admin/', timeout=5) as page:
        assert page.status == 200
    reader, writer = pty.openpty()
    try:
        result = subprocess.run([sys.argv[1], '--sandbox', 'setup', '--stop'], stdin=writer, stdout=writer, stderr=writer, timeout=10)
        assert result.returncode == 0
    finally:
        os.close(reader)
        os.close(writer)
    try:
        urllib.request.urlopen(base+'/health/live', timeout=2)
        raise AssertionError('setup listener survived stop')
    except urllib.error.URLError:
        pass
finally:
    if process.poll() is None:
        process.terminate()
        process.wait(timeout=5)
    os.close(master)
`,join(prefix,'bin','clct')],{cwd:working,env:{...env,TERM:'xterm',NO_COLOR:'1'},timeout:55000,encoding:'utf8'});
      assert.equal(session.status,0,session.stderr);
      assert.equal(readFileSync(join(root,'.env'),'utf8'),read('.env.example'));
    }
    const second=bootstrap(working,archive,prefix,{env});
    assert.equal(second.status,0,second.stderr);
    assert.equal(readFileSync(join(prefix,'active'),'utf8').trim(),active);
    assert.ok(keys.equals(readFileSync(join(root,'.local/secrets.env'))));
    assert.ok(!existsSync(join(working,'.env')));
    const tree=join(prefix,'versions',active);
    assert.ok(!existsSync(join(tree,'.env')));
    assert.ok(!existsSync(join(tree,'.local')));
    assert.ok(existsSync(join(tree,'packages/frontend/dist-admin/admin.html')));
    const before=readFileSync(join(prefix,'active'),'utf8');
    const previousEnv=readFileSync(join(root,'.env'),'utf8');
    const ports=[createServer(),createServer()];
    for (const port of ports) {
      port.listen(0,'127.0.0.1');
      await once(port,'listening');
    }
    const custom=previousEnv.replace(/^CLOSECHAT_(ADMIN_)?HOST=.*$/gm,'CLOSECHAT_$1HOST=127.0.0.1')
      .replace(/^CLOSECHAT_DEV_HTTP_PORT=.*$/m,'CLOSECHAT_DEV_HTTP_PORT='+ports[0].address().port)
      .replace(/^CLOSECHAT_DEV_ADMIN_PORT=.*$/m,'CLOSECHAT_DEV_ADMIN_PORT='+ports[1].address().port)+'\n# custom instance\n';
    writeFileSync(join(root,'.env'),custom);
    try {
      // The original HTTPS server has already closed. An identical installation
      // must succeed offline even while both listener ports are in use.
      const snapshot=()=>['active','instance/.env','instance/.local/secrets.env',windows?'bin/clct.cmd':'bin/clct']
        .map(file=>statSync(join(prefix,file),{bigint:true}).mtimeNs);
      const timestamps=snapshot();
      const unchanged=bootstrap(working,undefined,prefix,{env:{...env,CLCT_MIRROR:'https://127.0.0.1:1'}});
      assert.equal(unchanged.status,0,unchanged.stderr);
      assert.deepEqual(snapshot(),timestamps);
      assert.deepEqual(readdirSync(join(prefix,'versions')),[active]);
      const blocked=bootstrap(working,archive,prefix,{env,repair:true});
      assert.notEqual(blocked.status,0);
      assert.ok(ports.some(server=>blocked.stderr.includes('127.0.0.1:'+server.address().port)),blocked.stderr);
      assert.equal(readFileSync(join(prefix,'active'),'utf8'),before);
      assert.deepEqual(readdirSync(join(prefix,'versions')),[active]);
    } finally {
      for (const server of ports) server.close();
    }
    const alias=join(prefix,'bin',windows?'clct.cmd':'clct');
    renameSync(alias,join(working,'stale-alias'));
    let runtimeEnv=env;
    if (cold) {
      console.log('[release] checking runtime download and repair without Node.js or pnpm on PATH');
      runtimeEnv=withoutRuntime(working,env);
    }
    const repaired=bootstrap(working,archive,prefix,{env:runtimeEnv,repair:true});
    assert.equal(repaired.status,0,repaired.stderr);
    if (cold) {
      const slot=readFileSync(join(prefix,'active'),'utf8').trim();
      const runtime=join(prefix,'versions',slot,'runtime',windows?'node.exe':'node');
      assert.equal(execFileSync(runtime,['--version'],{env:runtimeEnv,encoding:'utf8'}).trim(),'v'+runtimeVersion);
    }
    assert.ok(existsSync(alias));
    assert.notEqual(readFileSync(join(prefix,'active'),'utf8'),before);
    assert.equal(readFileSync(join(root,'.env'),'utf8'),custom);
    assert.ok(keys.equals(readFileSync(join(root,'.local/secrets.env'))));
    assert.ok(!existsSync(join(prefix,'previous')));
    assert.equal(binary('clct','version').version,version);
    assert.deepEqual(binary('clct','path status'),binary('closechat','path status'));
    console.log('[release] bootstrap CLI, offline repeat, occupied listeners, repair and instance retention verified');
  } catch (error) {
    console.error('[release] installer verification failed',error.message);
    throw error;
  } finally {
    rmSync(working,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  }
}

try {
  extract();
  await verifyInstaller();
  for (const path of ['.env','.local','node_modules','packages/api-server/src']) assert.ok(!existsSync(join(root,path)),path);
  for (const file of ['LICENSE', 'COPYING.LESSER', 'LICENSING.md', 'sentry.json', 'docs/PRIVACY.md', 'docs/TERMS.md', 'docs/operations/SENTRY.md']) {
    assert.equal(read(file), readFileSync(new URL('../' + file, import.meta.url), 'utf8'), file);
  }
  const releaseManifest = JSON.parse(read('package.json'));
  assert.equal(releaseManifest.version, version);
  for (const dir of readdirSync(join(root,'packages'))) {
    const file = 'packages/'+dir+'/package.json';
    assert.equal(JSON.parse(read(file)).version, version, file);
  }
  assert.equal(read('packages/api-server/dist/transfer.mjs'),readFileSync(new URL('../deploy/transfer.mjs',import.meta.url),'utf8'));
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
  assert.deepEqual(commands, ['start','admin','clct','closechat','db:plan','db:check','db:sync','admin:reset-mfa',
    'env:init','env:example','check:env','secrets:init','deps:check','deps:ensure'].sort());
  assert.deepEqual(Object.keys(JSON.parse(read('packages/api-server/package.json')).scripts).sort(),commands);
  for(const shell of ['start','admin']) for(const ext of ['sh','cmd','command']) {
    assert.match(read(shell+'.'+ext),/node packages\/api-server\/dist\/(admin-)?server\.js/);
  }
  for (const alias of ['clct','closechat']) {
    const file=join(root,alias);
    const result=spawnSync(process.platform==='win32'?'cmd.exe':file,
      process.platform==='win32'?['/d','/c','..\\..\\'+alias+'.cmd version --json']:['version','--json'],
      {env,cwd:api,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).version,version);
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
  assert.equal(starts.filter(item=>item.value.includes('[deps:install]')).length,1);
  assert.ok(!existsSync(join(root,'.env')));
  if (process.platform==='win32') {
    for (const name of ['@fluentui/react-icons','@gfx/zopfli']) assert.ok(!existsSync(join(modules,name)),name);
  }
  script('deps:check');
  assert.doesNotMatch(await refusedBoot('server.js'),/\[deps:install\]/);
  const windows = process.platform === 'win32';
  for (const name of ['start','admin']) {
    const entry = join(root, name + (process.platform === 'darwin' ? '.command' : '.sh'));
    const shell = spawnSync(windows ? 'cmd.exe' : entry,windows ? ['/d','/c',name+'.cmd'] : [],
      {cwd:root,env,encoding:'utf8',timeout:30000});
    assert.equal(shell.status,1,shell.error?.message);
    assert.match(shell.stdout+shell.stderr,/pnpm run env:init/);
    assert.doesNotMatch(shell.stdout+shell.stderr,/\[deps:install\]/);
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
  assert.ok(!existsSync(join(modules,'ip2region')));
  extract();
  assert.match(await refusedBoot('server.js'),/\[deps:install\]/);
  script('deps:check');
  assert.equal(read('.env.saved'),restored);
  console.log('[release] updated an existing installation with a newly required dependency');
  // Broken symlink after an interrupted upgrade, even with a matching marker.
  renameSync(join(modules,'ip2region'),join(modules,'old-ip2region'));
  assert.match(script('deps:check',false),/ip2region/);
  assert.match(await refusedBoot('admin-server.js'),/\[deps:install\]/);
  execFileSync(process.execPath,['--input-type=module','-e',
    "import {IP2Region} from 'ip2region/node'; await IP2Region.open();"],{cwd:api,env});
  writeFileSync(join(root,'pnpm-lock.yaml'),lock+'\n# new release\n');
  script('deps:check',false);
  assert.match(script('deps:ensure'),/\[deps:install\]/);
  assert.doesNotMatch(script('deps:ensure'),/\[deps:install\]/);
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
