/** Source distribution. Preserve relative imports without packaging the host or the author's packs. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packZip, unpackZip } from '../../packages/shared/src/stored-zip.ts';
import { hash } from '../../packages/shared/src/sticker-format.ts';
import { publish } from '../../dev/sticker-kit/compiler.mjs';

const root = join(import.meta.dirname, '../..');
const read = name => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n');
const pkg = JSON.parse(read('dev/sticker-kit/package.json'));
const host = JSON.parse(read('package.json'));
if (pkg.packageManager !== host.packageManager) throw Error('贴纸开发工具与工作区的 pnpm 版本不一致');
pkg.version = host.version;
for (const key of Object.keys(pkg.scripts)) {
  pkg.scripts[key] = pkg.scripts[key].replace('node cli.mjs', 'node dev/sticker-kit/cli.mjs');
}
const files = new Map([['package.json', JSON.stringify(pkg, null, 2) + '\n']]);
files.set('pnpm-lock.yaml', read('dev/sticker-kit/pnpm-lock.yaml'));
for (const path of [
  'dev/sticker-kit/cli.mjs', 'dev/sticker-kit/compiler.mjs', 'dev/sticker-kit/preview.mjs',
  'dev/sticker-kit/watch.mjs', 'dev/sticker-kit/default.json',
  'dev/sticker-kit/web/index.html', 'dev/sticker-kit/web/app.js',
  'dev/sticker-kit/web/style.css', 'dev/sticker-kit/web/mark.svg',
  'packages/shared/src/stored-zip.ts', 'packages/shared/src/sticker-format.ts',
  'docs/stickers/AUTHORING.md', 'docs/stickers/FORMAT.md', 'docs/stickers/REACTIONS.md', 'LICENSE', 'COPYING.LESSER'
]) files.set(path, read(path));
files.set('START.md', '# CloseChat 贴纸开发工具\n\n[从第一张贴纸开始](docs/stickers/AUTHORING.md)\n\n' +
  '工具采用 [GPLv3](LICENSE)，packages/shared 下的共享库采用 [LGPLv3](COPYING.LESSER)。\n');
const limits = { entries: 32, bytes: 2 * 1024 * 1024 };
const zip = Buffer.from(packZip(files, limits));
const path = publish(join(root, '.local'), 'closechat-sticker-kit.zip', zip);
const actual = unpackZip(readFileSync(path), limits);
for (const [name, text] of files) {
  if (!Buffer.from(text).equals(actual.get(name))) throw Error('导出内容不一致 ' + name);
}
console.log(path, 'SHA-256', hash(zip));
