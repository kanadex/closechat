#!/usr/bin/env node
/** Work on a single pack without starting CloseChat or writing its catalog. */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { packId, packLimits, readArchive, hash } from '../../packages/shared/src/sticker-format.ts';
import { compilePack, publish } from './compiler.mjs';
import { serve, writePreview } from './preview.mjs';

const usage = `贴纸开发工具
  init <新目录>
  dev <源目录> [--port 端口]
  check <源目录或 .ccpack>
  build <源目录> [--out 输出目录]
  build-legacy <源目录> [--out 输出目录]
  preview <源目录或 .ccpack> [--out 新目录]`;

function createProject(directory) {
  const id = basename(directory);
  if (!packId.test(id)) throw Error('目录名须以小写字母或数字开头，允许连字符，最多 63 个字符');
  mkdirSync(directory);
  mkdirSync(join(directory, 'json'));
  mkdirSync(join(directory, 'thumbs'));
  const write = (file, value) => writeFileSync(join(directory, file), JSON.stringify(value, null, 2) + '\n');
  write('manifest.json', {
    version: '1.0.0', title: id, groups: ['基础'], primary: ['bounce'],
    items: [{ id: 'bounce', name: '弹跳', group: 0 }]
  });
  writeFileSync(join(directory, 'CREDITS.md'), '# ' + id + '\n\n示例动画与封面由 CloseChat 贴纸开发工具生成。\n');
  const fixed = k => ({ a: 0, k });
  const key = (t, y, start, end) => ({
    t, s: [256, y], o: { x: [0.33], y: [start] }, i: { x: [0.67], y: [end] }
  });
  write('json/bounce.json', {
    v: '5.12.2', w: 512, h: 512, fr: 60, ip: 0, op: 60, assets: [],
    layers: [{
      ty: 4, ind: 1, ip: 0, op: 60, st: 0, sr: 1,
      ks: {
        o: fixed(100), r: fixed(0), a: fixed([0, 0]), s: fixed([100, 100]),
        p: { a: 1, k: [key(0, 136, 0, 0.33), key(30, 376, 0.67, 1), { t: 60, s: [256, 136] }] }
      },
      shapes: [
        { ty: 'el', d: 1, p: fixed([0, 0]), s: fixed([216, 216]) },
        { ty: 'fl', c: fixed([1, 0.718, 0.157, 1]), o: fixed(100), r: 1 }
      ]
    }]
  });
  writeFileSync(join(directory, 'thumbs/bounce.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">\n' +
    '  <circle cx="256" cy="136" r="108" fill="#ffb728"/>\n</svg>\n');
  console.log(directory);
}

function openFile(path) {
  if (statSync(path).size > packLimits.bytes) throw Error('sticker_archive_limit');
  const archive = readFileSync(path);
  const { manifest, files } = readArchive(archive);
  return { archive, manifest, files, revision: hash(archive) };
}

async function main(args) {
  const [command, path, option, value] = args;
  if (!command || command === '--help') return console.log(usage);
  const flags = new Map([['dev', '--port'], ['build', '--out'], ['build-legacy', '--out'], ['preview', '--out']]);
  if (!path || (args.length !== 2 && !(args.length === 4 && flags.get(command) === option && value)))
    throw Error(usage);
  const root = resolve(path);
  if (command === 'init') return createProject(root);
  if (command === 'dev') {
    if (value && (!/^\d{1,5}$/.test(value) || Number(value) > 65535)) throw Error(usage);
    const server = await serve(root, Number(value ?? 0));
    console.log('http://127.0.0.1:' + server.address().port + '/');
    return;
  }
  const build = command === 'build' || command === 'build-legacy';
  if (!build && !['check', 'preview'].includes(command)) throw Error(usage);
  const result = !build && statSync(root).isFile() ? openFile(root)
    : await compilePack(root, undefined, undefined, { legacy: command === 'build-legacy' });
  const { manifest, archive, revision } = result;
  console.log(manifest.id, manifest.version, manifest.items.length, 'SHA-256', revision);
  if (build) {
    console.log(publish(resolve(value || 'dist'), revision + '.ccpack', archive));
  } else if (command === 'preview') {
    const target = resolve(value || join('dist', manifest.id + '-' + revision.slice(0, 12)));
    console.log(writePreview(result, target));
  }
}

try {
  await main(process.argv.slice(2).filter(arg => arg !== '--'));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
