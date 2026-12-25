/*
 * About page for CloseChat. Version, stack and developer identities are bundled with the
 * application so the page works offline and does not request public profiles at runtime.
 */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Button, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowClockwiseRegular, CopyRegular } from '@fluentui/react-icons';
import { prefersReducedMotion } from '../motion.tsx';
import logoUrl from '../assets/brand/closechat-logo.svg';
import avatarXfy from '../assets/developers/xfy2412.jpg';
import avatarDddd from '../assets/developers/ddddqe2.png';
import avatarKanadex from '../assets/developers/kanadex.jpg';
import { PageHeader, SettingsGroup } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

const useStyles = makeStyles({
  page: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, backgroundColor: tokens.colorNeutralBackground1 },
  scroll: { overflowY: 'auto', padding: '28px 20px 56px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '34px' },
  hero: { width: '100%', maxWidth: '880px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', textAlign: 'center' },
  modelStage: { position: 'relative', width: 'min(380px, 80vw)', height: '200px', display: 'grid', placeItems: 'center',
    perspective: '1100px', touchAction: 'none', cursor: 'grab', outline: 'none', userSelect: 'none',
    ':focus-visible': { filter: 'brightness(1.04)' },
    ':active': { cursor: 'grabbing' } },
  model: { position: 'relative', width: '168px', height: '168px', transformStyle: 'preserve-3d',
    transitionProperty: 'transform', transitionDuration: '70ms', transitionTimingFunction: 'ease-out', willChange: 'transform' },
  // SVG 画布四边有 6.25% 的透明留白；厚度层必须与可见的圆角标志对齐，不能铺满整个画布，否则会像多套了一层外壳。
  slice: { position: 'absolute', inset: '6.25%', borderRadius: '27.7%', pointerEvents: 'none' },
  frontFace: { position: 'absolute', inset: 0, pointerEvents: 'none' },
  frontImage: { width: '100%', height: '100%', display: 'block' },
  sheen: { position: 'absolute', inset: '6.25%', borderRadius: '27.7%', pointerEvents: 'none',
    background: 'linear-gradient(133deg, rgba(255,255,255,0.72) 0%, rgba(255,255,255,0.22) 24%, rgba(255,255,255,0) 46%, rgba(255,255,255,0.18) 76%, rgba(255,255,255,0.42) 100%)' },
  shadow: { width: '176px', height: '24px', borderRadius: '50%', position: 'absolute', bottom: '38px',
    background: 'radial-gradient(ellipse at center, ' + tokens.colorBrandBackground + ', transparent 72%)',
    opacity: 0.3, filter: 'blur(8px)', pointerEvents: 'none' },
  controls: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' },
  hint: { color: tokens.colorNeutralForeground3 },
  name: { margin: 0, fontSize: 'clamp(38px, 7vw, 72px)', lineHeight: 1.04, letterSpacing: '-0.04em', fontWeight: 800,
    color: tokens.colorNeutralForeground1 },
  version: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: tokens.fontSizeBase300,
    color: tokens.colorBrandForeground1, backgroundColor: tokens.colorBrandBackground2, borderRadius: tokens.borderRadiusCircular,
    padding: '4px 12px' },
  repoWrap: { width: '100%', maxWidth: '880px', display: 'flex', justifyContent: 'center' },
  repoCard: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', minWidth: 0, width: '100%', maxWidth: '620px',
    padding: '10px 12px', border: '1px solid ' + tokens.colorNeutralStroke2, borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground2 },
  repoLink: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flexGrow: 1, color: 'inherit', textDecoration: 'none',
    borderRadius: tokens.borderRadiusMedium, ':hover': { textDecoration: 'underline' }, ':focus-visible': { outline: '2px solid ' + tokens.colorBrandStroke1 } },
  repoIcon: { width: '20px', height: '20px', flexShrink: 0, color: tokens.colorNeutralForeground2, display: 'block' },
  repoText: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px', flexGrow: 1 },
  repoLabel: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  repoAddress: { display: 'block', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground1, overflowWrap: 'anywhere' },
  repoCopy: { flexShrink: 0 },
  section: { width: '100%', maxWidth: '880px', display: 'flex', flexDirection: 'column', gap: '12px' },
  stack: { display: 'flex', flexWrap: 'wrap', gap: '8px' },
  chip: { padding: '6px 12px', borderRadius: tokens.borderRadiusMedium, border: '1px solid ' + tokens.colorNeutralStroke2,
    backgroundColor: tokens.colorNeutralBackground2, color: tokens.colorNeutralForeground2, fontSize: tokens.fontSizeBase200 },
  developers: { display: 'flex', flexDirection: 'column' },
  developer: { display: 'flex', alignItems: 'center', gap: '12px', paddingBlock: '12px', minWidth: 0,
    marginInline: 'var(--setting-inset)', color: 'inherit', textDecoration: 'none',
    '& + &': { borderTop: '1px solid ' + tokens.colorNeutralStroke2 },
    ':hover': { color: tokens.colorBrandForeground1 } },
  avatar: { width: '48px', height: '48px', borderRadius: tokens.borderRadiusCircular, objectFit: 'cover', flexShrink: 0 },
  developerText: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px' },
  iconMark: { marginInlineStart: 'auto', color: tokens.colorNeutralForeground3, flexShrink: 0, display: 'block' },
  resetSlot: { minHeight: '32px', display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0, visibility: 'hidden',
    pointerEvents: 'none', transitionProperty: 'opacity, visibility', transitionDuration: '200ms', transitionTimingFunction: 'ease-out',
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0ms' } },
  resetVisible: { opacity: 1, visibility: 'visible', pointerEvents: 'auto' },
  note: { color: tokens.colorNeutralForeground3, textAlign: 'center', maxWidth: '620px', lineHeight: 1.6 },
});

const stack = ['TypeScript', 'pnpm', 'Koa', 'WebSocket', 'React', 'Fluent UI', 'MySQL', 'Redis', 'AES-GCM', 'AES-256-IGE', 'S3 兼容存储'];

function GitHubMark({ className }: { className?: string }) {
  const styles = useStyles();
  return <svg className={className ?? styles.iconMark} viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
  </svg>;
}

function MusicNote() {
  const styles = useStyles();
  return <svg className={styles.iconMark} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M9 18V5l11-2v12" /><circle cx="6" cy="18" r="3" /><circle cx="17" cy="15" r="3" />
  </svg>;
}

const repository = 'https://github.com/kanadex/closechat';

const developers = [
  { login: 'xfy2412', url: 'https://github.com/xfy2412', avatar: avatarXfy, label: 'GitHub',
    ariaLabel: '打开 xfy2412 的 GitHub 主页', icon: 'github' as const },
  { login: 'ddddqe2', url: 'https://github.com/ddddqe2', avatar: avatarDddd, label: 'GitHub',
    ariaLabel: '打开 ddddqe2 的 GitHub 主页', icon: 'github' as const },
  { login: 'kanadex', url: 'https://kanadex.github.io/', avatar: avatarKanadex, label: 'Music',
    ariaLabel: '打开 kanadex 的个人主页', icon: 'music' as const },
];

function Logo3D() {
  const styles = useStyles();
  const initial = { x: -14, y: -22 };
  const [rotation, setRotation] = useState(initial);
  const rotationRef = useRef(initial);
  const [resetVisible, setResetVisible] = useState(false);
  const dragging = useRef<{
    pointer: number; x: number; y: number; rotationX: number; rotationY: number;
    lastX: number; lastY: number; lastTime: number; vx: number; vy: number; moved: boolean;
  }>();
  const inertia = useRef<{ x: number; y: number }>();
  const frame = useRef<number | undefined>(undefined);
  const slices = Array.from({ length: 24 }, (_, index) => index);

  function stopInertia() {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    inertia.current = undefined;
  }

  function applyRotation(x: number, y: number) {
    const next = { x: Math.max(-36, Math.min(36, x)), y };
    rotationRef.current = next;
    setRotation(next);
  }

  function startInertia(vx: number, vy: number, onStopped: () => void) {
    if (prefersReducedMotion() || (Math.abs(vx) < 0.008 && Math.abs(vy) < 0.008)) {
      onStopped();
      return;
    }
    inertia.current = { x: vx * 16, y: vy * 16 };
    let last = performance.now();
    const tick = (now: number) => {
      const state = inertia.current;
      if (!state) return;
      const dt = Math.min(32, Math.max(1, now - last));
      last = now;
      const factor = dt / 16;
      applyRotation(rotationRef.current.x + state.x * factor, rotationRef.current.y + state.y * factor);
      const friction = Math.pow(0.94, factor);
      state.x *= friction;
      state.y *= friction;
      if (Math.abs(state.x) < 0.02 && Math.abs(state.y) < 0.02) {
        inertia.current = undefined;
        frame.current = undefined;
        onStopped();
        return;
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }

  function resetView() {
    stopInertia();
    applyRotation(initial.x, initial.y);
    setResetVisible(false);
  }

  useEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
  }, []);

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    stopInertia();
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    dragging.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY,
      rotationX: rotationRef.current.x, rotationY: rotationRef.current.y,
      lastX: event.clientX, lastY: event.clientY, lastTime: performance.now(), vx: 0, vy: 0, moved: false };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = dragging.current;
    if (!active || active.pointer !== event.pointerId) return;
    const now = performance.now();
    const dx = event.clientX - active.lastX;
    const dy = event.clientY - active.lastY;
    const dt = Math.max(1, now - active.lastTime);
    if (dx || dy) {
      if (!active.moved) { active.moved = true; setResetVisible(false); }
    }
    active.vx = (-dy * 0.34) / dt;
    active.vy = (dx * 0.46) / dt;
    active.lastX = event.clientX;
    active.lastY = event.clientY;
    active.lastTime = now;
    applyRotation(active.rotationX - (event.clientY - active.y) * 0.34,
      active.rotationY + (event.clientX - active.x) * 0.46);
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    const active = dragging.current;
    if (!active || active.pointer !== event.pointerId) return;
    dragging.current = undefined;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!active.moved) return;
    if (performance.now() - active.lastTime > 80) { active.vx = 0; active.vy = 0; }
    startInertia(active.vx, active.vy, () => setResetVisible(true));
  }

  return <div className={styles.hero}>
    <div
      className={styles.modelStage}
      data-logo-glass=""
      data-logo-slices={slices.length}
      data-rotation-x={Math.round(rotation.x)}
      data-rotation-y={Math.round(rotation.y)}
      tabIndex={0}
      role="img"
      aria-label="可拖动旋转的 CloseChat 玻璃立体标志"
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={() => { dragging.current = undefined; }}
      onKeyDown={event => {
        const step = event.shiftKey ? 18 : 7;
        const current = rotationRef.current;
        if (event.key === 'Home') { resetView(); event.preventDefault(); return; }
        stopInertia();
        if (event.key === 'ArrowLeft') applyRotation(current.x, current.y - step);
        else if (event.key === 'ArrowRight') applyRotation(current.x, current.y + step);
        else if (event.key === 'ArrowUp') applyRotation(current.x - step, current.y);
        else if (event.key === 'ArrowDown') applyRotation(current.x + step, current.y);
        else return;
        event.preventDefault();
        setResetVisible(true);
      }}
    >
      <div className={styles.model} style={{ transform: 'rotateX(' + rotation.x + 'deg) rotateY(' + rotation.y + 'deg)' }}>
        {slices.map(index => {
          const depth = index + 1;
          const lightness = 0.30 + (index % 7) * 0.022 + (1 - depth / slices.length) * 0.12;
          return <span key={index} aria-hidden="true" className={styles.slice} style={{
            transform: 'translateZ(-' + depth + 'px)',
            backgroundColor: 'rgba(' + Math.round(128 + lightness * 90) + ', ' + Math.round(206 + lightness * 40) + ', 232, ' + (0.10 + lightness * 0.34).toFixed(3) + ')',
          }} />;
        })}
        <span className={styles.frontFace} aria-hidden="true" style={{ transform: 'translateZ(1px)' }}>
          <img src={logoUrl} alt="" aria-hidden="true" className={styles.frontImage} draggable={false} />
          <span className={styles.sheen} />
        </span>
      </div>
      <span className={styles.shadow} aria-hidden="true" />
    </div>
    <div className={styles.controls}>
      <span className={mergeClasses(styles.resetSlot, resetVisible && styles.resetVisible)}>
        <Button appearance="subtle" size="small" icon={<ArrowClockwiseRegular />} onClick={resetView}>重置视角</Button>
      </span>
    </div>
    <h1 className={styles.name}>CloseChat</h1>
    <span className={styles.version}>版本 {__APP_VERSION__}</span>
  </div>;
}

export function AboutPage() {
  const styles = useStyles();
  const toast = useAppToast();
  const copyRepository = () => {
    void (async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(repository);
        toast.success('已复制仓库地址');
      } catch {
        const area = document.createElement('textarea');
        area.value = repository;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand('copy');
        area.remove();
        if (copied) toast.success('已复制仓库地址');
        else toast.error('复制失败', '浏览器未授予剪贴板权限');
      }
    })();
  };
  return <div className={styles.page}>
    <PageHeader title="关于" ancestors={[{ label: '设置', to: '/settings' }]} />
    <div className={styles.scroll}>
      <Logo3D />
      <div className={styles.repoWrap}>
        <div className={styles.repoCard}>
          <a className={styles.repoLink} href={repository} target="_blank" rel="noreferrer noopener" aria-label="打开 CloseChat 仓库">
            <GitHubMark className={styles.repoIcon} />
            <span className={styles.repoText}>
              <Text size={200} className={styles.repoLabel}>仓库</Text>
              <Text className={styles.repoAddress}>{repository}</Text>
            </span>
          </a>
          <Button appearance="secondary" size="small" icon={<CopyRegular />} className={styles.repoCopy}
            onClick={copyRepository}>复制地址</Button>
        </div>
      </div>
      <div className={styles.section}>
        <SettingsGroup title="技术栈">
          <div className={styles.stack}>{stack.map(item => <span key={item} className={styles.chip}>{item}</span>)}</div>
        </SettingsGroup>
      </div>
      <div className={styles.section}>
        <SettingsGroup title="开发者" rows>
          <div className={styles.developers}>
            {developers.map(developer => <a key={developer.login} className={styles.developer} href={developer.url}
              target="_blank" rel="noreferrer noopener" aria-label={developer.ariaLabel}>
              <img className={styles.avatar} src={developer.avatar} alt={developer.login + ' 的头像'} />
              <span className={styles.developerText}>
                <Text weight="semibold">{developer.login}</Text>
                <Text size={200} className={styles.hint}>{developer.label}</Text>
              </span>
              {developer.icon === 'github' ? <GitHubMark /> : <MusicNote />}
            </a>)}
          </div>
        </SettingsGroup>
      </div>
      <div className={styles.section}>
        <SettingsGroup title="贴纸美术">
          <Text size={200} className={styles.hint}>
            部分图形基于 <a href="https://github.com/jdecked/twemoji" target="_blank" rel="noreferrer noopener">Twemoji</a>
            {' '}© Twitter, Inc. and other contributors，按{' '}
            <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer noopener">CC BY 4.0</a>
            {' '}使用。调整了颜色、轮廓与图层，并制作了动画。
          </Text>
        </SettingsGroup>
      </div>
    </div>
  </div>;
}
