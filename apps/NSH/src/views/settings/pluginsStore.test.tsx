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

describe("Plugin Marketplace icon coverage & catalog merge", () => {
  test("maps all 7 built-in core modules and 7 official Registry entries to dedicated SVG assets", () => {
    expect(CORE_PLUGIN_META.length).toBe(7);
    expect(OFFICIAL_REGISTRY_ENTRIES.length).toBe(7);
    expect(PLUGIN_MARKET_GROUP_ORDER.length).toBe(10);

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

    // Sub-capability core.agent.harness resolves to dedicated core-harness SVG (never fallback gear)
    expect(resolvePluginIconKey("core.agent.harness")).toBe("core-harness");
    expect(Boolean(PLUGIN_ICON_ASSETS["core-harness"])).toBe(true);
  });

  test("assigns every core module, registry entry, locale pack, dynamic extension, and local harness to its exact 10-group taxonomy", () => {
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
      harnesses: [
        {
          id: "claude",
          name: "Claude Code",
          tier: "L1",
          command: "claude",
          available: true,
          version: "1.0.24",
        },
      ],
      locale: "zh-CN",
    });

    const byKey = (key: string) => items.find((i) => i.id === key || i.slug === key);

    // 1. ai_agents
    expect(byKey("core.chat")?.marketGroup).toBe("ai_agents");
    expect(byKey("core.bots")?.marketGroup).toBe("ai_agents");
    expect(byKey("core.meetings")?.marketGroup).toBe("ai_agents");
    expect(byKey("skill.contract-reviewer")?.marketGroup).toBe("ai_agents");

    // 2. knowledge_docs (core.workspace absorbs core.kb)
    expect(byKey("core.workspace")?.marketGroup).toBe("knowledge_docs");
    expect(byKey("core.workspace")?.openRoute).toBe("workspace");
    expect(byKey("core.workspace")?.enabled).toBe(true);
    expect(byKey("core.workspace")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.kb")).toBeUndefined();
    expect(byKey("core.refinery")).toBeUndefined();

    // 3. data_extraction
    expect(byKey("core.tables")?.marketGroup).toBe("data_extraction");
    expect(byKey("core.tables")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.ontology")).toBeUndefined();

    // 4. team_collab
    expect(byKey("core.calendar")?.marketGroup).toBe("team_collab");
    expect(byKey("core.calendar")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.meetings")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.projects")).toBeUndefined();
    expect(byKey("core.collab")).toBeUndefined();

    // 5. integration_auto
    const workflows = byKey("core.workflows");
    expect(workflows?.marketGroup).toBe("integration_auto");
    expect(workflows?.enabled).toBe(false);
    expect(workflows?.title).toBe("自动化工作流");
    expect(workflows?.developer).toBe("FDBase 官方");
    expect(byKey("mcp.linear-sync")?.marketGroup).toBe("integration_auto");
    expect(byKey("core.connectors")).toBeUndefined();
    expect(byKey("core.channels")).toBeUndefined();

    // 6. dev_tools
    expect(byKey("ext-custom-linter")?.marketGroup).toBe("dev_tools");
    expect(byKey("core.devstudio")).toBeUndefined();
    expect(byKey("core.gitkb")).toBeUndefined();

    // 7. local_engines
    const claude = byKey("harness:claude");
    expect(claude?.kind).toBe("harness");
    expect(claude?.version).toBe("1.0.24");
    expect(claude?.developer).toBe("Anthropic");
    expect(claude?.openRoute).toBe("agent");
    expect(claude?.marketGroup).toBe("local_engines");

    // 8. templates
    expect(byKey("crm-pipeline")?.marketGroup).toBe("templates");
    expect(byKey("project-sprint")?.marketGroup).toBe("templates");
    expect(byKey("kb-wiki-ops")?.marketGroup).toBe("templates");
    expect(byKey("finance-approval")?.marketGroup).toBe("templates");

    // 9. themes
    expect(byKey("tone-paper-light")?.marketGroup).toBe("themes");
    expect(byKey("tone-obsidian-dark")?.marketGroup).toBe("themes");
    expect(byKey("tone-slate-pro")?.marketGroup).toBe("themes");

    // 10. locales (all 5 equal G0 declarative language packs)
    const zhPack = byKey("fdbase.locale.zh-cn");
    const enPack = byKey("fdbase.locale.en");
    const twPack = byKey("fdbase.locale.zh-tw");
    const jaPack = byKey("fdbase.locale.ja");
    const koPack = byKey("fdbase.locale.ko");
    expect(zhPack?.marketGroup).toBe("locales");
    expect(zhPack?.localePack?.installed).toBe(true);
    expect(zhPack?.localePack?.canUninstall).toBe(true);
    expect(enPack?.localePack?.installed).toBe(true);
    expect(enPack?.localePack?.canUninstall).toBe(true);
    expect(twPack?.localePack?.installed).toBe(false);
    expect(jaPack?.localePack?.installed).toBe(false);
    expect(koPack?.localePack?.installed).toBe(false);
    expect(jaPack?.localePack?.coveragePercent).toBe(100);

    // Last-locale guard when only 1 non-default pack remains installed
    const soloJa = mergePluginStoreCatalog({
      backendPlugins: [],
      extensionCatalog: [],
      harnesses: [],
      locale: "ja",
      installedLocales: ["ja"],
      activeLocale: "ja",
    }).find((i) => i.id === "fdbase.locale.ja");
    expect(soloJa?.localePack?.installed).toBe(true);
    expect(soloJa?.localePack?.isActive).toBe(true);
    expect(soloJa?.localePack?.canUninstall).toBe(false);

    // Third-party community disk pack (fr) merges dynamically into locales channel with local/community origin & filePath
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
      harnesses: [],
      locale: "zh-CN",
      installedLocales: ["zh-CN", "en", "fr"],
      installedPacks: [frPack],
      activeLocale: "fr",
    });
    const frItem = mergedWithCommunity.find((i) => i.id === "community.locale.fr");
    const zhOfficial = mergedWithCommunity.find((i) => i.id === "fdbase.locale.zh-cn");
    expect(zhOfficial?.originLabel).toBe("FDBase 官方 · G0 声明式语言包");
    expect(frItem?.kind).toBe("locale");
    expect(frItem?.marketGroup).toBe("locales");
    expect(frItem?.slug).toBe("locale-fr");
    expect(frItem?.title).toBe("Français");
    expect(frItem?.originLabel).toBe("本地/社区 · G0 声明式语言包");
    expect(frItem?.localePack?.isOfficial).toBe(false);
    expect(frItem?.localePack?.installed).toBe(true);
    expect(frItem?.localePack?.isActive).toBe(true);
    expect(frItem?.localePack?.canUninstall).toBe(true);
    expect(frItem?.localePack?.scriptGlyph).toBe("Fr");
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
          harnesses: [],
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

describe("Plugin Marketplace App Store UI & Detail Page (headless)", () => {
  test("renders 2-row App Store header, Discover editorial home, dedicated channels, installed view, search, and detail breadcrumbs", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.waitFor("id:plugins-store-header");
    await app.waitFor("id:plugins-discover-view");
    await app.waitFor("id:plugins-discover-hero");
    await app.waitFor("id:plugins-section-templates");
    await app.waitFor("id:plugins-section-themes");
    await app.waitFor("id:plugins-section-core-discover");
    await app.waitFor("id:plugins-section-ecosystem-discover");

    // 2-row clean header: no "全部" tab and no redundant 3rd quick-links row
    expect(app.texts()).toContain("插件市场");
    expect(app.texts()).toContain("探索");
    expect(app.texts()).toContain("核心模块");
    expect(app.texts()).toContain("扩展与技能");
    expect(app.texts()).toContain("场景模板");
    expect(app.texts()).toContain("外观主题");
    expect(app.texts()).toContain("语言包");
    expect(app.texts()).toContain("本机引擎");
    expect(app.texts()).toContain("已安装");
    expect(app.texts()).not.toContain("全部");
    expect(app.texts()).not.toContain("核心父子插件容器");

    // Editorial Hero & Shelves content
    expect(app.texts()).toContain("一键搭建 AI 协作空间");
    expect(app.texts()).toContain("连接 MCP 与本机算力");
    expect(app.texts()).toContain("CRM 销售商机管道");
    expect(app.texts()).toContain("Tone 纸白浅色");
    expect(app.texts()).toContain("Custom Sidecar Linter");

    // List cards must NOT render developer text noise
    expect(app.texts()).not.toContain("开发者：FDBase 官方");

    // Clicking "打开" on an enabled module navigates directly to its workbench route
    await app.press("id:plugin-open-route-core.workspace");
    await app.waitFor("text:route:workspace");

    // Shelf "See All ›" navigates to dedicated Templates channel
    await app.press("id:plugins-see-all-templates");
    await app.waitFor("id:plugins-section-templates");
    expect(app.texts()).toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("Tone 纸白浅色");
    expect(app.texts()).not.toContain("统一知识库工作区");

    // Channel Tab: Themes renders miniature preview cards only
    await app.press("id:plugins-tab-theme");
    await app.waitFor("id:plugins-section-themes");
    expect(app.texts()).toContain("Tone 纸白浅色");
    expect(app.texts()).not.toContain("CRM 销售商机管道");

    // Channel Tab: Core Modules shows deduplicated parent-child hierarchy
    await app.press("id:plugins-tab-core");
    await app.waitFor("id:plugins-channel-core");
    await app.waitFor("id:plugins-parent-child-hierarchy");
    expect(app.texts()).toContain("统一知识库工作区");
    expect(app.texts()).not.toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("Tone 纸白浅色");

    // Channel Tab: Extensions & Skills shows empty states for MCP/Skills + Sidecar list
    await app.press("id:plugins-tab-extensions");
    await app.waitFor("id:plugins-channel-extensions");
    await app.waitFor("id:plugins-section-mcp");
    await app.waitFor("id:plugins-section-skills");
    await app.waitFor("id:plugins-section-dev_tools");
    expect(app.texts()).toContain("Custom Sidecar Linter");

    // Channel Tab: Installed filters to active/installed items only
    await app.press("id:plugins-tab-installed");
    await app.waitFor("id:plugins-channel-installed");
    expect(app.texts()).toContain("统一知识库工作区");
    expect(app.texts()).not.toContain("CRM 销售商机管道");

    // Switch back to Discover Home
    await app.press("id:plugins-tab-discover");
    await app.waitFor("id:plugins-discover-view");

    // Open Core module detail view by clicking card body directly
    await app.press("id:plugin-card-open-core.workspace");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-breadcrumb-group");
    await app.waitFor("id:plugin-detail-developer");
    expect(app.texts()).toContain("知识与文档");
    expect(app.texts()).toContain("FDBase 官方");

    // Return to Discover Home
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-discover-view");

    // Open Local CLI Harness detail view from Local Engines channel
    await app.press("id:plugins-tab-harness");
    await app.waitFor("id:plugins-section-local_engines");
    await app.press("id:plugin-card-open-harness:claude");
    await app.waitFor("id:plugin-detail-view");
    expect(app.texts()).toContain("本机 CLI 引擎");
    expect(app.texts()).toContain("Anthropic");
    await app.press("id:plugin-detail-open-btn");
    await app.waitFor("text:route:agent");
    await app.press("id:plugin-detail-back");

    // Open Theme detail view from Discover
    await app.press("id:plugins-tab-discover");
    await app.press("id:plugin-card-open-tone-paper-light");
    await app.waitFor("id:plugin-detail-palette");
    expect(app.texts()).toContain("外观主题");
    expect(app.texts()).toContain("--background");
    await app.press("id:plugin-detail-back");

    // Open Template detail view from Discover
    await app.press("id:plugin-card-open-crm-pipeline");
    await app.waitFor("id:plugin-detail-models");
    expect(app.texts()).toContain("场景模板");
    expect(app.texts()).toContain("accounts");
    await app.press("id:plugin-detail-back");

    // Global cross-channel search finds workflows grouped under integration_auto & supports toggle
    await app.type("id:plugins-store-search", "自动化工作流");
    await app.waitFor("id:plugins-search-results");
    await app.waitFor("id:plugins-section-integration_auto");
    await app.waitFor("id:plugin-card-core.workflows");
    await app.press("id:plugin-switch-core.workflows");
    await app.waitFor("text:已启用「自动化工作流」");

    // Verify detail breadcrumb shows 集成与自动化
    await app.press("id:plugin-card-open-core.workflows");
    await app.waitFor("id:plugin-detail-view");
    expect(app.texts()).toContain("集成与自动化");

    // Return and verify advanced MCP settings link tucked inside ··· overflow menu
    await app.press("id:plugin-detail-back");
    await app.press("id:plugins-more-btn");
    await app.waitFor("id:plugins-link-mcp");
    await app.press("id:plugins-link-mcp");
    await app.waitFor("text:route:settings");
  });

  test("keeps ToneSwitch thumb high-contrast against white checked track in dark mode", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      colorScheme: "dark",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugins-tab-core");
    await app.press("id:plugins-tab-core");
    await app.waitFor("id:plugin-parent-switch-core.workspace");
    await app.waitFor("id:plugin-child-switch-core.workflows");

    const onThumbStyle = app.viewStyle("id:plugin-parent-switch-core.workspace-thumb");
    const offThumbStyle = app.viewStyle("id:plugin-child-switch-core.workflows-thumb");
    const onA11y = app.accessibility("id:plugin-parent-switch-core.workspace");
    const offA11y = app.accessibility("id:plugin-child-switch-core.workflows");
    expect(onA11y?.checked).toBe("true");
    expect(offA11y?.checked).toBe("false");
    // In dark mode: checked track is light primary (#f2f2f5ff), so thumb MUST be dark obsidian (#070708ff),
    // while unchecked track is translucent dark gray so thumb is pure white (#ffffffff).
    expect(onThumbStyle?.backgroundColor).toBe("#070708ff");
    expect(offThumbStyle?.backgroundColor).toBe("#ffffffff");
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

  test("supports full MCP server lifecycle: preset creation, tool sync, detail playground invoke, and confirmed deletion", async () => {
    const createdServer = {
      id: "srv-linear-1",
      space_id: "default",
      name: "Linear",
      transport: "http",
      endpoint_url: "https://mcp.linear.app/sse",
      args: [],
      allow_private: false,
      has_headers_secret: true,
      enabled: true,
      discovered_tools: [],
      consecutive_failures: 0,
      last_error: null,
      circuit_open_until: null,
    };
    const syncedServer = {
      ...createdServer,
      discovered_tools: [
        {
          name: "linear_list_issues",
          description: "List active Linear issues",
          read_only: true,
          input_schema: {
            type: "object",
            properties: {
              team: { type: "string" },
            },
          },
        },
      ],
    };

    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 1120,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork({
        "POST */api/v1/mcp/servers": jsonResp(createdServer, 201),
        "POST */api/v1/mcp/servers/srv-linear-1/sync": jsonResp({
          server: syncedServer,
          tools_synced: 1,
        }),
        "POST */api/v1/mcp/servers/srv-linear-1/invoke": jsonResp({
          ok: true,
          is_error: false,
          content: { issues: [{ id: "ENG-42", title: "Ship Plugin Store" }] },
        }),
        "DELETE */api/v1/mcp/servers/srv-linear-1": jsonResp({ ok: true }),
      }),
    });

    await app.waitFor("id:plugins-store-pane");

    // Open Add dropdown -> Connect MCP Server drawer
    await app.press("id:plugins-add-btn");
    await app.waitFor("id:plugins-add-mcp");
    await app.press("id:plugins-add-mcp");
    await app.waitFor("id:mcp-preset-linear");

    // Apply Linear preset and submit (create + auto sync)
    await app.press("id:mcp-preset-linear");
    await app.press("id:mcp-submit-btn");

    // Switch to Extensions & Skills channel -> created MCP card appears
    await app.press("id:plugins-tab-extensions");
    await app.waitFor("id:plugin-card-mcp.srv-linear-1");
    expect(app.texts()).toContain("Linear");

    // Open detail view and verify McpInspectorSection & Tool Playground invocation
    await app.press("id:plugin-card-open-mcp.srv-linear-1");
    await app.waitFor("id:mcp-inspector-health");
    await app.waitFor("id:mcp-tool-playground");
    await app.press("id:mcp-tool-toggle-linear_list_issues");
    await app.waitFor("id:mcp-playground-run");
    await app.press("id:mcp-playground-run");
    await app.waitFor("id:mcp-playground-output");
    expect(app.texts().some((t) => t.includes("ENG-42"))).toBe(true);

    // Confirm deletion via ToneDialog and return to extensions channel
    await app.press("id:mcp-delete-btn");
    await app.waitFor("id:mcp-delete-dialog");
    await app.press("id:mcp-delete-confirm-btn");
    await app.waitFor("id:plugins-channel-extensions");
    expect(app.texts()).not.toContain("Linear");
  });

  test("supports full AI Skill lifecycle: template preset, security scan, creation, detail rescan, and confirmed deletion", async () => {
    const createdSkill = {
      id: "sk-pr-1",
      space_id: "default",
      slug: "pr-reviewer",
      name: "PR 代码审查官",
      description: "基于工程规范审查 Pull Request 风险与边界问题",
      content_md: "# PR 代码审查官\n检查安全边界与测试覆盖。",
      triggers: ["review", "pr", "代码审查"],
      scan_status: "passed",
      enabled: true,
      created_at: "2027-01-01T00:00:00Z",
      updated_at: "2027-01-01T00:00:00Z",
    };

    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork({
        "POST */api/v1/skills/scan": jsonResp({
          safe: true,
          findings: [],
        }),
        "POST */api/v1/skills": jsonResp(createdSkill, 201),
        "DELETE */api/v1/skills/sk-pr-1": jsonResp({ ok: true }),
      }),
    });

    await app.waitFor("id:plugins-store-pane");

    // Open Add dropdown -> Create AI Skill drawer
    await app.press("id:plugins-add-btn");
    await app.waitFor("id:plugins-add-skill");
    await app.press("id:plugins-add-skill");
    await app.waitFor("id:skill-preset-pr-reviewer");

    // Clicking preset fills fields and triggers POST /skills/scan
    await app.press("id:skill-preset-pr-reviewer");
    await app.waitFor("id:skill-scan-report");
    expect(app.texts()).toContain("安全扫描通过，未检出高危规则命中。");

    // Submit creation -> card appears inside Extensions & Skills channel
    await app.press("id:skill-submit-btn");
    await app.press("id:plugins-tab-extensions");
    await app.waitFor("id:plugin-card-skill.pr-reviewer");

    // Enter detail view -> verify triggers, live rescan, and delete confirmation
    await app.press("id:plugin-card-open-skill.pr-reviewer");
    await app.waitFor("id:skill-inspector-meta");
    await app.waitFor("id:skill-inspector-content");
    expect(app.texts()).toContain("review");

    await app.press("id:skill-rescan-btn");
    await app.waitFor("id:skill-inspector-scan-result");
    expect(app.texts()).toContain("安全扫描通过，未检出高危规则命中。");

    await app.press("id:skill-delete-btn");
    await app.waitFor("id:skill-delete-dialog");
    await app.press("id:skill-delete-confirm-btn");
    await app.waitFor("id:plugins-channel-extensions");
    expect(app.texts()).not.toContain("PR 代码审查官");
  });

  test("supports one-click template deploy, Tone theme switch, hero starter bundle assembly, and dynamic 7 core count", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork({
        "POST */api/v1/fitout/import": jsonResp({
          id: "fit-crm-1",
          space_id: "default",
          pack_id: "fdbase.template.crm-pipeline",
          pack_version: "1.0.0",
          status: "applied",
          installed_at: "2027-01-01T00:00:00Z",
        }),
        "PATCH */api/v1/plugins": jsonResp({
          id: "core.calendar",
          module_id: "calendar",
          name: "Calendar & Deadlines",
          description: "Calendar",
          driver: "builtin",
          enabled: true,
        }),
      }),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.waitFor("id:plugins-starter-bundles");

    // One-click deploy template directly from Discover shelf
    await app.waitFor("id:plugin-deploy-crm-pipeline");
    await app.press("id:plugin-deploy-crm-pipeline");
    await app.waitFor("text:已在当前空间部署模板「CRM 销售商机管道」");
    await app.waitFor("id:plugin-open-route-crm-pipeline");

    // One-click apply Tone theme directly from Discover miniature swatch card
    await app.waitFor("id:plugin-apply-theme-tone-obsidian-dark");
    await app.press("id:plugin-apply-theme-tone-obsidian-dark");
    await app.waitFor("text:theme:tone-obsidian-dark");
    await app.waitFor("id:plugin-theme-active-tone-obsidian-dark");

    // One-click apply AI Starter Bundle directly from Hero Card
    await app.waitFor("id:starter-bundle-apply-team-knowledge-ops");
    await app.press("id:starter-bundle-apply-team-knowledge-ops");
    await app.waitFor("text:已装配方案「团队知识与会议中枢」（启用 1 个模块，部署 1 个模板）");

    // Verify dynamic 7 core count in ··· Overflow Popover
    await app.press("id:plugins-more-btn");
    await app.waitFor("id:plugins-source-core-count");
    expect(app.texts().some((t) => t.endsWith("/ 7"))).toBe(true);
  });

  test("supports equal HTTPS Language Pack install, failure toast without faking install, live switch, uninstall & re-install of zh-CN/en, active fallback, and last-locale guard", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(
        makeLocaleDownloadStubs({
          // Simulate offline / HTTP 503 for Korean to prove UI never fakes install on failure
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
    await app.waitFor("id:plugins-section-locales");
    await app.waitFor("id:plugins-locale-import-btn");

    // Default installed: zh-CN (active) & en; zh-TW / ja / ko available for install
    await app.waitFor("id:plugin-locale-active-locale-zh-cn");
    await app.waitFor("id:plugin-uninstall-locale-locale-zh-cn");
    await app.waitFor("id:plugin-apply-locale-locale-en");
    await app.waitFor("id:plugin-uninstall-locale-locale-en");
    await app.waitFor("id:plugin-install-locale-locale-zh-tw");
    await app.waitFor("id:plugin-install-locale-locale-ja");
    await app.waitFor("id:plugin-install-locale-locale-ko");

    // Failing download (HTTP 503 on ko) shows clean error toast and keeps ko uninstalled
    await app.press("id:plugin-install-locale-locale-ko");
    await app.waitFor("text:语言包下载失败");
    await app.waitFor("id:plugin-install-locale-locale-ko");
    expect(app.shows("id:plugin-apply-locale-locale-ko")).toBe(false);

    // Install zh-TW over HTTPS stub & switch live
    await app.press("id:plugin-install-locale-locale-zh-tw");
    await app.waitFor("id:plugin-apply-locale-locale-zh-tw");
    await app.press("id:plugin-apply-locale-locale-zh-tw");
    await app.waitFor("id:plugin-locale-active-locale-zh-tw");
    await app.waitFor("text:語言包");

    // Open zh-TW detail view and verify specimen, glyph, BCP 47, coverage, source URL, SHA-256, and hidden disk filePath
    await app.press("id:plugin-card-open-locale-zh-tw");
    await app.waitFor("id:plugin-detail-locale-section");
    await app.waitFor("id:plugin-detail-locale-glyph");
    await app.waitFor("id:plugin-detail-locale-bcp47");
    await app.waitFor("id:plugin-detail-locale-coverage");
    await app.waitFor("id:plugin-detail-locale-source-url");
    await app.waitFor("id:plugin-detail-locale-sha256");
    await app.waitFor("id:plugin-detail-locale-filepath");
    expect(app.texts()).toContain("繁");
    expect(app.texts()).toContain("zh-TW");
    expect(app.texts()).toContain("你好，世界");
    expect(app.texts().some((txt) => txt.includes("100%"))).toBe(true);
    // Raw disk path & HTTPS source URL are concealed by SettingsHiddenDetail until revealed on demand
    expect(app.texts().join(" ")).not.toContain("/tmp/fdbase-headless/plugins/locales/zh-TW.json");
    expect(app.texts().join(" ")).not.toContain(OFFICIAL_LOCALE_CATALOG_BY_ID["zh-TW"].downloadUrl);
    await app.press("id:plugin-detail-locale-filepath-reveal");
    await app.waitFor("id:plugin-detail-locale-filepath-value");
    expect(app.texts().join(" ")).toContain("/tmp/fdbase-headless/plugins/locales/zh-TW.json");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-locales");

    // Uninstall BOTH zh-CN and en freely (proving zero built-in privilege!)
    await app.press("id:plugin-uninstall-locale-locale-zh-cn");
    await app.waitFor("id:plugin-install-locale-locale-zh-cn");
    await app.press("id:plugin-uninstall-locale-locale-en");
    await app.waitFor("id:plugin-install-locale-locale-en");

    // Only zh-TW remains -> uninstall is blocked by lastLocaleGuard (full copy lives in detail view)
    const guardA11y = app.accessibility("id:plugin-uninstall-locale-locale-zh-tw");
    expect(guardA11y?.disabled).toBe(true);

    // Detail view surfaces last-locale guard banner & disabled uninstall button
    await app.press("id:plugin-card-open-locale-zh-tw");
    await app.waitFor("id:plugin-detail-locale-guard");
    expect(app.texts().some((txt) => txt.includes("至少需保留一種介面語言"))).toBe(true);
    expect(app.accessibility("id:plugin-detail-uninstall-locale-btn")?.disabled).toBe(true);
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-locales");

    // Re-install zh-CN via HTTPS download after uninstalling it, then uninstall again cleanly
    await app.press("id:plugin-install-locale-locale-zh-cn");
    await app.waitFor("id:plugin-apply-locale-locale-zh-cn");
    await app.press("id:plugin-uninstall-locale-locale-zh-cn");
    await app.waitFor("id:plugin-install-locale-locale-zh-cn");

    // Install ja, activate ja, then uninstall active ja -> smoothly falls back to zh-TW
    await app.press("id:plugin-install-locale-locale-ja");
    await app.waitFor("id:plugin-apply-locale-locale-ja");
    await app.press("id:plugin-apply-locale-locale-ja");
    await app.waitFor("id:plugin-locale-active-locale-ja");
    await app.waitFor("text:言語パック");
    await app.press("id:plugin-uninstall-locale-locale-ja");
    await app.waitFor("id:plugin-locale-active-locale-zh-tw");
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
