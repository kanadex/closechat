/** Translate validated pack assets into chat attachments and load only indexed revisions. */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PackSticker, StickerPack, StickerPackSummary } from '@closechat/shared/protocol';
import { hash, packId, packLimits, packVersion, readArchive } from '../../../shared/src/sticker-format.ts';
export { hash, packId, packLimits, validateAnimation } from '../../../shared/src/sticker-format.ts';

const revision = /^[a-f0-9]{64}$/;
export type PackAsset = { attachment: PackSticker; original: Buffer; preview: Buffer };

export function openPack(bytes: Buffer) {
  const { manifest: m, assets } = readArchive(bytes);
  const entries = new Map<string, PackAsset>();
  for (const { item, original, preview } of assets) {
    // Independent artwork can share a fallback symbol, or have no Unicode equivalent.
    const alt = item.symbol ?? '[' + item.name + ']';
    const id = 'pack-' + hash(JSON.stringify([m.id, item.id, alt, item.original, item.preview]));
    const attachment: PackSticker = { id, kind: 'image', presentation: 'sticker', width: 512, height: 512,
      mime: 'application/x-tgsticker', bytes: original.length, name: item.name, outline: item.outline, group: item.group,
      lottie: { pack: m.id, item: item.id, alt } };
    entries.set(item.id, { attachment, original, preview });
  }
  const summary: StickerPackSummary = { id: m.id, version: m.version, title: m.title, count: entries.size,
    revision: hash(bytes), featured: m.primary.map(id => entries.get(id)!.attachment) };
  const detail: StickerPack = { groups: m.groups, items: [...entries.values()].map(asset => asset.attachment) };
  return { summary, detail, entries };
}

export function loadPacks(directory: string) {
  const index: Array<{id:string;version:string;sha256:string}> = JSON.parse(readFileSync(join(directory, 'index.json'), 'utf8'));
  if (!Array.isArray(index) || index.length > 256) throw Error('invalid_sticker_index');
  const catalog = new Map<string, StickerPackSummary>();
  const details = new Map<string, StickerPack>();
  const assets = new Map<string, PackAsset>();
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
    const { summary, detail, entries } = openPack(bytes);
    if (summary.id !== entry.id || summary.version !== entry.version) throw Error('invalid_sticker_index');
    catalog.set(summary.id, summary);
    details.set(summary.revision, detail);
    for (const asset of entries.values()) assets.set(asset.attachment.id, asset);
  }
  return { catalog, details, assets };
}
