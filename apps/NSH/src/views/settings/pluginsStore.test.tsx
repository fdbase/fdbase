/**
 * Unit & headless UI integration tests for the ZCode-aligned Plugin Marketplace & Detail View.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  CORE_PLUGIN_META,
  mergePluginStoreCatalog,
  OFFICIAL_REGISTRY_ENTRIES,
  PLUGIN_MARKET_GROUP_ORDER,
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
  test("maps all 16 built-in core modules and 10 official Registry entries to dedicated SVG assets", () => {
    expect(CORE_PLUGIN_META.length).toBe(16);
    expect(OFFICIAL_REGISTRY_ENTRIES.length).toBe(10);
    expect(PLUGIN_MARKET_GROUP_ORDER.length).toBe(9);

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

  test("assigns every core module, registry entry, dynamic extension, and local harness to its exact 9-group taxonomy", () => {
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

    // 2. knowledge_docs
    expect(byKey("core.workspace")?.marketGroup).toBe("knowledge_docs");
    expect(byKey("core.workspace")?.openRoute).toBe("workspace");
    expect(byKey("core.workspace")?.enabled).toBe(true);
    expect(byKey("core.workspace")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.kb")?.marketGroup).toBe("knowledge_docs");
    expect(byKey("core.kb")?.openRoute).toBe("workspace");
    expect(byKey("core.kb")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.refinery")?.marketGroup).toBe("knowledge_docs");
    expect(byKey("ext-office-refinery")?.marketGroup).toBe("knowledge_docs");
    expect(byKey("ext-office-refinery")?.status).toBe("connected");
    expect(byKey("ext-office-refinery")?.tools?.length).toBe(4);
    expect(byKey("ext-office-refinery")?.developer).toBe("FDBase 官方");

    // 3. data_extraction
    expect(byKey("core.tables")?.marketGroup).toBe("data_extraction");
    expect(byKey("core.tables")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.ontology")?.marketGroup).toBe("data_extraction");
    expect(byKey("ext-matrix-extractor")?.marketGroup).toBe("data_extraction");

    // 4. team_collab
    expect(byKey("core.projects")?.marketGroup).toBe("team_collab");
    expect(byKey("core.projects")?.enabled).toBe(false);
    expect(byKey("core.projects")?.title).toBe("研发工单 / Issue 追踪");
    expect(byKey("core.projects")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.calendar")?.marketGroup).toBe("team_collab");
    expect(byKey("core.calendar")?.uiSlots).toContain("workspace_node");
    expect(byKey("core.meetings")?.uiSlots).toContain("workspace_node");
    const collab = byKey("core.collab");
    expect(collab?.enabled).toBe(false);
    expect(collab?.title).toBe("协同评论与批注");
    expect(collab?.developer).toBe("FDBase 官方");
    expect(collab?.marketGroup).toBe("team_collab");

    // 5. integration_auto
    expect(byKey("core.workflows")?.marketGroup).toBe("integration_auto");
    expect(byKey("core.connectors")?.marketGroup).toBe("integration_auto");
    expect(byKey("core.channels")?.marketGroup).toBe("integration_auto");
    expect(byKey("ext-webhook-ingest")?.marketGroup).toBe("integration_auto");
    expect(byKey("mcp.linear-sync")?.marketGroup).toBe("integration_auto");

    // 6. dev_tools
    expect(byKey("core.devstudio")?.marketGroup).toBe("dev_tools");
    expect(byKey("core.gitkb")?.marketGroup).toBe("dev_tools");
    expect(byKey("ext-custom-linter")?.marketGroup).toBe("dev_tools");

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
  });
});

describe("Plugin Marketplace UI & Detail Page (headless)", () => {
  test("renders 9 business sections, orthogonal tabs, preserved groups when filtering, manage mode, search, and detail breadcrumbs", async () => {
    const app = await open("./PluginsStoreTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildStoreNetwork(),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.waitFor("id:plugins-section-ai_agents");
    await app.waitFor("id:plugins-section-knowledge_docs");
    await app.waitFor("id:plugins-section-data_extraction");
    await app.waitFor("id:plugins-section-team_collab");
    await app.waitFor("id:plugins-section-integration_auto");
    await app.waitFor("id:plugins-section-dev_tools");
    await app.waitFor("id:plugins-section-local_engines");
    await app.waitFor("id:plugins-section-templates");
    await app.waitFor("id:plugins-section-themes");

    expect(app.texts()).toContain("插件市场");
    expect(app.texts()).toContain("AI 与智能体");
    expect(app.texts()).toContain("知识与文档");
    expect(app.texts()).toContain("数据与提取");
    expect(app.texts()).toContain("日程与协作");
    expect(app.texts()).toContain("集成与自动化");
    expect(app.texts()).toContain("开发者工具");
    expect(app.texts()).toContain("本机 CLI 引擎");
    expect(app.texts()).toContain("场景模板");
    expect(app.texts()).toContain("外观主题");
    expect(app.texts()).toContain("Office 文档解析与生成引擎");
    expect(app.texts()).toContain("CRM 销售商机管道");
    expect(app.texts()).toContain("Tone 纸白浅色");

    // List cards must NOT render developer text noise
    expect(app.texts()).not.toContain("开发者：FDBase 官方");

    // Clicking "打开" on an enabled module navigates directly to its workbench route
    await app.press("id:plugin-open-route-core.kb");
    await app.waitFor("text:route:workspace");

    // Orthogonal Capsule Tab: Templates (only templates, not themes or core)
    await app.press("id:plugins-tab-template");
    await app.waitFor("id:plugins-section-templates");
    expect(app.texts()).toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("Tone 纸白浅色");
    expect(app.texts()).not.toContain("AI 知识馆");

    // Orthogonal Capsule Tab: Themes (only themes, not templates)
    await app.press("id:plugins-tab-theme");
    await app.waitFor("id:plugins-section-themes");
    expect(app.texts()).toContain("Tone 纸白浅色");
    expect(app.texts()).not.toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("AI 知识馆");

    // Capsule Tab: Core Modules preserves all 6 core business group sections (never flattened)
    await app.press("id:plugins-tab-core");
    await app.waitFor("id:plugins-section-ai_agents");
    await app.waitFor("id:plugins-section-knowledge_docs");
    await app.waitFor("id:plugins-section-data_extraction");
    await app.waitFor("id:plugins-section-team_collab");
    await app.waitFor("id:plugins-section-integration_auto");
    await app.waitFor("id:plugins-section-dev_tools");
    expect(app.texts()).not.toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("Tone 纸白浅色");
    expect(app.texts()).not.toContain("Claude Code");

    // Toggle "插件管理" mode filters out disabled & uninstalled items and hides template/theme tabs
    await app.press("id:plugins-manage-toggle");
    await app.waitFor("text:返回市场");
    expect(app.texts()).not.toContain("CRM 销售商机管道");
    expect(app.texts()).not.toContain("协同评论与批注");
    expect(app.texts()).toContain("AI 知识馆");

    // Switch back to Marketplace mode
    await app.press("id:plugins-manage-toggle");
    await app.waitFor("text:插件管理");
    await app.waitFor("id:plugins-section-templates");
    await app.waitFor("id:plugins-section-themes");

    // Open Sidecar Extension detail view and verify fine-grained breadcrumb, developer, tools & CLI install command
    await app.press("id:plugin-card-open-ext-office-refinery");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-breadcrumb-group");
    await app.waitFor("id:plugin-detail-developer");
    await app.waitFor("id:plugin-detail-tools");
    await app.waitFor("id:plugin-detail-install-box");
    expect(app.texts()).toContain("知识与文档");
    expect(app.texts()).toContain("开发者：FDBase 官方 · Apache-2.0");
    expect(app.texts()).toContain("FDBase 官方");
    expect(app.texts()).toContain("office_parse_docir");
    expect(app.texts()).toContain("fdbase plugin install ext-office-refinery");

    // Return to Marketplace Home
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-ai_agents");

    // Open Local CLI Harness detail view and verify breadcrumb (本机 CLI 引擎), developer (Anthropic) & Open CTA
    await app.press("id:plugin-more-harness:claude");
    await app.waitFor("id:plugin-detail-view");
    expect(app.texts()).toContain("本机 CLI 引擎");
    expect(app.texts()).toContain("Anthropic");
    await app.press("id:plugin-detail-open-btn");
    await app.waitFor("text:route:agent");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-ai_agents");

    // Open Theme detail view and verify breadcrumb (外观主题) & palette preview
    await app.press("id:plugin-card-open-tone-paper-light");
    await app.waitFor("id:plugin-detail-palette");
    expect(app.texts()).toContain("外观主题");
    expect(app.texts()).toContain("--background");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-ai_agents");

    // Open Template detail view and verify breadcrumb (场景模板) & data models
    await app.press("id:plugin-card-open-crm-pipeline");
    await app.waitFor("id:plugin-detail-models");
    expect(app.texts()).toContain("场景模板");
    expect(app.texts()).toContain("accounts");
    await app.press("id:plugin-detail-back");
    await app.waitFor("id:plugins-section-ai_agents");

    // Toggle a built-in core module switch
    await app.press("id:plugin-switch-core.collab");
    await app.waitFor("text:已启用「协同评论与批注」");

    // Filter by search query (still grouped under integration_auto)
    await app.type("id:plugins-store-search", "Webhook");
    await app.waitFor("id:plugins-section-integration_auto");
    await app.waitFor("id:plugin-card-ext-webhook-ingest");
    expect(app.texts()).toContain("通用签名 Webhook 接入");

    // Verify Webhook detail breadcrumb shows 集成与自动化
    await app.press("id:plugin-card-open-ext-webhook-ingest");
    await app.waitFor("id:plugin-detail-view");
    expect(app.texts()).toContain("集成与自动化");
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

  test("supports ManifestV2 permission review modal, local dev hot-reload, and external browser/IM plugin guide (P2-3)", async () => {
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
    await app.waitFor("id:plugins-external-guide");
    expect(app.texts()).toContain("外部插件接入指南 · 已登录浏览器与 IM 渠道");
    expect(app.texts()).toContain("外部已登录浏览器 (MCP / CDP)");
    expect(app.texts()).toContain("IM 渠道桥接与本地热重载开发");

    // Trigger local dev hot-reload button and verify status indicator updates
    await app.press("id:plugins-hot-reload-btn");
    await app.waitFor("id:plugins-hot-reload-status");
    await app.waitFor("text:本地开发插件已完成热重载");

    // Open Sidecar detail page and open ManifestV2 Sandbox Permission Review modal
    await app.press("id:plugin-card-open-ext-office-refinery");
    await app.waitFor("id:plugin-detail-view");
    await app.waitFor("id:plugin-detail-permissions-btn");
    await app.press("id:plugin-detail-permissions-btn");
    await app.waitFor("id:plugin-permission-dialog");
    await app.waitFor("id:plugin-perm-network");
    await app.waitFor("id:plugin-perm-scopes");
    await app.waitFor("id:plugin-perm-slots");
    expect(app.texts()).toContain("ManifestV2 权限审查 · Office 文档解析与生成引擎");
    await app.press("id:plugin-permission-cancel-btn");
  });
});
