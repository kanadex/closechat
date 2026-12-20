/*
 * HTTP routes declared by server plugins are mounted under the versioned plugin
 * namespace. The handler resolves the authenticated caller if present, delegates
 * policy and quota checks to the plugin host and maps stable error codes only.
 */
import type Koa from 'koa';
import { EP } from '@closechat/shared/endpoints';
import type { AccessClaims } from '../session.ts';
import type { RateLimitDecision } from '../rate-limit.ts';
import type { PluginHost } from './host.ts';
import { log } from '../log.ts';

const pluginIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const routePattern = /^[a-z0-9][a-z0-9_-]{0,39}(?:\/[a-z0-9][a-z0-9_-]{0,39}){0,3}$/;

/** Splits a versioned plugin route path without decoding; only plain segments are accepted. */
export function parsePluginRoutePath(path: string): { pluginId: string; routePath: string } | null {
  if (!path.startsWith(EP.pluginRoutes + '/')) return null;
  const rest = path.slice(EP.pluginRoutes.length + 1);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const pluginId = rest.slice(0, slash);
  const routePath = rest.slice(slash + 1);
  if (!pluginIdPattern.test(pluginId) || !routePattern.test(routePath)) return null;
  return { pluginId, routePath };
}

export type PluginRouteLimit = (address: string, subject: string) => Promise<RateLimitDecision | boolean>;

const errorStatus: Record<string, number> = {
  auth_required: 401, plugin_disabled: 403, plugin_invalid: 400, plugin_input: 400, plugin_response: 500,
  plugin_execution: 500, plugin_host_limit: 429, plugin_limit: 409, plugin_network: 502,
  plugin_rpc_denied: 403, plugin_rpc_unavailable: 409, plugin_rpc_depth: 429,
  plugin_storage_missing: 409, plugin_storage: 500, plugin_duplicate: 409, plugin_pending: 503,
  plugin_suspended: 503, rate_limited: 429,
};

export async function handlePluginRoute(host: PluginHost, ctx: Koa.Context, claims: AccessClaims | null,
  limit: PluginRouteLimit): Promise<boolean> {
  const parsed = parsePluginRoutePath(ctx.path);
  if (!parsed) return false;
  const write = (status: number, code: string) => {
    ctx.status = status;
    ctx.type = 'application/json; charset=utf-8';
    ctx.body = { code, message: 'Request denied', data: null, request_id: ctx.state.requestId };
  };
  if (!host.ready) { write(503, 'plugin_pending'); return true; }
  let retryAfter: number | undefined;
  try {
    let query: unknown = {};
    if (ctx.querystring.length > 0) {
      if (ctx.querystring.length > 2048) { write(400, 'plugin_input'); return true; }
      query = JSON.parse(JSON.stringify(ctx.query ?? {}));
    }
    const body = ctx.method === 'GET' || ctx.method === 'HEAD' ? undefined : ctx.request.body;
    const result = await host.serveRoute(parsed.pluginId, ctx.method, parsed.routePath, { query, body },
      claims ? { account: claims.sub, device: claims.deviceId } : null,
      async subject => {
        const decision = await limit(ctx.request.ip, subject);
        if (decision === true) return true;
        if (decision === false) { retryAfter = 60; return false; }
        if (!decision.allowed) { retryAfter = decision.retryAfterSeconds; return false; }
        return true;
      });
    if (!result) { write(404, 'not_found'); return true; }
    ctx.status = result.status;
    if (result.status === 204) { ctx.body = null; return true; }
    if (result.contentType === 'text/plain') {
      ctx.type = 'text/plain; charset=utf-8';
      ctx.body = result.body;
    } else {
      ctx.type = 'application/json; charset=utf-8';
      ctx.body = result.body;
    }
    return true;
  } catch (error) {
    const code = error instanceof Error ? error.message : 'plugin_error';
    const status = errorStatus[code];
    if (status) {
      if (code === 'rate_limited' && retryAfter !== undefined) ctx.set('retry-after', String(retryAfter));
      write(status, code);
    } else {
      log('plugins', '插件 HTTP 路由失败', { plugin: parsed.pluginId, code: 'plugin_error' });
      write(500, 'plugin_error');
    }
    return true;
  }
}
