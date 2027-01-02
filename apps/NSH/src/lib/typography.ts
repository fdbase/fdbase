/**
 * Runtime Typography Engine for FDBase NSH Desktop.
 *
 * Derives live `Theme` tokens from `apps/NSH/theme.json` (SSOT), applies them via NSH
 * `setTheme()`, and exposes clamped/sanitized helpers for editors, terminals, diff views,
 * and rich prose views so every typography control takes genuine visual effect immediately.
 */
import { setTheme, type Theme } from "nsh";
import baseThemeJson from "../../theme.json";
import type { StoreThemeSlug } from "./store/types";
import {
  applyThemePackAndAccentTokens,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_THEME_PACK,
  isDefaultAppearanceOverlay,
  sanitizeAccentColor,
  sanitizeThemePack,
} from "./themeEngine";
import type { AccentColor } from "./types";

export type UiFontPreset = "misans" | "harmony" | "oppo" | "system" | "mono";
export type MonoFontPreset = "bundled" | "system";
export type LineHeightPreset = "compact" | "normal" | "relaxed" | "loose";

export type UiFontPresetLabelKey =
  | "settings.typography.sans.misans"
  | "settings.typography.sans.harmony"
  | "settings.typography.sans.oppo"
  | "settings.typography.sans.system"
  | "settings.typography.sans.mono";

export interface UiFontPresetOption {
  readonly value: UiFontPreset;
  readonly labelKey: UiFontPresetLabelKey;
  readonly glyph: string;
  readonly testID: string;
}

export const UI_FONT_PRESET_OPTIONS: readonly UiFontPresetOption[] = [
  {
    value: "misans",
    labelKey: "settings.typography.sans.misans",
    glyph: "Aa",
    testID: "typography-sans-opt-misans",
  },
  {
    value: "harmony",
    labelKey: "settings.typography.sans.harmony",
    glyph: "Aa",
    testID: "typography-sans-opt-harmony",
  },
  {
    value: "oppo",
    labelKey: "settings.typography.sans.oppo",
    glyph: "Aa",
    testID: "typography-sans-opt-oppo",
  },
  {
    value: "system",
    labelKey: "settings.typography.sans.system",
    glyph: "Aa",
    testID: "typography-sans-opt-system",
  },
  {
    value: "mono",
    labelKey: "settings.typography.sans.mono",
    glyph: "Aa",
    testID: "typography-sans-opt-mono",
  },
];

export interface TypographyPrefs {
  sansFamily: UiFontPreset;
  monoFamily: MonoFontPreset;
  uiFontSize: number;
  uiFontWeight: number;
  headingFontWeight: number;
  lineHeight: LineHeightPreset;
  codeFontSize: number;
  terminalFontSize: number;
}

export const DEFAULT_TYPOGRAPHY: TypographyPrefs = {
  sansFamily: "misans",
  monoFamily: "bundled",
  uiFontSize: 14,
  uiFontWeight: 400,
  headingFontWeight: 500,
  lineHeight: "normal",
  codeFontSize: 13,
  terminalFontSize: 12,
};

export const UI_FONT_SIZE_MIN = 12;
export const UI_FONT_SIZE_MAX = 20;
export const UI_FONT_WEIGHT_MIN = 300;
export const UI_FONT_WEIGHT_MAX = 600;
export const HEADING_FONT_WEIGHT_MIN = 400;
export const HEADING_FONT_WEIGHT_MAX = 700;
export const CODE_FONT_SIZE_MIN = 11;
export const CODE_FONT_SIZE_MAX = 18;
export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 18;

export const LINE_HEIGHT_MULTIPLIERS: Record<LineHeightPreset, number> = {
  compact: 0.9,
  normal: 1.0,
  relaxed: 1.15,
  loose: 1.3,
};

const SANS_FONT_STACKS: Record<UiFontPreset, string> = {
  misans:
    "'MiSans VF', 'MiSans', 'Inter Variable', -apple-system, 'PingFang SC', 'Hiragino Sans GB', sans-serif",
  harmony:
    "'HarmonyOS Sans SC', 'HarmonyOS Sans', 'Inter Variable', -apple-system, 'PingFang SC', 'Hiragino Sans GB', sans-serif",
  oppo: "'OPPO Sans 4.0', 'OPPO Sans', 'Inter Variable', -apple-system, 'PingFang SC', 'Hiragino Sans GB', sans-serif",
  system:
    "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', sans-serif",
  mono: "'IBM Plex Mono', 'MiSans VF', 'SF Mono', Menlo, monospace",
};

const MONO_FONT_STACKS: Record<MonoFontPreset, string> = {
  bundled: "'IBM Plex Mono', 'MiSans VF', 'SF Mono', Menlo, monospace",
  system: "'SF Mono', Menlo, Monaco, 'PingFang SC', monospace",
};

export interface TextScaleSpec {
  readonly key:
    | "text-xs"
    | "text-sm"
    | "text-base"
    | "text-lg"
    | "text-xl"
    | "text-2xl"
    | "text-3xl"
    | "text-4xl";
  readonly offset: number;
  readonly minSize: number;
  readonly lhOffset: number;
}

/**
 * ZCode-aligned linear-offset typography ramp derived from `uiFontSize` (`base`).
 * Keeps hierarchy proportional without runaway blow-up at 18–20px or illegible collapse at 12px.
 */
export const BASE_TEXT_SCALE: readonly TextScaleSpec[] = [
  { key: "text-xs", offset: -2, minSize: 10, lhOffset: 6 },
  { key: "text-sm", offset: -1, minSize: 11, lhOffset: 7 },
  { key: "text-base", offset: 0, minSize: 12, lhOffset: 8 },
  { key: "text-lg", offset: 2, minSize: 14, lhOffset: 8 },
  { key: "text-xl", offset: 4, minSize: 16, lhOffset: 8 },
  { key: "text-2xl", offset: 8, minSize: 18, lhOffset: 8 },
  { key: "text-3xl", offset: 12, minSize: 22, lhOffset: 8 },
  { key: "text-4xl", offset: 18, minSize: 28, lhOffset: 8 },
];

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampStepped(raw: unknown, fallback: number, min: number, max: number, step: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const snapped = min + Math.round((n - min) / step) * step;
  return Math.min(max, Math.max(min, snapped));
}

function isUiFontPreset(v: unknown): v is UiFontPreset {
  return v === "misans" || v === "harmony" || v === "oppo" || v === "system" || v === "mono";
}

/** Normalizes raw UI font preset input, transparently migrating legacy `"bundled"` → `"misans"`. */
export function sanitizeUiFontPreset(v: unknown): UiFontPreset {
  if (v === "bundled") return "misans";
  return isUiFontPreset(v) ? v : DEFAULT_TYPOGRAPHY.sansFamily;
}

function isMonoFontPreset(v: unknown): v is MonoFontPreset {
  return v === "bundled" || v === "system";
}

function isLineHeightPreset(v: unknown): v is LineHeightPreset {
  return v === "compact" || v === "normal" || v === "relaxed" || v === "loose";
}

export function sanitizeTypographyPrefs(raw: unknown): TypographyPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_TYPOGRAPHY };
  }
  const obj = raw as Record<string, unknown>;
  return {
    sansFamily: sanitizeUiFontPreset(obj.sansFamily),
    monoFamily: isMonoFontPreset(obj.monoFamily) ? obj.monoFamily : DEFAULT_TYPOGRAPHY.monoFamily,
    uiFontSize: clampInt(obj.uiFontSize, DEFAULT_TYPOGRAPHY.uiFontSize, UI_FONT_SIZE_MIN, UI_FONT_SIZE_MAX),
    uiFontWeight: clampStepped(
      obj.uiFontWeight,
      DEFAULT_TYPOGRAPHY.uiFontWeight,
      UI_FONT_WEIGHT_MIN,
      UI_FONT_WEIGHT_MAX,
      50,
    ),
    headingFontWeight: clampStepped(
      obj.headingFontWeight,
      DEFAULT_TYPOGRAPHY.headingFontWeight,
      HEADING_FONT_WEIGHT_MIN,
      HEADING_FONT_WEIGHT_MAX,
      50,
    ),
    lineHeight: isLineHeightPreset(obj.lineHeight) ? obj.lineHeight : DEFAULT_TYPOGRAPHY.lineHeight,
    codeFontSize: clampInt(
      obj.codeFontSize,
      DEFAULT_TYPOGRAPHY.codeFontSize,
      CODE_FONT_SIZE_MIN,
      CODE_FONT_SIZE_MAX,
    ),
    terminalFontSize: clampInt(
      obj.terminalFontSize,
      DEFAULT_TYPOGRAPHY.terminalFontSize,
      TERMINAL_FONT_SIZE_MIN,
      TERMINAL_FONT_SIZE_MAX,
    ),
  };
}

export function isDefaultTypography(prefs: TypographyPrefs): boolean {
  return (
    prefs.sansFamily === DEFAULT_TYPOGRAPHY.sansFamily &&
    prefs.monoFamily === DEFAULT_TYPOGRAPHY.monoFamily &&
    prefs.uiFontSize === DEFAULT_TYPOGRAPHY.uiFontSize &&
    prefs.uiFontWeight === DEFAULT_TYPOGRAPHY.uiFontWeight &&
    prefs.headingFontWeight === DEFAULT_TYPOGRAPHY.headingFontWeight &&
    prefs.lineHeight === DEFAULT_TYPOGRAPHY.lineHeight &&
    prefs.codeFontSize === DEFAULT_TYPOGRAPHY.codeFontSize &&
    prefs.terminalFontSize === DEFAULT_TYPOGRAPHY.terminalFontSize
  );
}

export function resolveSansFontFamily(preset: UiFontPreset | "bundled"): string {
  const normalized: UiFontPreset = preset === "bundled" ? "misans" : preset;
  return SANS_FONT_STACKS[normalized] ?? SANS_FONT_STACKS.misans;
}

export function resolveMonoFontFamily(preset: MonoFontPreset): string {
  return MONO_FONT_STACKS[preset] ?? MONO_FONT_STACKS.bundled;
}

export function resolveTerminalLineHeight(prefs: TypographyPrefs): number {
  const mult = LINE_HEIGHT_MULTIPLIERS[prefs.lineHeight] ?? 1.0;
  return Math.max(prefs.terminalFontSize + 3, Math.round(prefs.terminalFontSize * 1.5 * mult));
}

export function resolveDiffLineHeight(prefs: TypographyPrefs): number {
  const mult = LINE_HEIGHT_MULTIPLIERS[prefs.lineHeight] ?? 1.0;
  return Math.max(prefs.codeFontSize + 4, Math.round(prefs.codeFontSize * 1.54 * mult));
}

export function resolvePreviewLineHeight(fontSize: number, lineHeight: LineHeightPreset): number {
  const mult = LINE_HEIGHT_MULTIPLIERS[lineHeight] ?? 1.0;
  return Math.max(fontSize + 2, Math.round((fontSize + 8) * mult));
}

/**
 * Flattens a `theme.json` color map (including nested `syntax` objects) into the flat
 * `Record<string, string | number>` format accepted by NSH `setTheme()`.
 */
function flattenAppearanceVars(
  vars: Record<string, unknown>,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, val] of Object.entries(vars)) {
    if (typeof val === "string" || typeof val === "number") {
      out[key] = val;
    } else if (key === "syntax" && val && typeof val === "object") {
      for (const [tokenName, tokenSpec] of Object.entries(val as Record<string, unknown>)) {
        if (!tokenSpec || typeof tokenSpec !== "object") continue;
        const spec = tokenSpec as Record<string, unknown>;
        if (typeof spec.color === "string") {
          out[`syntax-${tokenName}`] = spec.color;
        }
        if (spec.font_style === "italic") {
          out[`syntax-${tokenName}-italic`] = 1;
        }
        if (typeof spec.font_weight === "number") {
          out[`syntax-${tokenName}-font-weight`] = spec.font_weight;
        }
      }
    }
  }
  return out;
}

const BASE_LIGHT_VARS = flattenAppearanceVars(
  baseThemeJson.cssVars.light as unknown as Record<string, unknown>,
);
const BASE_DARK_VARS = flattenAppearanceVars(
  baseThemeJson.cssVars.dark as unknown as Record<string, unknown>,
);

let lastAppliedRuntimeTheme: Theme | null = null;

/** Returns the most recently applied runtime `Theme` object (`null` when reset to `theme.json`). */
export function getLastAppliedRuntimeTheme(): Theme | null {
  return lastAppliedRuntimeTheme;
}

/**
 * Builds a complete runtime NSH `Theme` derived from `theme.json` by merging all 3 layers:
 *   1. Scaled typography ramp, line-height multipliers, font stacks, and variable-font weights
 *   2. Active Theme Pack plugin (`tone-paper-light` | `tone-obsidian-dark` | `tone-slate-pro`)
 *   3. Accent Color interactive override (`default` or 6 curated WCAG AA hues)
 */
export function buildRuntimeTheme(
  rawPrefs: TypographyPrefs,
  themePack: StoreThemeSlug = DEFAULT_THEME_PACK,
  accentColor: AccentColor = DEFAULT_ACCENT_COLOR,
): Theme {
  const prefs = sanitizeTypographyPrefs(rawPrefs);
  const cleanPack = sanitizeThemePack(themePack);
  const cleanAccent = sanitizeAccentColor(accentColor);
  const lhScale = LINE_HEIGHT_MULTIPLIERS[prefs.lineHeight] ?? 1.0;

  const normalWeight = prefs.uiFontWeight;
  const semiboldWeight = Math.min(900, Math.max(prefs.headingFontWeight, normalWeight + 150));
  const mediumWeight = Math.min(
    semiboldWeight - 50,
    Math.max(normalWeight + 50, Math.round((normalWeight + semiboldWeight) / 2)),
  );
  const boldWeight = Math.min(900, Math.max(semiboldWeight + 100, prefs.headingFontWeight + 100));

  const themeVars: Record<string, string | number> = {
    ...(baseThemeJson.cssVars.theme as Record<string, string | number>),
    "font-sans": resolveSansFontFamily(prefs.sansFamily),
    "font-mono": resolveMonoFontFamily(prefs.monoFamily),
    "font-weight-normal": normalWeight,
    "font-weight-medium": mediumWeight,
    "font-weight-semibold": semiboldWeight,
    "font-weight-bold": boldWeight,
  };

  for (const entry of BASE_TEXT_SCALE) {
    const scaledSize = Math.max(entry.minSize, prefs.uiFontSize + entry.offset);
    const baseLineHeight = scaledSize + entry.lhOffset;
    const scaledLh = Math.max(scaledSize + 2, Math.round(baseLineHeight * lhScale));
    themeVars[entry.key] = `${scaledSize}px`;
    themeVars[`${entry.key}--line-height`] = `${scaledLh}px`;
  }

  const { light, dark } = applyThemePackAndAccentTokens(
    BASE_LIGHT_VARS,
    BASE_DARK_VARS,
    cleanPack,
    cleanAccent,
  );

  return {
    cssVars: {
      theme: themeVars,
      light,
      dark,
    },
  };
}

/**
 * Applies typography, active theme pack, and accent color atomically to the live NSH runtime.
 * Never drops one layer when another changes.
 */
export function applyRuntimeTheme(
  typography: TypographyPrefs,
  themePack: StoreThemeSlug = DEFAULT_THEME_PACK,
  accentColor: AccentColor = DEFAULT_ACCENT_COLOR,
): void {
  const sanitized = sanitizeTypographyPrefs(typography);
  const cleanPack = sanitizeThemePack(themePack);
  const cleanAccent = sanitizeAccentColor(accentColor);
  if (isDefaultTypography(sanitized) && isDefaultAppearanceOverlay(cleanPack, cleanAccent)) {
    lastAppliedRuntimeTheme = null;
    setTheme(null);
    return;
  }
  const built = buildRuntimeTheme(sanitized, cleanPack, cleanAccent);
  lastAppliedRuntimeTheme = built;
  setTheme(built);
}

/** Backwards-compatible wrapper that applies typography onto base defaults. */
export function applyTypographyTheme(prefs: TypographyPrefs): void {
  applyRuntimeTheme(prefs, DEFAULT_THEME_PACK, DEFAULT_ACCENT_COLOR);
}
