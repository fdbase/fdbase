/**
 * Reactive, plugin-driven multi-locale i18n engine for FDBase NSH Desktop.
 *
 * Architecture:
 * - Equal G0 declarative language packs (`ALL_LOCALE_PACKS`, `plugins/locales/*.json`):
 *   all 5 languages (`zh-CN`, `en`, `zh-TW`, `ja`, `ko`) are freely installable and uninstallable
 *   with zero built-in privileges. The only invariant is keeping at least 1 installed locale.
 * - Reactive (`installedLocaleIds`, `installedLocales`, `resolvedLocale`): installing,
 *   uninstalling, or switching language packs updates every view live without reload.
 * - Silent multi-level fallback (`active pack -> en -> zh-CN -> raw key`) prevents raw keys
 *   from ever leaking without exposing uninstalled locales in the Language Gallery.
 */
import { computed, locale as systemLocale, signal, Storage } from "nsh";
import { nativeBridge } from "../native";
import { en } from "./locales/en";
import { type MessageCatalog, type MessageKey, zhCN } from "./locales/zh-CN";
import {
  ALL_LOCALE_IDS,
  ALL_LOCALE_PACKS,
  CANONICAL_MESSAGE_KEY_COUNT,
  DEFAULT_INSTALLED_LOCALES,
  getLocalePack,
  getLocalePackByPluginId,
  getLocalePackCoverage,
  LOCALE_PACK_BY_ID,
} from "./packs";
import type {
  LocaleId,
  LocaleMeta,
  LocalePackCoverage,
  LocalePackDescriptor,
  LocalePackJson,
  LocalePreference,
  MessageParams,
} from "./types";

export type {
  LocaleId,
  LocaleMeta,
  LocalePackCoverage,
  LocalePackDescriptor,
  LocalePackJson,
  LocalePreference,
  MessageCatalog,
  MessageKey,
  MessageParams,
};

export {
  ALL_LOCALE_IDS,
  ALL_LOCALE_PACKS,
  CANONICAL_MESSAGE_KEY_COUNT,
  DEFAULT_INSTALLED_LOCALES,
  getLocalePack,
  getLocalePackByPluginId,
  getLocalePackCoverage,
  LOCALE_PACK_BY_ID,
};

export const PREF_LOCALE = "fdbase.pref.locale";
export const PREF_INSTALLED_LOCALES = "fdbase.pref.installedLocales";

/** All registered G0 language packs (equal peers). */
export const SUPPORTED_LOCALES: readonly LocaleMeta[] = ALL_LOCALE_PACKS;

const FALLBACK_LOCALE: LocaleId = "en";

export function isSupportedLocale(value: string | null | undefined): value is LocaleId {
  if (!value) return false;
  return Object.prototype.hasOwnProperty.call(LOCALE_PACK_BY_ID, value);
}

export function isValidLocalePreference(
  value: string | null | undefined,
): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

/**
 * Resolve any BCP 47 tag (e.g. "zh-Hant-TW", "zh-Hans-CN", "en_US", "ja-JP") to a `LocaleId`.
 * Uses exact tag match first, then longest matching `matchPrefixes` entry so `"zh-hant"`
 * beats `"zh"`. Pass `allowedIds` to constrain matching strictly to installed language packs.
 */
export function resolveLocaleFromTag(
  tag: string | null | undefined,
  allowedIds?: readonly LocaleId[],
): LocaleId {
  const candidates =
    allowedIds && allowedIds.length > 0
      ? ALL_LOCALE_PACKS.filter((pack) => allowedIds.includes(pack.id))
      : ALL_LOCALE_PACKS;
  const fallback =
    candidates.find((pack) => pack.id === FALLBACK_LOCALE)?.id ??
    candidates[0]?.id ??
    FALLBACK_LOCALE;
  const normalized = (tag ?? "").trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) return fallback;

  for (const meta of candidates) {
    if (meta.id.toLowerCase() === normalized || meta.bcp47.toLowerCase() === normalized) {
      return meta.id;
    }
  }

  let bestMatch: LocaleId | null = null;
  let bestPrefixLen = -1;
  for (const meta of candidates) {
    for (const prefix of meta.matchPrefixes) {
      if (
        (normalized === prefix || normalized.startsWith(`${prefix}-`)) &&
        prefix.length > bestPrefixLen
      ) {
        bestMatch = meta.id;
        bestPrefixLen = prefix.length;
      }
    }
  }
  return bestMatch ?? fallback;
}

const _installedLocaleIds = signal<readonly LocaleId[]>([...DEFAULT_INSTALLED_LOCALES]);

/** Reactive list of currently installed language-pack locale IDs (default: `["zh-CN", "en"]`). */
export const installedLocaleIds = computed<readonly LocaleId[]>(() => _installedLocaleIds());

/** Reactive descriptors for currently installed language packs (shown in Language Gallery). */
export const installedLocales = computed<readonly LocalePackDescriptor[]>(() =>
  _installedLocaleIds().map((id) => LOCALE_PACK_BY_ID[id]),
);

export function isLocalePackInstalled(id: LocaleId): boolean {
  return _installedLocaleIds().includes(id);
}

/**
 * Whether the specified language pack can be uninstalled.
 * All 5 packs are equal — the sole safety guard is keeping at least 1 installed locale.
 */
export function canUninstallLocalePack(id: LocaleId): boolean {
  const current = _installedLocaleIds();
  return current.length > 1 && current.includes(id);
}

function persistInstalledLocales(ids: readonly LocaleId[]): void {
  void Storage.setItem(PREF_INSTALLED_LOCALES, JSON.stringify(ids)).catch(() => undefined);
}

export const localePreference = signal<LocalePreference>("system");

/** The installed `LocaleId` resolved strictly from the current OS locale (ignoring manual override). */
export const systemResolvedLocale = computed<LocaleId>(() => {
  let sys = "";
  try {
    sys = systemLocale();
  } catch {
    sys = "";
  }
  return resolveLocaleFromTag(sys, _installedLocaleIds());
});

export const systemResolvedLocaleMeta = computed<LocalePackDescriptor>(() => {
  const id = systemResolvedLocale();
  return LOCALE_PACK_BY_ID[id] ?? ALL_LOCALE_PACKS[0];
});

export const resolvedLocale = computed<LocaleId>(() => {
  const installed = _installedLocaleIds();
  const pref = localePreference();
  if (pref !== "system") {
    return installed.includes(pref) ? pref : (installed[0] ?? FALLBACK_LOCALE);
  }
  return systemResolvedLocale();
});

export const resolvedLocaleMeta = computed<LocalePackDescriptor>(() => {
  const id = resolvedLocale();
  return LOCALE_PACK_BY_ID[id] ?? ALL_LOCALE_PACKS[0];
});

export const resolvedBcp47 = computed<string>(() => resolvedLocaleMeta().bcp47);

export function setLocalePreference(next: LocalePreference, persist = true): void {
  if (next !== "system" && !_installedLocaleIds().includes(next)) {
    return;
  }
  localePreference.set(next);
  if (!persist) return;
  void Storage.setItem(PREF_LOCALE, next).catch(() => undefined);
  void nativeBridge.appStatePatch({ locale: next }).catch(() => undefined);
}

/**
 * Install a G0 language pack into the user's installed set.
 * Returns `true` if newly installed, `false` if already installed or unknown.
 */
export function installLocalePack(id: LocaleId, persist = true): boolean {
  if (!isSupportedLocale(id)) return false;
  const current = _installedLocaleIds();
  if (current.includes(id)) return false;
  const nextSet = new Set<LocaleId>([...current, id]);
  const next = ALL_LOCALE_IDS.filter((candidate) => nextSet.has(candidate));
  _installedLocaleIds.set(next);
  if (persist) {
    persistInstalledLocales(next);
  }
  return true;
}

/**
 * Uninstall any G0 language pack (including `zh-CN` or `en`).
 * Refuses only when `installedLocaleIds().length <= 1`.
 * If the active explicit locale is uninstalled, smoothly switches to the first remaining locale;
 * if `localePreference() === "system"`, `systemResolvedLocale` re-resolves within remaining packs.
 */
export function uninstallLocalePack(id: LocaleId, persist = true): boolean {
  if (!canUninstallLocalePack(id)) return false;
  const next = _installedLocaleIds().filter((existing) => existing !== id);
  _installedLocaleIds.set(next);
  if (persist) {
    persistInstalledLocales(next);
  }
  if (localePreference() === id) {
    setLocalePreference(next[0], persist);
  }
  return true;
}

/**
 * Hydrate persisted installed language-pack IDs from `Storage` (`fdbase.pref.installedLocales`).
 * Accepts a JSON string array or string array; falls back safely to `DEFAULT_INSTALLED_LOCALES`.
 */
export function applyPersistedInstalledLocales(
  raw: string | readonly string[] | null | undefined,
): void {
  let parsed: unknown = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
    }
  } else if (Array.isArray(raw)) {
    parsed = raw;
  }

  const validSet = new Set<LocaleId>();
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item === "string" && isSupportedLocale(item)) {
        validSet.add(item);
      }
    }
  }

  const next: readonly LocaleId[] =
    validSet.size > 0
      ? ALL_LOCALE_IDS.filter((id) => validSet.has(id))
      : [...DEFAULT_INSTALLED_LOCALES];

  _installedLocaleIds.set(next);

  const pref = localePreference();
  if (pref !== "system" && !next.includes(pref)) {
    localePreference.set(next[0]);
  }
}

export function applyPersistedLocale(raw: string | null | undefined): void {
  if (!raw) return;
  if (raw === "system") {
    localePreference.set("system");
    return;
  }
  const installed = _installedLocaleIds();
  if (isSupportedLocale(raw)) {
    localePreference.set(installed.includes(raw) ? raw : (installed[0] ?? FALLBACK_LOCALE));
    return;
  }
  // Gracefully map legacy BCP 47 strings (e.g. "en-US", "zh_CN") within installed locales
  localePreference.set(resolveLocaleFromTag(raw, installed));
}

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : `{${k}}`,
  );
}

/** Reactive translation lookup with `{param}` interpolation and silent `en -> zh-CN -> key` fallback. */
export function t(key: MessageKey, params?: MessageParams): string {
  const active = resolvedLocale();
  const activePack = LOCALE_PACK_BY_ID[active];
  const template =
    activePack?.messages[key] ||
    en[key] ||
    zhCN[key] ||
    key;
  return interpolate(template, params);
}

/** Locale-aware text collation for sorting titles, tables, and lists. */
export function compareLocaleText(a: string, b: string): number {
  return a.localeCompare(b, resolvedBcp47());
}

/** Locale-aware short date/time formatting. */
export function formatLocaleDate(raw: string | number | Date): string {
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleString(resolvedBcp47());
}
