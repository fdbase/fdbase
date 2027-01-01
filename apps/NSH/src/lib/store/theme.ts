/**
 * Appearance, theme presets, typography preferences, recording indicator,
 * and active local run tracking (quit guard).
 */
import { computed, setColorScheme, signal, Storage } from "nsh";
import { nativeBridge } from "../native";
import {
  applyTypographyTheme,
  DEFAULT_TYPOGRAPHY,
  sanitizeTypographyPrefs,
  type TypographyPrefs,
} from "../typography";
import type { AppearanceMode } from "../types";
import {
  PREF_APPEARANCE,
  PREF_THEME_PRESET,
  PREF_TYPOGRAPHY,
  type StoreThemeSlug,
} from "./types";

export const appearanceMode = signal<AppearanceMode>("system");

export function setAppearanceMode(mode: AppearanceMode): void {
  appearanceMode.set(mode);
  setColorScheme(mode);
  void Storage.setItem(PREF_APPEARANCE, mode).catch(() => undefined);
  void nativeBridge.appStatePatch({ appearanceMode: mode }).catch(() => undefined);
}

export const activeThemePreset = signal<StoreThemeSlug>("tone-paper-light");

export function applyStoreTheme(slug: StoreThemeSlug): void {
  activeThemePreset.set(slug);
  setAppearanceMode(slug === "tone-obsidian-dark" ? "dark" : "light");
  void Storage.setItem(PREF_THEME_PRESET, slug).catch(() => undefined);
}

export const typographyPrefs = signal<TypographyPrefs>({ ...DEFAULT_TYPOGRAPHY });

export function setTypographyPrefs(patch: Partial<TypographyPrefs>): void {
  const next = sanitizeTypographyPrefs({ ...typographyPrefs(), ...patch });
  typographyPrefs.set(next);
  try {
    applyTypographyTheme(next);
  } catch {
    // ignore in headless environments without theme host
  }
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
