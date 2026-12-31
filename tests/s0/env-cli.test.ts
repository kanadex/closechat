import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { temporaryDirectory } from './temporary-directory.ts';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { envSections, renderEnvExample } from '../../packages/api-server/src/config-schema.ts';
import { EnvironmentCommand, mediaRuntime, currentMediaPolicy, runtimeValues } from '../../packages/api-server/src/env-command.ts';
import { AdmissionLimiter } from '../../packages/api-server/src/rate-limit.ts';
import { bootstrapEnvironment } from '../../packages/api-server/src/config.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const run = (script, env, args = []) => execFileSync(process.execPath, [join(root, 'scripts', script), ...args],
  { env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe' });

test('the shipped template is exactly what the schema renders', () => {
  assert.equal(readFileSync(join(root, '.env.example'), 'utf8').replace(/\r\n/g, '\n'), renderEnvExample());
  assert.equal(run('build-env-example.mjs', {}, ['--check']).includes('一致'), true);
});

test('env:init creates a full .env in an empty root', t => {
  const dir = temporaryDirectory(t, 'envcli');
  run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  const text = readFileSync(join(dir, '.env'), 'utf8');
  assert.equal(text, renderEnvExample());
  assert.equal(parseEnv(text).CLOSECHAT_PUBLIC_ORIGINS, 'self');
});

test('env:init restores a missing key together with its schema comments', t => {
  const dir = temporaryDirectory(t, 'envcli');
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

test('env:init is idempotent', t => {
  const dir = temporaryDirectory(t, 'envcli');
  run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  const first = readFileSync(join(dir, '.env'), 'utf8');
  run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), first);
});

test('production without .env refuses to boot and names the command', t => {
  const dir = temporaryDirectory(t, 'envcli');
  assert.throws(() => bootstrapEnvironment(dir, { NODE_ENV: 'production' } as NodeJS.ProcessEnv),
    /pnpm run env:init/);
  assert.equal(existsSync(join(dir, '.env')), false, 'no file is invented on the server');
});

test('the chat process exits 1 on production without .env, naming the command', t => {
  const dir = temporaryDirectory(t, 'envcli');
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

test('a development boot says it created .env', t => {
  const dir = temporaryDirectory(t, 'envcli');
  const result = boot(dir, { NODE_ENV: 'development' });
  assert.match(String(result.stdout) + String(result.stderr), /按开发默认值创建/);
});

test('a boot that fills missing keys reports the names it added', t => {
  const dir = temporaryDirectory(t, 'envcli');
  const entry = envSections.flatMap(section => section.entries).find(item => item.comments.length > 0 && item.key !== 'NODE_ENV')!;
  const kept = renderEnvExample().split('\n').filter(line => !line.includes(entry.key + '=')).join('\n');
  writeFileSync(join(dir, '.env'), kept + '\n', 'utf8');
  const result = boot(dir, { NODE_ENV: 'development' });
  const output = String(result.stdout) + String(result.stderr);
  assert.match(output, /补齐缺失项/);
  assert.ok(output.includes(entry.key), 'the operator learns which key was appended');
});

test('env:init distinguishes created, appended and unchanged', t => {
  const dir = temporaryDirectory(t, 'envcli');
  assert.match(run('init-env.mjs', { CLOSECHAT_ROOT: dir }), /已创建/);
  const entry = envSections.flatMap(section => section.entries).find(item => item.comments.length > 0 && item.key !== 'NODE_ENV')!;
  const kept = renderEnvExample().split('\n').filter(line => !line.includes(entry.key + '=')).join('\n');
  writeFileSync(join(dir, '.env'), kept + '\n', 'utf8');
  assert.match(run('init-env.mjs', { CLOSECHAT_ROOT: dir }), /已补齐缺失键/);
  assert.match(run('init-env.mjs', { CLOSECHAT_ROOT: dir }), /未做改动/);
});

test('a commented key is reported instead of being silently counted as configured', t => {
  const dir = temporaryDirectory(t, 'envcli');
  const entry = envSections.flatMap(section => section.entries).find(item => item.key === 'CLOSECHAT_PUBLIC_ORIGINS')!;
  const kept = renderEnvExample().split('\n').map(line => line === entry.key + '=' + entry.value ? '# ' + line : line).join('\n');
  writeFileSync(join(dir, '.env'), kept, 'utf8');
  const output = run('init-env.mjs', { CLOSECHAT_ROOT: dir });
  assert.match(output, /只有注释行，当前不生效/);
  assert.ok(output.includes(entry.key), 'the operator learns which key is dormant');
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), kept, 'the comment is left untouched');
});

function isolated(t:TestContext, text = renderEnvExample()) {
  const dir = temporaryDirectory(t, 'envcli');
  const file = join(dir,'.env');
  writeFileSync(file,text);
  return {dir,file,command:new EnvironmentCommand(dir,{})};
}

test('CLI and panel agree on projections, precise writes and history', t => {
  const original = renderEnvExample().replace('CLOSECHAT_DB_MYSQL_PASSWORD=', 'CLOSECHAT_DB_MYSQL_PASSWORD="private-example"')
    .replace('CLOSECHAT_MEDIA_DOWNLOAD_MODE=direct', 'export CLOSECHAT_MEDIA_DOWNLOAD_MODE = "direct"  # preserve')
    .replace('redis://','redis://:private-example@').replaceAll('\n','\r\n')+'CUSTOM=private-example\r\n';
  const {dir,file,command} = isolated(t,original);
  const invoke = (action:string, data:unknown={}) => spawnSync(process.execPath,[join(root,'scripts/init-env.mjs'),action],{
    input:JSON.stringify(data),encoding:'utf8',env:{...process.env,CLOSECHAT_ROOT:dir},
  });
  const snapshot = command.snapshot(true);
  const inspect = invoke('--inspect');
  assert.equal(inspect.status,0,inspect.stderr);
  assert.deepEqual(JSON.parse(inspect.stdout),snapshot);
  assert.equal(snapshot.fields.length,envSections.flatMap(section=>section.entries).length);
  assert.doesNotMatch(inspect.stdout,/private-example/);
  assert.ok(snapshot.fields.filter(field=>field.policy==='secret').every(field=>field.value===null && field.fallback===null));
  const draft = {revision:snapshot.revision,fill:false,changes:{CLOSECHAT_MEDIA_DOWNLOAD_MODE:'relay'}};
  const plan = command.preview(draft);
  assert.deepEqual(JSON.parse(invoke('--preview',{draft}).stdout),plan);
  assert.notEqual(invoke('--apply',{draft,target:'wrong'}).status,0);
  assert.equal(readFileSync(file,'utf8'),original);
  const result = invoke('--apply',{draft,target:plan.target});
  assert.equal(result.status,0,result.stderr);
  assert.ok(readFileSync(file,'utf8').startsWith(original.replace('"direct"','"relay"')));
  const current = command.snapshot();
  assert.deepEqual(current.history,[JSON.parse(result.stdout)]);
  const history = join(dir,'.local/config-versions',current.history[0]!.id+'.json');
  assert.doesNotMatch(readFileSync(history,'utf8'),/private-example/);
  assert.throws(()=>command.apply(draft,plan.target,'cli'),/configuration_stale/);
  const undo = {...draft,revision:current.revision,changes:{CLOSECHAT_MEDIA_DOWNLOAD_MODE:current.history[0]!.changes[0]!.before}};
  command.apply(undo,command.preview(undo).target,'cli');
  assert.equal(parseEnv(readFileSync(file,'utf8')).CLOSECHAT_MEDIA_DOWNLOAD_MODE,'direct');
  assert.equal(command.snapshot().history.length,2);
  writeFileSync(history,'{"author":"private-example"}');
  assert.ok(command.snapshot().incompleteHistory);
  assert.doesNotMatch(JSON.stringify(command.snapshot()),/private-example/);
});

test('invalid keys, stale plans and writer failures never replace the current file', t => {
  const {dir,file,command} = isolated(t);
  const original = readFileSync(file,'utf8');
  const draft = {revision:command.snapshot().revision,fill:false,changes:{CLOSECHAT_MEDIA_MULTIPART:'0'}};
  for (const changes of [{CLOSECHAT_DB_MYSQL_PASSWORD:'secret'},{CLOSECHAT_HTTP_PORT:'1234'},{X:'Y'},
      {CLOSECHAT_MEDIA_MULTIPART:true},{CLOSECHAT_MEDIA_DOWNLOAD_MODE:'relay\nX=1'},
      {CLOSECHAT_MEDIA_DOWNLOAD_SOURCE:'359'},{CLOSECHAT_MEDIA_DOWNLOAD_PAIR:'02'},JSON.parse('{"__proto__":"1"}')])
    assert.throws(()=>command.preview({...draft,changes}),/configuration_invalid/);
  assert.throws(()=>command.preview({...draft,changes:{}}),/configuration_empty/);
  const external = new EnvironmentCommand(dir,{CLOSECHAT_MEDIA_MULTIPART:'1',CLOSECHAT_ENV_RECONCILE:'0'});
  for (const fill of [false,true]) assert.throws(()=>external.preview({...draft,revision:external.snapshot().revision,fill}),/configuration_locked/);
  const target = command.preview(draft).target;
  writeFileSync(file+'.lock','');
  assert.throws(()=>command.apply(draft,target,'cli'),/configuration_locked/);
  rmSync(file+'.lock');
  mkdirSync(join(dir,'.local'));
  writeFileSync(join(dir,'.local/config-versions'),'blocked');
  assert.throws(()=>command.apply(draft,target,'cli'));
  assert.equal(readFileSync(file,'utf8'),original);
  assert.equal(existsSync(file+'.lock'),false);
  writeFileSync(file,original+'# edited outside the console\n');
  assert.throws(()=>command.apply(draft,target,'cli'),/configuration_stale/);
  for (const tail of ['NODE_ENV=production\n','CUSTOM="one\ntwo"','invalid line','# closechat configuration revision invalid']) {
    writeFileSync(file,original+tail);
    assert.throws(()=>command.snapshot(),/configuration_format/);
  }
});

test('explicit upgrade preserves dormant keys and initializes a missing setting in one publication', t => {
  const {file,command} = isolated(t,'NODE_ENV=production\n# CLOSECHAT_MEDIA_DOWNLOAD_MODE=relay\nCUSTOM=kept\n');
  const draft = {revision:command.snapshot().revision,fill:true,changes:{CLOSECHAT_MEDIA_MULTIPART:'0'}};
  assert.throws(()=>command.preview({...draft,fill:false}),/configuration_invalid/);
  assert.throws(()=>command.preview({...draft,changes:{CLOSECHAT_MEDIA_DOWNLOAD_MODE:'relay'}}),/configuration_locked/);
  const plan = command.preview(draft);
  assert.ok(plan.added.includes('CLOSECHAT_MEDIA_MULTIPART'));
  assert.ok(!plan.added.includes('CLOSECHAT_MEDIA_DOWNLOAD_MODE'));
  command.apply(draft,plan.target,'cli');
  const next = parseEnv(readFileSync(file,'utf8'));
  assert.equal(next.CLOSECHAT_MEDIA_MULTIPART,'0');
  assert.equal(next.CUSTOM,'kept');
  assert.equal(next.NODE_ENV,'production');
  assert.equal(next.CLOSECHAT_MEDIA_DOWNLOAD_MODE,undefined);
});

test('requests pin policy across awaits, independent readers refresh and limits survive changes', async t => {
  const {dir,file,command} = isolated(t);
  let warnings = 0;
  const run = mediaRuntime(dir,{},runtimeValues({}),()=>warnings++);
  const second = mediaRuntime(dir,{},runtimeValues({}),()=>warnings++);
  assert.deepEqual(second.observation(),{version:null,state:'idle'});
  const limiter = new AdmissionLimiter(null,Buffer.alloc(32,1).toString('base64url'),'fixture:',true);
  const consume = () => limiter.mediaDownload('127.0.0.1','account',false);
  await run(async () => {
    assert.equal(currentMediaPolicy()?.mode,'direct');
    assert.equal((await consume()).allowed,true);
    const draft = {revision:command.snapshot().revision,fill:false,changes:{
      CLOSECHAT_MEDIA_DOWNLOAD_MODE:'relay',CLOSECHAT_MEDIA_MULTIPART:'0',CLOSECHAT_MEDIA_DOWNLOAD_PAIR:'1',
    }};
    const version=command.apply(draft,command.preview(draft).target,'cli');
    await Promise.all([run,second].map(read=>read(async()=>{
      assert.deepEqual(currentMediaPolicy(),{mode:'relay',multipart:false,source:600,pair:1});
      assert.equal((await consume()).allowed,false);
    })));
    assert.deepEqual(run.observation(),{version:version.id,state:'file'});
    assert.deepEqual(second.observation(),run.observation());
    assert.equal(currentMediaPolicy()?.mode,'direct');
  });
  assert.equal(currentMediaPolicy(),undefined);
  writeFileSync(file,'CLOSECHAT_MEDIA_DOWNLOAD_PAIR=invalid');
  for(let i=0;i<2;i++)await run(async()=>assert.equal(currentMediaPolicy()?.mode,'relay'));
  assert.equal(warnings,1);
  assert.equal(run.observation().state,'retained');
  assert.equal(run.observation().version,second.observation().version);
  writeFileSync(file,renderEnvExample());
  await run(async()=>assert.equal(currentMediaPolicy()?.mode,'direct'));
});


test('full configuration tests the document, binds replacements and persists only safe history', t => {
  const original = renderEnvExample().replace('CLOSECHAT_DB_MYSQL_PASSWORD=', 'CLOSECHAT_DB_MYSQL_PASSWORD="old-example" # keep note')
    + '# local-only-example\nCUSTOM=local-only-example\n';
  const {dir,file,command} = isolated(t,original);
  const view = command.snapshot(true);
  assert.equal(view.document.split('\n').length,original.split('\n').length);
  assert.doesNotMatch(JSON.stringify(view),/old-example|local-only-example/);
  assert.ok(view.fields.every(field=>field.control.kind!=='readonly' && field.editable));
  for (const field of view.fields) {
    assert.ok(field.line);
    assert.ok(view.document.split('\n')[field.line!-1]!.includes(field.key));
    assert.equal(field.control.kind==='password',field.policy==='secret');
  }
  const draft = {revision:view.revision,fill:false,changes:{
    CLOSECHAT_ADMIN_PORT:'18087',CLOSECHAT_MEDIA_MULTIPART:'0',CLOSECHAT_DATA_ROOT:'project media',
    CLOSECHAT_PUBLIC_URL:'https://chat.example.org',CLOSECHAT_ADMIN_URL:'https://admin.example.org',
    CLOSECHAT_LOGIN_PROXY_IPS:'127.0.0.1',CLOSECHAT_DB_MYSQL_DATABASE:'app_fixture',
  },replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'new #example=value',CLOSECHAT_REDIS_URL:'redis://:new-example@127.0.0.1/15'}};
  assert.throws(()=>command.preview(draft),/configuration_invalid/);
  const report = command.test(draft,true);
  assert.ok(report.valid,JSON.stringify(report.fields));
  assert.ok(report.checks.some(check=>check.label==='文件回读'));
  const plan = command.preview(draft,true);
  assert.ok(plan.restart.includes('CLOSECHAT_ADMIN_PORT') && !plan.restart.includes('CLOSECHAT_MEDIA_MULTIPART'));
  assert.equal(plan.replaced.length,2);
  assert.throws(()=>command.apply({...draft,replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'another'}},plan.target,'cli',true),/configuration_stale/);
  assert.equal(readFileSync(file,'utf8'),original);
  const published = command.apply(draft,plan.target,'cli',true);
  const result = readFileSync(file,'utf8');
  assert.match(result,/# keep note/);
  assert.match(result,/CUSTOM=local-only-example/);
  const parsed = parseEnv(result);
  for (const [key,value] of Object.entries({...draft.changes,...draft.replacements})) assert.equal(parsed[key],value);
  const after = command.snapshot(true);
  assert.deepEqual(after.history,[published]);
  const history = readFileSync(join(dir,'.local/config-versions',published.id+'.json'),'utf8');
  assert.doesNotMatch(JSON.stringify([after,report,plan,history]),/old-example|local-only-example|new #example|new-example/);
  assert.equal(command.snapshot().history[0]!.changes.length,1);
});

test('deployment validation rejects conflicting services, untrusted destinations and mixed credential channels', t => {
  const {command,file} = isolated(t);
  const base = {revision:command.snapshot(true).revision,fill:false,changes:{}};
  const invalid = [
    {changes:{CLOSECHAT_ADMIN_PORT:'17880'}},{changes:{CLOSECHAT_WS_PATH:'/admin'}},
    {changes:{CLOSECHAT_DB_MYSQL_HOST:'other.example.org'}},{changes:{CLOSECHAT_REDIS_PREFIX:'other:'}},
    {changes:{CLOSECHAT_LOGIN_PROXY_IPS:'127.0.0.1',CLOSECHAT_LOGIN_XFF_PROXIES:'127.0.0.1'}},
    {changes:{CLOSECHAT_S3_ENDPOINT:'https://user:private-value@example.org'}},
    {changes:{CLOSECHAT_S3_BUCKET:'new-bucket'}},
    {changes:{NODE_ENV:'production',CLOSECHAT_ADMIN_URL:'http://admin.example.org'}},
    {changes:{NODE_ENV:'production',CLOSECHAT_PUBLIC_ORIGINS:'https://chat.example.org'}},
    {replacements:{CLOSECHAT_DB_MYSQL_PASSWORD:'private-value\nEXTRA=value'}},
    {replacements:{CLOSECHAT_REDIS_URL:'https://private-value.example.org'}},
  ];
  for (const patch of invalid) {
    const draft = {...base,...patch};
    const report = command.test(draft,true);
    assert.equal(report.valid,false,JSON.stringify(Object.keys(patch.changes ?? {})));
    assert.doesNotMatch(JSON.stringify(report),/private-value/);
    assert.throws(()=>command.preview(draft,true),/configuration_invalid/);
  }
  const local = {...base,changes:{NODE_ENV:'production'}};
  assert.ok(command.test(local,true).valid);
  assert.ok(command.preview(local,true).target);
  const redis = command.snapshot(true).fields.find(field=>field.key==='CLOSECHAT_REDIS_URL')!;
  assert.ok(redis.defaultConnection);
  assert.equal(redis.fallback,null);
  assert.equal(redis.value,null);
  for (const patch of [{changes:{CLOSECHAT_DB_MYSQL_PASSWORD:'secret'}},{replacements:{NODE_ENV:'development'}},
    {changes:{NODE_OPTIONS:'x'}},{changes:{CLOSECHAT_ADMIN_SECRET:'x'}}])
    assert.throws(()=>command.test({...base,...patch},true),/configuration_invalid/);
  assert.equal(readFileSync(file,'utf8'),renderEnvExample());
});

test('file mode preserves private spans, applies exact syntax and previews repairs without writing', t=>{
  const initial = renderEnvExample().replace('CLOSECHAT_DB_MYSQL_PASSWORD=','CLOSECHAT_DB_MYSQL_PASSWORD="private-note"')
    .replace('CLOSECHAT_ADMIN_PORT=17883','CLOSECHAT_ADMIN_PORT=17883 # private-note')
    .replace('CLOSECHAT_MEDIA_MULTIPART=1','').replaceAll('\n','\r\n')+'LOCAL=private-note\r\n# private-note\r\n';
  const {file,command}=isolated(t,initial);
  const draft={revision:command.snapshot(true).revision,fill:true,changes:{}};
  const preview=command.document(draft,true);
  assert.ok(preview.added.includes('CLOSECHAT_MEDIA_MULTIPART'));
  assert.ok(preview.diff.some(row=>row.text==='CLOSECHAT_MEDIA_MULTIPART=1'));
  assert.doesNotMatch(JSON.stringify(preview),/private-note/);
  const text=preview.document.replace('CLOSECHAT_ADMIN_PORT=17883','export CLOSECHAT_ADMIN_PORT = "18999"')
    .replace('CLOSECHAT_MEDIA_MULTIPART=1','# new note\n\nCLOSECHAT_MEDIA_MULTIPART=0');
  const edited={...draft,document:text};
  const plan=command.preview(edited,true);
  assert.equal(plan.changes.length,2);
  assert.ok(plan.diff.some(row=>row.text==='# new note'));
  assert.doesNotMatch(JSON.stringify(plan),/private-note/);
  for (const document of [text.replace(/# \[保留 \d+\].*/,''),
    text.replace(/# \[本地备注 .*\]/,''),text+'\nNODE_OPTIONS=bad',text+'\nCLOSECHAT_DB_MYSQL_PASSWORD=bad',
    text.replace('CLOSECHAT_MEDIA_MULTIPART=0',''),text+'\nCLOSECHAT_HTTP_PORT=3'])
    assert.throws(()=>command.preview({...draft,document},true));
  assert.throws(()=>command.apply({...draft,document:text.replace('new note','other note')},plan.target,'cli',true),/configuration_stale/);
  assert.equal(readFileSync(file,'utf8'),initial);
  command.apply(edited,plan.target,'cli',true);
  const result=readFileSync(file,'utf8');
  assert.ok(result.includes('export CLOSECHAT_ADMIN_PORT = "18999" # private-note\r\n'));
  assert.ok(result.includes('# new note\r\n\r\nCLOSECHAT_MEDIA_MULTIPART=0'));
  assert.ok(result.includes('LOCAL=private-note\r\n# private-note\r\n'));
  assert.doesNotMatch(JSON.stringify(command.snapshot(true)),/new note|private-note/);
});
