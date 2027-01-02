/**
 * Declarative G0 Language Pack catalog adapter for the unified Plugin Store.
 *
 * Merges the 5 official language packs (`OFFICIAL_LOCALE_PACKS`) with any additional
 * third-party/community language packs discovered on disk (`installedLocalePacks()`)
 * so every pack can be installed, activated, or uninstalled uniformly with zero built-in privileges.
 */
import {
  canUninstallLocalePack,
  installedLocalePacks,
  installLocalePack,
  installLocalePackFromFile,
  type LocaleId,
  type LocalePackDescriptor,
  OFFICIAL_LOCALE_PACKS,
  setLocalePreference,
  t,
  uninstallLocalePack,
} from "./i18n";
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
  filePath?: string;
  isOfficial: boolean;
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
  installedLocales?: readonly LocaleId[];
  installedPacks?: readonly LocalePackDescriptor[];
  activeLocale: LocaleId;
}

function localePackSlug(locale: LocaleId): string {
  return `locale-${locale.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
}

export function buildLocalePackStoreItems(input: BuildLocalePackItemsInput): StorePluginItem[] {
  const isZh =
    input.locale === "zh-CN" ||
    input.locale === "zh-TW" ||
    input.locale.toLowerCase().startsWith("zh");

  const diskPacks = input.installedPacks ?? installedLocalePacks();
  const diskPackById = new Map<LocaleId, LocalePackDescriptor>(
    diskPacks.map((pack) => [pack.id, pack]),
  );
  const installedSet = new Set<LocaleId>(
    input.installedLocales ?? diskPacks.map((pack) => pack.id),
  );
  const canUninstallAny = installedSet.size > 1;

  const officialIds = new Set<LocaleId>(OFFICIAL_LOCALE_PACKS.map((pack) => pack.id));
  const mergedPacks: LocalePackDescriptor[] = OFFICIAL_LOCALE_PACKS.map((official) => {
    if (installedSet.has(official.id)) {
      return diskPackById.get(official.id) ?? official;
    }
    return official;
  });

  const communityPacks = diskPacks
    .filter((pack) => !officialIds.has(pack.id) && installedSet.has(pack.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  mergedPacks.push(...communityPacks);

  return mergedPacks.map((pack) => {
    const installed = installedSet.has(pack.id);
    const isActive = installed && input.activeLocale === pack.id;
    const canUninstall = installed && canUninstallAny;
    const isOfficial = pack.isOfficial;
    const filePath = installed ? pack.filePath : undefined;
    const slug = localePackSlug(pack.id);
    const relatedSlugs = mergedPacks
      .filter((other) => other.id !== pack.id)
      .slice(0, 3)
      .map((other) => other.pluginId);

    const secondaryTitle =
      pack.englishName !== pack.nativeName ? pack.englishName : pack.bcp47;
    const tagline = `${pack.specimen} · ${pack.bcp47}`;
    const developer = isOfficial
      ? isZh
        ? "FDBase 官方"
        : "FDBase Official"
      : isZh
        ? "本地/社区"
        : "Local / Community";
    const originLabel = isOfficial
      ? isZh
        ? "FDBase 官方 · G0 声明式语言包"
        : "FDBase Official · G0 Declarative Pack"
      : isZh
        ? "本地/社区 · G0 声明式语言包"
        : "Local / Community · G0 Declarative Pack";
    const summary = isOfficial
      ? isZh
        ? `${pack.nativeName}（${pack.bcp47}）G0 纯声明式语言包，包含 ${pack.entriesCount} 条界面词条（完整度 ${pack.coveragePercent}%），支持一键安装、即时切换与自由卸载。`
        : `${pack.nativeName} (${pack.bcp47}) G0 declarative language pack with ${pack.entriesCount} localized UI strings (${pack.coveragePercent}% coverage). Install, activate live, or uninstall freely.`
      : isZh
        ? `${pack.nativeName}（${pack.bcp47}）本地/社区 G0 声明式语言包，包含 ${pack.entriesCount} 条界面词条（完整度 ${pack.coveragePercent}%），支持即时切换与自由卸载。`
        : `${pack.nativeName} (${pack.bcp47}) local/community G0 declarative language pack with ${pack.entriesCount} localized UI strings (${pack.coveragePercent}% coverage). Activate live or uninstall freely.`;

    return {
      id: pack.pluginId,
      slug,
      kind: "locale",
      marketGroup: "locales",
      developer,
      iconKey: null,
      title: pack.nativeName,
      secondaryTitle,
      tagline,
      summary,
      version: `v${pack.version}`,
      originLabel,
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
        filePath,
        isOfficial,
        entriesCount: pack.entriesCount,
        totalKeys: pack.totalKeys,
        coveragePercent: pack.coveragePercent,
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
        isOfficial ? "official 官方" : "community local third-party 社区 本地",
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

export interface LocalePackActionDeps {
  isZh: () => boolean;
  isBusy: (id: string) => boolean;
  setBusy: (id: string, busy: boolean) => void;
  isImporting: () => boolean;
  setImporting: (importing: boolean) => void;
  pickFile: () => Promise<string | null>;
  notify: (toast: {
    title: string;
    description?: string;
    severity: "success" | "warning" | "danger";
  }) => void;
  onUninstalledCommunityPack?: (itemId: string) => void;
}

export function createLocalePackActions(deps: LocalePackActionDeps) {
  const install = async (item: StorePluginItem): Promise<void> => {
    const loc = item.localePack?.locale;
    if (!loc || deps.isBusy(item.id)) return;
    deps.setBusy(item.id, true);
    try {
      await installLocalePack(loc);
      deps.notify({
        title: t("settings.plugins.toast.localeInstalled", { name: item.title }),
        severity: "success",
      });
    } catch (err) {
      deps.notify({
        title: deps.isZh() ? "语言包安装失败" : "Failed to install language pack",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      deps.setBusy(item.id, false);
    }
  };

  const uninstall = async (item: StorePluginItem): Promise<void> => {
    const loc = item.localePack?.locale;
    if (!loc || deps.isBusy(item.id)) return;
    if (!canUninstallLocalePack(loc)) {
      deps.notify({ title: t("settings.plugins.locale.lastLocaleGuard"), severity: "warning" });
      return;
    }
    deps.setBusy(item.id, true);
    try {
      const removed = await uninstallLocalePack(loc);
      if (removed) {
        if (!item.localePack?.isOfficial) deps.onUninstalledCommunityPack?.(item.id);
        deps.notify({
          title: t("settings.plugins.toast.localeUninstalled", { name: item.title }),
          severity: "success",
        });
      } else {
        deps.notify({ title: t("settings.plugins.locale.lastLocaleGuard"), severity: "warning" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isGuard = msg.includes("LAST_LOCALE_GUARD");
      deps.notify({
        title: isGuard
          ? t("settings.plugins.locale.lastLocaleGuard")
          : deps.isZh()
            ? "语言包卸载失败"
            : "Failed to uninstall language pack",
        description: isGuard ? undefined : msg,
        severity: isGuard ? "warning" : "danger",
      });
    } finally {
      deps.setBusy(item.id, false);
    }
  };

  const apply = async (item: StorePluginItem): Promise<void> => {
    const loc = item.localePack?.locale;
    if (!loc || deps.isBusy(item.id)) return;
    if (!item.localePack?.installed) {
      deps.setBusy(item.id, true);
      try {
        await installLocalePack(loc);
      } catch (err) {
        deps.notify({
          title: deps.isZh() ? "语言包安装失败" : "Failed to install language pack",
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
        return;
      } finally {
        deps.setBusy(item.id, false);
      }
    }
    setLocalePreference(loc);
    deps.notify({
      title: t("settings.plugins.toast.localeApplied", { name: item.title }),
      severity: "success",
    });
  };

  const importFromFile = async (): Promise<void> => {
    if (deps.isImporting()) return;
    let picked: string | null = null;
    try {
      picked = await deps.pickFile();
    } catch {
      return;
    }
    if (!picked) return;
    deps.setImporting(true);
    try {
      const pack = await installLocalePackFromFile(picked);
      deps.notify({
        title: t("settings.plugins.toast.localeInstalled", { name: pack.nativeName }),
        severity: "success",
      });
    } catch (err) {
      deps.notify({
        title: deps.isZh() ? "导入语言包失败" : "Failed to import language pack",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      deps.setImporting(false);
    }
  };

  return { install, uninstall, apply, importFromFile };
}
