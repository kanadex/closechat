/** Compile one source directory. The catalog builder and live preview share these exact bytes. */
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import {
  encodeOutline, hash, packLimits, readArchive, validateAnimation, validateManifest
} from '../../packages/shared/src/sticker-format.ts';
import { packZip } from '../../packages/shared/src/stored-zip.ts';

function readText(root, file) {
  const path = join(root, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error('请使用不超过 8 MiB 的普通文件');
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

async function compress(text) {
  const json = Buffer.from(JSON.stringify(JSON.parse(text)));
  if (json.length > 1024 * 1024) throw Error('精简后的 JSON 超过 1 MiB');
  let original = gzipSync(json, { level: 9 });
  if (original.length > 65536) {
    const { gzipAsync } = await import('@gfx/zopfli');
    original = Buffer.from(await gzipAsync(json, { numiterations: 15 }));
  }
  if (!gunzipSync(original).equals(json)) throw Error('sticker_compression');
  const { op } = validateAnimation(original);
  return { original, frames: op, digest: hash(original) };
}

async function render(svg) {
  if (/<!DOCTYPE|<script|<image|<foreignObject|href\s*=\s*["'](?!#)/i.test(svg))
    throw Error('invalid_sticker_cover');
  const preview = await sharp(Buffer.from(svg)).resize(160, 160).webp({ quality: 90 }).toBuffer();
  const image = sharp(preview, { failOn: 'warning' });
  if (!(await image.metadata()).hasAlpha) throw Error('封面需要透明背景');
  const alpha = await image.resize(24, 24, { fit: 'fill' }).extractChannel('alpha').raw().toBuffer();
  const outline = encodeOutline(alpha);
  if (!outline) throw Error('封面缩至 24 × 24 后须能区分图形和透明背景');
  return { preview, outline: outline.toString('base64'), digest: hash(preview) };
}

// Content hashes also detect atomic saves that preserve file length and modification time.
export async function compilePack(root, previous = new Map(), progress) {
  const cache = new Map();
  let file = 'manifest.json';
  async function convert(path, transform) {
    file = path;
    const text = readText(root, path);
    const key = hash(text);
    const old = previous.get(path);
    const result = old?.key === key ? old : { key, ...await transform(text) };
    cache.set(path, result);
    return result;
  }

  try {
    const { version, title, groups, primary, items } = JSON.parse(readText(root, file));
    const manifest = { format: 1, id: basename(root), version, title, groups, primary, items };
    validateManifest(manifest);
    manifest.items = [];
    file = 'CREDITS.md';
    const credits = readText(root, file);
    if (!credits.trim()) throw Error('缺少署名与许可说明');
    const files = new Map([[file, credits]]);
    for (file of ['json', 'thumbs']) {
      if (!lstatSync(join(root, file)).isDirectory()) throw Error('请使用普通目录');
    }
    let bytes = 0;
    for (const { id, group, symbol, name } of items) {
      progress?.(manifest.items.length + 1, items.length);
      const animation = await convert('json/' + id + '.json', compress);
      const cover = await convert('thumbs/' + id + '.svg', render);
      files.set(id + '.tgs', animation.original);
      files.set(id + '.webp', cover.preview);
      bytes += animation.original.length + cover.preview.length;
      if (bytes > packLimits.bytes) throw Error('sticker_archive_limit');
      manifest.items.push({ id, group, symbol, name,
        original: animation.digest, preview: cover.digest, outline: cover.outline });
    }
    file = 'manifest.json';
    files.set(file, JSON.stringify(manifest));
    const archive = Buffer.from(packZip(files, packLimits));
    // Full read-back is necessary on publication. Edits already passed the same per-file checks.
    if (!previous.size) readArchive(archive);
    return { manifest, files, archive, revision: hash(archive), cache };
  } catch (cause) {
    throw Error(file + ' — ' + cause.message, { cause });
  }
}

export function publish(directory, name, data) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, name);
  const temporary = path + '.' + process.pid;
  writeFileSync(temporary, data);
  renameSync(temporary, path);
  return path;
}
