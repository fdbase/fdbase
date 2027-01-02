/**
 * pluginCovers — Static asset imports and canonical resolvers for FDBase Plugin
 * Marketplace detail page headers.
 *
 * Visual Hierarchy:
 * - Official Language Packs (5): full-bleed humanistic cultural postcard covers
 *   (`locale-postcard-*.jpg`, `h-[224px]`) with bilingual colophon captions.
 * - Official Theme Packs (3): quiet, theme-faithful matte header bands (`h-[132px]`)
 *   without landscape illustrations (`tone-paper-light`, `tone-obsidian-dark`, `tone-slate-pro`).
 * - Core Modules, Extensions & Community Language Packs: serene `bg-surface` matte
 *   header band (`h-[112px]`) bridging cleanly into the Notion-style book page below.
 */
import type { ImageAsset } from "nsh";
import auraBots from "../../../assets/illustrations/aura-bots.svg";
import auraCalendar from "../../../assets/illustrations/aura-calendar.svg";
import auraChat from "../../../assets/illustrations/aura-chat.svg";
import auraExtension from "../../../assets/illustrations/aura-extension.svg";
import auraHarness from "../../../assets/illustrations/aura-harness.svg";
import auraMeetings from "../../../assets/illustrations/aura-meetings.svg";
import auraTables from "../../../assets/illustrations/aura-tables.svg";
import auraWorkflows from "../../../assets/illustrations/aura-workflows.svg";
import auraWorkspace from "../../../assets/illustrations/aura-workspace.svg";
import localePostcardEn from "../../../assets/illustrations/locale-postcard-en.jpg";
import localePostcardJa from "../../../assets/illustrations/locale-postcard-ja.jpg";
import localePostcardKo from "../../../assets/illustrations/locale-postcard-ko.jpg";
import localePostcardZhCn from "../../../assets/illustrations/locale-postcard-zh-cn.jpg";
import localePostcardZhTw from "../../../assets/illustrations/locale-postcard-zh-tw.jpg";

export type PluginCoverTone = "warm" | "dark" | "cool";

export type OfficialLocaleCoverKey = "zh-cn" | "en" | "zh-tw" | "ja" | "ko";
export type OfficialPluginCoverKey = OfficialLocaleCoverKey;

export interface PluginCoverMeta {
  readonly key: OfficialLocaleCoverKey;
  readonly image: ImageAsset;
  readonly captionZh: string;
  readonly captionEn: string;
  readonly tone: PluginCoverTone;
}

export const OFFICIAL_PLUGIN_COVERS: Readonly<Record<OfficialLocaleCoverKey, PluginCoverMeta>> = {
  "zh-cn": {
    key: "zh-cn",
    image: localePostcardZhCn,
    captionZh: "祈年飞檐 · 丹檐松影",
    captionEn: "Hall of Prayer · Timber Eaves",
    tone: "warm",
  },
  en: {
    key: "en",
    image: localePostcardEn,
    captionZh: "古典书阁 · 拱廊晨光",
    captionEn: "Classical Library · Colonnade",
    tone: "warm",
  },
  "zh-tw": {
    key: "zh-tw",
    image: localePostcardZhTw,
    captionZh: "江南园林 · 月洞翠竹",
    captionEn: "Jiangnan Garden · Moon Gate",
    tone: "warm",
  },
  ja: {
    key: "ja",
    image: localePostcardJa,
    captionZh: "富士雪顶 · 静湖淡樱",
    captionEn: "Mount Fuji · Still Lake & Blossoms",
    tone: "warm",
  },
  ko: {
    key: "ko",
    image: localePostcardKo,
    captionZh: "青瓷松月 · 远山云岚",
    captionEn: "Celadon Vase · Pine & Moon",
    tone: "warm",
  },
};

const LOCALE_COVER_KEYS: Readonly<Record<string, OfficialLocaleCoverKey>> = {
  "zh-cn": "zh-cn",
  en: "en",
  "zh-tw": "zh-tw",
  ja: "ja",
  ko: "ko",
};

function normalizeCoverKey(raw: string | null | undefined): OfficialLocaleCoverKey | null {
  if (!raw) return null;
  let norm = raw.trim().toLowerCase();
  if (!norm) return null;

  if (Object.prototype.hasOwnProperty.call(OFFICIAL_PLUGIN_COVERS, norm)) {
    return norm as OfficialLocaleCoverKey;
  }

  if (norm.startsWith("fdbase.locale.")) {
    norm = norm.slice("fdbase.locale.".length);
    if (LOCALE_COVER_KEYS[norm]) return LOCALE_COVER_KEYS[norm];
  } else if (norm.startsWith("locale-")) {
    norm = norm.slice("locale-".length);
    if (LOCALE_COVER_KEYS[norm]) return LOCALE_COVER_KEYS[norm];
  }

  return null;
}

export interface PluginCoverLookup {
  id?: string | null;
  slug?: string | null;
  moduleId?: string | null;
  localeId?: string | null;
  localePack?: { locale?: string | null } | null;
  kind?: string | null;
}

/**
 * Resolves the 5 official Language Packs to their humanistic cultural postcard covers.
 * Core modules, Theme packs, third-party extensions, and community locales return `null`
 * and render with `resolvePluginHeaderBand()` instead.
 */
export function resolvePluginCover(
  input: string | PluginCoverLookup | null | undefined,
): PluginCoverMeta | null {
  if (!input) return null;
  if (typeof input === "string") {
    const key = normalizeCoverKey(input);
    return key ? OFFICIAL_PLUGIN_COVERS[key] : null;
  }

  const key =
    normalizeCoverKey(input.localeId) ??
    normalizeCoverKey(input.localePack?.locale) ??
    normalizeCoverKey(input.id) ??
    normalizeCoverKey(input.slug);

  return key ? OFFICIAL_PLUGIN_COVERS[key] : null;
}

export function pickPluginCoverCaption(cover: PluginCoverMeta, locale: string): string {
  const norm = locale.trim().toLowerCase();
  return norm.startsWith("zh") ? cover.captionZh : cover.captionEn;
}

export type OfficialThemeBandKey =
  | "tone-paper-light"
  | "tone-obsidian-dark"
  | "tone-slate-pro";

export type PluginHeaderBandKind = "theme" | "surface";

export interface PluginHeaderBand {
  readonly key: OfficialThemeBandKey | "theme-default" | "surface";
  readonly kind: PluginHeaderBandKind;
  readonly heightClass: "h-[132px]" | "h-[112px]";
  /** Static matte background in light mode, or `null` to use semantic `bg-surface`. */
  readonly lightBg: string | null;
  /** Static matte background in dark mode, or `null` to use semantic `bg-surface`. */
  readonly darkBg: string | null;
  /** True when the matte band remains dark across modes and requires light floating controls. */
  readonly forceDarkControls: boolean;
}

export const OFFICIAL_THEME_HEADER_BANDS: Readonly<
  Record<OfficialThemeBandKey, PluginHeaderBand>
> = {
  "tone-paper-light": {
    key: "tone-paper-light",
    kind: "theme",
    heightClass: "h-[132px]",
    lightBg: "#F5F4F0",
    darkBg: "#17181D",
    forceDarkControls: false,
  },
  "tone-obsidian-dark": {
    key: "tone-obsidian-dark",
    kind: "theme",
    heightClass: "h-[132px]",
    lightBg: "#16181E",
    darkBg: "#16181E",
    forceDarkControls: true,
  },
  "tone-slate-pro": {
    key: "tone-slate-pro",
    kind: "theme",
    heightClass: "h-[132px]",
    lightBg: "#E9EEF4",
    darkBg: "#18202B",
    forceDarkControls: false,
  },
};

const DEFAULT_THEME_HEADER_BAND: PluginHeaderBand = {
  key: "theme-default",
  kind: "theme",
  heightClass: "h-[132px]",
  lightBg: null,
  darkBg: null,
  forceDarkControls: false,
};

const DEFAULT_SURFACE_HEADER_BAND: PluginHeaderBand = {
  key: "surface",
  kind: "surface",
  heightClass: "h-[112px]",
  lightBg: null,
  darkBg: null,
  forceDarkControls: false,
};

function normalizeThemeBandKey(raw: string | null | undefined): OfficialThemeBandKey | null {
  if (!raw) return null;
  let norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm.startsWith("fdbase.theme.")) {
    norm = norm.slice("fdbase.theme.".length);
  }
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_THEME_HEADER_BANDS, norm)) {
    return norm as OfficialThemeBandKey;
  }
  return null;
}

/**
 * Resolves the quiet matte header band for non-photo plugins:
 * - Official Theme packs receive theme-faithful matte surfaces (`h-[132px]`).
 * - Core modules, extensions, and community locales receive serene `bg-surface` (`h-[112px]`).
 */
export function resolvePluginHeaderBand(
  input: string | PluginCoverLookup | null | undefined,
): PluginHeaderBand {
  if (!input) return DEFAULT_SURFACE_HEADER_BAND;
  if (typeof input === "string") {
    const themeKey = normalizeThemeBandKey(input);
    return themeKey ? OFFICIAL_THEME_HEADER_BANDS[themeKey] : DEFAULT_SURFACE_HEADER_BAND;
  }

  const themeKey = normalizeThemeBandKey(input.slug) ?? normalizeThemeBandKey(input.id);
  if (themeKey) return OFFICIAL_THEME_HEADER_BANDS[themeKey];

  if (input.kind === "theme") {
    return DEFAULT_THEME_HEADER_BAND;
  }
  return DEFAULT_SURFACE_HEADER_BAND;
}

export interface HeaderPillPalette {
  readonly surfaceStyle: { readonly backgroundColor: string; readonly borderColor: string };
  readonly inkColor: string;
  readonly mutedInkColor: string;
  readonly dividerColor: string;
  readonly iconTintClass: string;
  readonly btnHoverClass: string;
}

/**
 * Resolves legible translucent glass pill tokens for top Back/Breadcrumb & Hot Reload
 * controls across postcard covers, light matte bands, and dark matte bands (e.g. Obsidian Dark).
 */
export function resolveHeaderPillPalette(opts: {
  hasCover: boolean;
  useDarkControls: boolean;
  isDarkScheme: boolean;
}): HeaderPillPalette {
  const { hasCover, useDarkControls, isDarkScheme } = opts;
  return {
    surfaceStyle: useDarkControls
      ? {
          backgroundColor: hasCover ? "rgba(18, 20, 26, 0.68)" : "rgba(255, 255, 255, 0.08)",
          borderColor: "rgba(255, 255, 255, 0.14)",
        }
      : {
          backgroundColor: "rgba(255, 253, 249, 0.78)",
          borderColor: "rgba(30, 34, 43, 0.10)",
        },
    inkColor: useDarkControls ? "#F2F2F5" : "#1E222B",
    mutedInkColor: useDarkControls ? "rgba(242, 242, 245, 0.72)" : "rgba(30, 34, 43, 0.64)",
    dividerColor: useDarkControls ? "rgba(242, 242, 245, 0.36)" : "rgba(30, 34, 43, 0.32)",
    iconTintClass: useDarkControls
      ? isDarkScheme
        ? "tint-foreground"
        : "tint-background"
      : isDarkScheme
        ? "tint-background"
        : "tint-foreground",
    btnHoverClass: useDarkControls ? "hover:bg-white/15" : "hover:bg-black/5",
  };
}

export type PluginAuraKey =
  | "chat"
  | "workspace"
  | "tables"
  | "calendar"
  | "meetings"
  | "workflows"
  | "bots"
  | "harness"
  | "extension";

export interface PluginAuraMeta {
  readonly key: PluginAuraKey;
  readonly image: ImageAsset;
  readonly accentHex: string;
  readonly softLightBg: string;
  readonly softDarkBg: string;
  readonly softLightBorder: string;
  readonly softDarkBorder: string;
  readonly moodZh: string;
  readonly moodEn: string;
}

const PLUGIN_AURAS: Readonly<Record<PluginAuraKey, PluginAuraMeta>> = {
  chat: {
    key: "chat",
    image: auraChat,
    accentHex: "#0A84FF",
    softLightBg: "rgba(10, 132, 255, 0.08)",
    softDarkBg: "rgba(56, 189, 248, 0.12)",
    softLightBorder: "rgba(10, 132, 255, 0.16)",
    softDarkBorder: "rgba(56, 189, 248, 0.22)",
    moodZh: "灵感对话 · 安心可控",
    moodEn: "Fluid Dialogue · Human in Control",
  },
  workspace: {
    key: "workspace",
    image: auraWorkspace,
    accentHex: "#F59E0B",
    softLightBg: "rgba(245, 158, 11, 0.09)",
    softDarkBg: "rgba(251, 191, 36, 0.12)",
    softLightBorder: "rgba(245, 158, 11, 0.18)",
    softDarkBorder: "rgba(251, 191, 36, 0.22)",
    moodZh: "静谧书房 · 知识成网",
    moodEn: "Quiet Study · Connected Knowledge",
  },
  tables: {
    key: "tables",
    image: auraTables,
    accentHex: "#10B981",
    softLightBg: "rgba(16, 185, 129, 0.09)",
    softDarkBg: "rgba(52, 211, 153, 0.12)",
    softLightBorder: "rgba(16, 185, 129, 0.18)",
    softDarkBorder: "rgba(52, 211, 153, 0.22)",
    moodZh: "有序矩阵 · 多维洞察",
    moodEn: "Structured Clarity · Multi-View",
  },
  calendar: {
    key: "calendar",
    image: auraCalendar,
    accentHex: "#F43F5E",
    softLightBg: "rgba(244, 63, 94, 0.08)",
    softDarkBg: "rgba(251, 113, 133, 0.12)",
    softLightBorder: "rgba(244, 63, 94, 0.16)",
    softDarkBorder: "rgba(251, 113, 133, 0.22)",
    moodZh: "从容节拍 · 要事不遗",
    moodEn: "Calm Cadence · Never Miss a Beat",
  },
  meetings: {
    key: "meetings",
    image: auraMeetings,
    accentHex: "#6366F1",
    softLightBg: "rgba(99, 102, 241, 0.09)",
    softDarkBg: "rgba(129, 140, 248, 0.13)",
    softLightBorder: "rgba(99, 102, 241, 0.18)",
    softDarkBorder: "rgba(129, 140, 248, 0.22)",
    moodZh: "声落成章 · 结论清晰",
    moodEn: "Voices to Clarity · Local-First",
  },
  workflows: {
    key: "workflows",
    image: auraWorkflows,
    accentHex: "#A855F7",
    softLightBg: "rgba(168, 85, 247, 0.09)",
    softDarkBg: "rgba(192, 132, 252, 0.13)",
    softLightBorder: "rgba(168, 85, 247, 0.18)",
    softDarkBorder: "rgba(192, 132, 252, 0.22)",
    moodZh: "静默运转 · 稳健自动",
    moodEn: "Effortless Flow · Guarded Execution",
  },
  bots: {
    key: "bots",
    image: auraBots,
    accentHex: "#06B6D4",
    softLightBg: "rgba(6, 182, 212, 0.09)",
    softDarkBg: "rgba(34, 211, 238, 0.12)",
    softLightBorder: "rgba(6, 182, 212, 0.18)",
    softDarkBorder: "rgba(34, 211, 238, 0.22)",
    moodZh: "各司其职 · 协同智囊",
    moodEn: "Specialized Minds · Working Together",
  },
  harness: {
    key: "harness",
    image: auraHarness,
    accentHex: "#64748B",
    softLightBg: "rgba(100, 116, 139, 0.09)",
    softDarkBg: "rgba(148, 163, 184, 0.13)",
    softLightBorder: "rgba(100, 116, 139, 0.18)",
    softDarkBorder: "rgba(148, 163, 184, 0.22)",
    moodZh: "本机算力 · 隔离护航",
    moodEn: "Local Horsepower · Isolated Sandboxes",
  },
  extension: {
    key: "extension",
    image: auraExtension,
    accentHex: "#3B82F6",
    softLightBg: "rgba(59, 130, 246, 0.08)",
    softDarkBg: "rgba(96, 165, 250, 0.12)",
    softLightBorder: "rgba(59, 130, 246, 0.16)",
    softDarkBorder: "rgba(96, 165, 250, 0.22)",
    moodZh: "开放扩展 · 沙箱隔离",
    moodEn: "Open Extension · Sandboxed Runtime",
  },
};

const AURA_ALIAS_MAP: Readonly<Record<string, PluginAuraKey>> = {
  chat: "chat",
  "core.chat": "chat",
  "core-chat": "chat",
  workspace: "workspace",
  "core.workspace": "workspace",
  "core-workspace": "workspace",
  tables: "tables",
  "core.tables": "tables",
  "core-tables": "tables",
  calendar: "calendar",
  "core.calendar": "calendar",
  "core-calendar": "calendar",
  meetings: "meetings",
  "core.meetings": "meetings",
  "core-meetings": "meetings",
  workflows: "workflows",
  "core.workflows": "workflows",
  "core-workflows": "workflows",
  bots: "bots",
  "core.bots": "bots",
  "core-bots": "bots",
  harness: "harness",
  "core.harness": "harness",
  "core.agent.harness": "harness",
  "core-harness": "harness",
};

/**
 * Resolves the ambient radial aura SVG and brand accent palette for Core modules and
 * extensions. Returns `null` for Official Language Packs (which use photographic cultural
 * postcards) and Theme Packs (which use theme-faithful matte surfaces).
 */
export function resolvePluginAura(
  input: string | PluginCoverLookup | null | undefined,
): PluginAuraMeta | null {
  if (!input) return null;
  if (typeof input === "string") {
    const key = AURA_ALIAS_MAP[input.trim().toLowerCase()];
    return key ? PLUGIN_AURAS[key] : null;
  }
  if (input.kind === "theme" || input.kind === "locale") return null;

  const candidates = [input.moduleId, input.id, input.slug];
  for (const raw of candidates) {
    if (!raw) continue;
    const key = AURA_ALIAS_MAP[raw.trim().toLowerCase()];
    if (key) return PLUGIN_AURAS[key];
  }
  return PLUGIN_AURAS.extension;
}
