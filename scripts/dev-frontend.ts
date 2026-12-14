/*
 * Frontend-only development: Vite serves the chat client on 127.0.0.1 and proxies /api and the
 * WebSocket path to an existing CloseChat server, so UI changes need no local MySQL or Redis.
 * Backend changes still need `pnpm run dev`.
 *
 *   pnpm run dev:frontend -- --target=http://192.168.1.185:17880
 *
 * The proxy presents the target's origin (and Host) so the target's same-origin checks pass, and
 * strips the Secure flag from Set-Cookie so the refresh cookie is kept on the local http origin.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateIngressPaths } from '../packages/shared/src/endpoints.ts';

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const frontendRoot = join(workspaceRoot, 'packages', 'frontend');

export interface DevFrontendOptions {
  /** Target origin without trailing slash, e.g. http://192.168.1.185:17880 */
  target: string;
  /** Origin presented to the target in the Origin/Referer headers. */
  origin: string;
  /** Local Vite listener port. */
  port: number;
  wsPath: string;
  /** Accept a self-signed certificate on an https target. */
  insecure: boolean;
}

export interface ProxyRequestLike {
  setHeader(name: string, value: string): void;
}

export interface ProxyResponseLike {
  headers: Record<string, string | string[] | undefined>;
}

export interface ProxyEventSource {
  on(event: 'proxyReq' | 'proxyReqWs', listener: (request: ProxyRequestLike) => void): void;
  on(event: 'proxyRes', listener: (response: ProxyResponseLike) => void): void;
}

export function parseDevFrontendArgs(argv: string[]): DevFrontendOptions {
  const values: { target?: string; origin?: string; port?: string; wsPath?: string } = {};
  let insecure = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? '';
    // pnpm forwards the `--` separator itself, so `pnpm run dev:frontend -- --target=...` arrives with it.
    if (arg === '--') continue;
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error('未知参数：' + arg);
    const name = match[1]!;
    if (name === 'insecure') { insecure = true; continue; }
    if (name !== 'target' && name !== 'origin' && name !== 'port' && name !== 'ws-path') throw new Error('未知参数：--' + name);
    const attached = match[2];
    const value = attached ?? argv[++index];
    if (value === undefined || value.startsWith('--')) throw new Error('缺少参数值：--' + name);
    if (name === 'target') values.target = value;
    else if (name === 'origin') values.origin = value;
    else if (name === 'port') values.port = value;
    else values.wsPath = value;
  }
  if (!values.target) {
    throw new Error('缺少 --target=<已有服务器地址>，例如 --target=http://192.168.1.185:17880');
  }
  let target: URL;
  try { target = new URL(values.target); } catch { throw new Error('目标地址不是合法 URL：' + values.target); }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('目标地址只接受 http:// 或 https://');
  if (target.username || target.password) throw new Error('目标地址不能包含凭据');
  if (target.pathname !== '/' || target.search || target.hash) throw new Error('目标地址只写到 origin，不能带路径、查询或片段');
  const port = values.port === undefined ? 17880 : Number(values.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1–65535：' + String(values.port));
  const wsPath = values.wsPath ?? '/ws';
  try { validateIngressPaths(wsPath, '/admin'); } catch {
    throw new Error('WS 路径不合法或与 /api、/admin 等保留路径重叠：' + wsPath);
  }
  let origin = target.origin;
  if (values.origin !== undefined) {
    let parsed: URL;
    try { parsed = new URL(values.origin); } catch { throw new Error('--origin 不是合法来源：' + values.origin); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== values.origin) {
      throw new Error('--origin 必须是规范来源（无路径与尾斜杠）：' + values.origin);
    }
    origin = values.origin;
  }
  return { target: target.origin, origin, port, wsPath, insecure };
}

function resolveViteEntry(): string {
  const requireFromFrontend = createRequire(join(frontendRoot, 'package.json'));
  try {
    return join(dirname(requireFromFrontend.resolve('vite/package.json')), 'dist', 'node', 'index.js');
  } catch {
    const fallback = join(frontendRoot, 'node_modules', 'vite', 'dist', 'node', 'index.js');
    if (!existsSync(fallback)) throw new Error('找不到 Vite 运行时：请先在 packages/frontend 安装依赖');
    return fallback;
  }
}

export function proxyOptions(options: DevFrontendOptions, ws: boolean) {
  const targetHost = new URL(options.target).host;
  return {
    target: options.target,
    ws,
    changeOrigin: true,
    secure: !options.insecure,
    configure(proxy: ProxyEventSource): void {
      // The target checks the request Origin against its own listener or public origin; the
      // browser's origin is this local proxy, so present the target origin instead.
      const present = (request: ProxyRequestLike): void => {
        request.setHeader('host', targetHost);
        request.setHeader('origin', options.origin);
        request.setHeader('referer', options.origin + '/');
      };
      proxy.on('proxyReq', present);
      proxy.on('proxyReqWs', present);
      proxy.on('proxyRes', response => {
        // Over plain http on loopback a Secure refresh cookie would not be stored; the proxy
        // only listens on 127.0.0.1, so drop the flag locally.
        const cookies = response.headers['set-cookie'];
        if (cookies === undefined) return;
        const list = Array.isArray(cookies) ? cookies : [cookies];
        response.headers['set-cookie'] = list.map(cookie => cookie.replace(/;\s*Secure(?=;|$)/gi, ''));
      });
    },
  };
}

async function main(): Promise<void> {
  const options = parseDevFrontendArgs(process.argv.slice(2));
  const viteModule = await import(pathToFileURL(resolveViteEntry()).href) as {
    createServer(config: Record<string, unknown>): Promise<{ listen(): Promise<void> }>;
  };
  process.env.VITE_CLOSECHAT_WS_PATH = options.wsPath;
  const server = await viteModule.createServer({
    configFile: join(frontendRoot, 'vite.config.ts'),
    root: frontendRoot,
    mode: 'development',
    server: {
      host: '127.0.0.1',
      port: options.port,
      strictPort: true,
      allowedHosts: true,
      fs: { allow: [workspaceRoot] },
      proxy: {
        '/api': proxyOptions(options, false),
        [options.wsPath]: proxyOptions(options, true),
      },
    },
  });
  await server.listen();
  console.log('[dev:frontend] 页面 http://127.0.0.1:' + options.port + '/');
  console.log('[dev:frontend] /api 与 ' + options.wsPath + ' → ' + options.target + '（Origin 改写为 ' + options.origin + '）');
  console.log('[dev:frontend] 仅用于前端改动；目标服务器上的账号与消息是真实数据');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error('[dev:frontend] ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
