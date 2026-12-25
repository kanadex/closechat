/** Build a content-addressed archive for each source directory. Publish the index last. */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { packZip } from '../../packages/shared/src/stored-zip.ts';
import { hash, loadPacks, openPack, packId, packLimits } from '../../packages/api-server/src/media/sticker-archive.ts';
import { verifyImageVariant } from '../../packages/api-server/src/media/images.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const sharp = createRequire(join(root,'packages/api-server/package.json'))('sharp');
const sources = join(root, 'stickers/builtin');
const output = join(root, 'stickers/dist');
const index = [];
mkdirSync(output, { recursive: true });
function publish(name, data) {
  const path = join(output, name);
  writeFileSync(path + '.' + process.pid, data);
  renameSync(path + '.' + process.pid, path);
}
for (const id of readdirSync(sources).sort()) {
  if (!packId.test(id)) throw Error('invalid_sticker_directory');
  const dir = join(sources, id);
  const read = name => readFileSync(join(dir, name), 'utf8').replaceAll('\r\n', '\n');
  const { version, title, groups, primary, items } = JSON.parse(read('manifest.json'));
  const manifest = { format: 1, id, version, title, groups, primary, items: [] };
  const files = new Map([['CREDITS.md', read('CREDITS.md')]]);
  for (const item of items) {
    const { id, group, symbol, name } = item;
    if (!packId.test(id)) throw Error('invalid_sticker_id');
    const json = Buffer.from(JSON.stringify(JSON.parse(read('json/' + id + '.json'))));
    let original = gzipSync(json, {level:9});
    if (original.length > 65536) {
      const { gzipAsync } = await import('@gfx/zopfli');
      original = Buffer.from(await gzipAsync(json, {numiterations: 15}));
    }
    if (!gunzipSync(original).equals(json)) throw Error('sticker_compression');
    const svg = read('thumbs/' + id + '.svg');
    if (/<!DOCTYPE|<script|<image|<foreignObject|href\s*=\s*["'](?!#)/i.test(svg)) throw Error('invalid_sticker_cover');
    const preview = await sharp(Buffer.from(svg)).resize(160,160).webp({quality:90}).toBuffer();
    const outline = await verifyImageVariant(preview, {}, 'preview', true);
    if (!outline) throw Error('missing_outline: ' + id);
    files.set(id + '.tgs', original);
    files.set(id + '.webp', preview);
    manifest.items.push({id, group, symbol, name, original:hash(original), preview:hash(preview), outline:outline.toString('base64')});
  }
  files.set('manifest.json', JSON.stringify(manifest));
  const bytes = Buffer.from(packZip(files, packLimits));
  const {summary} = openPack(bytes);
  publish(summary.revision + '.ccpack', bytes);
  index.push({id,version,sha256:summary.revision});
  console.log('[stickers] ' + id + ' ' + version + ' · ' + items.length + ' · ' + summary.revision);
}
if (!index.length) throw Error('missing_sticker_sources');
publish('index.json', JSON.stringify(index, null, 2) + '\n');
loadPacks(output);
