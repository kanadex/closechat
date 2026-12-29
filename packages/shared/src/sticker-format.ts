/** Shipped packs are data-only stored ZIPs. Never extract a file name supplied by an archive. */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { unpackZip } from './stored-zip.ts';

export const packLimits = { entries: 3 + 4 * 512, bytes: 32 * 1024 * 1024 };
export const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export const packId = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const packVersion = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const label = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 80;
interface Manifest {
  format: number; id: string; version: string; title: string; groups: string[]; primary: string[];
  aroundDefault?: string;
  items: Array<{ id: string; name: string; symbol?: string; group: number; outline: string; original: string; preview: string; around?: string; center?: string; restFrame?: number }>;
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
  return data;
}

export function validateManifest(m: Manifest) {
  if ((m?.format !== 1 && m?.format !== 2) || typeof m.id !== 'string' || !packId.test(m.id)
    || typeof m.version !== 'string' || !packVersion.test(m.version) || !label(m.title)
    || !Array.isArray(m.items) || !m.items.length || m.items.length > 512
    || !Array.isArray(m.groups) || !m.groups.every(label)
    || new Set(m.groups).size !== m.groups.length || !Array.isArray(m.primary) || !m.primary.length
    || m.primary.length > 8 || new Set(m.primary).size !== m.primary.length) throw Error('invalid_sticker_manifest');
  const ids = new Set<string>();
  const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  if (m.format === 2 ? !digest(m.aroundDefault) : m.aroundDefault !== undefined)
    throw Error('invalid_sticker_default');
  const segmenter = new Intl.Segmenter('und');
  for (const item of m.items) {
    if (typeof item?.id !== 'string' || !packId.test(item.id) || ids.has(item.id)
      || !Number.isInteger(item.group) || !m.groups[item.group]
      || !label(item.name) || (item.symbol !== undefined && (!label(item.symbol)
        || [...segmenter.segment(item.symbol)].length !== 1
        || !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(item.symbol)))) throw Error('invalid_sticker_item: ' + item?.id);
    ids.add(item.id);
    if (item.restFrame !== undefined && (m.format !== 2 || !Number.isInteger(item.restFrame)
      || item.restFrame < 0 || item.restFrame >= 180)) throw Error('invalid_sticker_rest_frame: ' + item.id);
    if (item.around !== undefined && (m.format !== 2 || !digest(item.around)))
      throw Error('invalid_sticker_around: ' + item.id);
    if (item.center !== undefined && (m.format !== 2 || !digest(item.center)))
      throw Error('invalid_sticker_center: ' + item.id);
  }
  if (new Set(m.items.map(item => item.group)).size !== m.groups.length) throw Error('empty_sticker_group');
  if (m.primary.some(id => !ids.has(id))) throw Error('invalid_sticker_primary');
}

export function readArchive(bytes: Buffer) {
  const files = unpackZip(bytes, packLimits);
  const manifest = files.get('manifest.json');
  if (!manifest || !files.get('CREDITS.md')?.length) throw Error('invalid_sticker_manifest');
  const m: Manifest = JSON.parse(Buffer.from(manifest).toString());
  validateManifest(m);
  const effects = m.format === 2 ? 1 + m.items.filter(item => item.around).length
    + m.items.filter(item => item.center).length : 0;
  if (files.size !== 2 + 2 * m.items.length + effects) throw Error('invalid_sticker_manifest');
  function readEffect(path: string, digest: string) {
    const data = Buffer.from(files.get(path) ?? []);
    if (hash(data) !== digest) throw Error('invalid_sticker_effect_digest: ' + path);
    return { data, frames: validateAnimation(data).op };
  }
  const aroundDefault = m.aroundDefault ? readEffect('defaults/around.tgs', m.aroundDefault).data : undefined;
  const assets = m.items.map(item => {
    if (typeof item.outline !== 'string' || !/^[A-Za-z0-9+/]{96}$/.test(item.outline))
      throw Error('invalid_sticker_item: ' + item.id);
    const original = Buffer.from(files.get(item.id + '.tgs') ?? []);
    const preview = Buffer.from(files.get(item.id + '.webp') ?? []);
    if (hash(original) !== item.original || hash(preview) !== item.preview || preview.length > 65536
      || preview.toString('ascii', 8, 12) !== 'WEBP') throw Error('invalid_sticker_digest');
    const frames = validateAnimation(original).op;
    const around = item.around ? readEffect('around/' + item.id + '.tgs', item.around).data : aroundDefault;
    const clip = item.center ? readEffect('center/' + item.id + '.tgs', item.center) : undefined;
    const center = clip?.data ?? original;
    if (item.restFrame !== undefined && item.restFrame >= (clip?.frames ?? frames))
      throw Error('invalid_sticker_rest_frame: ' + item.id);
    return { item, original, preview, around, center, centerFrames: clip?.frames ?? frames };
  });
  return { manifest: m, assets, files, aroundDefault };
}

// Each bit describes one pixel of the 24 × 24 alpha mask shared by uploads and built-in packs.
export function encodeOutline(alpha: Uint8Array) {
  const bits = Buffer.alloc(72);
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i]! >= 64) bits[i >> 3] = bits[i >> 3]! | (128 >> (i & 7));
  }
  if (bits.some(value => value > 0) && bits.some(value => value < 255)) return bits;
}
