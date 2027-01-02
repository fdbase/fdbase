/**
 * Open G0 declarative language-pack parser & official catalog (`fdbase.locale.pack/v1`).
 *
 * `OFFICIAL_LOCALE_PACKS` exposes catalog metadata and raw JSON payloads for the 5 official
 * FDBase packs (`plugins/locales/*.json`) so the Plugin Store can install them offline to disk
 * as real `.json` plugin files — while NEVER treating uninstalled official packs as installed.
 * Arbitrary third-party/community packs are parsed dynamically via `parseLocalePackJson()`.
 */
import enPackJson from "../../../../../plugins/locales/en.json";
import jaPackJson from "../../../../../plugins/locales/ja.json";
import koPackJson from "../../../../../plugins/locales/ko.json";
import zhCNPackJson from "../../../../../plugins/locales/zh-CN.json";
import zhTWPackJson from "../../../../../plugins/locales/zh-TW.json";
import { zhCN } from "./locales/zh-CN";
import type {
  LocaleId,
  LocalePackCoverage,
  LocalePackDescriptor,
  LocalePackJson,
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

const OFFICIAL_RAW_PACKS: Readonly<Record<OfficialLocaleId, LocalePackJson>> = {
  "zh-CN": zhCNPackJson as unknown as LocalePackJson,
  en: enPackJson as unknown as LocalePackJson,
  "zh-TW": zhTWPackJson as unknown as LocalePackJson,
  ja: jaPackJson as unknown as LocalePackJson,
  ko: koPackJson as unknown as LocalePackJson,
};

export function isOfficialLocalePack(id: LocaleId): id is OfficialLocaleId {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_RAW_PACKS, id);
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
  const official = isOfficialLocalePack(raw.locale);
  const packPath =
    options.packPath ??
    (official
      ? `plugins/locales/${raw.locale}.json`
      : (options.filePath ?? `${raw.locale}.json`));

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

export const OFFICIAL_LOCALE_PACKS: readonly LocalePackDescriptor[] = [
  buildPackDescriptor(OFFICIAL_RAW_PACKS["zh-CN"], { packPath: "plugins/locales/zh-CN.json" }),
  buildPackDescriptor(OFFICIAL_RAW_PACKS.en, { packPath: "plugins/locales/en.json" }),
  buildPackDescriptor(OFFICIAL_RAW_PACKS["zh-TW"], { packPath: "plugins/locales/zh-TW.json" }),
  buildPackDescriptor(OFFICIAL_RAW_PACKS.ja, { packPath: "plugins/locales/ja.json" }),
  buildPackDescriptor(OFFICIAL_RAW_PACKS.ko, { packPath: "plugins/locales/ko.json" }),
] as const;

export const OFFICIAL_LOCALE_PACK_BY_ID: Readonly<Record<OfficialLocaleId, LocalePackDescriptor>> = {
  "zh-CN": OFFICIAL_LOCALE_PACKS[0],
  en: OFFICIAL_LOCALE_PACKS[1],
  "zh-TW": OFFICIAL_LOCALE_PACKS[2],
  ja: OFFICIAL_LOCALE_PACKS[3],
  ko: OFFICIAL_LOCALE_PACKS[4],
};

/** Default pre-hydration installed set (`zh-CN` + `en`) before async native disk hydration completes. */
export const DEFAULT_INSTALLED_LOCALE_PACKS: readonly LocalePackDescriptor[] = [
  OFFICIAL_LOCALE_PACK_BY_ID["zh-CN"],
  OFFICIAL_LOCALE_PACK_BY_ID.en,
] as const;

/** Backward-compatible aliases pointing to the 5 official catalog descriptors. */
export const ALL_LOCALE_PACKS: readonly LocalePackDescriptor[] = OFFICIAL_LOCALE_PACKS;
export const LOCALE_PACK_BY_ID: Readonly<Record<string, LocalePackDescriptor>> =
  OFFICIAL_LOCALE_PACK_BY_ID;

export function getOfficialLocalePack(id: LocaleId): LocalePackDescriptor | undefined {
  return isOfficialLocalePack(id) ? OFFICIAL_LOCALE_PACK_BY_ID[id] : undefined;
}

/** Returns the canonical JSON payload for an official pack so it can be written to disk as a real plugin. */
export function getOfficialLocalePackRawJson(id: LocaleId): string | null {
  if (!isOfficialLocalePack(id)) return null;
  return JSON.stringify(OFFICIAL_RAW_PACKS[id], null, 2);
}

export function computeLocalePackCoverage(pack: LocalePackDescriptor): LocalePackCoverage {
  return {
    locale: pack.id,
    translated: pack.entriesCount,
    total: pack.totalKeys,
    percent: pack.coveragePercent,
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
