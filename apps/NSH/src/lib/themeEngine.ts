/**
 * Two-layer Theme Pack & Accent Color engine for FDBase NSH Desktop.
 *
 * Three-layer cascade (aligned 100% with Web `theme.css` and `docs/design/visual-language.md`):
 *   1. Base color scheme (`appearanceMode`: `"system" | "light" | "dark"`)
 *   2. Active Theme Pack plugin (`tone-paper-light` | `tone-obsidian-dark` | `tone-slate-pro`)
 *      controlling canvas, surface, ink ladder, borders, syntax, and pack default accent.
 *   3. Accent Color setting (`default` | `monochrome` | `cobalt` | `indigo` | `emerald` | `terracotta` | `rose`)
 *      overriding ONLY interactive emphasis tokens (`primary`, `primary-foreground`,
 *      `sidebar-primary`, `sidebar-primary-foreground`, `ring`, `sidebar-ring`, `accent`, `cobalt`)
 *      while NEVER mutating semantic status colors (`destructive`, `destructive-foreground`,
 *      `warning`, `attention`, `added`, `dot-failed`).
 */
import type { AccentColor } from "./types";
import type { StoreThemeSlug } from "./store/types";

export const DEFAULT_THEME_PACK: StoreThemeSlug = "tone-paper-light";
export const DEFAULT_ACCENT_COLOR: AccentColor = "default";

export const THEME_PACK_SLUGS: readonly StoreThemeSlug[] = [
  "tone-paper-light",
  "tone-obsidian-dark",
  "tone-slate-pro",
];

export const ACCENT_COLOR_ORDER: readonly AccentColor[] = [
  "default",
  "monochrome",
  "cobalt",
  "indigo",
  "emerald",
  "terracotta",
  "rose",
];

export type ExplicitAccentColor = Exclude<AccentColor, "default">;

export const EXPLICIT_ACCENT_COLORS: readonly ExplicitAccentColor[] = [
  "monochrome",
  "cobalt",
  "indigo",
  "emerald",
  "terracotta",
  "rose",
];

export const INTERACTIVE_ACCENT_TOKEN_KEYS = [
  "primary",
  "primary-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "ring",
  "sidebar-ring",
  "accent",
  "cobalt",
] as const;

export const SEMANTIC_STATUS_TOKEN_KEYS = [
  "destructive",
  "destructive-foreground",
  "warning",
  "attention",
  "added",
  "dot-failed",
] as const;

export interface AccentSchemeTokens {
  readonly fill: string;
  readonly foreground: string;
  readonly ring: string;
  readonly softTint: string;
}

export interface AccentPaletteEntry {
  readonly id: ExplicitAccentColor;
  readonly light: AccentSchemeTokens;
  readonly dark: AccentSchemeTokens;
}

export const ACCENT_PALETTES: Readonly<Record<ExplicitAccentColor, AccentPaletteEntry>> = {
  monochrome: {
    id: "monochrome",
    light: {
      fill: "#15171C",
      foreground: "#FFFFFF",
      ring: "rgba(21, 23, 28, 0.42)",
      softTint: "#F1F2F5",
    },
    dark: {
      fill: "#F2F2F5",
      foreground: "#070708",
      ring: "rgba(255, 255, 255, 0.40)",
      softTint: "#15151A",
    },
  },
  cobalt: {
    id: "cobalt",
    light: {
      fill: "#0066DD",
      foreground: "#FFFFFF",
      ring: "rgba(0, 102, 221, 0.45)",
      softTint: "#EBF4FF",
    },
    dark: {
      fill: "#4099FF",
      foreground: "#070708",
      ring: "rgba(64, 153, 255, 0.45)",
      softTint: "#142033",
    },
  },
  indigo: {
    id: "indigo",
    light: {
      fill: "#4F46E5",
      foreground: "#FFFFFF",
      ring: "rgba(79, 70, 229, 0.45)",
      softTint: "#EEF2FF",
    },
    dark: {
      fill: "#818CF8",
      foreground: "#070708",
      ring: "rgba(129, 140, 248, 0.45)",
      softTint: "#1B1C33",
    },
  },
  emerald: {
    id: "emerald",
    light: {
      fill: "#157347",
      foreground: "#FFFFFF",
      ring: "rgba(21, 115, 71, 0.45)",
      softTint: "#ECFDF3",
    },
    dark: {
      fill: "#34C77B",
      foreground: "#070708",
      ring: "rgba(52, 199, 123, 0.45)",
      softTint: "#11241B",
    },
  },
  terracotta: {
    id: "terracotta",
    light: {
      fill: "#B84A32",
      foreground: "#FFFFFF",
      ring: "rgba(184, 74, 50, 0.45)",
      softTint: "#FBF0EC",
    },
    dark: {
      fill: "#E57A61",
      foreground: "#070708",
      ring: "rgba(229, 122, 97, 0.45)",
      softTint: "#261814",
    },
  },
  rose: {
    id: "rose",
    light: {
      fill: "#BE185D",
      foreground: "#FFFFFF",
      ring: "rgba(190, 24, 93, 0.45)",
      softTint: "#FDF2F8",
    },
    dark: {
      fill: "#F472B6",
      foreground: "#070708",
      ring: "rgba(244, 114, 182, 0.45)",
      softTint: "#281421",
    },
  },
};

export interface ThemePackSpec {
  readonly slug: StoreThemeSlug;
  readonly preferredScheme: "light" | "dark";
  readonly defaultAccent: {
    readonly light: AccentSchemeTokens;
    readonly dark: AccentSchemeTokens;
  };
  readonly previewSwatches: readonly [string, string, string];
  readonly light: Readonly<Record<string, string | number>>;
  readonly dark: Readonly<Record<string, string | number>>;
}

const SLATE_PRO_LIGHT_ACCENT: AccentSchemeTokens = {
  fill: "#355C8C",
  foreground: "#FFFFFF",
  ring: "rgba(53, 92, 140, 0.45)",
  softTint: "#EBF1F8",
};

const SLATE_PRO_DARK_ACCENT: AccentSchemeTokens = {
  fill: "#6B9AD4",
  foreground: "#070708",
  ring: "rgba(107, 154, 212, 0.45)",
  softTint: "#192434",
};

export const THEME_PACKS: Readonly<Record<StoreThemeSlug, ThemePackSpec>> = {
  "tone-paper-light": {
    slug: "tone-paper-light",
    preferredScheme: "light",
    defaultAccent: {
      light: ACCENT_PALETTES.monochrome.light,
      dark: ACCENT_PALETTES.monochrome.dark,
    },
    previewSwatches: ["#FFFFFF", "#F5F6F8", "#15171C"],
    light: {},
    dark: {},
  },
  "tone-obsidian-dark": {
    slug: "tone-obsidian-dark",
    preferredScheme: "dark",
    defaultAccent: {
      light: ACCENT_PALETTES.monochrome.light,
      dark: ACCENT_PALETTES.monochrome.dark,
    },
    previewSwatches: ["#070708", "#15151A", "#F2F2F5"],
    light: {},
    dark: {},
  },
  "tone-slate-pro": {
    slug: "tone-slate-pro",
    preferredScheme: "light",
    defaultAccent: {
      light: SLATE_PRO_LIGHT_ACCENT,
      dark: SLATE_PRO_DARK_ACCENT,
    },
    previewSwatches: ["#F9FAFC", "#EDF1F6", "#355C8C"],
    light: {
      background: "#F9FAFC",
      foreground: "#1B2432",
      card: "#FCFDFE",
      "card-foreground": "#1B2432",
      popover: "#FCFDFE",
      "popover-foreground": "#1B2432",
      primary: SLATE_PRO_LIGHT_ACCENT.fill,
      "primary-foreground": SLATE_PRO_LIGHT_ACCENT.foreground,
      secondary: "#EAEFF5",
      "secondary-foreground": "#1B2432",
      muted: "#EDF1F6",
      "muted-foreground": "#465368",
      accent: SLATE_PRO_LIGHT_ACCENT.softTint,
      "accent-foreground": "#1B2432",
      border: "rgba(27, 36, 50, 0.09)",
      input: "rgba(27, 36, 50, 0.14)",
      ring: SLATE_PRO_LIGHT_ACCENT.ring,
      sidebar: "#EDF1F6",
      "sidebar-foreground": "#1B2432",
      "sidebar-primary": SLATE_PRO_LIGHT_ACCENT.fill,
      "sidebar-primary-foreground": SLATE_PRO_LIGHT_ACCENT.foreground,
      "sidebar-accent": "rgba(53, 92, 140, 0.08)",
      "sidebar-accent-foreground": "#1B2432",
      "sidebar-border": "rgba(27, 36, 50, 0.09)",
      "sidebar-ring": SLATE_PRO_LIGHT_ACCENT.ring,
      surface: "#F1F4F8",
      chrome: "#E8EEF5",
      panel: "#FCFDFE",
      sheet: "#FCFDFE",
      "chat-user": "rgba(27, 36, 50, 0.06)",
      composer: "#FCFDFE",
      "code-bg": "#EDF1F6",
      "ink-secondary": "#465368",
      "ink-tertiary": "#5A667A",
      "tint-group": "rgba(27, 36, 50, 0.04)",
      "tint-field": "rgba(27, 36, 50, 0.06)",
      "tint-strong": "rgba(27, 36, 50, 0.10)",
      outline: "rgba(27, 36, 50, 0.15)",
      cobalt: SLATE_PRO_LIGHT_ACCENT.fill,
      "syntax-comment": "#64748B",
      "syntax-title": "#1B2432",
      "syntax-number": SLATE_PRO_LIGHT_ACCENT.fill,
    },
    dark: {
      background: "#0E1218",
      foreground: "#E8EEF6",
      card: "#151B24",
      "card-foreground": "#E8EEF6",
      popover: "#181F2A",
      "popover-foreground": "#E8EEF6",
      primary: SLATE_PRO_DARK_ACCENT.fill,
      "primary-foreground": SLATE_PRO_DARK_ACCENT.foreground,
      secondary: "#181F2A",
      "secondary-foreground": "#E8EEF6",
      muted: "#151B24",
      "muted-foreground": "#A4B2C4",
      accent: SLATE_PRO_DARK_ACCENT.softTint,
      "accent-foreground": "#E8EEF6",
      border: "rgba(226, 236, 248, 0.09)",
      input: "rgba(226, 236, 248, 0.15)",
      ring: SLATE_PRO_DARK_ACCENT.ring,
      sidebar: "#121720",
      "sidebar-foreground": "#E8EEF6",
      "sidebar-primary": SLATE_PRO_DARK_ACCENT.fill,
      "sidebar-primary-foreground": SLATE_PRO_DARK_ACCENT.foreground,
      "sidebar-accent": "rgba(107, 154, 212, 0.12)",
      "sidebar-accent-foreground": "#E8EEF6",
      "sidebar-border": "rgba(226, 236, 248, 0.09)",
      "sidebar-ring": SLATE_PRO_DARK_ACCENT.ring,
      surface: "#151B24",
      chrome: "#121720",
      panel: "#181F2A",
      sheet: "#1B2330",
      "chat-user": "#18202C",
      composer: "#151B24",
      "code-bg": "#0B0F14",
      "ink-secondary": "#A4B2C4",
      "ink-tertiary": "#8897AB",
      "tint-group": "rgba(226, 236, 248, 0.04)",
      "tint-field": "rgba(226, 236, 248, 0.07)",
      "tint-strong": "rgba(226, 236, 248, 0.11)",
      outline: "rgba(226, 236, 248, 0.15)",
      cobalt: SLATE_PRO_DARK_ACCENT.fill,
      "syntax-comment": "#8897AB",
      "syntax-title": "#E8EEF6",
      "syntax-number": SLATE_PRO_DARK_ACCENT.fill,
    },
  },
};

export function sanitizeThemePack(raw: unknown): StoreThemeSlug {
  if (raw === "tone-paper-light" || raw === "tone-obsidian-dark" || raw === "tone-slate-pro") {
    return raw;
  }
  return DEFAULT_THEME_PACK;
}

export function sanitizeAccentColor(raw: unknown): AccentColor {
  if (
    raw === "default" ||
    raw === "monochrome" ||
    raw === "cobalt" ||
    raw === "indigo" ||
    raw === "emerald" ||
    raw === "terracotta" ||
    raw === "rose"
  ) {
    return raw;
  }
  return DEFAULT_ACCENT_COLOR;
}

export function getThemePackSpec(slug: StoreThemeSlug): ThemePackSpec {
  return THEME_PACKS[sanitizeThemePack(slug)];
}

export function resolveEffectiveAccentTokens(
  themePack: StoreThemeSlug,
  accentColor: AccentColor,
): { readonly light: AccentSchemeTokens; readonly dark: AccentSchemeTokens } {
  const cleanAccent = sanitizeAccentColor(accentColor);
  if (cleanAccent === "default") {
    return getThemePackSpec(themePack).defaultAccent;
  }
  const palette = ACCENT_PALETTES[cleanAccent];
  return { light: palette.light, dark: palette.dark };
}

function applyAccentToVars(
  vars: Record<string, string | number>,
  tokens: AccentSchemeTokens,
): void {
  vars.primary = tokens.fill;
  vars["primary-foreground"] = tokens.foreground;
  vars["sidebar-primary"] = tokens.fill;
  vars["sidebar-primary-foreground"] = tokens.foreground;
  vars.ring = tokens.ring;
  vars["sidebar-ring"] = tokens.ring;
  vars.accent = tokens.softTint;
  vars.cobalt = tokens.fill;
}

/**
 * Applies Layer 2 (Theme Pack) and Layer 3 (Accent Color override) onto flattened
 * base `theme.json` light/dark variable maps without mutating semantic status tokens.
 */
export function applyThemePackAndAccentTokens(
  baseLight: Readonly<Record<string, string | number>>,
  baseDark: Readonly<Record<string, string | number>>,
  themePack: StoreThemeSlug,
  accentColor: AccentColor,
): {
  light: Record<string, string | number>;
  dark: Record<string, string | number>;
} {
  const pack = getThemePackSpec(themePack);
  const cleanAccent = sanitizeAccentColor(accentColor);

  const light: Record<string, string | number> = { ...baseLight, ...pack.light };
  const dark: Record<string, string | number> = { ...baseDark, ...pack.dark };

  if (cleanAccent !== "default") {
    const accent = ACCENT_PALETTES[cleanAccent];
    applyAccentToVars(light, accent.light);
    applyAccentToVars(dark, accent.dark);
  }

  return { light, dark };
}

export function isDefaultAppearanceOverlay(
  themePack: StoreThemeSlug,
  accentColor: AccentColor,
): boolean {
  const cleanPack = sanitizeThemePack(themePack);
  const cleanAccent = sanitizeAccentColor(accentColor);
  return cleanPack !== "tone-slate-pro" && cleanAccent === "default";
}
