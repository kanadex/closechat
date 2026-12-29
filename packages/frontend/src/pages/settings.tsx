/*
 * Settings shell and its subpages. Desktop keeps the pane width and nested location;
 * mobile uses the same routes, showing the settings list first and a titled subpage
 * afterwards. Profile writes, privacy changes and fingerprint resets reuse session code.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { ImageAttachment } from '@closechat/shared/protocol';
import {
  Badge, Switch, Button, Checkbox, Field, Input, MenuItem, MenuList, MenuPopover, MenuTrigger, Spinner, Text, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { LoginDevices } from './devices.tsx';
import { PhoneLaptopRegular, ChatRegular, ChevronRightRegular, DocumentSearchRegular, FolderRegular, PeopleRegular,
  StickerRegular, ArrowClockwiseRegular, ArrowDownRegular, ArrowUpRegular, ChevronDownRegular, DeleteRegular, ImageRegular, MoreHorizontalRegular,
  ShieldCheckmarkRegular, SignOutRegular, WeatherSunnyRegular } from '@fluentui/react-icons';
import { ApiError, api, type UserProfile } from '../api.ts';
import { privacySettings, type PersonalOptions, type PrivacySettings, type NoticeState } from '@closechat/shared/profile';
import { useAppToast } from '../feedback.tsx';
import { forgetFingerprint, rememberedFingerprint, saveProfile, signOut } from '../session.ts';
import { conversationsStore, friendsStore, sessionStore, useStore } from '../stores.ts';
import { currentDeviceKey, openProfile, personalPacket, refreshDirectory } from '../secure-projection.ts';
import { formatBytes, formatDateTime, formatJoined } from '../format.ts';
import { StickerSettings } from './sticker-settings.tsx';
import { Link, navigate, tabResume, usePath, useRouteKey, useRouteScroll } from '../router.tsx';
import { settingsDocument, type SettingsSection } from '../route-path.ts';
import { AvatarField, PrivacyGroups, PersonalFields, BioField, NicknameField, PrivacyFields, draftFrom, type ProfileDraft } from '../profile-fields.tsx';
import { AppMenu, ChoiceMenu } from '../surface-motion.tsx';
import { SettingsBody, SettingsGroup, SettingRow, AvatarView, ConfirmDialog, ErrorState, LoadingState, PageHeader, usePaneResize } from '../ui.tsx';
import { accountBarHeight, desktopLayout, settingsPaneWidthBounds, useLayoutPreference } from '../ui-preferences/layout.ts';
import { PuzzlePieceRegular } from '@fluentui/react-icons';
import { usePluginEntries, useContribution, clientBindings } from '../plugins/runtime.ts';
import { PluginSurface, PluginSettingsEntry } from '../plugins/surface.tsx';
import { useThemeMode, type ThemeMode } from '../theme.tsx';
import { cacheIssue, cacheSource, historyCacheLimitBytes, mediaCache, mediaCacheLimits, type CacheIssue, type MediaCacheEntry } from '../media-cache.ts';
import { TelemetrySettings } from '../telemetry-settings.tsx';
import { socketStore } from '../socket.ts';
import { AboutPage } from './about.tsx';
import { PageTransition } from '../motion.tsx';
import { readsFor, useStickerViewport } from '../media/sticker-assets.tsx';
import { MotionSticker } from '../media/lottie.tsx';
import { ImageFrame, ImageViewer } from './chat-images.tsx';
import { captureScroll, restoreScroll, type ScrollSnapshot } from '../scroll-resume.ts';
import { MessageSettingsPage, MessageTrashPage } from './message-settings.tsx';

const desktop = '@media ' + desktopLayout;
const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflow: 'hidden', backgroundColor: tokens.colorNeutralBackground1 },
  frame: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0,
    [desktop]: { display: 'grid', gridTemplateColumns: 'var(--settings-pane-width) minmax(0, 1fr)' } },
  navPane: { position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0,
    borderBottom: '1px solid ' + tokens.colorNeutralStroke2,
    [desktop]: { borderBottom: 'none', borderRight: '1px solid ' + tokens.colorNeutralStroke2,
      backgroundColor: tokens.colorNeutralBackground2 } },
  navHiddenMobile: { '@media (max-width: 767px)': { display: 'none' } },
  navScroll: { flexGrow: 1, minHeight: 0, overflowY: 'auto', padding: '12px', display: 'flex', flexDirection: 'column', gap: '14px' },
  accountCard: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0, padding: '12px', borderRadius: tokens.borderRadiusLarge,
    border: '1px solid ' + tokens.colorNeutralStroke2, backgroundColor: tokens.colorNeutralBackground1, color: 'inherit',
    textDecoration: 'none', ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover } },
  accountText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flexGrow: 1 },
  ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  muted: { color: tokens.colorNeutralForeground3 },
  navGroup: { display: 'flex', flexDirection: 'column', gap: '2px' },
  navItem: { display: 'flex', alignItems: 'center', gap: '10px', minHeight: '38px', padding: '0 12px', minWidth: 0,
    borderRadius: tokens.borderRadiusMedium, textDecoration: 'none', color: tokens.colorNeutralForeground1,
    ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover },
    ':focus-visible': { outline: '1px solid ' + tokens.colorBrandStroke1, outlineOffset: '2px' } },
  navItemActive: { backgroundColor: tokens.colorNeutralBackground1Selected, fontWeight: tokens.fontWeightSemibold,
    boxShadow: 'inset 3px 0 0 ' + tokens.colorBrandBackground },
  navIcon: { flexShrink: 0 },
  navLabel: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  navFooter: { height: accountBarHeight + 'px', flexShrink: 0, boxSizing: 'border-box', display: 'flex', alignItems: 'center',
    padding: '0 8px', borderTop: '1px solid ' + tokens.colorNeutralStroke2 },
  signOut: { justifyContent: 'flex-start', width: '100%', color: tokens.colorPaletteRedForeground1 },
  handle: { display: 'none', [desktop]: { position: 'absolute', insetBlock: 0, insetInlineEnd: '-5px', width: '9px', zIndex: 2,
    display: 'block', cursor: 'ew-resize', backgroundColor: 'transparent', touchAction: 'none',
    ':focus-visible': { outline: '1px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' } } },
  content: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, flexGrow: 1 },
  desktopRoot: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1,
    '@media (max-width: 767px)': { display: 'none' } },
  mobileRoot: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1, [desktop]: { display: 'none' } },
  overview: { padding: '20px', gap: '18px' },
  card: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px', minWidth: 0,
    border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1 },
  row: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 },
  rowBetween: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', minWidth: 0, flexWrap: 'wrap' },
  value: { minWidth: 0, overflowWrap: 'anywhere' },
  mono: { fontFamily: 'ui-monospace, Consolas, monospace', overflowWrap: 'anywhere', fontSize: tokens.fontSizeBase200 },
  actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
  quickGrid: { display: 'grid', gap: '10px', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))' },
  quickLink: { display: 'flex', alignItems: 'center', gap: '10px', padding: '14px', minWidth: 0, color: 'inherit',
    textDecoration: 'none', border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1, ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover } },
  quickText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flexGrow: 1 },
  cacheList: { display: 'flex', flexDirection: 'column', gap: '8px' },
  cacheRow: { display: 'flex', alignItems: 'center', gap: '10px', padding: '12px', minWidth: 0, flexWrap: 'wrap',
    border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1 },
  cacheThumb: { width: '76px', height: '76px', flexShrink: 0, overflow: 'hidden', borderRadius: tokens.borderRadiusMedium },
  stickerThumb:{width:'100%',height:'100%',display:'grid',placeItems:'center',fontSize:'26px',
    backgroundColor:tokens.colorNeutralBackground2,color:tokens.colorNeutralForeground3,
    '& img':{width:'100%',height:'100%',objectFit:'contain'}},
  inspect:{display:'grid',placeItems:'center',width:'100%',height:'100%',minWidth:0,padding:'2px',fontSize:'26px'},
  cacheMain: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 'min(150px,100%)', flex:'1 1 150px' },
  danger: { color: tokens.colorPaletteRedForeground1 },
  usage: { display: 'flex', flexDirection: 'column', gap: '12px', padding: 'var(--setting-inset)', minWidth: 0,
    borderRadius: tokens.borderRadiusXLarge, color: 'inherit', textDecoration: 'none',
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '2px' } },
  historyLine: { display: 'grid', alignItems: 'center', columnGap: '6px', minWidth: 0, minHeight: '60px',
    gridTemplateColumns: 'minmax(0, 1fr) 116px 100px 36px', padding: '0 10px',
    borderTop: '1px solid ' + tokens.colorNeutralStroke2,
    '@container setting-group (max-width: 520px)': { gridTemplateColumns: 'minmax(0, 1fr) 36px', padding: '0 6px' } },
  historyHead: { borderTop: 'none', minHeight: '46px', position: 'sticky', top: 0, zIndex: 1,
    backgroundColor: tokens.colorNeutralBackground2, borderRadius: tokens.borderRadiusXLarge,
    '@container setting-group (max-width: 520px)': { gridTemplateColumns: 'minmax(0, 1fr) auto auto 36px', columnGap: '0px' } },
  sort: { minWidth: 0, paddingInline: '4px', justifyContent: 'flex-start', fontWeight: tokens.fontWeightRegular,
    '@container setting-group (max-width: 520px)': { fontSize: tokens.fontSizeBase200 } },
  sorted: { color: tokens.colorBrandForeground1, fontWeight: tokens.fontWeightSemibold },
  historyName: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, cursor: 'pointer', minHeight: '50px' },
  historyField: { paddingInlineStart: '4px', fontVariantNumeric: 'tabular-nums',
    '@container setting-group (max-width: 520px)': { display: 'none' } },
  compactBytes: { display: 'none', color: tokens.colorNeutralForeground3,
    '@container setting-group (max-width: 520px)': { display: 'block' } },
  selected: { backgroundColor: tokens.colorSubtleBackgroundSelected },
  pager: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', padding: '4px 0 8px' },
  cacheMeta: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
  meter: { width: '100%', height: '8px', borderRadius: tokens.borderRadiusCircular, backgroundColor: tokens.colorNeutralBackground3, overflow: 'hidden' },
  meterFill: { height: '100%', borderRadius: tokens.borderRadiusCircular, backgroundColor: tokens.colorBrandBackground },
  themeGrid: { display: 'grid', gap: '12px', gridTemplateColumns: 'repeat(3, minmax(0, 154px))',
    '@container setting-group (max-width: 480px)': { gap: '6px' } },
  themeCard: { display: 'grid', gap: '8px', padding: 0, minWidth: 0, cursor: 'pointer', position: 'relative',
    border: 'none', borderRadius: tokens.borderRadiusMedium, backgroundColor: 'transparent', color: tokens.colorNeutralForeground1,
    ':hover': { color: tokens.colorBrandForeground1 }, ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '3px' } },
  themeCardSelected: { color: tokens.colorBrandForeground1, '& > div': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' } },
  preview: { aspectRatio: '1.55', width: '100%', boxSizing: 'border-box', borderRadius: tokens.borderRadiusLarge,
    overflow: 'hidden', border: '1px solid ' + tokens.colorNeutralStroke2, display: 'flex', minWidth: 0 },
  previewLight: { backgroundColor: '#f3f6fa', color: '#17212f' },
  previewDark: { backgroundColor: '#17212f', color: '#f3f6fa' },
  previewSystem: { background: 'linear-gradient(90deg, #f3f6fa 50%, #17212f 50%)', color: '#17212f' },
  previewRail: { width: '22%', padding: '6% 4%', display: 'flex', flexDirection: 'column', gap: '5px',
    backgroundColor: 'rgba(127, 145, 164, 0.18)' },
  previewDot: { width: '100%', height: '5px', borderRadius: '3px', backgroundColor: 'currentColor', opacity: 0.38 },
  previewMain: { flexGrow: 1, padding: '8% 6%', display: 'flex', flexDirection: 'column', gap: '10%' },
  previewBubble: { width: '72%', height: '14px', borderRadius: '8px', backgroundColor: 'currentColor', opacity: 0.16 },
  previewBubbleAlt: { width: '54%', height: '14px', borderRadius: '8px', backgroundColor: '#0f6cbd', opacity: 0.82, alignSelf: 'flex-end' },
  themeLabel: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
    '@container setting-group (max-width: 480px)': { '& .fui-Badge': { display: 'none' }, '& .fui-Text': { fontSize: tokens.fontSizeBase200 } } },
  input: { width: '100%', maxWidth: '420px' },
});

const navItems: Array<{ key: Exclude<SettingsSection, 'root' | 'profile/devices' | 'profile/edit' | 'security/fingerprint' | 'data/cache-content' | 'data/history' | 'messages/trash' | `messages/stickers${string}`>;
  label: string; icon: ReactNode }> = [
  { key: 'profile', label: '资料与账户', icon: <PeopleRegular /> },
  { key: 'privacy', label: '隐私与可见范围', icon: <ShieldCheckmarkRegular /> },
  { key: 'security', label: '安全与密码学指纹', icon: <ShieldCheckmarkRegular /> },
  { key: 'data', label: '本地缓存', icon: <FolderRegular /> },
  { key: 'messages', label: '消息', icon: <ChatRegular /> },
  { key: 'appearance', label: '个性化', icon: <WeatherSunnyRegular /> },
  { key: 'about', label: '关于 CloseChat', icon: <DocumentSearchRegular /> },
];

function ProfileSummary() {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  return <>
    <PageHeader title="资料与账户" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>
      <SettingsGroup title="账户资料">
        <div className={styles.row}>
          <AvatarView name={profile.nickname || profile.username} src={profile.avatar} size={64} />
          <div className={styles.accountText}>
            <Text weight="semibold" size={500}>{profile.nickname || profile.username}</Text>
            <Text size={200} className={styles.muted}>{profile.username}</Text>
            {profile.bio ? <Text size={200} className={styles.value}>{profile.bio}</Text> : null}
          </div>
        </div>
        <Text size={200} className={styles.muted}>加入时间：{formatJoined(profile.joined_at)}</Text>
        <div className={styles.actions}>
          <Button appearance="primary" onClick={() => navigate('/settings/profile/edit')}>编辑资料</Button>
        </div>
      </SettingsGroup>
      <SettingsGroup title="设备" rows>
        <SettingRow to="/settings/profile/devices" title="登录设备" icon={<PhoneLaptopRegular />} hint="查看或退出其他设备上的登录" />
      </SettingsGroup>
      <SettingsGroup title="隐私" rows>
        <SettingRow to="/settings/privacy" title="管理可见范围" icon={<ShieldCheckmarkRegular />}
          hint="管理主页、资料展示、陌生人搜索和在线状态" />
      </SettingsGroup>
    </SettingsBody>
  </>;
}

function AccountSettingsBody({ children }: { children: (options: PersonalOptions) => ReactNode }) {
  const { summary, error } = useStore(friendsStore);
  const options = summary?.options;
  const issue = error || (summary && !options?.profile ? '隐私设置不可用，请检查服务版本。' : '');
  return <SettingsBody loading={!options && !issue}>
    {issue && <ErrorState message={issue} onRetry={refreshDirectory}/>}
    {options?.profile && children(options)}
  </SettingsBody>;
}

function ProfileEditor() {
  return <>
    <PageHeader title="编辑资料" ancestors={[{ label: '设置', to: '/settings' }, { label: '资料与账户', to: '/settings/profile' }]} />
    <AccountSettingsBody>{options => <ProfileForm options={options}/>}</AccountSettingsBody>
  </>;
}

function ProfileForm({ options }: { options: PersonalOptions }) {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  const [draft, setDraft] = useState<ProfileDraft>(() => draftFrom(profile));
  const [privateDraft,edit] = useState<Pick<PersonalOptions,'revision'|'details'>>();
  const [username, setUsername] = useState(profile.username);
  const [renamesLeft, setRenamesLeft] = useState(profile.username_changes_remaining ?? 3);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();

  const save = async () => {
    setBusy(true); setErrors({});
    try {
      const renaming = username.trim() !== profile.username;
      const wire = await api.updateProfile({
        ...(privateDraft ? {extension:await personalPacket(privateDraft)} : {}),
        ...(renaming ? { username: username.trim() } : {}),
        nickname: draft.nickname, bio: draft.bio, avatar: draft.avatar,
      });
      const key = currentDeviceKey();
      const updated = key ? await openProfile(key, wire) : { ...wire, avatar: null } as UserProfile;
      saveProfile(updated);
      if (privateDraft) { edit(undefined); refreshDirectory(); }
      setDraft(draftFrom(updated)); setUsername(updated.username);
      if (typeof updated.username_changes_remaining === 'number') setRenamesLeft(updated.username_changes_remaining);
      toast.success(renaming ? '用户名与资料已更新' : '资料已保存');
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fields).length) {
        const mapped: Record<string, string> = {};
        for (const key of Object.keys(error.fields)) mapped[key] = key === 'nickname' ? '昵称不合法'
          : key === 'bio' ? '简介不合法' : key === 'username'
            ? (error.code === 'username_unavailable' ? '这个用户名已被占用' : '用户名格式不符合规则') : '资料不合法';
        setErrors(mapped);
      } else toast.error('资料保存失败', error);
    } finally { setBusy(false); }
  };

  return <>
      <SettingsGroup title="个人资料">
        <div className={styles.row}><AvatarField value={draft.avatar} error={errors.avatar ?? ''}
          onChange={avatar => setDraft(previous => ({ ...previous, avatar }))} /></div>
        <Field label="用户名" validationState={errors.username ? 'error' : 'none'} validationMessage={errors.username ?? null}
          hint={'公开身份，好友靠它找到你。1–39 位字母、数字与单个连字符；每天最多修改 3 次，今天还剩 ' + renamesLeft + ' 次。'}>
          <Input className={styles.input} value={username} autoComplete="off" onChange={(_, data) => setUsername(data.value)} />
        </Field>
        <NicknameField username={profile.username} value={draft.nickname} error={errors.nickname ?? ''}
          onChange={nickname => setDraft(previous => ({ ...previous, nickname }))} />
        <BioField value={draft.bio} error={errors.bio ?? ''} onChange={bio => setDraft(previous => ({ ...previous, bio }))} />
      </SettingsGroup>
      {options.available.scopes && <PersonalFields scopes={options.scopes} value={privateDraft?.details ?? options.details}
        change={details => edit({revision:privateDraft?.revision ?? options.revision,details})}/>}
      {!options.available.scopes && <Text>更多资料暂不可用，请检查连接或联系管理员确认数据库已同步。</Text>}
      <div className={styles.actions}>
        <Button appearance="primary" disabled={busy} onClick={() => void save()} icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '保存中…' : '保存资料'}
        </Button>
        <Button appearance="secondary" onClick={() => {
          const current = sessionStore.get().profile!;
          edit(undefined);
          setDraft(draftFrom(current)); setUsername(current.username); setErrors({});
        }}>撤销修改</Button>
      </div>
  </>;
}

function PrivacyPage() {
  return <>
    <PageHeader title="隐私与可见范围" ancestors={[{ label: '设置', to: '/settings' }]} />
    <AccountSettingsBody>{options => <>
      <PrivacyForm options={options}/>
      <TelemetrySettings/>
    </>}</AccountSettingsBody>
  </>;
}

type PrivacyDraft = Partial<PrivacySettings & NoticeState> & {revision: number};

function PrivacyForm({ options }: { options: PersonalOptions }) {
  const styles = useStyles();
  const toast = useAppToast();
  const [busy, setBusy] = useState(false);
  const [draft, edit] = useState<PrivacyDraft>();
  const { available } = options;
  const current = { ...options, ...draft };
  const missing = [
    !available.discovery && '模糊匹配和昵称搜索', !available.scopes && '资料展示',
    (!available.heatmap || !available.activity) && '主页活动', !available.notices && '隐私通知',
  ].filter(Boolean);

  function change(patch: Partial<PrivacyDraft>) {
    edit(previous => ({revision: options.revision, ...previous, ...patch}));
  }

  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    try {
      const fuzzy = available.discovery ? draft.fuzzy : undefined;
      const { revision, scopes, heatmap } = draft;
      const extension = fuzzy !== undefined || scopes !== undefined || heatmap !== undefined
        ? await personalPacket({revision, fuzzy, nicknameSearch:available.discovery ? draft.nicknameSearch : undefined, scopes, heatmap})
        : undefined;
      const wire = await api.updateProfile({ privacy: privacySettings(current), ...(extension && {extension}) });
      const key = currentDeviceKey();
      const updated = key ? await openProfile(key, wire) : { ...wire, avatar: null } as UserProfile;
      saveProfile(updated);
      edit(undefined);
      refreshDirectory();
      toast.success('可见范围已更新');
    } catch (error) { toast.error('可见范围保存失败', error); }
    finally { setBusy(false); }
  }

  return <>
    {missing.length > 0 && <Text role="status">{missing.join('、')}尚不可用，请联系管理员检查数据库同步状态。</Text>}
    <PrivacyFields grouped privacy={privacySettings(current)} onChange={change} />
    <PrivacyGroups disabled={busy} change={change} searchReady={available.discovery} discovery={current}
      scopes={available.scopes ? current.scopes : undefined}
      heatmap={available.heatmap ? current.heatmap : undefined}/>
    <SettingsGroup title="在线状态" rows>
      <SettingRow title="向好友显示在线状态">
        <Switch aria-label="向好友显示在线状态" checked={current.sharesPresence} disabled={busy}
          onChange={(_,data) => change({sharesPresence:data.checked})}/>
      </SettingRow>
    </SettingsGroup>
    <div className={styles.actions}>
      <Button appearance="primary" disabled={busy || !draft} onClick={() => void save()} icon={busy ? <Spinner size="tiny" /> : null}>
        {busy ? '保存中…' : '保存可见范围'}
      </Button>
      <Button appearance="secondary" disabled={busy || !draft} onClick={() => edit(undefined)}>撤销修改</Button>
    </div>
  </>;
}

function FingerprintDetail({ fingerprint, onClear }: { fingerprint: string | null; onClear: () => void }) {
  const styles = useStyles();
  return <>
    <PageHeader title="密码学指纹" ancestors={[{ label: '设置', to: '/settings' }, { label: '安全与密码学指纹', to: '/settings/security' }]} />
    <SettingsBody>
      <SettingsGroup title="服务器公钥指纹">
        <Text className={styles.mono}>{fingerprint ?? '尚未记录（下次连接时记录）'}</Text>
        <Text size={200} className={styles.muted}>首次连接时记录服务器公钥指纹，之后指纹变化会中止连接。请通过可信渠道与服务器管理员核对；服务器更换密钥后清除这里的记录，再重新登录。</Text>
        <div className={styles.actions}><Button appearance="secondary" onClick={onClear} disabled={!fingerprint}>清除已记住的指纹</Button></div>
      </SettingsGroup>
    </SettingsBody>
  </>;
}

function SecurityPage({ fingerprint, onClear }: { fingerprint: string | null; onClear: () => void }) {
  const styles = useStyles();
  const identity = useStore(sessionStore).identity;
  return <>
    <PageHeader title="安全与密码学指纹" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>
      <SettingsGroup title="服务器验证" rows>
        <SettingRow to="/settings/security/fingerprint" icon={<ShieldCheckmarkRegular />} title="服务器公钥指纹"
          hint={<span className={styles.mono}>{fingerprint ?? '尚未记录'}</span>} />
      </SettingsGroup>
      <SettingsGroup title="当前设备" rows>
        <SettingRow title="设备标识" hint={<span className={styles.mono}>{identity?.device_id ?? '未登录'}</span>} />
        <SettingRow title="会话标识" hint={<span className={styles.mono}>{identity?.session_id ?? '未登录'}</span>} />
        <SettingRow title="登录状态" hint="退出登录会撤销当前会话，本机设备标识会保留。" />
      </SettingsGroup>
      <SettingsGroup title="传输与存储" rows>
        <SettingRow title="云聊消息" hint="消息使用设备封包传输。服务端可解密消息以同步多端和读取历史，当前未提供端到端加密。管理端没有消息解密入口。" />
        <SettingRow title="本机信任记录" hint="服务器更换密钥后，核对新指纹再重新登录。" stack>
          <Button appearance="secondary" onClick={onClear} disabled={!fingerprint}>清除已记住的指纹</Button>
        </SettingRow>
      </SettingsGroup>
    </SettingsBody>
  </>;
}

const cacheKinds = { all:'全部', chat:'聊天图片', personal:'个人表情', pack:'贴纸包' };
type CacheKind = keyof typeof cacheKinds;
function cacheKind(id:string): Exclude<CacheKind,'all'> {
  if (id.startsWith('sticker/pack-')) return 'pack';
  return id.startsWith('sticker/') ? 'personal' : 'chat';
}

// A preview must reflect a stored variant. Never download an absent cover or
// turn an inspection into an access that prevents age-based cleanup.
function CachedSticker({entry,hasCover}: {entry:MediaCacheEntry;hasCover:boolean}) {
  const styles = useStyles();
  const {root,visible} = useStickerViewport();
  const auth = useStore(sessionStore).device?.authKey;
  const [play,setPlay] = useState(false);
  const [attempt,retry] = useState(0);
  const [result,setResult] = useState<{auth:Uint8Array; variant:string; blob:Blob; url:string} | null>();
  const original = entry.variant === 'original';
  const variant = play ? entry.variant : hasCover ? 'preview' : undefined;
  const id = entry.mediaId.slice('sticker/'.length);
  const current = result?.auth === auth && result?.variant === variant ? result : undefined;
  useEffect(()=>{
    setResult(undefined);
    if (!visible) { setPlay(false); return; }
    if (!auth || !variant) return;
    let url = '';
    const release = readsFor(auth).subscribe(id,variant,blob=>{
      if (!blob) { setResult(null); return; }
      if (blob.type !== 'application/x-tgsticker') url = URL.createObjectURL(blob);
      setResult({auth,variant,blob,url});
    },()=>true,undefined,'inspect');
    return ()=>{ release(); if (url) URL.revokeObjectURL(url); };
  },[auth,id,visible,variant,attempt]);
  const label = result === null ? '重试缓存预览' : play ? '停止预览' : '预览本机副本';
  const content = current ? current.url
    ? <img alt="" src={current.url} decoding="async" />
    : <MotionSticker blob={current.blob} grid label="缓存动画"/>
    : result === null ? <ArrowClockwiseRegular/> : variant && auth ? <Spinner size="tiny"/> : <StickerRegular/>;
  return <span ref={root} className={styles.stickerThumb}>
    {original || result === null ? <Button className={styles.inspect} appearance="subtle"
      aria-label={label} title={label} aria-pressed={play}
      onClick={()=>result === null ? retry(n=>n+1) : setPlay(!play)}>{content}</Button> : content}
  </span>;
}

type CacheView = { page: number; order: string[]; kind?:CacheKind } & ScrollSnapshot;
const imagePageSize = 24;
const imageEntryKey = (entry: MediaCacheEntry) => entry.variant + ':' + entry.mediaId;

// 预览会更新访问时间。恢复标签页时只重排仍存在的本页条目，不复用过期元数据。
function resumeImageOrder(list: MediaCacheEntry[], view?: CacheView) {
  if (!view?.order?.length || !list.length) return list;
  const remaining = new Map(list.map(entry => [imageEntryKey(entry), entry]));
  const retained: MediaCacheEntry[] = [];
  for (const key of view.order) {
    const entry = remaining.get(key);
    if (entry) retained.push(entry);
    remaining.delete(key);
  }
  const next = [...remaining.values()];
  const page = Math.min(view.page, Math.floor((list.length - 1) / imagePageSize));
  next.splice(page * imagePageSize, 0, ...retained);
  return next;
}

const cacheAncestors = [{ label: '设置', to: '/settings' }, { label: '本地缓存', to: '/settings/data' }];

function CacheMenu({ label, caption, disabled = false, children }: {
  label: string; caption?: string; disabled?: boolean; children: ReactNode;
}) {
  return <AppMenu positioning={{ position: 'below', align: 'end' }}>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance={caption ? 'secondary' : 'subtle'} data-subtle-menu-trigger="true" aria-label={label}
        disabled={disabled} iconPosition={caption ? 'after' : 'before'}
        icon={caption ? <ChevronDownRegular /> : <MoreHorizontalRegular />}>{caption}</Button>
    </MenuTrigger>
    <MenuPopover><MenuList>{children}</MenuList></MenuPopover>
  </AppMenu>;
}

function useCacheOperations({ images = false, empty, refresh }: {
  images?: boolean; empty: boolean; refresh: () => Promise<void>;
}) {
  const styles = useStyles();
  const toast = useAppToast();
  const [days, setDays] = useState<number>();
  const [busy, setBusy] = useState(false);
  const kind = images ? '图片缓存' : '本地缓存';
  const clear = async () => {
    if (days === undefined || busy) return;
    setBusy(true);
    try {
      const removed = !days && !images ? await mediaCache.clearAll()
        : await mediaCache.clearOlderThan(days * 86_400_000, images ? 'images' : 'all');
      setDays(undefined);
      await refresh();
      toast.success(removed === 0 ? '没有符合条件的缓存' : kind + '已清理',
        removed ? '已清理 ' + removed + ' 项缓存。' : undefined);
    } catch (error) { toast.error('清理缓存失败', error); }
    finally { setBusy(false); }
  };
  const ranges = [7, 30, 0].map(age => <MenuItem key={age} disabled={empty} icon={<DeleteRegular />}
    className={age ? undefined : styles.danger} onClick={() => setDays(age)}>
    {age ? '清理 ' + age + ' 天未使用的缓存' : '清理全部' + kind}
  </MenuItem>);
  return {
    actions: <CacheMenu label={kind + '操作'} {...(!images && { caption: '清理缓存' })} disabled={busy}>
      <MenuItem icon={<ArrowClockwiseRegular />} onClick={() => void refresh()}>刷新</MenuItem>
      {ranges}
    </CacheMenu>,
    imageRanges: images && <CacheMenu label="清理范围" caption="清理范围" disabled={busy || empty}>{ranges}</CacheMenu>,
    dialog: <ConfirmDialog open={days !== undefined} options={{title: '清理' + kind, danger: true, busy, confirmLabel: '清理',
      message: (days ? '清理最近 ' + days + ' 天未使用的' : '清理全部') +
        (images ? '图片副本，包含表情图片。聊天记录缓存会保留。' : '本机副本，包含聊天记录、图片和表情。') +
        '云端消息、表情库和云空间不受影响。' }}
      onCancel={() => setDays(undefined)} onConfirm={() => void clear()} />,
  };
}

const cacheMessages: Record<CacheIssue, string> = {
  blocked: '其他标签页仍在使用旧版缓存。请关闭本站的其他标签页，升级完成后会自动刷新。',
  permission: '本站的本地存储访问被阻止。请检查站点数据权限，允许后重试。',
  newer: '本机缓存由较新版本创建。请刷新页面或使用新版客户端，已保留原有数据。',
  unsupported: '当前环境没有提供 IndexedDB，本机加密缓存暂不可用。',
  quota: '本地存储空间不足。请释放设备空间后重试。',
  schema: '本机缓存结构与当前页面不匹配。请刷新页面，已保留原有数据。',
  closed: '本地缓存连接已中断，请重试。',
  read: '暂时无法读取本地缓存，请重试。',
};

function useCacheRefresh(refresh: () => Promise<void>) {
  useEffect(() => {
    const run = () => { void refresh(); };
    const unsubscribe = mediaCache.onUpgradeSettled(run);
    run();
    return unsubscribe;
  }, []);
}

function CacheContentPage() {
  const styles = useStyles();
  const cacheRoute = useRouteKey('cache');
  const [saved] = useState(() => tabResume.read<CacheView>(cacheRoute));
  const bodyRef = useRef<HTMLDivElement>(null);
  const restorePending = useRef<CacheView | undefined>(saved);
  const [entries, setEntries] = useState<MediaCacheEntry[]>([]);
  const [stats, setStats] = useState<Awaited<ReturnType<typeof mediaCache.stats>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(saved?.page ?? 0);
  const [kind,setKind] = useState<CacheKind>(saved?.kind ?? 'all');
  const [viewer, setViewer] = useState<{ id: string; open: boolean } | undefined>();
  const refresh = async () => {
    setLoading(true);
    try {
      const {entries:list, stats:current} = await mediaCache.inspectImages();
      setEntries(list); setStats(current);
    } finally { setLoading(false); }
  };
  useCacheRefresh(refresh);
  const cleanup = useCacheOperations({ images: true, empty: !stats?.available || !stats.entries || loading, refresh });

  const categories = useMemo(()=> {
    const counts = {all:entries.length,chat:0,personal:0,pack:0};
    const covers = new Set<string>();
    for (const entry of entries) {
      counts[cacheKind(entry.mediaId)]++;
      if (entry.variant === 'preview') covers.add(entry.mediaId);
    }
    const options = (Object.keys(cacheKinds) as CacheKind[]).map(value=>({
      value,label:cacheKinds[value]+' ('+counts[value]+')',
    }));
    return {options,covers};
  },[entries]);
  const filtered = useMemo(()=>resumeImageOrder(
    kind === 'all' ? entries : entries.filter(entry=>cacheKind(entry.mediaId)===kind),
    kind === (saved?.kind ?? 'all') ? saved : undefined),[entries,kind,saved]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / imagePageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const visibleEntries = filtered.slice(currentPage * imagePageSize, (currentPage + 1) * imagePageSize);

  // 返回同一页时先重建列表，再把视口放回上次读到的卡片；卡片消失时退回像素位置。
  useLayoutEffect(() => {
    const root = bodyRef.current;
    const view = restorePending.current;
    if (!root || !view || loading) return;
    restorePending.current = undefined;
    restoreScroll(root, view, '[data-cache-entry]', 'data-cache-entry');
  }, [loading, visibleEntries.length]);

  const latest = useRef({ page: currentPage, kind, loaded: !loading, visibleEntries });
  useLayoutEffect(() => { latest.current = { page: currentPage, kind, loaded: !loading, visibleEntries }; });
  useLayoutEffect(() => () => {
    const root = bodyRef.current;
    const state = latest.current;
    if (!root || !state.loaded) return;
    tabResume.save(cacheRoute, { page: state.page, kind:state.kind, order: state.visibleEntries.map(imageEntryKey),
      ...captureScroll(root, '[data-cache-entry]', 'data-cache-entry') });
  }, [cacheRoute]);

  return <>
    <PageHeader title="缓存内容" ancestors={cacheAncestors} actions={cleanup.actions} />
    {cleanup.dialog}
    <SettingsBody bodyRef={bodyRef}>
      <SettingsGroup title="加密图片缓存">
        <div className={styles.rowBetween}>
          <Text weight="medium">{stats?.available ? '已用 ' + formatBytes(stats.bytes) + '，共 ' + stats.entries + ' 项' : '图片缓存'}</Text>
          {cleanup.imageRanges}
        </div>
        {stats?.available && <div className={styles.rowBetween}>
          <Text>预览图 {formatBytes(stats.preview.bytes)}</Text>
          <Text>原图 {formatBytes(stats.original.bytes)}</Text>
        </div>}
        {stats?.available && <div className={styles.rowBetween}>
          <Text>缓存来源</Text>
          <ChoiceMenu<CacheKind> inline label="筛选缓存来源" options={categories.options} value={kind}
            onChange={value=>{setKind(value);setPage(0);bodyRef.current?.scrollTo({top:0});}}/>
        </div>}
        <Text size={200} className={styles.muted}>贴纸包包含封面、动画和回应效果。预览需确认读取权限。清理范围适用于所有来源，保留聊天记录和云端文件。</Text>
      </SettingsGroup>
      {loading ? <LoadingState label="正在读取本地缓存" /> : stats && !stats.available
        ? <ErrorState message={cacheMessages[stats.issue ?? 'read']} onRetry={() => void refresh()} />
        : filtered.length === 0 ? <SettingsGroup title="暂无缓存内容">
          <Text size={200} className={styles.muted}>{entries.length ? '这个来源没有缓存。可以切换来源查看其他副本。' : '查看图片、表情或贴纸后，验证通过的副本会加密保存在本机。'}</Text></SettingsGroup>
        : <div className={styles.cacheList} role="list" aria-label="缓存内容列表">
          {visibleEntries.map(entry => {
            const source = cacheKind(entry.mediaId);
            const attachment: ImageAttachment = { id: entry.mediaId, kind: 'image', width: 512, height: 512,
              bytes: entry.bytes, mime: 'image/webp' };
            return <div className={styles.cacheRow} role="listitem" data-cache-entry={imageEntryKey(entry)}
              data-cache-kind={source} key={imageEntryKey(entry)}>
              <div className={styles.cacheThumb}>
                {source === 'chat'
                  ? <ImageFrame thumbnail attachment={attachment} onOpen={() => setViewer({ id: entry.mediaId, open: true })} />
                  : <CachedSticker entry={entry} hasCover={categories.covers.has(entry.mediaId)} />}
              </div>
              <div className={styles.cacheMain}>
                <div className={styles.cacheMeta}>
                  {source !== 'chat' && <Badge appearance="outline">{cacheKinds[source]}</Badge>}
                  <Badge appearance="outline">{source === 'pack'
                    ? entry.variant === 'preview' ? '封面' : '动画'
                    : entry.variant === 'preview' ? '预览图' : '原图'}</Badge>
                  <Text className={styles.mono} title={entry.mediaId}>{source === 'pack'
                    ? entry.mediaId.slice(13,25)+'…'+entry.mediaId.slice(-6)
                    : entry.mediaId.replace(/^sticker\//,'')}</Text>
                </div>
                <div className={mergeClasses(styles.cacheMeta, styles.muted)}>
                  <Text size={200}>{formatBytes(entry.storedBytes)}</Text>
                  <Text size={200}>上次使用 {formatDateTime(entry.lastAccessed)}</Text>
                  <Text size={200}>保存于 {formatDateTime(entry.createdAt)}</Text>
                </div>
              </div>
            </div>;
          })}
        </div>}
      {filtered.length > imagePageSize ? <div className={styles.pager}>
        <Button appearance="secondary" disabled={currentPage === 0} onClick={() => { setPage(currentPage - 1); bodyRef.current?.scrollTo({ top: 0 }); }}>上一页</Button>
        <Text size={200} className={styles.muted}>第 {currentPage + 1} / {pageCount} 页</Text>
        <Button appearance="secondary" disabled={currentPage >= pageCount - 1} onClick={() => { setPage(currentPage + 1); bodyRef.current?.scrollTo({ top: 0 }); }}>下一页</Button>
      </div> : null}
      {viewer && <ImageViewer id={viewer.id} open={viewer.open} onClose={() => setViewer({ ...viewer, open: false })}
        onExited={() => setViewer(undefined)} />}
    </SettingsBody>
  </>;
}

function DataPage() {
  const styles = useStyles();
  const [usage, setUsage] = useState<{
    images: number | undefined; history: number | undefined; issue: CacheIssue | undefined;
  }>();
  const refresh = async () => {
    const [images, history] = await Promise.allSettled([mediaCache.stats(), mediaCache.snapshotTotal()]);
    const imageIssue = images.status === 'rejected' ? cacheIssue(images.reason) : images.value.issue;
    setUsage({
      images: images.status === 'fulfilled' && images.value.available ? images.value.bytes : undefined,
      history: history.status === 'fulfilled' ? history.value.bytes : undefined,
      issue: imageIssue ?? (history.status === 'rejected' ? cacheIssue(history.reason) : undefined),
    });
  };
  useCacheRefresh(refresh);
  const cleanup = useCacheOperations({ empty: !usage || !!usage.issue || (!usage.images && !usage.history), refresh });
  const card = (title: string, path: string, label: string, bytes: number, limit: number, icon: ReactNode) =>
    <SettingsGroup title={title} rows>
      <Link to={path} className={styles.usage}>
        <div className={styles.rowBetween}>
          <div className={styles.row}>{icon}<Text weight="medium">{label}</Text></div>
          <ChevronRightRegular aria-hidden="true" />
        </div>
        <div className={styles.meter}><div className={styles.meterFill}
          style={{ width: Math.min(100, bytes / limit * 100) + '%' }} /></div>
        <Text size={200} className={styles.muted}>已用 {formatBytes(bytes)} / {limit / 1024 / 1024} MiB</Text>
      </Link>
    </SettingsGroup>;
  return <>
    <PageHeader title="本地缓存" ancestors={[{ label: '设置', to: '/settings' }]} actions={cleanup.actions} />
    {cleanup.dialog}
    <SettingsBody loading={!usage}>
      {usage?.images !== undefined &&
        card('加密图片缓存', '/settings/data/cache-content', '查看缓存内容', usage.images, mediaCacheLimits.maxBytes, <ImageRegular />)}
      {usage?.history !== undefined &&
        card('聊天记录缓存', '/settings/data/history', '按会话管理', usage.history, historyCacheLimitBytes, <ChatRegular />)}
      {usage?.issue && <SettingsGroup title={usage.images !== undefined ? '聊天记录缓存' : usage.history !== undefined ? '加密图片缓存' : '本地存储'}>
        <ErrorState message={cacheMessages[usage.issue]} onRetry={() => void refresh()} />
      </SettingsGroup>}
      <SettingsGroup title="缓存与云空间">
        <Text size={200} className={styles.muted}>云空间是你的云端配额，保存你发送的图片和之后的其他附件；本地缓存只是这台浏览器里的副本。清理本地缓存不会减少云空间用量，也不会删除已经发送的消息。</Text>
      </SettingsGroup>
    </SettingsBody>
  </>;
}

type HistoryView = { field: 'lastAccessed' | 'bytes'; descending: boolean; page: number };
type HistoryGroup = Awaited<ReturnType<typeof mediaCache.snapshotUsage>>['groups'][number];

function HistoryCachePage() {
  const styles = useStyles();
  const toast = useAppToast();
  const { conversations } = useStore(conversationsStore);
  const route = useRouteKey('history-cache');
  const [view, setView] = useState<HistoryView>(() => tabResume.read<HistoryView>(route)
    ?? {field: 'bytes', descending: true, page: 0});
  const [groups, setGroups] = useState<HistoryGroup[]>();
  const [issue, setIssue] = useState<CacheIssue>();
  const [selected, setSelected] = useState(new Set<string>());
  const [target, setTarget] = useState<{ keys: string[]; label: string; bytes: number }>();
  const [busy, setBusy] = useState(false);
  const [byGroup, setByGroup] = useState(new Map<string, string>());
  const scroll = useRouteScroll({anchor: 'data-history-usage', ready: !!groups});
  const pageSize = 48;
  const refresh = async () => {
    try {
      const {groups: next} = await mediaCache.snapshotUsage();
      setIssue(undefined);
      setGroups(next);
      setSelected(current => new Set(next.filter(row => current.has(row.group)).map(row => row.group)));
    } catch (error) { setIssue(cacheIssue(error)); }
  };
  useCacheRefresh(refresh);
  useLayoutEffect(() => { tabResume.save(route, view); }, [route, view]);
  const hashes = useRef(new Map<string, Promise<string>>());
  useEffect(() => {
    let live = true;
    const ids = conversations.map(c => c.conversation_id);
    const next = new Map(ids.map(id => [id, hashes.current.get(id) ?? cacheSource(id, 0)] as const));
    hashes.current = next;
    void Promise.all(ids.map(async id => [await next.get(id)!, id] as const))
      .then(pairs => { if (live) setByGroup(new Map(pairs)); }, () => { if (live) hashes.current.clear(); });
    return () => { live = false; };
  }, [conversations]);
  const peers = useMemo(() => new Map(conversations.map(c => [c.conversation_id, c])), [conversations]);
  const sorted = useMemo(() => (groups ?? []).map((row, index) => ({...row, index})).sort((a, b) =>
    (view.descending ? -1 : 1) * (a[view.field] - b[view.field]) || a.group.localeCompare(b.group)),
    [groups, view.field, view.descending]);
  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const page = Math.min(view.page, pageCount - 1);
  const move = (next: HistoryView) => {
    setView(next);
    scroll.current?.scrollTo({top: 0});
  };
  const sortButton = (field: HistoryView['field'], label: string) => {
    const active = view.field === field;
    const descending = !active || !view.descending;
    return <Button appearance="subtle" size="small" iconPosition="after"
      className={mergeClasses(styles.sort, active && styles.sorted)}
      aria-label={'按' + label + (descending ? '降序' : '升序')} aria-pressed={active}
      icon={active ? view.descending ? <ArrowDownRegular /> : <ArrowUpRegular /> : null}
      onClick={() => move({field, descending, page: 0})}>{label}</Button>;
  };
  const toggle = (group: string) => setSelected(current => {
    const next = new Set(current);
    if (next.has(group)) next.delete(group);
    else next.add(group);
    return next;
  });
  const ask = (rows: HistoryGroup[], label: string) => setTarget({
    keys: rows.map(row => row.group), label, bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
  });
  const clear = async () => {
    if (!target || busy) return;
    setBusy(true);
    try {
      await mediaCache.clearHistory(target.keys);
      setTarget(undefined);
      await refresh();
      toast.success('已清理所选会话的本地聊天记录缓存');
    } catch (error) { toast.error('清理缓存失败', error); }
    finally { setBusy(false); }
  };
  const all = sorted.length > 0 && selected.size === sorted.length;
  return <>
    <PageHeader title="聊天记录缓存" ancestors={cacheAncestors} />
    <SettingsBody bodyRef={scroll} loading={!groups && !issue}>
      {issue ? <ErrorState message={cacheMessages[issue]} onRetry={() => void refresh()} /> :
        <SettingsGroup title="会话" rows>
          <div className={mergeClasses(styles.historyLine, styles.historyHead)}>
            <Checkbox shape="circular" label={selected.size ? '已选 ' + selected.size : '全选'} aria-label="全选会话"
              disabled={!sorted.length || busy} checked={all || (selected.size ? 'mixed' : false)}
              onChange={() => setSelected(new Set(all ? [] : sorted.map(row => row.group)))} />
            {sortButton('lastAccessed', '时间')}
            {sortButton('bytes', '大小')}
            <CacheMenu label="会话缓存操作" disabled={busy}>
              <MenuItem icon={<ArrowClockwiseRegular />} onClick={() => void refresh()}>刷新</MenuItem>
              <MenuItem disabled={!selected.size} icon={<DeleteRegular />} className={styles.danger}
                onClick={() => ask(sorted.filter(row => selected.has(row.group)), '选中的 ' + selected.size + ' 个会话')}>清理所选会话</MenuItem>
            </CacheMenu>
          </div>
          <div role="list" aria-label="会话缓存列表">
            {sorted.slice(page * pageSize, (page + 1) * pageSize).map(row => {
              const peer = peers.get(byGroup.get(row.group) ?? '');
              const name = peer?.peer_nickname || peer?.peer_username || '未列出的会话 ' + (row.index + 1);
              const time = formatDateTime(row.lastAccessed);
              const size = formatBytes(row.bytes);
              const checked = selected.has(row.group);
              return <div role="listitem" key={row.group} data-history-usage={row.group}
                className={mergeClasses(styles.historyLine, checked && styles.selected)}>
                <div className={styles.historyName} onClick={() => { if (!busy) toggle(row.group); }}>
                  <Checkbox shape="circular" aria-label={'选择 ' + name} checked={checked} disabled={busy}
                    onClick={event => event.stopPropagation()} onChange={() => toggle(row.group)} />
                  <AvatarView name={name} src={peer?.peer_avatar ?? null} size={36} />
                  <div className={styles.quickText}>
                    <Text weight="medium" className={styles.ellipsis} title={name}>{name}</Text>
                    <Text size={200} className={styles.compactBytes}>{size}</Text>
                  </div>
                </div>
                <Text className={mergeClasses(styles.historyField, styles.muted)} title={'上次使用 ' + time}>{time.slice(0, 10)}</Text>
                <Text className={styles.historyField}>{size}</Text>
                <CacheMenu label={name + ' 的缓存操作'} disabled={busy}>
                  <MenuItem className={styles.danger} icon={<DeleteRegular />}
                    onClick={() => ask([row], '“' + name + '”')}>清理此会话</MenuItem>
                </CacheMenu>
              </div>;
            })}
          </div>
          {!sorted.length && <SettingRow title="暂无本地聊天记录" />}
        </SettingsGroup>}
      {pageCount > 1 && !issue && <div className={styles.pager}>
        <Button disabled={!page} onClick={() => move({...view, page: page - 1})}>上一页</Button>
        <Text>{page + 1} / {pageCount}</Text>
        <Button disabled={page + 1 >= pageCount} onClick={() => move({...view, page: page + 1})}>下一页</Button>
      </div>}
    </SettingsBody>
    <ConfirmDialog open={!!target} options={{ title: '清理聊天记录缓存', danger: true, busy, confirmLabel: '清理',
      message: target ? '清理' + target.label + '的本机消息副本（' + formatBytes(target.bytes) + '）？图片、表情和云端记录会保留。' : '' }}
      onCancel={() => setTarget(undefined)} onConfirm={() => void clear()} />
  </>;
}

function ThemePreview({ kind }: { kind: ThemeMode }) {
  const styles = useStyles();
  return <div className={mergeClasses(styles.preview, kind === 'light' ? styles.previewLight : kind === 'dark' ? styles.previewDark : styles.previewSystem)} aria-hidden="true">
    <span className={styles.previewRail}><span className={styles.previewDot} /><span className={styles.previewDot} /><span className={styles.previewDot} /></span>
    <span className={styles.previewMain}><span className={styles.previewBubble} /><span className={styles.previewBubbleAlt} /><span className={styles.previewBubble} /></span>
  </div>;
}

function AppearancePage() {
  const styles = useStyles();
  const palettes = useContribution('appearance.accent');
  const { mode, accent, accentOptions, setMode, setAccent } = useThemeMode();
  const themes: Array<{ id: ThemeMode; label: string }> = [
    { id: 'light', label: '浅色' },
    { id: 'dark', label: '深色' },
    { id: 'system', label: '跟随系统' },
  ];
  return <>
    <PageHeader title="个性化" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>
      <SettingsGroup title="外观模式">
        <div className={styles.themeGrid} role="radiogroup" aria-label="外观模式">
          {themes.map(theme => <button key={theme.id} type="button" role="radio" aria-checked={mode === theme.id}
            className={mergeClasses(styles.themeCard, mode === theme.id && styles.themeCardSelected)} onClick={() => setMode(theme.id)}>
            <ThemePreview kind={theme.id} />
            <span className={styles.themeLabel}><Text weight="semibold">{theme.label}</Text>{mode === theme.id ? <Badge appearance="filled">当前</Badge> : null}</span>
          </button>)}
        </div>
      </SettingsGroup>
      {palettes.map(entry => {
        const appearance = clientBindings(entry.bundle).appearance;
        const surfaces = entry.bundle.client?.surfaces?.filter(surface => surface.slot === 'appearance.accent') ?? [];
        const options = accentOptions.filter(option => option.id.startsWith(entry.bundle.id + '/'));
        if (!options.length) return null;
        return <SettingsGroup key={entry.bundle.id} title={appearance?.title ?? entry.bundle.name} rows={!surfaces.length}>
          {surfaces.length ? surfaces.map(surface => <PluginSurface key={surface.id}
            entry={entry} surface={surface} minHeight={104} />) :
            <SettingRow title={entry.bundle.name} stack><ChoiceMenu label={entry.bundle.name}
              value={accent} selectedLabel={options.find(item => item.id === accent)?.label ?? entry.bundle.name} options={options.map(option => ({ value: option.id, label: option.label }))} onChange={setAccent} /></SettingRow>}
        </SettingsGroup>;
      })}
    </SettingsBody>
  </>;
}

function RootOverview() {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  return <>
    <PageHeader title="设置" subtitle="账户、隐私、安全、本地缓存与外观" />
    <SettingsBody className={styles.overview}>
      <section className={styles.card} aria-label="当前账户">
        <div className={styles.row}>
          <AvatarView name={profile.nickname || profile.username} src={profile.avatar} size={56} />
          <div className={styles.accountText}><Text weight="semibold" size={500}>{profile.nickname || profile.username}</Text>
            <Text size={200} className={styles.muted}>{profile.username}</Text></div>
          <Button appearance="secondary" onClick={() => navigate('/settings/profile')}>查看资料</Button>
        </div>
      </section>
      <div className={styles.quickGrid}>
        {navItems.map(item => <Link key={item.key} to={'/settings/' + item.key} className={styles.quickLink}>
          <span className={styles.navIcon}>{item.icon}</span><span className={styles.quickText}><Text weight="semibold">{item.label}</Text></span><ChevronRightRegular />
        </Link>)}
      </div>
    </SettingsBody>
  </>;
}

function SettingsNavigation({ section, onSignOut }: { section: SettingsSection; onSignOut: () => void }) {
  const nav = useRouteScroll({ shared: 'settings:navigation' });
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  const pluginEntries = useContribution('settings.page').filter(e=>e.bundle.client?.view);
  const surfacePages = useContribution('settings.page').flatMap(entry =>
    (entry.bundle.client?.surfaces ?? []).filter(surface => surface.slot === 'settings.page')
      .map(surface => ({ entry, surface })));
  const pages = useContribution('settings.page').filter(e => e.bundle.client?.page || e.bundle.client?.forms?.length);
  return <>
    <PageHeader title="设置" />
    <div ref={nav} className={styles.navScroll} data-settings-nav="">
      <Link to="/settings/profile" className={styles.accountCard}>
        <AvatarView name={profile.nickname || profile.username} src={profile.avatar} size={52} />
        <span className={styles.accountText}>
          <Text weight="semibold" className={styles.ellipsis}>{profile.nickname || profile.username}</Text>
          <Text size={200} data-settings-username="" className={mergeClasses(styles.muted, styles.ellipsis)}>{profile.username}</Text>
        </span><ChevronRightRegular aria-hidden="true" />
      </Link>
      <nav className={styles.navGroup} aria-label="设置分类">
        {navItems.map(item => {
          const active = section === item.key || section.startsWith(item.key + '/');
          return <Link key={item.key} to={'/settings/' + item.key} current={active}
            className={mergeClasses(styles.navItem, active && styles.navItemActive)}>
            <span className={styles.navIcon}>{item.icon}</span><span className={styles.navLabel}>{item.label}</span>
          </Link>;
        })}
        {pluginEntries.map(({bundle}) => <Link key={bundle.id} to={'/settings/plugins/'+bundle.id}
          className={mergeClasses(styles.navItem,section==='plugins/'+bundle.id && styles.navItemActive)}>
          <PuzzlePieceRegular/>{bundle.name}</Link>)}
        {surfacePages.map(({entry,surface}) => { const to='/settings/plugins/'+entry.bundle.id+'/'+surface.id;
          return <Link key={to} to={to} current={section==='plugins/'+entry.bundle.id+'/'+surface.id}
            className={mergeClasses(styles.navItem,section==='plugins/'+entry.bundle.id+'/'+surface.id && styles.navItemActive)}>
            <PuzzlePieceRegular/>{entry.bundle.name === surface.title ? surface.title : entry.bundle.name+'（'+surface.title+'）'}</Link>; })}
        {pages.map(e => <Link key={e.bundle.id} to={'/plugins/'+e.bundle.id+'/page'} className={styles.navItem}><PuzzlePieceRegular />{e.bundle.name}</Link>)}
      </nav>
    </div>
    <div className={styles.navFooter} data-settings-footer="">
      <Button appearance="subtle" icon={<SignOutRegular />} className={styles.signOut} onClick={onSignOut}>退出登录</Button>
    </div>
  </>;
}

export function SettingsPage({ projectionRevision }: { projectionRevision: number }) {
  const styles = useStyles();
  const path = usePath();
  const section = settingsDocument(path,usePluginEntries());
  const root = useRef<HTMLDivElement>(null);
  const navPane = useRef<HTMLElement>(null);
  const [paneWidth, savePaneWidth] = useLayoutPreference('settingsPaneWidth');
  const split = usePaneResize(paneWidth, savePaneWidth, () => ({ value: navPane.current?.getBoundingClientRect().width ?? paneWidth, unitsPerPixel: 1 }), next => {
    const maximum = Math.min(settingsPaneWidthBounds.max, (root.current?.clientWidth ?? paneWidth + 440) - 440);
    return Math.max(settingsPaneWidthBounds.min, Math.min(maximum, next));
  }, 'x', 12);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [clearFingerprintOpen, setClearFingerprintOpen] = useState(false);
  const [fingerprint, setFingerprint] = useState<string | null>(() => rememberedFingerprint());
  const toast = useAppToast();
  const profile = useStore(sessionStore).profile!;
  const clearFingerprint = () => { forgetFingerprint(); setFingerprint(null); setClearFingerprintOpen(false); toast.success('已清除服务器指纹', '下次连接时会重新记录。'); };
  const leave = async () => {
    setSignOutBusy(true);
    try { await signOut(); setSignOutOpen(false); navigate('/login', { replace: true }); }
    finally { setSignOutBusy(false); }
  };

  return <div ref={root} className={styles.root} style={{ '--settings-pane-width': split.value + 'px' } as CSSProperties}>
    <div className={styles.frame}>
      <aside ref={navPane} className={mergeClasses(styles.navPane, styles.navHiddenMobile)} aria-label="设置导航">
        <SettingsNavigation section={section} onSignOut={() => setSignOutOpen(true)} />
        <div className={styles.handle} role="separator" aria-orientation="vertical" aria-label="调整设置导航宽度"
          data-settings-split="" aria-valuemin={settingsPaneWidthBounds.min} aria-valuemax={settingsPaneWidthBounds.max}
          aria-valuenow={Math.round(split.value)} tabIndex={0} {...split.handle} />
      </aside>
      <div className={styles.content}>
        <PageTransition path={section}>
          {section === 'root' ? <>
              <div className={styles.desktopRoot} data-settings-desktop-root=""><RootOverview /></div>
              <div className={styles.mobileRoot} data-settings-mobile-root=""><SettingsNavigation section={section} onSignOut={() => setSignOutOpen(true)} /></div>
            </>
            : section === 'profile' ? <ProfileSummary />
              : section === 'profile/devices' ? <LoginDevices />
              : section === 'profile/edit' ? <ProfileEditor />
                : section === 'privacy' ? <PrivacyPage />
                  : section === 'security' ? <SecurityPage fingerprint={fingerprint} onClear={() => setClearFingerprintOpen(true)} />
                    : section === 'security/fingerprint' ? <FingerprintDetail fingerprint={fingerprint} onClear={() => setClearFingerprintOpen(true)} />
                      : section === 'data' ? <DataPage />
                        : section === 'data/history' ? <HistoryCachePage />
                        : section === 'data/cache-content' ? <CacheContentPage key={projectionRevision} />
                          : section === 'messages' ? <MessageSettingsPage />
                            : section === 'messages/trash' ? <MessageTrashPage />
                            : section.startsWith('messages/stickers') ? <StickerSettings section={section} />
                              : section.startsWith('plugins/') ? <PluginSettingsEntry key={section} section={section} />
                              : section === 'appearance' ? <AppearancePage />
                            : <AboutPage socket={socketStore.get} />}
        </PageTransition>
      </div>
    </div>
    <ConfirmDialog open={signOutOpen} options={{ title: '退出登录', message: '退出后需要重新登录才能收发消息，本机加密缓存会同时清除。', confirmLabel: '退出', danger: true, busy: signOutBusy }}
      onCancel={() => setSignOutOpen(false)} onConfirm={() => void leave()} />
    <ConfirmDialog open={clearFingerprintOpen} options={{ title: '清除已记住的指纹', message: '清除后下一次连接会重新记录服务器公钥指纹。只有确认服务器密钥已按计划更换时才需要这样做。', confirmLabel: '清除', danger: true }}
      onCancel={() => setClearFingerprintOpen(false)} onConfirm={clearFingerprint} />
  </div>;
}
