/*
 * Route transition and top progress bar. Both run on the Web Animations API and are
 * skipped entirely when the user asks for reduced motion; neither waits for data.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { makeStyles, tokens } from '@fluentui/react-components';
import { RouteScope, useRouteVisit } from './router.tsx';

const fadeMs = 200;
const hideAfterMs = 520;
const steps = [{ at: 40, value: 0.45 }, { at: 150, value: 0.8 }, { at: 300, value: 1 }];

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const useProgressStyles = makeStyles({
  track: {
    position: 'fixed', top: 0, left: 0, right: 0, height: '2px', zIndex: 3000,
    pointerEvents: 'none', opacity: 1,
    transitionProperty: 'opacity', transitionDuration: tokens.durationFast, transitionTimingFunction: tokens.curveEasyEase,
  },
  hidden: { opacity: 0 },
  bar: {
    height: '100%', backgroundColor: tokens.colorBrandBackground,
    boxShadow: '0 0 8px ' + tokens.colorBrandBackground,
    transitionProperty: 'width', transitionDuration: tokens.durationNormal, transitionTimingFunction: tokens.curveDecelerateMid,
  },
});

/** Plays once per pathname change; the first mount is covered by the boot screen. */
export function RouteProgress({ path }: { path: string }) {
  const styles = useProgressStyles();
  const [visible, setVisible] = useState(false);
  const [value, setValue] = useState(0);
  const previous = useRef(path);

  useEffect(() => {
    if (previous.current === path) return;
    previous.current = path;
    if (prefersReducedMotion()) return;
    setVisible(true);
    setValue(0);
    const timers = steps.map(step => window.setTimeout(() => setValue(step.value), step.at));
    timers.push(window.setTimeout(() => setVisible(false), hideAfterMs));
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [path]);

  return (
    <div className={visible ? styles.track : styles.track + ' ' + styles.hidden} aria-hidden>
      <div className={styles.bar} style={{ width: (value * 100) + '%' }} />
    </div>
  );
}

/**
 * Keeps the leaving page mounted until its fade finishes, then fades the destination in.
 * The shell stays outside the inner transition, and same-page props remain live.
 */
const useTransitionStyles = makeStyles({
  surface: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 },
});

export function PageTransition({ path, children, preserve = false }: { path: string; children: ReactNode; preserve?: boolean }) {
  const styles = useTransitionStyles();
  const surface = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(path);
  const latestPath = useRef(path);
  const visit = useRouteVisit();
  const displayed = useRef({ children, visit });
  const active = useRef<Animation | null>(null);
  const leaving = shown !== path;
  const needsEnter = useRef(false);

  useLayoutEffect(() => {
    latestPath.current = path;
    if (!leaving) displayed.current = { children, visit };
  });

  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    element.inert = leaving;
    const from = Number(getComputedStyle(element).opacity);
    active.current?.cancel();
    active.current = null;
    const canAnimate = !prefersReducedMotion() && typeof element.animate === 'function';
    if (leaving) {
      needsEnter.current = true;
      if (!canAnimate) { setShown(latestPath.current); return; }
      const animation = element.animate([{ opacity: from }, { opacity: 0 }], { duration: fadeMs, easing: 'ease-in', fill: 'both' });
      active.current = animation;
      animation.onfinish = () => setShown(latestPath.current);
      return () => { animation.onfinish = null; };
    }
    if (!needsEnter.current) return;
    needsEnter.current = false;
    if (!canAnimate) return;
    const animation = element.animate([{ opacity: from }, { opacity: 1 }], { duration: fadeMs, easing: 'ease-in', fill: 'both' });
    active.current = animation;
    animation.onfinish = () => {
      animation.cancel();
      if (active.current === animation) active.current = null;
    };
  }, [leaving, shown]);

  useLayoutEffect(() => () => { active.current?.cancel(); }, []);

  return <div ref={surface} className={styles.surface} data-route-state={leaving ? 'leaving' : 'current'}>
    <div key={preserve ? undefined : shown} className={styles.surface}>
      <RouteScope.Provider value={leaving ? displayed.current.visit : visit}>
        {leaving ? displayed.current.children : children}
      </RouteScope.Provider>
    </div>
  </div>;
}
