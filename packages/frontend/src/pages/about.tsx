/*
 * About page for CloseChat. Version, stack and developer identities are bundled with the
 * application so the page works offline and does not request public profiles at runtime.
 */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Button, Link, Text, Tooltip, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { ArrowClockwiseRegular, Copy16Regular, BugRegular, LightbulbRegular } from '@fluentui/react-icons';
import { project } from '../project.ts';
import { DiagnosticsRow, type AdminReports, type SocketSnapshot } from '../diagnostics.tsx';
import { DeepSeekMark, OpenAIMark } from '../assets/brand/model-marks.tsx';
import classIsland from '../assets/brand/classisland.png';
import mcsManager from '../assets/brand/mcsmanager.ico';
import { prefersReducedMotion } from '../motion.tsx';
import logoUrl from '../assets/brand/closechat-logo.svg';
import avatarXfy from '../assets/developers/xfy2412.jpg';
import avatarDddd from '../assets/developers/ddddqe2.png';
import avatarKanadex from '../assets/developers/kanadex.jpg';
import { PageHeader, SettingsGroup, SettingRow, SettingsBody, useSettingsStyles } from '../ui.tsx';
import { useAppToast } from '../feedback.tsx';

const useStyles = makeStyles({
  page: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, backgroundColor: tokens.colorNeutralBackground1 },
  scroll: { maxWidth:'920px', paddingBlock:'28px 56px', gap:'34px' },
  hero: { width: '100%', alignSelf:'center', maxWidth: '880px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', textAlign: 'center' },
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
    padding: '4px 12px', overflowWrap:'anywhere' },
  summary: {display:'flex', alignItems:'center', justifyContent:'space-between', flexWrap:'wrap', gap:'8px 16px',
    padding:'12px var(--setting-inset)', minHeight:'52px', boxSizing:'border-box',
    '& + &':{borderTop:'1px solid '+tokens.colorNeutralStroke2}},
  copyright:{display:'flex',flexDirection:'column',gap:'2px'},
  links:{display:'flex',alignItems:'center',flexWrap:'wrap',columnGap:'16px',rowGap:'4px',
    '& a':{minHeight:'28px',display:'inline-flex',alignItems:'center',whiteSpace:'nowrap'},
    '@container setting-group (max-width: 340px)':{columnGap:'12px'}},
  pair:{display:'flex',gap:'2px',alignItems:'center'},
  mark: {width:'22px',height:'22px',objectFit:'contain'},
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
    <span className={styles.version}>版本 {__CLCT_BUILD__.display}</span>
  </div>;
}

export function AboutPage({admin,socket}:{admin?:AdminReports;socket?:SocketSnapshot}) {
  const styles = useStyles();
  const toast = useAppToast();
  const copy = (value:string,label:string) => {
    void (async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(value);
        toast.success('已复制'+label);
      } catch {
        const area = document.createElement('textarea');
        area.value = value;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand('copy');
        area.remove();
        if (copied) toast.success('已复制'+label);
        else toast.error('复制失败', '浏览器未授予剪贴板权限');
      }
    })();
  };
  const group = useSettingsStyles();
  const copyAction = (value:string, label:string) =>
    <Tooltip relationship="label" content={'复制'+label}>
      <Button size="small" appearance="subtle" icon={<Copy16Regular/>} aria-label={'复制'+label} onClick={()=>copy(value,label)}/>
    </Tooltip>;
  return <div className={styles.page}>
    <PageHeader title="关于" {...(!admin ? {ancestors:[{label:'设置',to:'/settings'}]} : {})}/>
    <SettingsBody className={styles.scroll}>
      <Logo3D />
      <section className={group.group} aria-label="项目信息" data-settings-group="项目信息">
        <div className={group.panel}>
          <div className={styles.summary}>
            <div className={styles.copyright}>
              <Text>Copyright © 2026 kanadex</Text>
              <Text size={200} className={styles.hint}>主程序采用 GNU GPLv3，插件 SDK 和共享库采用 GNU LGPLv3。</Text>
            </div>
            <div className={styles.links}>
              <Link href={project.license} target="_blank" rel="noreferrer">开源许可</Link>
              <Link href={project.terms} target="_blank" rel="noreferrer">软件使用协议</Link>
              <Link href={project.privacy} target="_blank" rel="noreferrer">隐私政策</Link>
            </div>
          </div>
          <div className={styles.summary}>
            <Text>常用链接</Text>
            <div className={styles.links}>
              <span className={styles.pair}>
                <Tooltip content={project.repository} relationship="description">
                  <Link href={project.repository} target="_blank" rel="noreferrer">项目主页</Link>
                </Tooltip>
                {copyAction(project.repository,'仓库地址')}
              </span>
              <span className={styles.pair}>
                <Tooltip content={project.groupNumber} relationship="description">
                  <Link href={project.group} target="_blank" rel="noreferrer">QQ 群</Link>
                </Tooltip>
                {copyAction(project.groupNumber,'群号')}
              </span>
            </div>
          </div>
        </div>
      </section>
      <SettingsGroup title="遇到问题？" rows>
        <SettingRow title="反馈 Bug" hint="提交前可在下方查看并复制诊断信息。" href={project.bug} icon={<BugRegular/>}/>
        <SettingRow title="功能建议" href={project.feature} icon={<LightbulbRegular/>}/>
        <DiagnosticsRow admin={admin} socket={socket} copy={copy}/>
      </SettingsGroup>
      <SettingsGroup title="技术栈">
        <div className={styles.stack}>{stack.map(item => <span key={item} className={styles.chip}>{item}</span>)}</div>
      </SettingsGroup>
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
      <SettingsGroup title="贴纸美术">
        <Text size={200} className={styles.hint}>
          部分图形基于 <a href="https://github.com/jdecked/twemoji" target="_blank" rel="noreferrer noopener">Twemoji</a>
          {' '}© Twitter, Inc. and other contributors，按{' '}
          <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer noopener">CC BY 4.0</a>
          {' '}使用。调整了颜色、轮廓与图层，并制作了动画。<a href={project.credits} target="_blank" rel="noreferrer noopener">来源与署名</a>
        </Text>
      </SettingsGroup>
      <SettingsGroup title="鸣谢" rows>
        <SettingRow title="ClassIsland" href={project.classIsland} icon={<img className={styles.mark} src={classIsland} alt=""/>}
          hint="插件生命周期、扩展点与宿主服务的设计借鉴了 ClassIsland 的插件体系。"/>
        <SettingRow title="MCSManager" href={project.mcsManager} icon={<img className={styles.mark} src={mcsManager} alt=""/>}
          hint="管理面板与服务进程的职责划分、实例运维流程借鉴了 MCSManager 的设计。"/>
        <SettingRow title="DeepSeek" icon={<DeepSeekMark/>} hint="参与早期 MTProto 2.0 封包方案设计、协议改进与漏洞排查。"/>
        <SettingRow title="GPT 6.x Astra" icon={<OpenAIMark/>} hint="协助改进前端组件架构、交互动效与渲染性能。"/>
      </SettingsGroup>
    </SettingsBody>
  </div>;
}
