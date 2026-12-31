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
import { conflictLines, suggestPorts } from '../../packages/api-server/src/operations/installation.ts';
import { localListeners } from '../../packages/api-server/src/operations/native-services.ts';
import { localArchive, openCliShell } from '../../scripts/build/installers.mjs';
import { verifyDownloads } from './download.mjs';

const host = '127.0.0.1';
const roles = {
  business: ['DB', 'CLOSECHAT_TEST_DATABASE_URL'],
  keys: ['KEY_DB', 'CLOSECHAT_TEST_KEY_DATABASE_URL'],
  audit: ['AUDIT_DB', 'CLOSECHAT_TEST_AUDIT_DATABASE_URL'],
};

async function prepare(prefix, urls) {
  const slot = readFileSync(join(prefix, 'active'), 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/.test(slot)) throw Error('试装缺少活动版本');
  const program = join(prefix, 'versions', slot);
  const root = join(prefix, 'instance');
  const file = join(root, '.env');
  const example = readFileSync(file, 'utf8');
  const initial = parseEnv(example);
  const listeners = localListeners() ?? [];
  const {ports,conflicts} = await suggestPorts(
    {host, port: Number(initial.CLOSECHAT_DEV_ADMIN_PORT)},
    {host, port: Number(initial.CLOSECHAT_DEV_HTTP_PORT)}, undefined, listeners, true);
  for (const line of conflictLines(conflicts)) console.error(line);
  if (conflicts.some(issue => !issue.suggested)) throw Error('没有可用的试装端口');
  const overrides = {
    NODE_ENV: 'development', CLOSECHAT_HOST: host, CLOSECHAT_ADMIN_HOST: host,
    CLOSECHAT_DEV_HTTP_PORT: String(ports.chat), CLOSECHAT_DEV_ADMIN_PORT: String(ports.admin),
    CLOSECHAT_DB_LAYOUT: 'separate', CLOSECHAT_REDIS_URL: urls.CLOSECHAT_TEST_REDIS_URL,
    CLOSECHAT_REDIS_PREFIX: 'clct-test-' + randomUUID() + ':',
  };
  for (const [key, url] of Object.values(roles)) {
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
  writeFileSync(join(root, '.local/sentry.json'), '{"enabled":false}', {mode: 0o600});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:CLCT_|CLOSECHAT_|VITE_|NODE_ENV$|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  Object.assign(env, {NODE_ENV: 'development', CLOSECHAT_ROOT: root, CLOSECHAT_DEV_SERVE_BUILT: '1'});
  const node = join(program, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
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
  cli('db', 'plan');
  const {digest, plans} = JSON.parse(readFileSync(join(root, '.local/db-plan.json'), 'utf8'));
  const pending = new Set(Object.keys(roles));
  for (const plan of plans) {
    if (!pending.delete(plan.role) || plan.client !== 'mysql' || plan.blockers.length) throw Error('测试库计划异常');
    const db = new URL(urls[roles[plan.role][1]]);
    if (plan.name !== JSON.stringify([host, Number(db.port || 3306), db.pathname.slice(1)])) throw Error('计划目标超出测试范围');
  }
  if (pending.size || !/^[a-f0-9]{64}$/.test(digest)) throw Error('测试库计划不完整');
  if (plans.some(plan => plan.actions.length)) run('schema-cli.js', 'sync', '--digest=' + digest);
  cli('db', 'check');
  console.error('测试库结构检查通过，正在启动聊天和管理服务。');
  return {node, options, cli, root, entry: join(dist, 'cli.js'), chat: 'http://' + host + ':' + ports.chat,
    admin: 'http://' + host + ':' + ports.admin, path: initial.CLOSECHAT_ADMIN_PATH + '/'};
}

async function start(app, service, children, signal) {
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
      return;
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
      '\n\n聊天入口：\n  ' + app.chat + '/\n\n请在管理面板创建测试账号。输入 exit 停止两项服务并清理试装目录。');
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

async function shutdown(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { child.kill(); await closed; } finally { clearTimeout(timeout); }
}

export async function runInstalled({urls, defaults, provisionWsl, args}) {
  const {values, positionals} = parseArgs({args, allowPositionals:true, options:{
    smoke:{type:'boolean'}, 'reset-fixtures':{type:'boolean'}, 'dry-run':{type:'boolean'},
  }});
  if (positionals.length > 1 || (values['reset-fixtures'] && (urls || !values.smoke))) throw Error('请核对测试参数。');
  const archive = positionals[0] ? resolve(positionals[0]) : localArchive();
  if (!archive) throw Error('缺少本机发行包，请先运行 pnpm run package。');
  console.error('CloseChat 实例测试\n  ' + archive + '\n  MySQL  closechat_test / closechat_keys_test / closechat_audit_test\n  Redis  15');
  if (values['dry-run']) return;
  if (!values.smoke && (!process.stdin.isTTY || !process.stderr.isTTY)) throw Error('请在终端运行交互测试。');
  if (!urls) {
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
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    await verifyDownloads(archive, 'normal', prefix);
    controller.signal.throwIfAborted();
    if (!urls) await provisionWsl();
    const app = await prepare(prefix, urls ?? defaults);
    for (const service of ['chat', 'admin']) await start(app, service, children, controller.signal);
    const health = app.cli('health');
    if (health.services.length !== 2 || health.services.some((s, i) => !s.live || s.pid !== children[i].pid)) throw Error('服务身份不匹配');
    await bootstrap(app, values.smoke, controller.signal);
    if (!values.smoke) {
      for (const child of children) child.once('exit', cancel);
      await openCliShell({root:app.root, bin:join(prefix, 'bin'), env:app.options.env, signal:controller.signal});
    }
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    await Promise.all(children.map(shutdown));
    rmSync(base,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}
