/**
 * Unit & headless UI integration tests for the ZCode-aligned Plugin Marketplace & Detail View.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  CORE_PLUGIN_META,
  mergePluginStoreCatalog,
  OFFICIAL_REGISTRY_ENTRIES,
} from "../../lib/pluginCatalog";
import { PLUGIN_ICON_ASSETS, resolvePluginIconKey } from "../../ui/PluginIcon";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildStoreNetwork(): Record<string, StubResponse> {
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
          id: "core.kb",
          module_id: "kb",
          name: "Knowledge Base",
          description: "KB",
          driver: "builtin",
          enabled: true,
        },
        {
          id: "core.collab",
          module_id: "collab",
          name: "Collab",
          description: "Collab",
          driver: "builtin",
          enabled: false,
        },
      ],
    }),
    "GET */api/v1/extensions/catalog*": jsonResp({
      admin_visible_g3_included: false,
      items: [
        {
          id: "ext-office-refinery",
          name: "Office Refinery",
          description: "Pure-Rust Office parser",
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
    "PATCH */api/v1/plugins": jsonResp({
      id: "core.collab",
      module_id: "collab",
      name: "Collab",
      description: "Collab",
      driver: "builtin",
      enabled: true,
    }),
  };
}

describe("Plugin Marketplace icon coverage & catalog merge", () => {
  test("maps all 15 built-in core modules and 10 official Registry entries to dedicated SVG assets", () => {
    expect(CORE_PLUGIN_META.length).toBe(15);
    expect(OFFICIAL_REGISTRY_ENTRIES.length).toBe(10);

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
  });

  test("merges live backend plugins, connected Wire v2 sidecars, and local CLI harnesses with developer & openRoute", () => {
    const items = mergePluginStoreCatalog({
      backendPlugins: [
        {
          id: "core.collab",
          module_id: "collab",
          name: "Collab",
          description: "Collab",
          driver: "builtin",
          enabled: false,
        },
      ],
      extensionCatalog: [
        {
          id: "ext-office-refinery",
          name: "Office Refinery",
          description: "Office parser",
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

    const collab = items.find((i) => i.id === "core.collab");
    expect(collab?.enabled).toBe(false);
    expect(collab?.title).toBe("协同评论与批注");
    expect(collab?.developer).toBe("FDBase 官方");
    expect(collab?.marketGroup).toBe("apps");

    const kb = items.find((i) => i.id === "core.kb");
    expect(kb?.openRoute).toBe("pages");

    const office = items.find((i) => i.slug === "ext-office-refinery");
    expect(office?.status).toBe("connected");
    expect(office?.tools?.length).toBe(4);
    expect(office?.developer).toBe("FDBase 官方");
    expect(office?.marketGroup).toBe("docs_data");

    const claude = items.find((i) => i.id === "harness:claude");
    expect(claude?.kind).toBe("harness");
    expect(claude?.version).toBe("1.0.24");
    expect(claude?.developer).toBe("Anthropic");
    expect(claude?.openRoute).toBe("agent");
    expect(claude?.marketGroup).toBe("dev_auto");
  });
});

describe("Plugin Marketplace UI & Detail Page (headless)", () => {
  test("renders ZCode marketplace sections, manage mode, open route, capsule filters, search, and detail developer info", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.waitFor("id:plugins-section-apps");
    await app.waitFor("id:plugins-section-docs-data");
    await app.waitFor("id:plugins-section-dev-auto");
    await app.waitFor("id:plugins-section-templates-themes");

    expect(app.texts()).toContain("插件市场");
    expect(app.texts()).toContain("应用插件");
    expect(app.texts()).toContain("文档与数据");
    expect(app.texts()).toContain("开发者与自动化");
    expect(app.texts()).toContain("模板与主题");
    expect(app.texts()).toContain("Office 文档解析与生成引擎");
    expect(app.texts()).toContain("CRM 销售商机管道");
    expect(app.texts()).toContain("Tone 纸白浅色");

    // List cards must NOT render developer text noise
    expect(app.texts()).not.toContain("开发者：FDBase 官方");

    // Clicking "打开" on an enabled module navigates directly to its workbench route
    await app.press("id:plugin-open-route-core.kb");
    await app.waitFor("text:route:pages");

    // Toggle "插件管理" mode filters out disabled & uninstalled items
    await app.press("id:plugins-manage-toggle");
    await app.waitFor("text:返回市场");
    expect(app.texts()).not.toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("协同评论与批注");
    expect(app.texts()).toContain("AI 知识馆");

    // Switch back to Marketplace mode
    await app.press("id:plugins-manage-toggle");
    await app.waitFor("text:插件管理");
    await app.waitFor("id:plugins-section-templates-themes");

    // Capsule filter: Templates & Themes
    await app.press("id:plugins-tab-templates_themes");
    expect(app.texts()).toContain("CRM 销售商机管道");
    expect(app.texts()).toContain("Tone 纸白浅色");
    expect(app.texts()).not.toContain("AI 知识馆");

    // Back to All
    await app.press("id:plugins-tab-all");
    await app.waitFor("id:plugins-section-apps");

    // Open Sidecar Extension detail view and verify developer, tools & CLI install command
    await app.press("id:plugin-card-open-ext-office-refinery");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-developer");
    await app.waitFor("id:plugin-detail-tools");
    await app.waitFor("id:plugin-detail-install-box");
    expect(app.texts()).toContain("开发者：FDBase 官方 · Apache-2.0");
    expect(app.texts()).toContain("FDBase 官方");
    expect(app.texts()).toContain("office_parse_docir");
    expect(app.texts()).toContain("fdbase plugin install ext-office-refinery");

    // Return to Marketplace Home
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-apps");

    // Open Local CLI Harness detail view and verify developer (Anthropic) & Open CTA
    await app.press("id:plugin-more-harness:claude");
    await app.waitFor("id:plugin-detail-view");
    expect(app.texts()).toContain("Anthropic");
    await app.press("id:plugin-detail-open-btn");
    await app.waitFor("text:route:agent");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-apps");

    // Open Theme detail view and verify palette preview
    await app.press("id:plugin-card-open-tone-paper-light");
    await app.waitFor("id:plugin-detail-palette");
    expect(app.texts()).toContain("--background");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-apps");

    // Open Template detail view and verify data models
    await app.press("id:plugin-card-open-crm-pipeline");
    await app.waitFor("id:plugin-detail-models");
    expect(app.texts()).toContain("accounts");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-apps");

    // Toggle a built-in core module switch
    await app.press("id:plugin-switch-core.collab");
    await app.waitFor("text:已启用「协同评论与批注」");

    // Filter by search query
    await app.type("id:plugins-store-search", "Webhook");
    await app.waitFor("id:plugin-card-ext-webhook-ingest");
    expect(app.texts()).toContain("通用签名 Webhook 接入");
  });

  test("keeps ToneSwitch thumb high-contrast against white checked track in dark mode", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      colorScheme: "dark",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugin-switch-core.kb");
    await app.waitFor("id:plugin-switch-core.collab");

    const onThumbStyle = app.viewStyle("id:plugin-switch-core.kb-thumb");
    const offThumbStyle = app.viewStyle("id:plugin-switch-core.collab-thumb");
    const onA11y = app.accessibility("id:plugin-switch-core.kb");
    const offA11y = app.accessibility("id:plugin-switch-core.collab");
    expect(onA11y?.checked).toBe("true");
    expect(offA11y?.checked).toBe("false");
    // In dark mode: checked track is white (#ffffffff), so thumb MUST be dark (#000000ff),
    // while unchecked track is translucent dark gray so thumb is pure white (#ffffffff).
    expect(onThumbStyle?.backgroundColor).toBe("#000000ff");
    expect(offThumbStyle?.backgroundColor).toBe("#ffffffff");
  });
});
