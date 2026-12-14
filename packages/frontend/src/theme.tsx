/*
 * Theme selection shared by every page. The Fluent theme object and the document
 * color-scheme change together so native controls and scrollbars match the surface.
 * Theme mode and accent are local preferences; no account data is sent to the server.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { MotionBehaviourProvider } from '@fluentui/react-motion';
import { prefersReducedMotion } from './motion.tsx';
import { installSurfaceOrigin } from './surface-motion.tsx';
import { createDarkTheme, createLightTheme, FluentProvider, webDarkTheme, webLightTheme, type BrandVariants, type Theme } from '@fluentui/react-components';
import { brandRamp } from './theme-ramp.ts';

export type ThemeMode = 'light' | 'dark' | 'system';
export type AccentId = 'ocean' | 'teal' | 'violet' | 'rose' | 'amber' | 'forest';

const storageKey = 'closechat.theme';
const accentStorageKey = 'closechat.accent';
export const accentOptions: Array<{ id: AccentId; label: string; color: string }> = [
  { id: 'ocean', label: '海洋蓝', color: '#0f6cbd' },
  { id: 'teal', label: '松石青', color: '#038387' },
  { id: 'violet', label: '紫罗兰', color: '#8764b8' },
  { id: 'rose', label: '莓果红', color: '#c2397d' },
  { id: 'amber', label: '琥珀橙', color: '#bc4b09' },
  { id: 'forest', label: '森林绿', color: '#2e8b57' },
];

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
    if (accentOptions.some(option => option.id === stored)) return stored as AccentId;
  } catch { /* Storage can be unavailable in private mode; the default accent still applies. */ }
  return 'ocean';
}

const brandRamps = new Map<AccentId, BrandVariants>();

function themeFor(accent: AccentId, isDark: boolean): Theme {
  // 默认主题沿用原来的 Fluent 主题对象，气泡等所有既有配色保持不变；只有用户主动选择其他强调色时才派生品牌色阶。
  if (accent === 'ocean') return isDark ? webDarkTheme : webLightTheme;
  let brand = brandRamps.get(accent);
  if (!brand) {
    brand = brandRamp(accentOptions.find(option => option.id === accent)?.color ?? '#0f6cbd');
    brandRamps.set(accent, brand);
  }
  return isDark ? createDarkTheme(brand) : createLightTheme(brand);
}

interface ThemeContextValue {
  mode: ThemeMode;
  accent: AccentId;
  isDark: boolean;
  setMode: (mode: ThemeMode) => void;
  setAccent: (accent: AccentId) => void;
}

const ThemeContext = createContext<ThemeContextValue>({ mode: 'system', accent: 'ocean', isDark: false,
  setMode: () => undefined, setAccent: () => undefined });

export function AppThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readMode);
  const [accent, setAccentState] = useState<AccentId>(readAccent);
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

  const value = useMemo(() => ({ mode, accent, isDark, setMode, setAccent }),
    [mode, accent, isDark, setMode, setAccent]);
  const theme = useMemo(() => themeFor(accent, isDark), [accent, isDark]);
  return (
    <ThemeContext.Provider value={value}>
      <FluentProvider theme={theme}>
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
  const { accent, isDark } = useThemeMode();
  return themeFor(accent, isDark);
}