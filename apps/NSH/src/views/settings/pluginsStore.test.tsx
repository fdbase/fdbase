/**
 * Unit & headless UI integration tests for the ZCode-aligned Plugin Marketplace & Detail View.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  installedLocaleIds,
  installedLocalePacks,
  installLocalePack,
  installLocalePackFromJson,
  isLocalePackInstalled,
  OFFICIAL_LOCALE_CATALOG,
  OFFICIAL_LOCALE_CATALOG_BY_ID,
  type OfficialLocaleId,
  parseLocalePackJson,
  resetLocalePacksForTest,
  resolvedLocale,
  setLocalePreference,
  t,
} from "../../lib/i18n";
import { en } from "../../lib/i18n/locales/en";
import { zhCN } from "../../lib/i18n/locales/zh-CN";
import {
  createHeadlessNativeBridgeMock,
  nativeBridge,
  setNativeBridgeForTest,
} from "../../lib/native";
import { clearHeadlessRemoteLocalePacks } from "../../lib/nativeLocalePackHelpers";
import {
  CORE_PLUGIN_META,
  mergePluginStoreCatalog,
  OFFICIAL_REGISTRY_ENTRIES,
  PLUGIN_MARKET_GROUP_ORDER,
} from "../../lib/pluginCatalog";
import { createLocalePackActions } from "../../lib/pluginLocaleCatalog";
import type {
  CliAgentDiagnostic,
  HarnessAgentInfo,
  McpDiscoveredTool,
  McpServerSummary,
  SkillScanReport,
} from "../../lib/types";
import { PLUGIN_ICON_ASSETS, resolvePluginIconKey } from "../../ui/PluginIcon";
import { resolveComputePolicyLocks } from "./ComputeSettingsPane";
import {
  formatEffectScopeLabel,
  isLocalCliPolicyLocked,
  parseArgsText,
  sortHarnessEntries,
  validateCustomAcpInput,
} from "./HarnessSettingsPane";
import {
  buildMcpImportDryRun,
  computeMergedMcpUpdate,
  keepReadOnlyToolsDisabledList,
  parseMcpJsonImport,
  toggleDisabledTool,
} from "./McpSettingsPane";
import {
  OFFICIAL_PLUGIN_COVERS,
  OFFICIAL_THEME_HEADER_BANDS,
  pickPluginCoverCaption,
  resolveHeaderPillPalette,
  resolvePluginCover,
  resolvePluginHeaderBand,
} from "./pluginCovers";
import { selectRecommendedPlugins } from "./PluginsSettingsPane";
import { selectRecommendedShelves } from "./PluginStoreRecommendedView";
import { resolveThemeMiniPalette } from "./ThemePreviewCard";
import {
  groupSkillFindingsBySeverity,
  parseSkillTriggers,
  summarizeScanStatus,
} from "./SkillsSettingsPane";
import { validatePermissionRulePattern } from "./TrustSettingsPane";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function makeSyntheticStoreLocaleJson(locale: OfficialLocaleId): string {
  const entry = OFFICIAL_LOCALE_CATALOG_BY_ID[locale];
  const overrides: Record<OfficialLocaleId, Record<string, string>> = {
    "zh-CN": zhCN,
    en,
    "zh-TW": {
      ...en,
      "settings.plugins.tab.locale": "語言包",
      "settings.plugins.locale.lastLocaleGuard": "至少需保留一種介面語言",
      "settings.plugins.toast.localeInstalled": "已安裝語言包「{name}」",
      "settings.plugins.toast.localeApplied": "已切換至「{name}」",
    },
    ja: {
      ...en,
      "settings.plugins.tab.locale": "言語パック",
      "settings.plugins.toast.localeInstalled": "言語パック「{name}」をインストールしました",
      "settings.plugins.toast.localeApplied": "「{name}」に切り替えました",
    },
    ko: {
      ...en,
      "settings.plugins.tab.locale": "언어 팩",
    },
  };
  return JSON.stringify({
    schema_version: entry.schemaVersion,
    id: entry.pluginId,
    locale: entry.id,
    version: entry.version,
    nativeName: entry.nativeName,
    englishName: entry.englishName,
    scriptGlyph: entry.scriptGlyph,
    specimen: entry.specimen,
    bcp47: entry.bcp47,
    matchPrefixes: [...entry.matchPrefixes],
    searchAliases: [...(entry.searchAliases ?? [])],
    messages: overrides[locale],
  });
}

function makeLocaleDownloadStubs(
  overrides: Record<string, StubResponse> = {},
): Record<string, StubResponse> {
  const stubs: Record<string, StubResponse> = {};
  for (const entry of OFFICIAL_LOCALE_CATALOG) {
    stubs[`GET ${entry.downloadUrl}`] = {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-fdbase-headless-sha256": entry.sha256,
      },
      body: makeSyntheticStoreLocaleJson(entry.id),
    };
  }
  return { ...stubs, ...overrides };
}

function buildStoreNetwork(
  overrides: Record<string, StubResponse> = {},
): Record<string, StubResponse> {
  return {
    "GET */api/v1/plugins*": jsonResp({
      plugins: [
        {
          id: "core.chat",
          module_id: "chat",
          name: "AI Chat",
          description: "Chat",
          driver: "builtin",
          enabled: true,
        },
        {
          id: "core.workspace",
          module_id: "workspace",
          name: "Knowledge Workspace",
          description: "Workspace",
          driver: "builtin",
          enabled: true,
        },
        {
          id: "core.workflows",
          module_id: "workflows",
          name: "Automation Workflows",
          description: "Workflows",
          driver: "builtin",
          enabled: false,
        },
        {
          id: "core.calendar",
          module_id: "calendar",
          name: "Calendar & Deadlines",
          description: "Calendar",
          driver: "builtin",
          enabled: false,
        },
      ],
    }),
    "GET */api/v1/extensions/catalog*": jsonResp({
      admin_visible_g3_included: false,
      items: [
        {
          id: "ext-custom-linter",
          name: "Custom Sidecar Linter",
          description: "Pure-Rust custom linter",
          grade: "G1",
          driver: "sidecar",
          capabilities: ["tools", "http"],
          ui_slots: [],
          enabled: true,
          status: "connected",
          source: "wire",
          network_policy: "none",
        },
      ],
    }),
    "GET */api/v1/mcp/servers*": jsonResp({ servers: [] }),
    "GET */api/v1/skills*": jsonResp({ skills: [] }),
    "GET */api/v1/fitout/installs*": jsonResp({ installs: [] }),
    "PATCH */api/v1/plugins": jsonResp({
      id: "core.workflows",
      module_id: "workflows",
      name: "Automation Workflows",
      description: "Workflows",
      driver: "builtin",
      enabled: true,
    }),
    ...overrides,
  };
}

describe("Plugin Marketplace icon coverage & strict Plugin Contract merge", () => {
  test("maps all 7 built-in core modules and 3 official Theme entries to dedicated SVG assets", () => {
    expect(CORE_PLUGIN_META.length).toBe(7);
    expect(OFFICIAL_REGISTRY_ENTRIES.length).toBe(3);
    expect(PLUGIN_MARKET_GROUP_ORDER.length).toBe(8);

    for (const core of CORE_PLUGIN_META) {
      const byId = resolvePluginIconKey({ id: core.id, moduleId: core.moduleId });
      const byMod = resolvePluginIconKey(core.moduleId);
      expect(byId).toBe(core.iconKey);
      expect(byMod).toBe(core.iconKey);
      expect(Boolean(PLUGIN_ICON_ASSETS[core.iconKey])).toBe(true);
    }

    for (const entry of OFFICIAL_REGISTRY_ENTRIES) {
      const byId = resolvePluginIconKey({ id: entry.id, slug: entry.slug });
      const bySlug = resolvePluginIconKey(entry.slug);
      expect(byId).toBe(entry.iconKey);
      expect(bySlug).toBe(entry.iconKey);
      expect(Boolean(PLUGIN_ICON_ASSETS[entry.iconKey])).toBe(true);
    }

    // Sub-capability core.agent.harness resolves to dedicated core-harness SVG
    expect(resolvePluginIconKey("core.agent.harness")).toBe("core-harness");
    expect(Boolean(PLUGIN_ICON_ASSETS["core-harness"])).toBe(true);
  });

  test("resolves only the 5 official language pack postcard covers and provides serene matte header bands for themes, core modules, and extensions", () => {
    expect(Object.keys(OFFICIAL_PLUGIN_COVERS).length).toBe(5);
    expect(Object.keys(OFFICIAL_THEME_HEADER_BANDS).length).toBe(3);

    // 5 official language packs keep their cultural postcard covers
    expect(resolvePluginCover("fdbase.locale.zh-cn")?.key).toBe("zh-cn");
    expect(resolvePluginCover("locale-en")?.key).toBe("en");
    expect(resolvePluginCover({ localePack: { locale: "zh-TW" } })?.key).toBe("zh-tw");
    expect(resolvePluginCover({ id: "fdbase.locale.ja", slug: "locale-ja" })?.key).toBe("ja");
    expect(resolvePluginCover("ko")?.key).toBe("ko");
    expect(resolvePluginCover("zh-tw")?.captionZh).toBe("江南园林 · 月洞翠竹");
    expect(pickPluginCoverCaption(OFFICIAL_PLUGIN_COVERS["zh-tw"], "zh-TW")).toBe("江南园林 · 月洞翠竹");
    expect(pickPluginCoverCaption(OFFICIAL_PLUGIN_COVERS["zh-tw"], "en")).toBe("Jiangnan Garden · Moon Gate");

    // Official core modules return null for photo covers and use the serene surface matte band
    for (const core of CORE_PLUGIN_META) {
      expect(resolvePluginCover({ id: core.id, moduleId: core.moduleId })).toBeNull();
      const band = resolvePluginHeaderBand({ id: core.id, moduleId: core.moduleId, kind: "core" });
      expect(band.kind).toBe("surface");
      expect(band.heightClass).toBe("h-[112px]");
      expect(band.lightBg).toBeNull();
      expect(band.darkBg).toBeNull();
      expect(band.forceDarkControls).toBe(false);
    }
    expect(resolvePluginCover("core.agent.harness")).toBeNull();
    expect(resolvePluginCover("core.harness")).toBeNull();

    // Official theme packs return null for photo covers and resolve theme-faithful matte bands
    expect(resolvePluginCover("fdbase.theme.tone-paper-light")).toBeNull();
    expect(resolvePluginCover("tone-obsidian-dark")).toBeNull();
    expect(resolvePluginCover("tone-slate-pro")).toBeNull();

    const paperBand = resolvePluginHeaderBand("fdbase.theme.tone-paper-light");
    expect(paperBand.key).toBe("tone-paper-light");
    expect(paperBand.kind).toBe("theme");
    expect(paperBand.heightClass).toBe("h-[132px]");
    expect(paperBand.lightBg).toBe("#F5F4F0");
    expect(paperBand.darkBg).toBe("#17181D");
    expect(paperBand.forceDarkControls).toBe(false);

    const obsidianBand = resolvePluginHeaderBand({
      id: "fdbase.theme.tone-obsidian-dark",
      slug: "tone-obsidian-dark",
      kind: "theme",
    });
    expect(obsidianBand.key).toBe("tone-obsidian-dark");
    expect(obsidianBand.heightClass).toBe("h-[132px]");
    expect(obsidianBand.lightBg).toBe("#16181E");
    expect(obsidianBand.darkBg).toBe("#16181E");
    expect(obsidianBand.forceDarkControls).toBe(true);

    const slateBand = resolvePluginHeaderBand("tone-slate-pro");
    expect(slateBand.key).toBe("tone-slate-pro");
    expect(slateBand.heightClass).toBe("h-[132px]");
    expect(slateBand.lightBg).toBe("#E9EEF4");
    expect(slateBand.darkBg).toBe("#18202B");
    expect(slateBand.forceDarkControls).toBe(false);

    // Custom theme pack gracefully uses theme height on semantic surface
    const customThemeBand = resolvePluginHeaderBand({ id: "community.theme.nord", kind: "theme" });
    expect(customThemeBand.kind).toBe("theme");
    expect(customThemeBand.heightClass).toBe("h-[132px]");
    expect(customThemeBand.lightBg).toBeNull();

    // Third-party / unknown plugins return null for covers and use serene surface band
    expect(resolvePluginCover("ext-custom-linter")).toBeNull();
    expect(resolvePluginCover("community.locale.fr")).toBeNull();
    expect(resolvePluginHeaderBand("ext-custom-linter").kind).toBe("surface");

    // Obsidian Dark matte band keeps top floating controls legible in light ink even in light mode
    const obsidianPillLightMode = resolveHeaderPillPalette({
      hasCover: false,
      useDarkControls: obsidianBand.forceDarkControls,
      isDarkScheme: false,
    });
    expect(obsidianPillLightMode.inkColor).toBe("#F2F2F5");
    expect(obsidianPillLightMode.iconTintClass).toBe("tint-background");
  });

  test("includes only installable plugins (core, sidecar, theme, locale) and strictly excludes templates, harnesses, MCP, and skills", () => {
    const items = mergePluginStoreCatalog({
      backendPlugins: [
        {
          id: "core.workflows",
          module_id: "workflows",
          name: "Automation Workflows",
          description: "Workflows",
          driver: "builtin",
          enabled: false,
        },
      ],
      extensionCatalog: [
        {
          id: "skill.contract-reviewer",
          name: "Contract Reviewer Skill",
          description: "Reviews clauses",
          grade: "G1",
          driver: "skill",
          capabilities: ["agent"],
          ui_slots: [],
          enabled: true,
          status: "connected",
          source: "skill",
          network_policy: "none",
        },
        {
          id: "mcp.linear-sync",
          name: "Linear MCP Server",
          description: "Syncs issues",
          grade: "G1",
          driver: "mcp",
          capabilities: ["tools"],
          ui_slots: [],
          enabled: true,
          status: "connected",
          source: "mcp",
          network_policy: "allowlist",
        },
        {
          id: "ext-custom-linter",
          name: "Custom Sidecar Linter",
          description: "Third-party sidecar",
          grade: "G1",
          driver: "sidecar",
          capabilities: ["tools"],
          ui_slots: [],
          enabled: true,
          status: "connected",
          source: "wire",
          network_policy: "none",
        },
      ],
      activeThemeSlug: "tone-paper-light",
      installedThemes: ["tone-paper-light"],
      locale: "zh-CN",
    });

    const byKey = (key: string) => items.find((i) => i.id === key || i.slug === key);

    // Core modules (parent + child) with unified installed/canUninstall flags
    expect(byKey("core.chat")?.installed).toBe(true);
    expect(byKey("core.workspace")?.installed).toBe(true);
    expect(byKey("core.workflows")?.installed).toBe(false);
    expect(byKey("core.workflows")?.title).toBe("自动化工作流");
    expect(byKey("core.tables")?.parentId).toBe("core.workspace");
    expect(byKey("core.bots")?.parentId).toBe("core.chat");

    // Third-party Sidecar extension is included
    expect(byKey("ext-custom-linter")?.kind).toBe("plugin");
    expect(byKey("ext-custom-linter")?.installed).toBe(true);

    // Non-plugins MUST be excluded from the plugin marketplace
    expect(byKey("crm-pipeline")).toBeUndefined();
    expect(byKey("project-sprint")).toBeUndefined();
    expect(byKey("kb-wiki-ops")).toBeUndefined();
    expect(byKey("finance-approval")).toBeUndefined();
    expect(byKey("mcp.linear-sync")).toBeUndefined();
    expect(byKey("skill.contract-reviewer")).toBeUndefined();

    // Appearance themes follow unified install/uninstall lifecycle with last-theme guard
    expect(byKey("tone-paper-light")?.installed).toBe(true);
    expect(byKey("tone-paper-light")?.isActiveTheme).toBe(true);
    expect(byKey("tone-paper-light")?.canUninstall).toBe(false);
    expect(byKey("tone-obsidian-dark")?.installed).toBe(false);
    expect(byKey("tone-slate-pro")?.installed).toBe(false);

    // Language packs follow the exact same install/uninstall lifecycle
    const zhPack = byKey("fdbase.locale.zh-cn");
    const enPack = byKey("fdbase.locale.en");
    const jaPack = byKey("fdbase.locale.ja");
    expect(zhPack?.installed).toBe(true);
    expect(zhPack?.canUninstall).toBe(true);
    expect(enPack?.installed).toBe(true);
    expect(jaPack?.installed).toBe(false);

    // Last-locale guard when only 1 pack remains installed
    const soloJa = mergePluginStoreCatalog({
      backendPlugins: [],
      extensionCatalog: [],
      locale: "ja",
      installedLocales: ["ja"],
      activeLocale: "ja",
    }).find((i) => i.id === "fdbase.locale.ja");
    expect(soloJa?.installed).toBe(true);
    expect(soloJa?.canUninstall).toBe(false);

    // Third-party community disk pack merges cleanly into locale kind
    const frPack = parseLocalePackJson(
      JSON.stringify({
        schema_version: "fdbase.locale.pack/v1",
        id: "community.locale.fr",
        locale: "fr",
        version: "1.0.0",
        nativeName: "Français",
        englishName: "French",
        scriptGlyph: "Fr",
        specimen: "Bonjour, le monde",
        bcp47: "fr-FR",
        matchPrefixes: ["fr"],
        messages: { "settings.plugins.tab.locale": "Packs de langue" },
      }),
      { filePath: "/Users/test/Library/Application Support/FDBase/plugins/locales/fr.json" },
    );
    const mergedWithCommunity = mergePluginStoreCatalog({
      backendPlugins: [],
      extensionCatalog: [],
      locale: "zh-CN",
      installedLocales: ["zh-CN", "en", "fr"],
      installedPacks: [frPack],
      activeLocale: "fr",
    });
    const frItem = mergedWithCommunity.find((i) => i.id === "community.locale.fr");
    expect(frItem?.kind).toBe("locale");
    expect(frItem?.installed).toBe(true);
    expect(frItem?.canUninstall).toBe(true);
    expect(frItem?.localePack?.filePath).toBe(
      "/Users/test/Library/Application Support/FDBase/plugins/locales/fr.json",
    );
  });

  test("executes async HTTPS + disk-backed createLocalePackActions for official download, re-install of zh-CN, failure toasts without faking install, third-party file import, and LAST_LOCALE_GUARD", async () => {
    const frJson = JSON.stringify({
      schema_version: "fdbase.locale.pack/v1",
      id: "community.locale.fr",
      locale: "fr",
      version: "1.0.0",
      nativeName: "Français",
      englishName: "French",
      scriptGlyph: "Fr",
      specimen: "Bonjour, le monde",
      bcp47: "fr-FR",
      matchPrefixes: ["fr"],
      messages: { "settings.plugins.tab.locale": "Packs de langue" },
    });
    const jaJson = makeSyntheticStoreLocaleJson("ja");
    const zhJson = makeSyntheticStoreLocaleJson("zh-CN");
    const urlCalls: Array<{ url: string; expectedSha256: string | null | undefined }> = [];
    const baseMock = createHeadlessNativeBridgeMock();

    clearHeadlessRemoteLocalePacks();
    setNativeBridgeForTest({
      localePacksList: baseMock.localePacksList,
      localePackInstallJson: baseMock.localePackInstallJson,
      localePackUninstall: baseMock.localePackUninstall,
      localePackInstallUrl: async (url, expectedSha256) => {
        urlCalls.push({ url, expectedSha256 });
        if (url === OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl) {
          return baseMock.localePackInstallJson(jaJson);
        }
        if (url === OFFICIAL_LOCALE_CATALOG_BY_ID["zh-CN"].downloadUrl) {
          return baseMock.localePackInstallJson(zhJson);
        }
        if (url === OFFICIAL_LOCALE_CATALOG_BY_ID.ko.downloadUrl) {
          throw new Error("SHA256_MISMATCH: expected official digest, got tampered");
        }
        return baseMock.localePackInstallUrl(url, expectedSha256);
      },
      localePackInstallFile: async (sourcePath) => {
        if (sourcePath !== "/tmp/community/fr.json") {
          throw new Error(`FILE_OPEN_FAILED: ${sourcePath}`);
        }
        return baseMock.localePackInstallJson(frJson);
      },
    });
    resetLocalePacksForTest();

    const busy = new Set<string>();
    let importing = false;
    const toasts: Array<{ title: string; severity: string }> = [];
    const uninstalledCommunity: string[] = [];

    const actions = createLocalePackActions({
      isZh: () => resolvedLocale() === "zh-CN",
      isBusy: (id) => busy.has(id),
      setBusy: (id, v) => {
        if (v) busy.add(id);
        else busy.delete(id);
      },
      isImporting: () => importing,
      setImporting: (v) => {
        importing = v;
      },
      pickFile: async () => "/tmp/community/fr.json",
      notify: (toast) => toasts.push({ title: toast.title, severity: toast.severity }),
      onUninstalledCommunityPack: (id) => uninstalledCommunity.push(id),
    });

    try {
      await actions.importFromFile();
      expect(installedLocaleIds()).toEqual(["zh-CN", "en", "fr"]);

      const buildItem = (pluginId: string) =>
        mergePluginStoreCatalog({
          backendPlugins: [],
          extensionCatalog: [],
          locale: resolvedLocale(),
          installedLocales: installedLocaleIds(),
          installedPacks: installedLocalePacks(),
          activeLocale: resolvedLocale(),
        }).find((i) => i.id === pluginId)!;

      // Download failure / SHA-256 mismatch surfaces danger toast & NEVER fakes install
      await actions.install(buildItem("fdbase.locale.ko"));
      expect(isLocalePackInstalled("ko")).toBe(false);
      expect(toasts[toasts.length - 1]?.severity).toBe("danger");
      expect(urlCalls[urlCalls.length - 1]).toEqual({
        url: OFFICIAL_LOCALE_CATALOG_BY_ID.ko.downloadUrl,
        expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID.ko.sha256,
      });

      // Activate fr live
      await actions.apply(buildItem("community.locale.fr"));
      expect(resolvedLocale()).toBe("fr");
      expect(t("settings.plugins.tab.locale")).toBe("Packs de langue");

      // Uninstall zh-CN and en -> fr remains alone
      await actions.uninstall(buildItem("fdbase.locale.zh-cn"));
      await actions.uninstall(buildItem("fdbase.locale.en"));
      expect(installedLocaleIds()).toEqual(["fr"]);

      // Attempting to uninstall sole remaining fr triggers LAST_LOCALE_GUARD warning
      await actions.uninstall(buildItem("community.locale.fr"));
      expect(installedLocaleIds()).toEqual(["fr"]);
      expect(toasts[toasts.length - 1]?.severity).toBe("warning");

      // Re-installing uninstalled zh-CN via Store MUST go through HTTPS localePackInstallUrl
      urlCalls.length = 0;
      await actions.install(buildItem("fdbase.locale.zh-cn"));
      expect(urlCalls).toEqual([
        {
          url: OFFICIAL_LOCALE_CATALOG_BY_ID["zh-CN"].downloadUrl,
          expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID["zh-CN"].sha256,
        },
      ]);
      expect(isLocalePackInstalled("zh-CN")).toBe(true);
      await actions.uninstall(buildItem("fdbase.locale.zh-cn"));

      // Install ja via HTTPS URL, then uninstall fr cleanly -> notifies community removal callback
      await installLocalePack("ja");
      expect(urlCalls[urlCalls.length - 1]).toEqual({
        url: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl,
        expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.sha256,
      });
      await actions.uninstall(buildItem("community.locale.fr"));
      expect(installedLocaleIds()).toEqual(["ja"]);
      expect(resolvedLocale()).toBe("ja");
      expect(uninstalledCommunity).toEqual(["community.locale.fr"]);

      // Also verify direct JSON install helper round-trip
      const frAgain = await installLocalePackFromJson(frJson);
      expect(frAgain.id).toBe("fr");
      setLocalePreference("zh-CN", false);
    } finally {
      clearHeadlessRemoteLocalePacks();
      setNativeBridgeForTest(null);
      resetLocalePacksForTest();
    }
  });
});

describe("Unified VS Code-Style Plugin Marketplace & Recursive Detail Page (headless)", () => {
  test("curates Recommended feed with core suites, extensions, and featured themes while excluding locale packs", () => {
    const items = mergePluginStoreCatalog({
      backendPlugins: [
        {
          id: "core.chat",
          module_id: "chat",
          name: "AI Chat",
          description: "Chat",
          driver: "builtin",
          enabled: true,
        },
        {
          id: "core.workspace",
          module_id: "workspace",
          name: "Knowledge Workspace",
          description: "Workspace",
          driver: "builtin",
          enabled: true,
        },
      ],
      extensionCatalog: [
        {
          id: "ext-custom-linter",
          name: "Custom Sidecar Linter",
          description: "Third-party sidecar",
          grade: "G1",
          driver: "sidecar",
          capabilities: ["tools"],
          ui_slots: [],
          enabled: true,
          status: "connected",
          source: "wire",
          network_policy: "none",
        },
      ],
      activeThemeSlug: "tone-paper-light",
      installedThemes: ["tone-paper-light"],
      locale: "zh-CN",
    });

    const topLevel = items.filter((item) => !item.parentId);
    const recommended = selectRecommendedPlugins(topLevel);
    expect(recommended.map((item) => item.slug)).toEqual([
      "core.chat",
      "core.workspace",
      "ext-custom-linter",
      "tone-obsidian-dark",
      "tone-slate-pro",
    ]);
    expect(recommended.some((item) => item.kind === "locale")).toBe(false);
    expect(recommended.some((item) => item.slug === "tone-paper-light")).toBe(false);

    // 4-Shelf macOS App Store Recommended curation
    const shelves = selectRecommendedShelves(items);
    expect(shelves.heroChat?.id).toBe("core.chat");
    expect(shelves.heroWorkspace?.id).toBe("core.workspace");
    expect(shelves.themes.map((tItem) => tItem.slug)).toEqual([
      "tone-paper-light",
      "tone-obsidian-dark",
      "tone-slate-pro",
    ]);
    expect(shelves.capabilities.map((c) => c.slug)).toEqual([
      "core.bots",
      "core.workflows",
      "core.tables",
      "core.calendar",
      "core.meetings",
      "ext-custom-linter",
    ]);
    expect(shelves.locales.map((l) => l.localePack?.locale)).toEqual([
      "zh-CN",
      "en",
      "zh-TW",
      "ja",
      "ko",
    ]);

    // ThemePreviewCard authentic palette resolution
    const slatePalette = resolveThemeMiniPalette(shelves.themes[2]!);
    expect(slatePalette.bg).toBe("#F9FAFC");
    expect(slatePalette.sidebar).toBe("#F1F4F8");
    expect(slatePalette.text).toBe("#1B2432");
    expect(slatePalette.accent).toBe("#355C8C");
  });

  test("renders 4-shelf macOS App Store editorial showcase on Recommended tab while preserving clean single-column list for category tabs, Search, and recursive detail views", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.waitFor("id:plugins-store-header");
    await app.waitFor("id:plugins-channel-recommended");
    await app.waitFor("id:plugins-recommended-showcase");
    expect(app.shows("id:plugins-unified-grid")).toBe(false);

    // Minimal VS Code-style filter rail: Recommended + real installable plugin categories
    expect(app.texts()).toContain("插件市场");
    expect(app.texts()).toContain("推荐");
    expect(app.texts()).not.toContain("全部");
    expect(app.texts()).toContain("核心模块");
    expect(app.texts()).toContain("扩展插件");
    expect(app.texts()).toContain("外观主题");
    expect(app.texts()).toContain("语言包");
    expect(app.texts()).toContain("已安装");

    // Redundant category heading row is omitted when not searching
    expect(app.shows("id:plugins-search-heading")).toBe(false);
    expect(app.texts()).not.toContain("全部插件");
    expect(app.texts()).not.toContain("搜索结果");

    // Strictly excluded non-plugins and legacy templates never appear
    expect(app.texts()).not.toContain("探索");
    expect(app.texts()).not.toContain("场景模板");
    expect(app.texts()).not.toContain("本机引擎");
    expect(app.texts()).not.toContain("扩展与技能");
    expect(app.texts()).not.toContain("CRM 销售商机管道");

    // Shelf 1: Dual Editorial Spotlight Hero Row (3D Glass + Pure-Native Wireframe)
    await app.waitFor("id:recommended-shelf-hero");
    await app.waitFor("id:recommended-hero-chat");
    await app.waitFor("id:recommended-hero-workspace");
    await app.waitFor("id:recommended-workspace-wireframe");
    await app.waitFor("id:plugin-card-open-core.chat");
    await app.waitFor("id:plugin-card-open-core.workspace");
    expect(app.texts()).toContain("编辑精选");
    expect(app.texts()).toContain("知识与协作");

    // Shelf 2: 3-Column ThemePreviewCard Miniature Desktop Window Gallery
    await app.waitFor("id:recommended-shelf-themes");
    await app.waitFor("id:plugin-card-tone-paper-light");
    await app.waitFor("id:plugin-theme-active-tone-paper-light");
    await app.waitFor("id:plugin-card-tone-obsidian-dark");
    await app.waitFor("id:plugin-install-tone-obsidian-dark");
    await app.waitFor("id:plugin-card-tone-slate-pro");
    await app.waitFor("id:plugin-install-tone-slate-pro");

    // Shelf 3: 2-Column Borderless Compact Capabilities & Extensions Grid
    await app.waitFor("id:recommended-shelf-capabilities");
    await app.waitFor("id:plugin-card-core.bots");
    await app.waitFor("id:plugin-card-core.workflows");
    await app.waitFor("id:plugin-card-core.tables");
    await app.waitFor("id:plugin-card-core.calendar");
    await app.waitFor("id:plugin-card-core.meetings");
    await app.waitFor("id:plugin-card-ext-custom-linter");

    // Shelf 4: 5-Column Global Language Postcard Gallery
    await app.waitFor("id:recommended-shelf-locales");
    await app.waitFor("id:recommended-locale-locale-zh-cn");
    await app.waitFor("id:recommended-locale-locale-en");
    await app.waitFor("id:recommended-locale-locale-zh-tw");
    await app.waitFor("id:recommended-locale-locale-ja");
    await app.waitFor("id:recommended-locale-locale-ko");

    // Clicking Left Hero Card opens core.chat detail view, Back returns to Recommended
    await app.press("id:plugin-card-open-core.chat");
    await app.waitFor("id:plugin-detail-view");
    expect(app.texts()).toContain("AI 助手与对话编排");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-recommended-showcase");

    // Clicking a Language Postcard opens its Notion book-style detail view
    await app.press("id:recommended-locale-locale-zh-tw");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-locale-landmark");
    expect(app.texts()).toContain("江南园林 · 月洞翠竹");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-recommended-showcase");

    // Shelf "See All" navigation switches smoothly to category single-column list tabs
    await app.press("id:recommended-see-all-themes");
    await app.waitFor("id:plugins-channel-theme");
    await app.waitFor("id:plugins-unified-grid");
    await app.waitFor("id:plugin-card-tone-paper-light");

    await app.press("id:plugins-tab-recommended");
    await app.waitFor("id:plugins-recommended-showcase");
    await app.press("id:recommended-see-all-locales");
    await app.waitFor("id:plugins-channel-locale");
    await app.waitFor("id:plugins-unified-grid");

    await app.press("id:plugins-tab-recommended");
    await app.waitFor("id:plugins-recommended-showcase");
    await app.press("id:recommended-see-all-core");
    await app.waitFor("id:plugins-channel-core");
    await app.waitFor("id:plugins-unified-grid");

    // Category tabs keep the exact same single-column unified grid and omit redundant category headings
    expect(app.shows("id:plugins-search-heading")).toBe(false);
    expect(app.texts().filter((txt) => txt === "核心模块").length).toBe(1);
    expect(app.texts()).toContain("统一知识库工作区");
    expect(app.texts()).not.toContain("Tone 纸白浅色");

    await app.press("id:plugins-tab-plugin");
    await app.waitFor("id:plugins-channel-plugin");
    await app.waitFor("id:plugins-unified-grid");
    expect(app.shows("id:plugins-search-heading")).toBe(false);
    await app.waitFor("id:plugin-card-ext-custom-linter");

    await app.press("id:plugins-tab-theme");
    await app.waitFor("id:plugins-channel-theme");
    await app.waitFor("id:plugins-unified-grid");
    expect(app.shows("id:plugins-search-heading")).toBe(false);
    await app.waitFor("id:plugin-card-tone-paper-light");
    await app.waitFor("id:plugin-install-tone-obsidian-dark");

    await app.press("id:plugins-tab-installed");
    await app.waitFor("id:plugins-channel-installed");
    await app.waitFor("id:plugins-unified-grid");
    expect(app.shows("id:plugins-search-heading")).toBe(false);
    expect(app.texts()).toContain("统一知识库工作区");
    expect(app.texts()).not.toContain("Tone 黑曜深色");

    // Recursive parent -> child navigation with identical card & detail page structure
    await app.press("id:plugins-tab-core");
    await app.press("id:plugin-card-open-core.chat");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-cover");
    await app.waitFor("id:plugin-detail-icon-stamp");
    await app.waitFor("id:plugin-detail-aura-mood");
    await app.waitFor("id:plugin-detail-showcase");
    await app.waitFor("id:plugin-detail-highlights");
    expect(app.shows("id:plugin-detail-cover-caption")).toBe(false);
    expect(app.shows("id:plugin-detail-locale-landmark")).toBe(false);
    await app.waitFor("id:plugin-detail-children");
    await app.waitFor("id:plugin-detail-config");
    await app.waitFor("id:plugin-card-core.workflows");
    await app.waitFor("id:plugin-install-core.workflows");

    // Install child plugin directly from parent detail page's uniform child card
    await app.press("id:plugin-install-core.workflows");
    await app.waitFor("text:已安装「自动化工作流」");

    // Click into child plugin -> identical detail view with parent breadcrumb and config section
    await app.press("id:plugin-card-open-core.workflows");
    await app.waitFor("id:plugin-detail-breadcrumb-parent");
    await app.waitFor("id:plugin-detail-config");
    await app.waitFor("id:plugin-detail-config-link-approvals");
    expect(app.texts()).toContain("自动化工作流");

    // Back button returns smoothly from child -> parent -> marketplace list
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugin-detail-children");
    expect(app.texts()).toContain("AI 助手与对话编排");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-channel-core");

    // Search discovers child plugins directly and displays the Search Results heading
    await app.type("id:plugins-store-search", "自动化工作流");
    await app.waitFor("id:plugins-search-results");
    await app.waitFor("id:plugins-search-heading");
    expect(app.texts()).toContain("搜索结果");
    await app.waitFor("id:plugin-card-core.workflows");
    await app.press("id:plugins-store-search-clear");
    expect(app.shows("id:plugins-search-heading")).toBe(false);

    // Core plugin detail configuration allows opening workbench route
    await app.press("id:plugin-card-open-core.workspace");
    await app.waitFor("id:plugin-detail-open-btn");
    await app.press("id:plugin-detail-open-btn");
    await app.waitFor("text:route:workspace");
  });

  test("supports unified Theme Pack install, detail-page preview & activation, uninstall, and last-theme guard", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.press("id:plugins-tab-theme");
    await app.waitFor("id:plugins-channel-theme");

    // Only tone-paper-light is installed initially -> last-theme guard disables uninstall
    expect(app.accessibility("id:plugin-uninstall-tone-paper-light")?.disabled).toBe(true);

    // Install tone-obsidian-dark via standard Install button
    await app.press("id:plugin-install-tone-obsidian-dark");
    await app.waitFor("id:plugin-uninstall-tone-obsidian-dark");

    // Open tone-obsidian-dark detail view -> matte theme header band, stamp icon, palette preview & activate inside Config section
    await app.press("id:plugin-card-open-tone-obsidian-dark");
    await app.waitFor("id:plugin-detail-cover");
    await app.waitFor("id:plugin-detail-icon-stamp");
    expect(app.shows("id:plugin-detail-cover-caption")).toBe(false);
    await app.waitFor("id:plugin-detail-palette");
    await app.waitFor("id:plugin-detail-apply-theme-btn");
    await app.press("id:plugin-detail-apply-theme-btn");
    await app.waitFor("text:theme:tone-obsidian-dark");

    // Uninstall tone-obsidian-dark from detail view -> cleanly falls back to remaining installed theme
    await app.press("id:plugin-detail-uninstall-btn");
    await app.waitFor("text:theme:tone-paper-light");
    await app.waitFor("id:plugin-detail-install-btn");
  });

  test("supports ManifestV2 permission review modal and local dev hot-reload inside overflow menu (P2-3)", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        ...buildStoreNetwork(),
        "POST */api/v1/extensions/reload*": jsonResp({ reloaded: 2 }),
      },
    });

    await app.waitFor("id:plugins-store-pane");

    // Open Sidecar detail page and open ManifestV2 Sandbox Permission Review modal
    await app.press("id:plugin-card-open-ext-custom-linter");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-permissions-btn");
    await app.press("id:plugin-detail-permissions-btn");
    await app.waitFor("id:plugin-permission-dialog");
    await app.waitFor("id:plugin-perm-network");
    await app.waitFor("id:plugin-perm-scopes");
    await app.waitFor("id:plugin-perm-slots");
    expect(app.texts()).toContain("权限审查 · Custom Sidecar Linter");
    await app.press("id:plugin-permission-cancel-btn");
    await app.press("id:plugin-detail-back");

    // Open ··· overflow menu and trigger local dev hot-reload
    await app.press("id:plugins-more-btn");
    await app.waitFor("id:plugins-hot-reload-btn");
    await app.press("id:plugins-hot-reload-btn");
    await app.waitFor("id:plugins-hot-reload-status");
    await app.waitFor("text:本地开发插件已完成热重载");
  });

  test("supports uniform HTTPS Language Pack install, detail-page activation, uninstall & re-install of zh-CN/en, active fallback, and last-locale guard", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1440,
      height: 980,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(
        makeLocaleDownloadStubs({
          [`GET ${OFFICIAL_LOCALE_CATALOG_BY_ID.ko.downloadUrl}`]: {
            status: 503,
            headers: { "content-type": "text/plain" },
            body: "service unavailable",
          },
        }),
      ),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.press("id:plugins-tab-locale");
    await app.waitFor("id:plugins-channel-locale");

    // Default installed: zh-CN & en show uniform Uninstall; zh-TW / ja / ko show uniform Install
    await app.waitFor("id:plugin-uninstall-locale-zh-cn");
    await app.waitFor("id:plugin-uninstall-locale-en");
    await app.waitFor("id:plugin-install-locale-zh-tw");
    await app.waitFor("id:plugin-install-locale-ja");
    await app.waitFor("id:plugin-install-locale-ko");

    // Failing download (HTTP 503 on ko) shows clean error toast and keeps ko uninstalled
    await app.press("id:plugin-install-locale-ko");
    await app.waitFor("text:语言包下载失败");
    await app.waitFor("id:plugin-install-locale-ko");

    // Install zh-TW via uniform card Install button -> open detail view to configure & activate
    await app.press("id:plugin-install-locale-zh-tw");
    await app.waitFor("id:plugin-uninstall-locale-zh-tw");
    await app.press("id:plugin-card-open-locale-zh-tw");
    await app.waitFor("id:plugin-detail-locale-section");
    await app.waitFor("id:plugin-detail-apply-locale-btn");
    await app.press("id:plugin-detail-apply-locale-btn");
    await app.waitFor("text:語言包");

    // Verify editorial cover, overlapping icon stamp, specimen, colophon & hidden filePath reveal
    await app.waitFor("id:plugin-detail-cover");
    await app.waitFor("id:plugin-detail-icon-stamp");
    await app.waitFor("id:plugin-detail-locale-landmark");
    await app.waitFor("id:plugin-detail-locale-specimen");
    await app.waitFor("id:plugin-detail-developer");
    await app.waitFor("id:plugin-detail-spec-developer");
    await app.waitFor("id:plugin-detail-colophon");
    await app.waitFor("id:plugin-detail-locale-glyph");
    await app.waitFor("id:plugin-detail-locale-bcp47");
    await app.waitFor("id:plugin-detail-locale-coverage");
    await app.waitFor("id:plugin-detail-locale-filepath");
    expect(app.texts()).toContain("江南园林 · 月洞翠竹");
    expect(app.texts()).toContain("繁");
    expect(app.texts().join(" ")).not.toContain("/tmp/fdbase-headless/plugins/locales/zh-TW.json");
    await app.press("id:plugin-detail-locale-filepath-reveal");
    await app.waitFor("id:plugin-detail-locale-filepath-value");
    expect(app.texts().join(" ")).toContain("/tmp/fdbase-headless/plugins/locales/zh-TW.json");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-channel-locale");

    // Uninstalled plugin detail omits duplicate "Install to configure" box while preserving specimen & colophon
    await app.press("id:plugin-card-open-locale-ja");
    await app.waitFor("id:plugin-detail-cover");
    await app.waitFor("id:plugin-detail-locale-specimen");
    await app.waitFor("id:plugin-detail-colophon");
    expect(app.shows("id:plugin-detail-config")).toBe(false);
    expect(app.shows("id:plugin-detail-config-install-btn")).toBe(false);
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-channel-locale");

    // Uninstall BOTH zh-CN and en freely -> only zh-TW remains -> last-locale guard engages
    await app.press("id:plugin-uninstall-locale-zh-cn");
    await app.waitFor("id:plugin-install-locale-zh-cn");
    await app.press("id:plugin-uninstall-locale-en");
    await app.waitFor("id:plugin-install-locale-en");
    expect(app.accessibility("id:plugin-uninstall-locale-zh-tw")?.disabled).toBe(true);

    // Detail view also enforces disabled uninstall on last remaining language pack
    await app.press("id:plugin-card-open-locale-zh-tw");
    await app.waitFor("id:plugin-detail-locale-guard");
    expect(app.accessibility("id:plugin-detail-uninstall-btn")?.disabled).toBe(true);
    await app.press("id:plugin-detail-back");

    // Re-install ja, activate in detail view, then uninstall active ja -> falls back cleanly to zh-TW
    await app.press("id:plugin-install-locale-ja");
    await app.waitFor("id:plugin-uninstall-locale-ja");
    await app.press("id:plugin-card-open-locale-ja");
    await app.press("id:plugin-detail-apply-locale-btn");
    await app.waitFor("text:言語パック");
    await app.press("id:plugin-detail-uninstall-btn");
    await app.waitFor("text:語言包");
  });
});

describe("MCP Settings Dry-Run import, 3-way merge & single-tool pruning (ZC-13)", () => {
  const existingServer: McpServerSummary = {
    id: "mcp-1",
    org_id: "org-1",
    space_id: "default",
    name: "github",
    transport: "http",
    endpoint_url: "https://old.example.com/mcp",
    command: null,
    args: [],
    has_headers_secret: true,
    enabled: true,
    allow_private: false,
    consecutive_failures: 0,
    circuit_open_until: null,
    last_error: null,
    last_healthy_at: "2027-01-01T00:00:00Z",
    discovered_tools: [
      { name: "list_issues", description: "Read issues", input_schema: {}, read_only: true },
      { name: "create_issue", description: "Write issue", input_schema: {}, read_only: false },
      { name: "delete_branch", description: "Delete branch", input_schema: {}, read_only: false },
    ],
    disabled_tools: ["delete_branch"],
    tool_stats: {
      list_issues: {
        call_count: 12,
        error_count: 0,
        avg_latency_ms: 85,
        last_latency_ms: 70,
      },
    },
    created_at: "2027-01-01T00:00:00Z",
    updated_at: "2027-01-01T00:00:00Z",
  };

  test("parses mcpServers JSON, defaults conflicts to skip, and merges vs overwrites cleanly", () => {
    const raw = JSON.stringify({
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp" },
        filesystem: { command: "npx", args: ["-y", "@mcp/fs", "/workspace"] },
      },
    });
    const parsed = parseMcpJsonImport(raw);
    expect(parsed.error).toBeNull();
    expect(parsed.entries.length).toBe(2);
    expect(parsed.entries[0]?.transport).toBe("http");
    expect(parsed.entries[1]?.transport).toBe("stdio");

    const preview = buildMcpImportDryRun(parsed.entries, [existingServer]);
    const ghRow = preview.find((r) => r.entry.name === "github");
    const fsRow = preview.find((r) => r.entry.name === "filesystem");
    expect(ghRow?.conflictStatus).toBe("conflict");
    expect(ghRow?.action).toBe("skip");
    expect(fsRow?.conflictStatus).toBe("new");
    expect(fsRow?.action).toBe("create");

    const merged = computeMergedMcpUpdate(existingServer, ghRow!.entry, "merge");
    expect(merged.endpoint_url).toBe("https://api.githubcopilot.com/mcp");
    expect(merged.disabled_tools).toEqual(["delete_branch"]);

    const overwritten = computeMergedMcpUpdate(existingServer, ghRow!.entry, "overwrite");
    expect(overwritten.endpoint_url).toBe("https://api.githubcopilot.com/mcp");
    expect(overwritten.disabled_tools).toEqual([]);

    const bad = parseMcpJsonImport("{not valid json");
    expect(bad.entries.length).toBe(0);
    expect(bad.error).not.toBeNull();
  });

  test("toggles individual disabled_tools and computes read-only tool filter", () => {
    const afterDisable = toggleDisabledTool(["delete_branch"], "create_issue", false);
    expect(afterDisable).toEqual(["create_issue", "delete_branch"]);

    const afterEnable = toggleDisabledTool(afterDisable, "delete_branch", true);
    expect(afterEnable).toEqual(["create_issue"]);

    const tools: McpDiscoveredTool[] = existingServer.discovered_tools;
    expect(keepReadOnlyToolsDisabledList(tools)).toEqual(["create_issue", "delete_branch"]);
  });
});

describe("Skills Security Scan Report & Triggers (ZC-13)", () => {
  test("parses bilingual comma triggers and groups security findings by severity", () => {
    expect(parseSkillTriggers("code-review, 周报，deploy, code-review")).toEqual([
      "code-review",
      "周报",
      "deploy",
    ]);

    const unsafeReport: SkillScanReport = {
      safe: false,
      findings: [
        {
          rule_id: "SKILL-002",
          severity: "medium",
          category: "network",
          line: 14,
          snippet: "curl https://example.com",
          description: "Unrestricted outbound fetch",
          remediation: "Restrict to allowlisted MCP tools",
        },
        {
          rule_id: "SKILL-001",
          severity: "high",
          category: "prompt_injection",
          line: 4,
          snippet: "ignore previous instructions",
          description: "Prompt override pattern detected",
          remediation: "Remove instruction override directive",
        },
        {
          rule_id: "SKILL-000",
          severity: "critical",
          category: "exfiltration",
          line: 9,
          snippet: "cat ~/.ssh/id_rsa",
          description: "Credential exfiltration attempt",
          remediation: "Remove private key read",
        },
      ],
    };

    expect(summarizeScanStatus(unsafeReport)).toBe("blocked");
    const grouped = groupSkillFindingsBySeverity(unsafeReport);
    expect(grouped.critical.length).toBe(1);
    expect(grouped.high.length).toBe(1);
    expect(grouped.medium.length).toBe(1);
    expect(grouped.low.length).toBe(0);

    expect(summarizeScanStatus({ safe: true, findings: [] })).toBe("safe");
  });
});

describe("Harness L1/L2 Diagnostics, Custom ACP CRUD & Effective Runtime (ZC-23 / ZC-32)", () => {
  test("pins built-in ZeroClaw first, orders L1 before L2 custom ACP, and validates ACP input", () => {
    const diagnostics: CliAgentDiagnostic[] = [
      {
        id: "pi",
        displayName: "Pi",
        binary: "pi",
        protocol: "acp",
        available: true,
        version: "0.9.0",
        parsedSemver: "0.9.0",
        minSupportedVersion: "0.8.0",
        isOutdated: false,
        healthStatus: "ready",
        authReady: true,
        authKind: "byok_api_key",
        byokOnlyCompliance: false,
        oauthDetectedButBlocked: false,
        diagnosticSummary: "Ready",
        installCmd: "npm i -g pi",
        upgradeCmd: "npm i -g pi@latest",
      },
      {
        id: "claude",
        displayName: "Claude Code",
        binary: "claude",
        protocol: "acp",
        available: true,
        version: "1.0.1",
        parsedSemver: "1.0.1",
        minSupportedVersion: "1.2.0",
        isOutdated: true,
        healthStatus: "outdated",
        authReady: false,
        authKind: "oauth_or_session",
        byokOnlyCompliance: true,
        oauthDetectedButBlocked: true,
        diagnosticSummary: "OAuth blocked; configure ANTHROPIC_API_KEY",
        remediationCommand: "npm i -g @anthropic-ai/claude-code@latest",
        installCmd: "npm i -g @anthropic-ai/claude-code",
        upgradeCmd: "npm i -g @anthropic-ai/claude-code@latest",
        byokEnvHint: "export ANTHROPIC_API_KEY=sk-ant-...",
      },
    ];
    const registry: HarnessAgentInfo[] = [
      { id: "custom-acp", name: "Custom ACP", tier: "L2", command: "my-acp", available: true },
      { id: "codex", name: "Codex CLI", tier: "L1", command: "codex", available: true },
    ];

    const sorted = sortHarnessEntries(diagnostics, registry);
    expect(sorted.map((s) => s.id)).toEqual(["zeroclaw", "claude", "codex", "pi", "custom-acp"]);
    expect(sorted[0]?.isBuiltin).toBe(true);
    expect(sorted[1]?.oauthDetectedButBlocked).toBe(true);
    expect(sorted[4]?.isCustomAcp).toBe(true);

    expect(validateCustomAcpInput({ id: "", name: "A", command: "cmd" })).not.toBeNull();
    expect(validateCustomAcpInput({ id: "my-acp", name: "My ACP", command: "npx" })).toBeNull();
    expect(parseArgsText("-y  @org/acp\n--stdio")).toEqual(["-y", "@org/acp", "--stdio"]);

    expect(
      isLocalCliPolicyLocked({
        id: "corp",
        name: "Corp",
        origin: "https://corp.local",
        allowLocalCli: false,
      }),
    ).toBe(true);
    expect(
      resolveComputePolicyLocks({
        id: "corp",
        name: "Corp",
        origin: "https://corp.local",
        allowComputeNode: false,
        allowLocalCli: false,
        allowLocalLlm: true,
      }),
    ).toEqual({
      computeLocked: true,
      localCliLocked: true,
      localLlmLocked: false,
      anyLocked: true,
    });
  });

  test("executes custom ACP upsert/remove, inspectEffectiveRuntime, permission rules & proxy/CA via nativeBridge", async () => {
    const customAgents: HarnessAgentInfo[] = [];
    setNativeBridgeForTest({
      harnessRegistry: async () => [...customAgents],
      harnessUpsertAgent: async (req) => {
        const saved: HarnessAgentInfo = {
          id: req.id,
          name: req.name,
          tier: req.tier ?? "L2",
          command: req.command,
          available: true,
        };
        const idx = customAgents.findIndex((a) => a.id === req.id);
        if (idx >= 0) customAgents[idx] = saved;
        else customAgents.push(saved);
        return saved;
      },
      harnessRemoveAgent: async (id) => {
        const idx = customAgents.findIndex((a) => a.id === id);
        if (idx < 0) return false;
        customAgents.splice(idx, 1);
        return true;
      },
    });

    try {
      const created = await nativeBridge.harnessUpsertAgent({
        id: "team-acp",
        name: "Team ACP",
        command: "team-acp-bin",
        args: ["--serve"],
        tier: "L2",
      });
      expect(created.id).toBe("team-acp");
      expect((await nativeBridge.harnessRegistry()).length).toBe(1);

      const snapshot = await nativeBridge.harnessInspectEffectiveRuntime({
        engine: "zeroclaw",
        cwd: "/Users/dev/repo",
        spaceId: "default",
        permissionMode: "guarded",
        mcpServers: [{ name: "github", type: "http", url: "https://mcp.example.com" }],
      });
      expect(snapshot.engine).toBe("zeroclaw");
      expect(snapshot.cwd).toBe("/Users/dev/repo");
      expect(snapshot.memoryHub.state).toBe("active");
      expect(snapshot.mcpServers.length).toBe(1);
      expect(snapshot.effectScopes.permissionMode).toBe("immediate");
      expect(snapshot.effectScopes.model).toBe("next_turn");
      expect(snapshot.effectScopes.networkProxy).toBe("reconnect_required");
      expect(formatEffectScopeLabel("immediate").length).toBeGreaterThan(0);

      expect(await nativeBridge.harnessRemoveAgent("team-acp")).toBe(true);
      expect((await nativeBridge.harnessRegistry()).length).toBe(0);

      // Trust permission rules & security pattern validation (ZC-12)
      expect(validatePermissionRulePattern("shell_prefix", "cargo test")).toBeNull();
      expect(validatePermissionRulePattern("shell_prefix", "cargo test && rm -rf /")).not.toBeNull();
      expect(validatePermissionRulePattern("shell_prefix", "ls | sh")).not.toBeNull();

      const addedRule = await nativeBridge.permissionRulesAdd({
        workspacePath: "/Users/dev/repo",
        kind: "shell_prefix",
        pattern: "cargo test",
        note: "Allow Rust tests",
      });
      expect((await nativeBridge.permissionRulesList("/Users/dev/repo")).length).toBe(1);
      expect(await nativeBridge.permissionRulesRemove(addedRule.id)).toBe(true);
      expect((await nativeBridge.permissionRulesList("/Users/dev/repo")).length).toBe(0);

      // Trusted Network Proxy & Custom CA (ZC-23)
      const initialProxy = await nativeBridge.networkProxyGet();
      const updatedProxy = await nativeBridge.networkProxySet({
        enabled: true,
        httpProxy: "http://127.0.0.1:7890",
        noProxy: "localhost,127.0.0.1",
        customCaPath: "/etc/ssl/corp-ca.pem",
      });
      expect(updatedProxy.config.enabled).toBe(true);
      expect(updatedProxy.config.customCaPath).toBe("/etc/ssl/corp-ca.pem");
      expect(updatedProxy.configEpoch).toBe(initialProxy.configEpoch + 1);
      expect(updatedProxy.effectScope).toBe("reconnect_required");
    } finally {
      setNativeBridgeForTest(null);
    }
  });
});
