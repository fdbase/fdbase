import type { TranslationKey } from "../../lib/locales/zh-CN.ts";
import type { ExtensionCatalogItem } from "../../types/extensions.ts";

export type PluginCenterCategoryFilter =
  | "all"
  | "channel"
  | "connector"
  | "skill"
  | "mcp"
  | "pack"
  | "theme"
  | "module";

export function resolvePluginLogoKey(
  item: ExtensionCatalogItem,
  checkBuiltinLogo?: (key?: string | null) => boolean,
): string | null {
  if (checkBuiltinLogo) {
    const candidates = [item.slug, item.id ?? "", item.provider ?? "", item.category];
    for (const c of candidates) {
      if (c && checkBuiltinLogo(c)) return c;
    }
  }
  const lower = `${item.slug} ${item.id ?? ""} ${item.provider ?? ""}`.toLowerCase();
  if (lower.includes("dingtalk")) return "dingtalk";
  if (lower.includes("discord")) return "discord";
  if (lower.includes("slack")) return "slack";
  if (lower.includes("teams")) return "teams";
  if (lower.includes("telegram")) return "telegram";
  if (lower.includes("wechat") || lower.includes("clawbot")) return "wechat";
  if (lower.includes("whatsapp")) return "whatsapp";
  if (lower.includes("feishu") || lower.includes("lark")) return "feishu";
  if (lower.includes("wecom")) return "wecom";
  if (lower.includes("mcp")) return "mcp";
  if (lower.includes("edge") || lower.includes("rust")) return "rust";
  if (lower.includes("claude")) return "claude-code";
  if (lower.includes("codex")) return "codex";
  if (lower.includes("ollama")) return "ollama";
  if (lower.includes("kreuzberg")) return "kreuzberg";
  if (lower.includes("docling")) return "docling";
  if (lower.includes("github")) return "github";
  if (lower.includes("gitlab")) return "gitlab";
  if (lower.includes("gitea")) return "gitea";
  if (item.category === "mcp") return "mcp";
  return null;
}

export function humanizeTierKey(tier: string): TranslationKey | null {
  switch (tier) {
    case "in_process":
      return "devStudio.plugins.tier.inProcess";
    case "sidecar":
    case "tier2":
      return "devStudio.plugins.tier.sidecar";
    case "tier3":
      return "devStudio.plugins.tier.container";
    case "declarative":
    case "tier1":
      return "devStudio.plugins.tier.declarative";
    default:
      return null;
  }
}

export function humanizeSlotKey(slot: string): TranslationKey | null {
  const map: Record<string, TranslationKey> = {
    app: "devStudio.plugins.slot.app",
    nav: "devStudio.plugins.slot.nav",
    channel: "devStudio.plugins.slot.channel",
    connector: "devStudio.plugins.slot.connector",
    theme: "devStudio.plugins.slot.theme",
    template: "devStudio.plugins.slot.template",
    tool: "devStudio.plugins.slot.tool",
    skill: "devStudio.plugins.slot.skill",
    workflow: "devStudio.plugins.slot.workflow",
  };
  return map[slot] ?? null;
}

export function localizedTitle(item: ExtensionCatalogItem, locale: "zh" | "en"): string {
  if (locale === "zh" && item.name_zh) return item.name_zh;
  return item.name || item.slug;
}

export function localizedDesc(item: ExtensionCatalogItem, locale: "zh" | "en"): string {
  if (locale === "zh" && item.description_zh) return item.description_zh;
  return item.description || "";
}

export function matchesCategoryFilter(
  item: ExtensionCatalogItem,
  filter: PluginCenterCategoryFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "connector") {
    return item.category === "connector" || item.category === "sidecar";
  }
  return item.category === filter;
}

export function matchesCatalogSearch(item: ExtensionCatalogItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    item.slug,
    item.id,
    item.name,
    item.name_zh,
    item.description,
    item.description_zh,
    item.provider,
    item.species,
    item.certification,
    ...(item.slots ?? []),
    ...(item.egress_domains ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

export type CatalogStatusKind =
  | "connected"
  | "configured"
  | "available"
  | "healthy"
  | "degraded"
  | "pack"
  | "theme"
  | "enabled"
  | "disabled";

export function resolveCatalogStatusKind(item: ExtensionCatalogItem): {
  kind: CatalogStatusKind;
  tone: "success" | "warning" | "neutral";
  configuredCount: number;
} {
  const configuredCount = typeof item.configured_count === "number" ? item.configured_count : 0;
  if (item.category === "module") {
    return {
      kind: item.connected ? "healthy" : "degraded",
      tone: item.connected ? "success" : "warning",
      configuredCount,
    };
  }
  if (item.category === "channel") {
    if (item.connected) return { kind: "connected", tone: "success", configuredCount };
    if (configuredCount > 0) return { kind: "configured", tone: "neutral", configuredCount };
    return { kind: "available", tone: "neutral", configuredCount };
  }
  if (item.category === "connector" || item.category === "sidecar") {
    if (item.connected) return { kind: "connected", tone: "success", configuredCount };
    return { kind: "available", tone: "neutral", configuredCount };
  }
  if (item.category === "pack") {
    return { kind: "pack", tone: "neutral", configuredCount };
  }
  if (item.category === "theme") {
    return { kind: "theme", tone: "neutral", configuredCount };
  }
  return {
    kind: item.enabled ? "enabled" : "disabled",
    tone: item.connected ? "success" : "neutral",
    configuredCount,
  };
}

export function formatArtifactTargets(item: ExtensionCatalogItem): string[] {
  const artifacts = item.artifacts;
  if (!artifacts) return [];
  const targets: string[] = [];
  if (artifacts.fdbpkg?.url) {
    targets.push("fdbpkg (universal)");
  }
  if (artifacts.fdbpkg_by_arch) {
    for (const arch of Object.keys(artifacts.fdbpkg_by_arch).sort()) {
      targets.push(`fdbpkg (${arch})`);
    }
  }
  if (artifacts.oci?.image) {
    targets.push(`OCI: ${artifacts.oci.image}`);
  }
  if (artifacts.theme_json?.url) {
    targets.push("theme.json");
  }
  return targets;
}

export const SAMPLE_CHANNEL_MANIFEST = JSON.stringify(
  {
    schemaVersion: "fdbase.ext/v1",
    id: "custom.channel-line-bot",
    slug: "channel-line-bot",
    version: "1.0.0",
    name: { en: "LINE Messaging Channel Plugin", "zh-CN": "LINE 官方消息通道插件" },
    description: {
      en: "Custom Tier-C Reverse WS sidecar for LINE Messaging API.",
      "zh-CN": "基于 Reverse WS 的自定义 LINE Messaging API 独立进程通道插件。",
    },
    license: "Apache-2.0",
    runtime: {
      tier: "sidecar",
      transport: "reverse_ws",
      endpoint: "ws://127.0.0.1:8080/api/v1/ext/channels/channel-line-bot/ws",
      healthcheck: "/healthz",
    },
    configSchema: {
      type: "object",
      required: ["channel_access_token", "channel_secret"],
      properties: {
        channel_access_token: {
          type: "string",
          title: "LINE Channel Access Token",
          format: "password",
          "x-secret": true,
        },
        channel_secret: {
          type: "string",
          title: "LINE Channel Secret",
          format: "password",
          "x-secret": true,
        },
        default_group_id: {
          type: "string",
          title: "Default Group ID",
          description: "Optional fallback group ID for scheduled notifications.",
        },
      },
    },
    contributes: {
      channels: [
        {
          driver: "line",
          supportsCards: true,
          supportsButtons: true,
          maxCallbackTokenBytes: 32,
          unofficial: false,
        },
      ],
    },
    permissions: {
      requiredRole: "member",
      scopes: ["channel:send", "channel:receive", "approval:decide"],
      egressDomains: ["api.line.me"],
    },
  },
  null,
  2,
);

export const SAMPLE_PACK_MANIFEST = JSON.stringify(
  {
    schemaVersion: "fdbase.ext/v1",
    id: "custom.pack-ops-inspection",
    slug: "ops-inspection-pack",
    version: "1.0.0",
    name: { en: "Daily Ops Inspection Pack", "zh-CN": "每日运营巡检套件" },
    description: {
      en: "Declarative skill & dashboard pack for automated daily inspection.",
      "zh-CN": "纯声明式运营巡检 AI 技能与工作台套件。",
    },
    license: "Apache-2.0",
    runtime: { tier: "declarative", transport: "none" },
    configSchema: {
      type: "object",
      properties: {
        severity_threshold: {
          type: "string",
          enum: ["low", "medium", "high"],
          default: "medium",
          title: "Alert Severity Threshold",
        },
        lookback_hours: {
          type: "integer",
          default: 24,
          minimum: 1,
          maximum: 168,
          title: "Inspection Lookback (Hours)",
        },
      },
    },
    contributes: {
      tools: [{ protocol: "skill_md", skillFile: "./SKILL.md", defaultRiskLevel: "L1" }],
    },
    permissions: {
      requiredRole: "member",
      scopes: ["space:read", "table:read"],
    },
  },
  null,
  2,
);
