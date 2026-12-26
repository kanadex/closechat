/*
 * Fixture and contract tests for the plugin loader. Fixtures deliberately model
 * failure modes (bad manifests, crashes, hangs, oversized output, invalid
 * hooks and broken policy changes) instead of duplicating business plugins.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPlugin } from '../../scripts/build/plugin-project.mjs';
import { compile } from '../../plugins/sdk/cli.mjs';
import { packageToBundle } from '../../packages/plugin-loader/package-file.ts';
import { compatibilityReport } from '../../packages/plugin-loader/registry.ts';
import { activateClient, invoke, invokeHostedCommand, invokeHostedHook, runTool, validateMessage } from '../../packages/plugin-loader/isolate.ts';
import { applyChange, compatibility, findPluginRoute, initialRegistry, parseBundle, parsePublicBundle, resolveGraph,
  validatePluginHttpResponse, type Bundle } from '../../packages/plugin-loader/registry.ts';
import { fetchPluginResource } from '../../packages/api-server/src/plugins/network.ts';
import { handlePluginRoute, parsePluginRoutePath } from '../../packages/api-server/src/plugins/http.ts';
import {framesOf,sourceFrames} from '../../packages/plugin-loader/diagnostics.ts';
import {invokePageEvent,invokeProtection} from '../../packages/plugin-loader/isolate.ts';
import { runIsolatedCommand } from '../../packages/api-server/src/plugins/command-worker.ts';
import { startPluginScheduler } from '../../packages/api-server/src/plugins/scheduler.ts';
import { missingPluginTables } from '../../packages/api-server/src/plugins/storage-status.ts';
import { EP } from '../../packages/shared/src/endpoints.ts';

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'fixture.contract', name: '契约夹具', author: 'Fixture', description: '插件装载器契约测试夹具',
    version: '1.0.0', apiVersion: 1, readme: '# 契约夹具', engines: { client: '^1.0.0' }, platforms: ['web'],
    requires: [], optional: [], permissions: ['settings.page.v1'],
    client: { slots: ['settings.page'], page: '最小页面' },
    ...overrides,
  };
}

const serverOnly = {
  id: 'fixture.server', name: '服务端夹具', author: 'Fixture', description: '只有服务端入口',
  version: '1.0.0', apiVersion: 1, readme: '# 服务端夹具', engines: { server: '^1.0.0' }, platforms: [],
  requires: [], optional: [], permissions: ['message.validate.v1'],
  server: { program: 'var CloseChatExtension={activate:function(){return true}}' },
};

test('compatibility reports declared ranges, undeclared packages and malformed ranges', () => {
  assert.equal(compatibility(undefined), 'undeclared');
  assert.equal(compatibility('^1.0.0'), 'compatible');
  assert.equal(compatibility('1.0.0','1.0.0'), 'compatible');
  assert.equal(compatibility('1.0.0'), 'incompatible');
  assert.equal(compatibility('1.1.0'), 'compatible');
  assert.equal(compatibility('>=1.0.0 <2.0.0'), 'compatible');
  assert.equal(compatibility('^2.0.0'), 'incompatible');
  assert.equal(compatibility('<1.0.0'), 'incompatible');
  for (const invalid of ['*', '1.0', '^1', '>=2.0.0 <1.0.0', '>=1.0.0 <1.0.0', '>=1.0.0 <2.0.0 <3.0.0']) {
    assert.equal(compatibility(invalid), 'invalid-range', invalid);
  }
  assert.equal(compatibility('1.0.0', 'not-a-version'), 'incompatible');
});

test('manifest fixtures reject malformed identities, permissions, ranges and public packages', () => {
  const parsed = parseBundle(manifest());
  assert.equal(parsed.id, 'fixture.contract');
  assert.throws(() => parseBundle({ ...manifest(), extra: true }));
  assert.throws(() => parseBundle({ ...manifest(), id: 'Bad Name' }));
  assert.throws(() => parseBundle({ ...manifest(), version: '1.0' }));
  assert.throws(() => parseBundle({ ...manifest(), apiVersion: 2 }));
  assert.throws(() => parseBundle({ ...manifest(), engines: { client: '*' } }), /plugin_incompatible/);
  assert.throws(() => parseBundle({ ...manifest(), engines: { client: '^2.0.0' } }), /plugin_incompatible/);
  assert.throws(() => parseBundle({ ...manifest(), permissions: ['theme.palette.v1'] }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...manifest(), platforms: [] }), /plugin_platform/);
  assert.throws(() => parseBundle({ ...manifest(), id: 'closechat.fixture' }), /plugin_invalid/);
  assert.equal(parseBundle({ ...manifest(), id: 'closechat.fixture' }, true).id, 'closechat.fixture');
  assert.equal(parseBundle(serverOnly).server?.program, 'var CloseChatExtension={activate:function(){return true}}');
  assert.throws(() => parseBundle({ ...serverOnly, server: { commands: [{ name: 'run', label: '运行' }] } }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...serverOnly, id: 'fixture.both', permissions: ['settings.page.v1'] }));
});

test('declarative actions and public catalog fixtures require matching commands and slots', () => {
  const actionInput = {
    ...manifest(),
    id: 'fixture.action',
    engines: { client: '^1.0.0', server: '^1.0.0' },
    permissions: ['settings.page.v1', 'message.validate.v1', 'ui.action.v1', 'server.command.v1'],
    client: {
      program: 'var CloseChatExtension={activate:function(){return {page:"页面"}}};', page: '页面',
      slots: ['settings.page', 'message.context'], actions: [{ command: 'remember', label: '记录', slot: 'message.context' }],
    },
    server: { program: 'var CloseChatExtension={activate:function(){return true}}', commands: [{ name: 'remember', label: '记录' }] },
  };
  const parsed = parseBundle(actionInput);
  const commands = parsed.server?.commands ?? [];
  const { server: _server, ...publicBundle } = parsed;
  assert.equal(parsePublicBundle(publicBundle, commands).id, 'fixture.action');
  assert.throws(() => parsePublicBundle(publicBundle, []), /plugin_invalid/);
  assert.throws(() => parsePublicBundle(parsed, commands), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...actionInput, client: { ...actionInput.client, actions: [{ command: 'remember', label: '记录', slot: 'selection.toolbar' }] } }), /plugin_invalid/);
  assert.throws(() => parsePublicBundle({ ...publicBundle, client: { ...publicBundle.client, slots: ['settings.page'] } }, commands), /plugin_invalid/);
});

test('dependency graph fixtures detect cycles, missing providers and duplicate identities', () => {
  const child = parseBundle(manifest({ id: 'fixture.child', requires: ['fixture.parent'] }));
  const parent = parseBundle(manifest({ id: 'fixture.parent' }));
  assert.deepEqual(resolveGraph([child, parent]).map(bundle => bundle.id), ['fixture.parent', 'fixture.child']);
  assert.throws(() => resolveGraph([child]), /dependency/);
  assert.throws(() => resolveGraph([child, parent, child]), /conflict/);
  const cyclic = parseBundle(manifest({ id: 'fixture.parent', requires: ['fixture.child'] }));
  assert.throws(() => resolveGraph([child, cyclic]), /cycle/);
  const optional = parseBundle(manifest({ id: 'fixture.optional', optional: ['fixture.missing'] }));
  assert.deepEqual(resolveGraph([optional]).map(bundle => bundle.id), ['fixture.optional']);
});

test('versioned dependency fixtures enforce ranges, optional presence and duplicate identities', () => {
  const provider = parseBundle(manifest({ id: 'fixture.provider', version: '2.0.0' }));
  const dependent = parseBundle(manifest({ id: 'fixture.dependent', requires: [{ id: 'fixture.provider', version: '^2.0.0' }] }));
  assert.deepEqual(resolveGraph([dependent, provider]).map(bundle => bundle.id), ['fixture.provider', 'fixture.dependent']);
  assert.throws(() => resolveGraph([dependent, parseBundle(manifest({ id: 'fixture.provider', version: '3.0.0' }))]), /plugin_incompatible/);
  assert.throws(() => parseBundle(manifest({ id: 'fixture.dependent', requires: [{ id: 'fixture.provider', version: '*' }] })), /plugin_invalid/);
  assert.throws(() => parseBundle(manifest({ id: 'fixture.dependent', requires: ['fixture.provider', 'fixture.provider'] })), /plugin_invalid/);
  assert.throws(() => parseBundle(manifest({ id: 'fixture.dependent', requires: ['fixture.provider'], optional: ['fixture.provider'] })), /plugin_invalid/);
  assert.throws(() => parseBundle(manifest({ id: 'fixture.dependent', requires: ['fixture.dependent'] })), /plugin_invalid/);
  const optionalDep = parseBundle(manifest({ id: 'fixture.optionaldep', optional: [{ id: 'fixture.provider', version: '^2.0.0' }] }));
  assert.deepEqual(resolveGraph([optionalDep]).map(bundle => bundle.id), ['fixture.optionaldep']);
  assert.throws(() => resolveGraph([optionalDep, parseBundle(manifest({ id: 'fixture.provider', version: '1.0.0' }))]), /plugin_incompatible/);
});

test('policy and lifecycle fixtures keep revisions monotonic and bind approval to the change', () => {
  const fixture = parseBundle(manifest({ id: 'fixture.policy' }));
  const base = { revision: 0, id: fixture.id, action: 'install', bundle: fixture, policy: 'optional', enabled: true, reason: '' } as const;
  for (const policy of ['optional', 'recommended', 'required', 'forbidden']) {
    const reason = policy === 'required' || policy === 'forbidden' ? '管理员策略说明' : '';
    const next = applyChange(initialRegistry([]), { ...base, policy, reason, enabled: policy !== 'forbidden' }, []);
    assert.equal(next.revision, 1);
    assert.equal(next.items[0]?.policy, policy);
    assert.equal(next.items[0]?.enabled, policy !== 'forbidden');
  }
  const installed = applyChange(initialRegistry([]), base, []);
  assert.throws(() => applyChange(installed, { ...base, revision: 0 }, []), /plugin_stale/);
  assert.throws(() => applyChange(installed, { ...base, revision: 1 }, []), /plugin_conflict/);
  assert.throws(() => applyChange(installed, { ...base, revision: 1, action: 'remove' }, [fixture]), /plugin_conflict/);
  const upgraded = applyChange(installed, { ...base, revision: 1, bundle: parseBundle(manifest({ id: 'fixture.policy', version: '1.1.0' })) }, []);
  assert.equal(upgraded.items[0]?.bundle.version, '1.1.0');
  assert.equal(upgraded.items[0]?.previous?.version, '1.0.0');
  const rolled = applyChange(upgraded, { ...base, revision: 2, action: 'rollback', bundle: undefined }, []);
  assert.equal(rolled.items[0]?.bundle.version, '1.0.0');
});

test('client isolation fixtures fail closed for crashes, hangs, overruns and invalid contributions', async () => {
  const client = (program: string) => parseBundle(manifest({
    id: 'fixture.client', client: { program, slots: ['settings.page'], page: '页面' },
  }));
  await assert.rejects(activateClient(client('var CloseChatExtension={activate:function(){throw Error("boom")}}')), /plugin_execution/);
  await assert.rejects(activateClient(client('var CloseChatExtension={activate:function(){while(true){}}}')), /plugin_execution/);
  await assert.rejects(activateClient(client('var CloseChatExtension={activate:function(){return {page:"页面",extra:true}}}')), /plugin_response/);
  await assert.rejects(activateClient(client('var CloseChatExtension={activate:function(){return {page:42}}}')), /plugin_response/);
  await assert.rejects(invoke('var CloseChatExtension={run(){var a=[];while(true)a.push(new Array(10000).fill(1))}}', 'run', ''), /plugin_execution/);
  const ok = client('var CloseChatExtension={activate:function(){return {page:"页面"}},run:function(input){return input.toUpperCase()}}');
  assert.deepEqual(await activateClient(ok), { page: '页面' });
  assert.equal(await runTool(ok, 'abc'), 'ABC');
  await assert.rejects(runTool(ok, 'a'.repeat(4097)), /plugin_input/);
  await assert.rejects(runTool(client('var CloseChatExtension={activate:function(){return {page:"页面"}},run:function(){return "x".repeat(9000)}}'), 'a'), /plugin_response/);
});

test('server hook and validation fixtures reject bad output and suspend repeated failures', async () => {
  const facts = { text: 'hello', images: 0, forwarded: false, conversation: 'chat', sender: 'sender' };
  await assert.rejects(invokeHostedHook('var CloseChatExtension={beforeSend:function(){return {allow:"yes"}}}', 'message.beforeSend', facts, async () => null), /plugin_response/);
  await assert.rejects(invokeHostedHook('var CloseChatExtension={beforeSend:function(){while(true){}}}', 'message.beforeSend', facts, async () => null), /plugin_execution/);
  await assert.rejects(invokeHostedCommand('var CloseChatExtension={command:function(){return {output:"ok",extra:1}}}', 'x', {}, null, async () => null), /plugin_response/);
  const crashing = parseBundle({ ...serverOnly, id: 'fixture.validate.crash', server: { program: 'var CloseChatExtension={activate:function(){throw Error("boom")}}' } });
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(validateMessage(crashing, { length: 1, images: 0, forwarded: false }), /plugin_execution/);
  }
  await assert.rejects(validateMessage(crashing, { length: 1, images: 0, forwarded: false }), /plugin_suspended/);
});

function serverExtension(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fixture.http', name: '接口夹具', author: 'Fixture', description: '服务端扩展夹具', version: '1.0.0',
    apiVersion: 1, readme: '# 接口夹具', engines: { server: '^1.0.0' }, platforms: [], requires: [], optional: [],
    permissions: ['message.validate.v1', 'server.command.v1', 'http.route.v1', 'http.public.v1', 'server.task.v1', 'network.fetch.v1'],
    server: {
      program: 'var CloseChatExtension={activate:function(){return true}}',
      commands: [{ name: 'handle', label: '处理', mutates: true }],
      routes: [{ method: 'POST', path: 'hooks/notify', auth: 'public', command: 'handle' }],
      tasks: [{ name: 'cleanup', every: 60, command: 'handle' }],
      network: ['https://api.example.com'],
    },
    ...overrides,
  };
}

test('server extension manifest fixtures require matching permissions, commands and safe origins', () => {
  const parsed = parseBundle(serverExtension());
  assert.equal(findPluginRoute(parsed, 'POST', 'hooks/notify')?.command, 'handle');
  assert.equal(findPluginRoute(parsed, 'GET', 'hooks/notify'), undefined);
  const withoutPublic = serverExtension({ permissions: ['message.validate.v1', 'server.command.v1', 'http.route.v1', 'server.task.v1', 'network.fetch.v1'] });
  assert.throws(() => parseBundle(withoutPublic), /plugin_invalid/);
  assert.throws(() => parseBundle(serverExtension({ permissions: [] })));
  assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), routes: [{ method: 'POST', path: 'hooks/notify', auth: 'public', command: 'missing' }] } })), /plugin_invalid/);
  assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), routes: [
    { method: 'POST', path: 'hooks/notify', auth: 'public', command: 'handle' },
    { method: 'POST', path: 'hooks/notify', auth: 'account', command: 'handle' },
  ] } })), /plugin_invalid/);
  assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), routes: [{ method: 'POST', path: '../escape', auth: 'public', command: 'handle' }] } })));
  assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), routes: [{ method: 'TRACE', path: 'hooks/notify', auth: 'public', command: 'handle' }] } })));
  assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), tasks: [{ name: 'cleanup', every: 29, command: 'handle' }] } })));
  assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), tasks: [{ name: 'cleanup', every: 60, command: 'handle' }, { name: 'cleanup', every: 60, command: 'handle' }] } })), /plugin_invalid/);
  for (const network of [['http://api.example.com'], ['https://api.example.com/v1'], ['https://user:pass@api.example.com'], ['https://api.example.com/?x=1'], ['https://api.example.com', 'https://api.example.com/']]) {
    assert.throws(() => parseBundle(serverExtension({ server: { ...(serverExtension().server), network } })), /plugin_invalid/);
  }
});

test('plugin RPC manifests require permissions, declared commands and provider dependencies', () => {
  const provider = parseBundle({ ...serverOnly, id: 'fixture.provider',
    permissions: ['message.validate.v1', 'server.command.v1', 'server.rpc.provide.v1'],
    server: { program: serverOnly.server.program, commands: [{ name: 'translate', label: '翻译' }],
      provides: [{ service: 'translate.v1', version: '1.2.0', command: 'translate' }] } });
  assert.equal(provider.server?.provides?.[0]?.service, 'translate.v1');
  const consumer = parseBundle({ ...serverOnly, id: 'fixture.consumer', requires: ['fixture.provider'],
    permissions: ['message.validate.v1', 'server.command.v1', 'server.rpc.v1'],
    server: { program: serverOnly.server.program, commands: [{ name: 'ask', label: '调用' }],
      uses: [{ plugin: 'fixture.provider', service: 'translate.v1', version: '^1.0.0' }] } });
  assert.equal(consumer.server?.uses?.[0]?.service, 'translate.v1');
  assert.throws(() => parseBundle({ ...provider, permissions: ['message.validate.v1', 'server.command.v1'] }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...consumer, permissions: ['message.validate.v1', 'server.command.v1'] }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...provider, server: { ...provider.server, provides: [{ service: 'translate.v1', version: '1.2.0', command: 'missing' }] } }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...provider, server: { ...provider.server, provides: [
    { service: 'translate.v1', version: '1.2.0', command: 'translate' },
    { service: 'translate.v1', version: '1.0.0', command: 'translate' },
  ] } }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...consumer, server: { ...consumer.server, uses: [{ plugin: 'fixture.provider', service: 'translate.v1', version: '*' }] } }), /plugin_invalid/);
  assert.throws(() => parseBundle({ ...consumer, requires: [], server: { ...consumer.server, uses: [{ plugin: 'fixture.provider', service: 'translate.v1', version: '^1.0.0' }] } }), /plugin_invalid/);
  assert.equal(compatibility('^1.0.0', '1.2.0'), 'compatible');
});

test('plugin route parsing and HTTP responses reject malformed shapes', () => {
  assert.deepEqual(parsePluginRoutePath(EP.pluginRoutes + '/fixture.http/hooks/notify'), { pluginId: 'fixture.http', routePath: 'hooks/notify' });
  for (const path of [EP.pluginRoutes, EP.pluginRoutes + '/fixture.http', EP.pluginRoutes + '/fixture.http/', EP.pluginRoutes + '/Fixture.http/a', EP.pluginRoutes + '/fixture.http/a/../b', EP.pluginRoutes + '/fixture.http/a%2Fb']) {
    assert.equal(parsePluginRoutePath(path), null, path);
  }
  assert.deepEqual(validatePluginHttpResponse({ status: 200, body: { ok: true } }), { status: 200, body: { ok: true }, contentType: 'application/json' });
  assert.deepEqual(validatePluginHttpResponse({ status: 201, contentType: 'text/plain', body: 'created' }), { status: 201, body: 'created', contentType: 'text/plain' });
  assert.deepEqual(validatePluginHttpResponse({ status: 204 }), { status: 204, body: null, contentType: 'application/json' });
  for (const value of [{ status: 199 }, { status: 600 }, { status: 204, body: 'x' }, { status: 200, extra: true },
    { status: 200, contentType: 'text/plain', body: 1 }, { status: 200, body: 'x'.repeat(16385) }]) {
    assert.throws(() => validatePluginHttpResponse(value), /plugin_response/);
  }
});

test('the isolated host bridge replays cross-plugin RPC results', async () => {
  const program = 'var CloseChatExtension={command:function(name,input,state,host){return {output:host.rpc.call("fixture.provider","translate.v1",{text:"hi"})}}};';
  let calls = 0;
  const result = await invokeHostedCommand(program, 'ask', {}, null, async call => {
    assert.equal(call.method, 'rpc.call');
    assert.deepEqual(call.args, { plugin: 'fixture.provider', service: 'translate.v1', input: { text: 'hi' } });
    calls++;
    return { text: '你好' };
  });
  assert.equal(calls, 1);
  assert.deepEqual(result.output, { text: '你好' });
});

test('plugin route dispatch maps auth, quota and stable error codes', async () => {
  const base = () => ({ path: EP.pluginRoutes + '/fixture.http/hooks/notify', method: 'POST', querystring: 'x=1', query: { x: '1' },
    request: { ip: '127.0.0.1', body: { a: 1 } }, state: { requestId: 'req' }, status: 0, type: '', body: null as unknown,
    headers: {} as Record<string, string>, set(key: string, value: string) { this.headers[key] = value; } });
  const run = async (serveRoute: (...args: unknown[]) => Promise<unknown>, limit = async () => ({ allowed: true }), claims: unknown = null) => {
    const ctx = base();
    await handlePluginRoute({ ready: true, serveRoute } as never, ctx as never, claims as never, limit as never);
    return ctx;
  };
  const ok = await run(async (_id, _method, _path, _request, _claims, allowed) => {
    assert.equal(await (allowed as (subject: string) => Promise<boolean>)('public:fixture.http'), true);
    return { status: 201, contentType: 'text/plain', body: 'ok' };
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.type, 'text/plain; charset=utf-8');
  assert.equal(ok.body, 'ok');
  const unauthorized = await run(async () => { throw Error('auth_required'); });
  assert.equal(unauthorized.status, 401);
  assert.equal((unauthorized.body as { code: string }).code, 'auth_required');
  const limited = await run(async (_id, _method, _path, _request, _claims, allowed) => {
    assert.equal(await (allowed as (subject: string) => Promise<boolean>)('public:fixture.http'), false);
    throw Error('rate_limited');
  }, async () => ({ allowed: false, retryAfterSeconds: 7 }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '7');
  assert.equal((await run(async () => null)).status, 404);
});

test('declared plugin tables missing from the database are reported per plugin', async () => {
  const bundle = parseBundle({
    id: 'fixture.storagecheck', name: '表检查夹具', author: 'Fixture', description: '检查声明表是否已同步',
    version: '1.0.0', apiVersion: 1, readme: '# 表检查', engines: { server: '^1.0.0' }, platforms: [],
    requires: [], optional: [], permissions: ['message.validate.v1', 'storage.schema.v1'],
    server: { program: 'var CloseChatExtension={activate:function(){return true}}' },
    storage: { tables: [
      { name: 'present', columns: [{ name: 'id', type: 'string', nullable: false }], primary: ['id'] },
      { name: 'absent', columns: [{ name: 'id', type: 'string', nullable: false }], primary: ['id'] },
    ] },
  });
  let requested: string[] = [];
  const fake = { query: async (_sql: string, params: [string[]]) => {
    requested = params[0];
    return [[{ name: 'plugin_fixture_storagecheck__present' }], []];
  } };
  const missing = await missingPluginTables(fake as never, [bundle]);
  assert.deepEqual(requested, ['plugin_fixture_storagecheck__present', 'plugin_fixture_storagecheck__absent']);
  assert.deepEqual(missing.get(bundle.id), ['plugin_fixture_storagecheck__absent']);
});

test('outbound requests honor declared origins, header rules and response limits', async () => {
  const bundle = parseBundle(serverExtension());
  const calls: string[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.credentials, 'omit');
    const headers = init?.headers as Headers;
    assert.equal(headers.get('authorization'), 'Bearer token');
    assert.equal(headers.get('user-agent'), 'CloseChat-Plugin/fixture.http@1.0.0');
    assert.equal(init?.body, '{"a":1}');
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
  }) as typeof fetch;
  const result = await fetchPluginResource(bundle, {
    url: 'https://api.example.com/v1/notify', method: 'POST', body: '{"a":1}',
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
  }, fakeFetch);
  assert.deepEqual(result, { status: 200, contentType: 'application/json', body: '{"ok":true}' });
  assert.equal(calls.length, 1);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://evil.example.com/x' }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'http://api.example.com/x' }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://user:pass@api.example.com/x' }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x#frag' }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x', headers: { cookie: 'a=b' } }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x', headers: { Accept: 'a', accept: 'b' } }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x', method: 'PUT' }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x', method: 'GET', body: 'x' }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x', method: 'POST', body: 'x'.repeat(4097) }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x', headers: { 'content-type': 'text/plain\r\nX: y' } }, fakeFetch), /plugin_input/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x' }, (async () => { throw Error('down'); }) as typeof fetch), /plugin_network/);
  await assert.rejects(fetchPluginResource(bundle, { url: 'https://api.example.com/x' }, (async () => new Response('x'.repeat(32769), { status: 200 })) as typeof fetch), /plugin_limit/);
  const noNetwork = parseBundle(serverExtension({ permissions: ['message.validate.v1', 'server.command.v1', 'http.route.v1', 'http.public.v1', 'server.task.v1'], server: { ...(serverExtension().server), network: undefined } }));
  await assert.rejects(fetchPluginResource(noNetwork, { url: 'https://api.example.com/x' }, fakeFetch), /plugin_invalid/);
});

test('the isolated host bridge replays network responses without native objects', async () => {
  const program = 'var CloseChatExtension={command:function(name,input,state,host){var r=host.network.fetch({url:"https://api.example.com/x"});return {output:r}}};';
  let calls = 0;
  const result = await invokeHostedCommand(program, 'handle', {}, null, async call => {
    assert.equal(call.method, 'network.fetch');
    calls++;
    return { status: 200, contentType: 'text/plain', body: 'ok' };
  }, { network: true });
  assert.equal(calls, 1);
  assert.deepEqual(result.output, { status: 200, contentType: 'text/plain', body: 'ok' });
});

test('scheduled tasks stay spaced, never overlap and report failures without stopping', async () => {
  let items = [{ enabled: true, bundle: { id: 'fixture.http', server: { tasks: [{ name: 'cleanup', every: 60, command: 'handle' }] } } }];
  const runs: (readonly [string, string, number])[] = [];
  const notes: [string, string, string | undefined][] = [];
  const releases: Array<() => void> = [];
  let fail = false;
  const host = {
    ready: true,
    async read() { return { items }; },
    runTask(pluginId: string, taskName: string, scheduledAt: number) {
      runs.push([pluginId, taskName, scheduledAt]);
      if (fail) return Promise.reject(Error('boom'));
      return new Promise<void>(resolve => { releases.push(resolve); });
    },
    async note(source: string, message: string, level?: 'info' | 'warning' | 'error') { notes.push([source, message, level]); },
  };
  const scheduler = startPluginScheduler(host, 1000, () => 0);
  await scheduler.tick(1000);
  assert.equal(runs.length, 0);
  await scheduler.tick(61000);
  assert.deepEqual(runs[0], ['fixture.http', 'cleanup', 61000]);
  await scheduler.tick(121000);
  assert.equal(runs.length, 1);
  releases.shift()!();
  await new Promise(resolve => setImmediate(resolve));
  await scheduler.tick(181000);
  assert.equal(runs.length, 2);
  releases.shift()!();
  await new Promise(resolve => setImmediate(resolve));
  fail = true;
  await scheduler.tick(241000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs.length, 3);
  assert.deepEqual(notes.map(n=>n[0]),Array(3).fill('fixture.http'));
  assert.match(notes[0]![1],/调度已登记/);
  assert.match(notes[1]![1],/跳过/);
  assert.match(notes[2]![1],/定时任务运行失败/);
  assert.equal(notes[2]![2], 'warning');
  items = [{ enabled: false, bundle: { id: 'fixture.http', server: { tasks: [{ name: 'cleanup', every: 60, command: 'handle' }] } } }];
  await scheduler.tick(301000);
  assert.match(notes[3]![1],/调度已移除/);
  items = [{ enabled: true, bundle: { id: 'fixture.http', server: { tasks: [{ name: 'cleanup', every: 60, command: 'handle' }] } } }];
  await scheduler.tick(361000);
  assert.equal(runs.length, 3);
  await scheduler.tick(421000);
  assert.equal(runs.length, 4);
});

test('actual guest stack frames survive QuickJS, asynchronous continuations and worker transport',async()=>{
  const program=[
    'function explode(input){throw Error(input.secret)}',
    'function nested(input){return explode(input)}',
    'var CloseChatExtension={activate:nested,command:function(n,input){return nested(input)},',
    'protect:async function(input){await Promise.resolve();return nested(input)},event:async function(input){return nested(input)}};',
  ].join('\n');
  const input={secret:'not_for_logs 123456'};
  const reject=(cause:unknown)=>{
    assert.equal((cause as Error).message,'plugin_execution');
    const frames=framesOf(cause);
    assert.match(frames[0]!,/^at explode \(plugin\.js:1:\d+\)$/);
    assert.match(frames[1]!,/^at nested \(plugin\.js:2:\d+\)$/);
    assert.ok(!JSON.stringify(cause).includes(input.secret));
    return true;
  };
  await assert.rejects(invoke(program,'activate',input),reject);
  await assert.rejects(invokeProtection(program,input,async()=>null),reject);
  await assert.rejects(invokePageEvent(program,input,async()=>null),reject);
  await assert.rejects(runIsolatedCommand(program,'read',input,null,async()=>null),reject);
  assert.deepEqual(sourceFrames('secret\nat test (https://example.com/?secret=1:2:3)\nat leak (plugin.js:9999:2)',program),[]);
  assert.deepEqual(sourceFrames('at secretText (plugin.js:2:1)',program),['at <anonymous> (plugin.js:1:1)']);
});

test('command worker isolates state, propagates bridge failures and recovers after interruption',async()=>{
  const program='var CloseChatExtension={command:function(n,input,state,host){if(input.loop)while(true){};globalThis.n=(globalThis.n||0)+1;return {output:[globalThis.n,host.rpc.discover()]}}};';
  const run=(input:unknown)=>runIsolatedCommand(program,'inspect',input,null,async call=>{
    assert.equal(call.method,'rpc.discover');
    return ['fixture.service'];
  });
  for(let i=0;i<4;i++)assert.deepEqual((await run({})).output,[1,['fixture.service']]);
  await assert.rejects(run({loop:true}),/plugin_execution/);
  await assert.rejects(runIsolatedCommand(program,'inspect',{},null,async()=>{throw Error('plugin_rpc_denied');}),/plugin_rpc_denied/);
  assert.deepEqual((await run({})).output,[1,['fixture.service']]);
});

test('scheduler cancels withdrawn grants, reorders changed versions and stops pending work',async()=>{
  const signals:AbortSignal[]=[];
  const bundle={id:'fixture.clock',version:'1.0.0',server:{tasks:[{name:'run',command:'main',every:30}]}};
  const entry={enabled:true,policy:'optional',bundle};
  const scheduler=startPluginScheduler({
    ready:true,read:async()=>({items:[entry]}),note:async()=>{},
    runTask:async(_id,_name,_at,signal)=>{
      signals.push(signal!);
      await new Promise<void>(resolve=>signal!.addEventListener('abort',()=>resolve(),{once:true}));
    }
  });
  await scheduler.tick(0);await scheduler.tick(30000);
  bundle.version='1.1.0';
  await scheduler.tick(32000);
  assert.equal(signals[0]?.aborted,true);
  await scheduler.tick(60000);
  assert.equal(signals.length,1);
  await scheduler.tick(62000);
  entry.policy='forbidden';
  await scheduler.tick(63000);
  assert.equal(signals[1]?.aborted,true);
  entry.policy='optional';
  await scheduler.tick(64000);await scheduler.tick(94000);
  scheduler.stop();
  assert.equal(signals[2]?.aborted,true);
});

test('blank author project produces an independent two-sided guard and checks both engine ranges',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'plugin-author-'));
  try{
    assert.throws(()=>createPlugin(dir,'closechat.reserved'));
    createPlugin(dir,'paper.delivery');
    for (const file of ['LICENSE', 'COPYING.LESSER']) {
      assert.deepEqual(readFileSync(join(dir, 'sdk', file)), readFileSync(new URL('../../'+file, import.meta.url)));
    }
    assert.throws(()=>createPlugin(dir,'paper.other'),/overwrite/);
    await compile(dir);
    const bundle=packageToBundle(readFileSync(join(dir,'dist','closechat.plugin.ccplug')));
    assert.equal(bundle.id,'paper.delivery');
    assert.ok(bundle.client!.surfaces![0]!.html!.includes('签收口令'));
    assert.equal((await activateClient(bundle)).interactions?.items.length,3);
    assert.equal(await invoke(bundle.server!.program!,'inspect',{sender:'peer',settings:{owner:'owner',tag:'abc'},text:'[abc] ok'}),true);
    assert.deepEqual(compatibilityReport(bundle).results.map(row=>row.accepted),[false,true,true,false,false]);
    assert.throws(()=>parseBundle({...bundle,permissions:bundle.permissions.filter(p=>p!=='auth.password.v1')}));
    assert.throws(()=>parseBundle({...bundle,access:{...bundle.access,table:'other'}}));
    assert.throws(()=>parseBundle({...bundle,engines:{server:'^2.0.0'}}),/plugin_incompatible/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
