/** Shipped packs are data-only stored ZIPs. Never extract a file name supplied by an archive. */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { PackSticker, StickerPack, StickerPackSummary } from '@closechat/shared/protocol';
import { unpackZip } from '../../../shared/src/stored-zip.ts';

export const packLimits = { entries: 1026, bytes: 32 * 1024 * 1024 };
export const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export const packId = /^[a-z0-9][a-z0-9-]{0,62}$/;
const revision = /^[a-f0-9]{64}$/;
const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const label = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 80;
export type PackAsset = { attachment: PackSticker; original: Buffer; preview: Buffer };
interface Manifest {
  format: number; id: string; version: string; title: string; groups: string[]; primary: string[];
  items: Array<{ id: string; name: string; symbol?: string; group: number; outline: string; original: string; preview: string }>;
}

const forbiddenKeys = new Set(['__proto__','prototype','constructor','fonts','chars','markers','segments','refId','ef']);

// A JSON reviver is called for every numeric coordinate. Inspect only containers and bound nesting.
function inspectShapes(value: unknown, depth = 0): void {
  if (value === null || typeof value !== 'object') return;
  if (depth > 80) throw Error('invalid_sticker_animation');
  if (Array.isArray(value)) {
    for (const entry of value) inspectShapes(entry, depth+1);
    return;
  }
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (forbiddenKeys.has(key) || (key === 'x' && typeof fields[key] === 'string')) throw Error('sticker_external_data');
    inspectShapes(fields[key], depth+1);
  }
}

export function validateAnimation(tgs: Buffer) {
  if (tgs.length > 65536) throw Error('sticker_too_large');
  const data = JSON.parse(gunzipSync(tgs, { maxOutputLength: 1024 * 1024 }).toString());
  inspectShapes(data);
  if (data.w !== 512 || data.h !== 512 || data.fr !== 60 || data.ip !== 0 || !Number.isInteger(data.op)
    || data.op < 1 || data.op > 180 || !Array.isArray(data.assets) || data.assets.length
    || !Array.isArray(data.layers) || !data.layers.length || data.layers.length > 512
    || !data.layers.every((layer: {ty:number}) => layer.ty === 4)) throw Error('invalid_sticker_animation');
}

export function openPack(bytes: Buffer) {
  const files = unpackZip(bytes, packLimits);
  const m: Manifest = JSON.parse(Buffer.from(files.get('manifest.json')!).toString());
  if (m.format !== 1 || !packId.test(m.id) || !version.test(m.version) || !label(m.title)
    || !Array.isArray(m.items) || !m.items.length || m.items.length > 512 || !files.get('CREDITS.md')?.length
    || files.size !== 2 + 2 * m.items.length || !Array.isArray(m.groups) || !m.groups.every(label)
    || new Set(m.groups).size !== m.groups.length || !Array.isArray(m.primary) || !m.primary.length
    || m.primary.length > 8 || new Set(m.primary).size !== m.primary.length) throw Error('invalid_sticker_manifest');
  const entries = new Map<string, PackAsset>();
  const segmenter = new Intl.Segmenter('und');
  for (const item of m.items) {
    if (!packId.test(item.id) || entries.has(item.id) || !Number.isInteger(item.group) || !m.groups[item.group]
      || !label(item.name) || (item.symbol !== undefined && (!label(item.symbol)
        || [...segmenter.segment(item.symbol)].length !== 1
        || !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(item.symbol)))
      || !/^[A-Za-z0-9+/]{96}$/.test(item.outline)) throw Error('invalid_sticker_item: ' + item.id);
    const original = Buffer.from(files.get(item.id + '.tgs')!);
    const preview = Buffer.from(files.get(item.id + '.webp')!);
    if (hash(original) !== item.original || hash(preview) !== item.preview || preview.length > 65536
      || preview.toString('ascii', 8, 12) !== 'WEBP') throw Error('invalid_sticker_digest');
    validateAnimation(original);
    // Independent artwork can share a fallback symbol, or have no Unicode equivalent.
    const alt = item.symbol ?? '[' + item.name + ']';
    const id = 'pack-' + hash(JSON.stringify([m.id, item.id, alt, item.original, item.preview]));
    const attachment: PackSticker = { id, kind: 'image', presentation: 'sticker', width: 512, height: 512,
      mime: 'application/x-tgsticker', bytes: original.length, name: item.name, outline: item.outline, group: item.group,
      lottie: { pack: m.id, item: item.id, alt } };
    entries.set(item.id, { attachment, original, preview });
  }
  if (new Set(m.items.map(item => item.group)).size !== m.groups.length) throw Error('empty_sticker_group');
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
    if (!packId.test(entry.id) || !version.test(entry.version) || !revision.test(entry.sha256)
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
