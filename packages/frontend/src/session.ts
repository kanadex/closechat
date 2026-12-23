/* Keeps a tab's view of the shared session. Only device IDs and the public fingerprint persist. */
import { setRefreshHandler, api, setAccessToken, type UserProfile } from './api.ts';
import { sessionStore, conversationsStore, friendsStore } from './stores.ts';
import { randomUuid } from './platform-crypto.ts';
import { onOwnerSession, requestOwner } from './session-channel.ts';
import { openProfile } from './secure-projection.ts';
import { mediaCache } from './media-cache.ts';

setRefreshHandler(()=>requestOwner({type:'renew'}));

async function deviceHint(){
  const hints=(navigator as Navigator & {userAgentData?:{getHighEntropyValues(keys:string[]):Promise<{model?:string;platform?:string}>}}).userAgentData;
  const data=await hints?.getHighEntropyValues(['model','platform']).catch(()=>undefined);
  return {model:data?.model??'',platform:data?.platform??'',touch:navigator.maxTouchPoints>1};
}
const deviceStoragePrefix = 'closechat.device.';

/**
 * Device identity per account. The server's device table keys on device_id alone, so one
 * browser could otherwise be bound to a single account forever: the second account on that
 * browser had its insert ignored and every sign-in answered as a credential failure.
 */
export function deviceId(username: string): string {
  const key = deviceStoragePrefix + username.trim().toLowerCase();
  try {
    const stored = localStorage.getItem(key);
    if (stored && /^[0-9a-f-]{36}$/.test(stored)) return stored;
  } catch { /* Storage can be unavailable; a fresh id still binds this tab only. */ }
  const created = randomUuid();
  try { localStorage.setItem(key, created); } catch { /* The session survives until reload. */ }
  return created;
}

const fingerprintKey = 'closechat.server-fingerprint';

function storedFingerprint(): string | null {
  try { return localStorage.getItem(fingerprintKey); } catch { return null; }
}

export function rememberedFingerprint(): string | null { return storedFingerprint(); }

export function forgetFingerprint(): void {
  try { localStorage.removeItem(fingerprintKey); } catch { /* Storage can be unavailable. */ }
}

function resetSession(problem = '') {
  setAccessToken('');
  void mediaCache.leaveScope();
  conversationsStore.set({ phase: 'idle', conversations: [], error: '' });
  friendsStore.set({ phase: 'idle', friends: [], requests: [], error: '' });
  sessionStore.set({ identity: null, device: null, profile: null, phase: 'unauthenticated', problem });
}

onOwnerSession(event => {
  if (event.type === 'token') { setAccessToken(event.token); return; }
  if (event.type !== 'session') return;
  if (!event.session) { resetSession(event.problem); return; }
  const { identity, device, profile, fingerprint } = event.session;
  const current = sessionStore.get();
  if (current.identity && current.identity.session_id !== identity.session_id) resetSession();
  setAccessToken(identity.access_token);
  if (current.identity?.session_id === identity.session_id && current.device?.authKeyId === device.authKeyId) return;
  if (!storedFingerprint()) {
    try { localStorage.setItem(fingerprintKey, fingerprint); } catch { /* Private mode. */ }
  }
  void mediaCache.activateScope(identity.account_id + ':' + identity.device_id, device.authKeyId);
  sessionStore.set({ identity: { account_id: identity.account_id, username: identity.username,
    device_id: identity.device_id, session_id: identity.session_id }, device, profile, phase: 'authenticated', problem: '' });
});

let booting: Promise<void> | undefined;

export function bootSession(): Promise<void> {
  booting ??= requestOwner({ type: 'boot', fingerprint: storedFingerprint() })
    .catch(error => resetSession(error instanceof Error ? error.message : '无法恢复登录'))
    .finally(() => { booting = undefined; });
  return booting;
}

export async function signIn(username: string, password: string): Promise<void> {
  const name = username.trim();
  await requestOwner({ type: 'login', device:await deviceHint(), username: name, password, deviceId: deviceId(name), fingerprint: storedFingerprint() });
}

export async function signOut(): Promise<void> {
  try { await requestOwner({ type: 'logout' }); } catch { /* The tab must still leave an unavailable transport. */ }
  finally { resetSession(); }
}

export async function reloadProfile(): Promise<UserProfile> {
  const wire = await api.profile();
  const key = sessionStore.get().device?.authKey;
  const profile = key ? await openProfile(key, wire) : { ...wire, avatar: null } as UserProfile;
  const current = sessionStore.get();
  sessionStore.set({ ...current, profile });
  return profile;
}

export function saveProfile(profile: UserProfile): void {
  const current = sessionStore.get();
  sessionStore.set({ ...current, profile });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('closechat-profile-updated'));
}
