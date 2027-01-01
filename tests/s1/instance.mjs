/*
 * Exercise a downloaded release with the same loopback fixtures as test:local.
 * Only the designated test databases are provisioned. Program files, signing
 * keys and configuration belong to a disposable installation.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, parseEnv } from 'node:util';
import { ADMIN_EP, ADMIN_REQUEST_HEADER } from '../../packages/shared/src/admin.ts';
import { generateTotpSecret, totpCode, totpStep, totpStepSeconds } from '../../packages/api-server/src/admin/mfa.ts';
import { conflictLines, promptListeners, suggestPorts } from '../../packages/api-server/src/operations/installation.ts';
import { localListeners, progress } from '../../packages/api-server/src/operations/native-services.ts';
import { listenerOrigin, readListenerConfig } from '../../packages/api-server/src/listener.ts';
import { EnvironmentError } from '../../packages/api-server/src/env-command.ts';
import { localArchive, openCliShell, trialArchive, trialBuild } from '../../scripts/build/installers.mjs';
import { buildTrial, verifyDownloads } from './download.mjs';
import { checkWizard, runWizard, temporaryDatabases } from './wizard.mjs';

const host = '127.0.0.1';
const roles = {
  business: ['DB', 'CLOSECHAT_TEST_DATABASE_URL'],
  keys: ['KEY_DB', 'CLOSECHAT_TEST_KEY_DATABASE_URL'],
  audit: ['AUDIT_DB', 'CLOSECHAT_TEST_AUDIT_DATABASE_URL'],
};

function verifyTargets({digest,plans},urls,single) {
  const pending = new Set(Object.keys(roles));
  for (const plan of plans) {
    if (!pending.delete(plan.role) || plan.client !== 'mysql' || plan.blockers.length) throw Error('测试库计划异常');
    const db = new URL(urls[roles[single?'business':plan.role][1]]);
    if (plan.name !== JSON.stringify([host, Number(db.port || 3306), db.pathname.slice(1)])) throw Error('计划目标超出测试范围');
  }
  if (pending.size || !/^[a-f0-9]{64}$/.test(digest)) throw Error('测试库计划不完整');
}

// Validate the candidate before opening a connection, and recheck the file
// that the two installed launchers will actually read.
export function validateTrial(values,initial) {
  const fields={};
  for (const key of ['CLOSECHAT_DB_LAYOUT','CLOSECHAT_DB_MYSQL_HOST','CLOSECHAT_DB_MYSQL_PORT',
    'CLOSECHAT_DB_MYSQL_DATABASE','CLOSECHAT_REDIS_URL']) {
    if (values[key]!==initial[key]) fields[key]='请使用本次试装分配的数据库地址和库名';
  }
  const directory=values.CLOSECHAT_DATA_ROOT;
  if (directory && (/^(?:[\\/]|[a-z]:)/i.test(directory) || directory.split(/[\\/]/).includes('..')))
    fields.CLOSECHAT_DATA_ROOT='试装请使用实例内的相对路径';
  if (values.CLOSECHAT_S3_BUCKET) fields.CLOSECHAT_S3_BUCKET='试装仅使用临时存储';
  if (Object.keys(fields).length) throw new EnvironmentError('configuration_invalid',fields);
}

function activeProgram(prefix) {
  const slot = readFileSync(join(prefix, 'active'), 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/.test(slot)) throw Error('试装缺少活动版本');
  const program = join(prefix, 'versions', slot);
  const node = join(program, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  return {program,node};
}

export async function prepare(prefix, urls, wizard) {
  const {program,node}=activeProgram(prefix);
  const root = join(prefix, 'instance');
  const file = join(root, '.env');
  const example = readFileSync(file, 'utf8');
  const initial = parseEnv(example);
  const admin = {...readListenerConfig('admin',true,initial),host};
  const chat = {...readListenerConfig('chat',true,initial),host};
  if (!wizard.drive) {
    if (!await promptListeners({admin,chat,sandbox:true,chooseScope:true})) return;
    wizard.signal.throwIfAborted();
    progress('正在启动管理面板    '+listenerOrigin(admin.host,admin.port));
  } else {
    const {ports,conflicts} = await suggestPorts(admin,chat,undefined,localListeners()??[],true);
    for (const line of conflictLines(conflicts)) console.error(line);
    if (conflicts.some(issue => !issue.suggested)) throw Error('没有可用的试装端口');
    admin.port=ports.admin;
    chat.port=ports.chat;
  }
  const adminOrigin=listenerOrigin(admin.host,admin.port);
  const single=wizard.single ?? true;
  const overrides = {
    CLOSECHAT_DB_LAYOUT: single?'single':'separate', CLOSECHAT_REDIS_URL: urls.CLOSECHAT_TEST_REDIS_URL,
    CLOSECHAT_REDIS_PREFIX: 'closechat:test:' + randomUUID() + ':',
  };
  for (const [key, url] of single?[roles.business]:Object.values(roles)) {
    const db = new URL(urls[url]);
    const fields = {HOST: db.hostname, PORT: db.port || '3306', USER: decodeURIComponent(db.username),
      PASSWORD: decodeURIComponent(db.password), DATABASE: db.pathname.slice(1)};
    for (const [field, value] of Object.entries(fields)) overrides['CLOSECHAT_' + key + '_MYSQL_' + field] = value;
  }
  const lines = example.split(/\r?\n/).filter(line => !Object.hasOwn(overrides, line.split('=')[0]));
  for (const [key, value] of Object.entries(overrides)) {
    if (/[\r\n'\0]/.test(value)) throw Error('夹具字段含有不支持的字符  ' + key);
    lines.push(key + "='" + value + "'");
  }
  const text = lines.join('\n') + '\n';
  const config = parseEnv(text);
  if (Object.keys(overrides).some(key => overrides[key] !== config[key])) throw Error('未能隔离试装配置');
  writeFileSync(file, text, {mode: 0o600});
  if (!await runWizard({root,program,node,initial:text,adminPath:initial.CLOSECHAT_ADMIN_PATH,admin,chat,adminOrigin,
    validate:values=>validateTrial(values,config),verify:plan=>verifyTargets(plan,urls,single),...wizard})) return;
  const saved=parseEnv(readFileSync(file,'utf8'));
  validateTrial(saved,config);
  writeFileSync(join(root, '.local/sentry.json'), '{"enabled":false}', {mode: 0o600});
  const app=openApplication(prefix);
  app.cli('db', 'plan');
  const {digest, plans} = JSON.parse(readFileSync(join(root, '.local/db-plan.json'), 'utf8'));
  verifyTargets({digest,plans},urls,single);
  if (plans.some(plan => plan.actions.length)) throw Error('向导保存后仍有未应用的结构变更');
  app.cli('db', 'check');
  console.error('测试库结构检查通过，正在启动聊天和管理服务。');
  return app;
}

function openApplication(prefix) {
  const {program,node}=activeProgram(prefix);
  const root=join(prefix,'instance');
  const saved=parseEnv(readFileSync(join(root,'.env'),'utf8'));
  const installedAdmin=readListenerConfig('admin',false,saved);
  const installedChat=readListenerConfig('chat',false,saved);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:CLCT_|CLOSECHAT_|VITE_|NODE_ENV$|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  Object.assign(env, {NODE_ENV: 'development', CLOSECHAT_ROOT: root, CLOSECHAT_DEV_SERVE_BUILT: '1',
    CLOSECHAT_DEV_HTTP_PORT:String(installedChat.port), CLOSECHAT_DEV_ADMIN_PORT:String(installedAdmin.port)});
  const dist = join(program, 'packages/api-server/dist');
  const options = {cwd: program, env, windowsHide: true};
  const run = (script, ...args) => {
    const child = spawnSync(node, [join(dist, script), ...args], {...options, encoding: 'utf8', timeout: 90000});
    if (child.status !== 0) {
      const code = child.stderr?.match(/(?:E[A-Z_]{4,}|CLOSECHAT_[A-Z_]+)/)?.[0] ?? child.error?.code ?? child.status;
      throw Error(script + ' ' + args[0] + ' 失败 (' + code + ')，请检查专用测试库和权限');
    }
    return child.stdout;
  };
  const cli = (...args) => JSON.parse(run('cli.js', ...args, '--json'));
  return {node, options, cli, root, entry: join(dist, 'cli.js'), chat: listenerOrigin(installedChat.host,installedChat.port),
    admin: listenerOrigin(installedAdmin.host,installedAdmin.port), path: saved.CLOSECHAT_ADMIN_PATH + '/'};
}

export async function start(app, service, children, signal) {
  const child = spawn(app.node, [app.entry, 'run', service === 'chat' ? 'serve' : 'admin'],
    {...app.options, stdio: ['ignore', 'pipe', 'pipe']});
  children.push(child);
  let diagnostics = '';
  for (const stream of [child.stderr, child.stdout]) {
    stream.setEncoding('utf8').on('data', part => { diagnostics = (diagnostics + part).slice(-16384); });
  }
  let error;
  child.once('error', cause => { error = cause.code; });
  for (let attempt = 0; attempt < 120; attempt++) {
    signal.throwIfAborted();
    if (error || child.exitCode !== null || child.signalCode) break;
    const response = await fetch(app[service] + '/health/live',
      {redirect:'error', signal:AbortSignal.timeout(1200)}).then(r => r.json()).catch(() => null);
    if (response?.code === 0 && response.data.service === service && response.data.pid === child.pid) {
      if (service === 'chat' && !diagnostics.includes('连接正常')) throw Error('聊天服务没有确认 Redis 连接');
      const page = await fetch(app[service] + (service === 'chat' ? '/' : app.path), {redirect:'error', signal:AbortSignal.timeout(5000)});
      if (!page.ok || !(await page.text()).includes('<script')) throw Error(service + ' 前端未就绪');
      return child;
    }
    await delay(250, undefined, {signal});
  }
  const endpoint = diagnostics.match(/(?:listen|connect|open|spawn|read|write) E[A-Z_]+[ :0-9.]*/)?.[0];
  const hint = diagnostics.match(/(?:E[A-Z_]{4,}|CLOSECHAT_[A-Z_]+|[A-Za-z]+Error)/g);
  throw Error(service + ' 启动失败  ' + (error ?? endpoint ?? hint?.join(' ') ?? child.exitCode ?? '超时'));
}

async function bootstrap(app, smoke, signal) {
  let cookie;
  async function request(path, body) {
    const headers = {origin: app.admin, [ADMIN_REQUEST_HEADER]: '1'};
    if (body) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    const response = await fetch(app.admin + path, {headers, method:body ? 'POST':'GET', redirect:'error',
      signal:AbortSignal.timeout(15000), body:body ? JSON.stringify(body) : undefined});
    const result = await response.json();
    if (result.code !== 0 || !response.ok) throw Error(path + '  HTTP ' + response.status + '  ' + result.code);
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return result.data;
  }
  const state = await request(ADMIN_EP.bootstrapState);
  if (!state.bootstrapAvailable || state.initialized) throw Error('需要尚未初始化的测试库');
  const [,token] = readFileSync(join(app.root, '.local/admin-bootstrap.txt'), 'utf8').split(/\r?\n/);
  if (!/^[\w-]{43}$/.test(token)) throw Error('未生成根管理员初始化令牌');
  if (!smoke) {
    console.error('\n管理面板：\n  ' + app.admin + app.path + '\n\n根管理员初始化令牌：\n  ' + token +
      '\n  60 分钟内有效。再次查看请运行 clct admin token。\n\n聊天入口：\n  ' + app.chat +
      '/\n\n请在管理面板创建测试账号。输入 exit 或按 Ctrl+C 停止两项服务并清理试装目录。');
    return;
  }
  const username = 'testroot' + randomBytes(3).toString('hex');
  const password = 'A!1b' + randomBytes(18).toString('hex');
  const secret = generateTotpSecret();
  const step = totpStep(Date.now());
  await request(ADMIN_EP.bootstrapRedeem, {token, username, password, mfa_secret:secret, mfa_code:totpCode(secret,step)});
  const saved = await request(ADMIN_EP.bootstrapState);
  if (!saved.initialized || saved.bootstrapAvailable) throw Error('根管理员初始化状态异常');
  const remaining = (step + 1) * totpStepSeconds * 1000 - Date.now();
  if (remaining > 0) {
    console.error('根账号已创建，等待下一枚验证码（' + Math.ceil(remaining / 1000) + ' 秒）。');
    await delay(remaining + 100, undefined, {signal});
  }
  await request(ADMIN_EP.login, {username, password, totp:totpCode(secret,totpStep(Date.now()))});
  const {actor} = await request(ADMIN_EP.me);
  if (!actor.is_root || actor.username !== username) throw Error('管理会话身份错误');
  await request(ADMIN_EP.logout, {});
  console.log('[release] MySQL, Redis, chat, admin, root enrollment, MFA login and session verified');
}

export async function shutdown(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { child.kill(); await closed; } finally { clearTimeout(timeout); }
}

export async function runInstalled({urls, shared, args}) {
  const {values, positionals} = parseArgs({args, allowPositionals:true, options:{
    smoke:{type:'boolean'}, wizard:{type:'boolean'}, 'reset-fixtures':{type:'boolean'}, 'dry-run':{type:'boolean'},
    update:{type:'boolean'},repair:{type:'boolean'},'before-setup':{type:'boolean'},
  }});
  const maintenance=values.update || values.repair;
  if (values['before-setup'] && !maintenance) throw Error('--before-setup 需搭配 --update 或 --repair。');
  if (maintenance && (!values.wizard || values.smoke || positionals.length || values.update && values.repair))
    throw Error('请使用 pnpm install:dev --update 或 pnpm install:dev --repair。');
  if (positionals.length > 1 || (values['reset-fixtures'] && (urls || !values.smoke))) throw Error('请核对测试参数。');
  if (values.wizard && (urls || values['reset-fixtures'])) throw Error('--wizard 只使用新建的临时数据库，请移除测试库连接和 --reset-fixtures。');
  let archive = positionals[0] ? resolve(positionals[0]) : values.wizard ? trialArchive() : localArchive();
  const trial=maintenance ? (await import('./update.mjs')).maintenanceTrial(archive,!!values.update,values['before-setup']) : undefined;
  if (values.wizard && values['dry-run']) {
    if (trial) return;
    console.error('隔离试装    HTTPS 下载 → 监听范围与端口 → 面板建表 → 启动双服务 → 退出清理\n'+
      '运行环境    '+(process.platform==='win32'?'WSL  ':'')+'MySQL 8、Redis 和各自的命令行工具');
    return;
  }
  if (values.wizard) {
    if (!values.smoke && (!process.stdin.isTTY || !process.stderr.isTTY)) throw Error('请在终端运行交互测试。');
    archive=buildTrial(archive,positionals.length?'reuse':trialBuild(archive));
  }
  if (!archive) throw Error('缺少本机发行包，请先运行 pnpm run package。');
  if (!values.wizard) console.error('CloseChat 实例测试\n  ' + archive + '\n  MySQL  closechat_test / closechat_keys_test / closechat_audit_test\n  Redis  15');
  if (values['dry-run']) return;
  if (!values.smoke && (!process.stdin.isTTY || !process.stderr.isTTY)) throw Error('请在终端运行交互测试。');
  if (!urls && !values.wizard) {
    if (process.platform !== 'win32') throw Error('请提供四个 CLOSECHAT_TEST_* 连接。');
    if (values.smoke) {
      if (!values['reset-fixtures'] || !process.env.CLOSECHAT_TEST_WSL_DISTRO) throw Error('请指定 WSL 测试发行版并确认 --reset-fixtures。');
    } else {
      const prompt = createInterface({input:process.stdin, output:process.stderr});
      try {
        const answer = await prompt.question('将重建上述三个 WSL 测试库。确认没有其他测试在使用它们，继续？[y/N] ');
        if (answer.toLowerCase() !== 'y') return;
      } finally { prompt.close(); }
    }
  }
  const children = [];
  const base = mkdtempSync(join(tmpdir(), 'clct-live-'));
  const prefix = join(base, 'app');
  const controller = new AbortController();
  let databases;
  const cancel = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    if (trial) await trial.initialize(prefix);
    else await verifyDownloads(archive, 'normal', prefix);
    controller.signal.throwIfAborted();
    if (values['before-setup']) {
      await trial.run(prefix,[]);
      return;
    }
    let targets=urls;
    if (values.wizard) {
      progress('正在准备独立的 MySQL 和 Redis');
      databases=await temporaryDatabases(controller);
      targets=databases.urls;
    } else if (!urls) {
      await shared.provisionWsl();
      targets=shared.defaults;
    }
    let app = await prepare(prefix, targets, {
      single:!!values.wizard,signal:controller.signal, cancel, drive:values.smoke || trial ? context=>checkWizard(context,values.wizard) : undefined,
    });
    if (!app) {
      if (values.smoke) throw Error('向导未完成同步');
      return;
    }
    if (values.smoke && parseEnv(readFileSync(join(app.root,'.env'),'utf8')).CLOSECHAT_MEDIA_MULTIPART!=='0')
      throw Error('向导中的媒体策略未保存');
    for (const service of ['chat', 'admin']) await start(app, service, children, controller.signal);
    const running=children.slice();
    function checkHealth() {
      const health=app.cli('health');
      if (health.services.length !== 2 || health.services.some((s,i)=>!s.live || s.pid!==running[i].pid))
        throw Error('服务身份不匹配');
    }
    checkHealth();
    if (trial) {
      const services=['chat','admin'].map((role,i)=>({
        role,
        stop:()=>shutdown(running[i]),
        async start() {
          app=openApplication(prefix);
          try { running[i]=await start(app,role,children,controller.signal); }
          catch (error) { await shutdown(children.at(-1)); throw error; }
        },
        healthy:async()=>running[i].exitCode===null && !running[i].signalCode,
      }));
      await trial.run(prefix,services);
      checkHealth();
      app.cli('db','check');
      progress('聊天和管理服务均已就绪，数据库结构检查通过。','ok');
      return;
    }
    await bootstrap(app, values.smoke, controller.signal);
    if (!values.smoke) {
      for (const child of children) child.once('exit', cancel);
      await openCliShell({root:app.root, bin:join(prefix, 'bin'), env:app.options.env, signal:controller.signal, cancel});
    }
  } catch (error) {
    if (values.smoke || !(error.exit===130 || error.name==='AbortError')) throw error;
  } finally {
    if (!values.smoke) {
      console.error();
      progress('正在停止试装，等待临时服务退出');
    }
    try {
      for (const child of children) child.off('exit',cancel);
      await Promise.all(children.map(shutdown));
    } finally {
      try {
        await databases?.stop();
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
        rmSync(base,{recursive:true,force:true,maxRetries:5,retryDelay:200});
      }
    }
  }
}
