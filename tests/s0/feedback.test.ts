import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError, describeError } from '../../packages/frontend/src/api.ts';

test('user-facing errors map stable codes and never leak internal details', () => {
  assert.equal(describeError(new ApiError('invalid_credentials', 401, 'wrong')), '用户名或密码不正确');
  assert.equal(describeError(new ApiError('device_limit_reached', 409, 'Device limit reached')), '登录设备数量已达上限，请先在已有设备退出登录后再试');
  assert.equal(describeError(new ApiError('device_unavailable', 409, 'Device binding was rejected')), '当前设备无法完成登录绑定，请刷新页面后重试');
  assert.equal(describeError(new ApiError('login_unavailable', 503, 'Sign-in is temporarily unavailable')), '登录服务暂时不可用，请稍后再试');
  assert.equal(describeError(new ApiError('not_friends', 403, 'Friendship is required')), '请先添加对方为好友');
  assert.equal(describeError(new ApiError('message_upgrade_pending', 503, 'schema')), '图片与引用功能尚未启用，请联系部署者完成升级');
  assert.equal(describeError(new ApiError('internal', 500, 'ER_DUP_ENTRY on messages.seq')), '服务暂时不可用，请稍后再试');
  assert.equal(describeError(new Error('SQL: SELECT * FROM messages')), '操作未能完成，请重试');
  assert.equal(describeError(new Error('网络断开，请检查连接')), '网络断开，请检查连接');
});

test('sign-in names the rejected request without forwarding an HTML error page or untrusted fields', async t => {
  let reply = () => new Response('<html>private proxy diagnostic</html>', { status: 403 });
  t.mock.method(globalThis, 'fetch', async () => reply());
  const cases = [
    [() => api.login('alice', 'fixture', 'device'), '登录请求被拒绝'],
    [() => api.handshakeFingerprint(), '读取服务器公钥的请求被拒绝'],
    [() => api.handshakeTransport.start('nonce'), '设备密钥协商请求被拒绝'],
    [() => api.handshakeTransport.dh('nonce', 'params'), '设备密钥协商请求被拒绝'],
    [() => api.handshakeTransport.complete('nonce', 'params'), '设备密钥协商请求被拒绝'],
    [() => api.profile(), '读取个人资料的请求被拒绝'],
  ] as const;
  for (const format of ['html', 'json']) {
    if (format === 'json') reply = () => Response.json({
      code: 'constructor', message: 'private proxy diagnostic', data: { fields: { detail: 'private' } },
    }, { status: 403 });
    for (const [send, expected] of cases) {
      await assert.rejects(send(), e => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.status, 403);
        assert.equal(e.message, '请求被拒绝');
        assert.deepEqual(e.fields, {});
        const message = describeError(new ApiError(e.code, e.status, e.message, e.fields));
        assert.ok(message.startsWith(expected));
        assert.doesNotMatch(message, /private|权限|\/api/);
        return true;
      });
    }
  }
  reply = () => Response.json({ code: 'invalid_credentials' }, { status: 401 });
  await assert.rejects(api.login('alice', 'fixture', 'device'), e => describeError(e) === '用户名或密码不正确');
  assert.equal(describeError(new ApiError('constructor', 403, 'private')), '你没有执行此操作的权限');
});
