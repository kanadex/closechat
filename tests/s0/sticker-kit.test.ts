/** Exercise the author's CLI and the actual catalog reader on a pack outside the workspace. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { compilePack } from '../../dev/sticker-kit/compiler.mjs';
import { serve, snapshot } from '../../dev/sticker-kit/preview.mjs';
import { loadPacks, openPack, hash, packLimits } from '../../packages/api-server/src/media/sticker-archive.ts';
import { StickerPacks } from '../../packages/api-server/src/media/sticker-packs.ts';
import { MediaStorage, LocalMediaStore } from '../../packages/api-server/src/media/storage.ts';
import { readArchive } from '../../packages/shared/src/sticker-format.ts';
import { packZip, unpackZip } from '../../packages/shared/src/stored-zip.ts';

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
test('kit: reaction tracks, independent stop pose, legacy output and preview match the host archive', async t => {
  const directory = mkdtempSync(join(tmpdir(),'clct-kit-reactions-'));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  const root = join(directory,'test-set');
  mkdirSync(root);
  const doc = JSON.parse(readFileSync(new URL('../../dev/sticker-kit/default.json', import.meta.url),'utf8'));
  const write = (file:string, data:unknown) => writeFileSync(join(root, file),
  typeof data === 'string' ? data : JSON.stringify(data));
  const effect = (nm:string) => ({...doc, nm});
  const item = 'around'; // A legitimate sticker id must not collide with the fallback.
  for (const part of ['json', 'thumbs', 'around', 'center']) mkdirSync(join(root, part));
  write('manifest.json', {version:'1.0.0',title:'Fixture',groups:['Test'],primary:[item],
    items:[{id:item,group:0,name:'Test'}]});
  write('CREDITS.md','Fixture');
  write('json/around.json',effect('base'));
  write('thumbs/around.svg','<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><circle cx="256" cy="256" r="144"/></svg>');
  const plain = await compilePack(root);
  const source = JSON.parse(readFileSync(join(root,'manifest.json'),'utf8'));
  source.items[0].restFrame=doc.op;
  write('manifest.json',source);
  await assert.rejects(compilePack(root),/rest_frame/);
  source.items[0].restFrame=doc.op-1;
  write('manifest.json',source);
  const posed=await compilePack(root);
  assert.equal(snapshot(posed,false).catalog.items[0].restFrame,doc.op-1);
  assert.equal(readArchive(posed.archive).manifest.items[0].restFrame,doc.op-1);
  delete source.items[0].restFrame;
  write('manifest.json',source);
  assert.equal(readArchive(plain.archive).manifest.format, 1);
  assert(snapshot(plain,false).catalog.aroundDefault.bytes > 0);
  write('center/around.json',effect('button'));
  const fallback = await compilePack(root);
  const {assets,aroundDefault} = readArchive(fallback.archive);
  assert.equal(assets[0]!.around,aroundDefault);
  assert.notDeepEqual(assets[0]!.center,assets[0]!.original);
  write('around/_default.json',effect('generic'));
  write('around/around.json',effect('custom'));
  const pack = await compilePack(root, fallback.cache);
  assert.equal(pack.manifest.format,2);
  assert.notEqual(pack.manifest.aroundDefault,fallback.manifest.aroundDefault);
  assert.equal(pack.cache.get('json/around.json'),fallback.cache.get('json/around.json'));
  assert.deepEqual((await compilePack(root,pack.cache,null,{legacy:true})).archive,plain.archive);
  const {catalog,downloads} = snapshot(pack,false);
  const offline = snapshot(pack,true).catalog;
  for (const field of ['around','center']) {
    const bytes = downloads.get(catalog.items[0][field].tgs);
    assert.equal(hash(bytes),pack.manifest.items[0][field]);
    assert.deepEqual(Buffer.from(offline.items[0][field].tgs.split(',')[1],'base64'),bytes);
    const altered = new Map(pack.files);
    altered.set(field+'/around.tgs',altered.get('around.tgs')!);
    assert.throws(()=>readArchive(Buffer.from(packZip(altered,packLimits))),/effect_digest/);
  }
  write('around/unknown.json',doc);
  await assert.rejects(compilePack(root),/unknown.json/);
  rmSync(join(root,'around/unknown.json'));
  write('center/around.json',{...doc,fr:30});
  await assert.rejects(compilePack(root),/center\/around.json/);
  write('center/around.json',effect('button'));
  const host = openPack(pack.archive);
  const reaction = host.summary.featured[0]!.reaction!;
  assert.equal(reaction.restFrame,doc.op-1);
  assert.equal(host.effects.size,2);
  assert.equal(hash(host.effects.get(reaction.around)!),pack.manifest.items[0].around);
  assert.equal(hash(host.effects.get(reaction.center!)!),pack.manifest.items[0].center);
  assert.equal(host.summary.featured[0]!.id,openPack(plain.archive).summary.featured[0]!.id);
  assert.ok(openPack(plain.archive).summary.featured[0]!.reaction?.around);

  // A catalogue replacement changes only the addressed tracks that changed.
  const dist = join(directory,'shipped');
  mkdirSync(dist);
  const index = (revision:string) => {
    const tmp = join(dist,'index.tmp');
    writeFileSync(tmp,JSON.stringify([{id:'test-set',version:'1.0.0',sha256:revision}]));
    renameSync(tmp,join(dist,'index.json'));
  };
  const publish = (archive:Buffer) => {
    const revision = hash(archive);
    writeFileSync(join(dist,revision+'.ccpack'),archive);
    index(revision);
  };
  publish(fallback.archive);
  const replica = new LocalMediaStore(join(directory,'replica'));
  const storage = new MediaStorage(replica);
  const service = new StickerPacks({} as ConstructorParameters<typeof StickerPacks>[0],storage,Buffer.alloc(32,8),dist);
  try {
    service.warm();
    const id = host.summary.featured[0]!.id;
    const before = service.sticker(id)!.reaction!.around;
    const base = await service.download(id,'original');
    const old = await service.download(before,'original');
    assert.notEqual(hash(old.bytes),before.slice(5));
    const object = old.key_prefix+'/original.enc';
    assert.deepEqual(await replica.get(object,old.info.size),old.bytes);
    await replica.delete(object);
    assert.equal((await service.download(before,'original','read')).info.sha256,old.info.sha256);
    assert.deepEqual(await replica.get(object,old.info.size),old.bytes);
    index('f'.repeat(64));
    assert.throws(()=>service.reload());
    assert.equal(service.sticker(id)!.reaction!.around,before);
    let changes = 0;
    let complete!:()=>void;
    const changed = new Promise<void>(resolve=>{complete=resolve;});
    service.follow(async ()=>{ changes++; complete(); });
    publish(pack.archive);
    const timeout = setTimeout(()=>complete(),4000);
    await changed;
    clearTimeout(timeout);
    assert.equal(changes,1);
    assert.equal(service.reload(),false);
    assert.equal(service.sticker(id)!.reaction!.around,reaction.around);
    assert.equal((await service.download(id,'original')).info.sha256,base.info.sha256);
    assert.notEqual((await service.download(reaction.around,'original')).info.sha256,old.info.sha256);
    await assert.rejects(service.download(before,'original'),/not_found/);
    await assert.rejects(service.download(reaction.around,'preview'),/not_found/);
    publish(fallback.archive);
    assert.equal(service.reload(),true);
    assert.equal((await service.download(before,'original')).info.sha256,old.info.sha256);
  } finally {
    await service.close();
    await storage.close();
  }
});
