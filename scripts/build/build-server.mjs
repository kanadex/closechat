/*
 * Compiles the chat and administration processes into self-contained ESM bundles under
 * packages/api-server/dist. Workspace packages (@closechat/shared, @closechat/ws-server)
 * are inlined; npm dependencies, including the native argon2 and sharp, stay external and
 * are installed on the target machine. Development keeps running the TypeScript sources.
 */
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Only the runtime package's own dependencies stay external: they are installed on the
// target machine and resolved from the deployed workspace. Dependencies of the
// inlined workspace packages (for example ws and zod) are bundled here, because the
// deployment manifest lists them nowhere.
const bundled = new Set(['@closechat/shared', '@closechat/ws-server', '@closechat/frontend']);
const external = Object.keys(JSON.parse(readFileSync(join(root, 'packages', 'api-server', 'package.json'), 'utf8')).dependencies ?? {})
  .filter(name => !bundled.has(name));

const entries = {
  cli: 'packages/api-server/src/operations/cli.ts',
  server: 'packages/api-server/src/server.ts',
  'plugin-worker': 'packages/api-server/src/plugins/command-worker.ts',
  'admin-server': 'packages/api-server/src/admin/admin-server.ts',
  'schema-cli': 'packages/api-server/src/schema-cli.ts',
  'reset-mfa-cli': 'packages/api-server/src/admin/reset-mfa-cli.ts',
};

const checkOnly = process.argv.includes('--check');
if (!checkOnly) execFileSync(process.execPath,[join(root,'scripts/build/plugins.mjs')],{stdio:'inherit'});
if (!checkOnly) execFileSync(process.execPath,[join(root,'scripts/build/stickers.mjs')],{stdio:'inherit'});

// esbuild never deletes stale output; a renamed entry would otherwise stay in the archive.
if (!checkOnly) rmSync(join(root, 'packages/api-server/dist'), { recursive: true, force: true });

const { metafile, outputFiles } = await build({
  write: !checkOnly,
  metafile: true,
  absWorkingDir: root,
  entryPoints: entries,
  outdir: 'packages/api-server/dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  logLevel: 'info',
  external: external.filter(name=>name !== 'ipaddr.js'),
  // The bundles run from dist inside their own package, so import.meta.url resolves the
  // workspace root exactly as it does from src.
  // Bundled CommonJS dependencies still call require() for built-ins such as events.
  // Defining require in the ESM prologue keeps those calls working without CJS output.
  banner: { js: "import { createRequire as __closechatRequire } from 'node:module';\nconst require = __closechatRequire(import.meta.url);" },

});

// The release launcher checks the actual external entry points (including
// subpaths such as ip2region/node) before loading any application module.
const runtimeImports = new Map();
// 用构建依赖图检查进程边界，不在压缩产物中猜测函数名
for (const [output, metadata] of Object.entries(metafile.outputs)) {
  if (!metadata.entryPoint) continue;
  for (const item of metadata.imports) {
    if (!item.external || isBuiltin(item.path)) continue;
    // ws probes these optional native accelerators in try/catch.
    if (item.kind === 'require-call' && ['bufferutil', 'utf-8-validate'].includes(item.path)) continue;
    const mode = item.kind === 'require-call' ? 'require' : 'import';
    if (!external.some(name => item.path === name || item.path.startsWith(name + '/'))) {
      throw Error('undeclared runtime dependency: ' + item.path);
    }
    runtimeImports.set(mode + ':' + item.path, [mode, item.path]);
  }
  const inputs = Object.keys(metadata.inputs);
  const operations = inputs.some(file => file.startsWith('packages/api-server/src/operations/'));
  if (operations !== (metadata.entryPoint === entries.cli)) throw Error('unexpected operations dependency: ' + output);
  const chatPlugins = inputs.includes('packages/api-server/src/plugins/host.ts');
  if (chatPlugins !== (metadata.entryPoint === entries.server)) throw new Error('unexpected chat plugin host dependency: ' + output);
  if (inputs.some(input => input.startsWith('plugins/'))) throw new Error('plugin source in host: ' + output);
  if ([entries.server,entries['admin-server']].includes(metadata.entryPoint) && !inputs.includes('packages/plugin-loader/registry.ts')) throw new Error('missing plugin registry: ' + output);
  // The chat process bundles the WebAssembly runtime so a production install with --prod still loads external plugins.
  const isolated = inputs.some(file => file.includes('quickjs-emscripten-core') || file.includes('@jitl+quickjs-singlefile-mjs-release-sync'));
  if (isolated !== [entries.server,entries['plugin-worker']].includes(metadata.entryPoint)) throw new Error('unexpected isolated plugin runtime dependency: ' + output);
  const usesSearch = Object.keys(metadata.inputs).some(file => file.startsWith('packages/api-server/src/search/'));
  if (usesSearch !== (metadata.entryPoint === entries.server)) throw new Error('unexpected search dependency: ' + output);
}

const verify = Object.keys(entries)
  .map(name => {
    const file = join(root, 'packages/api-server/dist', name + '.js');
    if (!checkOnly) return readFileSync(file, 'utf8');
    const output = outputFiles.find(entry => entry.path === file);
    if (!output) throw new Error('missing build output: ' + name);
    return output.text;
  });
for (const [index, source] of verify.entries()) {
  if (/from\s+["']\.{1,2}\//.test(source) || /from\s+["']@closechat\/.*\.ts["']/.test(source)) {
    throw new Error('bundle still imports relative sources: ' + Object.keys(entries)[index]);
  }
}
if (!checkOnly) writeFileSync(join(root, 'packages/api-server/dist/runtime-imports.json'),
  JSON.stringify([...runtimeImports.values()].sort(), null, 2) + '\n');
console.log('[build:server] ' + (checkOnly ? 'verified in memory: ' : 'dist ready: ') + Object.keys(entries).join(', '));
