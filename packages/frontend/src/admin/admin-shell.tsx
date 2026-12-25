/*
 * Console shell. Wide viewports keep a sidebar that collapses to an icon rail; below 960px
 * the sidebar leaves the layout entirely and the same navigation opens as an overlay drawer,
 * so it can never be squeezed into a strip beside the content. Navigation is a real route
 * per section: the address bar survives a refresh and a link can be pasted elsewhere.
 */
import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import {
  Button, DrawerBody, DrawerHeader, DrawerHeaderTitle, MenuDivider, MenuItem, MenuList,
  MenuPopover, MenuTrigger, Nav, NavItem, OverlayDrawer, Text, Tooltip,
  makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import {
  ChevronLeftRegular, ChevronRightRegular, DismissRegular, NavigationRegular, SignOutRegular,
} from '@fluentui/react-icons';
import { adminRolesForDisplay, type AdminActor } from '@closechat/shared/admin';
import { AppMenu } from '../surface-motion.tsx';
import { AvatarView, ThemeToggle } from '../ui.tsx';
import { navigate, tabResume, usePath } from '../router.tsx';

export const SIDEBAR_WIDTH = 260;
export const SIDEBAR_COLLAPSED_WIDTH = 68;
const COLLAPSE_KEY = 'closechat-admin-nav-collapsed';
const DESKTOP_QUERY = '(min-width: 960px)';
const TAB_SEGMENTS = ['environment', 'users', 'invitations', 'grants', 'audit', 'plugins', 'logs'] as const;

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
  root: {
    display: 'flex', height: '100vh', minHeight: 0,
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1,
  },
  aside: {
    flexShrink: 0, minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
    borderRight: '1px solid ' + tokens.colorNeutralStroke2,
    backgroundColor: tokens.colorNeutralBackground1,
    transitionProperty: 'width', transitionDuration: '160ms', transitionTimingFunction: 'ease',
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0ms' },
  },
  panel: { display: 'flex', flexDirection: 'column', minHeight: '100%', padding: '8px', boxSizing: 'border-box' },
  brand: { padding: '6px 8px 10px', whiteSpace: 'nowrap' },
  nav: { display: 'flex', flexDirection: 'column', gap: '2px', flexGrow: 1, minHeight: 0 },
  // 底色与图标间距按顶栏同一节奏给定，不依赖组件默认值，避免同一条侧栏在版本升级后变成一排灰块。
  navItem: { backgroundColor: 'transparent' },
  navActive: { backgroundColor: tokens.colorBrandBackground2 },
  rail: {
    display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px',
    padding: '8px', minHeight: '100%',
  },
  railButton: { minWidth: '40px', minHeight: '40px', borderRadius: tokens.borderRadiusMedium },
  railActive: { backgroundColor: tokens.colorBrandBackground2, color: tokens.colorBrandForeground1 },
  column: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 },
  topBar: {
    display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0,
    height: '52px', padding: '0 16px', borderBottom: '1px solid ' + tokens.colorNeutralStroke2,
    backgroundColor: tokens.colorNeutralBackground1,
  },
  title: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  spacer: { flexGrow: 1 },
  actions: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 },
  accountButton: {
    // 头像与名字作为普通内容渲染；禁止按钮收缩，避免窄宽度下头像被裁掉。
    minWidth: 'auto', flexShrink: 0, gap: '8px', padding: '2px 8px 2px 2px',
  },
  accountName: {
    maxWidth: '140px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    '@media (max-width: 600px)': { display: 'none' },
  },
  main: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 },
});

export function AdminShell({ actor, items, tab, onSignOut, children }: {
  actor: AdminActor;
  items: AdminNavItem[];
  tab: AdminTab;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const styles = useStyles();
  const path = usePath();
  const base = adminBasePath((path.split('?')[0] ?? '/'));
  useEffect(() => { tabResume.save('admin:tab:'+tab,path); },[path,tab]);
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Widening past the breakpoint must not leave an invisible drawer holding focus.
  useEffect(() => {
    if (isDesktop) setDrawerOpen(false);
  }, [isDesktop]);

  const toggleCollapse = () => setCollapsed((value) => {
    const next = !value;
    try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch { /* private mode */ }
    return next;
  });

  const go = (key: AdminTab) => {
    navigate(tabResume.read<string>('admin:tab:'+key) ?? tabHref(base, key), { intent: 'tab' });
    setDrawerOpen(false);
  };

  const roleLabel = actor.is_root ? '根管理员' : actor.role ? adminRolesForDisplay[actor.role] : '无角色';
  const current = items.find(item => item.key === tab);

  const navigation = (
    <Nav
      className={styles.nav}
      aria-label="管理导航"
      selectedValue={tab}
      onNavItemSelect={(_event, data) => {
        if (isAdminTab(data.value)) go(data.value);
      }}
    >
      {items.map(item => (
        <NavItem
          key={item.key}
          value={item.key}
          icon={item.icon}
          className={tab === item.key ? mergeClasses(styles.navItem, styles.navActive) : styles.navItem}
          onClick={() => go(item.key)}
        >
          {item.label}
        </NavItem>
      ))}
    </Nav>
  );

  const rail = (
    <div className={styles.rail}>
      {items.map(item => (
        <Tooltip key={item.key} content={item.label} relationship="label" positioning="after">
          <Button
            appearance="subtle"
            className={mergeClasses(styles.railButton, tab === item.key ? styles.railActive : undefined)}
            icon={item.icon}
            aria-label={item.label}
            aria-current={tab === item.key ? 'page' : undefined}
            onClick={() => go(item.key)}
          />
        </Tooltip>
      ))}
    </div>
  );

  return (
    <div className={styles.root}>
      {isDesktop ? (
        <aside className={styles.aside} style={{ width: collapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_WIDTH }}>
          {collapsed ? rail : (
            <div className={styles.panel}>
              <div className={styles.brand}><Text weight="semibold">CloseChat 管理</Text></div>
              {navigation}
            </div>
          )}
        </aside>
      ) : null}

      <div className={styles.column}>
        <header className={styles.topBar}>
          {isDesktop ? (
            <Tooltip content={collapsed ? '展开侧栏' : '折叠侧栏'} relationship="label">
              <Button
                appearance="subtle"
                icon={collapsed ? <ChevronRightRegular /> : <ChevronLeftRegular />}
                aria-label={collapsed ? '展开侧栏' : '折叠侧栏'}
                aria-expanded={!collapsed}
                onClick={toggleCollapse}
              />
            </Tooltip>
          ) : (
            <Button appearance="subtle" icon={<NavigationRegular />} aria-label="打开菜单" onClick={() => setDrawerOpen(true)} />
          )}
          <Text weight="semibold" className={styles.title}>{current?.title ?? '管理端'}</Text>
          <div className={styles.spacer} />
          <div className={styles.actions}>
            <ThemeToggle />
            <AppMenu>
              <MenuTrigger disableButtonEnhancement>
                <Tooltip content={actor.username + ' · ' + roleLabel} relationship="label">
                  <Button appearance="subtle" data-subtle-menu-trigger="true" className={styles.accountButton} aria-label={'账号：' + actor.username + '（' + roleLabel + '）'}>
                    <AvatarView name={actor.username} size={24} />
                    <Text size={200} className={styles.accountName}>{actor.username}</Text>
                  </Button>
                </Tooltip>
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem disabled>{actor.username + ' · ' + roleLabel}</MenuItem>
                  <MenuDivider />
                  <MenuItem icon={<SignOutRegular />} onClick={onSignOut}>退出登录</MenuItem>
                </MenuList>
              </MenuPopover>
            </AppMenu>
          </div>
        </header>
        <main className={styles.main}>{children}</main>
      </div>

      {isDesktop ? null : (
        <OverlayDrawer open={drawerOpen} onOpenChange={(_event, data) => setDrawerOpen(data.open)} position="start">
          <DrawerHeader>
            <DrawerHeaderTitle
              action={<Button appearance="subtle" aria-label="关闭菜单" icon={<DismissRegular />} onClick={() => setDrawerOpen(false)} />}
            >
              管理端菜单
            </DrawerHeaderTitle>
          </DrawerHeader>
          <DrawerBody>{navigation}</DrawerBody>
        </OverlayDrawer>
      )}
    </div>
  );
}
