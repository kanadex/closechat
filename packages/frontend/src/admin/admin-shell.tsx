/*
 * Shared chat shell styles, independent console routes and session. The narrow layout
 * opens the same vertical navigation in a drawer and leaves the full width for content.
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import {
  Accordion, AccordionHeader, AccordionItem,
  Button, MenuDivider, MenuItem, MenuList, MenuPopover, MenuTrigger, OverlayDrawer, Text,
  Tooltip, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import {
  ChevronLeftRegular, ChevronRightRegular, DismissRegular, NavigationRegular, SignOutRegular,
  GridRegular, OptionsRegular, PeopleTeamRegular, ServerRegular,
} from '@fluentui/react-icons';
import { adminRolesForDisplay, type AdminActor } from '@closechat/shared/admin';
import { adminApi } from './admin-api.ts';
import { AppAccordionPanel, AppMenu } from '../surface-motion.tsx';
import { AvatarView, NavigationBadge, ThemeToggle, useShellStyles } from '../ui.tsx';
import { Link, tabResume, useDocumentTitle, usePath } from '../router.tsx';

export const SIDEBAR_WIDTH = 260;
export const SIDEBAR_COLLAPSED_WIDTH = 62;
const COLLAPSE_KEY = 'closechat-admin-nav-collapsed';
const DESKTOP_QUERY = '(min-width: 721px)';
const TAB_SEGMENTS = ['overview', 'activity', 'environment', 'database', 'users', 'invitations', 'grants', 'audit', 'plugins', 'logs', 'privacy', 'about'] as const;

export type AdminTab = (typeof TAB_SEGMENTS)[number];

export interface AdminNavItem {
  key: AdminTab;
  label: string;
  title: string;
  icon: ReactElement;
  attention?: { value: number | '!'; description: string };
}

const sections: { id: string; label: string; icon: ReactElement; keys: AdminTab[] }[] = [
  { id: 'desk', label: '工作台', icon: <GridRegular/>, keys: ['overview','activity'] },
  { id: 'accounts', label: '账号与访问', icon: <PeopleTeamRegular/>, keys: ['users','invitations','grants'] },
  { id: 'operations', label: '服务与运维', icon: <ServerRegular/>, keys: ['environment','database','plugins','logs','audit'] },
  { id: 'preferences', label: '设置', icon: <OptionsRegular/>, keys: ['privacy','about'] },
];

function initialSections(tab: AdminTab) {
  const saved = tabResume.read<string[]>('admin:sections');
  return sections.filter(group => !Array.isArray(saved) || saved.includes(group.id) || group.keys.includes(tab))
    .map(group => group.id);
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
  drawer: {
    width: SIDEBAR_WIDTH + 'px', maxWidth: 'calc(100vw - 48px)', alignItems: 'stretch',
    backgroundColor: tokens.colorNeutralBackground2,
    paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)',
  },
  drawerBrand: { flexShrink: 0, paddingInline: '16px 10px' },
  navigation: {
    width: '100%', boxSizing: 'border-box', overflowX: 'hidden', overscrollBehavior: 'contain',
    paddingInline: '0', flexGrow: 1, minWidth: 0,
  },
  list: { minWidth: 0, paddingInline: '8px', flexShrink: 0 },
  groupButton: {
    minHeight: '40px', paddingInline: '12px', borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase300, fontWeight: tokens.fontWeightSemibold,
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } },
    '@media (max-width: 720px)': { minHeight: '44px' },
  },
  groupTitle: { flexGrow: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between', minWidth: 0,
    whiteSpace: 'nowrap', overflow: 'hidden' },
  groupRow: {
    '@media (min-width: 721px)': {
      height: '40px', overflow: 'hidden', transitionProperty: 'height',
      transitionDuration: 'var(--sidebar-duration)', transitionTimingFunction: 'var(--sidebar-curve)',
      '& > h2, & > div': { minWidth: '220px' },
    },
  },
  groupRail: { '@media (min-width: 721px)': { height: '13px' }, position: 'relative', pointerEvents: 'none',
    '::after': { content: '""', position: 'absolute', top: '50%', insetInline: '4px',
      borderTop: '1px solid ' + tokens.colorNeutralStroke2 } },
  firstRail: { '@media (min-width: 721px)': { height: '0px' } },
  current: { color: tokens.colorBrandForeground1 },
  links: { display: 'grid', gap: '2px', minWidth: 0 },
  panel: { margin: '0', paddingBlock: '2px 6px',
    '@media (min-width: 721px)': { transitionProperty: 'padding-block', transitionDuration: 'var(--sidebar-duration)',
      transitionTimingFunction: 'var(--sidebar-curve)' } },
  railPanel: { paddingBlock: '0px' },
  child: {
    paddingInlineStart: '32px', minWidth: 0, boxSizing: 'border-box',
    '@media (max-width: 720px)': { minHeight: '44px' },
  },
  bar: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 12px',
    backgroundColor: tokens.colorNeutralBackground2, borderBottom: '1px solid ' + tokens.colorNeutralStroke2 },
  nowrap: { whiteSpace: 'nowrap', overflow: 'hidden' },
  shortcut: { position:'relative', flexShrink:0 },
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
  const [expanded, setExpanded] = useState(() => initialSections(tab));
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = sections.find(group => group.keys.includes(tab));
    if (active) setExpanded(prev => prev.includes(active.id) ? prev : [...prev,active.id]);
  }, [tab]);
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
  const labelStyle = mergeClasses(styles.sidebarCopy, rail && styles.railText);
  const role = actor.is_root ? '根管理员' : actor.role ? adminRolesForDisplay[actor.role] : '无角色';
  const collapseLabel = rail ? '展开侧栏' : '折叠侧栏';
  useDocumentTitle(items.find(item => item.key === tab)?.title ?? '管理端');
  useEffect(() => { tabResume.save('admin:tab:' + tab, path); }, [path, tab]);
  useEffect(() => { setDrawer(false); }, [desktop, path]);
  useEffect(() => {
    if (!desktop && !drawer) return;
    const frame = requestAnimationFrame(() => {
      nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({block: 'nearest'});
    });
    return () => cancelAnimationFrame(frame);
  },[drawer,desktop,tab]);
  const toggle = () => {
    setCollapsed(!collapsed);
    try { localStorage.setItem(COLLAPSE_KEY, collapsed ? '0' : '1'); } catch { /* Private browsing. */ }
  };
  const account = <AppMenu positioning={{ position: desktop ? 'above' : 'below', align: 'start' }}>
    <MenuTrigger disableButtonEnhancement>
      <Button appearance="subtle" data-subtle-menu-trigger="true" aria-label="账户菜单"
        className={desktop ? mergeClasses(styles.accountTrigger, rail && styles.railAccount) : styles.mobileAccountTrigger}>
        <AvatarView name={actor.username} src={avatar} size={desktop ? 32 : 24}/>
        {desktop && <span className={mergeClasses(labelStyle,styles.accountText)}>
          <Text className={styles.accountName} weight="semibold">{actor.username}</Text><Text size={100}>{role}</Text>
        </span>}
      </Button>
    </MenuTrigger>
    <MenuPopover><MenuList>
      <MenuItem disabled>{actor.username}（{role}）</MenuItem><MenuDivider/>
      <MenuItem icon={<SignOutRegular/>} onClick={onSignOut}>退出登录</MenuItem>
    </MenuList></MenuPopover>
  </AppMenu>;
  const attention = items.find(item => item.attention)?.attention;
  function links(keys: AdminTab[]) {
    return <div className={local.links}>
      {keys.map(key => {
        const item = items.find(entry => entry.key === key);
        if (!item) return null;
        return <Link key={key} intent="tab" label={item.label} current={tab === key} onNavigate={() => setDrawer(false)}
          to={tabResume.read<string>('admin:tab:' + key) ?? tabHref(base, key)}
          className={mergeClasses(styles.navItem, tab === key && styles.navItemActive, rail ? styles.railLink : local.child)}>
          <span className={mergeClasses(styles.navLabel, local.nowrap, !desktop && local.mobileLabel)}>
            {item.icon}<span className={labelStyle}>{item.label}</span>
          </span>
          {item.attention && <NavigationBadge value={item.attention.value} label={item.attention.description}
            position={rail ? 'rail' : 'inline'} data-database-attention="" />}
        </Link>;
      })}
    </div>;
  }
  const navigation = <nav ref={nav} className={mergeClasses(styles.nav, local.navigation)} aria-label="管理导航">
    <Accordion className={local.list} multiple collapsible openItems={rail ? sections.map(group => group.id) : expanded}
      onToggle={(_,data) => {
        const next = data.openItems.map(String);
        setExpanded(next);
        tabResume.save('admin:sections',next);
      }}>
      {sections.map(({id,label,icon,keys},index) => {
        const pending = !rail && !expanded.includes(id) && items.find(item => item.attention && keys.includes(item.key))?.attention;
        return <AccordionItem value={id} key={id}>
          <div className={mergeClasses(local.groupRow, rail && (index ? local.groupRail : local.firstRail))}
            aria-hidden={rail} ref={node => { if (node) node.inert = rail; }}>
            <AccordionHeader expandIconPosition="end" icon={icon} className={labelStyle}
              button={{className: mergeClasses(local.groupButton, keys.includes(tab) && local.current)}}>
              <span className={local.groupTitle}>
                {label}
                {pending && <NavigationBadge value={pending.value} label={pending.description}/>}
              </span>
            </AccordionHeader>
          </div>
          <AppAccordionPanel className={mergeClasses(local.panel,rail && local.railPanel)}>{links(keys)}</AppAccordionPanel>
        </AccordionItem>;
      })}
    </Accordion>
  </nav>;
  return <div className={mergeClasses(styles.root, styles.desktopMotion, rail && styles.railRoot)}>
    {desktop ? <aside className={styles.sidebar} aria-label="导航侧栏" data-sidebar-collapsed={rail}>
      <div className={mergeClasses(styles.brand, rail && styles.railBrand)}>
        <Text className={labelStyle} weight="semibold">CloseChat 管理</Text>
        <div className={styles.brandActions} data-brand-actions="">
          <span className={rail ? styles.railTheme : styles.sidebarCopy}><ThemeToggle/></span>
          <Tooltip content={collapseLabel} relationship="label">
            <Button className={styles.collapseButton} appearance="subtle" aria-label={collapseLabel} aria-expanded={!rail}
              icon={rail ? <ChevronRightRegular/> : <ChevronLeftRegular/>} onClick={toggle}/>
          </Tooltip>
        </div>
      </div>
      {navigation}<div className={styles.account}>{account}</div>
    </aside> : <div className={local.bar}>
      <div className={local.shortcut}>
        <Button appearance="subtle" icon={<NavigationRegular/>} aria-label="打开菜单" onClick={() => setDrawer(true)}/>
        {attention && <NavigationBadge value={attention.value} label={attention.description} position="shortcut" />}
      </div>
      <Text weight="semibold">CloseChat 管理</Text><div className={styles.spacer}/><ThemeToggle/>{account}
      <OverlayDrawer aria-label="管理端菜单" className={local.drawer} open={drawer} position="start"
        onOpenChange={(_, data) => setDrawer(data.open)}>
        <div className={mergeClasses(styles.brand,local.drawerBrand)}><Text weight="semibold">CloseChat 管理</Text>
          <Button appearance="subtle" icon={<DismissRegular/>} aria-label="关闭菜单" onClick={() => setDrawer(false)}/>
        </div>{navigation}
      </OverlayDrawer>
    </div>}
    <main className={styles.main}>{children}</main>
  </div>;
}
