import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ACCENT_COLOR_STORAGE_KEY,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_THEME_PACK,
  DEFAULT_THEME_PREFERENCE,
  THEME_PACK_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyAccentColorToDocument,
  applyThemePackToDocument,
  applyThemeToDocument,
  readStoredAccentColor,
  readStoredTheme,
  readStoredThemePack,
  sanitizeAccentColor,
  sanitizeThemePack,
  sanitizeThemePreference,
  writeStoredAccentColor,
  writeStoredTheme,
  writeStoredThemePack,
  type AccentColorId,
  type ThemePackId,
  type ThemePreference,
} from '../lib/appTheme';

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function useAppTheme() {
  const [theme, setThemeState] = useState<ThemePreference>(() =>
    readStoredTheme(),
  );
  const [themePack, setThemePackState] = useState<ThemePackId>(() =>
    readStoredThemePack(),
  );
  const [accentColor, setAccentColorState] = useState<AccentColorId>(() =>
    readStoredAccentColor(),
  );
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);
  const systemDarkRef = useRef<boolean>(systemDark);

  useEffect(() => {
    systemDarkRef.current = systemDark;
  }, [systemDark]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => {
      setSystemDark(event.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    applyThemeToDocument(theme);
    writeStoredTheme(theme);
  }, [theme]);

  useEffect(() => {
    applyThemePackToDocument(themePack);
    writeStoredThemePack(themePack);
  }, [themePack]);

  useEffect(() => {
    applyAccentColorToDocument(accentColor);
    writeStoredAccentColor(accentColor);
  }, [accentColor]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        setThemeState(DEFAULT_THEME_PREFERENCE);
        setThemePackState(DEFAULT_THEME_PACK);
        setAccentColorState(DEFAULT_ACCENT_COLOR);
        return;
      }
      if (event.key === THEME_STORAGE_KEY) {
        setThemeState(sanitizeThemePreference(event.newValue));
      } else if (event.key === THEME_PACK_STORAGE_KEY) {
        setThemePackState(sanitizeThemePack(event.newValue));
      } else if (event.key === ACCENT_COLOR_STORAGE_KEY) {
        setAccentColorState(sanitizeAccentColor(event.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;

  const setTheme = useCallback((next: ThemePreference) => {
    setThemeState(sanitizeThemePreference(next));
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => {
      const currentDark =
        prev === 'system' ? systemDarkRef.current : prev === 'dark';
      return currentDark ? 'light' : 'dark';
    });
  }, []);

  const setThemePack = useCallback((next: ThemePackId) => {
    setThemePackState(sanitizeThemePack(next));
  }, []);

  const setAccentColor = useCallback((next: AccentColorId) => {
    setAccentColorState(sanitizeAccentColor(next));
  }, []);

  const resetAccentColor = useCallback(() => {
    setAccentColorState(DEFAULT_ACCENT_COLOR);
  }, []);

  return {
    theme,
    resolvedTheme,
    themePack,
    accentColor,
    setTheme,
    toggleTheme,
    setThemePack,
    setAccentColor,
    resetAccentColor,
  };
}
