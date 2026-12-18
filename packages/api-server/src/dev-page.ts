/*
 * Development page host. In development the API process also serves the client, so the
 * browser uses one origin and one port in every environment and hot reload rides on the
 * same HTTP server as /api and /ws. Vite is resolved from the frontend workspace package
 * only on this path; a production build never imports it.
 */
import { isPluginPage } from '@closechat/shared/endpoints';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export type ConnectNext = (error?: unknown) => void;

export interface DevPage {
  handler(request: IncomingMessage, response: ServerResponse, next: ConnectNext): void;
  close(): Promise<void>;
}

interface ViteDevServer {
  middlewares: (request: IncomingMessage, response: ServerResponse, next: ConnectNext) => void;
  close(): Promise<void>;
}

export interface DevPageOptions {
  workspaceRoot: string;
  frontendRoot: string;
  /** Entry HTML served for every HTML request; the client router owns the rest. */
  entry: string;
  mount?: string;
  server: Server;
  configFile: string;
  /** Public port of the listener that hosts the page; the hot reload client dials it. */
  port: number;
}

function resolveViteEntry(frontendRoot: string): string {
  // Vite is ESM-only, so the entry is resolved through its package manifest and imported
  // by URL; requiring it would land on the compatibility stub.
  const requireFromFrontend = createRequire(join(frontendRoot, 'package.json'));
  try {
    return join(dirname(requireFromFrontend.resolve('vite/package.json')), 'dist', 'node', 'index.js');
  } catch {
    const fallback = join(frontendRoot, 'node_modules', 'vite', 'dist', 'node', 'index.js');
    if (!existsSync(fallback)) throw new Error('找不到 Vite 运行时：请先在 packages/frontend 安装依赖');
    return fallback;
  }
}

export function devRequestUrl(request: Pick<IncomingMessage, 'url' | 'method' | 'headers'>, options: Pick<DevPageOptions, 'entry' | 'mount'>): string {
  const url = request.url ?? '/';
  const path = url.split('?', 1)[0] ?? '/';
  const destination = request.headers['sec-fetch-dest'];
  if (request.method !== 'GET' && request.method !== 'HEAD') return url;
  if (destination && !['document', 'iframe', 'frame'].includes(String(destination))) return url;
  if (path.startsWith('/@') || path.startsWith('/node_modules/') || path.startsWith('/src/')) return url;
  if (path.split('/').at(-1)?.includes('.') &&
      (!request.headers.accept?.includes('text/html') || !isPluginPage(path, options.mount))) return url;
  return '/' + options.entry;
}

export async function startDevPage(options: DevPageOptions): Promise<DevPage> {
  const viteModule = await import(pathToFileURL(resolveViteEntry(options.frontendRoot)).href) as {
    createServer(config: Record<string, unknown>): Promise<ViteDevServer>;
  };
  const vite = await viteModule.createServer({
    configFile: options.configFile,
    root: options.frontendRoot,
    mode: 'development',
    // The client is served by this process, so Vite must not run its own listener and must
    // attach its hot reload socket to the server that already exists. Multi-page mode serves
    // the entry document named by our own rewrite instead of guessing a fallback.
    appType: 'mpa',
    server: {
      middlewareMode: true,
      // The listener is bound to whatever interface the operator chose; Vite's host gate
      // would otherwise answer LAN requests differently from localhost ones.
      allowedHosts: true,
      hmr: { server: options.server, clientPort: options.port },
      fs: { allow: [options.workspaceRoot] },
    },
  });

  const handler = (request: IncomingMessage, response: ServerResponse, next: ConnectNext): void => {
    request.url = devRequestUrl(request, options);
    try {
      vite.middlewares(request, response, next);
    } catch (error) {
      next(error);
    }
  };

  return { handler, close: () => vite.close() };
}
