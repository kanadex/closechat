/* Synthetic platform-authenticator fixture for server-side WebAuthn tests. */
import { createHash, generateKeyPairSync, sign as signPayload } from 'node:crypto';

export function cborHead(major: number, length: number) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  const buffer = Buffer.alloc(3); buffer[0] = (major << 5) | 25; buffer.writeUInt16BE(length, 1); return buffer;
}
export function cbor(value: unknown): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === 'string') { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([cborHead(3, bytes.length), bytes]); }
  if (value instanceof Map) {
    const parts: Buffer[] = [cborHead(5, value.size)];
    for (const [key, item] of value) parts.push(cbor(key), cbor(item));
    return Buffer.concat(parts);
  }
  throw Error('unsupported cbor fixture');
}

export function webauthnFixture(rpId = 'chat.example.test') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const credentialId = Buffer.alloc(16, 7);
  const credentialKey = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  const authData = (flags: number, count: number, attested: boolean) => {
    const countBuffer = Buffer.alloc(4); countBuffer.writeUInt32BE(count);
    const parts: Buffer[] = [createHash('sha256').update(rpId).digest(), Buffer.from([flags]), countBuffer];
    if (attested) {
      parts.push(Buffer.alloc(16, 0)); const size = Buffer.alloc(2); size.writeUInt16BE(credentialId.length);
      parts.push(size, credentialId, credentialKey);
    }
    return Buffer.concat(parts);
  };
  return {
    privateKey, credentialId, authData,
    registration(challenge: string, origin: string) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin })).toString('base64url');
      const attestationObject = cbor(new Map<unknown, unknown>([['fmt', 'none'], ['attStmt', new Map()],
        ['authData', authData(0x45, 0, true)]])).toString('base64url');
      return { id: credentialId.toString('base64url'), clientDataJSON, attestationObject };
    },
    assertion(challenge: string, origin: string, signCount = 1) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin })).toString('base64url');
      const authenticatorData = authData(0x05, signCount, false);
      const clientHash = createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
      const signature = signPayload('sha256', Buffer.concat([authenticatorData, clientHash]), privateKey).toString('base64url');
      return { id: credentialId.toString('base64url'), authenticatorData: authenticatorData.toString('base64url'), clientDataJSON, signature };
    },
  };
}
