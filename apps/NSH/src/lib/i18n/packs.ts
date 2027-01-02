/**
 * Equal G0 declarative language-pack registry (`fdbase.locale.pack/v1`).
 *
 * Every supported language (`zh-CN`, `en`, `zh-TW`, `ja`, `ko`) is represented uniformly as a
 * declarative JSON pack under `plugins/locales/<locale>.json` with zero built-in privileges.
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
} from "./types";

export const DEFAULT_INSTALLED_LOCALES: readonly LocaleId[] = ["zh-CN", "en"] as const;

export const ALL_LOCALE_IDS: readonly LocaleId[] = ["zh-CN", "en", "zh-TW", "ja", "ko"] as const;

const CANONICAL_KEYS: readonly string[] = Object.keys(zhCN);

export const CANONICAL_MESSAGE_KEY_COUNT: number = CANONICAL_KEYS.length;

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

function buildPackDescriptor(raw: LocalePackJson, packPath: string): LocalePackDescriptor {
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
    matchPrefixes: raw.matchPrefixes,
    searchAliases: raw.searchAliases,
    packPath,
    entriesCount: translated,
    totalKeys: total,
    coveragePercent,
    sizeBytes: utf8ByteLength(JSON.stringify(raw)),
    messages,
  };
}

export const ALL_LOCALE_PACKS: readonly LocalePackDescriptor[] = [
  buildPackDescriptor(zhCNPackJson as unknown as LocalePackJson, "plugins/locales/zh-CN.json"),
  buildPackDescriptor(enPackJson as unknown as LocalePackJson, "plugins/locales/en.json"),
  buildPackDescriptor(zhTWPackJson as unknown as LocalePackJson, "plugins/locales/zh-TW.json"),
  buildPackDescriptor(jaPackJson as unknown as LocalePackJson, "plugins/locales/ja.json"),
  buildPackDescriptor(koPackJson as unknown as LocalePackJson, "plugins/locales/ko.json"),
] as const;

export const LOCALE_PACK_BY_ID: Readonly<Record<LocaleId, LocalePackDescriptor>> = {
  "zh-CN": ALL_LOCALE_PACKS[0],
  en: ALL_LOCALE_PACKS[1],
  "zh-TW": ALL_LOCALE_PACKS[2],
  ja: ALL_LOCALE_PACKS[3],
  ko: ALL_LOCALE_PACKS[4],
};

export function getLocalePack(id: LocaleId): LocalePackDescriptor {
  return LOCALE_PACK_BY_ID[id];
}

export function getLocalePackByPluginId(pluginId: string): LocalePackDescriptor | undefined {
  const norm = pluginId.trim().toLowerCase();
  return ALL_LOCALE_PACKS.find(
    (pack) => pack.pluginId.toLowerCase() === norm || pack.id.toLowerCase() === norm,
  );
}

export function getLocalePackCoverage(id: LocaleId): LocalePackCoverage {
  const pack = LOCALE_PACK_BY_ID[id];
  return {
    locale: pack.id,
    translated: pack.entriesCount,
    total: pack.totalKeys,
    percent: pack.coveragePercent,
  };
}
