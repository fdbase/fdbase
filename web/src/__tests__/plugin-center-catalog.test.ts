import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatArtifactTargets,
  humanizeSlotKey,
  humanizeTierKey,
  localizedDesc,
  localizedTitle,
  matchesCatalogSearch,
  matchesCategoryFilter,
  resolveCatalogStatusKind,
  resolvePluginLogoKey,
} from "../components/dev-studio/plugin-center-utils.ts";
import { en } from "../lib/locales/en.ts";
import { zhCN } from "../lib/locales/zh-CN.ts";
import type { ExtensionCatalogItem } from "../types/extensions.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

const OFFICIAL_CATALOG_ITEMS: ExtensionCatalogItem[] = [
  // 7 official IM channels (incl. channel-slack)
  {
    slug: "channel-dingtalk",
    id: "fdbase.channel-dingtalk",
    name: "DingTalk",
    name_zh: "钉钉",
    description: "Query data and approve actions directly inside DingTalk chats.",
    description_zh: "在钉钉群里查数与审批。",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "dingtalk",
    certification: "gold",
    egress_domains: ["oapi.dingtalk.com", "api.dingtalk.com"],
    artifacts: {
      fdbpkg_by_arch: {
        "darwin-arm64": {
          url: "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-dingtalk-0.8.0-darwin-arm64.fdbpkg",
        },
        "linux-amd64": {
          url: "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-dingtalk-0.8.0-linux-amd64.fdbpkg",
        },
        "linux-arm64": {
          url: "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-dingtalk-0.8.0-linux-arm64.fdbpkg",
        },
      },
      oci: { image: "ghcr.io/fdbase/channel-plugin:0.8.0" },
    },
    slots: ["channel"],
  },
  {
    slug: "channel-discord",
    id: "fdbase.channel-discord",
    name: "Discord",
    name_zh: "Discord",
    description: "Run AI queries and handle team approvals inside Discord channels.",
    description_zh: "在 Discord 频道接入 AI 与审批。",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "discord",
    certification: "gold",
    slots: ["channel"],
  },
  {
    slug: "channel-slack",
    id: "fdbase.channel-slack",
    name: "Slack",
    name_zh: "Slack",
    description: "Query business data, run workflows, and approve requests in Slack.",
    description_zh: "在 Slack 查数据、跑流程、批申请。",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "slack",
    certification: "gold",
    egress_domains: ["slack.com", "hooks.slack.com", "files.slack.com"],
    artifacts: {
      fdbpkg_by_arch: {
        "darwin-arm64": {
          url: "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-slack-0.8.0-darwin-arm64.fdbpkg",
        },
        "linux-amd64": {
          url: "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-slack-0.8.0-linux-amd64.fdbpkg",
        },
        "linux-arm64": {
          url: "https://github.com/fdbase/plugins/releases/download/v0.8.0/channel-slack-0.8.0-linux-arm64.fdbpkg",
        },
      },
      oci: { image: "ghcr.io/fdbase/channel-plugin:0.8.0" },
    },
    slots: ["channel"],
  },
  {
    slug: "channel-teams",
    id: "fdbase.channel-teams",
    name: "Microsoft Teams",
    name_zh: "Microsoft Teams",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "teams",
    certification: "gold",
    slots: ["channel"],
  },
  {
    slug: "channel-telegram",
    id: "fdbase.channel-telegram",
    name: "Telegram",
    name_zh: "Telegram",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "telegram",
    certification: "gold",
    slots: ["channel"],
  },
  {
    slug: "channel-wechat-clawbot",
    id: "fdbase.channel-wechat-clawbot",
    name: "WeChat",
    name_zh: "微信",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "wechat_clawbot",
    certification: "gold",
    slots: ["channel"],
  },
  {
    slug: "channel-whatsapp-cloud",
    id: "fdbase.channel-whatsapp-cloud",
    name: "WhatsApp",
    name_zh: "WhatsApp",
    version: "0.8.0",
    category: "channel",
    species: "plugin",
    tier: "sidecar",
    provider: "whatsapp_cloud",
    certification: "gold",
    slots: ["channel"],
  },
  // 3 official KB connectors
  {
    slug: "ext-conn-feishu-docs",
    id: "fdbase.ext-conn-feishu-docs",
    name: "Feishu Docs",
    name_zh: "飞书文档",
    description: "Sync Feishu docs and wikis with permissions intact for grounded AI answers.",
    description_zh: "同步飞书文档与知识库，继承原权限。",
    version: "0.8.0",
    category: "connector",
    species: "plugin",
    tier: "sidecar",
    certification: "gold",
    egress_domains: ["open.feishu.cn", "open.larksuite.com"],
    slots: ["connector"],
    connected: false,
    enabled: false,
  },
  {
    slug: "ext-conn-notion",
    id: "fdbase.ext-conn-notion",
    name: "Notion",
    name_zh: "Notion",
    description: "Sync Notion pages and databases so team knowledge stays ready for AI.",
    description_zh: "同步 Notion 页面与数据库。",
    version: "0.8.0",
    category: "connector",
    species: "plugin",
    tier: "sidecar",
    certification: "gold",
    egress_domains: ["api.notion.com"],
    slots: ["connector"],
    connected: false,
    enabled: false,
  },
  {
    slug: "ext-conn-confluence",
    id: "fdbase.ext-conn-confluence",
    name: "Confluence",
    name_zh: "Confluence",
    description: "Sync Confluence spaces and pages so AI answers from up-to-date docs.",
    description_zh: "同步 Confluence 文档供检索。",
    version: "0.8.0",
    category: "connector",
    species: "plugin",
    tier: "sidecar",
    certification: "gold",
    egress_domains: ["*.atlassian.net", "api.atlassian.com"],
    slots: ["connector"],
    connected: true,
    enabled: true,
  },
  // 3 official templates (packs)
  {
    slug: "ontology-trade-starter",
    id: "fdbase.ontology-trade-starter",
    name: "Foreign Trade",
    name_zh: "外贸数据模板",
    version: "1.1.0",
    category: "pack",
    species: "template",
    tier: "declarative",
    certification: "gold",
    artifacts: {
      fdbpkg: {
        url: "https://github.com/fdbase/templates/releases/download/v0.8.0/ontology-trade-starter-1.1.0.fdbpkg",
      },
    },
  },
  {
    slug: "sales-crm-starter",
    id: "fdbase.pack-sales-crm-starter",
    name: "Sales CRM",
    name_zh: "销售商机管理",
    version: "0.3.0",
    category: "pack",
    species: "template",
    tier: "declarative",
    certification: "gold",
  },
  {
    slug: "trade-quote-starter",
    id: "fdbase.pack-trade-quote-starter",
    name: "Trade Quotes",
    name_zh: "外贸报价与单证",
    version: "0.3.0",
    category: "pack",
    species: "template",
    tier: "declarative",
    certification: "gold",
  },
  // 3 official themes
  {
    slug: "enterprise-slate",
    id: "fdbase.theme-enterprise-slate",
    name: "Enterprise Slate",
    name_zh: "企业冷灰",
    version: "1.0.0",
    category: "theme",
    species: "theme",
    tier: "declarative",
    certification: "gold",
    scope: "brand",
    slots: ["theme"],
  },
  {
    slug: "tone-dark",
    id: "fdbase.theme-tone-dark",
    name: "Dark Theme",
    name_zh: "深色主题",
    version: "1.0.0",
    category: "theme",
    species: "theme",
    tier: "declarative",
    certification: "gold",
    scope: "both",
    slots: ["theme"],
  },
  {
    slug: "tone-light",
    id: "fdbase.theme-tone-light",
    name: "Light Theme",
    name_zh: "浅色主题",
    version: "1.0.0",
    category: "theme",
    species: "theme",
    tier: "declarative",
    certification: "gold",
    scope: "both",
    slots: ["theme"],
  },
];

describe("PluginCenterTab official registry catalog rendering helpers", () => {
  it("resolves all 7 IM channels (incl. channel-slack), 3 KB connectors, 3 templates, and 3 themes cleanly", () => {
    const channels = OFFICIAL_CATALOG_ITEMS.filter((i) => matchesCategoryFilter(i, "channel"));
    const connectors = OFFICIAL_CATALOG_ITEMS.filter((i) => matchesCategoryFilter(i, "connector"));
    const packs = OFFICIAL_CATALOG_ITEMS.filter((i) => matchesCategoryFilter(i, "pack"));
    const themes = OFFICIAL_CATALOG_ITEMS.filter((i) => matchesCategoryFilter(i, "theme"));

    assert.equal(channels.length, 7);
    assert.equal(connectors.length, 3);
    assert.equal(packs.length, 3);
    assert.equal(themes.length, 3);

    // Every official IM channel resolves a crisp built-in SVG logo
    for (const ch of channels) {
      assert.ok(resolvePluginLogoKey(ch), `expected built-in logo for ${ch.slug}`);
    }
    const slack = channels.find((c) => c.slug === "channel-slack")!;
    assert.equal(resolvePluginLogoKey(slack), "slack");
    assert.equal(localizedTitle(slack, "zh"), "Slack");
    assert.match(localizedDesc(slack, "zh"), /Slack/);
    assert.deepEqual(formatArtifactTargets(slack), [
      "fdbpkg (darwin-arm64)",
      "fdbpkg (linux-amd64)",
      "fdbpkg (linux-arm64)",
      "OCI: ghcr.io/fdbase/channel-plugin:0.8.0",
    ]);

    // Uninstalled KB connectors report "available" rather than misleading "disabled"
    const feishuDocs = connectors.find((c) => c.slug === "ext-conn-feishu-docs")!;
    assert.equal(resolvePluginLogoKey(feishuDocs), "feishu");
    assert.equal(localizedTitle(feishuDocs, "zh"), "飞书文档");
    assert.equal(resolveCatalogStatusKind(feishuDocs).kind, "available");

    const confluence = connectors.find((c) => c.slug === "ext-conn-confluence")!;
    assert.equal(resolveCatalogStatusKind(confluence).kind, "connected");
    assert.equal(resolveCatalogStatusKind(confluence).tone, "success");

    // Search matches egress domains & bilingual titles
    assert.equal(matchesCatalogSearch(confluence, "atlassian.net"), true);
    assert.equal(matchesCatalogSearch(feishuDocs, "飞书文档"), true);

    // Templates & themes format universal artifacts and tier/slot labels cleanly
    const trade = packs.find((p) => p.slug === "ontology-trade-starter")!;
    assert.deepEqual(formatArtifactTargets(trade), ["fdbpkg (universal)"]);
    assert.equal(zhCN[humanizeTierKey("tier1")!], "声明式套件");
    assert.equal(en[humanizeTierKey("tier2")!], "Sidecar Plugin");
    assert.equal(zhCN[humanizeSlotKey("connector")!], "知识连接器");
    assert.equal(en[humanizeSlotKey("theme")!], "Theme");

    const slate = themes.find((t) => t.slug === "enterprise-slate")!;
    assert.equal(resolveCatalogStatusKind(slate).kind, "theme");
  });

  it("keeps PluginCenterTab under component LOC ceiling and compliant with Tone UI v1.3 guardrails", () => {
    const tabSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/dev-studio/PluginCenterTab.tsx"),
      "utf8",
    );
    const utilsSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/dev-studio/plugin-center-utils.ts"),
      "utf8",
    );
    const loc = tabSrc.split("\n").length;
    assert.ok(loc <= 1350, `PluginCenterTab.tsx exceeded 1350 LOC budget: ${loc}`);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(tabSrc), false, "No #hex colors in PluginCenterTab");
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(utilsSrc),
      false,
      "No #hex colors in plugin-center-utils",
    );
  });
});
