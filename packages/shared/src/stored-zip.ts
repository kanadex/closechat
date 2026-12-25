/** Only stored entries are accepted. Callers bound both the directory and total payload. */
type Limits = { bytes: number; entries: number };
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
export function packZip(input: ZipInput, limits: Limits): Uint8Array {
  const names = [...input.keys()].sort();
  if (names.length > limits.entries) throw Error('invalid_archive');
  const entries = names.map(name => {
    if (!safePath(name)) throw Error('invalid_archive');
    const value = input.get(name)!;
    const data = typeof value === 'string' ? encoder.encode(value) : value;
    if (data.byteLength > fileLimit) throw Error('invalid_archive');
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
  if (size > limits.bytes) throw Error('invalid_archive');
  const output = new Uint8Array(size);
  let cursor = 0;
  for (const part of [...parts, ...central, end]) { output.set(part, cursor); cursor += part.byteLength; }
  return output;
}

function safePath(path: string) {
  return path.length > 0 && path.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(path)
    && !path.split('/').some(part => part === '.' || part === '..');
}

export function unpackZip(bytes: Uint8Array, limits: Limits): Map<string, Uint8Array> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22 || bytes.byteLength > limits.bytes) throw Error('invalid_archive');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let index = bytes.byteLength - 22; index >= Math.max(0, bytes.byteLength - 65557); index--) {
    if (view.getUint32(index, true) === 0x06054b50) { end = index; break; }
  }
  if (end < 0 || view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
    || view.getUint16(end + 8, true) !== view.getUint16(end + 10, true) || view.getUint16(end + 20, true) !== 0) throw Error('invalid_archive');
  const count = view.getUint16(end + 10, true);
  const centralOffset = view.getUint32(end + 16, true), centralSize = view.getUint32(end + 12, true);
  if (count > limits.entries || centralOffset + centralSize > end) throw Error('invalid_archive');
  const files = new Map<string, Uint8Array>();
  let cursor = centralOffset, total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > centralOffset + centralSize || view.getUint32(cursor, true) !== 0x02014b50) throw Error('invalid_archive');
    const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true), compressed = view.getUint32(cursor + 20, true), size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true), extraLength = view.getUint16(cursor + 30, true), commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if ((flags & 1) || (flags & 8) || method !== 0 || compressed !== size || size > fileLimit
      || cursor + 46 + nameLength + extraLength + commentLength > centralOffset + centralSize) throw Error('invalid_archive');
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (!safePath(name) || files.has(name)) throw Error('invalid_archive');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (localOffset + 30 > centralOffset) throw Error('invalid_archive');
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw Error('invalid_archive');
    const localName = view.getUint16(localOffset + 26, true), localExtra = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localName + localExtra;
    if (dataStart + size > centralOffset) throw Error('invalid_archive');
    const data = bytes.slice(dataStart, dataStart + size);
    if (crc32(data) !== crc || localName !== nameLength || decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localName)) !== name) throw Error('invalid_archive');
    total += size;
    if (total > limits.bytes) throw Error('invalid_archive');
    files.set(name, data);
  }
  if (cursor !== centralOffset + centralSize) throw Error('invalid_archive');
  return files;
}
