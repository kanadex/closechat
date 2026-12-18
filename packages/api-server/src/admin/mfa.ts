/*
 * RFC 6238 time-based one-time passwords and sealed MFA credentials for the
 * administration application. Secrets are 160-bit random values carried as base32;
 * verification accepts one step of clock drift and refuses any step already consumed.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const gcmTag = 16;
const credentialAad = Buffer.from('closechat-admin-mfa-v1');
export const totpStepSeconds = 30;
export const totpDigits = 6;
const driftSteps = 1;

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
  return output;
}

export function decodeBase32(text: string): Uint8Array {
  const normalized = text.replace(/[=\s]/g, '').toUpperCase();
  if (normalized.length === 0 || /[^A-Z2-7]/.test(normalized)) throw new Error('invalid_base32');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of normalized) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(bytes);
}

export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

export function totpStep(now: number): number {
  return Math.floor(now / 1000 / totpStepSeconds);
}

export function totpCode(secret: string, step: number): string {
  const key = Buffer.from(decodeBase32(secret));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % 10 ** totpDigits).padStart(totpDigits, '0');
}

export function formatTotpSecret(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

/** Spaces and dashes arrive from manual entry and from authenticator apps alike. */
function normalizeCode(code: unknown): string {
  return typeof code === 'string' ? code.replace(/[\s-]/g, '') : '';
}

/**
 * Locates the step a code actually belongs to. Verification accepts one step of drift, so a
 * code outside that window says the clocks disagree; reporting how far apart they are turns
 * "验证码不正确" into an actionable fact instead of a dead end.
 */
export function detectTotpSkew(secret: string, code: unknown, now: number, window = 10): number | null {
  const normalized = normalizeCode(code);
  if (!/^[0-9]{6}$/.test(normalized)) return null;
  const base = totpStep(now);
  for (let offset = -window; offset <= window; offset++) {
    if (offset === 0) continue;
    if (totpCode(secret, base + offset) === normalized) return offset;
  }
  return null;
}

export interface TotpVerdict {
  ok: boolean;
  step: number;
  reason?: 'malformed' | 'expired' | 'replayed';
}

/** Rejects a code whose step is not newer than the last accepted step for this account. */
export function verifyTotp(secret: string, code: unknown, now: number, lastStep = 0): TotpVerdict {
  const normalized = normalizeCode(code);
  const step = totpStep(now);
  if (!/^[0-9]{6}$/.test(normalized)) return { ok: false, step, reason: 'malformed' };
  for (let offset = -driftSteps; offset <= driftSteps; offset++) {
    const candidateStep = step + offset;
    if (candidateStep <= lastStep) continue;
    const expected = Buffer.from(totpCode(secret, candidateStep));
    const received = Buffer.from(normalized);
    if (expected.length === received.length && timingSafeEqual(expected, received)) {
      return { ok: true, step: candidateStep };
    }
  }
  return { ok: false, step, reason: 'expired' };
}

export function otpauthUri(secret: string, accountName: string, issuer = 'CloseChat'): string {
  const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(accountName);
  const query = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(totpDigits), period: String(totpStepSeconds) });
  return 'otpauth://totp/' + label + '?' + query.toString();
}

export type AdminPasskey=import('../plugins/webauthn.ts').StoredPasskey & {rpId:string;owner:string};
export interface MfaCredential { secret:string; lastStep:number; passkey?:AdminPasskey }
/** Existing TOTP envelopes have no optional administrator passkey. */
export function sealMfaCredential(kek: Buffer, secret: string, lastStep: number, passkey?:AdminPasskey): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(credentialAad);
  const body = Buffer.concat([cipher.update(JSON.stringify({ secret, lastStep, passkey }), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function openMfaCredential(kek: Buffer, sealed: Buffer): MfaCredential {
  if (sealed.length <= 12 + gcmTag) throw new Error('invalid_mfa_credential');
  const decipher = createDecipheriv('aes-256-gcm', kek, sealed.subarray(0, 12));
  decipher.setAAD(credentialAad);
  decipher.setAuthTag(sealed.subarray(12, 12 + gcmTag));
  const body = Buffer.concat([decipher.update(sealed.subarray(12 + gcmTag)), decipher.final()]);
  const parsed = JSON.parse(body.toString('utf8')) as Partial<MfaCredential>;
  if (typeof parsed.secret !== 'string' || typeof parsed.lastStep !== 'number') throw new Error('invalid_mfa_credential');
  return { secret: parsed.secret, lastStep: parsed.lastStep, ...(parsed.passkey?{passkey:parsed.passkey}:{}) };
}
