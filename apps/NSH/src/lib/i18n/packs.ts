/**
 * Open G0 declarative language-pack parser & lightweight official registry catalog
 * (`fdbase.locale.pack/v1`).
 *
 * ZERO static JSON imports from `plugins/locales/*.json`:
 * - `OFFICIAL_LOCALE_CATALOG` carries ONLY lightweight registry metadata (`downloadUrl`,
 *   `sha256`, `sizeBytes`, `entriesCount`, specimen & BCP 47 prefixes) matching
 *   `plugins/registry/entries/locales/locale-*.json`.
 * - Actual official JSON language packs (including re-installing uninstalled `zh-CN` / `en`)
 *   are downloaded over HTTPS with SHA-256 verification via `nativeBridge.localePackInstallUrl`.
 * - `DEFAULT_INSTALLED_LOCALE_PACKS` provides safe pre-hydration descriptors strictly for
 *   `zh-CN` and `en` backed by the existing TS fallback catalogs (`zhCN` / `en`); `zh-TW`, `ja`,
 *   and `ko` have ZERO message strings in the JS bundle until genuinely downloaded to disk.
 */
import { en } from "./locales/en";
import { zhCN } from "./locales/zh-CN";
import type {
  LocaleId,
  LocalePackCoverage,
  LocalePackDescriptor,
  LocalePackJson,
  OfficialLocaleCatalogEntry,
  OfficialLocaleId,
} from "./types";

export const LOCALE_PACK_SCHEMA_VERSION = "fdbase.locale.pack/v1" as const;

export const MAX_LOCALE_PACK_BYTES = 2 * 1024 * 1024;

export const DEFAULT_INSTALLED_LOCALES: readonly OfficialLocaleId[] = ["zh-CN", "en"] as const;

export const OFFICIAL_LOCALE_IDS: readonly OfficialLocaleId[] = [
  "zh-CN",
  "en",
  "zh-TW",
  "ja",
  "ko",
] as const;

/** Backward-compatible alias for the 5 official locale IDs. */
export const ALL_LOCALE_IDS: readonly OfficialLocaleId[] = OFFICIAL_LOCALE_IDS;

const CANONICAL_KEYS: readonly string[] = Object.keys(zhCN);

export const CANONICAL_MESSAGE_KEY_COUNT: number = CANONICAL_KEYS.length;

const SAFE_PLUGIN_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_LOCALE_SLUG_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Lightweight official registry catalog for the 5 official G0 language packs.
 * Mirrors `plugins/registry/entries/locales/locale-*.json` (zero bundled translation strings).
 */
export const OFFICIAL_LOCALE_CATALOG: readonly OfficialLocaleCatalogEntry[] = [
  {
    id: "zh-CN",
    schemaVersion: LOCALE_PACK_SCHEMA_VERSION,
    pluginId: "fdbase.locale.zh-cn",
    version: "1.0.0",
    nativeName: "简体中文",
    englishName: "Simplified Chinese",
    scriptGlyph: "简",
    specimen: "你好，世界",
    bcp47: "zh-CN",
    matchPrefixes: ["zh-hans", "zh-cn", "zh-sg", "zh"],
    searchAliases: ["chinese", "zhongwen", "jianti", "mandarin", "china", "中文", "汉语"],
    packPath: "plugins/locales/zh-CN.json",
    downloadUrl: "https://github.com/fdbase/fdbase/raw/main/plugins/locales/zh-CN.json",
    sha256: "abe4257a75f15cb7f01b2daeaa2553e51584b6ba06c55a69c36d4c91ad5b9fe5",
    sizeBytes: 142081,
    entriesCount: CANONICAL_MESSAGE_KEY_COUNT,
  },
  {
    id: "en",
    schemaVersion: LOCALE_PACK_SCHEMA_VERSION,
    pluginId: "fdbase.locale.en",
    version: "1.0.0",
    nativeName: "English",
    englishName: "English",
    scriptGlyph: "En",
    specimen: "Hello, world",
    bcp47: "en-US",
    matchPrefixes: ["en"],
    searchAliases: ["yingwen", "yingyu", "英语", "英文", "us", "uk"],
    packPath: "plugins/locales/en.json",
    downloadUrl: "https://github.com/fdbase/fdbase/raw/main/plugins/locales/en.json",
    sha256: "25d7903f6c53721dadd97dfe9aacc07aacee73b3ec97b359ff6036809addcea2",
    sizeBytes: 139200,
    entriesCount: CANONICAL_MESSAGE_KEY_COUNT,
  },
  {
    id: "zh-TW",
    schemaVersion: LOCALE_PACK_SCHEMA_VERSION,
    pluginId: "fdbase.locale.zh-tw",
    version: "1.0.0",
    nativeName: "繁體中文",
    englishName: "Traditional Chinese",
    scriptGlyph: "繁",
    specimen: "你好，世界",
    bcp47: "zh-TW",
    matchPrefixes: ["zh-hant", "zh-tw", "zh-hk", "zh-mo"],
    searchAliases: ["traditional chinese", "fanti", "taiwan", "hongkong", "繁体", "繁體", "中文"],
    packPath: "plugins/locales/zh-TW.json",
    downloadUrl: "https://github.com/fdbase/fdbase/raw/main/plugins/locales/zh-TW.json",
    sha256: "6a00585dde570d9c70a6a700e4450c3b69885e9a07e4f980ca4f472b257ff35b",
    sizeBytes: 143324,
    entriesCount: CANONICAL_MESSAGE_KEY_COUNT,
  },
  {
    id: "ja",
    schemaVersion: LOCALE_PACK_SCHEMA_VERSION,
    pluginId: "fdbase.locale.ja",
    version: "1.0.0",
    nativeName: "日本語",
    englishName: "Japanese",
    scriptGlyph: "あ",
    specimen: "こんにちは、世界",
    bcp47: "ja-JP",
    matchPrefixes: ["ja"],
    searchAliases: ["japanese", "nihongo", "japan", "日语", "日文", "日本语"],
    packPath: "plugins/locales/ja.json",
    downloadUrl: "https://github.com/fdbase/fdbase/raw/main/plugins/locales/ja.json",
    sha256: "55c6efbac2b1ef0b32be4583251f49b5deffe932fb0e0c017ed1f280339c941a",
    sizeBytes: 167510,
    entriesCount: CANONICAL_MESSAGE_KEY_COUNT,
  },
  {
    id: "ko",
    schemaVersion: LOCALE_PACK_SCHEMA_VERSION,
    pluginId: "fdbase.locale.ko",
    version: "1.0.0",
    nativeName: "한국어",
    englishName: "Korean",
    scriptGlyph: "한",
    specimen: "안녕하세요, 세계",
    bcp47: "ko-KR",
    matchPrefixes: ["ko"],
    searchAliases: ["korean", "hangul", "korea", "韩语", "韩文", "韩国语"],
    packPath: "plugins/locales/ko.json",
    downloadUrl: "https://github.com/fdbase/fdbase/raw/main/plugins/locales/ko.json",
    sha256: "a3484c5b353d64f7687436d55cee0bba46ac733729fd29a6fa7fb4e6f8c96857",
    sizeBytes: 154175,
    entriesCount: CANONICAL_MESSAGE_KEY_COUNT,
  },
] as const;

export const OFFICIAL_LOCALE_CATALOG_BY_ID: Readonly<
  Record<OfficialLocaleId, OfficialLocaleCatalogEntry>
> = {
  "zh-CN": OFFICIAL_LOCALE_CATALOG[0],
  en: OFFICIAL_LOCALE_CATALOG[1],
  "zh-TW": OFFICIAL_LOCALE_CATALOG[2],
  ja: OFFICIAL_LOCALE_CATALOG[3],
  ko: OFFICIAL_LOCALE_CATALOG[4],
};

export function isOfficialLocalePack(id: LocaleId): id is OfficialLocaleId {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_LOCALE_CATALOG_BY_ID, id);
}

/** Look up an official registry catalog entry by locale `id` or canonical `pluginId`. */
export function getOfficialLocaleCatalogEntry(
  idOrPluginId: string,
): OfficialLocaleCatalogEntry | undefined {
  const trimmed = idOrPluginId.trim();
  if (!trimmed) return undefined;
  if (isOfficialLocalePack(trimmed)) {
    return OFFICIAL_LOCALE_CATALOG_BY_ID[trimmed];
  }
  const norm = trimmed.toLowerCase();
  return OFFICIAL_LOCALE_CATALOG.find(
    (entry) => entry.id.toLowerCase() === norm || entry.pluginId.toLowerCase() === norm,
  );
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export interface BuildLocalePackOptions {
  readonly packPath?: string;
  readonly filePath?: string;
  readonly sizeBytes?: number;
}

export function buildPackDescriptor(
  raw: LocalePackJson,
  options: BuildLocalePackOptions = {},
): LocalePackDescriptor {
  const messages = raw.messages ?? {};
  let translated = 0;
  for (const key of CANONICAL_KEYS) {
    const val = messages[key];
    if (typeof val === "string" && val.trim().length > 0) {
      translated += 1;
    }
  }
  const total = CANONICAL_KEYS.length;
  const coveragePercent = total > 0 ? Math.round((translated / total) * 100) : 100;
  const officialEntry = isOfficialLocalePack(raw.locale)
    ? OFFICIAL_LOCALE_CATALOG_BY_ID[raw.locale]
    : undefined;
  const official = Boolean(officialEntry);
  const packPath =
    options.packPath ??
    (officialEntry ? officialEntry.packPath : (options.filePath ?? `${raw.locale}.json`));

  return {
    schemaVersion: raw.schema_version,
    id: raw.locale,
    pluginId: raw.id,
    version: raw.version,
    nativeName: raw.nativeName,
    englishName: raw.englishName,
    scriptGlyph: raw.scriptGlyph,
    specimen: raw.specimen,
    bcp47: raw.bcp47,
    matchPrefixes: raw.matchPrefixes.map((prefix) => prefix.trim().toLowerCase()),
    searchAliases: raw.searchAliases,
    packPath,
    ...(options.filePath ? { filePath: options.filePath } : {}),
    ...(officialEntry
      ? { downloadUrl: officialEntry.downloadUrl, sha256: officialEntry.sha256 }
      : {}),
    isOfficial: official,
    entriesCount: translated,
    totalKeys: total,
    coveragePercent,
    sizeBytes: options.sizeBytes ?? utf8ByteLength(JSON.stringify(raw)),
    messages,
  };
}

function readRequiredString(obj: Record<string, unknown>, field: string): string {
  const val = obj[field];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`INVALID_LOCALE_PACK: missing or empty '${field}'`);
  }
  return val.trim();
}

/**
 * Strictly validates and parses any `fdbase.locale.pack/v1` JSON string (official or third-party)
 * into a normalized `LocalePackDescriptor`. Mirrors the Rust `locale_packs.rs` schema guards.
 */
export function parseLocalePackJson(
  rawJson: string,
  options: BuildLocalePackOptions = {},
): LocalePackDescriptor {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    throw new Error("INVALID_LOCALE_PACK: empty JSON payload");
  }
  const payloadBytes = utf8ByteLength(rawJson);
  if (payloadBytes > MAX_LOCALE_PACK_BYTES) {
    throw new Error("INVALID_LOCALE_PACK: payload exceeds 2 MiB limit");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("INVALID_LOCALE_PACK: malformed JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_LOCALE_PACK: root must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== LOCALE_PACK_SCHEMA_VERSION) {
    throw new Error(
      `INVALID_LOCALE_PACK: expected schema_version '${LOCALE_PACK_SCHEMA_VERSION}'`,
    );
  }

  const id = readRequiredString(obj, "id");
  if (!SAFE_PLUGIN_ID_RE.test(id) || id.includes("..")) {
    throw new Error(`INVALID_LOCALE_PACK: invalid plugin id '${id}'`);
  }
  const locale = readRequiredString(obj, "locale");
  if (!SAFE_LOCALE_SLUG_RE.test(locale)) {
    throw new Error(`INVALID_LOCALE_PACK: invalid locale slug '${locale}'`);
  }
  const version = readRequiredString(obj, "version");
  const nativeName = readRequiredString(obj, "nativeName");
  const englishName = readRequiredString(obj, "englishName");
  const scriptGlyph = readRequiredString(obj, "scriptGlyph");
  const specimen = readRequiredString(obj, "specimen");
  const bcp47 = readRequiredString(obj, "bcp47");

  if (
    !Array.isArray(obj.matchPrefixes) ||
    obj.matchPrefixes.length === 0 ||
    !obj.matchPrefixes.every((p) => typeof p === "string" && p.trim().length > 0)
  ) {
    throw new Error("INVALID_LOCALE_PACK: 'matchPrefixes' must be a non-empty string array");
  }
  const matchPrefixes = (obj.matchPrefixes as string[]).map((p) => p.trim().toLowerCase());

  let searchAliases: string[] | undefined;
  if (obj.searchAliases !== undefined) {
    if (!Array.isArray(obj.searchAliases) || !obj.searchAliases.every((a) => typeof a === "string")) {
      throw new Error("INVALID_LOCALE_PACK: 'searchAliases' must be a string array");
    }
    searchAliases = (obj.searchAliases as string[])
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
  }

  const rawMessages = obj.messages;
  if (!rawMessages || typeof rawMessages !== "object" || Array.isArray(rawMessages)) {
    throw new Error("INVALID_LOCALE_PACK: 'messages' must be a string map");
  }
  const messages: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawMessages as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error(`INVALID_LOCALE_PACK: message value for '${key}' must be a string`);
    }
    messages[key] = value;
  }

  const normalized: LocalePackJson = {
    schema_version: LOCALE_PACK_SCHEMA_VERSION,
    id,
    locale,
    version,
    nativeName,
    englishName,
    scriptGlyph,
    specimen,
    bcp47,
    matchPrefixes,
    ...(searchAliases && searchAliases.length > 0 ? { searchAliases } : {}),
    messages,
  };

  return buildPackDescriptor(normalized, {
    ...options,
    sizeBytes: options.sizeBytes ?? payloadBytes,
  });
}

function buildPreHydrationFallbackDescriptor(
  entry: OfficialLocaleCatalogEntry,
  messages: Readonly<Record<string, string>>,
): LocalePackDescriptor {
  return buildPackDescriptor(
    {
      schema_version: entry.schemaVersion,
      id: entry.pluginId,
      locale: entry.id,
      version: entry.version,
      nativeName: entry.nativeName,
      englishName: entry.englishName,
      scriptGlyph: entry.scriptGlyph,
      specimen: entry.specimen,
      bcp47: entry.bcp47,
      matchPrefixes: entry.matchPrefixes,
      searchAliases: entry.searchAliases,
      messages,
    },
    {
      packPath: entry.packPath,
      sizeBytes: entry.sizeBytes,
    },
  );
}

/**
 * Default pre-hydration installed set (`zh-CN` + `en`) built strictly from the internal TS
 * fallback catalogs before async native disk hydration completes.
 * `zh-TW`, `ja`, and `ko` have ZERO bundled message strings until downloaded to disk.
 */
export const DEFAULT_INSTALLED_LOCALE_PACKS: readonly LocalePackDescriptor[] = [
  buildPreHydrationFallbackDescriptor(OFFICIAL_LOCALE_CATALOG_BY_ID["zh-CN"], zhCN),
  buildPreHydrationFallbackDescriptor(OFFICIAL_LOCALE_CATALOG_BY_ID.en, en),
] as const;

export function computeLocalePackCoverage(pack: LocalePackDescriptor): LocalePackCoverage {
  return {
    locale: pack.id,
    translated: pack.entriesCount,
    total: pack.totalKeys,
    percent: pack.coveragePercent,
  };
}

export function computeCatalogEntryCoverage(entry: OfficialLocaleCatalogEntry): LocalePackCoverage {
  const total = CANONICAL_MESSAGE_KEY_COUNT;
  const translated = Math.min(entry.entriesCount, total);
  const percent = total > 0 ? Math.round((translated / total) * 100) : 100;
  return {
    locale: entry.id,
    translated,
    total,
    percent,
  };
}

/** Deterministic sort: official packs in canonical order first, then community packs alphabetically. */
export function sortLocalePacks(packs: readonly LocalePackDescriptor[]): LocalePackDescriptor[] {
  const officialIndex = (id: LocaleId): number => {
    const idx = OFFICIAL_LOCALE_IDS.indexOf(id as OfficialLocaleId);
    return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
  };
  return [...packs].sort((a, b) => {
    const ai = officialIndex(a.id);
    const bi = officialIndex(b.id);
    if (ai !== bi) return ai - bi;
    return a.id.toLowerCase().localeCompare(b.id.toLowerCase());
  });
}
