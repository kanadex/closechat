/** Translate validated pack assets into chat attachments and load only indexed revisions. */
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import fallback from '../../../../dev/sticker-kit/default.json' with { type: 'json' };
import { join } from 'node:path';
import type { PackSticker, StickerPack, StickerPackSummary } from '@closechat/shared/protocol';
import { hash, packId, packLimits, packVersion, readArchive, validateAnimation } from '../../../shared/src/sticker-format.ts';
export { hash, packId, packLimits, validateAnimation } from '../../../shared/src/sticker-format.ts';

const revision = /^[a-f0-9]{64}$/;
export type PackAsset = { attachment: PackSticker; original: Buffer; preview: Buffer };

const defaultAround = gzipSync(JSON.stringify(fallback));
validateAnimation(defaultAround);

export function openPack(bytes: Buffer) {
  const { manifest: m, assets } = readArchive(bytes);
  const entries = new Map<string, PackAsset>();
  const effects = new Map<string, Buffer>();
  function track(data: Buffer) {
    const id = 'pack-' + hash(data);
    effects.set(id, data);
    return id;
  }
  for (const { item, original, preview, around, center, centerFrames } of assets) {
    // Independent artwork can share a fallback symbol, or have no Unicode equivalent.
    const alt = item.symbol ?? '[' + item.name + ']';
    const id = 'pack-' + hash(JSON.stringify([m.id, item.id, alt, item.original, item.preview]));
    const attachment: PackSticker = { id, kind: 'image', presentation: 'sticker', width: 512, height: 512,
      mime: 'application/x-tgsticker', bytes: original.length, name: item.name, outline: item.outline, group: item.group,
      reaction: { around: track(around ?? defaultAround), ...(item.center ? { center: track(center) } : {}),
        restFrame: item.restFrame ?? (item.center ? centerFrames - 1 : 0) },
      lottie: { pack: m.id, item: item.id, alt } };
    entries.set(item.id, { attachment, original, preview });
  }
  const summary: StickerPackSummary = { id: m.id, version: m.version, title: m.title, count: entries.size,
    revision: hash(bytes), featured: m.primary.map(id => entries.get(id)!.attachment) };
  const detail: StickerPack = { groups: m.groups, items: [...entries.values()].map(asset => asset.attachment) };
  return { summary, detail, entries, effects };
}

export function readPackIndex(directory:string) {
  const file = join(directory,'index.json');
  if (statSync(file).size > 1024 * 1024) throw Error('invalid_sticker_index');
  return readFileSync(file,'utf8');
}

export function loadPacks(directory: string, source = readPackIndex(directory)) {
  const index: Array<{id:string;version:string;sha256:string}> = JSON.parse(source);
  if (!Array.isArray(index) || index.length > 256) throw Error('invalid_sticker_index');
  const catalog = new Map<string, StickerPackSummary>();
  const details = new Map<string, StickerPack>();
  const assets = new Map<string, PackAsset>();
  const tracks = new Map<string, Buffer>();
  let total = 0;
  for (const entry of index) {
    if (!packId.test(entry.id) || !packVersion.test(entry.version) || !revision.test(entry.sha256)
      || catalog.has(entry.id)) throw Error('invalid_sticker_index');
    const file = join(directory, entry.sha256 + '.ccpack');
    const size = statSync(file).size;
    total += size;
    if (size > packLimits.bytes || total > 128 * 1024 * 1024) throw Error('sticker_archive_limit');
    const bytes = readFileSync(file);
    if (hash(bytes) !== entry.sha256) throw Error('invalid_sticker_digest');
    const { summary, detail, entries, effects } = openPack(bytes);
    for (const [id, bytes] of effects) tracks.set(id, bytes);
    if (summary.id !== entry.id || summary.version !== entry.version) throw Error('invalid_sticker_index');
    catalog.set(summary.id, summary);
    details.set(summary.revision, detail);
    for (const asset of entries.values()) assets.set(asset.attachment.id, asset);
  }
  return { catalog, details, assets, tracks, indexDigest: hash(source) };
}
