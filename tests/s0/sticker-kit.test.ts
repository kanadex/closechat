/** Exercise the author's CLI and the actual catalog reader on a pack outside the workspace. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { compilePack } from '../../dev/sticker-kit/compiler.mjs';
import { serve } from '../../dev/sticker-kit/preview.mjs';
import { loadPacks, openPack, hash, packLimits } from '../../packages/api-server/src/media/sticker-archive.ts';
import { unpackZip } from '../../packages/shared/src/stored-zip.ts';

function project(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'clct-kit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cli = resolve('dev/sticker-kit/cli.mjs');
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { cwd: directory, stdio: 'pipe' });
  const root = join(directory, 'paper');
  run('init', root);
  return { root, directory, run };
}

test('kit: single-pack build is reproducible, data-only and accepted by the host', async t => {
  const { root, directory, run } = project(t);
  const output = join(directory, 'dist');
  assert.throws(() => run('init', root), /EEXIST/);
  run('build', root);
  const [name] = readdirSync(output);
  const bytes = readFileSync(join(output, name!));
  const sha256 = hash(bytes);
  assert.equal(name, sha256 + '.ccpack');
  assert.deepEqual((await compilePack(root)).archive, bytes);
  assert.deepEqual([...unpackZip(bytes, packLimits).keys()].sort(),
    ['CREDITS.md', 'bounce.tgs', 'bounce.webp', 'manifest.json']);
  const { summary } = openPack(bytes);
  assert.equal(summary.featured[0]!.lottie?.alt, '[弹跳]');
  writeFileSync(join(output, 'index.json'), JSON.stringify([{ id: 'paper', version: '1.0.0', sha256 }]));
  assert.deepEqual(loadPacks(output).catalog.get('paper'), summary);
  const review = join(directory, 'review');
  run('preview', join(output, name!), '--out', review);
  assert.deepEqual(readFileSync(join(review, name!)), bytes);
  assert.ok(readFileSync(join(review, 'lottie.LICENSE.md')).length);
  assert.match(readFileSync(join(review, 'catalog.js'), 'utf8'), /data:image\/webp;base64/);
  assert.throws(() => run('preview', root, '--out', review), /EEXIST/);
});

test('kit: invalid edits identify the source and cannot publish an inconsistent archive', async t => {
  const { root } = project(t);
  const path = join(root, 'manifest.json');
  const source = JSON.parse(readFileSync(path, 'utf8'));
  for (const [edit, pattern] of [
    [{ primary: ['missing'] }, /invalid_sticker_primary/],
    [{ items: [source.items[0], source.items[0]] }, /invalid_sticker_item/],
    [{ items: [{ ...source.items[0], id: '../escape' }] }, /invalid_sticker_item/],
    [{ groups: ['one', 'two'] }, /empty_sticker_group/]
  ] as const) {
    writeFileSync(path, JSON.stringify({ ...source, ...edit }));
    await assert.rejects(compilePack(root), pattern);
  }
  writeFileSync(path, JSON.stringify(source));
  const file = join(root, 'json/bounce.json');
  const json = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(json), op: 181 }));
  await assert.rejects(compilePack(root), /json\/bounce.json.*invalid_sticker_animation/);
  writeFileSync(file, json);
  writeFileSync(join(root, 'thumbs/bounce.svg'), '<svg><image/></svg>');
  await assert.rejects(compilePack(root), /thumbs\/bounce.svg.*invalid_sticker_cover/);
});

test('kit: atomic saves reuse untouched assets and produce a fresh revision', async t => {
  const { root } = project(t);
  const before = await compilePack(root);
  const file = join(root, 'json/bounce.json');
  const json = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file + '.tmp', JSON.stringify({ ...json, op: 32 }));
  renameSync(file + '.tmp', file);
  const after = await compilePack(root, before.cache);
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.cache.get('thumbs/bounce.svg'), before.cache.get('thumbs/bounce.svg'));
  assert.deepEqual(after.archive, (await compilePack(root)).archive);
});

test('kit: live preview serves only the compiled snapshot on loopback', async t => {
  const { root } = project(t);
  const server = await serve(root);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const stream = await fetch(base + '/events', { signal: AbortSignal.timeout(10000) });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  while (!received.includes('"revision"')) {
    const { value, done } = await reader.read();
    assert.ok(!done);
    received += value;
  }
  await reader.cancel();
  const { revision, manifest } = await compilePack(root);
  assert.ok(received.includes(revision));
  for (const path of ['/manifest.json', '/json/bounce.json', '/thumbs/bounce.svg', '/.env', '/cli.mjs'])
    assert.equal((await fetch(base + path)).status, 404);
  assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  assert.equal((await fetch(base, { headers: { Origin: 'https://example.org' } })).status, 403);
  const preview = manifest.items[0].preview;
  assert.equal(hash(new Uint8Array(await (await fetch(base + '/' + preview + '.webp')).arrayBuffer())), preview);
  assert.equal(hash(new Uint8Array(await (await fetch(base + '/' + revision + '.ccpack')).arrayBuffer())), revision);
});
