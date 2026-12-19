/*
 * Theme selection shared by every page. The Fluent theme object and the document
 * color-scheme change together so native controls and scrollbars match the surface.
 * Theme mode and accent are local preferences; no account data is sent to the server.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { MotionBehaviourProvider } from '@fluentui/react-motion';
import { prefersReducedMotion } from './motion.tsx';
import { installSurfaceOrigin } from './surface-motion.tsx';
import { FluentProvider, makeStyles, mergeClasses, tokens, type ButtonState, type Theme } from '@fluentui/react-components';
import { useContribution, clientBindings } from './plugins/runtime.ts';
import { themeFor } from './theme-ramp.ts';

const usePrimaryStyles = makeStyles({
  disabled: {
    ':disabled': {
      backgroundColor: 'color-mix(in srgb, ' + tokens.colorBrandBackground + ' 34%, ' + tokens.colorNeutralBackground2 + ')',
      color: tokens.colorNeutralForeground3, cursor: 'not-allowed',
    },
  },
});
const buttonHooks = {
  useButtonStyles_unstable(value: unknown) {
    const state = value as ButtonState;
    const styles = usePrimaryStyles();
    if (state.appearance === 'primary' && state.disabled) {
      state.root.className = mergeClasses(state.root.className, styles.disabled);
    }
  },
};

export type ThemeMode = 'light' | 'dark' | 'system';
export type AccentId = string;

const storageKey = 'closechat.theme';
const accentStorageKey = 'closechat.accent';
type Accent = import('../../plugin-loader/registry.ts').AccentChoice;

function prefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function readMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch { /* Storage can be unavailable in private mode; the system default still applies. */ }
  return 'system';
}

function readAccent(): AccentId {
  try {
    const stored = localStorage.getItem(accentStorageKey);
    if (stored) return stored;
  } catch { /* Storage can be unavailable in private mode; the default accent still applies. */ }
  return '';
}

interface ThemeContextValue {
  accentOptions: Accent[];
  mode: ThemeMode;
  accent: AccentId;
  isDark: boolean;
  setMode: (mode: ThemeMode) => void;
  setAccent: (accent: AccentId) => void;
}

const ThemeContext = createContext<ThemeContextValue>({ accentOptions: [], mode: 'system', accent: '', isDark: false,
  setMode: () => undefined, setAccent: () => undefined });

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readMode);
  const [preferred, setAccentState] = useState<AccentId>(readAccent);
  const [systemDark, setSystemDark] = useState(prefersDark);
  const [reduceMotion, setReduceMotion] = useState(prefersReducedMotion);

  useEffect(() => installSurfaceOrigin(), []);
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduceMotion(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemDark(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const isDark = mode === 'dark' || (mode === 'system' && systemDark);

  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  }, [isDark]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    try { localStorage.setItem(storageKey, next); } catch { /* A blocked storage keeps the choice for this session only. */ }
  }, []);

  const setAccent = useCallback((next: AccentId) => {
    setAccentState(next);
    try { localStorage.setItem(accentStorageKey, next); } catch { /* A blocked storage keeps the choice for this session only. */ }
  }, []);

  const palettes = useContribution('appearance.accent');
  const rendered = palettes.map(e => clientBindings(e.bundle).appearance);
  const accentOptions = palettes.flatMap((e,i) => rendered[i]?.choices ??
    (e.bundle.client?.colors ?? []).map(([id,label,color]) => ({ id:e.bundle.id+'/'+id,label,color })));
  const legacy = !preferred.includes('/') && accentOptions.find(option=>option.id.endsWith('/'+preferred));
  const active = rendered.find(r=>r?.choices.some(c=>c.id===preferred));
  const accent = active?.select ? active.select(preferred) : accentOptions.some(o => o.id === preferred) ? preferred :
    (legacy && legacy.id) || rendered.find(r=>r)?.initial || '';
  const value = useMemo(() => ({ mode, accentOptions, accent, isDark, setMode, setAccent }),
    [mode, accentOptions, accent, isDark, setMode, setAccent]);
  const theme = useMemo(() => themeFor(accent, isDark, accentOptions), [accent, isDark, accentOptions]);
  return (
    <ThemeContext.Provider value={value}>
      <FluentProvider theme={theme} customStyleHooks_unstable={buttonHooks}>
        <MotionBehaviourProvider value={reduceMotion ? 'skip' : 'default'}>
          <div style={{ minHeight: '100%' }}>{children}</div>
        </MotionBehaviourProvider>
      </FluentProvider>
    </ThemeContext.Provider>
  );
}

export function useThemeMode(): ThemeContextValue {
  return useContext(ThemeContext);
}

export function useFluentTheme(): Theme {
  const { accent, isDark, accentOptions } = useThemeMode();
  return themeFor(accent, isDark, accentOptions);
}
