/*
 * Shared chat shell styles, independent console routes and session. The narrow layout
 * opens the same vertical navigation in a drawer and leaves the full width for content.
 */
import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import {
  Button, MenuDivider, MenuItem, MenuList, MenuPopover, MenuTrigger, OverlayDrawer, Text,
  Tooltip, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import {
  ChevronLeftRegular, ChevronRightRegular, DismissRegular, NavigationRegular, SignOutRegular,
} from '@fluentui/react-icons';
import { adminRolesForDisplay, type AdminActor } from '@closechat/shared/admin';
import { adminApi } from './admin-api.ts';
import { AppMenu } from '../surface-motion.tsx';
import { AvatarView, ThemeToggle, useShellStyles } from '../ui.tsx';
import { Link, tabResume, useDocumentTitle, usePath } from '../router.tsx';

export const SIDEBAR_WIDTH = 260;
export const SIDEBAR_COLLAPSED_WIDTH = 62;
const COLLAPSE_KEY = 'closechat-admin-nav-collapsed';
const DESKTOP_QUERY = '(min-width: 721px)';
const TAB_SEGMENTS = ['overview', 'activity', 'environment', 'users', 'invitations', 'grants', 'audit', 'plugins', 'logs', 'privacy', 'about'] as const;

export type AdminTab = (typeof TAB_SEGMENTS)[number];

export interface AdminNavItem {
  key: AdminTab;
  label: string;
  title: string;
  icon: ReactElement;
}

function isAdminTab(value: unknown): value is AdminTab {
  return typeof value === 'string' && (TAB_SEGMENTS as readonly string[]).includes(value);
}

/** Drops a trailing tab segment, so /admin/grants resolves to the mounted base path. */
export function adminBasePath(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean);
  const plugins = segments.lastIndexOf('plugins');
  if (plugins >= 0) return '/' + segments.slice(0,plugins).join('/');
  if (segments.length > 0 && isAdminTab(segments[segments.length - 1])) segments.pop();
  return '/' + segments.join('/');
}

export function tabFromPath(pathname: string): AdminTab | null {
  if (pathname.split('/').includes('plugins')) return 'plugins';
  const last = pathname.split('/').filter(Boolean).pop();
  return isAdminTab(last) ? last : null;
}

export function tabHref(base: string, tab: AdminTab): string {
  return (base === '/' ? '' : base) + '/' + tab;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === '1';
  } catch {
    return false;
  }
}

const useStyles = makeStyles({
  drawer: { maxWidth: '88vw', backgroundColor: tokens.colorNeutralBackground2 },
  bar: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 12px',
    backgroundColor: tokens.colorNeutralBackground2, borderBottom: '1px solid ' + tokens.colorNeutralStroke2 },
  group: { fontSize: tokens.fontSizeBase200, color: tokens.colorNeutralForeground3,
    padding: '14px 12px 4px', whiteSpace: 'nowrap', ':first-child': { paddingTop: '2px' } },
  rule: { borderTop: '1px solid ' + tokens.colorNeutralStroke2, margin: '6px 4px' },
  nowrap: { whiteSpace: 'nowrap', overflow: 'hidden' },
  mobileLabel: { '& > svg': { fontSize: '18px' } },
});

export function AdminShell({ actor, items, tab, onSignOut, children }: {
  actor: AdminActor; items: AdminNavItem[]; tab: AdminTab; onSignOut: () => void; children: ReactNode;
}) {
  const styles = useShellStyles();
  const local = useStyles();
  const path = usePath();
  const base = adminBasePath(path.split('?')[0] ?? '/');
  const desktop = useMediaQuery(DESKTOP_QUERY);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [drawer, setDrawer] = useState(false);
  const [avatar, setAvatar] = useState<string|null>(null);
  useEffect(() => {
    let active = true;
    setAvatar(null);
    void adminApi.users(actor.username, 1).then(page => {
      const self = page.users.find(user => user.account_id === actor.account_id);
      if (active && self) setAvatar(self.avatar);
    }).catch(() => { if (active) setAvatar(null); });
    return () => { active = false; };
  }, [actor.account_id, actor.username]);
  const rail = desktop && collapsed;
  const role = actor.is_root ? '根管理员' : actor.role ? adminRolesForDisplay[actor.role] : '无角色';
  const collapseLabel = rail ? '展开侧栏' : '折叠侧栏';
  useDocumentTitle(items.find(item => item.key === tab)?.title ?? '管理端');
  useEffect(() => { tabResume.save('admin:tab:' + tab, path); }, [path, tab]);
  useEffect(() => { setDrawer(false); }, [desktop, path]);
  const toggle = () => {
    setCollapsed(!collapsed);
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '0' : '1'); } catch { /* Private browsing. */ }
  };
  const account = <AppMenu positioning={{ position: desktop ? 'above' : 'below', align: 'start' }}>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance="subtle" data-subtle-menu-trigger="true" aria-label="账户菜单"
        className={desktop ? mergeClasses(styles.accountTrigger, rail && styles.railAccount) : styles.mobileAccountTrigger}>
        <AvatarView name={actor.username} src={avatar} size={desktop ? 32 : 24}/>
        {desktop && !rail && <span className={styles.accountText}>
          <Text className={styles.accountName} weight="semibold">{actor.username}</Text><Text size={100}>{role}</Text>
        </span>}
      </Button>
    </MenuTrigger>
    <MenuPopover><MenuList>
      <MenuItem disabled>{actor.username}（{role}）</MenuItem><MenuDivider/>
      <MenuItem icon={<SignOutRegular/>} onClick={onSignOut}>退出登录</MenuItem>
    </MenuList></MenuPopover>
  </AppMenu>;
  const sections: [string, AdminTab[]][] = [
    ['工作台', ['overview','activity']], ['账号与访问', ['users', 'invitations', 'grants']], ['服务与运维', ['environment', 'plugins', 'logs', 'audit']],
    ['设置', ['privacy','about']],
  ];
  const navigation = <nav className={styles.nav} aria-label="管理导航">
    {sections.map(([label, keys], index) => <div key={label} role="group" aria-label={label} style={{display:'grid',gap:2}}>
      {rail ? index > 0 && <div className={local.rule}/> : <div className={local.group}>{label}</div>}
      {keys.map(key => {
        const item = items.find(entry => entry.key === key);
        if (!item) return null;
        return <Link key={key} intent="tab" label={item.label} current={tab === key} onNavigate={() => setDrawer(false)}
          to={tabResume.read<string>('admin:tab:' + key) ?? tabHref(base, key)}
          className={mergeClasses(styles.navItem, tab === key && styles.navItemActive, rail && styles.railLink)}>
          <span className={mergeClasses(styles.navLabel, local.nowrap, !desktop && local.mobileLabel)}>
            {item.icon}{!rail && item.label}
          </span>
        </Link>;
      })}
    </div>)}
  </nav>;
  return <div className={mergeClasses(styles.root, styles.desktopMotion, rail && styles.railRoot)}>
    {desktop ? <aside className={styles.sidebar} aria-label="导航侧栏" data-sidebar-collapsed={rail}>
      <div className={mergeClasses(styles.brand, rail && styles.railBrand)}>
        {!rail && <Text className={local.nowrap} weight="semibold">CloseChat 管理</Text>}
        <div className={styles.brandActions}>
          {!rail && <ThemeToggle/>}
          <Tooltip content={collapseLabel} relationship="label">
            <Button className={styles.collapseButton} appearance="subtle" aria-label={collapseLabel} aria-expanded={!rail}
              icon={rail ? <ChevronRightRegular/> : <ChevronLeftRegular/>} onClick={toggle}/>
          </Tooltip>
        </div>
      </div>
      {navigation}<div className={styles.spacer}/><div className={styles.account}>{account}</div>
    </aside> : <div className={local.bar}>
      <Button appearance="subtle" icon={<NavigationRegular/>} aria-label="打开菜单" onClick={() => setDrawer(true)}/>
      <Text weight="semibold">CloseChat 管理</Text><div className={styles.spacer}/><ThemeToggle/>{account}
      <OverlayDrawer aria-label="管理端菜单" className={local.drawer} open={drawer} position="start"
        onOpenChange={(_, data) => setDrawer(data.open)}>
        <div className={styles.brand}><Text weight="semibold">CloseChat 管理</Text>
          <Button appearance="subtle" icon={<DismissRegular/>} aria-label="关闭菜单" onClick={() => setDrawer(false)}/>
        </div>{navigation}
      </OverlayDrawer>
    </div>}
    <main className={styles.main}>{children}</main>
  </div>;
}
