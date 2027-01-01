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

export function privacySettings({ profile, nickname, bio, joinedAt, isSearchable, sharesPresence }: PrivacySettings): PrivacySettings {
  return { profile, nickname, bio, joinedAt, isSearchable, sharesPresence };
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
  if (!profile.privacy.isSearchable && !isSelf && viewer.friendship !== 'friend') return null;
  return { ...projectIdentity(profile), relationship: isSelf ? 'self' : viewer.friendship };
}

export function ageOn(birthday: string, day: string) {
  return Number(day.slice(0,4))-Number(birthday.slice(0,4))-Number(day.slice(5)<birthday.slice(5));
}

export const personalDetails = z.object({
  gender: z.enum(['', 'female', 'male', 'other']),
  birthday: z.string().refine(value => {
    if (!value) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(+date) && date.toISOString().startsWith(value)
      && value >= '1900-01-01' && value <= new Date().toISOString().slice(0, 10);
  }),
  region: z.string().trim().max(64),
}).strict();
export type PersonalDetails = z.infer<typeof personalDetails>;
export const blankDetails: PersonalDetails = { gender: '', birthday: '', region: '' };

const audience = z.enum(['public', 'friends', 'self']);
export const detailScopes = z.object({
  gender: audience, age: audience, birthday: audience, zodiac: audience, region: audience,
}).strict();
export type DetailScopes = z.infer<typeof detailScopes>;
export function initialScopes(scope: Visibility = 'public'): DetailScopes {
  return { gender: scope, age: scope, birthday: scope, zodiac: scope, region: scope };
}

// A viewer never needs the birth year. Each derived value has its own audience.
export interface DisplayDetails {
  gender?: Exclude<PersonalDetails['gender'], ''>;
  age?: number;
  monthDay?: string;
  zodiac?: string;
  region?: string;
}

function zodiacName(date: string): string {
  const month = Number(date.slice(5, 7));
  const start = [20, 19, 21, 20, 21, 22, 23, 23, 23, 24, 23, 22][month - 1]!;
  const signs = ['摩羯', '水瓶', '双鱼', '白羊', '金牛', '双子', '巨蟹', '狮子', '处女', '天秤', '天蝎', '射手'];
  return signs[(month - Number(Number(date.slice(8)) < start)) % 12] + '座';
}

export function projectDetails(details: PersonalDetails, scopes: DetailScopes, homepage: Visibility,
  viewer: 'self' | 'friend' | 'other', today = new Date().toISOString().slice(0, 10)): DisplayDetails {
  const allowed = (value: Visibility) => isVisible(value, viewer === 'self', viewer === 'friend');
  const result: DisplayDetails = {};
  if (!allowed(homepage)) return result;
  if (details.gender && allowed(scopes.gender)) result.gender = details.gender;
  if (details.region && allowed(scopes.region)) result.region = details.region;
  if (details.birthday) {
    if (allowed(scopes.age)) result.age = ageOn(details.birthday, today);
    if (allowed(scopes.birthday)) result.monthDay = details.birthday.slice(5);
    if (allowed(scopes.zodiac)) result.zodiac = zodiacName(details.birthday);
  }
  return result;
}

export interface DiscoverySettings {
  isSearchable: boolean;
  fuzzy: boolean;
  nicknameSearch: boolean;
}

export function effectiveDiscovery({isSearchable, fuzzy, nicknameSearch}: DiscoverySettings): DiscoverySettings {
  return { isSearchable, fuzzy: isSearchable && fuzzy, nicknameSearch: isSearchable && fuzzy && nicknameSearch };
}

const discoverySettings = z.object({
  isSearchable: z.boolean(), fuzzy: z.boolean(), nicknameSearch: z.boolean(),
}).strict().refine(value => (!value.fuzzy || value.isSearchable) && (!value.nicknameSearch || value.fuzzy));

export const discoveryFields = {
  fuzzy: { label: '模糊匹配', default: true },
  nicknameSearch: { label: '昵称搜索', default: true },
} as const;

export function discoveryDefaultSummary() {
  const fields = Object.values(discoveryFields);
  const defaults = [true, false].map(enabled => {
    const names = fields.filter(field => field.default === enabled).map(field => field.label);
    return names.length ? names.join('和') + (enabled ? '，默认开启' : '，默认关闭') : '';
  }).filter(Boolean);
  return '陌生人搜索新增了' + defaults.join('。') + '。';
}

export const detailFields = [
  ['gender','性别'], ['age','年龄'], ['birthday','生日'], ['zodiac','星座'], ['region','地区'],
] as const satisfies readonly (readonly [keyof DetailScopes,string])[];
export const audienceLabels: Record<Visibility, string> = {public:'公开', friends:'仅好友可见', self:'仅自己可见'};

export type NoticeState = DiscoverySettings & Pick<PersonalOptions, 'heatmap' | 'scopes'>;

// Only display choices take part in the summary. Never interpolate personal values.
export function privacySummary(setting: NonNullable<ServiceNotice['setting']>, state: NoticeState, previous?: NoticeState) {
  switch (setting) {
    case 'discovery': {
      const {isSearchable, fuzzy, nicknameSearch} = effectiveDiscovery(state);
      if (!isSearchable) return previous?.isSearchable
        ? '陌生人无法通过搜索找到你。'
        : '你已关闭陌生人搜索，本次更新不会重新开启。';
      if (!fuzzy) return '陌生人需要输入完整的用户名才能找到你。';
      const names = nicknameSearch ? '用户名或昵称' : '用户名';
      return '陌生人只需输入'+names+'的一部分就能找到你。';
    }
    case 'heatmap':
      return state.heatmap ? '能查看你主页的登录用户也能看到活动热力图。' : '活动热力图仅自己可见。';
    case 'scopes': {
      const groups = (['public','friends','self'] as const).map(range => {
        const fields = detailFields.filter(([key]) => state.scopes[key] === range).map(([,name]) => name);
        if (!fields.length) return '';
        return fields.join('、') + (range === 'public' ? '对能查看主页的登录用户公开' : audienceLabels[range]);
      });
      return groups.filter(Boolean).join('。')+'。';
    }
  }
}

export const privacyUpdateTitle = '隐私设置有更新';

export interface ServiceNotice {
  id: string;
  version: number;
  kind: 'privacy' | 'terms' | 'announcement';
  title: string;
  description: string;
  introduction?: string;
  note?: string;
  setting?: 'discovery' | 'heatmap' | 'scopes';
}
export interface PersonalOptions extends DiscoverySettings, PrivacySettings {
  available: { discovery: boolean; scopes: boolean; heatmap: boolean; notices: boolean; activity: boolean; applications: boolean };
  heatmap: boolean;
  scopes: DetailScopes;
  details: PersonalDetails;
  pending: ServiceNotice[];
  revision: number;
}
export const optionPatch = z.object({
  revision: z.number().int().nonnegative(),
  fuzzy: z.boolean().optional(), nicknameSearch: z.boolean().optional(), heatmap: z.boolean().optional(),
  details: personalDetails.optional(), scopes: detailScopes.optional(),
}).strict();
export type OptionPatch = z.infer<typeof optionPatch>;
const receiptChoice = z.object({
  id: z.string().min(1).max(64), version: z.number().int().positive(),
  enabled: z.boolean().optional(), scopes: detailScopes.optional(), discovery: discoverySettings.optional(),
}).strict();
export type ReceiptChoice = z.infer<typeof receiptChoice>;

export const activityFirstYear = 1900;
const activityDate = z.string().regex(/^\d{4}-\d\d-\d\d$/).refine(value => {
  const time = Date.parse(value+'T00:00:00Z');
  return value >= activityFirstYear+'-01-01' && Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
});
export const activityWindow = z.union([
  z.literal('recent'), z.literal('current'), z.literal('year'),
  z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).strict(),
  z.object({ from: activityDate, to: activityDate }).strict().refine(({from,to}) => from <= to),
]);
export type ActivityWindow = z.infer<typeof activityWindow>;
export type ActivitySlice = Exclude<ActivityWindow,string>;

/** Current month to date. An entirely future month is an empty calendar page. */
export function activityMonthEnd(month: string, today: string) {
  if (month===today.slice(0,7)) return today;
  return new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),0)).toISOString().slice(0,10);
}

export const directoryCommand = z.discriminatedUnion('action', [
  z.object({
    action: z.enum(['people', 'requests', 'contacts']),
    text: z.string().trim().max(64),
    cursor: z.string().max(512).optional(),
  }).strict(),
  z.object({ action: z.literal('avatar'), username: z.string().max(39), tag: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z.enum(['people', 'requests', 'contacts']), text: z.string().max(64) }).strict(),
  z.object({ action: z.literal('summary') }).strict(),
  receiptChoice.extend({ action: z.literal('acknowledge'), revision: z.number().int().nonnegative() }),
  z.object({
    action: z.literal('acknowledgePrivacy'), revision: z.number().int().nonnegative(),
    items: z.array(receiptChoice).min(1).max(32),
  }).strict(),
  z.object({ action: z.literal('activity'), username: z.string().max(39),
    year: z.number().int().min(activityFirstYear).max(9999), day: activityDate.optional(), window: activityWindow.optional() }).strict(),
]);
export type DirectoryCommand = z.infer<typeof directoryCommand>;
export type DirectoryScope = 'people' | 'requests' | 'contacts';
export type FriendAction = 'request' | 'accept' | 'reject' | 'cancel' | 'remove';
export const requestDays = 30;
export const verificationLimit = 200;
export const friendCommand = z.object({
  username: z.string(),
  verification: z.string().max(verificationLimit).trim().optional(),
}).strict();
export interface DirectoryEntry {
  account_id: string;
  username: string;
  nickname: string;
  tag: string | null;
  relationship: 'self' | 'friend' | 'available' | 'pending_out' | 'pending_in';
  requested_at: number;
  request?: { outgoing: boolean; expired: boolean; verification: string };
  presence: Presence;
}
export interface DirectoryPage {
  items: DirectoryEntry[];
  next: string | null;
  total: number;
}
export interface DirectorySummary {
  incoming: number;
  expiresInMs?: number;
  options?: PersonalOptions;
}
export interface ActivityDayCell {
  date: string;
  level: number;
  count: number;
  partial: boolean;
}
/** A direct counterpart is relative to the profile owner. Only the viewer resolves local names. */
export type ActivityTarget =
  | { kind: 'direct'; counterpart: 'viewer' | { accountId: string; username: string } | null }
  | { kind: 'group'; title: string };

export type ConversationActivity = {
  id: string;
  messages: number;
  attachments: number;
  reads: number;
} & (
  | { target: Extract<ActivityTarget, {kind:'direct'}>; added: number; removed: number }
  | { target: Extract<ActivityTarget, {kind:'group'}>; added: 0; removed: 0 }
);
export interface ActivityCalendar {
  year: number;
  firstYear: number;
  today: string;
  /** The rolling grid starts here and ends today. Otherwise the grid covers year. */
  recentFrom?: string;
  hidden?: true;
  days: ActivityDayCell[];
  detail?: {
    date: string;
    endDate?: string;
    month?: string;
    /** Earlier than date only while paging through a multi-year selection. */
    rangeStart?: string;
    previous?: ActivitySlice;
    previousActiveMonth?: string;
    private: boolean;
    privateCount: number;
    conversations: ConversationActivity[];
    own?: {
      messages: number; attachments: number; added: number; removed: number; minutes: number; reads: number;
      historical: number;
    };
  };
}
