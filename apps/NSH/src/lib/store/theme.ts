/**
 * Appearance, theme packs, accent color, typography preferences, recording indicator,
 * and active local run tracking (quit guard).
 */
import { computed, setColorScheme, signal, Storage } from "nsh";
import { nativeBridge } from "../native";
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_THEME_PACK,
  sanitizeAccentColor,
  sanitizeThemePack,
} from "../themeEngine";
import {
  applyRuntimeTheme,
  DEFAULT_TYPOGRAPHY,
  sanitizeTypographyPrefs,
  type TypographyPrefs,
} from "../typography";
import type { AccentColor, AppearanceMode } from "../types";
import {
  PREF_ACCENT_COLOR,
  PREF_APPEARANCE,
  PREF_INSTALLED_THEMES,
  PREF_THEME_PRESET,
  PREF_TYPOGRAPHY,
  type StoreThemeSlug,
} from "./types";

const ALL_STORE_THEME_SLUGS: readonly StoreThemeSlug[] = [
  "tone-paper-light",
  "tone-obsidian-dark",
  "tone-slate-pro",
];

export const appearanceMode = signal<AppearanceMode>("system");

export const activeThemePreset = signal<StoreThemeSlug>(DEFAULT_THEME_PACK);

export const installedThemePacks = signal<StoreThemeSlug[]>([DEFAULT_THEME_PACK]);

export const accentColor = signal<AccentColor>(DEFAULT_ACCENT_COLOR);

export const typographyPrefs = signal<TypographyPrefs>({ ...DEFAULT_TYPOGRAPHY });

function persistInstalledThemes(list: readonly StoreThemeSlug[]): void {
  void Storage.setItem(PREF_INSTALLED_THEMES, JSON.stringify(list)).catch(() => undefined);
}

export function restoreInstalledThemePacks(raw: string | null, activeSlug: StoreThemeSlug): void {
  const valid = new Set<StoreThemeSlug>();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === "string" && (ALL_STORE_THEME_SLUGS as readonly string[]).includes(entry)) {
            valid.add(entry as StoreThemeSlug);
          }
        }
      }
    } catch {
      // ignore malformed persisted value
    }
  }
  valid.add(sanitizeThemePack(activeSlug));
  installedThemePacks.set(ALL_STORE_THEME_SLUGS.filter((slug) => valid.has(slug)));
}

export function isThemePackInstalled(slug: StoreThemeSlug): boolean {
  return installedThemePacks().includes(sanitizeThemePack(slug));
}

export function canUninstallThemePack(slug: StoreThemeSlug): boolean {
  const clean = sanitizeThemePack(slug);
  const current = installedThemePacks();
  return current.includes(clean) && current.length > 1;
}

export function installThemePack(slug: StoreThemeSlug): boolean {
  const clean = sanitizeThemePack(slug);
  const current = installedThemePacks();
  if (current.includes(clean)) return false;
  const next = ALL_STORE_THEME_SLUGS.filter((s) => current.includes(s) || s === clean);
  installedThemePacks.set(next);
  persistInstalledThemes(next);
  return true;
}

export function uninstallThemePack(slug: StoreThemeSlug): boolean {
  const clean = sanitizeThemePack(slug);
  const current = installedThemePacks();
  if (!current.includes(clean) || current.length <= 1) return false;
  const next = current.filter((s) => s !== clean);
  installedThemePacks.set(next);
  persistInstalledThemes(next);
  if (activeThemePreset() === clean && next[0]) {
    applyStoreTheme(next[0]);
  }
  return true;
}

export function syncRuntimeTheme(): void {
  try {
    applyRuntimeTheme(typographyPrefs(), activeThemePreset(), accentColor());
  } catch {
    // ignore in headless environments without theme host
  }
}

export function setAppearanceMode(mode: AppearanceMode): void {
  appearanceMode.set(mode);
  setColorScheme(mode);
  void Storage.setItem(PREF_APPEARANCE, mode).catch(() => undefined);
  void nativeBridge.appStatePatch({ appearanceMode: mode }).catch(() => undefined);
}

export function applyStoreTheme(slug: StoreThemeSlug): void {
  const cleanSlug = sanitizeThemePack(slug);
  if (!installedThemePacks().includes(cleanSlug)) {
    installThemePack(cleanSlug);
  }
  activeThemePreset.set(cleanSlug);
  setAppearanceMode(cleanSlug === "tone-obsidian-dark" ? "dark" : "light");
  syncRuntimeTheme();
  void Storage.setItem(PREF_THEME_PRESET, cleanSlug).catch(() => undefined);
  void nativeBridge.appStatePatch({ themePreset: cleanSlug }).catch(() => undefined);
}

export function setAccentColor(next: AccentColor): void {
  const cleanAccent = sanitizeAccentColor(next);
  accentColor.set(cleanAccent);
  syncRuntimeTheme();
  void Storage.setItem(PREF_ACCENT_COLOR, cleanAccent).catch(() => undefined);
  void nativeBridge.appStatePatch({ accentColor: cleanAccent }).catch(() => undefined);
}

export function resetAccentColor(): void {
  setAccentColor(DEFAULT_ACCENT_COLOR);
}

export function setTypographyPrefs(patch: Partial<TypographyPrefs>): void {
  const next = sanitizeTypographyPrefs({ ...typographyPrefs(), ...patch });
  typographyPrefs.set(next);
  syncRuntimeTheme();
  void Storage.setItem(PREF_TYPOGRAPHY, JSON.stringify(next)).catch(() => undefined);
  void nativeBridge
    .appStatePatch({ typography: next as unknown as Record<string, unknown> })
    .catch(() => undefined);
}

export function resetTypographyPrefs(): void {
  setTypographyPrefs(DEFAULT_TYPOGRAPHY);
}

export const activeRecording = signal<boolean>(false);
export const recordingSeconds = signal<number>(0);

/* ── Active Local Runs & Quit Guard ───────────────────────────────────── */

export const activeLocalRunIds = signal<string[]>([]);
export const localRunProgress = signal<number | null>(null);
export const activeRunCount = computed<number>(() => activeLocalRunIds().length);
export const hasActiveWorkBeforeQuit = computed<boolean>(
  () => activeRecording() || activeRunCount() > 0,
);

export function registerActiveLocalRun(runId: string): void {
  const clean = runId.trim();
  if (!clean) return;
  activeLocalRunIds.update((list) => (list.includes(clean) ? list : [...list, clean]));
}

export function unregisterActiveLocalRun(runId: string): void {
  const clean = runId.trim();
  if (!clean) return;
  activeLocalRunIds.update((list) => {
    const next = list.filter((id) => id !== clean);
    if (next.length === 0) localRunProgress.set(null);
    return next;
  });
}

export function setLocalRunProgress(progress: number | null): void {
  localRunProgress.set(progress);
}
