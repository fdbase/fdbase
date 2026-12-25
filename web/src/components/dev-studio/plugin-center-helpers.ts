import { Blocks, Layers, Package, Plug, ShieldCheck } from "lucide-react";

import { hasBuiltinLogo } from "@/components/ProviderLogo";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ExtensionCatalogItem } from "@/types";

export type CategoryFilter = "all" | "channel" | "skill" | "mcp" | "pack" | "module";

export function resolvePluginLogoKey(item: ExtensionCatalogItem): string | null {
  const candidates = [item.slug, item.id ?? "", item.category];
  for (const c of candidates) {
    if (hasBuiltinLogo(c)) return c;
  }
  const lower = `${item.slug} ${item.id ?? ""}`.toLowerCase();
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

export function humanizeTier(
  tier: string,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): string {
  switch (tier) {
    case "in_process":
      return t("devStudio.plugins.tier.inProcess");
    case "sidecar":
      return t("devStudio.plugins.tier.sidecar");
    case "declarative":
      return t("devStudio.plugins.tier.declarative");
    default:
      return tier;
  }
}

export function humanizeSlot(
  slot: string,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): string {
  const map: Record<string, TranslationKey> = {
    app: "devStudio.plugins.slot.app",
    nav: "devStudio.plugins.slot.nav",
    channel: "devStudio.plugins.slot.channel",
    tool: "devStudio.plugins.slot.tool",
    skill: "devStudio.plugins.slot.skill",
    workflow: "devStudio.plugins.slot.workflow",
  };
  const key = map[slot];
  return key ? t(key) : slot;
}

export function localizedTitle(item: ExtensionCatalogItem, locale: "zh" | "en"): string {
  if (locale === "zh" && item.name_zh) return item.name_zh;
  return item.name || item.slug;
}

export function localizedDesc(item: ExtensionCatalogItem, locale: "zh" | "en"): string {
  if (locale === "zh" && item.description_zh) return item.description_zh;
  return item.description || "";
}

export function categoryIcon(category: string) {
  switch (category) {
    case "channel":
      return Plug;
    case "skill":
      return ShieldCheck;
    case "mcp":
      return Layers;
    case "pack":
      return Package;
    default:
      return Blocks;
  }
}

export function getWsEndpoint(slug: string): string {
  if (typeof window === "undefined") {
    return `ws://127.0.0.1:8080/api/v1/channels/plugins/${slug}/ws`;
  }
  const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${window.location.host}/api/v1/channels/plugins/${slug}/ws`;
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
      endpoint: "ws://127.0.0.1:8080/api/v1/channels/plugins/channel-line-bot/ws",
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
