import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, describeError } from '../../packages/frontend/src/api.ts';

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