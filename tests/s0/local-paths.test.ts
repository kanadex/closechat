/*
 * 密钥路径解析：配置里的相对路径以部署根为准；从别的机器带过来的绝对路径不能把部署打死，
 * 缺失时回退到本机默认路径，完全没有才报错。夹具用临时目录，不依赖仓库里是否已有密钥。
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporary-directory.ts';
import { join } from 'node:path';
import { defaultSigningKey, signingKeyFile } from '../../packages/api-server/src/local-paths.ts';

function deployment(t:TestContext): string {
  const root = temporaryDirectory(t, 'key');
  mkdirSync(join(root, '.local', 'keys'), { recursive: true });
  writeFileSync(join(root, '.local', 'keys', 'server-rsa.pem'), 'placeholder');
  return root;
}

test('a key path from another machine falls back to this deployment', t => {
  const root = deployment(t);
  // 两个都不存在于任何平台：Windows 盘符路径与 Unix 绝对路径各取一条。
  assert.equal(signingKeyFile('D:\\no-such-closechat\\.local\\keys\\server-rsa.pem', root), defaultSigningKey(root));
  assert.equal(signingKeyFile('/nonexistent/other-machine/server-rsa.pem', root), defaultSigningKey(root));
});

test('a relative path is resolved against the deployment root', t => {
  const root = deployment(t);
  assert.equal(signingKeyFile('.local/keys/server-rsa.pem', root), join(root, '.local', 'keys', 'server-rsa.pem'));
  assert.equal(signingKeyFile(undefined, root), defaultSigningKey(root));
});

test('a deployment without any key names the generator command', t => {
  const empty = temporaryDirectory(t, 'nokey');
  assert.throws(() => signingKeyFile(undefined, empty), /secrets:init/);
  assert.throws(() => signingKeyFile('/nonexistent/server-rsa.pem', empty), /secrets:init/);
});
