/** Compare an extracted CloseChat release with the checkout that built it. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length) {
  throw new Error('Usage: node check-package.mjs <extracted-release-root>');
}
const root = resolve(directory);
const read = file => readFileSync(join(root, file));
const json = file => JSON.parse(read(file).toString('utf8'));
const source = file => readFileSync(join(checkout, file));

for (const file of [
  'LICENSE', 'COPYING.LESSER', 'LICENSING.md', '.env.example',
  'plugins/dist/index.json', 'stickers/dist/index.json',
]) {
  assert(read(file).equals(source(file)), 'Different from checkout: ' + file);
}
for (const name of ['', 'packages/frontend/', 'packages/api-server/', 'packages/shared/', 'packages/ws-server/']) {
  const file = name + 'package.json';
  const actual = json(file);
  const expected = JSON.parse(source(file).toString('utf8'));
  expected.version = JSON.parse(source('package.json').toString('utf8')).version;
  for (const key of ['name', 'version', 'license']) {
    assert(expected[key] && actual[key] === expected[key], file + ' differs at ' + key);
  }
}
const manifest = json('package.json');
const lock = 'pnpm-lock.yaml';
if (manifest.clctPlatform === 'windows') {
  // Only the two development importers are omitted. Check all remaining bytes, including snapshots.
  const sourceLock = source(lock).toString('utf8').replaceAll('\r\n', '\n');
  const expected = sourceLock.replace(/^  (?:dev\/sticker-kit|packages\/frontend):\n(?:    [^\n]*\n|\n)*/gm, '');
  assert(read(lock).equals(Buffer.from(expected)), 'Unexpected Windows lockfile changes');
} else {
  assert(read(lock).equals(source(lock)), 'Different from checkout: ' + lock);
}
const packs = json('stickers/dist/index.json');
for (const { sha256 } of packs) {
  assert.match(sha256, /^[a-f0-9]{64}$/);
  const data = read('stickers/dist/' + sha256 + '.ccpack');
  assert.equal(createHash('sha256').update(data).digest('hex'), sha256, 'Sticker archive digest mismatch');
}
console.log('CloseChat', manifest.version, 'source manifests and licenses match, sticker packs:', packs.length);
