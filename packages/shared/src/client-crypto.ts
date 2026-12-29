/*
 * Browser-side device crypto: RSA-anchored DH handshake plus MTProto 2.0 sealing.
 * WebCrypto supplies hashing and RSA-OAEP; IGE runs on the portable AES core.
 * Every value here is byte-compatible with the server's Node implementation.
 */
import { igeDecryptPortable, igeEncryptPortable } from './aes.ts';

const BLOCK = 16;
const HEADER_BYTES = 36;

export type Direction = 'client-to-server' | 'server-to-client';

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

interface WebCryptoLike {
  digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer>;
  importKey(format: 'spki' | 'raw', key: Uint8Array, options: unknown, extractable: boolean, usage: string[]): Promise<CryptoKeyLike>;
  encrypt(options: unknown, key: CryptoKeyLike, data: Uint8Array): Promise<ArrayBuffer>;
  decrypt(options: unknown, key: CryptoKeyLike, data: Uint8Array): Promise<ArrayBuffer>;
}

interface CryptoKeyLike { readonly type: string }

const subtle = (): WebCryptoLike => {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is unavailable');
  return globalThis.crypto.subtle as unknown as WebCryptoLike;
};

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest('SHA-256', data));
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function base64ToBytes(value: string): Uint8Array {
  const raw = atob(value);
  const out = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) out[index] = raw.charCodeAt(index);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) throw new Error('invalid hex');
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index++) out[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

function gcd(a: bigint, b: bigint): bigint { return b === 0n ? a : gcd(b, a % b); }

/** Pollard rho over a 62-bit composite, as a real client must factor the issued pq. */
export function factorize(pq: bigint): [bigint, bigint] {
  let x = 2n;
  let y = 2n;
  let divisor = 1n;
  let guard = 0;
  while (divisor === 1n) {
    x = (x * x + 1n) % pq;
    y = (y * y + 1n) % pq;
    y = (y * y + 1n) % pq;
    divisor = gcd(x > y ? x - y : y - x, pq);
    if (++guard > 1_000_000) throw new Error('pq factorization did not converge');
  }
  return [divisor, pq / divisor];
}

async function importServerKey(derBase64: string): Promise<CryptoKeyLike> {
  return subtle().importKey('spki', base64ToBytes(derBase64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
}

export async function pinnedFingerprint(derBase64: string): Promise<string> {
  return bytesToHex((await sha256(base64ToBytes(derBase64))).slice(0, 4));
}

export interface HandshakeTransport {
  start(clientNonce: string): Promise<{ pq: string; serverNonce: string; salt: string; fingerprint: string }>;
  dh(serverNonce: string, encryptedParams: string): Promise<{ g: number; dhPrime: string; gA: string; sealed: string }>;
  complete(serverNonce: string, encryptedGB: string): Promise<{ authKeyId: string }>;
}

export interface DeviceSession {
  authKey: Uint8Array;
  authKeyId: string;
}

/** Runs the three-step exchange and returns the shared key held only on this device. */
export async function performHandshake(pinnedPublicKeyDer: string, serverFingerprint: string, transport: HandshakeTransport): Promise<DeviceSession> {
  const localFingerprint = await pinnedFingerprint(pinnedPublicKeyDer);
  if (localFingerprint !== serverFingerprint.toLowerCase()) throw new Error('服务器 RSA 指纹与预置公钥不一致');
  const clientNonce = randomBytes(16);
  const started = await transport.start(bytesToHex(clientNonce));
  if (started.fingerprint.toLowerCase() !== localFingerprint) throw new Error('握手响应 RSA 指纹不匹配');
  const pq = BigInt('0x' + started.pq);
  const [p, q] = factorize(pq);
  const newNonce = randomBytes(32);

  const params = new Uint8Array(16 + 16 + 4 + 4 + 32);
  params.set(clientNonce, 0);
  params.set(hexToBytes(started.serverNonce), 16);
  new DataView(params.buffer).setUint32(32, Number(p));
  new DataView(params.buffer).setUint32(36, Number(q));
  params.set(newNonce, 40);

  const key = await importServerKey(pinnedPublicKeyDer);
  const encryptedParams = bytesToBase64(new Uint8Array(await subtle().encrypt({ name: 'RSA-OAEP' }, key, params)));
  const dh = await transport.dh(started.serverNonce, encryptedParams);

  const prime = BigInt('0x' + dh.dhPrime);
  const tempKey = await sha256(concat(newNonce, hexToBytes(started.serverNonce)));
  const sealed = base64ToBytes(dh.sealed);
  const gA = BigInt('0x' + bytesToHex(await gcmOpen(tempKey, sealed)));

  const privateB = BigInt('0x' + bytesToHex(randomBytes(32))) % (prime - 3n) + 2n;
  const gB = modPow(BigInt(dh.g), privateB, prime);
  const authKey = beBytes(modPow(gA, privateB, prime), 256);
  const encryptedGB = bytesToBase64(await gcmSeal(tempKey, beBytes(gB, 256)));
  const completed = await transport.complete(started.serverNonce, encryptedGB);
  return { authKey, authKeyId: completed.authKeyId };
}

function beBytes(value: bigint, length: number): Uint8Array {
  const hex = value.toString(16).padStart(length * 2, '0');
  return hexToBytes(hex);
}

async function gcmSeal(key: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const iv = randomBytes(12);
  const cryptoKey = await subtle().importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, cryptoKey, plaintext));
  const ciphertext = body.slice(0, body.length - 16);
  const tag = body.slice(body.length - 16);
  return concat(iv, tag, ciphertext);
}

async function gcmOpen(key: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  if (sealed.length <= 28) throw new Error('sealed payload too short');
  const cryptoKey = await subtle().importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await subtle().decrypt(
    { name: 'AES-GCM', iv: sealed.slice(0, 12) }, cryptoKey, concat(sealed.slice(28), sealed.slice(12, 28)),
  ));
}

async function messageKeys(authKey: Uint8Array, plaintext: Uint8Array, direction: Direction) {
  const slice = direction === 'client-to-server' ? authKey.slice(88, 120) : authKey.slice(96, 128);
  const msgKey = (await sha256(concat(slice, plaintext))).slice(8, 24);
  const shaA = await sha256(concat(msgKey, authKey.slice(0, 36)));
  const shaB = await sha256(concat(authKey.slice(40, 76), msgKey));
  return {
    msgKey,
    aesKey: concat(shaA.slice(0, 8), shaB.slice(8, 24), shaA.slice(24, 32)),
    aesIv: concat(shaB.slice(0, 8), shaA.slice(8, 24), shaB.slice(24, 32)),
  };
}

export interface MessageContext { salt: bigint; sessionId: bigint; msgId: bigint; seqNo: number; timestamp: number }

export async function sealMessage(authKey: Uint8Array, payload: Uint8Array, direction: Direction, context?: MessageContext): Promise<Uint8Array> {
  const header = new Uint8Array(HEADER_BYTES);
  const view = new DataView(header.buffer);
  const timestamp = context?.timestamp ?? Math.floor(Date.now() / 1000);
  const messageId = context?.msgId ?? ((BigInt(timestamp) << 32n) | BigInt(globalThis.crypto.getRandomValues(new Uint32Array(1))[0]! & 0xffff_fffc));
  view.setBigInt64(0, context?.salt ?? 0n, true);
  view.setBigInt64(8, context?.sessionId ?? 0n, true);
  view.setBigInt64(16, messageId, true);
  view.setUint32(24, context?.seqNo ?? 0, true);
  view.setUint32(28, timestamp, true);
  view.setUint32(32, payload.length, true);
  const unpadded = concat(header, payload);
  let pad = (BLOCK - (unpadded.length % BLOCK)) % BLOCK;
  if (pad < 12) pad += BLOCK;
  const plaintext = concat(unpadded, randomBytes(pad));
  const { msgKey, aesKey, aesIv } = await messageKeys(authKey, plaintext, direction);
  const ciphertext = igeEncryptPortable(aesKey, aesIv, plaintext);
  return concat((await sha256(authKey)).slice(0, 8), msgKey, ciphertext);
}

export async function openMessage(
  authKey: Uint8Array, packet: Uint8Array, direction: Direction,
  decrypt: (...args: Parameters<typeof igeDecryptPortable>) => Uint8Array | Promise<Uint8Array> = igeDecryptPortable,
): Promise<Uint8Array> {
  if (packet.length <= 24 || (packet.length - 24) % BLOCK !== 0) throw new Error('bad packet length');
  const msgKey = packet.slice(8, 24);
  const shaA = await sha256(concat(msgKey, authKey.slice(0, 36)));
  const shaB = await sha256(concat(authKey.slice(40, 76), msgKey));
  const aesKey = concat(shaA.slice(0, 8), shaB.slice(8, 24), shaA.slice(24, 32));
  const aesIv = concat(shaB.slice(0, 8), shaA.slice(8, 24), shaB.slice(24, 32));
  const plaintext = await decrypt(aesKey, aesIv, packet.slice(24));
  const slice = direction === 'client-to-server' ? authKey.slice(88, 120) : authKey.slice(96, 128);
  const expected = (await sha256(concat(slice, plaintext))).slice(8, 24);
  if (bytesToHex(expected) !== bytesToHex(msgKey)) throw new Error('message integrity check failed');
  const length = new DataView(plaintext.buffer, plaintext.byteOffset).getUint32(32, true);
  if (length === 0 || HEADER_BYTES + length > plaintext.length) throw new Error('bad payload length');
  return plaintext.slice(HEADER_BYTES, HEADER_BYTES + length);
}

export { bytesToBase64, bytesToHex, base64ToBytes, hexToBytes };
