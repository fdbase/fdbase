/**
 * Extensible multi-locale types for FDBase Desktop.
 * To add a new language (e.g. `ja`, `ko`, `zh-TW`), add its ID to `LocaleId`,
 * create `locales/<id>.ts` satisfying `MessageCatalog`, and register it in `index.ts`.
 */
export type LocaleId = "zh-CN" | "en";

export type LocalePreference = "system" | LocaleId;

export type MessageParams = Record<string, string | number>;

export interface LocaleMeta {
  readonly id: LocaleId;
  /** Displayed in the language itself so users can always recognize it (e.g. "简体中文", "English"). */
  readonly nativeName: string;
  /** English display name used for search filtering and secondary disambiguation. */
  readonly englishName: string;
  /** Compact script specimen rendered as the visual badge in the Language Gallery (e.g. "简", "En"). */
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
