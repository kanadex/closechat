/*
 * CloseChat plugin packages are ZIP archives with stored entries, checked CRCs and
 * explicit file roles. The same pure module runs in Node and the browser, so both
 * installers unpack the archive into the exact bundle shape the registry approves.
 */
import type { Bundle } from './registry.ts';
import { compatibilityReport, parseBundle } from './registry.ts';

export const PLUGIN_PACKAGE_FILE = 'closechat.plugin.ccplug';
export const PLUGIN_PACKAGE_EXTENSION = '.ccplug';
export const PLUGIN_PACKAGE_LIMIT = 4 * 1024 * 1024;
export const PLUGIN_BUNDLE_LIMIT = 1572864;
const archiveLimit = 2 * 1024 * 1024;
const fileLimit = 1200 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

type ZipInput = ReadonlyMap<string, string | Uint8Array>;
function write16(view: DataView, offset: number, value: number) { view.setUint16(offset, value, true); }
function write32(view: DataView, offset: number, value: number) { view.setUint32(offset, value >>> 0, true); }
function appendBytes(parts: Uint8Array[], value: Uint8Array) { parts.push(value); }

/** Deterministic stored ZIP; no compression keeps the implementation identical in browsers. */
export function packZip(input: ZipInput): Uint8Array {
  const names = [...input.keys()].sort();
  if (names.length > 64) throw Error('plugin_package');
  const entries = names.map(name => {
    if (!safePath(name)) throw Error('plugin_package');
    const value = input.get(name)!;
    const data = typeof value === 'string' ? encoder.encode(value) : value;
    if (data.byteLength > fileLimit) throw Error('plugin_package');
    return { name: encoder.encode(name), data, crc: crc32(data) };
  });
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const local = new Uint8Array(30);
    const view = new DataView(local.buffer);
    write32(view, 0, 0x04034b50); write16(view, 4, 20); write16(view, 6, 0x0800);
    write16(view, 8, 0); write16(view, 10, 0); write16(view, 12, 0x0021);
    write32(view, 14, entry.crc); write32(view, 18, entry.data.byteLength); write32(view, 22, entry.data.byteLength);
    write16(view, 26, entry.name.byteLength); write16(view, 28, 0);
    appendBytes(parts, local); appendBytes(parts, entry.name); appendBytes(parts, entry.data);
    const dir = new Uint8Array(46);
    const dv = new DataView(dir.buffer);
    write32(dv, 0, 0x02014b50); write16(dv, 4, 20); write16(dv, 6, 20); write16(dv, 8, 0x0800);
    write16(dv, 10, 0); write16(dv, 12, 0); write16(dv, 14, 0x0021); write32(dv, 16, entry.crc);
    write32(dv, 20, entry.data.byteLength); write32(dv, 24, entry.data.byteLength);
    write16(dv, 28, entry.name.byteLength); write16(dv, 30, 0); write16(dv, 32, 0);
    write16(dv, 34, 0); write16(dv, 36, 0); write32(dv, 38, 0); write32(dv, 42, offset);
    appendBytes(central, dir); appendBytes(central, entry.name);
    offset += local.byteLength + entry.name.byteLength + entry.data.byteLength;
  }
  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  write32(ev, 0, 0x06054b50); write16(ev, 4, 0); write16(ev, 6, 0);
  write16(ev, 8, entries.length); write16(ev, 10, entries.length);
  write32(ev, 12, centralSize); write32(ev, 16, offset); write16(ev, 20, 0);
  const size = parts.reduce((sum, part) => sum + part.byteLength, 0) + centralSize + end.byteLength;
  if (size > archiveLimit) throw Error('plugin_package');
  const output = new Uint8Array(size);
  let cursor = 0;
  for (const part of [...parts, ...central, end]) { output.set(part, cursor); cursor += part.byteLength; }
  return output;
}

function safePath(path: string) {
  return path.length > 0 && path.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(path)
    && !path.split('/').some(part => part === '.' || part === '..');
}

export function unpackZip(bytes: Uint8Array): Map<string, Uint8Array> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22 || bytes.byteLength > archiveLimit) throw Error('plugin_package');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let index = bytes.byteLength - 22; index >= Math.max(0, bytes.byteLength - 65557); index--) {
    if (view.getUint32(index, true) === 0x06054b50) { end = index; break; }
  }
  if (end < 0 || view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
    || view.getUint16(end + 8, true) !== view.getUint16(end + 10, true) || view.getUint16(end + 20, true) !== 0) throw Error('plugin_package');
  const count = view.getUint16(end + 10, true);
  const centralOffset = view.getUint32(end + 16, true), centralSize = view.getUint32(end + 12, true);
  if (count > 64 || centralOffset + centralSize > end) throw Error('plugin_package');
  const files = new Map<string, Uint8Array>();
  let cursor = centralOffset, total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > centralOffset + centralSize || view.getUint32(cursor, true) !== 0x02014b50) throw Error('plugin_package');
    const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true), compressed = view.getUint32(cursor + 20, true), size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true), extraLength = view.getUint16(cursor + 30, true), commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if ((flags & 1) || (flags & 8) || method !== 0 || compressed !== size || size > fileLimit
      || cursor + 46 + nameLength + extraLength + commentLength > centralOffset + centralSize) throw Error('plugin_package');
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (!safePath(name) || files.has(name)) throw Error('plugin_package');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (localOffset + 30 > centralOffset) throw Error('plugin_package');
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw Error('plugin_package');
    const localName = view.getUint16(localOffset + 26, true), localExtra = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localName + localExtra;
    if (dataStart + size > centralOffset) throw Error('plugin_package');
    const data = bytes.slice(dataStart, dataStart + size);
    if (crc32(data) !== crc || localName !== nameLength || decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localName)) !== name) throw Error('plugin_package');
    total += size;
    if (total > archiveLimit) throw Error('plugin_package');
    files.set(name, data);
  }
  if (cursor !== centralOffset + centralSize) throw Error('plugin_package');
  return files;
}

function text(files: Map<string, Uint8Array>, name: string) {
  const value = files.get(name);
  if (!value) throw Error('plugin_package');
  try { return decoder.decode(value); } catch { throw Error('plugin_package'); }
}

/** Builds one package from the already validated bundle; executable text and surfaces move to separate files. */
export function bundleToPackage(bundle: Bundle): Uint8Array {
  const manifest = JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
  delete manifest.readme;
  if (manifest.client) delete manifest.client.program;
  if (manifest.server) delete manifest.server.program;
  for (const surface of manifest.client?.surfaces ?? []) delete surface.html;
  const files = new Map<string, string | Uint8Array>();
  files.set('closechat.package.json', JSON.stringify({ format: 'closechat-plugin', formatVersion: 1, id: bundle.id, version: bundle.version }, null, 2) + '\n');
  files.set('manifest.json', JSON.stringify(manifest) + '\n');
  files.set('README.md', bundle.readme + '\n');
  if (bundle.client?.program) files.set('client.js', bundle.client.program);
  if (bundle.server?.program) files.set('server.js', bundle.server.program);
  for (const surface of bundle.client?.surfaces ?? []) {
    if (!surface.entry || !surface.html) throw Error('plugin_invalid');
    files.set(surface.entry, surface.html);
  }
  return packZip(files);
}

export function packageToBundle(bytes: Uint8Array, shipped = false): Bundle {
  return readPackage(bytes,manifest=>parseBundle(manifest,shipped));
}

// A future-only package can still receive a rejection report. The install
// entry point never accepts a caller-provided host version.
export function packageCompatibility(bytes:Uint8Array){
  return readPackage(bytes,manifest=>compatibilityReport(manifest));
}

function readPackage<T>(bytes:Uint8Array,check:(manifest:Bundle)=>T):T {
  try {
    const files = unpackZip(bytes);
    const descriptor = JSON.parse(text(files, 'closechat.package.json')) as { format?: unknown; formatVersion?: unknown; id?: unknown; version?: unknown };
    if (descriptor.format !== 'closechat-plugin' || descriptor.formatVersion !== 1 || typeof descriptor.id !== 'string' || typeof descriptor.version !== 'string') throw Error('plugin_package');
    const manifest = JSON.parse(text(files, 'manifest.json')) as Bundle & { readme?: string };
    if (manifest.id !== descriptor.id || manifest.version !== descriptor.version) throw Error('plugin_package');
    manifest.readme = text(files, 'README.md').trim();
    const used = new Set(['closechat.package.json', 'manifest.json', 'README.md']);
    if (manifest.client) {
      if (files.has('client.js')) { manifest.client.program = text(files, 'client.js'); used.add('client.js'); }
      for (const surface of manifest.client.surfaces ?? []) {
        if (!surface.entry || !files.has(surface.entry)) throw Error('plugin_invalid');
        surface.html = text(files, surface.entry);
        used.add(surface.entry);
      }
    }
    if (manifest.server && files.has('server.js')) { manifest.server.program = text(files, 'server.js'); used.add('server.js'); }
    if ([...files.keys()].some(name => !used.has(name))) throw Error('plugin_store');
    if (encoder.encode(JSON.stringify(manifest)).byteLength > PLUGIN_BUNDLE_LIMIT) throw Error('plugin_size');
    return check(manifest);
  } catch (error) {
    if (error instanceof Error && (error.message === 'plugin_incompatible' || error.message === 'plugin_platform' || error.message === 'plugin_invalid')) throw error;
    throw Error('plugin_store');
  }
}
