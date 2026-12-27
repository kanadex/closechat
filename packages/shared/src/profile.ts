/*
 * Defines canonical identity, profile updates, visibility projections and registration contracts.
 * The server supplies viewer identity and relationship state from authenticated persistence.
 */
import { z } from 'zod';

export type Visibility = 'public' | 'friends' | 'self';
export type Friendship = 'available' | 'friend' | 'pending';
export type Presence = 'online' | 'offline' | 'unknown';

export interface PrivacySettings {
  profile: Visibility;
  nickname: Visibility;
  bio: Visibility;
  joinedAt: Visibility;
  isSearchable: boolean;
  sharesPresence: boolean;
}

export interface ProfileRecord {
  accountId: string;
  username: string;
  nickname: string;
  bio: string;
  joinedAt: string;
  avatar: { mime: 'image/png' | 'image/jpeg' | 'image/webp'; base64: string } | null;
  privacy: PrivacySettings;
}

export interface ProfileViewer {
  accountId: string;
  friendship: Friendship;
}

export interface ProfileView {
  username: string;
  avatar: ProfileRecord['avatar'];
  nickname?: string;
  bio?: string;
  joinedAt?: string;
  presence?: Presence;
}

export interface DiscoveryResult {
  username: string;
  avatar: ProfileRecord['avatar'];
  relationship: Friendship | 'self';
}

export const usernameRules = {
  min: 1,
  max: 39,
  /** Changes allowed per account per rolling day; the counter lives in Redis. */
  changesPerDay: 3,
} as const;

/**
 * Usernames keep the case the owner typed; uniqueness is decided case-insensitively by the
 * caller. Hyphens may separate runs of letters or digits but cannot lead, trail or double up.
 */
export function normalizeUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const username = value.trim();
  if (username.length < usernameRules.min || username.length > usernameRules.max) return null;
  if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(username)) return null;
  return username;
}

export const registrationSchema = z.object({
  username: z.string().transform((value, context) => {
    const normalized = normalizeUsername(value);
    if (!normalized) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid_username' });
      return z.NEVER;
    }
    return normalized;
  }),
  password: z.string().min(12, 'password_too_short').max(256, 'password_too_long'),
  confirmation: z.string().min(1, 'confirmation_required'),
  invitationCode: z.string().trim().min(12, 'invitation_required').max(256, 'invitation_invalid'),
}).strict().superRefine((value, context) => {
  if (value.password !== value.confirmation) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['confirmation'], message: 'password_mismatch' });
  }
});

export type RegistrationInput = z.infer<typeof registrationSchema>;

export type InvitationState = {
  digest: string;
  remainingUses: number;
  expiresAt: number | null;
  revokedAt: number | null;
};

export type InvitationResult = 'valid' | 'missing' | 'expired' | 'exhausted' | 'revoked';

export function inspectInvitation(invitation: InvitationState | null, now: number): InvitationResult {
  if (!invitation) return 'missing';
  if (invitation.revokedAt !== null) return 'revoked';
  if (invitation.expiresAt !== null && invitation.expiresAt <= now) return 'expired';
  if (invitation.remainingUses <= 0) return 'exhausted';
  return 'valid';
}

export function createProfile(accountId: string, username: string, joinedAt: string): ProfileRecord {
  if (normalizeUsername(username) !== username) throw new TypeError('Expected a canonical username');
  return {
    accountId,
    username,
    nickname: username,
    bio: '',
    joinedAt,
    avatar: null,
    privacy: {
      profile: 'public',
      nickname: 'public',
      bio: 'public',
      joinedAt: 'public',
      isSearchable: true,
      sharesPresence: true,
    },
  };
}

function isVisible(scope: Visibility, isSelf: boolean, isFriend: boolean): boolean {
  return isSelf || scope === 'public' || (scope === 'friends' && isFriend);
}

function projectIdentity(profile: ProfileRecord): Pick<ProfileView, 'username' | 'avatar'> {
  return {
    username: profile.username,
    avatar: profile.avatar && { mime: profile.avatar.mime, base64: profile.avatar.base64 },
  };
}

export function projectProfile(
  profile: ProfileRecord | null,
  viewer: ProfileViewer | null,
  presence: Presence = 'unknown',
): ProfileView | null {
  if (!profile) return null;
  const isSelf = viewer?.accountId === profile.accountId;
  const isFriend = viewer?.friendship === 'friend';
  if (!isVisible(profile.privacy.profile, isSelf, isFriend)) return null;

  const result: ProfileView = projectIdentity(profile);
  if (isVisible(profile.privacy.nickname, isSelf, isFriend)) result.nickname = profile.nickname;
  if (isVisible(profile.privacy.bio, isSelf, isFriend)) result.bio = profile.bio;
  if (isVisible(profile.privacy.joinedAt, isSelf, isFriend)) result.joinedAt = profile.joinedAt;
  if (isFriend && profile.privacy.sharesPresence) result.presence = presence;
  return result;
}

export const profileLimits = { nickname: 48, bio: 280, avatarBytes: 512 * 1024 } as const;

export type AvatarResult =
  | { ok: true; avatar: ProfileRecord['avatar'] }
  | { ok: false; error: 'invalid_avatar' | 'avatar_too_large' };

export function parseAvatarDataUrl(value: unknown): AvatarResult {
  if (value === null || value === '') return { ok: true, avatar: null };
  if (typeof value !== 'string') return { ok: false, error: 'invalid_avatar' };
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[0] !== value || !match[1] || !match[2] || match[2].length % 4 !== 0) return { ok: false, error: 'invalid_avatar' };
  const payload = match[2];
  const byteLength = payload.length / 4 * 3 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
  if (byteLength > profileLimits.avatarBytes) return { ok: false, error: 'avatar_too_large' };
  try {
    const bytes = atob(payload);
    if (btoa(bytes) !== payload) return { ok: false, error: 'invalid_avatar' };
    const isPng = match[1] === 'image/png' && bytes.length >= 8 &&
      [137,80,78,71,13,10,26,10].every((byte, index) => bytes.charCodeAt(index) === byte);
    const isJpeg = match[1] === 'image/jpeg' && bytes.length >= 3 &&
      bytes.charCodeAt(0) === 255 && bytes.charCodeAt(1) === 216 && bytes.charCodeAt(2) === 255;
    const isWebp = match[1] === 'image/webp' && bytes.length >= 12 &&
      bytes.slice(0,4) === 'RIFF' && bytes.slice(8,12) === 'WEBP';
    if (!isPng && !isJpeg && !isWebp) return { ok: false, error: 'invalid_avatar' };
  } catch {
    return { ok: false, error: 'invalid_avatar' };
  }
  return { ok: true, avatar: { mime: match[1] as NonNullable<ProfileRecord['avatar']>['mime'], base64: value } };
}

export type ProfilePatchResult =
  | { ok: true; profile: ProfileRecord }
  | { ok: false; error: 'forbidden' | 'invalid_patch' | 'invalid_nickname' | 'invalid_bio' | 'invalid_privacy' };

export function updateProfile(profile: ProfileRecord, actorId: string, input: unknown): ProfilePatchResult {
  if (actorId !== profile.accountId) return { ok: false, error: 'forbidden' };
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => key !== 'nickname' && key !== 'bio' && key !== 'privacy')) {
    return { ok: false, error: 'invalid_patch' };
  }
  const patch = input as Record<string, unknown>;
  const next = { ...profile, privacy: { ...profile.privacy } };
  if (Object.hasOwn(patch, 'nickname')) {
    if (typeof patch.nickname !== 'string') return { ok: false, error: 'invalid_nickname' };
    const nickname = patch.nickname.trim();
    if (nickname.length > profileLimits.nickname || /[\p{Cc}\p{Bidi_Control}]/u.test(nickname)) {
      return { ok: false, error: 'invalid_nickname' };
    }
    next.nickname = nickname || profile.username;
  }
  if (Object.hasOwn(patch, 'bio')) {
    if (typeof patch.bio !== 'string') return { ok: false, error: 'invalid_bio' };
    const bio = patch.bio.replaceAll('\r\n', '\n').trim();
    if (bio.length > profileLimits.bio || /[\p{Cc}\p{Bidi_Control}]/u.test(bio.replaceAll('\n', ''))) {
      return { ok: false, error: 'invalid_bio' };
    }
    next.bio = bio;
  }
  if (Object.hasOwn(patch, 'privacy')) {
    if (!patch.privacy || typeof patch.privacy !== 'object' || Array.isArray(patch.privacy)) {
      return { ok: false, error: 'invalid_privacy' };
    }
    for (const [key, value] of Object.entries(patch.privacy)) {
      if (key === 'isSearchable' || key === 'sharesPresence') {
        if (typeof value !== 'boolean') return { ok: false, error: 'invalid_privacy' };
        next.privacy[key] = value;
      } else if (key === 'profile' || key === 'nickname' || key === 'bio' || key === 'joinedAt') {
        if (value !== 'public' && value !== 'friends' && value !== 'self') return { ok: false, error: 'invalid_privacy' };
        next.privacy[key] = value;
      } else {
        return { ok: false, error: 'invalid_privacy' };
      }
    }
  }
  return { ok: true, profile: next };
}

export function projectExactDiscovery(
  query: unknown,
  profile: ProfileRecord | null,
  viewer: ProfileViewer | null,
): DiscoveryResult | null {
  // Exact match on the name, case-insensitive: "ALICE-DEV" finds "Alice-Dev", as on GitHub.
  const asked = normalizeUsername(query);
  if (!profile || !viewer || !asked || asked.toLowerCase() !== profile.username.toLowerCase()) return null;
  const isSelf = profile.accountId === viewer.accountId;
  if (!profile.privacy.isSearchable && !isSelf) return null;
  return { ...projectIdentity(profile), relationship: isSelf ? 'self' : viewer.friendship };
}

export const discoveryFields = {
  fuzzy: { label: '模糊匹配', default: true },
  nicknameSearch: { label: '昵称搜索', default: true },
} as const;
