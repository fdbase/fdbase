/**
 * Three-layer Web theme persistence & DOM cascade helpers:
 *   Layer 1: Base color scheme (`data-theme`: unset/system | 'light' | 'dark')
 *   Layer 2: Active Theme Pack plugin (`data-theme-pack`: 'tone-paper-light' | 'tone-obsidian-dark' | 'tone-slate-pro')
 *   Layer 3: Accent Color setting (`data-accent`: 'default' | 'monochrome' | 'cobalt' | 'indigo' | 'emerald' | 'terracotta' | 'rose')
 *
 * Zero raw hex colors live here — every color token is declared exclusively in
 * `apps/web/src/styles/theme.css`.
 */

export type ThemePreference = 'system' | 'light' | 'dark';

export type ThemePackId =
  | 'tone-paper-light'
  | 'tone-obsidian-dark'
  | 'tone-slate-pro';

export type AccentColorId =
  | 'default'
  | 'monochrome'
  | 'cobalt'
  | 'indigo'
  | 'emerald'
  | 'terracotta'
  | 'rose';

export const THEME_STORAGE_KEY = 'fdbase_theme';
export const THEME_PACK_STORAGE_KEY = 'fdbase_theme_pack';
export const ACCENT_COLOR_STORAGE_KEY = 'fdbase_accent_color';

export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';
export const DEFAULT_THEME_PACK: ThemePackId = 'tone-paper-light';
export const DEFAULT_ACCENT_COLOR: AccentColorId = 'default';

export interface ThemePackOption {
  readonly value: ThemePackId;
  readonly pluginPackId: string;
  readonly label: string;
  readonly badge: string;
  readonly summary: string;
}

export const THEME_PACK_OPTIONS: readonly ThemePackOption[] = [
  {
    value: 'tone-paper-light',
    pluginPackId: 'fdbase.theme.tone-paper-light',
    label: 'Tone Paper Light',
    badge: '默认 · 极简纸白',
    summary: '高清晰纸白画布与中性墨阶，深色下自动适配 Obsidian 暗阶',
  },
  {
    value: 'tone-obsidian-dark',
    pluginPackId: 'fdbase.theme.tone-obsidian-dark',
    label: 'Tone Obsidian Dark',
    badge: '低眩光曜石黑',
    summary: '双阶曜石黑画布与克制冷灰表面，专注长时沉浸阅读',
  },
  {
    value: 'tone-slate-pro',
    pluginPackId: 'fdbase.theme.tone-slate-pro',
    label: 'Tone Slate Pro',
    badge: '企业石板蓝灰',
    summary: '冷调石板灰画布与校准石板蓝默认强调色，兼顾明暗自适应',
  },
];

export interface AccentColorOption {
  readonly value: AccentColorId;
  readonly label: string;
  readonly shortLabel: string;
  readonly ariaLabel: string;
}

export const ACCENT_COLOR_OPTIONS: readonly AccentColorOption[] = [
  { value: 'default', label: '跟随主题默认', shortLabel: '主题默认', ariaLabel: '跟随主题默认主题色' },
  { value: 'monochrome', label: '极简墨黑', shortLabel: '墨黑', ariaLabel: '极简墨黑主题色' },
  { value: 'cobalt', label: '钴蓝', shortLabel: '钴蓝', ariaLabel: '钴蓝主题色' },
  { value: 'indigo', label: '靛蓝', shortLabel: '靛蓝', ariaLabel: '靛蓝主题色' },
  { value: 'emerald', label: '翡翠绿', shortLabel: '翡翠绿', ariaLabel: '翡翠绿主题色' },
  { value: 'terracotta', label: '陶土橙', shortLabel: '陶土橙', ariaLabel: '陶土橙主题色' },
  { value: 'rose', label: '玫瑰红', shortLabel: '玫瑰红', ariaLabel: '玫瑰红主题色' },
];

const VALID_THEME_PREFERENCES = new Set<string>(['system', 'light', 'dark']);
const VALID_THEME_PACKS = new Set<string>([
  'tone-paper-light',
  'tone-obsidian-dark',
  'tone-slate-pro',
]);
const VALID_ACCENT_COLORS = new Set<string>([
  'default',
  'monochrome',
  'cobalt',
  'indigo',
  'emerald',
  'terracotta',
  'rose',
]);

function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : null;
  } catch {
    return null;
  }
}

function getDefaultDocument(): Document | null {
  return typeof document !== 'undefined' ? document : null;
}

export function sanitizeThemePreference(raw: unknown): ThemePreference {
  if (typeof raw !== 'string') return DEFAULT_THEME_PREFERENCE;
  const normalized = raw.trim().toLowerCase();
  return VALID_THEME_PREFERENCES.has(normalized)
    ? (normalized as ThemePreference)
    : DEFAULT_THEME_PREFERENCE;
}

export function sanitizeThemePack(raw: unknown): ThemePackId {
  if (typeof raw !== 'string') return DEFAULT_THEME_PACK;
  const normalized = raw.trim().toLowerCase();
  const candidate = normalized.startsWith('fdbase.theme.')
    ? normalized.slice('fdbase.theme.'.length)
    : normalized;
  return VALID_THEME_PACKS.has(candidate)
    ? (candidate as ThemePackId)
    : DEFAULT_THEME_PACK;
}

export function sanitizeAccentColor(raw: unknown): AccentColorId {
  if (typeof raw !== 'string') return DEFAULT_ACCENT_COLOR;
  const normalized = raw.trim().toLowerCase();
  return VALID_ACCENT_COLORS.has(normalized)
    ? (normalized as AccentColorId)
    : DEFAULT_ACCENT_COLOR;
}

function readStored<T extends string>(
  key: string,
  sanitize: (raw: unknown) => T,
  fallback: T,
  storage: Pick<Storage, 'getItem'> | null,
): T {
  if (!storage) return fallback;
  try {
    return sanitize(storage.getItem(key));
  } catch {
    return fallback;
  }
}

function writeStored<T extends string>(
  key: string,
  value: T,
  sanitize: (raw: unknown) => T,
  storage: Pick<Storage, 'setItem'> | null,
): T {
  const sanitized = sanitize(value);
  if (!storage) return sanitized;
  try {
    storage.setItem(key, sanitized);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  return sanitized;
}

export const readStoredTheme = (
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): ThemePreference =>
  readStored(THEME_STORAGE_KEY, sanitizeThemePreference, DEFAULT_THEME_PREFERENCE, storage);

export const writeStoredTheme = (
  theme: ThemePreference,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): ThemePreference =>
  writeStored(THEME_STORAGE_KEY, theme, sanitizeThemePreference, storage);

export const readStoredThemePack = (
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): ThemePackId =>
  readStored(THEME_PACK_STORAGE_KEY, sanitizeThemePack, DEFAULT_THEME_PACK, storage);

export const writeStoredThemePack = (
  pack: ThemePackId,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): ThemePackId =>
  writeStored(THEME_PACK_STORAGE_KEY, pack, sanitizeThemePack, storage);

export const readStoredAccentColor = (
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): AccentColorId =>
  readStored(ACCENT_COLOR_STORAGE_KEY, sanitizeAccentColor, DEFAULT_ACCENT_COLOR, storage);

export const writeStoredAccentColor = (
  accent: AccentColorId,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): AccentColorId =>
  writeStored(ACCENT_COLOR_STORAGE_KEY, accent, sanitizeAccentColor, storage);

export function applyThemeToDocument(
  theme: ThemePreference,
  doc: Document | null = getDefaultDocument(),
): ThemePreference {
  const sanitized = sanitizeThemePreference(theme);
  const root = doc?.documentElement;
  if (!root?.dataset) return sanitized;
  if (sanitized === 'system') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = sanitized;
  }
  return sanitized;
}

export function applyThemePackToDocument(
  pack: ThemePackId,
  doc: Document | null = getDefaultDocument(),
): ThemePackId {
  const sanitized = sanitizeThemePack(pack);
  const root = doc?.documentElement;
  if (root?.dataset) root.dataset.themePack = sanitized;
  return sanitized;
}

export function applyAccentColorToDocument(
  accent: AccentColorId,
  doc: Document | null = getDefaultDocument(),
): AccentColorId {
  const sanitized = sanitizeAccentColor(accent);
  const root = doc?.documentElement;
  if (root?.dataset) root.dataset.accent = sanitized;
  return sanitized;
}

/** Restores all three theme layers on early boot to avoid flash of unstyled tokens. */
export function restoreAppTheme(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): {
  theme: ThemePreference;
  themePack: ThemePackId;
  accentColor: AccentColorId;
} {
  return {
    theme: applyThemeToDocument(readStoredTheme(storage), doc),
    themePack: applyThemePackToDocument(readStoredThemePack(storage), doc),
    accentColor: applyAccentColorToDocument(readStoredAccentColor(storage), doc),
  };
}
