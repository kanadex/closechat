/*
 * Shared layout and primitives: authentication column, application shell, page header,
 * state views, confirmation dialog and presence indicator. Every page composes these
 * instead of defining one-off chrome, so width, spacing and theme stay consistent.
 */
import { project } from './project.ts';
import { OpenRegular, LockClosedRegular, PaintBrushRegular, PuzzlePieceRegular, ShieldRegular, TextBulletListSquareRegular, WrenchRegular } from '@fluentui/react-icons';
import { AppDialog, AppMenu, useDialogContent, pendingAccentStyle } from './surface-motion.tsx';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import type { AvatarSize } from '@fluentui/react-components';
import {
  Avatar, Badge, Button, Input, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  PopoverTrigger, MenuItem, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, ProgressBar, Spinner, Text, Title2, Tooltip, makeStyles, mergeClasses, tokens,
  useFieldControlProps_unstable,
} from '@fluentui/react-components';
import { EyeRegular, EyeOffRegular, WeatherMoonRegular, WeatherSunnyRegular, ChatRegular, PeopleRegular, SettingsRegular, SignOutRegular, ChevronLeftRegular, ChevronRightRegular, ArrowUploadRegular } from '@fluentui/react-icons';
import { useThemeMode, type ThemeMode } from './theme.tsx';
import { FolderRegular } from '@fluentui/react-icons';
import { Link, navigate, tabResume, useRouteScroll } from './router.tsx';
import { initials } from './format.ts';
import { accountBarHeight, desktopLayout, useLayoutPreference } from './ui-preferences/layout.ts';
import { outboxStore, useStore } from './stores.ts';
import { pendingAttachmentCount } from './queue-model.ts';
import { useContribution } from './plugins/runtime.ts';

export const useSettingsStyles = makeStyles({
  viewport: { flexGrow: 1, minHeight: 0, minWidth: 0, width: '100%', overflowY: 'auto' },
  contentWidth: { boxSizing: 'border-box', width: '100%', maxWidth: '960px', marginInline: 'auto',
    paddingInline: tokens.spacingHorizontalXXL,
    '@media (max-width: 600px)': { paddingInline: tokens.spacingHorizontalM } },
  body: { minHeight: '100%', display: 'flex', flexDirection: 'column',
    gap: '24px', paddingBlock: '20px 32px',
    '@media (max-width: 600px)': { paddingBlock: '16px 24px', gap: '20px' } },
  group: { minWidth: 0, flexShrink: 0, width: '100%', containerType: 'inline-size', containerName: 'setting-group' },
  heading: { margin: '0 2px 8px', fontSize: tokens.fontSizeBase400, lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold, color: tokens.colorNeutralForeground1 },
  panel: { display: 'flex', flexDirection: 'column', borderRadius: tokens.borderRadiusXLarge,
    backgroundColor: tokens.colorNeutralBackground2, border: '1px solid ' + tokens.colorNeutralStroke3,
    '--setting-inset': '16px', '@container setting-group (max-width: 400px)': { '--setting-inset': '12px' } },
  padded: { gap: '14px', padding: 'var(--setting-inset)' },
  row: { display: 'flex', gap: '14px', alignItems: 'center', boxSizing: 'border-box', minHeight: '56px',
    position: 'relative', padding: '12px var(--setting-inset)', minWidth: 0,
    '& + &::before': { content: '""', position:'absolute', top:0, left:'var(--setting-inset)', right:'var(--setting-inset)',
      height:'1px', backgroundColor:tokens.colorNeutralStroke2, pointerEvents:'none' },
    '@container setting-group (max-width: 400px)': { gap: '8px' } },
  rowAnchor:{display:'inline-flex',flexShrink:0},
  dialogRow: {width:'100%', backgroundColor:'transparent', border:0, font:'inherit', textAlign:'start', cursor:'pointer'},
  link: { position:'relative',
    ':first-child': { borderTopLeftRadius:tokens.borderRadiusXLarge, borderTopRightRadius:tokens.borderRadiusXLarge },
    ':last-child': { borderBottomLeftRadius:tokens.borderRadiusXLarge, borderBottomRightRadius:tokens.borderRadiusXLarge },
    color: 'inherit', textDecoration: 'none',
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } },
    ':active': { backgroundColor: tokens.colorNeutralBackground2Pressed },
    ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1, outlineOffset: '1px' } },
  rowPreview: { display:'flex', alignItems:'center', gap:'inherit', minWidth:0, flexGrow:1, textAlign:'start',
    color:'inherit', font:'inherit', backgroundColor:'transparent', border:0, padding:0, cursor:'pointer',
    // Let the hit area reach the row edges. The independent action remains above it.
    '::after': { content:'""', position:'absolute', inset:0 },
    ':focus-visible': {outline:'none'},
    ':focus-visible::after': {outline:'2px solid '+tokens.colorBrandStroke1, outlineOffset:'-2px'} },
  previewable: {
    ':first-child': { borderTopLeftRadius:tokens.borderRadiusXLarge, borderTopRightRadius:tokens.borderRadiusXLarge },
    ':last-child': { borderBottomLeftRadius:tokens.borderRadiusXLarge, borderBottomRightRadius:tokens.borderRadiusXLarge },
    '@media (hover: hover)': { ':has(> button:hover)': { backgroundColor:tokens.colorNeutralBackground2Hover } },
    ':has(> button:active)': {backgroundColor:tokens.colorNeutralBackground2Pressed} },
  icon: { display: 'flex', flexShrink: 0, fontSize: '22px', color: tokens.colorNeutralForeground2 },
  copy: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: '3px', overflowWrap: 'anywhere' },
  hint: { color: tokens.colorNeutralForeground3, lineHeight: '1.55' },
  action: { position:'relative', flexShrink: 0, display: 'flex', justifyContent: 'end', minWidth: 0,
    '& [data-choice-trigger]': { width: '188px' },
    '@container setting-group (max-width: 400px)': { '& [data-choice-trigger]': { width: '134px' } } },
  stacked: { '@container setting-group (max-width: 400px)': { flexDirection: 'column', alignItems: 'stretch',
    '& [data-choice-trigger]': { width: '100%' } } },
});

const useDayStyles = makeStyles({
  day: { position: 'sticky', top: 0, zIndex: 2, margin: '0 calc(0px - var(--day-inset, 16px))', padding: '10px var(--day-inset, 16px)', textAlign: 'start',
    // 滚动裁剪和吸顶图层在非整数缩放下可能向相反方向取整。
    '::before': { content: '""', position: 'absolute', insetInline: 0, top: '-2px', height: '3px',
      backgroundColor: tokens.colorNeutralBackground1, pointerEvents: 'none' },
    fontSize: tokens.fontSizeBase300, lineHeight: tokens.lineHeightBase300, fontWeight: tokens.fontWeightSemibold,
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1 },
  muted: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200, paddingBlock: '8px 4px' },
});

export function DayHeading({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  const styles = useDayStyles();
  return <h3 className={mergeClasses(styles.day, muted && styles.muted)} data-day-heading="">{children}</h3>;
}

export function SettingsBody({ children, bodyRef, className, loading, scrollReady = true, ...attributes }: {
  children: ReactNode; className?: string; bodyRef?: RefObject<HTMLDivElement>; loading?: boolean; scrollReady?: boolean;
}) {
  const styles = useSettingsStyles();
  const scroll = useRouteScroll({ anchor: 'data-settings-group', ready: !loading && scrollReady });
  return <div {...attributes} ref={bodyRef ?? scroll} className={styles.viewport} data-settings-body="">
    <div className={mergeClasses(styles.contentWidth, styles.body, className)} data-settings-content="">{loading ? <PageSpinner/> : children}</div>
  </div>;
}

export function PageSpinner() {
  return <div style={{display:'grid', placeItems:'center', flexGrow:1, minHeight:96}}>
    <Spinner size="medium" aria-label="正在加载" />
  </div>;
}

export function SettingsPanel({ rows, children }: { rows?: boolean | undefined; children: ReactNode }) {
  const styles = useSettingsStyles();
  return <div className={mergeClasses(styles.panel, !rows && styles.padded)}>{children}</div>;
}

export function SettingsGroup({ title, rows, children }: { title: string; rows?: boolean; children: ReactNode }) {
  const styles = useSettingsStyles();
  return <section className={styles.group} aria-label={title} data-settings-group={title}>
    <h2 className={styles.heading}>{title}</h2>
    <SettingsPanel rows={rows}>{children}</SettingsPanel>
  </section>;
}

export function SettingRow({ name, title, hint, icon, to, href, children, stack, onPreview, popover }: {
  onPreview?: (()=>void) | undefined;
  popover?: {trigger:RefObject<HTMLButtonElement>; anchor:RefObject<HTMLSpanElement>};
  name?: string; title: string; hint?: ReactNode; icon?: ReactNode; to?: string; href?: string; children?: ReactNode; stack?: boolean;
}) {
  const styles = useSettingsStyles();
  const copy = <span className={styles.copy}>
    <Text weight="medium">{title}</Text>
    {hint ? <Text className={styles.hint} size={200}>{hint}</Text> : null}
  </span>;
  const contents = <>
    {icon ? <span className={styles.icon} aria-hidden="true">{icon}</span> : null}
    {copy}
  </>;
  if (popover) return <PopoverTrigger disableButtonEnhancement>
    <button ref={popover.trigger} type="button" aria-haspopup="dialog" aria-label={title} className={mergeClasses(styles.row, styles.link, styles.dialogRow)}>
      {contents}<span ref={popover.anchor} className={styles.rowAnchor} aria-hidden="true"><ChevronRightRegular/></span>
    </button>
  </PopoverTrigger>;
  if (href) return <a href={href} target="_blank" rel="noopener noreferrer"
    className={mergeClasses(styles.row,styles.link)}>{contents}<OpenRegular aria-hidden="true"/></a>;
  if (to) return <Link to={to} className={mergeClasses(styles.row, styles.link)}>
    {contents}<ChevronRightRegular aria-hidden="true" />
  </Link>;
  return <div className={mergeClasses(styles.row, stack && styles.stacked, onPreview && styles.previewable)} data-setting-row={name}>
    {onPreview ? <button type="button" className={styles.rowPreview} aria-label={'预览'+title} onClick={onPreview}>
      {contents}
    </button> : contents}
    {children ? <div className={styles.action}>{children}</div> : null}
  </div>;
}

const useAuthStyles = makeStyles({
  root: {
    minHeight: '100vh', display: 'flex', flexDirection: 'column',
    backgroundColor: tokens.colorNeutralBackground3,
  },
  topActions: { position: 'fixed', top: '12px', right: '12px', zIndex: 10 },
  center: { flexGrow: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '64px 16px 48px' },
  column: { width: '100%', maxWidth: '400px', display: 'flex', flexDirection: 'column', gap: '24px' },
  header: { display: 'flex', flexDirection: 'column', gap: '6px' },
  subtitle: { color: tokens.colorNeutralForeground3 },
  body: {
    display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0,
    '& form': { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 },
  },
  footer: {
    display: 'flex', gap: '8px',
    '& > *': { flexGrow: 1, flexBasis: 0, minWidth: 0, whiteSpace: 'nowrap' },
  },
  notice: { color: tokens.colorNeutralForeground2 },
});

/** 400px single column, no card and no shadow, theme switch pinned to the viewport corner. */
export function AuthLayout({ title, subtitle, children, footer }: {
  title: string; subtitle?: string; children: ReactNode; footer?: ReactNode;
}) {
  const styles = useAuthStyles();
  return (
    <div className={styles.root}>
      <div className={styles.topActions}><ThemeToggle /></div>
      <div className={styles.center}>
        <div className={styles.column}>
          <div className={styles.header}>
            <Title2>{title}</Title2>
            {subtitle ? <Text className={styles.subtitle}>{subtitle}</Text> : null}
          </div>
          <div className={styles.body}>{children}</div>
          {footer ? <div className={styles.footer}>{footer}</div> : null}
          <div style={{display:'flex',gap:16,justifyContent:'center',fontSize:tokens.fontSizeBase200}}>
            <a href={project.terms} target="_blank" rel="noreferrer">软件使用协议</a>
            <a href={project.privacy} target="_blank" rel="noreferrer">隐私政策</a>
          </div>
        </div>
      </div>
    </div>
  );
}

export function AuthSecondaryButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <Button appearance="secondary" onClick={onClick} style={{ whiteSpace: 'nowrap' }}>{children}</Button>;
}

const themeOptions: Array<{ value: ThemeMode; label: string }> = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

export function ThemeToggle() {
  const { mode, isDark, setMode } = useThemeMode();
  const current = themeOptions.find(option => option.value === mode)?.label ?? '跟随系统';
  return (
    <AppMenu
      checkedValues={{ theme: [mode] }}
      onCheckedValueChange={(_, data) => {
        const next = themeOptions.find(option => option.value === data.checkedItems[0]);
        if (next) setMode(next.value);
      }}
    >
      <MenuTrigger disableButtonEnhancement>
        <Button type="button" appearance="subtle" data-subtle-menu-trigger="true" icon={isDark ? <WeatherMoonRegular /> : <WeatherSunnyRegular />} aria-label="切换主题" title={'主题：' + current} />
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {themeOptions.map(option => (
            <MenuItemRadio key={option.value} name="theme" value={option.value}>{option.label}</MenuItemRadio>
          ))}
        </MenuList>
      </MenuPopover>
    </AppMenu>
  );
}

export function AvatarView({ name, src, size = 36 }: { name: string; src?: string | null; size?: number }) {
  const pixel = String(size) as unknown as AvatarSize;
  if (src) return <Avatar name={name} image={{ src }} size={pixel} />;
  return <Avatar name={name} initials={initials(name)} size={pixel} color="colorful" />;
}

export type Presence = 'online' | 'offline' | 'unknown';

export function PresenceBadge({ presence, className }: { presence: Presence; className?: string | undefined }) {
  const label = presence === 'online' ? '在线' : presence === 'offline' ? '离线' : '未知';
  return (
    <Text size={200} className={className}
      style={{ color: presence === 'online' ? tokens.colorPaletteGreenForeground1 : tokens.colorNeutralForeground3 }}>
      {label}
    </Text>
  );
}

export function LoadingState({ label }: { label: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '16px', color: tokens.colorNeutralForeground3 }}>
      <Spinner size="tiny" /><Text size={300}>{label}</Text>
    </div>
  );
}

export function EmptyState({ title, description }: { title: string; description?: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '24px 16px', alignItems: 'center', textAlign: 'center' }}>
      <Text weight="semibold">{title}</Text>
      {description ? <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>{description}</Text> : null}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '16px', alignItems: 'flex-start' }}>
      <Text size={300} role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}>{message}</Text>
      {onRetry ? <Button size="small" appearance="secondary" onClick={onRetry}>重试</Button> : null}
    </div>
  );
}

export interface ConfirmOptions {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  /** Optional second affirmative action, e.g. delete for me only versus also for the peer. */
  secondary?: { label: string; onClick: () => void };
  danger?: boolean;
  busy?: boolean;
  tintPendingActions?: boolean;
}

export function ConfirmDialog({ open, options: live, onConfirm, onCancel }: {
  open: boolean; options: ConfirmOptions; onConfirm: () => void; onCancel: () => void;
}) {
  const { content, onExited } = useDialogContent(open ? live : null);
  const options = content ?? live;
  const pending = options.tintPendingActions && options.busy ? pendingAccentStyle : undefined;
  return (
    <AppDialog open={open} onExited={onExited} onOpenChange={(_, data) => { if (open && !data.open && !live.busy) onCancel(); }}>
      <DialogSurface ref={(node: HTMLDivElement | null)=>{if(node)node.inert=!open;}}>
        <DialogBody>
          <DialogTitle>{options.title}</DialogTitle>
          <DialogContent>{options.message}</DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onCancel} style={pending} disabled={options.busy ?? false}>取消</Button>
            {options.secondary ? (
              <Button appearance="secondary" onClick={options.secondary.onClick} disabled={options.busy ?? false}>
                {options.secondary.label}
              </Button>
            ) : null}
            <Button
              appearance="primary"
              onClick={onConfirm}
              disabled={options.busy ?? false}
              icon={options.busy ? <Spinner size="tiny" /> : null}
              style={options.danger ? { backgroundColor: tokens.colorPaletteRedBackground3 } : pending}
            >
              {options.confirmLabel ?? '确认'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </AppDialog>
  );
}

// A canceled drag discards its preview. Only a completed drag or keyboard step commits a preference.
export function usePaneResize(value: number, commit: (value: number) => void,
  readStart: () => { value: number; unitsPerPixel: number }, clamp: (value: number) => number, axis: 'x' | 'y', step: number) {
  const [preview, setPreview] = useState<number>();
  const drag = useRef<{ pointer: number; origin: number; value: number; unitsPerPixel: number; changed: boolean }>();
  const restoreBody = useRef<() => void>();
  useEffect(() => () => restoreBody.current?.(), []);
  const readPosition = (event: React.PointerEvent) => axis === 'x' ? event.clientX : -event.clientY;
  const reset = () => {
    drag.current = undefined;
    restoreBody.current?.();
    restoreBody.current = undefined;
    setPreview(undefined);
  };
  return { value: preview ?? value, handle: {
    onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      drag.current = { ...readStart(), pointer: event.pointerId, origin: readPosition(event), changed: false };
      event.currentTarget.setPointerCapture(event.pointerId);
      const body = document.body.style;
      const { cursor, userSelect } = body;
      body.cursor = axis === 'x' ? 'ew-resize' : 'ns-resize';
      body.userSelect = 'none';
      restoreBody.current = () => { body.cursor = cursor; body.userSelect = userSelect; };
    },
    onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      const delta = readPosition(event) - active.origin;
      active.changed ||= delta !== 0;
      if (active.changed) setPreview(clamp(active.value + delta * active.unitsPerPixel));
    },
    onPointerUp(event: React.PointerEvent<HTMLDivElement>) {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      const delta = readPosition(event) - active.origin;
      if (active.changed || delta) commit(clamp(active.value + delta * active.unitsPerPixel));
      reset();
    },
    onPointerCancel: reset,
    onLostPointerCapture: reset,
    onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
      const increase = axis === 'x' ? 'ArrowRight' : 'ArrowUp';
      const decrease = axis === 'x' ? 'ArrowLeft' : 'ArrowDown';
      if (event.key !== increase && event.key !== decrease) return;
      event.preventDefault();
      // 键盘步进以已保存的值为基准：拖动才需要读像素，读 DOM 会在提交前拿到旧布局。
      commit(clamp(value + (event.key === increase ? step : -step)));
    },
  } };
}

const desktop = '@media ' + desktopLayout;
export const useShellStyles = makeStyles({
  root: {
    display: 'grid', gridTemplateColumns: '260px minmax(0, 1fr)', height: '100vh',
    backgroundColor: tokens.colorNeutralBackground1, color: tokens.colorNeutralForeground1,
    '@media (max-width: 720px)': { gridTemplateColumns: '1fr', gridTemplateRows: 'auto minmax(0, 1fr)' },
  },
  railRoot: { [desktop]: { gridTemplateColumns: '62px minmax(0, 1fr)' } },
  desktopMotion: {
    [desktop]: {
      '--sidebar-duration': '320ms',
      '--sidebar-curve': 'cubic-bezier(0.22, 1, 0.36, 1)',
      '--sidebar-copy-delay': '95ms',
      '--sidebar-fade': '110ms',
      transitionProperty: 'grid-template-columns', transitionDuration: 'var(--sidebar-duration)',
      transitionTimingFunction: 'var(--sidebar-curve)',
    },
    '@media (prefers-reduced-motion: reduce)': {
      '--sidebar-duration': '0ms', '--sidebar-copy-delay': '0ms', '--sidebar-fade': '0ms',
    },
  },
  brandActions: { display: 'flex', alignItems: 'center', flexShrink: 0 },
  mobileQueue: { display: 'none', position: 'relative', alignItems: 'center',
    '@media (max-width: 720px)': { display: 'inline-flex' } },
  mobileQueueCurrent: { backgroundColor: tokens.colorNeutralBackground1Selected, fontWeight: tokens.fontWeightSemibold },
  mobileAccount: { display: 'none', alignItems: 'center',
    '@media (max-width: 720px)': { display: 'inline-flex' } },
  mobileAccountTrigger: { paddingInline: '4px', gap: '6px', minWidth: 0 },
  mobileAccountText: { maxWidth: '84px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  mobileBadge: { position: 'absolute', top: '-4px', insetInlineEnd: '-4px' },
  hideNarrowQueue: { '@media (max-width: 720px)': { display: 'none' } },
  collapseButton: { display: 'none', [desktop]: { display: 'inline-flex' } },
  railBrand: { [desktop]: { paddingInline: '8px' } },
  sidebarCopy: {
    [desktop]: {
      whiteSpace: 'nowrap', flexShrink: 0,
      transitionProperty: 'opacity, transform, visibility', transitionTimingFunction: 'ease, var(--sidebar-curve), linear',
      transitionDuration: 'var(--sidebar-fade), var(--sidebar-duration), 0ms',
      transitionDelay: 'var(--sidebar-copy-delay), 0ms, 0ms',
    },
  },
  railText: { [desktop]: {
    visibility: 'hidden', opacity: 0, transform: 'translateX(-8px)', pointerEvents: 'none',
    transitionDelay: '0ms, 0ms, var(--sidebar-fade)',
  } },
  railTheme: { [desktop]: { display: 'none' } },
  railLink: { [desktop]: { paddingInlineStart: 'calc((45px - 1.2em) / 2)', paddingInlineEnd: '0px' } },
  railBadge: { [desktop]: { position: 'absolute', insetInlineEnd: '2px', top: '-1px' } },
  railAccount: { [desktop]: { paddingInline: '13.5px' } },
  sidebar: {
    display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0,
    borderRight: '1px solid ' + tokens.colorNeutralStroke2, backgroundColor: tokens.colorNeutralBackground2,
    [desktop]: {
      overflow: 'hidden',
      '&[data-sidebar-collapsed="true"] nav': { scrollbarWidth: 'none' },
      '&[data-sidebar-collapsed="true"] [data-brand-actions]': { insetInlineEnd: '14.5px' },
    },
    '@media (max-width: 720px)': { borderRight: 'none', borderBottom: '1px solid ' + tokens.colorNeutralStroke2 },
  },
  brand: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '12px 16px',
    [desktop]: { position: 'relative', height: '56px', boxSizing: 'border-box', flexShrink: 0, overflow: 'hidden',
      '& [data-brand-actions]': { position: 'absolute', insetInlineEnd: '16px',
        transitionProperty: 'inset-inline-end', transitionDuration: 'var(--sidebar-duration)',
        transitionTimingFunction: 'var(--sidebar-curve)' } } },
  nav: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '0 8px 8px', minHeight: 0, flexShrink: 1,
    overflowY: 'auto', [desktop]: { overflowX: 'hidden' } },
  navItem: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
    minHeight: '36px', padding: '0 12px', borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForeground1, textDecoration: 'none', fontSize: tokens.fontSizeBase300,
    [desktop]: {
      position: 'relative', boxSizing: 'border-box', minWidth: 0, flexShrink: 0,
      transitionProperty: 'padding-inline-start, padding-inline-end',
      transitionDuration: 'var(--sidebar-duration)', transitionTimingFunction: 'var(--sidebar-curve)',
      '& [data-navigation-badge]': {
        position: 'absolute', transitionProperty: 'inset-inline-end, top',
        transitionDuration: 'var(--sidebar-duration)', transitionTimingFunction: 'var(--sidebar-curve)',
      },
      '& [data-navigation-badge="inline"]': { insetInlineEnd: '12px', top: '10px' },
      ':has([data-navigation-badge="inline"])': { paddingInlineEnd: '46px' },
    },
    '@media (hover: hover)': { ':hover': { backgroundColor: tokens.colorNeutralBackground2Hover } },
  },
  navItemActive: { backgroundColor: tokens.colorNeutralBackground1Selected, fontWeight: tokens.fontWeightSemibold },
  navLabel: { display: 'flex', alignItems: 'center', gap: '8px',
    [desktop]: { minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap',
      '& > svg': { width: '1.2em', height: '1.2em', flexShrink: 0 },
      '& > span': { minWidth: 0, flexShrink: 1, overflow: 'hidden', textOverflow: 'ellipsis' },
    } },
  spacer: { flexGrow: 1 },
  account: { borderTop: '1px solid ' + tokens.colorNeutralStroke2, minWidth: 0, padding: '4px 0',
    height: accountBarHeight + 'px', boxSizing: 'border-box', display: 'flex', alignItems: 'center',
    '@media (max-width: 720px)': { display: 'none' } },
  queueNav: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '0 8px 8px' },
  navButton: { width: '100%', border: 'none', background: 'transparent', fontFamily: 'inherit',
    cursor: 'pointer', textAlign: 'start', boxSizing: 'border-box',
    ':focus-visible': { outline: '1px solid ' + tokens.colorBrandStroke1, outlineOffset: '-2px' } },
  accountTrigger: { display: 'flex', width: '100%', justifyContent: 'flex-start', gap: '8px', padding: '8px 16px',
    textAlign: 'start', minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap',
    transitionProperty: 'padding-inline-start, padding-inline-end', transitionDuration: 'var(--sidebar-duration)',
    transitionTimingFunction: 'var(--sidebar-curve)', '& > .fui-Avatar': { flexShrink: 0 } },
  accountText: { display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden', flexShrink: 1 },
  accountName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  main: { minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
  narrowNav: { '@media (max-width: 720px)': { flexDirection: 'row', overflowX: 'auto', overflowY: 'hidden', flexShrink: 0, '& > a': { flexShrink: 0 }, padding: '0 8px 8px' } },
});

export type Section = 'plugins' | 'logs' | 'messages' | 'friends' | 'settings' | 'queue' | 'files' | `plugin:${string}:${string}`;

export function NavigationBadge({ value, label, position = 'inline', ...attributes }: {
  value: number | '!';
  label: string;
  position?: 'inline' | 'rail' | 'shortcut';
}) {
  const styles = useShellStyles();
  if (!value) return null;
  const className = position === 'rail' ? styles.railBadge : position === 'shortcut' ? styles.mobileBadge : undefined;
  return <Badge {...attributes} size="small" appearance="filled" aria-label={label} title={label}
    className={className} style={{ pointerEvents: 'none' }} data-navigation-badge={position}>
    {typeof value === 'number' && value > 99 ? '99+' : value}
  </Badge>;
}

export function AppShell({ section, unread, pendingRequests, account, onSignOut, children }: {
  section: Section;
  unread: number;
  pendingRequests: number;
  account: { username: string; nickname: string; avatar: string | null };
  onSignOut: () => void;
  children: ReactNode;
}) {
  const styles = useShellStyles();
  const [collapsed, setCollapsed] = useLayoutPreference('sidebarCollapsed');
  const pendingUploads = pendingAttachmentCount(useStore(outboxStore));
  const collapseLabel = collapsed ? '展开侧栏' : '折叠侧栏';
  const labelStyle = mergeClasses(styles.sidebarCopy, collapsed && styles.railText);
  const pluginPages = useContribution('primary.navigation').flatMap(entry =>
    (entry.bundle.client?.surfaces ?? []).filter(surface => surface.slot === 'primary.navigation')
      .map(surface => ({
        key: `plugin:${entry.bundle.id}:${surface.id}` as const,
        to: '/plugins/' + entry.bundle.id + '/view/' + surface.id,
        label: surface.title,
        icon: surface.icon === 'palette' ? <PaintBrushRegular /> : surface.icon === 'lock' ? <LockClosedRegular />
          : surface.icon === 'shield' ? <ShieldRegular /> : surface.icon === 'wrench' ? <WrenchRegular /> : <PuzzlePieceRegular />,
      })));
  const items: Array<{ key: Section; to: string; label: string; icon: ReactNode; badge?: number }> = [
    { key: 'messages', to: '/messages', label: '消息', icon: <ChatRegular />, badge: unread },
    { key: 'friends', to: '/friends', label: '好友', icon: <PeopleRegular /> },
    { key: 'settings', to: '/settings', label: '设置', icon: <SettingsRegular /> },
    { key: 'plugins', to: '/plugins', label: '插件', icon: <PuzzlePieceRegular /> },
    { key: 'logs', to: '/logs', label: '日志', icon: <TextBulletListSquareRegular /> },
    ...pluginPages,
  ];
  return (
    <div className={mergeClasses(styles.root, styles.desktopMotion, collapsed && styles.railRoot)}>
      <aside className={styles.sidebar} aria-label="导航侧栏" data-sidebar-collapsed={collapsed}>
        <div className={mergeClasses(styles.brand, collapsed && styles.railBrand)}>
          <Text weight="semibold" className={labelStyle}>CloseChat</Text>
          <div className={styles.brandActions} data-brand-actions="">
            <span className={styles.mobileQueue}>
              <Button appearance="subtle" icon={<FolderRegular />} aria-label="文件"
                aria-current={section === 'files' ? 'page' : undefined}
                className={section === 'files' ? styles.mobileQueueCurrent : undefined}
                onClick={() => navigate(tabResume.destination('/files'), { intent: 'tab' })} />
            </span>
            <span className={styles.mobileQueue}>
              <Button appearance="subtle" icon={<ArrowUploadRegular />} aria-label="上传队列"
                aria-current={section === 'queue' ? 'page' : undefined}
                className={section === 'queue' ? styles.mobileQueueCurrent : undefined}
                onClick={event => { navigate(tabResume.destination('/queue'), { intent: 'tab' }); event.currentTarget.blur(); }} />
              <NavigationBadge position="shortcut" value={pendingUploads} label={'待上传 ' + pendingUploads} data-upload-total={pendingUploads} />
            </span>
            <span className={collapsed ? styles.railTheme : styles.sidebarCopy}><ThemeToggle /></span>
            <span className={styles.mobileAccount}>
              <AppMenu positioning={{ position: 'below', align: 'end' }}>
                <MenuTrigger disableButtonEnhancement>
                  <Button appearance="subtle" data-subtle-menu-trigger="true" className={styles.mobileAccountTrigger} aria-label="账户菜单">
                    <AvatarView name={account.nickname || account.username} src={account.avatar} size={28} />
                    <Text size={200} className={mergeClasses(styles.accountName, styles.mobileAccountText)}>{account.nickname || account.username}</Text>
                  </Button>
                </MenuTrigger>
                <MenuPopover><MenuList>
                  <MenuItem icon={<SignOutRegular />} onClick={onSignOut}>退出登录</MenuItem>
                </MenuList></MenuPopover>
              </AppMenu>
            </span>
            <Tooltip content={collapseLabel} relationship="label">
              <Button className={styles.collapseButton} appearance="subtle" aria-label={collapseLabel} aria-expanded={!collapsed}
                icon={collapsed ? <ChevronRightRegular /> : <ChevronLeftRegular />} onClick={() => setCollapsed(!collapsed)} />
            </Tooltip>
          </div>
        </div>
        <nav className={mergeClasses(styles.nav, styles.narrowNav)} aria-label="主导航">
          {items.map(item => (
            <Link key={item.key} intent="tab" to={tabResume.destination(item.to)} label={item.label} current={section === item.key}
              className={mergeClasses(styles.navItem, section === item.key && styles.navItemActive, collapsed && styles.railLink)}>
              <span className={styles.navLabel}>
                {item.icon}
                <span className={labelStyle}>{item.label}</span>
              </span>
              {item.key === 'friends' ?
                <NavigationBadge position={collapsed ? 'rail' : 'inline'} value={pendingRequests}
                  label={'收到的申请 ' + pendingRequests} data-request-total={pendingRequests} /> :
                <NavigationBadge position={collapsed ? 'rail' : 'inline'} value={item.badge ?? 0}
                  label={'未读 ' + item.badge} data-unread-total={item.badge} />}
            </Link>
          ))}
        </nav>
        <div className={styles.spacer} />
        <div className={mergeClasses(styles.queueNav, styles.hideNarrowQueue)}>
          <Link intent="tab" to={tabResume.destination('/files')} label="文件" current={section === 'files'}
            className={mergeClasses(styles.navItem, section === 'files' && styles.navItemActive, collapsed && styles.railLink)}>
            <span className={styles.navLabel}><FolderRegular /><span className={labelStyle}>文件</span></span>
          </Link>
          <Link intent="tab" to={tabResume.destination('/queue')} label="队列" current={section === 'queue'}
            className={mergeClasses(styles.navItem, section === 'queue' && styles.navItemActive, collapsed && styles.railLink)}>
            <span className={styles.navLabel}>
              <ArrowUploadRegular />
              <span className={labelStyle}>队列</span>
            </span>
            <NavigationBadge position={collapsed ? 'rail' : 'inline'} value={pendingUploads}
              label={'待上传 ' + pendingUploads} data-upload-total={pendingUploads} />
          </Link>
        </div>
        <div className={styles.account} data-account-bar="">
          <AppMenu positioning={{ position: 'above', align: 'start' }}>
            <MenuTrigger disableButtonEnhancement>
              <Button appearance="subtle" data-subtle-menu-trigger="true" className={mergeClasses(styles.accountTrigger, collapsed && styles.railAccount)} aria-label="账户菜单">
                <AvatarView name={account.nickname || account.username} src={account.avatar} size={32} />
                <span className={mergeClasses(labelStyle, styles.accountText)}>
                  <Text className={styles.accountName} weight="semibold">{account.username}</Text>
                  {account.nickname && account.nickname !== account.username
                    ? <Text size={100} className={styles.accountName}>{account.nickname}</Text> : null}
                </span>
              </Button>
            </MenuTrigger>
            <MenuPopover><MenuList>
              <MenuItem icon={<SignOutRegular />} onClick={onSignOut}>退出登录</MenuItem>
            </MenuList></MenuPopover>
          </AppMenu>
        </div>
      </aside>
      <main className={styles.main}>{children}</main>
    </div>
  );
}

const usePageHeaderStyles = makeStyles({
  ancestor: { color: 'inherit', textDecorationLine: 'none', fontWeight: 'inherit', fontSize: 'inherit',
    ':hover': { color: tokens.colorNeutralForeground2 }, ':focus-visible': { outlineOffset: '3px' } },
});

export function PageHeader({ title, subtitle, actions, ancestors }: {
  title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; ancestors?: readonly { label: string; to: string }[];
}) {
  const styles = usePageHeaderStyles();
  return (
    <header style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px',
      flexShrink: 0, padding: '12px 16px', borderBottom: '1px solid ' + tokens.colorNeutralStroke2, minHeight: '56px',
    }}>
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px' }}>
        {ancestors?.length ? <nav aria-label="页面层级" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          {ancestors.map(entry => <span key={entry.to} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Text weight="semibold" size={400} style={{ color: tokens.colorNeutralForeground1 }}>
              <Link className={styles.ancestor} intent="back" to={entry.to}>{entry.label}</Link>
            </Text>
            <ChevronRightRegular aria-hidden="true" />
          </span>)}
          <Text aria-current="page" weight="semibold" size={400}>{title}</Text>
        </nav> : (
        <Text weight="semibold" size={400} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</Text>
        )}
        {subtitle ? <Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>{subtitle}</Text> : null}
      </div>
      {actions ? <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>{actions}</div> : null}
    </header>
  );
}

export function FormError({ message }: { message: string }) {
  if (!message) return null;
  return <Text size={200} role="alert" style={{ color: tokens.colorPaletteRedForeground1 }}>{message}</Text>;
}


export function CredentialInput({ value, className, ...props }: Omit<ComponentProps<typeof Input>, 'type' | 'contentAfter'>) {
  const styles = useCredentialStyles();
  // 字段的 id、必填与尺寸要落到真正的 input 上；外层 div 会截住 Field 传来的属性。
  const fieldProps = useFieldControlProps_unstable(props, { supportsLabelFor: true, supportsRequired: true, supportsSize: true });
  const [isRevealed, setRevealed] = useState(false);
  const reveal = Boolean(value) && isRevealed;
  return (
    <div className={styles.row} onBlurCapture={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setRevealed(false);
    }}>
      <Input {...fieldProps} {...(value === undefined ? {} : { value })} className={mergeClasses(styles.input, className)}
        type={reveal ? 'text' : 'password'}
        contentAfter={Boolean(value) ? (
          <Tooltip relationship="label" content={reveal ? '隐藏口令' : '显示口令'}>
            <Button type="button" appearance="transparent" size="small"
              icon={reveal ? <EyeOffRegular /> : <EyeRegular />}
              aria-label={reveal ? '隐藏口令' : '显示口令'} aria-pressed={reveal}
              onClick={() => setRevealed(previous => !previous)} />
          </Tooltip>
        ) : null} />
    </div>
  );
}

const useCredentialStyles = makeStyles({
  input: {
    width: '100%', minWidth: 0,
    '@supports selector(input::-ms-reveal)': { '& input::-ms-reveal': { display: 'none' } },
  },
  row: { display: 'flex', width: '100%', minWidth: 0 },
});
