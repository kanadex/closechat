/*
 * Development supervisor. Two processes, two ports: the chat listener serves the client,
 * the API and hot reload on one origin, and the administration listener does the same for
 * the console. Each process hosts its own Vite in development, so no extra listener exists
 * and no page address differs from production. --serve-built builds once and serves the
 * built trees instead.
 */
import { spawn, spawnSync } from 'node:child_process';
import { watch, existsSync, readdirSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostForUrl, localAdapters, primaryUrl, readListenerConfig, readRequiredEnv } from '../packages/api-server/src/listener.ts';
import { resolveEnvironment } from '../packages/api-server/src/config.ts';
import { SchemaReviewRequired } from '../packages/api-server/src/schema-reconcile.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const frontend = join(root, 'packages', 'frontend');
const knownFlags = new Set(['--serve-built', '--check', '--dry-run']);
const flags = process.argv.slice(2);
const unknownFlags = flags.filter(flag => !knownFlags.has(flag));
if (unknownFlags.length) {
  console.error('[dev] 未知参数：' + unknownFlags.join(' ') + '；可用参数：--serve-built --check --dry-run');
  process.exit(1);
}
const serveBuilt = flags.includes('--serve-built');
const checkOnly = flags.includes('--check');
const dryRun = flags.includes('--dry-run');

const environment = resolveEnvironment(root);
const chat = readListenerConfig('chat', true, environment);
const admin = readListenerConfig('admin', true, environment);
const adminPath = readRequiredEnv('CLOSECHAT_ADMIN_PATH', environment);
const services = [
  { name: 'chat', ...chat, path: '/', hostKey: 'CLOSECHAT_HOST', portKey: 'CLOSECHAT_DEV_HTTP_PORT', script: 'packages/api-server/src/server.ts', dirs: ['packages/plugin-loader', 'packages/api-server/src', 'packages/ws-server/src', 'packages/shared/src'] },
  { name: 'admin', ...admin, path: adminPath + '/', hostKey: 'CLOSECHAT_ADMIN_HOST', portKey: 'CLOSECHAT_DEV_ADMIN_PORT', script: 'packages/api-server/src/admin/admin-server.ts', dirs: ['packages/plugin-loader', 'packages/api-server/src', 'packages/shared/src'] },
];
const viteBin = join(frontend, 'node_modules', 'vite', 'bin', 'vite.js');
const children = new Map();
const watchers = [];
let stopping = false;

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/** A wildcard bind answers on loopback; a single-address bind answers only on that address. */
function probeHost(host) {
  if (host === '0.0.0.0' || host === '') return '127.0.0.1';
  if (host === '::') return '::1';
  return host;
}

function probeOne(address, port) {
  return new Promise((done) => {
    const socket = connect({ host: address, port });
    socket.setTimeout(800);
    socket.once('connect', () => { socket.destroy(); done('open'); });
    socket.once('timeout', () => { socket.destroy(); done('unknown'); });
    socket.once('error', (error) => {
      socket.destroy();
      done(error.code === 'ECONNREFUSED' ? 'closed' : 'unknown');
    });
  });
}

/**
 * Distinguishes a refused connection from a listener that exists but is too slow to answer.
 * Loopback is probed as well: a stack left over from a previous bind address still holds the
 * port, and calling that "closed" would hand the operator an EADDRINUSE on the next spawn.
 */
async function portStatus(host, port) {
  const bound = await probeOne(probeHost(host), port);
  if (bound !== 'closed' || probeHost(host) === '127.0.0.1') return bound;
  return probeOne('127.0.0.1', port);
}

async function serviceOn(entry) {
  try {
    const response = await fetch('http://' + hostForUrl(probeHost(entry.host)) + ':' + entry.port + '/health/live', { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    return (await response.json())?.data ?? null;
  } catch { return null; }
}

async function checkPort(entry) {
  const status = await portStatus(entry.host, entry.port);
  if (status === 'closed') return;
  const reason = status === 'open' ? '已被占用' : '无法确认是否空闲';
  throw new Error(entry.name + ' 端口 ' + entry.port + ' ' + reason + '；请检查现有服务');
}

function sourceSnapshot(dirs) {
  const rows = [String(statSync(join(root,'plugins/dist/index.json')).mtimeMs)];
  for (const dir of dirs.map(dir => join(root, dir))) {
    const walk = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name);
        if (entry.isDirectory()) { walk(path); continue; }
        if (!/\.(ts|tsx|json)$/.test(entry.name)) continue;
        const stat = statSync(path);
        rows.push(path + ':' + stat.mtimeMs + ':' + stat.size);
      }
    };
    walk(dir);
  }
  return rows.sort().join('|');
}

let ready = false;

/**
 * Supervises one process: a source change replaces it, an unexpected exit is retried a few
 * times and then parked so a half-written file never takes down the sibling service.
 */
function startService(entry) {
  let child;
  let restarting = false;
  let restartTimer = null;
  let failures = 0;
  let startedAt = 0;
  let snapshot = sourceSnapshot(entry.dirs);
  const launch = () => {
    startedAt = Date.now();
    child = spawn(process.execPath, [entry.script], {
      cwd: root,
      env: {
        ...process.env, NODE_ENV: 'development', CLOSECHAT_ADMIN_PATH: adminPath,
        [entry.hostKey]: entry.host, [entry.portKey]: String(entry.port),
        ...(serveBuilt ? { CLOSECHAT_DEV_SERVE_BUILT: '1' } : {}),
      },
      stdio: 'inherit',
    });
    children.set(entry.name, child);
    child.once('error', (error) => {
      if (stopping) return;
      console.error('[dev] ' + entry.name + ' 启动失败：' + error.message);
      retryLater();
    });
    child.once('exit', (code, signal) => {
      if (stopping || restarting) return;
      if (code === SchemaReviewRequired.exitCode) {
        console.error('[dev] ' + entry.name + ' 等待数据库结构审阅，已停止自动重试。完成同步后重新运行 pnpm run dev');
        // A failed hot reload must not take the other, healthy listener down.
        if (!ready) void stopAll(1);
        return;
      }
      console.error('[dev] ' + entry.name + ' 意外退出（' + (signal ?? code) + '）');
      retryLater();
    });
  };
  const retryLater = () => {
    if (stopping) return;
    if (Date.now() - startedAt > 10_000) failures = 0;
    failures += 1;
    if (failures > 3) {
      console.error('[dev] ' + entry.name + ' 连续启动失败；保存源码后自动重试');
      return;
    }
    const wait = [2000, 5000, 10_000][failures - 1] ?? 10_000;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!stopping) launch();
    }, wait);
  };
  const restart = () => {
    if (stopping || restarting) return;
    restarting = true;
    failures = 0;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    snapshot = sourceSnapshot(entry.dirs);
    const previous = child;
    const finish = () => {
      if (stopping) return;
      restarting = false;
      launch();
    };
    if (!previous || previous.exitCode !== null || previous.signalCode !== null) { finish(); return; }
    const timeout = setTimeout(() => { try { previous.kill('SIGKILL'); } catch { /* exit handler finishes */ } }, 4000);
    previous.once('exit', () => { clearTimeout(timeout); finish(); });
    previous.kill('SIGTERM');
  };
  const poll = setInterval(() => {
    if (stopping) return;
    if (sourceSnapshot(entry.dirs) === snapshot) return;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => { restartTimer = null; restart(); }, 160);
  }, 350);
  poll.unref?.();
  watchers.push(poll);
  launch();
}

async function waitForService(entry, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const child = children.get(entry.name);
    const status = await serviceOn(entry);
    if (child?.pid && children.get(entry.name) === child && status?.service === entry.name && status.pid === child.pid) return;
    await delay(200);
  }
  throw new Error(entry.name + ' 未在 ' + Math.round(timeoutMs / 1000) + ' 秒内监听 ' + entry.port);
}

async function stopAll(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const poll of watchers) clearInterval(poll);
  await Promise.all([...children.values()].map(child => new Promise(resolve => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resolve();
    const deadline = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 4000);
    child.once('exit', () => { clearTimeout(deadline); resolve(); });
    child.kill('SIGTERM');
  })));
  process.exit(exitCode);
}

function build() {
  const sources = [join(frontend, 'src'), join(root, 'packages', 'shared', 'src')];
  const newest = (dir, latest = 0) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) latest = newest(path, latest);
      else if (/\.(ts|tsx|css|html)$/.test(item.name)) latest = Math.max(latest, statSync(path).mtimeMs);
    }
    return latest;
  };
  const stale = (output) => !existsSync(output) || Math.max(...sources.map(dir => newest(dir))) > statSync(output).mtimeMs;
  const chat = stale(join(frontend, 'dist', 'index.html'));
  const admin = stale(join(frontend, 'dist-admin', 'admin.html'));
  if (!chat && !admin) {
    console.log('[dev] 产物已是最新');
    return;
  }
  for (const [label, args] of [
    [chat ? '聊天' : '', ['build']],
    [admin ? '管理端' : '', ['build', '--config', 'vite.admin.config.ts']],
  ]) {
    if (!label) continue;
    const result = spawnSync(process.execPath, [viteBin, ...args], { cwd: frontend, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(label + '构建失败，退出码 ' + result.status);
  }
}

/**
 * 地址只在这里打印：端口检查与正式启动都给同一行，避免"打印的地址"和"真正监听的地址"各自演化。
 */
function printPlan(started) {
  for (const entry of services) {
    const url = primaryUrl(entry.host, entry.port, entry.path, localAdapters()) || '没有可访问地址';
    if (entry.name === 'chat' && ['127.0.0.1','0.0.0.0','::','::1'].includes(entry.host)) {
      console.log('[dev] 聊天 http://localhost:' + entry.port + '/');
      console.log('[dev] 聊天 IP ' + url);
    } else {
      console.log('[dev] ' + (entry.name === 'chat' ? '聊天' : '管理') + ' ' + url);
    }
  }
  console.log('[dev] ' + (started ? '就绪' : dryRun ? '启动预览' : '端口检查通过') + ' · 令牌 .local/admin-bootstrap.txt');
}

async function main() {
  if (chat.port === admin.port) throw new Error('聊天和管理端口必须不同');
  if (!dryRun) for (const entry of services) await checkPort(entry);
  if (checkOnly || dryRun) {
    if (serveBuilt && !dryRun) build();
    printPlan(false);
    return;
  }
  function compilePlugins() {
    const task=spawnSync(process.execPath,[join(root,'scripts/build/plugins.mjs')],{cwd:root,stdio:'inherit'});
    if (task.status!==0) throw Error('插件构建失败');
  }
  compilePlugins();
  const packs = spawnSync(process.execPath,[join(root,'scripts/build/stickers.mjs')],{cwd:root,stdio:'inherit'});
  if (packs.status !== 0) throw Error('贴纸包构建失败');
  let pending;
  const watcher=watch(join(root,'plugins'),{recursive:true},(_,file)=>{
    if(!file || !/^(builtin|sdk)[\\/]/.test(file) || /[\\/](dist|node_modules)[\\/]/.test(file))return;
    clearTimeout(pending);
    pending=setTimeout(()=>{
      try { compilePlugins(); }
      catch { console.error('[dev] 插件构建失败，修正后保存源码重试'); }
    },250);
  });
  watcher.unref();
  if (serveBuilt) build();
  for (const entry of services) startService(entry);
  await Promise.all(services.map(entry => waitForService(entry, 60_000)));
  ready = true;
  printPlan(true);
}

process.once('SIGINT', () => { void stopAll(0); });
process.once('SIGTERM', () => { void stopAll(0); });

main().catch(async (error) => {
  console.error('[dev] ' + (error instanceof Error ? error.message : '启动失败'));
  await stopAll(1);
});
