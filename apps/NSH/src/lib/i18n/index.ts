/**
 * Reactive, open, disk-backed multi-locale i18n engine for FDBase NSH Desktop.
 *
 * Architecture:
 * - Truly open `LocaleId = string`: any official (`OFFICIAL_LOCALE_PACKS`) OR third-party/community
 *   `fdbase.locale.pack/v1` JSON file installed under `<data_dir>/plugins/locales/` works dynamically
 *   with zero hardcoded language lists and zero built-in privileges.
 * - Disk-backed lifecycle via `nativeBridge`: `hydrateLocalePacksFromDisk()`,
 *   `reloadLocalePacksFromDisk()`, `installLocalePack()`, `installLocalePackFromJson()`,
 *   `installLocalePackFromFile()`, and `uninstallLocalePack()` read/write/delete real `.json` files.
 * - Safe pre-hydration default (`zh-CN` + `en`) ensures first-frame rendering and headless tests
 *   without native disk work cleanly; async native hydration replaces it with real disk truth.
 * - Silent multi-level fallback (`active installed pack -> internal en -> internal zh-CN -> raw key`)
 *   prevents raw keys from ever leaking even for partial community translations.
 */
import { computed, locale as systemLocale, signal, Storage } from "nsh";
import { nativeBridge, NativeBridgeUnavailableError } from "../native";
import { en } from "./locales/en";
import { type MessageCatalog, type MessageKey, zhCN } from "./locales/zh-CN";
import {
  ALL_LOCALE_IDS,
  ALL_LOCALE_PACKS,
  CANONICAL_MESSAGE_KEY_COUNT,
  computeLocalePackCoverage,
  DEFAULT_INSTALLED_LOCALE_PACKS,
  DEFAULT_INSTALLED_LOCALES,
  getOfficialLocalePack,
  getOfficialLocalePackRawJson,
  isOfficialLocalePack,
  LOCALE_PACK_BY_ID,
  LOCALE_PACK_SCHEMA_VERSION,
  OFFICIAL_LOCALE_IDS,
  OFFICIAL_LOCALE_PACK_BY_ID,
  OFFICIAL_LOCALE_PACKS,
  parseLocalePackJson,
  sortLocalePacks,
} from "./packs";
import type {
  LocaleId,
  LocaleMeta,
  LocalePackCoverage,
  LocalePackDescriptor,
  LocalePackJson,
  LocalePreference,
  MessageParams,
  OfficialLocaleId,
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
  OfficialLocaleId,
};

export {
  ALL_LOCALE_IDS,
  ALL_LOCALE_PACKS,
  CANONICAL_MESSAGE_KEY_COUNT,
  computeLocalePackCoverage,
  DEFAULT_INSTALLED_LOCALE_PACKS,
  DEFAULT_INSTALLED_LOCALES,
  getOfficialLocalePack,
  getOfficialLocalePackRawJson,
  isOfficialLocalePack,
  LOCALE_PACK_BY_ID,
  LOCALE_PACK_SCHEMA_VERSION,
  OFFICIAL_LOCALE_IDS,
  OFFICIAL_LOCALE_PACK_BY_ID,
  OFFICIAL_LOCALE_PACKS,
  parseLocalePackJson,
  sortLocalePacks,
};

export const PREF_LOCALE = "fdbase.pref.locale";

/** Catalog of the 5 official G0 language packs (equal peers to community disk packs). */
export const SUPPORTED_LOCALES: readonly LocaleMeta[] = OFFICIAL_LOCALE_PACKS;

const FALLBACK_LOCALE: OfficialLocaleId = "en";

const _installedLocalePacks = signal<readonly LocalePackDescriptor[]>([
  ...DEFAULT_INSTALLED_LOCALE_PACKS,
]);
const _installedLocalePacksDir = signal<string | null>(null);
let _hydratedFromDisk = false;

/** Reactive list of all currently installed language packs on disk (official + community). */
export const installedLocalePacks = computed<readonly LocalePackDescriptor[]>(() =>
  _installedLocalePacks(),
);

/** Reactive descriptors for currently installed language packs (rendered in Language Gallery). */
export const installedLocales = installedLocalePacks;

/** Reactive list of currently installed language-pack locale IDs. */
export const installedLocaleIds = computed<readonly LocaleId[]>(() =>
  _installedLocalePacks().map((pack) => pack.id),
);

/** Reactive on-disk `<data_dir>/plugins/locales/` directory path reported by native hydration. */
export const installedLocalePacksDir = computed<string | null>(() => _installedLocalePacksDir());

/** Returns the real on-disk `<data_dir>/plugins/locales/` directory path once hydrated, or `null`. */
export function getInstalledLocalePacksDir(): string | null {
  return _installedLocalePacksDir();
}

export function getInstalledLocalePack(id: LocaleId): LocalePackDescriptor | undefined {
  return _installedLocalePacks().find((pack) => pack.id === id);
}

/** Look up a language pack descriptor across installed disk packs first, then official catalog. */
export function getLocalePack(id: LocaleId): LocalePackDescriptor | undefined {
  return getInstalledLocalePack(id) ?? getOfficialLocalePack(id);
}

/** Look up a language pack by `pluginId` or locale `id` across installed packs then official catalog. */
export function getLocalePackByPluginId(pluginId: string): LocalePackDescriptor | undefined {
  const norm = pluginId.trim().toLowerCase();
  if (!norm) return undefined;
  const installedHit = _installedLocalePacks().find(
    (pack) => pack.pluginId.toLowerCase() === norm || pack.id.toLowerCase() === norm,
  );
  if (installedHit) return installedHit;
  return OFFICIAL_LOCALE_PACKS.find(
    (pack) => pack.pluginId.toLowerCase() === norm || pack.id.toLowerCase() === norm,
  );
}

/** Compute translation coverage for any official or third-party language pack. */
export function getLocalePackCoverage(id: LocaleId): LocalePackCoverage {
  const pack = getLocalePack(id);
  if (pack) {
    return computeLocalePackCoverage(pack);
  }
  return {
    locale: id,
    translated: 0,
    total: CANONICAL_MESSAGE_KEY_COUNT,
    percent: 0,
  };
}

export function isLocalePackInstalled(id: LocaleId): boolean {
  return _installedLocalePacks().some((pack) => pack.id === id);
}

export function isSupportedLocale(value: string | null | undefined): value is LocaleId {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return isLocalePackInstalled(trimmed) || isOfficialLocalePack(trimmed);
}

export function isValidLocalePreference(
  value: string | null | undefined,
): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

/**
 * Whether the specified language pack can be uninstalled.
 * All official and community packs are equal — the sole safety guard is keeping at least 1 pack.
 */
export function canUninstallLocalePack(id: LocaleId): boolean {
  const current = _installedLocalePacks();
  if (current.length <= 1) return false;
  const norm = id.trim().toLowerCase();
  return current.some(
    (pack) => pack.id === id || pack.pluginId.toLowerCase() === norm,
  );
}

function getAllKnownLocalePacks(): readonly LocalePackDescriptor[] {
  const installed = _installedLocalePacks();
  const seen = new Set<string>(installed.map((pack) => pack.id));
  const merged: LocalePackDescriptor[] = [...installed];
  for (const official of OFFICIAL_LOCALE_PACKS) {
    if (!seen.has(official.id)) {
      seen.add(official.id);
      merged.push(official);
    }
  }
  return merged;
}

/**
 * Resolve any BCP 47 tag (e.g. "zh-Hant-TW", "en_US", "ja-JP", "fr-CA") to a `LocaleId`.
 * Searches installed packs (including third-party packs) and official catalog.
 * Pass `allowedIds` to constrain matching strictly to installed language packs.
 */
export function resolveLocaleFromTag(
  tag: string | null | undefined,
  allowedIds?: readonly LocaleId[],
): LocaleId {
  const pool = getAllKnownLocalePacks();
  const candidates =
    allowedIds && allowedIds.length > 0
      ? pool.filter((pack) => allowedIds.includes(pack.id))
      : pool;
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
    for (const rawPrefix of meta.matchPrefixes) {
      const prefix = rawPrefix.toLowerCase();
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

export const localePreference = signal<LocalePreference>("system");

/** The installed `LocaleId` resolved strictly from the current OS locale (ignoring manual override). */
export const systemResolvedLocale = computed<LocaleId>(() => {
  let sys = "";
  try {
    sys = systemLocale();
  } catch {
    sys = "";
  }
  return resolveLocaleFromTag(sys, installedLocaleIds());
});

export const systemResolvedLocaleMeta = computed<LocalePackDescriptor>(() => {
  const id = systemResolvedLocale();
  return getInstalledLocalePack(id) ?? _installedLocalePacks()[0] ?? OFFICIAL_LOCALE_PACKS[0];
});

export const resolvedLocale = computed<LocaleId>(() => {
  const installed = installedLocaleIds();
  const pref = localePreference();
  if (pref !== "system") {
    return installed.includes(pref) ? pref : (installed[0] ?? FALLBACK_LOCALE);
  }
  return systemResolvedLocale();
});

export const resolvedLocaleMeta = computed<LocalePackDescriptor>(() => {
  const id = resolvedLocale();
  return getInstalledLocalePack(id) ?? _installedLocalePacks()[0] ?? OFFICIAL_LOCALE_PACKS[0];
});

export const resolvedBcp47 = computed<string>(() => resolvedLocaleMeta().bcp47);

export function setLocalePreference(next: LocalePreference, persist = true): void {
  if (next !== "system" && !isLocalePackInstalled(next)) {
    return;
  }
  localePreference.set(next);
  if (!persist) return;
  void Storage.setItem(PREF_LOCALE, next).catch(() => undefined);
  void nativeBridge.appStatePatch({ locale: next }).catch(() => undefined);
}

function reconcileLocalePreference(
  nextPacks: readonly LocalePackDescriptor[],
  persist: boolean,
): void {
  const pref = localePreference();
  if (pref !== "system" && !nextPacks.some((pack) => pack.id === pref)) {
    const fallback = nextPacks[0]?.id ?? FALLBACK_LOCALE;
    setLocalePreference(fallback, persist);
  }
}

function upsertInstalledLocalePack(descriptor: LocalePackDescriptor): void {
  const current = _installedLocalePacks().filter((pack) => pack.id !== descriptor.id);
  _installedLocalePacks.set(sortLocalePacks([...current, descriptor]));
}

async function syncLocalePacksFromDisk(): Promise<readonly LocalePackDescriptor[]> {
  let response;
  try {
    response = await nativeBridge.localePacksList();
  } catch (err) {
    if (err instanceof NativeBridgeUnavailableError) {
      return _installedLocalePacks();
    }
    throw err;
  }

  _hydratedFromDisk = true;
  _installedLocalePacksDir.set(response.dir ? response.dir : null);

  const parsed: LocalePackDescriptor[] = [];
  const seenIds = new Set<string>();
  for (const file of response.packs ?? []) {
    try {
      const descriptor = parseLocalePackJson(file.rawJson, {
        filePath: file.filePath,
        sizeBytes: file.sizeBytes,
      });
      if (!seenIds.has(descriptor.id)) {
        seenIds.add(descriptor.id);
        parsed.push(descriptor);
      }
    } catch {
      // Skip malformed individual disk packs rather than failing hydration of valid packs
    }
  }

  if (parsed.length > 0) {
    const sorted = sortLocalePacks(parsed);
    _installedLocalePacks.set(sorted);
    reconcileLocalePreference(sorted, false);
  }

  return _installedLocalePacks();
}

async function ensureHydratedFromDisk(): Promise<void> {
  if (_hydratedFromDisk) return;
  try {
    await syncLocalePacksFromDisk();
  } catch {
    // Allow explicit install/uninstall call to surface any real disk error
  }
}

/**
 * Hydrate installed language packs from `<data_dir>/plugins/locales/*.json` via `nativeBridge`.
 * Replaces pre-hydration defaults with the real disk truth (official AND third-party packs).
 */
export async function hydrateLocalePacksFromDisk(): Promise<readonly LocalePackDescriptor[]> {
  return syncLocalePacksFromDisk();
}

/** Re-scan `<data_dir>/plugins/locales/*.json` from disk (e.g. Plugin Store Hot Reload). */
export async function reloadLocalePacksFromDisk(): Promise<readonly LocalePackDescriptor[]> {
  return syncLocalePacksFromDisk();
}

/**
 * Validate and install any `fdbase.locale.pack/v1` JSON string to `<data_dir>/plugins/locales/`
 * via `nativeBridge.localePackInstallJson`, then register it live in `installedLocalePacks`.
 */
export async function installLocalePackFromJson(rawJson: string): Promise<LocalePackDescriptor> {
  parseLocalePackJson(rawJson);
  await ensureHydratedFromDisk();
  const installed = await nativeBridge.localePackInstallJson(rawJson);
  const descriptor = parseLocalePackJson(installed.rawJson, {
    filePath: installed.filePath,
    sizeBytes: installed.sizeBytes,
  });
  upsertInstalledLocalePack(descriptor);
  return descriptor;
}

/**
 * Install any user-selected local `.json` language pack file into `<data_dir>/plugins/locales/`
 * via `nativeBridge.localePackInstallFile`, then register it live in `installedLocalePacks`.
 */
export async function installLocalePackFromFile(filePath: string): Promise<LocalePackDescriptor> {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error("INVALID_LOCALE_PACK_PATH: file path cannot be empty");
  }
  await ensureHydratedFromDisk();
  const installed = await nativeBridge.localePackInstallFile(trimmed);
  const descriptor = parseLocalePackJson(installed.rawJson, {
    filePath: installed.filePath,
    sizeBytes: installed.sizeBytes,
  });
  upsertInstalledLocalePack(descriptor);
  return descriptor;
}

/**
 * Install a language pack to disk.
 * Accepts either:
 * - An official locale ID or plugin ID (`"zh-CN"`, `"en"`, `"zh-TW"`, `"ja"`, `"ko"`, `"fdbase.locale.ja"`),
 *   serializing its official JSON pack and writing it to `<data_dir>/plugins/locales/<locale>.json`; or
 * - A raw `fdbase.locale.pack/v1` JSON string for any third-party/community language pack.
 */
export async function installLocalePack(idOrRawJson: string): Promise<LocalePackDescriptor> {
  const trimmed = idOrRawJson.trim();
  if (!trimmed) {
    throw new Error("INVALID_LOCALE_PACK: empty locale ID or JSON payload");
  }
  if (trimmed.startsWith("{")) {
    return installLocalePackFromJson(trimmed);
  }

  let officialId: OfficialLocaleId | undefined;
  if (isOfficialLocalePack(trimmed)) {
    officialId = trimmed;
  } else {
    const match = OFFICIAL_LOCALE_PACKS.find(
      (pack) =>
        pack.pluginId.toLowerCase() === trimmed.toLowerCase() ||
        pack.id.toLowerCase() === trimmed.toLowerCase(),
    );
    if (match && isOfficialLocalePack(match.id)) {
      officialId = match.id;
    }
  }
  if (!officialId) {
    throw new Error(`UNKNOWN_LOCALE_PACK: '${trimmed}' is not an official locale ID or JSON pack`);
  }

  const rawJson = getOfficialLocalePackRawJson(officialId);
  if (!rawJson) {
    throw new Error(`UNKNOWN_LOCALE_PACK: missing official pack payload for '${officialId}'`);
  }
  return installLocalePackFromJson(rawJson);
}

/**
 * Uninstall any installed language pack (official or community) by deleting its `.json` file
 * from `<data_dir>/plugins/locales/` via `nativeBridge.localePackUninstall`.
 * Refuses when `installedLocalePacks().length <= 1` (`lastLocaleGuard`), and smoothly falls back
 * `localePreference` / `resolvedLocale` if the active locale was uninstalled.
 */
export async function uninstallLocalePack(id: LocaleId, persist = true): Promise<boolean> {
  await ensureHydratedFromDisk();
  const current = _installedLocalePacks();
  if (current.length <= 1) return false;
  const norm = id.trim().toLowerCase();
  const target = current.find(
    (pack) => pack.id === id || pack.pluginId.toLowerCase() === norm,
  );
  if (!target) return false;

  const result = await nativeBridge.localePackUninstall(target.id);
  const removedId = result.removedLocale || target.id;
  const next = _installedLocalePacks().filter((pack) => pack.id !== removedId);
  if (next.length === 0) return false;
  _installedLocalePacks.set(next);
  reconcileLocalePreference(next, persist);
  return true;
}

/** Reset in-memory locale-pack state to pre-hydration defaults (`zh-CN` + `en`) in unit tests. */
export function resetLocalePacksForTest(): void {
  _hydratedFromDisk = false;
  _installedLocalePacksDir.set(null);
  _installedLocalePacks.set([...DEFAULT_INSTALLED_LOCALE_PACKS]);
  localePreference.set("system");
}

export function applyPersistedLocale(raw: string | null | undefined): void {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return;
  if (trimmed === "system") {
    localePreference.set("system");
    return;
  }
  const installed = installedLocaleIds();
  if (installed.includes(trimmed)) {
    localePreference.set(trimmed);
    return;
  }
  // Gracefully map legacy BCP 47 strings (e.g. "en-US", "zh_CN", "fr-FR") within installed locales
  localePreference.set(resolveLocaleFromTag(trimmed, installed));
}

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : `{${k}}`,
  );
}

/** Reactive translation lookup with `{param}` interpolation and silent `active pack -> en -> zh-CN -> key` fallback. */
export function t(key: MessageKey, params?: MessageParams): string {
  const activePack = resolvedLocaleMeta();
  const activeVal = activePack?.messages[key];
  const template =
    (typeof activeVal === "string" && activeVal.trim().length > 0 ? activeVal : undefined) ||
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
