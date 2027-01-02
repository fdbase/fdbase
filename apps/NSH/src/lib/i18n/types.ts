/**
 * Open, plugin-driven multi-locale types for FDBase Desktop.
 *
 * `LocaleId` is intentionally open (`string`) so any official OR third-party/community
 * G0 declarative language pack (`fdbase.locale.pack/v1` JSON under `<data_dir>/plugins/locales/`)
 * works dynamically with zero hardcoded language-list changes.
 */
export type OfficialLocaleId = "zh-CN" | "en" | "zh-TW" | "ja" | "ko";

export type LocaleId = string;

export type LocalePreference = "system" | LocaleId;

export type MessageParams = Record<string, string | number>;

export interface LocaleMeta {
  readonly id: LocaleId;
  /** Canonical G0 plugin ID (e.g. "fdbase.locale.zh-cn", "community.locale.fr"). */
  readonly pluginId: string;
  /** SemVer of the declarative language pack (e.g. "1.0.0"). */
  readonly version: string;
  /** Displayed in the language itself so users can always recognize it (e.g. "简体中文", "Français"). */
  readonly nativeName: string;
  /** English display name used for search filtering and secondary disambiguation. */
  readonly englishName: string;
  /** Compact script specimen rendered as the visual badge in the Language Gallery (e.g. "简", "En", "Fr"). */
  readonly scriptGlyph: string;
  /** Short localized editorial greeting shown on the exhibition card (e.g. "你好，世界", "Bonjour le monde"). */
  readonly specimen: string;
  /** Canonical BCP 47 tag passed to `Intl` formatters and `localeCompare`. */
  readonly bcp47: string;
  /** Lowercased BCP 47 prefixes matched in priority order when `preference === "system"`. */
  readonly matchPrefixes: readonly string[];
  /** Extra search aliases (pinyin, script names, common region tags) for instant gallery filtering. */
  readonly searchAliases?: readonly string[];
}

/** Raw G0 declarative language-pack JSON shape (`plugins/locales/<locale>.json` or community pack). */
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

/**
 * Lightweight official registry metadata for a G0 declarative language pack.
 * Contains ZERO translation message dictionaries — actual JSON packs are downloaded
 * on demand over HTTPS with SHA-256 verification via `nativeBridge.localePackInstallUrl`.
 */
export interface OfficialLocaleCatalogEntry extends LocaleMeta {
  readonly id: OfficialLocaleId;
  readonly schemaVersion: "fdbase.locale.pack/v1";
  /** Canonical repository relative path (e.g. "plugins/locales/ja.json"). */
  readonly packPath: string;
  /** Verified HTTPS artifact URL matching `plugins/registry/entries/locales/*.json`. */
  readonly downloadUrl: string;
  /** Expected lowercase 64-hex SHA-256 digest of the official JSON artifact. */
  readonly sha256: string;
  /** Exact UTF-8 byte size of the official JSON artifact. */
  readonly sizeBytes: number;
  /** Total translated UI message entries contained in the official pack. */
  readonly entriesCount: number;
}

/** Normalized descriptor for a declarative G0 language-pack plugin exposed to i18n & Plugin Store. */
export interface LocalePackDescriptor extends LocaleMeta {
  readonly schemaVersion: "fdbase.locale.pack/v1";
  /** Monorepo relative path for official packs or disk path for community packs. */
  readonly packPath: string;
  /** Real on-disk absolute file path under `<data_dir>/plugins/locales/` when hydrated/installed via native disk. */
  readonly filePath?: string;
  /** Official verified HTTPS artifact URL when this descriptor corresponds to an official pack. */
  readonly downloadUrl?: string;
  /** Expected lowercase 64-hex SHA-256 digest when this descriptor corresponds to an official pack. */
  readonly sha256?: string;
  /** `true` for the 5 official FDBase language packs; `false` for local/community packs. */
  readonly isOfficial: boolean;
  /** Number of non-empty translated strings matching canonical keys. */
  readonly entriesCount: number;
  /** Total canonical key count used as the denominator for coverage. */
  readonly totalKeys: number;
  /** Integer translation coverage percentage (0–100). */
  readonly coveragePercent: number;
  /** UTF-8 payload size of the declarative pack in bytes. */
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
