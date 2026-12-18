/*
 * Settings shell and its subpages. Desktop keeps the pane width and nested location;
 * mobile uses the same routes, showing the settings list first and a titled subpage
 * afterwards. Profile writes, privacy changes and fingerprint resets reuse session code.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { ImageAttachment } from '@closechat/shared/protocol';
import {
  Badge, Button, Field, Input, Spinner, Text, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { ChatRegular, ChevronRightRegular, DocumentSearchRegular, FolderRegular, PeopleRegular,
  ShieldCheckmarkRegular, SignOutRegular, WeatherSunnyRegular } from '@fluentui/react-icons';
import { ApiError, api, type PrivacySettings, type UserProfile } from '../api.ts';
import { useAppToast } from '../feedback.tsx';
import { forgetFingerprint, rememberedFingerprint, saveProfile, signOut } from '../session.ts';
import { sessionStore, useStore } from '../stores.ts';
import { currentDeviceKey, openProfile } from '../secure-projection.ts';
import { formatBytes, formatDateTime, formatJoined } from '../format.ts';
import { Link, navigate, tabResume, usePath } from '../router.tsx';
import { settingsSection, type SettingsSection } from '../route-path.ts';
import { AvatarField, BioField, NicknameField, PrivacyFields, draftFrom, type ProfileDraft } from '../profile-fields.tsx';
import { ChoiceMenu } from '../surface-motion.tsx';
import { SettingsBody, SettingsGroup, SettingRow, AvatarView, ConfirmDialog, ErrorState, LoadingState, PageHeader, usePaneResize } from '../ui.tsx';
import { accountBarHeight, desktopLayout, settingsPaneWidthBounds, useLayoutPreference } from '../ui-preferences/layout.ts';
import { PuzzlePieceRegular } from '@fluentui/react-icons';
import { useContribution, clientBindings } from '../plugins/runtime.ts';
import { PluginSurface, PluginSettingsEntry } from '../plugins/surface.tsx';
import { useThemeMode, type ThemeMode } from '../theme.tsx';
import { mediaCache } from '../media-cache.ts';
import { AboutPage } from './about.tsx';
import { PageTransition } from '../motion.tsx';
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
  body: { flexGrow: 1, overflowY: 'auto', padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px',
    maxWidth: '960px', width: '100%', margin: '0 auto', boxSizing: 'border-box' },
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
  cacheMain: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '150px', flexGrow: 1 },
  cacheToolbar: { display: 'flex', alignItems: 'flex-end', gap: '8px', flexWrap: 'wrap' },
  cacheScope: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, width: 'min(226px, 100%)' },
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
  swatches: { display: 'flex', gap: '10px', flexWrap: 'wrap' },
  swatch: { display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px', cursor: 'pointer', borderRadius: tokens.borderRadiusLarge,
    border: '1px solid ' + tokens.colorNeutralStroke2, backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1, ':hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1 } },
  swatchSelected: { border: '1px solid ' + tokens.colorBrandStroke1, boxShadow: '0 0 0 1px ' + tokens.colorBrandStroke1 + ' inset' },
  swatchDot: { width: '22px', height: '22px', borderRadius: tokens.borderRadiusCircular, flexShrink: 0 },
  input: { width: '100%', maxWidth: '420px' },
});

function PageBody({ children, bodyRef }: { children: ReactNode; bodyRef?: RefObject<HTMLDivElement> }) {
  const styles = useStyles();
  return <div ref={bodyRef} className={styles.body} data-settings-body="">{children}</div>;
}

const navItems: Array<{ key: Exclude<SettingsSection, 'root' | 'profile/edit' | 'security/fingerprint' | 'data/cache-content' | 'messages/trash'>;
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
      <SettingsGroup title="隐私" rows>
        <SettingRow to="/settings/privacy" title="管理可见范围" icon={<ShieldCheckmarkRegular />}
          hint="分别设置主页、昵称、简介和加入时间的可见范围" />
      </SettingsGroup>
    </SettingsBody>
  </>;
}

function ProfileEditor() {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  const [draft, setDraft] = useState<ProfileDraft>(() => draftFrom(profile));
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
        ...(renaming ? { username: username.trim() } : {}),
        nickname: draft.nickname, bio: draft.bio, avatar: draft.avatar,
      });
      const key = currentDeviceKey();
      const updated = key ? await openProfile(key, wire) : { ...wire, avatar: null } as UserProfile;
      saveProfile(updated);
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
    <PageHeader title="编辑资料" ancestors={[{ label: '设置', to: '/settings' }, { label: '资料与账户', to: '/settings/profile' }]} />
    <SettingsBody>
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
      <div className={styles.actions}>
        <Button appearance="primary" disabled={busy} onClick={() => void save()} icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '保存中…' : '保存资料'}
        </Button>
        <Button appearance="secondary" onClick={() => {
          const current = sessionStore.get().profile!;
          setDraft(draftFrom(current)); setUsername(current.username); setErrors({});
        }}>撤销修改</Button>
      </div>
    </SettingsBody>
  </>;
}

function PrivacyPage() {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  const [privacy, setPrivacy] = useState<PrivacySettings>(profile.privacy);
  const [busy, setBusy] = useState(false);
  const toast = useAppToast();
  const save = async () => {
    setBusy(true);
    try {
      const wire = await api.updateProfile({ privacy });
      const key = currentDeviceKey();
      const updated = key ? await openProfile(key, wire) : { ...wire, avatar: null } as UserProfile;
      saveProfile(updated); setPrivacy(updated.privacy);
      toast.success('可见范围已更新');
    } catch (error) { toast.error('可见范围保存失败', error); }
    finally { setBusy(false); }
  };
  return <>
    <PageHeader title="隐私与可见范围" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>
      <PrivacyFields grouped privacy={privacy} onChange={setPrivacy} />
      <div className={styles.actions}>
        <Button appearance="primary" disabled={busy} onClick={() => void save()} icon={busy ? <Spinner size="tiny" /> : null}>
          {busy ? '保存中…' : '保存可见范围'}
        </Button>
        <Button appearance="secondary" onClick={() => setPrivacy(profile.privacy)}>撤销修改</Button>
      </div>
    </SettingsBody>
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

type CacheAge = 'all' | 'week' | 'month';
type CacheView = { page: number; age: CacheAge } & ScrollSnapshot;
const cacheRoute = '/settings/data/cache-content';

function CacheContentPage() {
  const styles = useStyles();
  const [saved] = useState(() => tabResume.read<CacheView>(cacheRoute));
  const bodyRef = useRef<HTMLDivElement>(null);
  const restorePending = useRef<CacheView | undefined>(saved);
  const [entries, setEntries] = useState<Awaited<ReturnType<typeof mediaCache.list>>>([]);
  const [stats, setStats] = useState<Awaited<ReturnType<typeof mediaCache.stats>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [age, setAge] = useState<CacheAge>(saved?.age ?? 'all');
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [page, setPage] = useState(saved?.page ?? 0);
  const [viewer, setViewer] = useState<{ id: string; open: boolean } | undefined>();
  const toast = useAppToast();
  const pageSize = 24;
  const ageLabels = { all: '全部缓存', week: '7 天前未使用的缓存', month: '30 天前未使用的缓存' } as const;

  const refresh = async () => {
    setLoading(true);
    try {
      const [list, current] = await Promise.all([mediaCache.list(), mediaCache.stats()]);
      setEntries(list); setStats(current);
    } finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);

  const clear = async () => {
    setBusy(true);
    try {
      let removed = 0;
      if (age === 'all') { removed = entries.length; await mediaCache.clearAll(); }
      else removed = await mediaCache.clearOlderThan((age === 'week' ? 7 : 30) * 24 * 60 * 60 * 1000);
      await refresh();
      setPage(0);
      setConfirmOpen(false);
      toast.success('本地缓存已清理', removed ? '已清理 ' + removed + ' 项缓存。消息与云空间不受影响。' : '没有符合条件的缓存。');
    } catch (error) { toast.error('清理缓存失败', error); }
    finally { setBusy(false); }
  };

  const pageCount = Math.max(1, Math.ceil(entries.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const visibleEntries = entries.slice(currentPage * pageSize, (currentPage + 1) * pageSize);

  // 返回同一页时先重建列表，再把视口放回上次读到的卡片；卡片消失时退回像素位置。
  useLayoutEffect(() => {
    const root = bodyRef.current;
    const view = restorePending.current;
    if (!root || !view || loading) return;
    restorePending.current = undefined;
    restoreScroll(root, view, '[data-cache-entry]', 'data-cache-entry');
  }, [loading, visibleEntries.length]);

  const latest = useRef({ page: currentPage, age, loaded: !loading });
  useLayoutEffect(() => { latest.current = { page: currentPage, age, loaded: !loading }; });
  useLayoutEffect(() => () => {
    const root = bodyRef.current;
    const state = latest.current;
    if (!root || !state.loaded) return;
    tabResume.save(cacheRoute, { page: state.page, age: state.age,
      ...captureScroll(root, '[data-cache-entry]', 'data-cache-entry') });
  }, []);

  return <>
    <PageHeader title="缓存内容" ancestors={[{ label: '设置', to: '/settings' }, { label: '本地缓存', to: '/settings/data' }]} />
    <SettingsBody bodyRef={bodyRef}>
      <SettingsGroup title="缓存管理">
        <div className={styles.rowBetween}>
          <div className={styles.quickText}>
            <Text weight="semibold">加密缓存内容</Text>
            <Text size={200} className={styles.muted}>预览会重新申请服务器票据，确认当前仍可读取后从本地加密缓存解密；图片 Blob 进入共享内存缓存，切换页面或滚动时不会反复解密。</Text>
          </div>
          <Button appearance="secondary" onClick={() => void refresh()}>刷新</Button>
        </div>
        <Text size={200} className={styles.muted}>清理本地缓存不会删除聊天消息，也不会减少云空间用量；下次打开会重新从服务器获取并校验。</Text>
        {stats ? <div className={styles.meter}><div className={styles.meterFill} style={{ width: Math.min(100, stats.bytes / (256 * 1024 * 1024) * 100) + '%' }} /></div> : null}
        {stats ? <Text size={200} className={styles.muted}>已用 {formatBytes(stats.bytes)} / 256 MiB，共 {stats.entries} 项</Text> : null}
        <div className={styles.cacheToolbar}>
          <div className={styles.cacheScope}>
            <Text size={200} className={styles.muted}>清理范围</Text>
            <ChoiceMenu<CacheAge> label="清理范围" value={age} onChange={setAge}
              options={(['all', 'week', 'month'] as const).map(value => ({ value, label: ageLabels[value] }))} />
          </div>
          <Button appearance="primary" disabled={!entries.length || busy} onClick={() => setConfirmOpen(true)}>清理所选缓存</Button>
        </div>
      </SettingsGroup>
      {loading ? <LoadingState label="正在读取本地缓存" /> : entries.length === 0
        ? <SettingsGroup title="还没有本地缓存">
          <Text size={200} className={styles.muted}>在聊天或文件页打开图片后，经过验证的图片副本会加密保存在本机。</Text></SettingsGroup>
        : <div className={styles.cacheList} role="list" aria-label="缓存内容列表">
          {visibleEntries.map(entry => {
            const attachment: ImageAttachment = { id: entry.mediaId, kind: 'image', width: 512, height: 512,
              bytes: entry.bytes, mime: 'image/webp' };
            return <div className={styles.cacheRow} role="listitem" data-cache-entry={entry.variant + ':' + entry.mediaId}
              key={entry.variant + entry.mediaId}>
              <div className={styles.cacheThumb}>
                <ImageFrame thumbnail attachment={attachment} onOpen={() => setViewer({ id: entry.mediaId, open: true })} />
              </div>
              <div className={styles.cacheMain}>
                <div className={styles.cacheMeta}>
                  <Badge appearance="outline">{entry.variant === 'preview' ? '预览图' : '原图'}</Badge>
                  <Text className={styles.mono}>{entry.mediaId}</Text>
                </div>
                <Text size={200} className={styles.muted}>{formatBytes(entry.storedBytes)} · 上次使用 {formatDateTime(entry.lastAccessed)} · 保存于 {formatDateTime(entry.createdAt)}</Text>
              </div>
            </div>;
          })}
        </div>}
      {entries.length > pageSize ? <div className={styles.pager}>
        <Button appearance="secondary" disabled={currentPage === 0} onClick={() => { setPage(currentPage - 1); bodyRef.current?.scrollTo({ top: 0 }); }}>上一页</Button>
        <Text size={200} className={styles.muted}>第 {currentPage + 1} / {pageCount} 页</Text>
        <Button appearance="secondary" disabled={currentPage >= pageCount - 1} onClick={() => { setPage(currentPage + 1); bodyRef.current?.scrollTo({ top: 0 }); }}>下一页</Button>
      </div> : null}
      <ConfirmDialog open={confirmOpen} options={{ title: '清理本地缓存', danger: true, busy,
        message: age === 'all' ? '将清理本机全部已加密的图片缓存，共 ' + entries.length + ' 项。聊天消息和云空间不会改变，下次打开图片需要重新下载。'
          : '将清理' + ageLabels[age] + '。聊天消息和云空间不会改变，下次打开图片需要重新下载。', confirmLabel: '清理' }}
        onCancel={() => setConfirmOpen(false)} onConfirm={() => void clear()} />
      {viewer && <ImageViewer id={viewer.id} open={viewer.open} onClose={() => setViewer({ ...viewer, open: false })}
        onExited={() => setViewer(undefined)} />}
    </SettingsBody>
  </>;
}

function DataPage() {
  const styles = useStyles();
  const [stats, setStats] = useState<Awaited<ReturnType<typeof mediaCache.stats>> | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = async () => { setLoading(true); try { setStats(await mediaCache.stats()); } finally { setLoading(false); } };
  useEffect(() => { void refresh(); }, []);
  return <>
    <PageHeader title="本地缓存" ancestors={[{ label: '设置', to: '/settings' }]} />
    <SettingsBody>
      <SettingsGroup title="本机存储">
        <div className={styles.rowBetween}><Text weight="semibold">加密图片缓存</Text><Button appearance="secondary" onClick={() => void refresh()}>刷新</Button></div>
        {loading ? <LoadingState label="正在统计本地缓存" /> : stats && !stats.available
          ? <ErrorState message="当前浏览器无法读取本地加密缓存。聊天仍可使用内存缓存，刷新后会重新下载图片。" onRetry={() => void refresh()} />
          : stats ? <>
            <div className={styles.meter}><div className={styles.meterFill} style={{ width: Math.min(100, stats.bytes / (256 * 1024 * 1024) * 100) + '%' }} /></div>
            <div className={styles.rowBetween}><Text>已用 {formatBytes(stats.bytes)} / 256 MiB</Text><Text size={200} className={styles.muted}>{stats.entries} 项</Text></div>
            <Text size={200} className={styles.muted}>预览图 {stats.preview.entries} 项 · {formatBytes(stats.preview.bytes)}；原图 {stats.original.entries} 项 · {formatBytes(stats.original.bytes)}</Text>
          </> : null}
        <Text size={200} className={styles.muted}>缓存以设备与账号作用域隔离，使用不可导出的 AES-GCM 密钥加密后保存。整页刷新后仍可命中；退出登录、切换账号或清除浏览器数据会移除对应缓存。</Text>
      </SettingsGroup>
      <SettingsGroup title="缓存管理" rows>
        <SettingRow to="/settings/data/cache-content" title="查看缓存内容" icon={<FolderRegular />} hint="按时间清理本机保存的预览图和原图" />
      </SettingsGroup>
      <SettingsGroup title="缓存与云空间">
        <Text size={200} className={styles.muted}>云空间是你的云端配额，保存你发送的图片和之后的其他附件；本地缓存只是这台浏览器里的副本。清理本地缓存不会减少云空间用量，也不会删除已经发送的消息。</Text>
      </SettingsGroup>
    </SettingsBody>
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
  const appearance = useContribution('appearance.accent').map(e=>clientBindings(e.bundle).appearance).find(Boolean);
  const surfaces = useContribution('appearance.accent').flatMap(entry =>
    (entry.bundle.client?.surfaces ?? []).filter(surface => surface.slot === 'appearance.accent')
      .map(surface => ({ entry, surface })));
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
      {accentOptions.length ? <SettingsGroup title={appearance?.title ?? '强调色'}>
        {surfaces.length ? surfaces.map(({ entry, surface }) => <PluginSurface key={entry.bundle.id + ':' + surface.id}
          entry={entry} surface={surface} minHeight={104} />) : <div className={styles.swatches} role="group" aria-label="强调色">
          {accentOptions.map(option => <button key={option.id} type="button" aria-pressed={accent === option.id}
            aria-label={option.label + (accent === option.id ? '（已选择）' : '')}
            className={mergeClasses(styles.swatch, accent === option.id && styles.swatchSelected)} onClick={() => setAccent(option.id)}>
            <svg className={styles.swatchDot} viewBox="0 0 24 24"><circle cx="12" cy="12" r="12" fill={option.color} /></svg>
            <Text size={200}>{option.label}</Text>
          </button>)}
        </div>}
        <Text size={200} className={styles.muted}>{appearance?.hint ?? '此选择仅在本机浏览器生效。'}</Text>
      </SettingsGroup> : null}
    </SettingsBody>
  </>;
}

function RootOverview() {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  return <>
    <PageHeader title="设置" subtitle="账户、隐私、安全、本地缓存与外观" />
    <PageBody>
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
    </PageBody>
  </>;
}

function SettingsNavigation({ section, onSignOut }: { section: SettingsSection; onSignOut: () => void }) {
  const styles = useStyles();
  const profile = useStore(sessionStore).profile!;
  const pluginEntries = useContribution('settings.page').filter(e=>e.bundle.client?.view);
  const surfacePages = useContribution('settings.page').flatMap(entry =>
    (entry.bundle.client?.surfaces ?? []).filter(surface => surface.slot === 'settings.page')
      .map(surface => ({ entry, surface })));
  const pages = useContribution('settings.page').filter(e => e.bundle.client?.page || e.bundle.client?.forms?.length);
  return <>
    <PageHeader title="设置" />
    <div className={styles.navScroll}>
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
          return <Link key={to} to={to} className={mergeClasses(styles.navItem,section==='plugins/'+entry.bundle.id+'/'+surface.id && styles.navItemActive)}>
            <PuzzlePieceRegular/>{entry.bundle.name === surface.title ? surface.title : entry.bundle.name+' · '+surface.title}</Link>; })}
        {pages.map(e => <Link key={e.bundle.id} to={'/plugins/'+e.bundle.id+'/page'} className={styles.navItem}><PuzzlePieceRegular />{e.bundle.name}</Link>)}
      </nav>
    </div>
    <div className={styles.navFooter} data-settings-footer="">
      <Button appearance="subtle" icon={<SignOutRegular />} className={styles.signOut} onClick={onSignOut}>退出登录</Button>
    </div>
  </>;
}

export function SettingsPage() {
  const styles = useStyles();
  const path = usePath();
  const section = settingsSection(path);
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
              : section === 'profile/edit' ? <ProfileEditor />
                : section === 'privacy' ? <PrivacyPage />
                  : section === 'security' ? <SecurityPage fingerprint={fingerprint} onClear={() => setClearFingerprintOpen(true)} />
                    : section === 'security/fingerprint' ? <FingerprintDetail fingerprint={fingerprint} onClear={() => setClearFingerprintOpen(true)} />
                      : section === 'data' ? <DataPage />
                        : section === 'data/cache-content' ? <CacheContentPage />
                          : section === 'messages' ? <MessageSettingsPage />
                            : section === 'messages/trash' ? <MessageTrashPage />
                              : section.startsWith('plugins/') ? <PluginSettingsEntry key={section} section={section} />
                              : section === 'appearance' ? <AppearancePage />
                            : <AboutPage />}
        </PageTransition>
      </div>
    </div>
    <ConfirmDialog open={signOutOpen} options={{ title: '退出登录', message: '退出后需要重新登录才能收发消息，本机加密缓存会同时清除。', confirmLabel: '退出', danger: true, busy: signOutBusy }}
      onCancel={() => setSignOutOpen(false)} onConfirm={() => void leave()} />
    <ConfirmDialog open={clearFingerprintOpen} options={{ title: '清除已记住的指纹', message: '清除后下一次连接会重新记录服务器公钥指纹。只有确认服务器密钥已按计划更换时才需要这样做。', confirmLabel: '清除', danger: true }}
      onCancel={() => setClearFingerprintOpen(false)} onConfirm={clearFingerprint} />
  </div>;
}
