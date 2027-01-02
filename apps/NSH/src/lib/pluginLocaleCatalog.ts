/**
 * Declarative G0 Language Pack catalog adapter for the unified Plugin Store.
 *
 * Merges the lightweight 5-pack official registry catalog (`OFFICIAL_LOCALE_CATALOG`,
 * zero bundled translations) with real hydrated disk packs (`installedLocalePacks()`)
 * so every official and third-party/community pack can be downloaded over HTTPS with
 * SHA-256 verification, activated live, or uninstalled uniformly with zero built-in privileges.
 */
import {
  CANONICAL_MESSAGE_KEY_COUNT,
  canUninstallLocalePack,
  computeCatalogEntryCoverage,
  installedLocalePacks,
  installLocalePack,
  installLocalePackFromFile,
  type LocaleId,
  type LocalePackDescriptor,
  OFFICIAL_LOCALE_CATALOG,
  type OfficialLocaleCatalogEntry,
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
  downloadUrl?: string;
  sha256?: string;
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

interface StoreLocaleCandidate {
  readonly id: LocaleId;
  readonly pluginId: string;
  readonly version: string;
  readonly nativeName: string;
  readonly englishName: string;
  readonly scriptGlyph: string;
  readonly specimen: string;
  readonly bcp47: string;
  readonly searchAliases?: readonly string[];
  readonly packPath: string;
  readonly filePath?: string;
  readonly downloadUrl?: string;
  readonly sha256?: string;
  readonly isOfficial: boolean;
  readonly entriesCount: number;
  readonly totalKeys: number;
  readonly coveragePercent: number;
  readonly sizeBytes: number;
}

function candidateFromCatalogEntry(entry: OfficialLocaleCatalogEntry): StoreLocaleCandidate {
  const coverage = computeCatalogEntryCoverage(entry);
  return {
    id: entry.id,
    pluginId: entry.pluginId,
    version: entry.version,
    nativeName: entry.nativeName,
    englishName: entry.englishName,
    scriptGlyph: entry.scriptGlyph,
    specimen: entry.specimen,
    bcp47: entry.bcp47,
    searchAliases: entry.searchAliases,
    packPath: entry.packPath,
    downloadUrl: entry.downloadUrl,
    sha256: entry.sha256,
    isOfficial: true,
    entriesCount: coverage.translated,
    totalKeys: coverage.total || CANONICAL_MESSAGE_KEY_COUNT,
    coveragePercent: coverage.percent,
    sizeBytes: entry.sizeBytes,
  };
}

function candidateFromDiskPack(
  pack: LocalePackDescriptor,
  official?: OfficialLocaleCatalogEntry,
): StoreLocaleCandidate {
  return {
    id: pack.id,
    pluginId: pack.pluginId,
    version: pack.version,
    nativeName: pack.nativeName,
    englishName: pack.englishName,
    scriptGlyph: pack.scriptGlyph,
    specimen: pack.specimen,
    bcp47: pack.bcp47,
    searchAliases: pack.searchAliases ?? official?.searchAliases,
    packPath: pack.packPath,
    filePath: pack.filePath,
    downloadUrl: pack.downloadUrl ?? official?.downloadUrl,
    sha256: pack.sha256 ?? official?.sha256,
    isOfficial: pack.isOfficial,
    entriesCount: pack.entriesCount,
    totalKeys: pack.totalKeys,
    coveragePercent: pack.coveragePercent,
    sizeBytes: pack.sizeBytes,
  };
}

function localePackSlug(locale: LocaleId): string {
  return `locale-${locale.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
}

function formatLocaleInstallErrorTitle(message: string, isZh: boolean): string {
  if (message.includes("SHA256_MISMATCH")) {
    return isZh ? "语言包校验失败" : "Language pack verification failed";
  }
  if (
    message.includes("DOWNLOAD_FAILED") ||
    message.includes("INSECURE_URL") ||
    message.includes("PACK_TOO_LARGE")
  ) {
    return isZh ? "语言包下载失败" : "Failed to download language pack";
  }
  return isZh ? "语言包安装失败" : "Failed to install language pack";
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

  const officialIds = new Set<LocaleId>(OFFICIAL_LOCALE_CATALOG.map((entry) => entry.id));
  const mergedCandidates: StoreLocaleCandidate[] = OFFICIAL_LOCALE_CATALOG.map((official) => {
    if (installedSet.has(official.id)) {
      const hydrated = diskPackById.get(official.id);
      if (hydrated) {
        return candidateFromDiskPack(hydrated, official);
      }
    }
    return candidateFromCatalogEntry(official);
  });

  const communityPacks = diskPacks
    .filter((pack) => !officialIds.has(pack.id) && installedSet.has(pack.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((pack) => candidateFromDiskPack(pack));
  mergedCandidates.push(...communityPacks);

  return mergedCandidates.map((pack) => {
    const installed = installedSet.has(pack.id);
    const isActive = installed && input.activeLocale === pack.id;
    const canUninstall = installed && canUninstallAny;
    const isOfficial = pack.isOfficial;
    const filePath = installed ? pack.filePath : undefined;
    const slug = localePackSlug(pack.id);
    const relatedSlugs = mergedCandidates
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
        ? `${pack.nativeName}（${pack.bcp47}）G0 纯声明式语言包，包含 ${pack.entriesCount} 条界面词条（完整度 ${pack.coveragePercent}%），安装时经 HTTPS 下载并校验 SHA-256，支持即时切换与自由卸载。`
        : `${pack.nativeName} (${pack.bcp47}) G0 declarative language pack with ${pack.entriesCount} localized UI strings (${pack.coveragePercent}% coverage). Downloaded over HTTPS with SHA-256 verification, live switching, and free uninstall.`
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
      installed,
      canUninstall,
      enabled: installed,
      toggleable: false,
      securityNote: isOfficial
        ? isZh
          ? "纯声明式 JSON 词典（fdbase.locale.pack/v1），零可执行代码；安装时经 HTTPS 下载并校验 SHA-256，运行期零外网出站。"
          : "Pure declarative JSON catalog (fdbase.locale.pack/v1) — zero executable code; downloaded over HTTPS with SHA-256 verification on install and zero runtime network egress."
        : isZh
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
        ...(pack.downloadUrl ? { downloadUrl: pack.downloadUrl } : {}),
        ...(pack.sha256 ? { sha256: pack.sha256 } : {}),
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
      const msg = err instanceof Error ? err.message : String(err);
      deps.notify({
        title: formatLocaleInstallErrorTitle(msg, deps.isZh()),
        description: msg,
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
        const msg = err instanceof Error ? err.message : String(err);
        deps.notify({
          title: formatLocaleInstallErrorTitle(msg, deps.isZh()),
          description: msg,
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
