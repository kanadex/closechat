/*
 * WebAuthn verification shared by separate relying contexts.
 * Only ES256 and RS256 are accepted. Attestation is not used as an identity
 * signal; registration checks the RP ID hash, user-presence and user-verification
 * flags, then stores the public key. Challenges stay in the requesting process and are
 * single-use, so the plugin layer never invents its own signature protocol.
 */
import { isIP } from 'node:net';
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature, type JsonWebKey } from 'node:crypto';

export interface StoredPasskey { rpId?:string; userHandle?:string; id: string; publicKey: string; signCount: number; createdAt: number }
export interface WebAuthnExpectation { challenge: string; origin: string; rpId: string }
export interface RegistrationCredential { id: string; clientDataJSON: string; attestationObject: string }
export interface AssertionCredential { id: string; authenticatorData: string; clientDataJSON: string; signature: string; userHandle?: string | null | undefined }

const fail = (): never => { throw Error('access_passkey'); };
const fromBase64 = (value: string) => Buffer.from(value, 'base64url');
const toBase64 = (value: Buffer) => value.toString('base64url');
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest();
export function randomPasskeyChallenge() { return randomBytes(32).toString('base64url'); }
export function rpIdForOrigin(origin: string) {
  const url = new URL(origin);
  const host = url.hostname;
  // The browser decides RP-ID support. Never translate an IP origin to a different RP.
  if (url.origin !== origin) fail();
  const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]'
    || (isIP(host) === 4 && host.startsWith('127.'));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) fail();
  return host;
}

function readCbor(buffer: Buffer, start = 0, depth = 0): { value: unknown; offset: number } {
  if (depth > 32 || start >= buffer.length) fail();
  let offset = start;
  const initial = buffer[offset++]!;
  const major = initial >> 5, additional = initial & 31;
  if (major === 7) {
    if (additional === 20) return { value: false, offset };
    if (additional === 21) return { value: true, offset };
    if (additional === 22) return { value: null, offset };
    if (additional === 23) return { value: undefined, offset };
    if (additional === 26) { if (offset + 4 > buffer.length) fail(); const value = buffer.readFloatBE(offset); return { value, offset: offset + 4 }; }
    if (additional === 27) { if (offset + 8 > buffer.length) fail(); const value = buffer.readDoubleBE(offset); return { value, offset: offset + 8 }; }
    fail();
  }
  const extra = additional < 24 ? 0 : additional === 24 ? 1 : additional === 25 ? 2 : additional === 26 ? 4 : additional === 27 ? 8 : -1;
  if (extra < 0) fail();
  if (offset + extra > buffer.length) fail();
  let length = additional;
  if (extra) { length = 0; for (let i = 0; i < extra; i++) length = length * 256 + buffer[offset++]!; }
  if (!Number.isSafeInteger(length) || length > buffer.length || length < 0) fail();
  if (major === 0) return { value: length, offset };
  if (major === 1) return { value: -1 - length, offset };
  if (major === 2) { if (offset + length > buffer.length) fail(); return { value: buffer.subarray(offset, offset + length), offset: offset + length }; }
  if (major === 3) { if (offset + length > buffer.length) fail(); return { value: buffer.subarray(offset, offset + length).toString('utf8'), offset: offset + length }; }
  if (major === 4) { const list: unknown[] = []; for (let i = 0; i < length; i++) { const item = readCbor(buffer, offset, depth + 1); list.push(item.value); offset = item.offset; } return { value: list, offset }; }
  if (major === 5) { const map = new Map<unknown, unknown>(); for (let i = 0; i < length; i++) { const key = readCbor(buffer, offset, depth + 1); offset = key.offset; const value = readCbor(buffer, offset, depth + 1); offset = value.offset; map.set(key.value, value.value); } return { value: map, offset }; }
  if (major === 6) return readCbor(buffer, offset, depth + 1);
  return fail();
}

function mapValue(map: unknown, key: unknown) {
  if (!(map instanceof Map)) return fail();
  if (!map.has(key)) fail();
  return map.get(key);
}

function coseToJwk(cose: unknown): JsonWebKey {
  const kty = mapValue(cose, 1);
  const alg = mapValue(cose, 3);
  if (kty === 2 && alg === -7) {
    if (mapValue(cose, -1) !== 1) fail();
    const x = mapValue(cose, -2), y = mapValue(cose, -3);
    if (!(x instanceof Buffer) || x.length !== 32 || !(y instanceof Buffer) || y.length !== 32) fail();
    return { kty: 'EC', crv: 'P-256', x: toBase64(x), y: toBase64(y) };
  }
  if (kty === 3 && alg === -257) {
    const n = mapValue(cose, -1), e = mapValue(cose, -2);
    if (!(n instanceof Buffer) || n.length < 128 || !(e instanceof Buffer) || e.length < 1 || e.length > 8) fail();
    return { kty: 'RSA', n: toBase64(n), e: toBase64(e) };
  }
  return fail();
}

function parseClientData(encoded: string) {
  let value: unknown;
  try { value = JSON.parse(fromBase64(encoded).toString('utf8')); } catch { fail(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const record = value as { crossOrigin?: unknown; topOrigin?:unknown; type?: unknown; challenge?: unknown; origin?: unknown };
  if ((record.crossOrigin !== undefined && record.crossOrigin !== false) || record.topOrigin !== undefined) fail();
  if (typeof record.type !== 'string' || typeof record.challenge !== 'string' || typeof record.origin !== 'string') fail();
  return { type: record.type, challenge: record.challenge, origin: record.origin };
}

function parseAuthenticatorData(data: Buffer) {
  if (data.length < 37) fail();
  const rpIdHash = data.subarray(0, 32);
  const flags = data[32]!;
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) fail();
  return { rpIdHash, flags, signCount: data.readUInt32BE(33), offset: 37 };
}

function verifyRelyingParty(rpIdHash: Buffer, rpId: string) {
  if (!timingSafeEqual(rpIdHash, sha256(rpId))) fail();
}

export function verifyPasskeyRegistration(credential: RegistrationCredential, expected: WebAuthnExpectation): StoredPasskey {
  try {
    const client = parseClientData(credential.clientDataJSON);
    if (client.type !== 'webauthn.create' || client.challenge !== expected.challenge || client.origin !== expected.origin) fail();
    const decoded = readCbor(fromBase64(credential.attestationObject));
    const authData = mapValue(decoded.value, 'authData');
    if (!(authData instanceof Buffer)) fail();
    const parsed = parseAuthenticatorData(authData);
    verifyRelyingParty(parsed.rpIdHash, expected.rpId);
    if ((parsed.flags & 0x40) === 0) fail();
    let offset = parsed.offset + 16;
    if (offset + 2 > authData.length) fail();
    const length = authData.readUInt16BE(offset); offset += 2;
    if (!length || length > 1023 || offset + length > authData.length) fail();
    const id = authData.subarray(offset, offset + length); offset += length;
    const cose = readCbor(authData, offset).value;
    const publicKey = coseToJwk(cose);
    createPublicKey({ key: publicKey, format: 'jwk' });
    return { rpId:expected.rpId, id: toBase64(id), publicKey: JSON.stringify(publicKey), signCount: parsed.signCount, createdAt: Date.now() };
  } catch { return fail(); }
}

export function verifyPasskeyAssertion(credential: AssertionCredential, expected: WebAuthnExpectation, stored: StoredPasskey): number {
  try {
    if (credential.id !== stored.id || (stored.rpId && stored.rpId!==expected.rpId)) fail();
    const client = parseClientData(credential.clientDataJSON);
    if (client.type !== 'webauthn.get' || client.challenge !== expected.challenge || client.origin !== expected.origin) fail();
    const authData = fromBase64(credential.authenticatorData);
    const parsed = parseAuthenticatorData(authData);
    verifyRelyingParty(parsed.rpIdHash, expected.rpId);
    const key = createPublicKey({ key: JSON.parse(stored.publicKey) as JsonWebKey, format: 'jwk' });
    const clientHash = sha256(fromBase64(credential.clientDataJSON));
    const signed = Buffer.concat([authData, clientHash]);
    const signature = fromBase64(credential.signature);
    const ok = key.asymmetricKeyType === 'ec'
      ? verifySignature('sha256', signed, { key, dsaEncoding: 'der' }, signature)
      : key.asymmetricKeyType === 'rsa' ? verifySignature('sha256', signed, key, signature) : false;
    if (!ok) fail();
    if (stored.signCount > 0 && parsed.signCount <= stored.signCount) fail();
    return parsed.signCount;
  } catch { return fail(); }
}
