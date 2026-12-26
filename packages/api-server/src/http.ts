/*
 * Serves the versioned public registration contract without proxy-derived identity.
 * Redis admission precedes Argon2 work and fails closed when Redis is unavailable.
 */
import Koa from 'koa';
import { bodyParser } from '@koa/bodyparser';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { API_BASE_PATH, API_NAMESPACE, DEFAULT_ADMIN_PATH, DEFAULT_WS_PATH, EP, isPluginPage, pathWithin, validateIngressPaths } from '@closechat/shared/endpoints';
import { registrationSchema } from '@closechat/shared/profile';
import type { RegistrationInput } from '@closechat/shared/profile';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import send from 'koa-send';
import { registerAccount } from './registration.ts';
import { refreshMaxAgeSeconds, type ChatSessions } from './session.ts';
import type { SessionPorts } from './session.ts';
import type { AccessClaims } from './session.ts';
import { HandshakeFailure } from './handshake.ts';
import type { DeviceHandshake } from './handshake.ts';
import type { AdmissionLimiter } from './rate-limit.ts';
import type { DevPage } from './dev-page.ts';
import {loginAddress,deviceLabel,type LoginProxies} from './devices.ts';
import { log } from './log.ts';

export interface ChatApiDependencies {
  diagnostics?: import('./sentry.ts').ServiceDiagnostics;
  pool: Pick<Pool, 'getConnection'>;
  registrationLimiter: Pick<AdmissionLimiter, 'registration'>;
  deviceChange?:(account:string)=>Promise<void>;
  loginLimit?:(address:string,name:string)=>Promise<{allowed:boolean}>;
  sessions?: ChatSessions;
  sessionPorts?: SessionPorts;
  verifyCredentials?: (username: unknown, password: unknown) => Promise<{ accountId: string; username: string } | null>;
  ensureDevice?: (accountId: string, deviceId: string, label: string) => Promise<boolean>;
  handshake?: DeviceHandshake;
  authenticate?: (ctx: Koa.Context) => AccessClaims | null | Promise<AccessClaims | null>;
  profileRead?: (ctx: Koa.Context, viewer: AccessClaims | null, username: string) => Promise<void>;
  social?: (ctx: Koa.Context, claims: AccessClaims) => Promise<boolean>;
  pluginRoute?: (ctx: Koa.Context, claims: AccessClaims | null) => Promise<boolean>;
  media?: (ctx: Koa.Context, claims: AccessClaims, path: string) => Promise<boolean>;
  stickers?: (ctx: Koa.Context, claims: AccessClaims, path: string) => Promise<boolean>;
  adminPath?: string;
  wsPath?: string;
  webRoot?: string;
  /** Development only: serves the client on this listener so one port covers page, API and HMR. */
  devPage?: () => DevPage | undefined;
  /** When true the refresh cookie is marked Secure; development runs on plain loopback HTTP. */
  secureCookies?: boolean;
  loginProxies?:LoginProxies;
}

const refreshCookieName = 'closechat_refresh';
const refreshCookiePath = '/api/v1/auth';

/** The refresh cookie holds the session id and its single-use token; page script never sees it. */
function refreshCookie(value: string, maxAge: number, secure: boolean): string {
  const parts = [refreshCookieName + '=' + encodeURIComponent(value), 'Path=' + refreshCookiePath, 'HttpOnly', 'SameSite=Strict', 'Max-Age=' + maxAge];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function readRefreshCookie(header: string | undefined): { sessionId: string; token: string } | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== refreshCookieName) continue;
    const value = decodeURIComponent(part.slice(index + 1).trim());
    const dot = value.indexOf('.');
    if (dot <= 0) return null;
    return { sessionId: value.slice(0, dot), token: value.slice(dot + 1) };
  }
  return null;
}

function writeError(ctx: Koa.Context, status: number, code: string, message: string, data: unknown = null): void {
  ctx.status = status;
  ctx.body = { code, message, data, request_id: ctx.state.requestId };
}

export function createChatApi(dependencies: ChatApiDependencies): Koa {
  const { pool, registrationLimiter, wsPath = DEFAULT_WS_PATH, adminPath = DEFAULT_ADMIN_PATH, webRoot } = dependencies;
  validateIngressPaths(wsPath, adminPath);
  let activeRegistrations = 0;
  const app = new Koa();
  app.proxy = false;
  if (dependencies.diagnostics) app.use(dependencies.diagnostics.middleware);
  app.use(async (ctx, next) => {
    ctx.state.requestId = randomUUID();
    ctx.set('x-request-id', ctx.state.requestId);
    ctx.set('cache-control', 'no-store');
    try {
      await next();
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 400) {
        writeError(ctx, 400, 'invalid_request', 'Request body is invalid');
        return;
      }
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
        writeError(ctx, 404, 'not_found', 'Not found');
        return;
      }
      if (error && typeof error === 'object' && 'status' in error && error.status === 413) {
        writeError(ctx, 413, 'body_too_large', 'Request body is too large');
        return;
      }
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unhandled';
      dependencies.diagnostics?.reporter.fault('http',error);
      log('http', '请求失败', { request: String(ctx.state.requestId), code });
      writeError(ctx, 503, 'service_unavailable', 'The service is temporarily unavailable');
    }
  });
  const parseJson = bodyParser({ enableTypes: ['json'], jsonLimit: '16kb', jsonStrict: true, encoding: 'utf-8' });
  const parseProfileJson = bodyParser({ enableTypes: ['json'], jsonLimit: '700kb', jsonStrict: true, encoding: 'utf-8' });
  app.use(async (ctx) => {
    if (ctx.method === 'GET' && ctx.path === '/health/live') {
      ctx.body = { code: 0, message: 'ok', data: { status: 'live', service: 'chat', pid: process.pid } };
      return;
    }
    const path = requestPath(ctx.req.url);
    if (path === null) {
      writeError(ctx, 400, 'invalid_path', 'Invalid request path');
      return;
    }
    if (path === wsPath) {
      ctx.set('upgrade', 'websocket');
      writeError(ctx, 426, 'upgrade_required', 'WebSocket upgrade required');
      return;
    }
    if (pathWithin(path, adminPath) || pathWithin(path, DEFAULT_ADMIN_PATH) || pathWithin(path, wsPath)) {
      writeError(ctx, 404, 'not_found', 'Not found');
      return;
    }
    if (!pathWithin(path, API_NAMESPACE) && (ctx.method === 'GET' || ctx.method === 'HEAD')) {
      const devPage = dependencies.devPage?.();
      if (devPage) {
        // Vite owns every non-API path in development: modules, assets and the entry document.
        ctx.respond = false;
        const handled = await new Promise<boolean>((done) => {
          let settled = false;
          const finish = (value: boolean) => { if (!settled) { settled = true; done(value); } };
          ctx.res.once('finish', () => finish(true));
          ctx.res.once('close', () => finish(true));
          devPage.handler(ctx.req, ctx.res, () => finish(false));
        });
        if (handled) return;
        ctx.respond = true;
      } else if (webRoot) {
        if (path === '/' || pathWithin(path, '/assets')) {
          if (await send(ctx, path === '/' ? 'index.html' : path.slice(1), { root: webRoot })) return;
        } else if ((!path.split('/').at(-1)?.includes('.') || isPluginPage(path)) && ctx.get('accept').includes('text/html')) {
          if (await send(ctx, 'index.html', { root: webRoot })) return;
        }
      }
    }
    if ((pathWithin(path, EP.media.root) && dependencies.media) || (pathWithin(path, EP.stickers.root) && dependencies.stickers)) {
      const claims = await dependencies.authenticate?.(ctx);
      if (!claims) { writeError(ctx, 401, 'auth_required', 'Authentication required'); return; }
      if (pathWithin(path, EP.media.root) && dependencies.media && await dependencies.media(ctx, claims, path)) return;
      if (pathWithin(path, EP.stickers.root) && dependencies.stickers && await dependencies.stickers(ctx, claims, path)) return;
      writeError(ctx, 404, 'not_found', 'Not found');
      return;
    }
    if (ctx.method === 'POST' || (ctx.method === 'PATCH' && path === EP.profile.self)
      || (ctx.method === 'PUT' && path === EP.messageSettings)
      || (pathWithin(path, EP.pluginRoutes) && (ctx.method === 'PATCH' || ctx.method === 'PUT'))) {
      const requestBytes = Number(ctx.get('content-length') || 0);
      if (path === EP.auth.register && requestBytes > 16 * 1024) {
        writeError(ctx, 413, 'body_too_large', 'Registration body is too large');
        return;
      }
      if (!ctx.is('application/json') || (ctx.get('content-encoding') && ctx.get('content-encoding') !== 'identity')) {
        writeError(ctx, 415, 'unsupported_media_type', 'Expected uncompressed application/json');
        return;
      }
      const parseBody = ctx.method === 'PATCH' ? parseProfileJson : parseJson;
      await parseBody(ctx, async () => {});
    }
    if (pathWithin(path, EP.pluginRoutes) && dependencies.pluginRoute) {
      const claims = (await dependencies.authenticate?.(ctx)) ?? null;
      if (await dependencies.pluginRoute(ctx, claims)) return;
      writeError(ctx, 404, 'not_found', 'Not found');
      return;
    }
    if (path === EP.auth.handshake && ctx.method === 'GET' && dependencies.handshake) {
      ctx.body = { code: 0, message: 'ok', data: {
        fingerprint: dependencies.handshake.fingerprintHex(),
        public_key: dependencies.handshake.publicKeyDer(),
      } };
      return;
    }
    if (path.startsWith(EP.auth.handshake + '/') && ctx.method === 'POST' && dependencies.handshake && dependencies.authenticate) {
      const claims = await dependencies.authenticate(ctx);
      if (!claims) {
        writeError(ctx, 401, 'auth_required', 'Authentication required');
        return;
      }
      await handleHandshake(ctx, dependencies, claims);
      return;
    }
    if (ctx.method === 'GET' && path.startsWith(EP.profile.names + '/') && dependencies.profileRead) {
      const claims = await dependencies.authenticate?.(ctx);
      if (!claims && ctx.get('authorization')) {
        writeError(ctx, 401, 'auth_required', 'Authentication required');
        return;
      }
      await dependencies.profileRead(ctx, claims ?? null, path.slice(EP.profile.names.length + 1));
      return;
    }
    if ((pathWithin(path, API_BASE_PATH + '/friends') || pathWithin(path, API_BASE_PATH + '/conversations')
      || path === EP.profile.self || pathWithin(path, API_BASE_PATH + '/profiles')
      || path === EP.auth.devices || path === EP.plugins || path === EP.search || path === EP.messageTrash || path === EP.messageSettings) && dependencies.social && dependencies.authenticate) {
      const claims = await dependencies.authenticate(ctx);
      if (!claims) {
        writeError(ctx, 401, 'auth_required', 'Authentication required');
        return;
      }
      if (await dependencies.social(ctx, claims)) return;
    }
    if (ctx.method === 'POST' && path === EP.auth.login && dependencies.sessions && dependencies.verifyCredentials) {
      await handleLogin(ctx, dependencies);
      return;
    }
    if (ctx.method === 'POST' && path === EP.auth.refresh && dependencies.sessions && dependencies.sessionPorts) {
      await handleRefresh(ctx, dependencies);
      return;
    }
    if (ctx.method === 'POST' && path === EP.auth.logout && dependencies.sessions && dependencies.sessionPorts && dependencies.authenticate) {
      const claims = await dependencies.authenticate(ctx);
      if (!claims) { writeError(ctx, 401, 'auth_required', 'Authentication required'); return; }
      await dependencies.sessionPorts.revokeSession(claims.sessionId, Date.now());
      await dependencies.deviceChange?.(claims.sub);
      ctx.set('set-cookie', refreshCookie('', 0, dependencies.secureCookies ?? false));
      ctx.body = { code: 0, message: 'Signed out', data: null };
      return;
    }
    if (ctx.method !== 'POST' || path !== EP.auth.register || ctx.path !== path) {
      writeError(ctx, 404, 'not_found', 'Not found');
      return;
    }
    const parsed = registrationSchema.safeParse(ctx.request.body);
    if (!parsed.success) {
      const fields: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? 'form');
        fields[field] ??= issue.message;
      }
      writeError(ctx, 400, 'invalid_registration', 'Review the registration fields', { fields });
      return;
    }
    if (activeRegistrations >= 4) {
      ctx.set('retry-after', '1');
      writeError(ctx, 503, 'registration_busy', 'Registration is temporarily busy');
      return;
    }
    activeRegistrations++;
    try {
      await register(ctx, parsed.data);
    } finally {
      activeRegistrations--;
    }
  });
  return app;

  async function register(ctx: Koa.Context, candidate: RegistrationInput): Promise<void> {
    let admission;
    try {
      admission = await registrationLimiter.registration(ctx.request.ip, candidate.invitationCode);
    } catch {
      writeError(ctx, 503, 'admission_unavailable', 'Registration is temporarily unavailable');
      return;
    }
    if (!admission.allowed) {
      ctx.set('retry-after', String(admission.retryAfterSeconds));
      writeError(ctx, 429, 'rate_limited', 'Try again later');
      return;
    }
    const result = await registerAccount(pool, candidate);
    if (!result.ok) {
      if (result.code === 'invalid_invitation') {
        writeError(ctx, 400, result.code, 'Invitation is invalid or unavailable', { fields: { invitationCode: result.code } });
      } else if (result.code === 'username_unavailable') {
        writeError(ctx, 409, result.code, 'Username is unavailable');
      } else if (result.code === 'invalid_registration') {
        writeError(ctx, 400, result.code, 'Review the registration fields');
      } else {
        writeError(ctx, 503, result.code, 'Registration could not be completed');
      }
      return;
    }
    ctx.status = 201;
    ctx.body = { code: 0, message: 'Registration completed', data: { accountId: result.accountId, username: result.username } };
  }
}

interface LoginBody { username?: unknown; password?: unknown; device_id?: unknown; device?:unknown }

async function handleLogin(ctx: Koa.Context, dependencies: ChatApiDependencies): Promise<void> {
  const body = ctx.request.body as LoginBody | undefined;
  // A malformed payload is not a credential failure. Both used to answer with the same body,
  // which left the caller unable to tell "wrong password" from "field missing".
  if (!body || typeof body.username !== 'string' || typeof body.password !== 'string' || typeof body.device_id !== 'string') {
    const missing = (['username', 'password', 'device_id'] as const)
      .filter(key => typeof body?.[key] !== 'string' || (body?.[key] as string).length === 0);
    ctx.status = 400;
    ctx.body = { code: 'invalid_login_request', message: 'Sign-in request is missing fields', data: { missing }, request_id: ctx.state.requestId };
    return;
  }
  const address=loginAddress(ctx.req.socket.remoteAddress??'',ctx.req.headers,dependencies.loginProxies);
  if(!address){writeError(ctx,400,'invalid_login_request','Invalid client address');return;}
  if(dependencies.loginLimit&&!(await dependencies.loginLimit(address,body.username)).allowed){
    writeError(ctx,429,'rate_limited','Try later');return;
  }
  const label=deviceLabel(ctx.get('user-agent'),body.device);
  let identity = null;
  try {
    identity = await dependencies.verifyCredentials!(body.username, body.password);
  } catch {
    ctx.status = 503;
    ctx.body = { code: 'login_unavailable', message: 'Sign-in is temporarily unavailable', data: null, request_id: ctx.state.requestId };
    return;
  }
  // Unknown accounts and wrong passwords stay indistinguishable. Device binding happens only
  // after credentials verify, so its failures must not be reported as a wrong password.
  if (!identity) {
    ctx.status = 401;
    ctx.body = { code: 'invalid_credentials', message: 'Sign-in was rejected', data: null, request_id: ctx.state.requestId };
    return;
  }
  let bound = false;
  try {
    bound = await dependencies.ensureDevice!(identity.accountId, body.device_id, label);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'device_limit_reached') {
      ctx.status = 409;
      ctx.body = { code: 'device_limit_reached', message: 'Device limit reached', data: null, request_id: ctx.state.requestId };
      return;
    }
    ctx.status = 503;
    ctx.body = { code: 'login_unavailable', message: 'Sign-in is temporarily unavailable', data: null, request_id: ctx.state.requestId };
    return;
  }
  if (!bound) {
    ctx.status = 409;
    ctx.body = { code: 'device_unavailable', message: 'Device binding was rejected', data: null, request_id: ctx.state.requestId };
    return;
  }
  const started = await dependencies.sessions!.start(dependencies.sessionPorts!, identity.accountId, body.device_id, Date.now(), {label,loginIp:address});
  await dependencies.deviceChange?.(identity.accountId);
  ctx.set('set-cookie', refreshCookie(started.sessionId + '.' + started.refreshToken, refreshMaxAgeSeconds, dependencies.secureCookies ?? false));
  ctx.status = 200;
  ctx.body = {
    code: 0, message: 'Signed in',
    data: {
      account_id: identity.accountId, username: identity.username, device_id: body.device_id,
      access_token: started.accessToken, access_expires_at: started.accessExpiresAt, session_id: started.sessionId,
    },
  };
}

async function handleRefresh(ctx: Koa.Context, dependencies: ChatApiDependencies): Promise<void> {
  const cookie = readRefreshCookie(ctx.get('cookie'));
  const body = ctx.request.body as { session_id?: unknown; refresh_token?: unknown } | undefined;
  const sessionId = cookie?.sessionId ?? (typeof body?.session_id === 'string' ? body.session_id : '');
  const token = cookie?.token ?? (typeof body?.refresh_token === 'string' ? body.refresh_token : '');
  if (!sessionId || !token) {
    ctx.status = 400;
    ctx.body = { code: 'invalid_refresh', message: 'Refresh was rejected', data: null, request_id: ctx.state.requestId };
    return;
  }
  const next = await dependencies.sessions!.refresh(dependencies.sessionPorts!, sessionId, token);
  if (!next) {
    // A delayed failure must not delete a newer login's HttpOnly cookie.
    ctx.status = 401;
    ctx.body = { code: 'invalid_refresh', message: 'Refresh was rejected', data: null, request_id: ctx.state.requestId };
    return;
  }
  ctx.set('set-cookie', refreshCookie(next.sessionId + '.' + next.refreshToken, refreshMaxAgeSeconds, dependencies.secureCookies ?? false));
  ctx.status = 200;
  ctx.body = {
    code: 0, message: 'Session refreshed',
    data: {
      account_id: next.accountId, username: next.username, device_id: next.deviceId, session_id: next.sessionId,
      access_token: next.accessToken, access_expires_at: next.accessExpiresAt,
    },
  };
}

async function handleHandshake(ctx: Koa.Context, dependencies: ChatApiDependencies, claims: AccessClaims): Promise<void> {
  const body = (ctx.request.body ?? {}) as Record<string, unknown>;
  const base = EP.auth.handshake;
  try {
    if (ctx.path === base + '/start') {
      if (typeof body.client_nonce !== 'string') throw new HandshakeFailure('nonce_mismatch');
      const started = dependencies.handshake!.start({
        clientNonce: body.client_nonce, accountId: claims.sub, deviceId: claims.deviceId,
      });
      ctx.body = { code: 0, message: 'handshake_started', data: started };
      return;
    }
    if (ctx.path === base + '/dh') {
      if (typeof body.server_nonce !== 'string' || typeof body.encrypted_params !== 'string') throw new HandshakeFailure('bad_key');
      const result = dependencies.handshake!.requestDh({
        serverNonce: body.server_nonce, encryptedParams: body.encrypted_params,
        owner: { accountId: claims.sub, deviceId: claims.deviceId },
      });
      ctx.body = { code: 0, message: 'dh_params', data: result };
      return;
    }
    if (ctx.path === base + '/complete') {
      if (typeof body.server_nonce !== 'string' || typeof body.encrypted_g_b !== 'string') throw new HandshakeFailure('bad_key');
      const result = await dependencies.handshake!.complete({
        serverNonce: body.server_nonce, encryptedGB: body.encrypted_g_b,
        owner: { accountId: claims.sub, deviceId: claims.deviceId },
      });
      ctx.body = { code: 0, message: 'handshake_complete', data: result };
      return;
    }
    writeError(ctx, 404, 'not_found', 'Not found');
  } catch (error) {
    if (error instanceof HandshakeFailure) {
      writeError(ctx, error.code === 'expired' ? 410 : 400, error.code, 'Handshake rejected');
      return;
    }
    writeError(ctx, 503, 'internal', 'Handshake unavailable');
  }
}

function requestPath(target: string | undefined): string | null {
  const raw = target?.split('?', 1)[0];
  if (!raw?.startsWith('/') || raw.includes('//') || /%2f|%5c/i.test(raw)) return null;
  try {
    const path = decodeURIComponent(raw);
    if (/[\x00-\x20\x7f\\%?#]/.test(path) || path.split('/').some(part => part === '.' || part === '..')) return null;
    return path;
  } catch {
    return null;
  }
}

export type ChatUpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

export interface WsUpstream {
  port: number;
  host: string;
  hopSecret: string;
}

export function createChatIngress(dependencies: ChatApiDependencies, wsOrigins: string | readonly string[], upgrade?: ChatUpgradeHandler, upstream?: WsUpstream) {
  const candidates = (Array.isArray(wsOrigins) ? wsOrigins : [wsOrigins as string]).map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || value !== url.origin) {
      throw new Error('WebSocket origin must be a canonical HTTP or HTTPS origin');
    }
    return url.origin;
  });
  const accepted = new Set(candidates);
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, createChatApi(dependencies).callback());
  server.on('upgrade', (request, socket, head) => {
    const path = requestPath(request.url);
    const deny = (status: string) => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.on('error', () => socket.destroy());
    // With a development page attached, other upgrade paths belong to its hot reload socket;
    // closing them here would silently kill HMR.
    if (path !== (dependencies.wsPath ?? DEFAULT_WS_PATH) && dependencies.devPage?.()) return;
    if (path !== (dependencies.wsPath ?? DEFAULT_WS_PATH) || request.url !== path) return deny('404 Not Found');
    if (request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') return deny('400 Bad Request');
    const requestOrigin = request.headers.origin ?? '';
    // A listener bound to 0.0.0.0 cannot know which address the browser used, so in development
    // the request's own Host header decides same-origin. Production keeps the exact origin.
    const sameHost = Boolean(dependencies.devPage) && (() => {
      try { return new URL(requestOrigin).host === request.headers.host; } catch { return false; }
    })();
    if (!accepted.has(requestOrigin) && !sameHost) return deny('403 Forbidden');
    if (upgrade) {
      try { upgrade(request, socket, head); } catch { socket.destroy(); }
      return;
    }
    if (!upstream) return deny('503 Service Unavailable');
    proxyUpgrade(request, socket, head, upstream);
  });
  return server;
}

function proxyUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, upstream: WsUpstream): void {
  const target = connect(upstream.port, upstream.host);
  let connected = false;
  const destroyBoth = () => { target.destroy(); socket.destroy(); };
  const timer = setTimeout(() => { if (!connected) destroyBoth(); }, 5000);
  timer.unref?.();
  target.once('connect', () => {
    connected = true;
    clearTimeout(timer);
    const lines = [
      'GET ' + request.url + ' HTTP/1.1',
      'Host: ' + (request.headers.host ?? upstream.host),
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Origin: ' + (request.headers.origin ?? ''),
      'Sec-WebSocket-Version: ' + (request.headers['sec-websocket-version'] ?? '13'),
      'Sec-WebSocket-Key: ' + (request.headers['sec-websocket-key'] ?? ''),
      'X-CloseChat-Hop: ' + upstream.hopSecret,
      '', '',
    ];
    target.write(lines.join('\r\n'));
    if (head.length) target.write(head);
    target.pipe(socket);
    socket.pipe(target);
  });
  target.on('error', destroyBoth);
  socket.on('error', destroyBoth);
  target.on('close', () => socket.destroy());
  socket.on('close', () => target.destroy());
}
