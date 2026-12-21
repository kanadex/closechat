/*
 * WebAuthn browser adapters for chat and administrator credentials. Only public-key credentials with user
 * verification are requested; the authenticator or passkey provider manages the private key.
 * ArrayBuffers cross the boundary as base64url so the transport stays JSON.
 */
import type { PasskeyAssertionOptions, PasskeyAssertionCredential, PasskeyRegistrationOptions, PasskeyRegistrationCredential } from '@closechat/shared/plugins';

const decode = (value: string) => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
};
const encode = (value: ArrayBuffer) => {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export function passkeyAddress() {
  const { hostname, protocol, port } = window.location;
  if (hostname === '127.0.0.1' || hostname === '[::1]') {
    return { issue:'loopback', localOrigin:protocol + '//localhost' + (port ? ':' + port : '') } as const;
  }
  if (hostname.includes(':') || /^\d+(?:\.\d+){3}$/.test(hostname)) return { issue:'ip' } as const;
  if (!window.isSecureContext) return { issue:'insecure' } as const;
  return null;
}

export function passkeysSupported() {
  return typeof window !== 'undefined' && window.isSecureContext
    && typeof PublicKeyCredential !== 'undefined' && typeof navigator !== 'undefined' && typeof navigator.credentials?.create === 'function' && typeof navigator.credentials?.get === 'function';
}

export async function createPasskey(options: PasskeyRegistrationOptions): Promise<PasskeyRegistrationCredential> {
  if (!passkeysSupported()) throw Error('passkey_unsupported');
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: decode(options.challenge), rp: options.rp,
    user: { id: decode(options.user.id), name: options.user.name, displayName: options.user.displayName },
    pubKeyCredParams: options.pubKeyCredParams, timeout: options.timeout, attestation: options.attestation,
    authenticatorSelection: options.authenticatorSelection,
    excludeCredentials: options.excludeCredentials.map(item => ({ type: item.type, id: decode(item.id) })),
  };
  const credential = await navigator.credentials.create({ publicKey });
  if (!credential || credential.type !== 'public-key') throw Error('passkey_cancelled');
  const response = (credential as PublicKeyCredential).response as AuthenticatorAttestationResponse;
  return { id: credential.id, clientDataJSON: encode(response.clientDataJSON), attestationObject: encode(response.attestationObject) };
}

export async function getPasskeyAssertion(options: PasskeyAssertionOptions,signal?:AbortSignal): Promise<PasskeyAssertionCredential> {
  if (!passkeysSupported()) throw Error('passkey_unsupported');
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: decode(options.challenge), rpId: options.rpId, timeout: options.timeout,
    userVerification: options.userVerification,
    allowCredentials: options.allowCredentials.map(item => ({ type: item.type, id: decode(item.id) })),
  };
  const credential = await navigator.credentials.get({ publicKey,...(signal?{signal}:{}) });
  if (!credential || credential.type !== 'public-key') throw Error('passkey_cancelled');
  const response = (credential as PublicKeyCredential).response as AuthenticatorAssertionResponse;
  return { id: credential.id, authenticatorData: encode(response.authenticatorData),
    clientDataJSON: encode(response.clientDataJSON), signature: encode(response.signature),
    userHandle: response.userHandle ? encode(response.userHandle) : null };
}
