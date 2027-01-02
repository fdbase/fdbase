/**
 * Declarative G0 Language Pack catalog adapter for the unified Plugin Store.
 *
 * Converts all 5 equal language packs (`ALL_LOCALE_PACKS`) into normalized `StorePluginItem`
 * entries so every language (`zh-CN`, `en`, `zh-TW`, `ja`, `ko`) can be installed, activated,
 * or uninstalled uniformly with zero built-in privileges.
 */
import { ALL_LOCALE_PACKS, getLocalePackCoverage, type LocaleId } from "./i18n";
import type { StorePluginItem } from "./pluginCatalog";

export interface StoreLocalePackMeta {
  locale: LocaleId;
  pluginId: string;
  nativeName: string;
  englishName: string;
  scriptGlyph: string;
  specimen: string;
  bcp47: string;
  packPath: string;
  entriesCount: number;
  totalKeys: number;
  coveragePercent: number;
  sizeBytes: number;
  installed: boolean;
  isActive: boolean;
  canUninstall: boolean;
}

export interface BuildLocalePackItemsInput {
  locale: LocaleId;
  installedLocales: readonly LocaleId[];
  activeLocale: LocaleId;
}

function localePackSlug(locale: LocaleId): string {
  return `locale-${locale.toLowerCase()}`;
}

export function buildLocalePackStoreItems(input: BuildLocalePackItemsInput): StorePluginItem[] {
  const isZh = input.locale === "zh-CN" || input.locale === "zh-TW";
  const installedSet = new Set<LocaleId>(input.installedLocales);
  const canUninstallAny = installedSet.size > 1;

  return ALL_LOCALE_PACKS.map((pack) => {
    const installed = installedSet.has(pack.id);
    const isActive = installed && input.activeLocale === pack.id;
    const canUninstall = installed && canUninstallAny;
    const coverage = getLocalePackCoverage(pack.id);
    const slug = localePackSlug(pack.id);
    const relatedSlugs = ALL_LOCALE_PACKS.filter((other) => other.id !== pack.id)
      .slice(0, 3)
      .map((other) => other.pluginId);

    const secondaryTitle =
      pack.englishName !== pack.nativeName ? pack.englishName : pack.bcp47;
    const tagline = `${pack.specimen} · ${pack.bcp47}`;
    const summary = isZh
      ? `${pack.nativeName}（${pack.bcp47}）G0 纯声明式语言包，包含 ${coverage.translated} 条界面词条（完整度 ${coverage.percent}%），支持一键安装、即时切换与自由卸载。`
      : `${pack.nativeName} (${pack.bcp47}) G0 declarative language pack with ${coverage.translated} localized UI strings (${coverage.percent}% coverage). Install, activate live, or uninstall freely.`;

    return {
      id: pack.pluginId,
      slug,
      kind: "locale",
      marketGroup: "locales",
      developer: isZh ? "FDBase 官方" : "FDBase Official",
      iconKey: null,
      title: pack.nativeName,
      secondaryTitle,
      tagline,
      summary,
      version: `v${pack.version}`,
      originLabel: isZh
        ? "FDBase 官方 · G0 声明式语言包"
        : "FDBase Official · G0 Declarative Pack",
      runtimeLabel: isZh ? "G0 语言包" : "G0 Language Pack",
      securityLabel: isZh ? "零外网出站" : "Zero Egress",
      platforms: ["desktop", "web", "mobile"],
      status: installed ? "installed" : "available",
      enabled: installed,
      toggleable: false,
      securityNote: isZh
        ? "纯声明式 JSON 词典（fdbase.locale.pack/v1），零可执行代码、零外网出站。"
        : "Pure declarative JSON catalog (fdbase.locale.pack/v1) — zero executable code, zero network egress.",
      relatedSlugs,
      localePack: {
        locale: pack.id,
        pluginId: pack.pluginId,
        nativeName: pack.nativeName,
        englishName: pack.englishName,
        scriptGlyph: pack.scriptGlyph,
        specimen: pack.specimen,
        bcp47: pack.bcp47,
        packPath: pack.packPath,
        entriesCount: coverage.translated,
        totalKeys: coverage.total,
        coveragePercent: coverage.percent,
        sizeBytes: pack.sizeBytes,
        installed,
        isActive,
        canUninstall,
      },
      searchHaystack: [
        pack.pluginId,
        slug,
        pack.id,
        pack.bcp47,
        pack.nativeName,
        pack.englishName,
        pack.scriptGlyph,
        pack.specimen,
        "locale",
        "language",
        "language pack",
        "语言包",
        ...(pack.searchAliases ?? []),
      ]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(" ")
        .toLowerCase(),
    };
  });
}
