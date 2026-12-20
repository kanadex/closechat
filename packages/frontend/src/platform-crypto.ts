/*
 * Browser crypto entry point. Web Crypto is only exposed in a secure context, so a page
 * opened as http://<lan-ip> has no crypto.randomUUID and no crypto.subtle at all. Identity,
 * message encryption and TOTP all rely on it, which makes the missing-context case a
 * product-level condition rather than an edge case: it is detected and stated, not patched.
 */
export function secureCryptoAvailable(): boolean {
  return typeof window !== 'undefined'
    && window.isSecureContext === true
    && typeof globalThis.crypto?.subtle === 'object';
}

/** UUIDv4 from getRandomValues, which unlike subtle is available in insecure contexts. */
export function randomUuid(source: Pick<Crypto, 'randomUUID'> | undefined = globalThis.crypto): string {
  if (source && typeof source.randomUUID === 'function') return source.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

/**
 * Fingerprint trust for a self-hosted server. The public key is not a build secret: baking it
 * into the bundle would force every deployer to rebuild the client after generating their own
 * key. The browser records the fingerprint it first saw and refuses a later substitution, which
 * is the same trade TLS makes with a first-use trust decision, and the fingerprint stays
 * visible in settings so it can be compared out of band.
 */
export function evaluateFingerprint(stored: string | null, received: string): 'first' | 'match' | 'changed' {
  const seen = stored?.trim().toLowerCase() ?? '';
  const next = received.trim().toLowerCase();
  if (!next) throw new Error('服务器未提供公钥指纹');
  if (!seen) return 'first';
  return seen === next ? 'match' : 'changed';
}

export const insecureOriginMessage =
  '当前地址不是安全上下文，浏览器不提供加密接口。请用 https://、localhost 或 127.0.0.1 打开。';
