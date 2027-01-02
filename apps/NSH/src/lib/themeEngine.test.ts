/**
 * Unit tests for the three-layer NSH runtime theme engine:
 *   1. Theme Pack injection (`tone-slate-pro` injects genuine slate surface/ink/border/accent tokens)
 *   2. Accent Color override (`default` + 6 curated hues; semantic status tokens strictly untouched)
 *   3. Cross-layer orthogonality (changing font size never resets pack/accent; changing accent never resets typography/pack)
 *   4. Persistence (`Storage` + `nativeBridge.appStatePatch` + `restorePersistedPreferences`)
 *   5. Settings search index discovery for accent color & theme pack keywords
 */
import { Storage } from "nsh";
import { describe, expect, test } from "nsh/test";
import { searchSettings } from "../views/settings/settingsSearchIndex";
import {
  accentColor,
  activeThemePreset,
  appearanceMode,
  applyStoreTheme,
  PREF_ACCENT_COLOR,
  PREF_THEME_PRESET,
  resetAccentColor,
  resetTypographyPrefs,
  setAccentColor,
  setAppearanceMode,
  setTypographyPrefs,
  typographyPrefs,
} from "./store";
import { restorePersistedPreferences } from "./store/session";
import {
  ACCENT_PALETTES,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_THEME_PACK,
  INTERACTIVE_ACCENT_TOKEN_KEYS,
  SEMANTIC_STATUS_TOKEN_KEYS,
  sanitizeAccentColor,
  sanitizeThemePack,
} from "./themeEngine";
import { buildRuntimeTheme, DEFAULT_TYPOGRAPHY, getLastAppliedRuntimeTheme } from "./typography";

function resetAllThemeState(): void {
  setAppearanceMode("light");
  resetTypographyPrefs();
  resetAccentColor();
  applyStoreTheme(DEFAULT_THEME_PACK);
}

describe("Three-layer NSH theme cascade (Scheme -> Theme Pack -> Accent Color)", () => {
  test("sanitizes unknown theme packs and accent colors to safe defaults", () => {
    expect(sanitizeThemePack("tone-slate-pro")).toBe("tone-slate-pro");
    expect(sanitizeThemePack("unknown-pack")).toBe(DEFAULT_THEME_PACK);
    expect(sanitizeAccentColor("terracotta")).toBe("terracotta");
    expect(sanitizeAccentColor("neon-pink")).toBe(DEFAULT_ACCENT_COLOR);
  });

  test("switching to tone-slate-pro injects genuine slate surface/ink/border/default-accent tokens via setTheme()", () => {
    resetAllThemeState();
    applyStoreTheme("tone-slate-pro");

    expect(activeThemePreset()).toBe("tone-slate-pro");
    const applied = getLastAppliedRuntimeTheme();
    expect(applied).not.toBeNull();

    // Light Slate Pro palette
    expect(applied?.cssVars.light?.background).toBe("#F9FAFC");
    expect(applied?.cssVars.light?.surface).toBe("#F1F4F8");
    expect(applied?.cssVars.light?.sidebar).toBe("#EDF1F6");
    expect(applied?.cssVars.light?.foreground).toBe("#1B2432");
    expect(applied?.cssVars.light?.primary).toBe("#355C8C");
    expect(applied?.cssVars.light?.["primary-foreground"]).toBe("#FFFFFF");
    expect(applied?.cssVars.light?.cobalt).toBe("#355C8C");

    // Dark Slate Pro palette (available immediately when user picks Dark or System dark)
    expect(applied?.cssVars.dark?.background).toBe("#0E1218");
    expect(applied?.cssVars.dark?.surface).toBe("#151B24");
    expect(applied?.cssVars.dark?.foreground).toBe("#E8EEF6");
    expect(applied?.cssVars.dark?.primary).toBe("#6B9AD4");
    expect(applied?.cssVars.dark?.["primary-foreground"]).toBe("#070708");
    expect(applied?.cssVars.dark?.cobalt).toBe("#6B9AD4");

    // Switching appearanceMode to dark keeps tone-slate-pro active
    setAppearanceMode("dark");
    expect(activeThemePreset()).toBe("tone-slate-pro");
    expect(appearanceMode()).toBe("dark");

    resetAllThemeState();
  });

  test("accent color overrides interactive tokens across light/dark without touching semantic status colors", () => {
    const baseSlate = buildRuntimeTheme(DEFAULT_TYPOGRAPHY, "tone-slate-pro", "default");
    const emeraldOnSlate = buildRuntimeTheme(DEFAULT_TYPOGRAPHY, "tone-slate-pro", "emerald");

    // Surface & ink from Slate Pro remain intact
    expect(emeraldOnSlate.cssVars.light?.background).toBe("#F9FAFC");
    expect(emeraldOnSlate.cssVars.dark?.background).toBe("#0E1218");
    expect(emeraldOnSlate.cssVars.light?.foreground).toBe("#1B2432");

    // Interactive tokens reflect emerald
    expect(emeraldOnSlate.cssVars.light?.primary).toBe(ACCENT_PALETTES.emerald.light.fill);
    expect(emeraldOnSlate.cssVars.light?.["primary-foreground"]).toBe("#FFFFFF");
    expect(emeraldOnSlate.cssVars.light?.["sidebar-primary"]).toBe("#157347");
    expect(emeraldOnSlate.cssVars.light?.cobalt).toBe("#157347");
    expect(emeraldOnSlate.cssVars.dark?.primary).toBe("#34C77B");
    expect(emeraldOnSlate.cssVars.dark?.["primary-foreground"]).toBe("#070708");
    expect(emeraldOnSlate.cssVars.dark?.["sidebar-primary"]).toBe("#34C77B");
    expect(emeraldOnSlate.cssVars.dark?.cobalt).toBe("#34C77B");

    for (const key of INTERACTIVE_ACCENT_TOKEN_KEYS) {
      expect(emeraldOnSlate.cssVars.light?.[key]).toBeDefined();
      expect(emeraldOnSlate.cssVars.dark?.[key]).toBeDefined();
    }

    // Semantic status colors are strictly immutable
    for (const key of SEMANTIC_STATUS_TOKEN_KEYS) {
      expect(emeraldOnSlate.cssVars.light?.[key]).toBe(baseSlate.cssVars.light?.[key]);
      expect(emeraldOnSlate.cssVars.dark?.[key]).toBe(baseSlate.cssVars.dark?.[key]);
    }
  });

  test("changing typography never resets accent/pack, and changing accent/pack never resets typography", () => {
    resetAllThemeState();

    applyStoreTheme("tone-slate-pro");
    setAccentColor("indigo");
    setTypographyPrefs({ uiFontSize: 17, lineHeight: "relaxed" });

    let applied = getLastAppliedRuntimeTheme();
    expect(applied?.cssVars.theme?.["text-base"]).toBe("17px");
    expect(applied?.cssVars.light?.background).toBe("#F9FAFC");
    expect(applied?.cssVars.light?.primary).toBe("#4F46E5");
    expect(applied?.cssVars.dark?.primary).toBe("#818CF8");

    // Change accent -> typography & slate pack stay intact
    setAccentColor("rose");
    applied = getLastAppliedRuntimeTheme();
    expect(typographyPrefs().uiFontSize).toBe(17);
    expect(applied?.cssVars.theme?.["text-base"]).toBe("17px");
    expect(applied?.cssVars.light?.background).toBe("#F9FAFC");
    expect(applied?.cssVars.light?.primary).toBe("#BE185D");

    // Reset accent to "default" -> falls back to Slate Pro's default accent while keeping 17px typography
    resetAccentColor();
    applied = getLastAppliedRuntimeTheme();
    expect(accentColor()).toBe("default");
    expect(applied?.cssVars.theme?.["text-base"]).toBe("17px");
    expect(applied?.cssVars.light?.background).toBe("#F9FAFC");
    expect(applied?.cssVars.light?.primary).toBe("#355C8C");
    expect(applied?.cssVars.dark?.primary).toBe("#6B9AD4");

    // Reset typography -> Slate Pro theme pack remains active!
    resetTypographyPrefs();
    applied = getLastAppliedRuntimeTheme();
    expect(applied).not.toBeNull();
    expect(applied?.cssVars.theme?.["text-base"]).toBe("14px");
    expect(applied?.cssVars.light?.background).toBe("#F9FAFC");
    expect(applied?.cssVars.light?.primary).toBe("#355C8C");

    // Switching back to default paper-light with default accent & typography restores clean base theme
    applyStoreTheme("tone-paper-light");
    expect(getLastAppliedRuntimeTheme()).toBeNull();
  });

  test("persists themePreset and accentColor to Storage and restores all 3 layers cleanly", async () => {
    resetAllThemeState();

    applyStoreTheme("tone-slate-pro");
    setAccentColor("terracotta");
    setTypographyPrefs({ uiFontSize: 16 });

    // Wait a microtask for async Storage.setItem promises
    await Promise.resolve();
    expect(await Storage.getItem(PREF_THEME_PRESET)).toBe("tone-slate-pro");
    expect(await Storage.getItem(PREF_ACCENT_COLOR)).toBe("terracotta");

    // Reset in-memory signals only (without overwriting Storage) and restore
    activeThemePreset.set("tone-paper-light");
    accentColor.set("default");
    typographyPrefs.set({ ...DEFAULT_TYPOGRAPHY });

    await restorePersistedPreferences();

    expect(activeThemePreset()).toBe("tone-slate-pro");
    expect(accentColor()).toBe("terracotta");
    expect(typographyPrefs().uiFontSize).toBe(16);

    const applied = getLastAppliedRuntimeTheme();
    expect(applied?.cssVars.light?.background).toBe("#F9FAFC");
    expect(applied?.cssVars.light?.primary).toBe("#B84A32");
    expect(applied?.cssVars.dark?.primary).toBe("#E57A61");
    expect(applied?.cssVars.theme?.["text-base"]).toBe("16px");

    resetAllThemeState();
    await Promise.resolve();
  });

  test("settings search index surfaces Appearance for bilingual accent and theme pack queries", () => {
    for (const q of ["accent", "cobalt", "强调色", "主题色", "主题包", "slate"]) {
      const hits = searchSettings(q);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].entry.section).toBe("appearance");
    }
  });
});
