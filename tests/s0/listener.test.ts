/*
 * 监听地址判定：哪块网卡的地址别的设备真的连得上。夹具照本机实况构造——一块 WLAN、
 * 一块 Hyper-V 默认交换机、一块 VMware、一块 Meta 与一条链路本地地址——因为判错一次
 * 就会把"只有本机能开"的地址当成局域网地址交给维护者。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAdapter, describeAddresses, hostForUrl, originFor, primaryUrl, readBindAddress, readListenerConfig, readOriginList, readPort,
} from '../../packages/api-server/src/listener.ts';
import type { Adapter } from '../../packages/api-server/src/listener.ts';

const adapters: Adapter[] = [
  { name: 'vEthernet (Default Switch)', address: '172.28.64.1', family: 'IPv4', internal: false },
  { name: 'WLAN 4', address: '192.168.1.25', family: 'IPv4', internal: false },
  { name: 'Loopback Pseudo-Interface 1', address: '127.0.0.1', family: 'IPv4', internal: true },
  { name: '本地连接* 19', address: '169.254.133.35', family: 'IPv4', internal: false },
  { name: 'WLAN 4', address: '2409:8a1a:3bcc:73f0::1', family: 'IPv6', internal: false },
  { name: 'WLAN 4', address: 'fe80::1234', family: 'IPv6', internal: false },
  { name: 'Meta', address: '28.0.0.1', family: 'IPv4', internal: false },
];

test('empty public URLs trust only a concrete local browser origin on each configured port',()=>{
  const env={NODE_ENV:'production',CLOSECHAT_HOST:'0.0.0.0',CLOSECHAT_HTTP_PORT:'31000',
    CLOSECHAT_ADMIN_HOST:'::',CLOSECHAT_ADMIN_PORT:'31001',CLOSECHAT_ADMIN_ORIGINS:'self'};
  const admin=(host:string)=>readOriginList({...env,CLOSECHAT_ADMIN_HOST:host},'CLOSECHAT_ADMIN_URL','CLOSECHAT_ADMIN_ORIGINS');
  assert.deepEqual(readOriginList(env,'CLOSECHAT_PUBLIC_URL','CLOSECHAT_PUBLIC_ORIGINS'),['http://127.0.0.1:31000']);
  assert.deepEqual(admin('::'),['http://[::1]:31001']);
  assert.deepEqual(admin('192.0.2.8'),['http://127.0.0.1:31001']);
  assert.throws(()=>readOriginList({...env,CLOSECHAT_ADMIN_URL:'http://admin.example.org'},'CLOSECHAT_ADMIN_URL','CLOSECHAT_ADMIN_ORIGINS'));
});

test('classifies adapters by what another device can reach', () => {
  assert.equal(classifyAdapter(adapters[0]!), 'virtual');
  assert.equal(classifyAdapter(adapters[1]!), 'lan');
  assert.equal(classifyAdapter(adapters[2]!), 'loopback');
  assert.equal(classifyAdapter(adapters[3]!), 'link-local');
  assert.equal(classifyAdapter(adapters[5]!), 'link-local');
  assert.equal(classifyAdapter(adapters[6]!), 'virtual');
});

test('a wildcard IPv4 bind offers the LAN address and names the host-only ones', () => {
  const report = describeAddresses('0.0.0.0', 17880, '/', adapters);
  assert.deepEqual(report.external, [{
    url: 'http://192.168.1.25:17880/', adapter: 'WLAN 4', address: '192.168.1.25', family: 'IPv4', global: false,
  }]);
  assert.deepEqual(report.loopback.map(entry => entry.url), ['http://127.0.0.1:17880/']);
  assert.deepEqual(report.localOnly.map(entry => entry.address), ['172.28.64.1', '28.0.0.1']);
});

test('a dual-stack bind adds IPv6 but keeps 0.0.0.0 free of IPv6 sockets', () => {
  const dual = describeAddresses('::', 17880, '/', adapters);
  assert.deepEqual(dual.external.map(entry => entry.url), [
    'http://192.168.1.25:17880/',
    'http://[2409:8a1a:3bcc:73f0::1]:17880/',
  ]);
  assert.deepEqual(dual.loopback.map(entry => entry.url), ['http://[::1]:17880/', 'http://127.0.0.1:17880/']);
  const v4 = describeAddresses('0.0.0.0', 17880, '/', adapters);
  assert.ok(v4.external.every(entry => !entry.url.includes('[')));
});

test('a single bound address answers there and nowhere else', () => {
  const lan = describeAddresses('192.168.1.25', 17880, '/', adapters);
  assert.deepEqual(lan.external.map(entry => entry.url), ['http://192.168.1.25:17880/']);
  assert.deepEqual(lan.loopback, []);
  const loopback = describeAddresses('127.0.0.1', 17880, '/', adapters);
  assert.deepEqual(loopback.external, []);
  assert.deepEqual(loopback.loopback.map(entry => entry.url), ['http://127.0.0.1:17880/']);
});

test('a host-only bind is never reported as reachable from another device', () => {
  const report = describeAddresses('172.28.64.1', 17880, '/', adapters);
  assert.deepEqual(report.external, []);
  assert.deepEqual(report.localOnly.map(entry => entry.address), ['172.28.64.1']);
});

test('the printed address is the one another device can open', () => {
  assert.equal(primaryUrl('0.0.0.0', 17880, '/', adapters), 'http://192.168.1.25:17880/');
  assert.equal(primaryUrl('::', 17880, '/', adapters), 'http://[2409:8a1a:3bcc:73f0::1]:17880/');
  assert.equal(primaryUrl('127.0.0.1', 17883, '/admin/', adapters), 'http://127.0.0.1:17883/admin/');
  const noLan = adapters.filter(adapter => classifyAdapter(adapter) !== 'lan');
  assert.equal(primaryUrl('0.0.0.0', 17880, '/', noLan), 'http://127.0.0.1:17880/');
  // 通配绑定必然在回环上应答，即使一块网卡都看不见。
  assert.equal(primaryUrl('0.0.0.0', 17880, '/', []), 'http://127.0.0.1:17880/');
});

test('wildcards prefer the selected family, ignore virtual or link-local IPs and fall back without changing the bind', () => {
  const v4 = (address: string): Adapter => ({ name: 'eth0', address, family: 'IPv4', internal: false });
  const v6 = (address: string): Adapter => ({ name: 'eth1', address, family: 'IPv6', internal: false });
  const local = [v4('10.1.2.3'), v4('100.64.0.1'), v4('192.0.2.1'), v6('fe90::4')];
  const ip4 = v4('45.1.2.3');
  const ip6 = v6('2400::3');
  const both = [...local, ip4, v6('fd01::5'), ip6];
  assert.ok(describeAddresses('::', 8080, '/', local).external.every(item => !item.global && item.family === 'IPv4'));
  assert.equal(primaryUrl('::', 8080, '/', both), 'http://[2400::3]:8080/');
  assert.equal(primaryUrl('0.0.0.0', 8080, '/', both), 'http://45.1.2.3:8080/');
  assert.equal(primaryUrl('10.1.2.3', 8080, '/', both), 'http://10.1.2.3:8080/');
  assert.equal(primaryUrl('::', 8080, '/', local), 'http://10.1.2.3:8080/');
  assert.equal(primaryUrl('::', 8080, '/', []), 'http://127.0.0.1:8080/');
  assert.equal(primaryUrl('::1', 8080, '/', []), 'http://[::1]:8080/');
});

test('bind addresses must be literals and IPv6 is bracketed in a URL', () => {
  assert.equal(readBindAddress('0.0.0.0', 'CLOSECHAT_HOST'), '0.0.0.0');
  assert.equal(readBindAddress('::', 'CLOSECHAT_HOST'), '::');
  assert.equal(readBindAddress('192.168.1.25', 'CLOSECHAT_HOST'), '192.168.1.25');
  for (const invalid of ['localhost', 'example.test', '', '1.2.3', '256.1.1.1']) {
    assert.throws(() => readBindAddress(invalid, 'CLOSECHAT_HOST'), /CLOSECHAT_HOST must be an IP address/);
  }
  assert.equal(hostForUrl('::'), '[::]');
  assert.equal(hostForUrl('0.0.0.0'), '0.0.0.0');
  assert.equal(originFor('::', 17880), 'http://[::]:17880');
  assert.equal(originFor('0.0.0.0', 17880), 'http://0.0.0.0:17880');
});

test('chat and admin select their configured hosts and mode-specific ports', () => {
  const env = {
    CLOSECHAT_HOST: '0.0.0.0', CLOSECHAT_ADMIN_HOST: '::',
    CLOSECHAT_DEV_HTTP_PORT: '17780', CLOSECHAT_DEV_ADMIN_PORT: '17883',
    CLOSECHAT_HTTP_PORT: '18080', CLOSECHAT_ADMIN_PORT: '18083',
  };
  assert.deepEqual(readListenerConfig('chat', true, env), { host: '0.0.0.0', port: 17780 });
  assert.deepEqual(readListenerConfig('chat', false, env), { host: '0.0.0.0', port: 18080 });
  assert.deepEqual(readListenerConfig('admin', true, env), { host: '::', port: 17883 });
  assert.deepEqual(readListenerConfig('admin', false, env), { host: '::', port: 18083 });
  assert.throws(() => readListenerConfig('chat', true, { ...env, CLOSECHAT_DEV_HTTP_PORT: '' }), /CLOSECHAT_DEV_HTTP_PORT/);
});

test('port configuration is read only from a valid integer', () => {
  process.env.CLOSECHAT_TEST_PORT = '17880';
  assert.equal(readPort('CLOSECHAT_TEST_PORT'), 17880);
  process.env.CLOSECHAT_TEST_PORT = '70000';
  assert.throws(() => readPort('CLOSECHAT_TEST_PORT'), /Invalid port/);
  delete process.env.CLOSECHAT_TEST_PORT;
  assert.throws(() => readPort('CLOSECHAT_TEST_PORT'), /Missing required environment variable/);
});


test('origin lists keep the canonical entry and reject malformed mirrors', () => {
  const env = { NODE_ENV: 'production', CLOSECHAT_PUBLIC_URL: 'https://chat.example.com', CLOSECHAT_PUBLIC_ORIGINS: 'https://m.example.com, https://chat.example.com' } as NodeJS.ProcessEnv;
  assert.deepEqual(readOriginList(env, 'CLOSECHAT_PUBLIC_URL', 'CLOSECHAT_PUBLIC_ORIGINS'),
    ['https://chat.example.com', 'https://m.example.com']);
  assert.throws(() => readOriginList({ ...env, CLOSECHAT_PUBLIC_ORIGINS: 'https://m.example.com/path' },
    'CLOSECHAT_PUBLIC_URL', 'CLOSECHAT_PUBLIC_ORIGINS'), /规范 origin/);
  assert.throws(() => readOriginList({ ...env, CLOSECHAT_PUBLIC_ORIGINS: 'http://m.example.com' },
    'CLOSECHAT_PUBLIC_URL', 'CLOSECHAT_PUBLIC_ORIGINS'), /HTTPS/);
  assert.deepEqual(readOriginList({ NODE_ENV: 'production', CLOSECHAT_PUBLIC_URL: 'https://chat.example.com', CLOSECHAT_PUBLIC_ORIGINS: 'self' } as NodeJS.ProcessEnv,
    'CLOSECHAT_PUBLIC_URL', 'CLOSECHAT_PUBLIC_ORIGINS'), ['https://chat.example.com'], 'self means the canonical origin only');
  assert.deepEqual(readOriginList({ NODE_ENV: 'production', CLOSECHAT_PUBLIC_URL: 'https://chat.example.com' } as NodeJS.ProcessEnv,
    'CLOSECHAT_PUBLIC_URL', 'CLOSECHAT_PUBLIC_ORIGINS'), ['https://chat.example.com'], 'missing list falls back to the canonical origin');
});
