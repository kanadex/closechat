/** Build a content-addressed archive for each source directory. Publish the index last. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadPacks, packId } from '../../packages/api-server/src/media/sticker-archive.ts';
import { compilePack, publish } from '../../dev/sticker-kit/compiler.mjs';

const sources = join(import.meta.dirname, '../../stickers/builtin');
const output = join(import.meta.dirname, '../../stickers/dist');
const index = [];
for (const id of readdirSync(sources).sort()) {
  if (!packId.test(id)) throw Error('invalid_sticker_directory');
  const { manifest, revision, archive } = await compilePack(join(sources, id));
  publish(output, revision + '.ccpack', archive);
  index.push({ id, version: manifest.version, sha256: revision });
  console.log('[stickers]', id, manifest.version, manifest.items.length, revision);
}
if (!index.length) throw Error('missing_sticker_sources');
publish(output, 'index.json', JSON.stringify(index, null, 2) + '\n');
loadPacks(output);
