import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createChatApi } from '../../packages/api-server/src/http.ts';
import { ChatSessions } from '../../packages/api-server/src/session.ts';
import { loginProxies, type LoginProxies } from '../../packages/api-server/src/devices.ts';
import type { AccessClaims, SessionPorts } from '../../packages/api-server/src/session.ts';
import { EP } from '../../packages/shared/src/endpoints.ts';

const secret = () => Buffer.alloc(32, 5).toString('base64url');

function sessionsPort(): SessionPorts & { rows: Map<string, { digest: string; accountId: string; deviceId: string; username: string; revoked: boolean; spent: Set<string> }> } {
  const rows = new Map<string, { digest: string; accountId: string; deviceId: string; username: string; revoked: boolean; spent: Set<string> }>();
  return {
    rows,
    async createSession(input) {
      rows.set(input.sessionId, { digest: input.refreshDigest, accountId: input.accountId, deviceId: input.deviceId, username: 'alice-dev', revoked: false, spent: new Set() });
    },
    async rotateSession(input) {
      const row = rows.get(input.sessionId);
      if (!row || row.revoked) return { status: 'missing' };
      if (row.digest !== input.presentedDigest) {
        if (!row.spent.has(input.presentedDigest)) return { status: 'missing' };
        row.revoked = true;
        return { status: 'reused' };
      }
      row.spent.add(row.digest);
      row.digest = input.nextDigest;
      return { status: 'rotated', accountId: row.accountId, deviceId: row.deviceId, username: row.username };
    },
    async isSessionActive(sessionId, accountId, deviceId) {
      const row = rows.get(sessionId);
      return !!row && !row.revoked && row.accountId === accountId && row.deviceId === deviceId;
    },
    async revokeSession(sessionId) {
      const row = rows.get(sessionId);
      if (row) row.revoked = true;
    },
  };
}

/** The refresh token lives in an HttpOnly cookie; the test keeps the raw header to replay it. */
function refreshCookieFrom(headers: Headers): string | null {
  const raw = headers.getSetCookie().find(value => value.startsWith('closechat_refresh='));
  if (!raw) return null;
  return raw.split(';')[0]!;
}

async function serve(t: any, options: {
  proxies?: LoginProxies;
  onLogin?: (ip: string) => void;
  onLimit?: (ip: string) => void;
  ensureDevice?: (accountId: string, deviceId: string, label: string) => Promise<boolean>;
  stickers?: (ctx: any, claims: AccessClaims, path: string) => Promise<boolean>;
} = {}) {
  const ports = sessionsPort();
  const create = ports.createSession;
  ports.createSession = async input => {
    options.onLogin?.(input.loginIp!);
    await create(input);
  };
  const sessions = new ChatSessions(secret(), secret(), 900);
  const app = createChatApi({
    pool: null as any,
    registrationLimiter: { registration: async () => ({ allowed: true }) },
    sessions, sessionPorts: ports,
    ...(options.proxies ? { loginProxies: options.proxies } : {}),
    loginLimit: async ip => { options.onLimit?.(ip); return { allowed: true }; },
    verifyCredentials: async (username, password) =>
      username === 'alice-dev' && password === 'correct horse battery staple'
        ? { accountId: 'acc-a', username: 'alice-dev' } : null,
    async authenticate(ctx) {
      const claims = sessions.verifyAccess(ctx.get('authorization').slice(7));
      return claims && await ports.isSessionActive(claims.sessionId, claims.sub, claims.deviceId) ? claims : null;
    },
    ensureDevice: options.ensureDevice ?? (async (accountId, deviceId) => accountId === 'acc-a' && deviceId === 'dev-a'),
    stickers: options.stickers,
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  return {
    ports, sessions, base,
    async post(path: string, body: unknown, options: { accessToken?: string; cookie?: string } = {}) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (options.accessToken) headers.authorization = 'Bearer ' + options.accessToken;
      if (options.cookie) headers.cookie = options.cookie;
      const response = await fetch(base + path, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
      });
      return { status: response.status, body: await response.json() as any, cookie: refreshCookieFrom(response.headers) };
    },
  };
}

test('proxied HTTP sign-in records and limits the same IPv6 as an upgraded connection',async t=>{
  const limits:string[]=[],logins:string[]=[];
  const api=await serve(t,{proxies:loginProxies('','','127.0.0.1'),
    onLogin:ip=>logins.push(ip),onLimit:ip=>limits.push(ip)});
  const send=(chain:string)=>fetch(api.base+EP.auth.login,{
    method:'POST',headers:{'content-type':'application/json','x-forwarded-for':chain,
      'x-real-ip':'127.0.0.1','cf-connecting-ip':'8.8.8.8'},
    body:JSON.stringify({username:'alice-dev',password:'correct horse battery staple',device_id:'dev-a'}),
  });
  const accepted=await send('192.0.2.1, 2400:3200::1');
  assert.equal(accepted.status,200);
  await accepted.arrayBuffer();
  const rejected=await send('1.1.1.1, invalid');
  assert.equal(rejected.status,400);
  await rejected.arrayBuffer();
  assert.deepEqual(logins,['2400:3200::1']);
  assert.deepEqual(limits,logins);
});

test('sign-in issues a bound access token and an HttpOnly refresh cookie', async (t) => {
  const api = await serve(t);
  const unknown = await api.post(EP.auth.login, { username: 'nobody', password: 'wrong password value', device_id: 'dev-a' });
  const wrongPassword = await api.post(EP.auth.login, { username: 'alice-dev', password: 'wrong password value', device_id: 'dev-a' });
  const unboundDevice = await api.post(EP.auth.login, { username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-z' });
  assert.equal(unknown.status, 401);
  assert.equal(wrongPassword.status, 401);
  assert.equal(unboundDevice.status, 409);
  assert.equal(unboundDevice.body.code, 'device_unavailable');
  assert.deepEqual(unknown.body.data, wrongPassword.body.data);
  assert.equal(unknown.body.code, 'invalid_credentials');

  const ok = await api.post(EP.auth.login, { username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-a' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.refresh_token, undefined);
  assert.ok(ok.cookie);
  const claims = api.sessions.verifyAccess(ok.body.data.access_token);
  assert.equal(claims?.sub, 'acc-a');
  assert.equal(claims?.deviceId, 'dev-a');
  assert.equal(claims?.sessionId, ok.body.data.session_id);

  const tampered = ok.body.data.access_token.slice(0, -2) + (ok.body.data.access_token.endsWith('AA') ? 'BB' : 'AA');
  assert.equal(api.sessions.verifyAccess(tampered), null);
  assert.equal(api.sessions.verifyAccess(ok.body.data.access_token, Date.now() + 16 * 60 * 1000), null);
});

test('refresh rotates once, keeps the identity and replay revokes the session', async (t) => {
  const api = await serve(t);
  const login = await api.post(EP.auth.login, { username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-a' });
  const { session_id } = login.body.data;
  assert.ok(login.cookie);

  const invalid = await api.post(EP.auth.refresh, {}, { cookie: 'closechat_refresh=' + session_id + '.' + 'a'.repeat(43) });
  assert.equal(invalid.status, 401);

  const refreshed = await api.post(EP.auth.refresh, {}, { cookie: login.cookie! });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.data.account_id, 'acc-a');
  assert.equal(refreshed.body.data.username, 'alice-dev');
  assert.equal(refreshed.body.data.session_id, session_id);
  assert.ok(refreshed.cookie);
  assert.notEqual(refreshed.cookie, login.cookie);
  assert.equal(api.sessions.verifyAccess(refreshed.body.data.access_token)?.sessionId, session_id);

  const again = await api.post(EP.auth.refresh, {}, { cookie: refreshed.cookie! });
  assert.equal(again.status, 200);
  const replay = await api.post(EP.auth.refresh, {}, { cookie: login.cookie! });
  assert.equal(replay.status, 401);
  const afterRevoke = await api.post(EP.auth.refresh, {}, { cookie: again.cookie! });
  assert.equal(afterRevoke.status, 401);
});

test('a device that is not bound to the account cannot obtain a session', async (t) => {
  const api = await serve(t);
  const response = await api.post(EP.auth.login, {
    username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-b',
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'device_unavailable');
});

test('logout revokes the session and clears the refresh cookie', async (t) => {
  const api = await serve(t);
  const login = await api.post(EP.auth.login, { username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-a' });
  assert.equal(login.status, 200);
  assert.equal((await api.post(EP.auth.logout, {}, { accessToken: login.body.data.access_token })).status, 200);
  assert.equal((await api.post(EP.auth.logout, {}, { accessToken: login.body.data.access_token })).status, 401);
  assert.equal((await api.post(EP.auth.refresh, {}, { cookie: login.cookie! })).status, 401);
});
test('device binding and service failures keep their own login codes', async (t) => {
  const limited = await serve(t, { ensureDevice: async () => { throw new Error('device_limit_reached'); } });
  const rejected = await limited.post(EP.auth.login, {
    username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-z',
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'device_limit_reached');
  const wrong = await limited.post(EP.auth.login, {
    username: 'alice-dev', password: 'wrong password value', device_id: 'dev-z',
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 'invalid_credentials');

  const unavailable = await serve(t, { ensureDevice: async () => { throw new Error('database temporarily unavailable'); } });
  const down = await unavailable.post(EP.auth.login, {
    username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-z',
  });
  assert.equal(down.status, 503);
  assert.equal(down.body.code, 'login_unavailable');
});

test('sticker routes require a session and dispatch only known sticker paths', async (t) => {
  const seen: string[] = [];
  const api = await serve(t, {
    stickers: async (ctx, _claims, path) => {
      seen.push(path);
      if (path !== EP.stickers.list) return false;
      ctx.body = { code: 0, message: 'ok', data: { packet: 'fixture' } };
      return true;
    },
  });
  const anonymous = await fetch(api.base + EP.stickers.list, { signal: AbortSignal.timeout(4000) });
  assert.equal(anonymous.status, 401);
  assert.deepEqual(seen, []);

  const login = await api.post(EP.auth.login, { username: 'alice-dev', password: 'correct horse battery staple', device_id: 'dev-a' });
  assert.equal(login.status, 200);
  const headers = { authorization: 'Bearer ' + login.body.data.access_token };
  const listed = await fetch(api.base + EP.stickers.list, { headers, signal: AbortSignal.timeout(4000) });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { code: 0, message: 'ok', data: { packet: 'fixture' } });

  const collect = await api.post(EP.stickers.collect, {}, { accessToken: login.body.data.access_token });
  assert.equal(collect.status, 404);
  assert.deepEqual(seen, [EP.stickers.list, EP.stickers.collect]);
});
