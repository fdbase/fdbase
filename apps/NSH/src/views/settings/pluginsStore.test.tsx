/**
 * Unit & headless UI integration tests for the ZCode-aligned Plugin Marketplace & Detail View.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { nativeBridge, setNativeBridgeForTest } from "../../lib/native";
import {
  CORE_PLUGIN_META,
  mergePluginStoreCatalog,
  OFFICIAL_REGISTRY_ENTRIES,
  PLUGIN_MARKET_GROUP_ORDER,
} from "../../lib/pluginCatalog";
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
    "GET */api/v1/mcp/servers*": jsonResp({ servers: [] }),
    "GET */api/v1/skills*": jsonResp({ skills: [] }),
    "GET */api/v1/fitout/installs*": jsonResp({ installs: [] }),
    "PATCH */api/v1/plugins": jsonResp({
      id: "core.collab",
      module_id: "collab",
      name: "Collab",
      description: "Collab",
      driver: "builtin",
      enabled: true,
    }),
    ...overrides,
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

    // Return and verify direct navigation links to MCP / Skills / Harness settings sections
    await app.press("id:plugin-detail-back");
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

    // Card and dynamic MCP tab appear in marketplace
    await app.waitFor("id:plugin-card-mcp.srv-linear-1");
    await app.waitFor("id:plugins-tab-mcp");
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

    // Confirm deletion via ToneDialog and return to marketplace
    await app.press("id:mcp-delete-btn");
    await app.waitFor("id:mcp-delete-dialog");
    await app.press("id:mcp-delete-confirm-btn");
    await app.waitFor("id:plugins-section-ai_agents");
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

    // Submit creation -> card & dynamic Skill tab appear
    await app.press("id:skill-submit-btn");
    await app.waitFor("id:plugin-card-skill.pr-reviewer");
    await app.waitFor("id:plugins-tab-skill");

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
    await app.waitFor("id:plugins-section-ai_agents");
    expect(app.texts()).not.toContain("PR 代码审查官");
  });

  test("supports one-click template deploy, Tone theme switch, starter bundle assembly, and dynamic 16 core count", async () => {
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
          id: "core.projects",
          module_id: "projects",
          name: "Projects",
          description: "Projects",
          driver: "builtin",
          enabled: true,
        }),
      }),
    });

    await app.waitFor("id:plugins-store-pane");
    await app.waitFor("id:plugins-starter-bundles");

    // One-click deploy template directly from marketplace card
    await app.waitFor("id:plugin-deploy-crm-pipeline");
    await app.press("id:plugin-deploy-crm-pipeline");
    await app.waitFor("text:已在当前空间部署模板「CRM 销售商机管道」");
    await app.waitFor("id:plugin-open-route-crm-pipeline");

    // One-click apply Tone theme directly from marketplace card
    await app.waitFor("id:plugin-apply-theme-tone-obsidian-dark");
    await app.press("id:plugin-apply-theme-tone-obsidian-dark");
    await app.waitFor("text:theme:tone-obsidian-dark");
    await app.waitFor("id:plugin-theme-active-tone-obsidian-dark");

    // One-click apply AI Starter Bundle (enables disabled core.collab + deploys kb-wiki-ops)
    await app.waitFor("id:starter-bundle-apply-team-knowledge-ops");
    await app.press("id:starter-bundle-apply-team-knowledge-ops");
    await app.waitFor("text:已装配方案「团队知识与会议中枢」（启用 1 个模块，部署 1 个模板）");

    // Verify dynamic 16 core count in Source Popover (no hardcoded 15)
    await app.press("id:plugins-source-btn");
    await app.waitFor("id:plugins-source-core-count");
    expect(app.texts().some((t) => t.endsWith("/ 16"))).toBe(true);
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
