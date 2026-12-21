import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureClient } from '../../scripts/test-local.mjs';
import { devRequestUrl } from '../../packages/api-server/src/dev-page.ts';

test('local browser gate rejects stale chunks, backdated edits and concurrent saves', t => {
  const root = mkdtempSync(join(tmpdir(), 'closechat-client-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['packages/frontend/src', 'packages/shared/src', 'packages/plugin-loader',
    'packages/frontend/dist/assets', 'scripts/build']) mkdirSync(join(root, path), { recursive: true });
  for (const file of ['index.html', 'vite.config.ts', 'tsconfig.json', 'package.json'])
    writeFileSync(join(root, 'packages/frontend', file), file);
  for (const file of ['package.json', 'pnpm-lock.yaml', 'scripts/build/build-frontend.mjs'])
    writeFileSync(join(root, file), file);
  const source = join(root, 'packages/frontend/src/chat.ts');
  const asset = join(root, 'packages/frontend/dist/assets/chat.js');
  let builds = 0;
  const build = () => {
    builds++;
    writeFileSync(join(root, 'packages/frontend/dist/index.html'), 'entry');
    writeFileSync(asset, 'chunk');
  };
  writeFileSync(source, 'v1');
  ensureClient(root, build);
  ensureClient(root, build);
  assert.equal(builds, 1);
  writeFileSync(source, 'v2');
  utimesSync(source, 1, 1);
  ensureClient(root, build);
  assert.equal(builds, 2);
  writeFileSync(asset, 'stale');
  ensureClient(root, build);
  assert.equal(builds, 3);
  writeFileSync(source, 'v3');
  assert.throws(() => ensureClient(root, () => { build(); writeFileSync(source, 'v4'); }), /构建期间/);
  ensureClient(root, build);
  assert.equal(builds, 5);
});

test('plugin routes only rewrite HTML documents at their own mount, preserving Vite modules and HMR queries', () => {
  const chat = { entry:'index.html' };
  const admin = { entry:'admin.html', mount:'/custom/panel' };
  const document = { accept:'text/html,application/xhtml+xml', 'sec-fetch-dest':'document' };
  const script = { accept:'*/*', 'sec-fetch-dest':'script' };
  const route = (url:string, options: typeof chat, headers: Record<string,string>) =>
    devRequestUrl({method:'GET', url, headers}, options);
  for (const options of [chat,admin]) {
    for (const url of ['/src/plugins/runtime.ts','/src/plugins/center.tsx?t=123','/src/plugin-web.tsx?import',
  '/@fs/D:/project/plugins/builtin/palette/src/client.ts','/node_modules/.vite/deps/react.js','/src/plugins/no-extension']) {
      assert.equal(route(url,options,script),url);
      assert.equal(route(url,options,document),url);
    }
  }
  assert.equal(route('/settings/plugins/community.guard',chat,document),'/index.html');
  assert.equal(route('/settings/plugins/community.guard',chat,script),'/settings/plugins/community.guard');
  assert.equal(route('/settings/plugins/community.guard',admin,document),'/settings/plugins/community.guard');
  assert.equal(route('/plugins/closechat.palette',chat,document),'/index.html');
  assert.equal(route('/plugins/example.workbench/page',chat,document),'/index.html');
  assert.equal(route('/plugins/runtime.ts',chat,script),'/plugins/runtime.ts');
  assert.equal(route('/plugins/runtime.ts',chat,{accept:'*/*'}),'/plugins/runtime.ts');
  assert.equal(route('/custom/panel/plugins/policy/closechat.veil',admin,document),'/admin.html');
  assert.equal(route('/custom/panel/plugins/example.test',admin,document),'/admin.html');
  assert.equal(route('/custom/panel/plugins/example.test',chat,document),'/custom/panel/plugins/example.test');
  assert.equal(route('/settings/appearance',chat,document),'/index.html');
});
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
  const options = parseDevFrontendArgs(['--', '--target=https://chat.example.org']);
  assert.equal(options.target, 'https://chat.example.org');
  assert.equal(options.origin, 'https://chat.example.org');
  assert.equal(options.port, 17880);
});

test('accepts explicit port, ws path, origin and --insecure', () => {
  const options = parseDevFrontendArgs([
    '--target', 'http://192.0.2.10:17880',
    '--port=17900',
    '--ws-path', '/socket',
    '--origin=https://chat.example.com',
    '--insecure',
  ]);
  assert.equal(options.target, 'http://192.0.2.10:17880');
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
  const options = parseDevFrontendArgs(['--target=http://192.0.2.10:17880', '--origin=https://chat.example.com']);
  const configured = proxyOptions(options, true);
  assert.equal(configured.target, 'http://192.0.2.10:17880');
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
  assert.equal(headers.get('host'), '192.0.2.10:17880');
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
