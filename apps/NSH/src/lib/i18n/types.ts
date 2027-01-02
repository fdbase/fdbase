/**
 * Extensible multi-locale types for FDBase Desktop.
 * All 5 supported locales (`zh-CN`, `en`, `zh-TW`, `ja`, `ko`) are equal G0 declarative
 * language-pack plugins (`plugins/locales/<locale>.json`, schema `fdbase.locale.pack/v1`).
 */
export type LocaleId = "zh-CN" | "en" | "zh-TW" | "ja" | "ko";

export type LocalePreference = "system" | LocaleId;

export type MessageParams = Record<string, string | number>;

export interface LocaleMeta {
  readonly id: LocaleId;
  /** Canonical G0 plugin ID (e.g. "fdbase.locale.zh-cn", "fdbase.locale.ja"). */
  readonly pluginId: string;
  /** SemVer of the declarative language pack (e.g. "1.0.0"). */
  readonly version: string;
  /** Displayed in the language itself so users can always recognize it (e.g. "简体中文", "English"). */
  readonly nativeName: string;
  /** English display name used for search filtering and secondary disambiguation. */
  readonly englishName: string;
  /** Compact script specimen rendered as the visual badge in the Language Gallery (e.g. "简", "En", "繁", "あ", "한"). */
  readonly scriptGlyph: string;
  /** Short localized editorial greeting shown on the exhibition card (e.g. "你好，世界", "Hello, world"). */
  readonly specimen: string;
  /** Canonical BCP 47 tag passed to `Intl` formatters and `localeCompare`. */
  readonly bcp47: string;
  /** Lowercased BCP 47 prefixes matched in priority order when `preference === "system"`. */
  readonly matchPrefixes: readonly string[];
  /** Extra search aliases (pinyin, script names, common region tags) for instant gallery filtering. */
  readonly searchAliases?: readonly string[];
}

/** Raw G0 declarative language-pack JSON shape (`plugins/locales/<locale>.json`). */
export interface LocalePackJson {
  readonly schema_version: "fdbase.locale.pack/v1";
  readonly id: string;
  readonly locale: LocaleId;
  readonly version: string;
  readonly nativeName: string;
  readonly englishName: string;
  readonly scriptGlyph: string;
  readonly specimen: string;
  readonly bcp47: string;
  readonly matchPrefixes: readonly string[];
  readonly searchAliases?: readonly string[];
  readonly messages: Readonly<Record<string, string>>;
}

/** Normalized descriptor for a declarative G0 language-pack plugin exposed to i18n & Plugin Store. */
export interface LocalePackDescriptor extends LocaleMeta {
  readonly schemaVersion: "fdbase.locale.pack/v1";
  /** Monorepo relative path to the canonical declarative JSON pack. */
  readonly packPath: string;
  /** Number of non-empty translated strings matching canonical keys. */
  readonly entriesCount: number;
  /** Total canonical key count used as the denominator for coverage. */
  readonly totalKeys: number;
  /** Integer translation coverage percentage (0–100). */
  readonly coveragePercent: number;
  /** Approximate UTF-8 payload size of the declarative pack in bytes. */
  readonly sizeBytes: number;
  /** Message dictionary loaded from the declarative pack. */
  readonly messages: Readonly<Record<string, string>>;
}

export interface LocalePackCoverage {
  readonly locale: LocaleId;
  readonly translated: number;
  readonly total: number;
  readonly percent: number;
}
