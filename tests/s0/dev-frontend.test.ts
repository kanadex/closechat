import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDevFrontendArgs, proxyOptions, type ProxyEventSource } from '../../scripts/dev-frontend.ts';

test('defaults to port 17880, /ws and the target origin', () => {
  const options = parseDevFrontendArgs(['--target=https://chat.example.com']);
  assert.deepEqual(options, {
    target: 'https://chat.example.com',
    origin: 'https://chat.example.com',
    port: 17880,
    wsPath: '/ws',
    insecure: false,
  });
});

test('accepts a leading -- separator forwarded by pnpm', () => {
  const options = parseDevFrontendArgs(['--', '--target=https://closechat.geometryos.cn']);
  assert.equal(options.target, 'https://closechat.geometryos.cn');
  assert.equal(options.origin, 'https://closechat.geometryos.cn');
  assert.equal(options.port, 17880);
});

test('accepts explicit port, ws path, origin and --insecure', () => {
  const options = parseDevFrontendArgs([
    '--target', 'http://192.168.1.185:17880',
    '--port=17900',
    '--ws-path', '/socket',
    '--origin=https://chat.example.com',
    '--insecure',
  ]);
  assert.equal(options.target, 'http://192.168.1.185:17880');
  assert.equal(options.origin, 'https://chat.example.com');
  assert.equal(options.port, 17900);
  assert.equal(options.wsPath, '/socket');
  assert.equal(options.insecure, true);
});

test('rejects missing or unsafe arguments', () => {
  assert.throws(() => parseDevFrontendArgs([]), /--target/);
  assert.throws(() => parseDevFrontendArgs(['--target=ftp://example.com']), /http/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://u:p@example.com']), /凭据/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://example.com/app']), /origin/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://example.com', '--port=0']), /65535/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://example.com', '--port=99999']), /65535/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://example.com', '--port=abc']), /65535/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://example.com', '--ws-path=/api/socket']), /WS 路径/);
  assert.throws(() => parseDevFrontendArgs(['--target=http://example.com', '--origin=https://chat.example.com/']), /规范来源/);
  assert.throws(() => parseDevFrontendArgs(['--target']), /缺少参数值/);
  assert.throws(() => parseDevFrontendArgs(['--wat=1']), /未知参数/);
});

test('proxy presents the target host and origin, and strips Secure from cookies', () => {
  const options = parseDevFrontendArgs(['--target=http://192.168.1.185:17880', '--origin=https://chat.example.com']);
  const configured = proxyOptions(options, true);
  assert.equal(configured.target, 'http://192.168.1.185:17880');
  assert.equal(configured.ws, true);
  assert.equal(configured.secure, true);
  assert.equal(proxyOptions(options, false).secure, true);
  assert.equal(proxyOptions(parseDevFrontendArgs(['--target=http://example.com', '--insecure']), false).secure, false);

  const listeners = new Map<string, (value: unknown) => void>();
  const proxy = {
    on(event: string, listener: (value: unknown) => void) { listeners.set(event, listener); },
  } as unknown as ProxyEventSource;
  configured.configure(proxy);

  const headers = new Map<string, string>();
  listeners.get('proxyReqWs')!({ setHeader(name: string, value: string) { headers.set(name, value); } });
  assert.equal(headers.get('host'), '192.168.1.185:17880');
  assert.equal(headers.get('origin'), 'https://chat.example.com');
  assert.equal(headers.get('referer'), 'https://chat.example.com/');

  const response = {
    headers: {
      'set-cookie': [
        'closechat_refresh=a; Path=/api/v1/auth; HttpOnly; SameSite=Strict; Secure; Max-Age=60',
        'other=b; Secure',
        'plain=c; HttpOnly',
      ],
    },
  };
  listeners.get('proxyRes')!(response);
  assert.deepEqual(response.headers['set-cookie'], [
    'closechat_refresh=a; Path=/api/v1/auth; HttpOnly; SameSite=Strict; Max-Age=60',
    'other=b',
    'plain=c; HttpOnly',
  ]);
});
