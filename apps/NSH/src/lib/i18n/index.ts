/**
 * Reactive, multi-locale i18n engine for FDBase NSH Desktop.
 *
 * Architecture:
 * - Registry-driven (`SUPPORTED_LOCALES` + `CATALOGS`): adding a new language requires
 *   only adding a typed `locales/<id>.ts` catalog and one registry entry — zero UI rewrites.
 * - Reactive (`resolvedLocale` tracks both `localePreference` and NSH native `systemLocale()`),
 *   so switching language updates every view, popover, native menu, and system tray live.
 * - Safe multi-level fallback chain: `active locale -> en -> zh-CN -> raw key`.
 */
import { computed, locale as systemLocale, signal, Storage } from "nsh";
import { nativeBridge } from "../native";
import { en } from "./locales/en";
import { type MessageCatalog, type MessageKey, zhCN } from "./locales/zh-CN";
import type { LocaleId, LocaleMeta, LocalePreference, MessageParams } from "./types";

export type { LocaleId, LocaleMeta, LocalePreference, MessageCatalog, MessageKey, MessageParams };

export const PREF_LOCALE = "fdbase.pref.locale";

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = [
  {
    id: "zh-CN",
    nativeName: "简体中文",
    englishName: "Simplified Chinese",
    scriptGlyph: "简",
    specimen: "你好，世界",
    bcp47: "zh-CN",
    matchPrefixes: ["zh-hans", "zh-cn", "zh-sg", "zh"],
    searchAliases: ["chinese", "zhongwen", "jianti", "mandarin", "china", "中文", "汉语"],
  },
  {
    id: "en",
    nativeName: "English",
    englishName: "English",
    scriptGlyph: "En",
    specimen: "Hello, world",
    bcp47: "en-US",
    matchPrefixes: ["en"],
    searchAliases: ["yingwen", "yingyu", "英语", "英文", "us", "uk"],
  },
] as const;

const CATALOGS: Record<LocaleId, MessageCatalog> = {
  "zh-CN": zhCN,
  en,
};

const FALLBACK_LOCALE: LocaleId = "en";

export function isSupportedLocale(value: string | null | undefined): value is LocaleId {
  if (!value) return false;
  return Object.prototype.hasOwnProperty.call(CATALOGS, value);
}

export function isValidLocalePreference(
  value: string | null | undefined,
): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

/** Resolve any BCP 47 tag (e.g. "zh-Hans-CN", "en_US", "fr-FR") to a registered `LocaleId`. */
export function resolveLocaleFromTag(tag: string | null | undefined): LocaleId {
  const normalized = (tag ?? "").trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) return FALLBACK_LOCALE;
  for (const meta of SUPPORTED_LOCALES) {
    if (meta.id.toLowerCase() === normalized || meta.bcp47.toLowerCase() === normalized) {
      return meta.id;
    }
  }
  for (const meta of SUPPORTED_LOCALES) {
    for (const prefix of meta.matchPrefixes) {
      if (normalized === prefix || normalized.startsWith(`${prefix}-`)) {
        return meta.id;
      }
    }
  }
  return FALLBACK_LOCALE;
}

export const localePreference = signal<LocalePreference>("system");

/** The registered `LocaleId` resolved strictly from the current OS locale (ignoring manual override). */
export const systemResolvedLocale = computed<LocaleId>(() => {
  let sys = "";
  try {
    sys = systemLocale();
  } catch {
    sys = "";
  }
  return resolveLocaleFromTag(sys);
});

export const systemResolvedLocaleMeta = computed<LocaleMeta>(() => {
  const id = systemResolvedLocale();
  return SUPPORTED_LOCALES.find((m) => m.id === id) ?? SUPPORTED_LOCALES[0];
});

export const resolvedLocale = computed<LocaleId>(() => {
  const pref = localePreference();
  if (pref !== "system") return pref;
  return systemResolvedLocale();
});

export const resolvedLocaleMeta = computed<LocaleMeta>(() => {
  const id = resolvedLocale();
  return SUPPORTED_LOCALES.find((m) => m.id === id) ?? SUPPORTED_LOCALES[0];
});

export const resolvedBcp47 = computed<string>(() => resolvedLocaleMeta().bcp47);

export function setLocalePreference(next: LocalePreference, persist = true): void {
  localePreference.set(next);
  if (!persist) return;
  void Storage.setItem(PREF_LOCALE, next).catch(() => undefined);
  void nativeBridge.appStatePatch({ locale: next }).catch(() => undefined);
}

export function applyPersistedLocale(raw: string | null | undefined): void {
  if (!raw) return;
  if (isValidLocalePreference(raw)) {
    localePreference.set(raw);
    return;
  }
  // Gracefully map legacy BCP 47 strings (e.g. "en-US", "zh_CN")
  localePreference.set(resolveLocaleFromTag(raw));
}

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : `{${k}}`,
  );
}

/** Reactive translation lookup with `{param}` interpolation and multi-level fallback. */
export function t(key: MessageKey, params?: MessageParams): string {
  const active = resolvedLocale();
  const template =
    CATALOGS[active]?.[key] ??
    CATALOGS[FALLBACK_LOCALE]?.[key] ??
    CATALOGS["zh-CN"]?.[key] ??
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
