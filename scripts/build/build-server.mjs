/*
 * Compiles the chat and administration processes into self-contained ESM bundles under
 * packages/api-server/dist. Workspace packages (@closechat/shared, @closechat/ws-server)
 * are inlined; npm dependencies, including the native argon2 and sharp, stay external and
 * are installed on the target machine. Development keeps running the TypeScript sources.
 */
import { build } from 'esbuild';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Only the runtime package's own dependencies stay external: they are installed on the
// target machine and resolved from packages/api-server/node_modules. Dependencies of the
// inlined workspace packages (for example ws and zod) are bundled here, because the
// deployment manifest lists them nowhere.
const bundled = new Set(['@closechat/shared', '@closechat/ws-server', '@closechat/frontend']);
const external = Object.keys(JSON.parse(readFileSync(join(root, 'packages', 'api-server', 'package.json'), 'utf8')).dependencies ?? {})
  .filter(name => !bundled.has(name));

const entries = {
  server: 'packages/api-server/src/server.ts',
  'admin-server': 'packages/api-server/src/admin/admin-server.ts',
  'schema-cli': 'packages/api-server/src/schema-cli.ts',
  'reset-mfa-cli': 'packages/api-server/src/admin/reset-mfa-cli.ts',
};

// esbuild never deletes stale output; a renamed entry would otherwise stay in the archive.
const checkOnly = process.argv.includes('--check');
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
  external,
  // The bundles run from dist inside their own package, so import.meta.url resolves the
  // workspace root exactly as it does from src.
  // Bundled CommonJS dependencies still call require() for built-ins such as events.
  // Defining require in the ESM prologue keeps those calls working without CJS output.
  banner: { js: "import { createRequire as __closechatRequire } from 'node:module';\nconst require = __closechatRequire(import.meta.url);" },

});

// 用构建依赖图检查进程边界，不在压缩产物中猜测函数名
for (const [output, metadata] of Object.entries(metafile.outputs)) {
  if (!metadata.entryPoint) continue;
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
console.log('[build:server] ' + (checkOnly ? 'verified in memory: ' : 'dist ready: ') + Object.keys(entries).join(', '));
