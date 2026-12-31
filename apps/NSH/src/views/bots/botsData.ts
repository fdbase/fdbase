/**
 * Pure domain constants, presets, capability matrix metadata, and formatting helpers
 * for the native NSH `BotsView` (AI Colleagues & Collaborative Rooms Workbench).
 */
import type {
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotThreadSummary,
} from "../../lib/types";

export interface BotRolePreset {
  id: "dev" | "researcher" | "analyst";
  label: string;
  defaultName: string;
  defaultSlug: string;
  defaultEngine: HarnessEngineOption;
  description: string;
  systemPrompt: string;
}

export type HarnessEngineOption = "builtin" | "claude" | "codex" | "pi";

export const HARNESS_ENGINES: readonly HarnessEngineOption[] = [
  "builtin",
  "claude",
  "codex",
  "pi",
];

export const BOT_ROLE_PRESETS: readonly BotRolePreset[] = [
  {
    id: "dev",
    label: "研发搭子",
    defaultName: "研发搭子",
    defaultSlug: "dev-buddy",
    defaultEngine: "claude",
    description: "代码审查、架构排查与工程方案落地",
    systemPrompt: "你是团队的研发搭子，擅长代码审查、根因定位与工程化实现，回答简洁克制并给出可执行结论。",
  },
  {
    id: "researcher",
    label: "知识研究员",
    defaultName: "知识研究员",
    defaultSlug: "kb-researcher",
    defaultEngine: "builtin",
    description: "梳理知识库文档、沉淀纪要与专题调研",
    systemPrompt: "你是知识研究员，擅长检索知识库与记忆沉淀，回答时保留来源脉络并结构化提炼重点。",
  },
  {
    id: "analyst",
    label: "数据台账助理",
    defaultName: "数据台账助理",
    defaultSlug: "table-assistant",
    defaultEngine: "codex",
    description: "维护多维台账、核对字段异常与周报汇总",
    systemPrompt: "你是数据台账助理，擅长检查结构化数据表、核对字段口径并输出清晰汇总。",
  },
];

export interface BotCapabilitySpec {
  pluginId: string;
  pluginDriver: string;
  label: string;
  defaultCapabilities: string[];
}

export const BOT_CAPABILITY_MATRIX: readonly BotCapabilitySpec[] = [
  {
    pluginId: "core.kb",
    pluginDriver: "builtin",
    label: "知识库",
    defaultCapabilities: ["read", "write"],
  },
  {
    pluginId: "core.tables",
    pluginDriver: "builtin",
    label: "数据表",
    defaultCapabilities: ["read", "write"],
  },
  {
    pluginId: "core.projects",
    pluginDriver: "builtin",
    label: "项目管理",
    defaultCapabilities: ["read", "write"],
  },
  {
    pluginId: "core.gitkb",
    pluginDriver: "builtin",
    label: "代码知识库",
    defaultCapabilities: ["read"],
  },
  {
    pluginId: "mcp",
    pluginDriver: "mcp",
    label: "MCP 工具",
    defaultCapabilities: ["invoke"],
  },
  {
    pluginId: "skill",
    pluginDriver: "skill",
    label: "Skill 技能",
    defaultCapabilities: ["invoke"],
  },
  {
    pluginId: "sidecar",
    pluginDriver: "sidecar",
    label: "Sidecar 扩展",
    defaultCapabilities: ["invoke"],
  },
  {
    pluginId: "wasm",
    pluginDriver: "wasm",
    label: "Wasm 插件",
    defaultCapabilities: ["invoke"],
  },
];

export interface CapabilityDraftRow {
  pluginId: string;
  pluginDriver: string;
  label: string;
  enabled: boolean;
  hitlRequired: boolean;
  allowedCapabilities: string[];
  requiredRole: string;
}

export function buildCapabilityDraft(bindings: BotPluginBinding[]): CapabilityDraftRow[] {
  const byPlugin = new Map<string, BotPluginBinding>();
  for (const b of bindings) {
    byPlugin.set(b.plugin_id, b);
  }
  return BOT_CAPABILITY_MATRIX.map((spec) => {
    const existing = byPlugin.get(spec.pluginId);
    return {
      pluginId: spec.pluginId,
      pluginDriver: existing?.plugin_driver ?? spec.pluginDriver,
      label: spec.label,
      enabled: existing ? existing.enabled : false,
      hitlRequired: existing ? existing.hitl_required : false,
      allowedCapabilities:
        existing && existing.allowed_capabilities.length > 0
          ? [...existing.allowed_capabilities]
          : [...spec.defaultCapabilities],
      requiredRole: existing?.required_role ?? "member",
    };
  });
}

export function toBindingInputs(rows: CapabilityDraftRow[]): BotPluginBindingInput[] {
  return rows
    .filter((row) => row.enabled)
    .map((row) => ({
      plugin_id: row.pluginId,
      plugin_driver: row.pluginDriver,
      allowed_capabilities: row.allowedCapabilities,
      required_role: row.requiredRole,
      hitl_required: row.hitlRequired,
      enabled: true,
    }));
}

export function slugifyBotName(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length >= 2) return ascii.slice(0, 32);
  return `bot-${Date.now().toString(36).slice(-4)}`;
}

/**
 * Extracts active trailing `@query` token at the end of composer text (e.g. `"hello @dev"` -> `"dev"`).
 * Returns `null` when composer does not end with an active `@mention` token.
 */
export function extractAtMentionQuery(text: string): string | null {
  const match = /(?:^|\s)@([a-zA-Z0-9_-]*)$/.exec(text);
  return match ? match[1] : null;
}

/**
 * Inserts `@slug ` into composer text, replacing any trailing `@query` fragment cleanly.
 */
export function insertAtMention(text: string, slug: string): string {
  const clean = slug.replace(/^@+/, "");
  if (/(?:^|\s)@[a-zA-Z0-9_-]*$/.test(text)) {
    return text.replace(/(^|\s)@[a-zA-Z0-9_-]*$/, `$1@${clean} `);
  }
  const sep = text.length === 0 || /\s$/.test(text) ? "" : " ";
  return `${text}${sep}@${clean} `;
}

export function findDirectThreadForBot(
  threads: BotThreadSummary[],
  botId: string,
): BotThreadSummary | undefined {
  return threads.find(
    (th) => th.participant_bot_ids.length === 1 && th.participant_bot_ids[0] === botId,
  );
}

export function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function filterBotsForMention(bots: BotSummary[], query: string): BotSummary[] {
  const q = query.trim().toLowerCase();
  const enabledBots = bots.filter((b) => b.enabled);
  if (!q) return enabledBots;
  return enabledBots.filter(
    (b) =>
      b.slug.toLowerCase().includes(q) ||
      b.name.toLowerCase().includes(q) ||
      b.description.toLowerCase().includes(q),
  );
}

export function taskStatusTone(status: string): "neutral" | "accent" | "warning" | "danger" | "success" {
  switch (status.toLowerCase()) {
    case "completed":
    case "done":
      return "success";
    case "running":
    case "in_progress":
      return "accent";
    case "failed":
    case "error":
      return "danger";
    case "pending":
    case "queued":
      return "warning";
    default:
      return "neutral";
  }
}
