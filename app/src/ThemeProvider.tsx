/**
 * 主题上下文：浅色 / 深色两套调色板 + 用户选择持久化。
 *
 * 为什么不让组件直接 import 颜色常量：StyleSheet.create 在 Web 端会在
 * 创建时把颜色编译成 CSS 类，之后再改常量不会生效。所以样式必须跟着
 * 当前调色板重算 —— 组件统一走 useStyles(makeStyles)。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Appearance, Platform } from 'react-native';
import { palettes, shadows, type Palette, type Shadows, type ThemeMode } from './theme';
import { applyShellTheme, installWebShell } from './webShell';

const THEME_KEY = 'mail-assistant-theme';

interface ThemeValue {
  mode: ThemeMode;
  dark: boolean;
  colors: Palette;
  shadow: Shadows;
  /** 手动指定主题（会记住） */
  setMode: (mode: ThemeMode) => void;
  toggle: () => void;
}

const ThemeCtx = createContext<ThemeValue | null>(null);

function systemMode(): ThemeMode {
  if (Platform.OS === 'web') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mm = (globalThis as any).matchMedia?.('(prefers-color-scheme: dark)');
    return mm?.matches ? 'dark' : 'light';
  }
  return Appearance.getColorScheme() === 'dark' ? 'dark' : 'light';
}

/**
 * 首帧就要选对主题：Web 上 localStorage 是同步的，直接读一次，
 * 避免「先用系统色画一帧、读到深色再翻过来」的闪白。
 */
function initialMode(): ThemeMode {
  if (Platform.OS === 'web') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stored = (globalThis as any).localStorage?.getItem(THEME_KEY);
      if (stored === 'light' || stored === 'dark') return stored;
    } catch {
      /* 隐私模式下 localStorage 可能不可用 */
    }
  }
  return systemMode();
}

/**
 * 用户是否手动选过主题。没选过 = 跟随系统，此时不能让原生标题栏钉死，
 * 否则系统夜里自动切深色，页面变了、标题栏不动。
 */
function initialPinned(): boolean {
  if (Platform.OS !== 'web') return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stored = (globalThis as any).localStorage?.getItem(THEME_KEY);
    return stored === 'light' || stored === 'dark';
  } catch {
    return false;
  }
}

export function ThemeProvider({ children, initial }: { children: ReactNode; initial?: ThemeMode }) {
  const [mode, setModeState] = useState<ThemeMode>(() => initial ?? initialMode());
  /** 是否已经从存储里读到过用户的选择（读完之前不要把系统默认值写回去） */
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  /** 用户是否手动选过（决定原生标题栏钉死还是跟随系统） */
  const pinnedRef = useRef(initialPinned());

  useEffect(() => {
    installWebShell();
    let alive = true;
    AsyncStorage.getItem(THEME_KEY)
      .then((raw) => {
        if (!alive) return;
        if (raw === 'light' || raw === 'dark') {
          setModeState(raw);
          pinnedRef.current = true;
        }
        loadedRef.current = true;
        setLoaded(true);
      })
      .catch(() => {
        if (!alive) return;
        loadedRef.current = true;
        setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 没手动选过时跟随系统（比如傍晚系统自动切到深色）
  useEffect(() => {
    if (loaded || Platform.OS !== 'web') return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mm = (globalThis as any).matchMedia?.('(prefers-color-scheme: dark)');
    if (!mm?.addEventListener) return;
    const onChange = (e: { matches: boolean }) => {
      if (!loadedRef.current) setModeState(e.matches ? 'dark' : 'light');
    };
    mm.addEventListener('change', onChange);
    return () => mm.removeEventListener?.('change', onChange);
  }, [loaded]);

  // 主题真正落到 DOM 上（背景、滚动条、原生控件配色），并通知桌面壳
  // 依赖 loaded：存储读完后再发一次，带上正确的「是否手动选择过」
  useEffect(() => {
    applyShellTheme(mode, pinnedRef.current);
  }, [mode, loaded]);

  const setMode = useCallback((next: ThemeMode) => {
    pinnedRef.current = true;
    setModeState(next);
    AsyncStorage.setItem(THEME_KEY, next).catch(() => {
      /* 记不住也不影响当前会话 */
    });
  }, []);

  const toggle = useCallback(() => {
    setMode(mode === 'dark' ? 'light' : 'dark');
  }, [mode, setMode]);

  const value = useMemo<ThemeValue>(
    () => ({
      mode,
      dark: mode === 'dark',
      colors: palettes[mode],
      shadow: shadows[mode],
      setMode,
      toggle,
    }),
    [mode, setMode, toggle],
  );

  return <ThemeCtx.Provider value={value}>{children}</ThemeCtx.Provider>;
}

export function useTheme(): ThemeValue {
  const v = useContext(ThemeCtx);
  if (!v) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return v;
}

/** 只要调色板时用它，省得每次解构 */
export function useColors(): Palette {
  return useTheme().colors;
}

/**
 * 样式工厂：把 StyleSheet.create 包一层，主题变了自动重建。
 * factory 必须是模块级常量（引用稳定），否则每帧都会重建样式表。
 */
export function useStyles<T>(factory: (colors: Palette, shadow: Shadows) => T): T {
  const { colors, shadow } = useTheme();
  return useMemo(() => factory(colors, shadow), [factory, colors, shadow]);
}
