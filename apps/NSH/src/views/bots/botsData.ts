/**
 * Pure domain constants, presets, capability matrix metadata, Cron humanization /
 * scheduling prediction, SopGraph validation, and formatting helpers
 * for the native NSH `BotsView` (AI Colleagues & Collaborative Rooms Workbench).
 */
import { apiClient } from "../../lib/api";
import type {
  BotActivityEvent,
  BotAttentionDot,
  BotPluginBinding,
  BotPluginBindingInput,
  BotReplyDeltaEvent,
  BotSummary,
  BotTeamTask,
  BotThinkingDeltaEvent,
  BotThreadSummary,
  BotToolStepEvent,
  BotTriggerDto,
  BotTriggerEventType,
  BotTriggerKind,
  CreateBotRequest,
  UpdateBotRequest,
} from "../../lib/types";
import type { ToneIconName } from "../../ui";
import { normalizeToolStepStatus, type ToolTraceStep } from "./MessageRichBlocks";

/* ── Local Compute-Node Harness Routing Binding (ROADMAP §7 P1-1) ────── */

export type LocalHarnessKind = "zeroclaw" | "claude" | "codex" | "pi" | "acp";

export const LOCAL_HARNESS_KINDS: readonly LocalHarnessKind[] = [
  "zeroclaw",
  "claude",
  "codex",
  "pi",
  "acp",
];

export interface LocalHarnessBinding {
  /** Preferred local harness executor on the bound compute node (matches server `LocalHarnessBinding.harness`). */
  harness: LocalHarnessKind;
  /** Optional target compute node slug/identifier (e.g. `desktop-mac-studio`). */
  compute_node_id?: string | null;
  /** Optional preferred workspace directory inside the node's authorized roots. */
  workspace_dir?: string | null;
  /** When `true` (default), gracefully fall back to cloud execution if the target node is offline. */
  fallback_to_cloud: boolean;
}

export interface BotHarnessStatus {
  bot_id: string;
  bot_slug: string;
  harness_engine: string;
  local_harness_binding?: LocalHarnessBinding | null;
  node_online: boolean;
  routing_mode: "cloud_only" | "local_ready" | "fallback_to_cloud" | "local_unavailable" | string;
  status_message: string;
  node_capabilities?: string[];
  node_protocol_version?: string | null;
  node_last_seen_at?: string | null;
}

export type BotSummaryWithHarness = BotSummary &
  BotLocalHarnessFields & {
    local_harness_binding?: LocalHarnessBinding | null;
  };

export type CreateBotPayloadWithHarness = CreateBotRequest &
  BotLocalHarnessFields & {
    local_harness_binding?: LocalHarnessBinding | null;
  };

export type UpdateBotPayloadWithHarness = UpdateBotRequest &
  BotLocalHarnessFields & {
    local_harness_binding?: LocalHarnessBinding | null;
  };

export function normalizeLocalHarnessKind(raw?: string | null): LocalHarnessKind {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "claude" || norm === "codex" || norm === "pi" || norm === "acp") {
    return norm;
  }
  return "zeroclaw";
}

export function normalizeLocalHarnessBinding(raw: unknown): LocalHarnessBinding | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const rawKind =
    typeof rec.harness === "string"
      ? rec.harness
      : typeof rec.kind === "string"
        ? rec.kind
        : null;
  if (!rawKind) return null;
  const computeNodeId =
    typeof rec.compute_node_id === "string" && rec.compute_node_id.trim()
      ? rec.compute_node_id.trim()
      : null;
  const workspaceDir =
    typeof rec.workspace_dir === "string" && rec.workspace_dir.trim()
      ? rec.workspace_dir.trim()
      : null;
  return {
    harness: normalizeLocalHarnessKind(rawKind),
    compute_node_id: computeNodeId,
    workspace_dir: workspaceDir,
    fallback_to_cloud: typeof rec.fallback_to_cloud === "boolean" ? rec.fallback_to_cloud : true,
  };
}

export function serializeLocalHarnessBinding(input: {
  enabled: boolean;
  harness: LocalHarnessKind;
  computeNodeId: string;
  workspaceDir: string;
  fallbackToCloud: boolean;
}): LocalHarnessBinding | null {
  if (!input.enabled) return null;
  const nodeId = input.computeNodeId.trim();
  const workDir = input.workspaceDir.trim();
  return {
    harness: normalizeLocalHarnessKind(input.harness),
    ...(nodeId ? { compute_node_id: nodeId } : {}),
    ...(workDir ? { workspace_dir: workDir } : {}),
    fallback_to_cloud: Boolean(input.fallbackToCloud),
  };
}

export function formatLocalHarnessLabel(kind: LocalHarnessKind): string {
  switch (kind) {
    case "zeroclaw":
      return "内置 ZeroClaw";
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "pi":
      return "Pi";
    case "acp":
      return "ACP";
  }
}

export function localHarnessEngineIconId(kind: LocalHarnessKind): string {
  switch (kind) {
    case "zeroclaw":
      return "fdbase";
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "pi":
      return "pi";
    case "acp":
      return "acp";
  }
}

export interface LocalHarnessBadgeInfo {
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: "neutral" | "accent" | "warning" | "danger" | "success";
  readonly harness: LocalHarnessKind;
  readonly routingMode: string;
  readonly detail: string;
}

export function formatLocalHarnessBadge(
  binding?: LocalHarnessBinding | null,
  status?: BotHarnessStatus | null,
): LocalHarnessBadgeInfo | null {
  const effectiveBinding = normalizeLocalHarnessBinding(status?.local_harness_binding ?? binding);
  if (!effectiveBinding) return null;

  const harnessLabel = formatLocalHarnessLabel(effectiveBinding.harness);
  const nodeSuffix = effectiveBinding.compute_node_id
    ? ` · ${effectiveBinding.compute_node_id}`
    : "";
  const routingMode = status?.routing_mode ?? "local_bound";
  const detail =
    status?.status_message ||
    (effectiveBinding.compute_node_id
      ? `本机算力节点「${effectiveBinding.compute_node_id}」(${harnessLabel})，经 L1 HITL 审批后执行`
      : `已绑定本机 ${harnessLabel}，调用 node_run_task 时经 L1 HITL 审批执行`);

  if (routingMode === "local_unavailable") {
    return {
      label: `本机离线 · ${harnessLabel}${nodeSuffix}`,
      shortLabel: `离线 · ${harnessLabel}`,
      tone: "danger",
      harness: effectiveBinding.harness,
      routingMode,
      detail,
    };
  }
  if (routingMode === "fallback_to_cloud") {
    return {
      label: `回退云端 · ${harnessLabel}${nodeSuffix}`,
      shortLabel: `回退 · ${harnessLabel}`,
      tone: "warning",
      harness: effectiveBinding.harness,
      routingMode,
      detail,
    };
  }
  if (routingMode === "local_ready" || status?.node_online) {
    return {
      label: `本机就绪 · ${harnessLabel}${nodeSuffix}`,
      shortLabel: `本机 · ${harnessLabel}`,
      tone: "success",
      harness: effectiveBinding.harness,
      routingMode: "local_ready",
      detail,
    };
  }
  return {
    label: `本机 · ${harnessLabel}${nodeSuffix}`,
    shortLabel: `本机 · ${harnessLabel}`,
    tone: "accent",
    harness: effectiveBinding.harness,
    routingMode,
    detail,
  };
}

/** Fetches a bot's live local compute-node harness binding and presence status. */
export function fetchBotHarnessStatus(spaceId: string, botId: string): Promise<BotHarnessStatus> {
  return apiClient.get<BotHarnessStatus>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}/harness`,
  );
}

/** Sets, updates, or clears (`null`) a bot's local compute-node harness routing binding. */
export function updateBotHarnessBinding(
  spaceId: string,
  botId: string,
  binding: LocalHarnessBinding | null,
): Promise<BotHarnessStatus> {
  return apiClient.put<BotHarnessStatus>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}/harness`,
    { local_harness_binding: binding },
  );
}

/** Creates a named bot with optional `local_harness_binding` payload. */
export function createBotWithHarness(
  spaceId: string,
  payload: CreateBotPayloadWithHarness,
): Promise<BotSummaryWithHarness> {
  return apiClient.post<BotSummaryWithHarness>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots`,
    payload,
  );
}

/** Updates a named bot with optional `local_harness_binding` payload. */
export function updateBotWithHarness(
  spaceId: string,
  botId: string,
  patch: UpdateBotPayloadWithHarness,
): Promise<BotSummaryWithHarness> {
  return apiClient.patch<BotSummaryWithHarness>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/${encodeURIComponent(botId)}`,
    patch,
  );
}

export type RbacAccessLevel = "read" | "write" | "admin";

export interface RecommendedCapabilitySpec {
  readonly pluginId: string;
  readonly accessLevel: RbacAccessLevel;
  readonly hitlRequired: boolean;
}

export interface BotRolePreset {
  id: "dev" | "researcher" | "analyst";
  label: string;
  defaultName: string;
  defaultSlug: string;
  defaultEngine: HarnessEngineOption;
  harnessEngine: HarnessEngineOption;
  avatarEmoji: string;
  description: string;
  systemPrompt: string;
  recommendedCapabilities: readonly RecommendedCapabilitySpec[];
}

export const DEFAULT_HARNESS_ENGINE = "zeroclaw" as const;

export type HarnessEngineOption =
  | "zeroclaw"
  | "claude"
  | "codex"
  | "pi"
  | "react"
  | "acp"
  | "pty";

export const HARNESS_ENGINES: readonly HarnessEngineOption[] = [
  "zeroclaw",
  "claude",
  "codex",
  "pi",
  "react",
  "acp",
  "pty",
];

/**
 * Normalizes a persisted or API `harness_engine` value to an editable option.
 * - Omitted / blank / legacy `"builtin"` aliases map cleanly to `"zeroclaw"` (ADR-0007).
 * - External harnesses (`claude`, `codex`, `pi`, `acp`, `pty`) and fallback `react` remain selectable.
 */
export function normalizeHarnessEngine(raw?: string | null): HarnessEngineOption {
  const norm = (raw ?? "").trim().toLowerCase();
  if (!norm || norm === "builtin" || norm === "zeroclaw") {
    return DEFAULT_HARNESS_ENGINE;
  }
  if (
    norm === "claude" ||
    norm === "codex" ||
    norm === "pi" ||
    norm === "react" ||
    norm === "acp" ||
    norm === "pty"
  ) {
    return norm;
  }
  return DEFAULT_HARNESS_ENGINE;
}

/**
 * Concise, Tone UI-aligned display label for any `harness_engine` value,
 * gracefully handling `"zeroclaw"`, legacy `"builtin"`, `"react"`, and external harnesses.
 * Pass `variant = "recommended"` to render `"ZeroClaw（推荐）"` in new UI pickers while
 * preserving `"内置 ZeroClaw（默认）"` for backward-compatible callers.
 */
export function formatHarnessEngineLabel(
  raw?: string | null,
  variant: "default" | "recommended" = "default",
): string {
  const trimmed = (raw ?? "").trim();
  const norm = trimmed.toLowerCase();
  if (!norm || norm === "zeroclaw" || norm === "builtin") {
    return variant === "recommended" ? "ZeroClaw（推荐）" : "内置 ZeroClaw（默认）";
  }
  if (norm === "react") return "轻量 ReAct";
  if (norm === "claude") return "Claude";
  if (norm === "codex") return "Codex";
  if (norm === "pi") return "Pi";
  if (norm === "acp") return "ACP";
  if (norm === "pty") return "PTY";
  return trimmed;
}

export const DEFAULT_BOT_AVATAR: ToneIconName = "cpu";

export const CURATED_BOT_AVATARS: readonly ToneIconName[] = [
  "cpu",
  "code",
  "book-open",
  "table-2",
  "brain",
  "zap",
  "search",
  "file-text",
  "target",
  "shield",
];

const CURATED_BOT_AVATAR_SET = new Set<string>([
  ...CURATED_BOT_AVATARS,
  "sparkles",
  "terminal",
  "database",
  "compass",
  "layers",
  "rocket",
  "wand-2",
  "blocks",
]);

/**
 * Resolves a persisted `avatar_emoji` field into a monochrome linear `ToneIconName`.
 * Gracefully maps any legacy Unicode emoji codepoints stored in older databases
 * onto monochrome icons so zero color emojis ever render in the UI.
 */
export function resolveBotAvatarIcon(raw?: string | null): ToneIconName | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (CURATED_BOT_AVATAR_SET.has(trimmed)) {
    return trimmed as ToneIconName;
  }
  const cp = trimmed.codePointAt(0);
  if (cp !== undefined) {
    if (cp === 0x1f916) return "cpu";
    if (cp === 0x1f6e0) return "code";
    if (cp === 0x1f4da) return "book-open";
    if (cp === 0x1f4ca) return "table-2";
    if (cp === 0x1f9e0) return "brain";
    if (cp === 0x26a1) return "zap";
    if (cp === 0x1f50d) return "search";
    if (cp === 0x1f4dd) return "file-text";
    if (cp === 0x1f3af) return "target";
    if (cp === 0x1f6e1) return "shield";
    if ((cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)) {
      return DEFAULT_BOT_AVATAR;
    }
  }
  return null;
}

export const BOT_ROLE_PRESETS: readonly BotRolePreset[] = [
  {
    id: "dev",
    label: "研发搭子",
    defaultName: "研发搭子",
    defaultSlug: "dev-buddy",
    defaultEngine: "zeroclaw",
    harnessEngine: "zeroclaw",
    avatarEmoji: "code",
    description: "代码审查、架构排查与工程方案落地",
    systemPrompt:
      "你是团队的研发搭子，擅长代码审查、根因定位与工程化实现，回答简洁克制并给出可执行结论。",
    recommendedCapabilities: [
      { pluginId: "core.kb", accessLevel: "write", hitlRequired: false },
      { pluginId: "core.gitkb", accessLevel: "read", hitlRequired: false },
      { pluginId: "core.projects", accessLevel: "write", hitlRequired: false },
      { pluginId: "mcp", accessLevel: "write", hitlRequired: true },
    ],
  },
  {
    id: "researcher",
    label: "知识研究员",
    defaultName: "知识研究员",
    defaultSlug: "kb-researcher",
    defaultEngine: "zeroclaw",
    harnessEngine: "zeroclaw",
    avatarEmoji: "book-open",
    description: "梳理知识库文档、沉淀纪要与专题调研",
    systemPrompt:
      "你是知识研究员，擅长检索知识库与记忆沉淀，回答时保留来源脉络并结构化提炼重点。",
    recommendedCapabilities: [
      { pluginId: "core.kb", accessLevel: "write", hitlRequired: false },
      { pluginId: "core.gitkb", accessLevel: "read", hitlRequired: false },
      { pluginId: "skill", accessLevel: "read", hitlRequired: false },
    ],
  },
  {
    id: "analyst",
    label: "数据台账助理",
    defaultName: "数据台账助理",
    defaultSlug: "table-assistant",
    defaultEngine: "zeroclaw",
    harnessEngine: "zeroclaw",
    avatarEmoji: "table-2",
    description: "维护多维台账、核对字段异常与周报汇总",
    systemPrompt:
      "你是数据台账助理，擅长检查结构化数据表、核对字段口径并输出清晰汇总。",
    recommendedCapabilities: [
      { pluginId: "core.tables", accessLevel: "write", hitlRequired: true },
      { pluginId: "core.kb", accessLevel: "read", hitlRequired: false },
      { pluginId: "core.projects", accessLevel: "read", hitlRequired: false },
    ],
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
    pluginDriver: "core",
    label: "知识库",
    defaultCapabilities: ["read", "write"],
  },
  {
    pluginId: "core.tables",
    pluginDriver: "core",
    label: "数据表",
    defaultCapabilities: ["read", "write"],
  },
  {
    pluginId: "core.projects",
    pluginDriver: "core",
    label: "项目管理",
    defaultCapabilities: ["read", "write"],
  },
  {
    pluginId: "core.gitkb",
    pluginDriver: "core",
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
  accessLevel: RbacAccessLevel;
  allowedCapabilities: string[];
  requiredRole: string;
}

/** Converts a 3-tier RBAC access level (`read` / `write` / `admin`) to capability tokens. */
export function accessLevelToCapabilities(
  level: RbacAccessLevel,
  pluginDriver?: string,
): string[] {
  const isInvoker =
    pluginDriver === "mcp" ||
    pluginDriver === "skill" ||
    pluginDriver === "sidecar" ||
    pluginDriver === "wasm";
  if (level === "admin") {
    return isInvoker ? ["read", "invoke", "admin"] : ["read", "write", "admin"];
  }
  if (level === "write") {
    return isInvoker ? ["read", "invoke"] : ["read", "write"];
  }
  return ["read"];
}

/** Infers the 3-tier RBAC access level (`read` / `write` / `admin`) from raw capability tokens. */
export function capabilitiesToAccessLevel(
  caps: readonly string[],
): RbacAccessLevel {
  const lowered = new Set(caps.map((c) => c.trim().toLowerCase()));
  if (lowered.has("*") || lowered.has("admin") || lowered.has("delete")) {
    return "admin";
  }
  if (
    lowered.has("write") ||
    lowered.has("invoke") ||
    lowered.has("execute") ||
    lowered.has("push")
  ) {
    return "write";
  }
  return "read";
}

export function buildCapabilityDraft(
  bindings: BotPluginBinding[],
): CapabilityDraftRow[] {
  const byPlugin = new Map<string, BotPluginBinding>();
  for (const b of bindings) {
    byPlugin.set(b.plugin_id, b);
  }
  return BOT_CAPABILITY_MATRIX.map((spec) => {
    const existing = byPlugin.get(spec.pluginId);
    const allowedCapabilities =
      existing && existing.allowed_capabilities.length > 0
        ? [...existing.allowed_capabilities]
        : [...spec.defaultCapabilities];
    return {
      pluginId: spec.pluginId,
      pluginDriver: existing?.plugin_driver ?? spec.pluginDriver,
      label: spec.label,
      enabled: existing ? existing.enabled : false,
      hitlRequired: existing ? existing.hitl_required : false,
      accessLevel: capabilitiesToAccessLevel(allowedCapabilities),
      allowedCapabilities,
      requiredRole: existing?.required_role ?? "member",
    };
  });
}

const VALID_SERVER_PLUGIN_DRIVERS = new Set([
  "core",
  "builtin",
  "wire",
  "sidecar",
  "wasm",
  "mcp",
  "skill",
]);

function resolveBindingPluginDriver(row: CapabilityDraftRow): string {
  const raw = row.pluginDriver.trim().toLowerCase();
  if (row.pluginId.startsWith("core.") && (!raw || raw === "builtin")) {
    return "core";
  }
  if (VALID_SERVER_PLUGIN_DRIVERS.has(raw)) {
    return raw;
  }
  return row.pluginId.startsWith("core.") ? "core" : "mcp";
}

export function toBindingInputs(
  rows: CapabilityDraftRow[],
): BotPluginBindingInput[] {
  return rows
    .filter((row) => row.enabled)
    .map((row) => {
      const driver = resolveBindingPluginDriver(row);
      const caps =
        row.allowedCapabilities.length > 0
          ? row.allowedCapabilities
          : accessLevelToCapabilities(row.accessLevel, driver);
      return {
        plugin_id: row.pluginId,
        plugin_driver: driver,
        allowed_capabilities: caps,
        required_role: row.requiredRole,
        hitl_required: row.hitlRequired,
        enabled: true,
      };
    });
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
    (th) =>
      th.participant_bot_ids.length === 1 && th.participant_bot_ids[0] === botId,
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

export function filterBotsForMention(
  bots: BotSummary[],
  query: string,
): BotSummary[] {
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

export function taskStatusTone(
  status: string,
): "neutral" | "accent" | "warning" | "danger" | "success" {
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

export function taskStatusLabel(status: string): string {
  switch (status.toLowerCase()) {
    case "completed":
    case "done":
      return "已完成";
    case "running":
    case "in_progress":
      return "进行中";
    case "failed":
    case "error":
      return "已失败";
    case "pending":
    case "queued":
      return "待执行";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}

export function triggerSourceLabel(source?: string | null): string {
  switch ((source ?? "").trim().toLowerCase()) {
    case "cron":
      return "定时触发";
    case "event":
      return "事件触发";
    case "manual":
      return "手动试跑";
    default:
      return "已触发";
  }
}

export type BotTriggerWithSop = BotTriggerDto & {
  sop_graph_json?: unknown;
};

export interface TriggerSopSummary {
  readonly stepCount: number;
  readonly nodeTitles: readonly string[];
  readonly badgeLabel: string;
  readonly detailText: string;
}

/**
 * Parses an optional trigger `sop_graph_json` payload into a restrained summary
 * (`SOP · N 步` + ordered node titles) for `BotsDrawer` / `BotsTriggersSection`.
 */
export function summarizeTriggerSopGraph(raw: unknown): TriggerSopSummary | null {
  if (!raw) return null;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const nodesRaw = (parsed as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodesRaw) || nodesRaw.length === 0) return null;

  const extracted: { step: number; title: string }[] = [];
  for (let i = 0; i < nodesRaw.length; i += 1) {
    const node = nodesRaw[i];
    if (!node || typeof node !== "object") continue;
    const rec = node as { step?: unknown; title?: unknown };
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!title) continue;
    const step =
      typeof rec.step === "number" && Number.isFinite(rec.step)
        ? rec.step
        : i + 1;
    extracted.push({ step, title });
  }
  if (extracted.length === 0) return null;

  extracted.sort((a, b) => a.step - b.step);
  const nodeTitles = extracted.map((n) => n.title);
  const head = nodeTitles.slice(0, 3).join(" → ");
  const detailText =
    nodeTitles.length > 3 ? `${head} 等 ${nodeTitles.length} 步` : head;

  return {
    stepCount: nodeTitles.length,
    nodeTitles,
    badgeLabel: `SOP · ${nodeTitles.length} 步`,
    detailText,
  };
}

/* ── Autonomous Duty Triggers (Parity with Web BotTriggersPanel) ─────── */

export interface BotTriggerPreset {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly kind: BotTriggerKind;
  readonly cronExpr: string;
  readonly eventType: BotTriggerEventType | null;
  readonly promptTemplate: string;
}

export const BOT_TRIGGER_PRESETS: readonly BotTriggerPreset[] = [
  {
    id: "daily-brief",
    label: "每日早报 0 9 * * *",
    name: "每日早报",
    kind: "cron",
    cronExpr: "0 9 * * *",
    eventType: null,
    promptTemplate:
      "汇总过去 24 小时空间内新增文档、关键进展与待跟进事项，输出简洁早报。",
  },
  {
    id: "hourly-patrol",
    label: "每小时巡检 0 * * * *",
    name: "每小时巡检",
    kind: "cron",
    cronExpr: "0 * * * *",
    eventType: null,
    promptTemplate:
      "巡检当前空间的任务进度与数据表异常，仅在发现风险或阻塞时给出提醒。",
  },
  {
    id: "file-ingested",
    label: "新文件入库自动整理",
    name: "新文件入库自动整理",
    kind: "event",
    cronExpr: "",
    eventType: "file.ingested",
    promptTemplate: "提炼新入库文件的核心要点与待办行动项，并归档为结构化摘要。",
  },
  {
    id: "webhook-intake",
    label: "Webhook 入库处理",
    name: "Webhook 入库处理",
    kind: "event",
    cronExpr: "",
    eventType: "webhook.received",
    promptTemplate: "解析收到的外部 Webhook 载荷，判断优先级并生成后续处理建议。",
  },
];

export const BOT_TRIGGER_KIND_OPTIONS: readonly BotTriggerKind[] = [
  "cron",
  "event",
  "manual",
];

export const BOT_TRIGGER_EVENT_OPTIONS: readonly BotTriggerEventType[] = [
  "file.ingested",
  "table.row_created",
  "webhook.received",
  "page.updated",
];

export const BOT_TRIGGER_EVENT_LABELS: Record<BotTriggerEventType, string> = {
  "file.ingested": "新文件入库",
  "table.row_created": "数据表新增行",
  "webhook.received": "Webhook 到达",
  "page.updated": "文档页面更新",
};

export interface EventTriggerTemplate {
  readonly eventType: BotTriggerEventType;
  readonly label: string;
  readonly description: string;
  readonly variableToken: string;
  readonly samplePayload: string;
}

export const EVENT_TRIGGER_TEMPLATES: readonly EventTriggerTemplate[] = [
  {
    eventType: "file.ingested",
    label: "新文件入库",
    description: "当用户上传或同步的新文件完成解析入库时触发。",
    variableToken: "{{input_context}}",
    samplePayload:
      '{"file_name":"Q2-release-notes.pdf","mime_type":"application/pdf","size_bytes":184320}',
  },
  {
    eventType: "table.row_created",
    label: "数据表新增行",
    description: "当空间内多维数据表新增记录时触发，可用于自动核验与补全。",
    variableToken: "{{input_context}}",
    samplePayload:
      '{"table_name":"客户线索台账","record_id":"rec_0192","fields":{"company":"Acme","priority":"high"}}',
  },
  {
    eventType: "webhook.received",
    label: "Webhook 到达",
    description: "当外部系统通过空间 Webhook 推送事件载荷时触发。",
    variableToken: "{{input_context}}",
    samplePayload:
      '{"source":"github","event":"release.published","tag":"v0.12.0"}',
  },
  {
    eventType: "page.updated",
    label: "文档页面更新",
    description: "当知识库页面保存新版本内容时触发，适合自动审校或同步摘要。",
    variableToken: "{{input_context}}",
    samplePayload:
      '{"page_id":"doc_8841","title":"发布检查清单","updated_by":"alex"}',
  },
];

export function triggerKindLabel(kind: BotTriggerKind): string {
  if (kind === "cron") return "定时";
  if (kind === "event") return "事件";
  return "手动";
}

export function triggerStatusDotClass(status: string): string {
  switch (status.toLowerCase()) {
    case "failed":
      return "bg-destructive";
    case "running":
      return "bg-warning";
    case "succeeded":
    case "completed":
      return "bg-added";
    default:
      return "bg-ink-tertiary";
  }
}

export function triggerStatusLabel(status: string): string {
  switch (status.toLowerCase()) {
    case "running":
      return "运行中";
    case "succeeded":
    case "completed":
      return "上次成功";
    case "failed":
      return "上次失败";
    default:
      return "尚未运行";
  }
}

const CRON_FIELD_RE = /^(\*|(\d+(-\d+)?)(,\d+(-\d+)?)*)(\/\d+)?$/;

export function validateCronExpr(expr: string): {
  readonly valid: boolean;
  readonly reason?: string;
} {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { valid: false, reason: "请输入 5 段 Cron 表达式（分 时 日 月 周）" };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return { valid: false, reason: "Cron 表达式需为 5 段，例如 0 9 * * *" };
  }
  for (const part of parts) {
    if (!CRON_FIELD_RE.test(part)) {
      return { valid: false, reason: `无效的 Cron 字段「${part}」` };
    }
  }
  return { valid: true };
}

/* ── Cron Humanization & Exact Future Run Predictor ───────────────────── */

interface ParsedCronField {
  readonly allowed: readonly boolean[];
  readonly isWildcard: boolean;
}

interface ParsedCronSchedule {
  readonly minutes: ParsedCronField;
  readonly hours: ParsedCronField;
  readonly daysOfMonth: ParsedCronField;
  readonly months: ParsedCronField;
  readonly daysOfWeek: ParsedCronField;
}

function parseCronNumber(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const val = Number.parseInt(raw, 10);
  if (!Number.isFinite(val) || val < min || val > max) return null;
  return val;
}

function parseCronFieldStrict(
  field: string,
  min: number,
  max: number,
  isDow: boolean,
): ParsedCronField | null {
  if (!field || !/^[0-9*,\-/]+$/.test(field)) return null;
  const size = isDow ? 7 : max + 1;
  const allowed = new Array<boolean>(size).fill(false);
  const isWildcard = field === "*";

  for (const segment of field.split(",")) {
    if (!segment) return null;
    const slashParts = segment.split("/");
    if (slashParts.length > 2) return null;
    const rangePart = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      const parsedStep = parseCronNumber(slashParts[1], 1, max || 60);
      if (parsedStep === null) return null;
      step = parsedStep;
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const dashParts = rangePart.split("-");
      if (dashParts.length !== 2) return null;
      const s = parseCronNumber(dashParts[0], min, max);
      const e = parseCronNumber(dashParts[1], min, max);
      if (s === null || e === null || s > e) return null;
      start = s;
      end = e;
    } else {
      const single = parseCronNumber(rangePart, min, max);
      if (single === null) return null;
      start = single;
      end = slashParts.length === 2 ? max : single;
    }

    for (let v = start; v <= end; v += step) {
      const idx = isDow && v === 7 ? 0 : v;
      if (idx >= 0 && idx < allowed.length) {
        allowed[idx] = true;
      }
    }
  }

  if (!allowed.some(Boolean)) return null;
  return { allowed, isWildcard };
}

function parseCronScheduleStrict(expr: string): ParsedCronSchedule | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minutes = parseCronFieldStrict(parts[0], 0, 59, false);
  const hours = parseCronFieldStrict(parts[1], 0, 23, false);
  const daysOfMonth = parseCronFieldStrict(parts[2], 1, 31, false);
  const months = parseCronFieldStrict(parts[3], 1, 12, false);
  const daysOfWeek = parseCronFieldStrict(parts[4], 0, 7, true);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  return { minutes, hours, daysOfMonth, months, daysOfWeek };
}

const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const EN_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Converts common 5-field Cron expressions into concise human-readable text in `zh-CN` or `en`.
 * Returns `""` for invalid Cron expressions.
 */
export function humanizeCronExpr(
  expr: string,
  locale: "zh-CN" | "en" = "zh-CN",
): string {
  const schedule = parseCronScheduleStrict(expr);
  if (!schedule) return "";
  const [minPart, hourPart, domPart, monthPart, dowPart] = expr
    .trim()
    .split(/\s+/);

  // Every minute: * * * * *
  if (
    minPart === "*" &&
    hourPart === "*" &&
    domPart === "*" &&
    monthPart === "*" &&
    dowPart === "*"
  ) {
    return locale === "en" ? "Every minute" : "每分钟";
  }

  // Every N minutes: */N * * * *
  const everyMinMatch = /^\*\/(\d+)$/.exec(minPart);
  if (
    everyMinMatch &&
    hourPart === "*" &&
    domPart === "*" &&
    monthPart === "*" &&
    dowPart === "*"
  ) {
    const step = Number.parseInt(everyMinMatch[1], 10);
    return locale === "en" ? `Every ${step} minutes` : `每 ${step} 分钟`;
  }

  // Every hour on the hour: 0 * * * *
  if (
    minPart === "0" &&
    hourPart === "*" &&
    domPart === "*" &&
    monthPart === "*" &&
    dowPart === "*"
  ) {
    return locale === "en" ? "Every hour on the hour" : "每小时整点";
  }

  // Every N hours on the hour: 0 */N * * *
  const everyHourMatch = /^\*\/(\d+)$/.exec(hourPart);
  if (
    minPart === "0" &&
    everyHourMatch &&
    domPart === "*" &&
    monthPart === "*" &&
    dowPart === "*"
  ) {
    const step = Number.parseInt(everyHourMatch[1], 10);
    return locale === "en"
      ? `Every ${step} hours on the hour`
      : `每 ${step} 小时整点`;
  }

  // Fixed HH:MM patterns
  if (/^\d+$/.test(minPart) && /^\d+$/.test(hourPart) && monthPart === "*") {
    const hh = pad2(Number.parseInt(hourPart, 10));
    const mm = pad2(Number.parseInt(minPart, 10));
    const timeStr = `${hh}:${mm}`;

    // Daily: m h * * *
    if (domPart === "*" && dowPart === "*") {
      return locale === "en" ? `Every day at ${timeStr}` : `每天 ${timeStr}`;
    }

    // Weekdays: m h * * 1-5
    if (domPart === "*" && dowPart === "1-5") {
      return locale === "en"
        ? `Weekdays (Mon–Fri) at ${timeStr}`
        : `每个工作日（周一至周五）${timeStr}`;
    }

    // Weekends: m h * * 0,6 or 6,0
    if (domPart === "*" && (dowPart === "0,6" || dowPart === "6,0")) {
      return locale === "en"
        ? `Weekends at ${timeStr}`
        : `每周末 ${timeStr}`;
    }

    // Single weekday: m h * * d
    if (domPart === "*" && /^\d+$/.test(dowPart)) {
      const dow = Number.parseInt(dowPart, 10) % 7;
      return locale === "en"
        ? `Every ${EN_WEEKDAYS[dow]} at ${timeStr}`
        : `每${ZH_WEEKDAYS[dow]} ${timeStr}`;
    }

    // Monthly on day D: m h dom * *
    if (/^\d+$/.test(domPart) && dowPart === "*") {
      const day = Number.parseInt(domPart, 10);
      return locale === "en"
        ? `Monthly on day ${day} at ${timeStr}`
        : `每月 ${day} 日 ${timeStr}`;
    }
  }

  const normalized = expr.trim().replace(/\s+/g, " ");
  return locale === "en"
    ? `Cron schedule (${normalized})`
    : `按 Cron 规则（${normalized}）`;
}

/**
 * Deterministically computes the next `count` (default 3) execution timestamps strictly after `fromDate`
 * matching a standard 5-field Cron expression (mirroring `trigger_domain.rs` UTC semantics when `assumeUtc = true`).
 */
export function computeNextCronRuns(
  expr: string,
  count = 3,
  fromDate: Date = new Date(),
  assumeUtc = true,
): Date[] {
  if (count <= 0 || Number.isNaN(fromDate.getTime())) return [];
  const schedule = parseCronScheduleStrict(expr);
  if (!schedule) return [];

  const results: Date[] = [];
  let cursor = new Date(fromDate.getTime());

  const getYear = (d: Date) => (assumeUtc ? d.getUTCFullYear() : d.getFullYear());
  const getMonth = (d: Date) => (assumeUtc ? d.getUTCMonth() + 1 : d.getMonth() + 1);
  const getDom = (d: Date) => (assumeUtc ? d.getUTCDate() : d.getDate());
  const getDow = (d: Date) => (assumeUtc ? d.getUTCDay() : d.getDay());
  const getHour = (d: Date) => (assumeUtc ? d.getUTCHours() : d.getHours());
  const getMinute = (d: Date) => (assumeUtc ? d.getUTCMinutes() : d.getMinutes());

  const buildDate = (
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
  ): Date =>
    assumeUtc
      ? new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0))
      : new Date(year, month - 1, day, hour, minute, 0, 0);

  const advanceNextMinute = (d: Date): Date => {
    const base = new Date(d.getTime());
    if (assumeUtc) {
      base.setUTCSeconds(0, 0);
    } else {
      base.setSeconds(0, 0);
    }
    return new Date(base.getTime() + 60_000);
  };

  for (let found = 0; found < count; found += 1) {
    let candidate = advanceNextMinute(cursor);
    const maxYear = getYear(candidate) + 5;
    let matched: Date | null = null;

    while (getYear(candidate) <= maxYear) {
      const month = getMonth(candidate);
      if (!schedule.months.allowed[month]) {
        const nextYear = month === 12 ? getYear(candidate) + 1 : getYear(candidate);
        const nextMonth = month === 12 ? 1 : month + 1;
        candidate = buildDate(nextYear, nextMonth, 1, 0, 0);
        continue;
      }

      const dom = getDom(candidate);
      const dow = getDow(candidate);
      const dayMatches =
        !schedule.daysOfMonth.isWildcard && !schedule.daysOfWeek.isWildcard
          ? schedule.daysOfMonth.allowed[dom] || schedule.daysOfWeek.allowed[dow]
          : schedule.daysOfMonth.allowed[dom] && schedule.daysOfWeek.allowed[dow];

      if (!dayMatches) {
        candidate = buildDate(
          getYear(candidate),
          month,
          dom + 1,
          0,
          0,
        );
        continue;
      }

      const hour = getHour(candidate);
      if (!schedule.hours.allowed[hour]) {
        candidate = buildDate(
          getYear(candidate),
          month,
          dom,
          hour + 1,
          0,
        );
        continue;
      }

      const minute = getMinute(candidate);
      if (!schedule.minutes.allowed[minute]) {
        candidate = new Date(candidate.getTime() + 60_000);
        continue;
      }

      matched = candidate;
      break;
    }

    if (!matched) break;
    results.push(matched);
    cursor = matched;
  }

  return results;
}

/* ── SopGraph Client Contract & Validator (Parity with trigger_domain.rs) ─ */

export type SopFlowRole =
  | "sequence"
  | "dependency"
  | "failure"
  | "switch"
  | "trigger";

export interface SopPin {
  name: string;
  data_type?: string;
}

export interface SopNode {
  step: number;
  title: string;
  kind?: "step" | "trigger" | string;
  subtitle?: string;
  tool?: string;
  tools?: string[];
  allowed_tools?: string[];
  suggested_tools?: string[];
  inputs?: SopPin[];
  outputs?: SopPin[];
}

export interface SopWire {
  from_step: number;
  to_step: number;
  class?: "flow" | "data" | string;
  flow_role?: SopFlowRole;
}

export interface SopDiagnostic {
  severity?: string;
  message?: string;
}

export interface SopGraphDoc {
  nodes: SopNode[];
  wires: SopWire[];
  diagnostics?: SopDiagnostic[];
}

export interface SopValidationIssue {
  readonly code: string;
  readonly message: string;
  readonly step?: number;
}

export interface SopValidationResult {
  readonly valid: boolean;
  readonly errors: readonly SopValidationIssue[];
  readonly warnings: readonly SopValidationIssue[];
}

const VALID_SOP_FLOW_ROLES = new Set<string>([
  "sequence",
  "dependency",
  "failure",
  "switch",
  "trigger",
]);

const FORBIDDEN_SOP_TOOLS = new Set<string>([
  "run_shell",
  "shell",
  "bash",
  "sh",
  "zsh",
  "cmd",
  "powershell",
  "exec",
  "exec_command",
  "execute_command",
  "file_write",
  "file_edit",
  "file_delete",
  "write_file",
  "edit_file",
  "delete_file",
  "fs_write",
  "fs_edit",
  "fs_delete",
]);

export function isForbiddenSopToolClient(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (!lower) return true;
  if (FORBIDDEN_SOP_TOOLS.has(lower)) return true;
  return (
    lower.startsWith("host_") ||
    lower.startsWith("local_") ||
    lower.startsWith("os_") ||
    lower.startsWith("shell_") ||
    lower.startsWith("fs_")
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses raw JSON string or object into a `SopGraphDoc`, surfacing syntax/shape errors. */
export function parseSopGraph(
  raw?: string | null | Record<string, unknown>,
): { doc: SopGraphDoc | null; error?: string } {
  if (raw === undefined || raw === null) {
    return { doc: null };
  }
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { doc: null };
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        doc: null,
        error: err instanceof Error ? err.message : "Invalid JSON",
      };
    }
  }
  if (!isPlainObject(parsed)) {
    return { doc: null, error: "sop_graph_json must be a JSON object" };
  }
  if ("edges" in parsed && !("wires" in parsed)) {
    return {
      doc: null,
      error: "sop_graph_json uses 'wires' instead of 'edges'",
    };
  }
  const nodesRaw = parsed.nodes;
  if (!Array.isArray(nodesRaw)) {
    return { doc: null, error: "sop_graph_json.nodes must be an array" };
  }
  const wiresRaw = parsed.wires === undefined ? [] : parsed.wires;
  if (!Array.isArray(wiresRaw)) {
    return { doc: null, error: "sop_graph_json.wires must be an array" };
  }

  const nodes: SopNode[] = [];
  for (const item of nodesRaw) {
    if (!isPlainObject(item)) continue;
    const step = typeof item.step === "number" ? item.step : Number.NaN;
    const title = typeof item.title === "string" ? item.title : "";
    const node: SopNode = {
      step,
      title,
      ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
      ...(typeof item.subtitle === "string" ? { subtitle: item.subtitle } : {}),
      ...(typeof item.tool === "string" ? { tool: item.tool } : {}),
      ...(Array.isArray(item.tools)
        ? { tools: item.tools.filter((t): t is string => typeof t === "string") }
        : {}),
      ...(Array.isArray(item.allowed_tools)
        ? {
            allowed_tools: item.allowed_tools.filter(
              (t): t is string => typeof t === "string",
            ),
          }
        : {}),
      ...(Array.isArray(item.suggested_tools)
        ? {
            suggested_tools: item.suggested_tools.filter(
              (t): t is string => typeof t === "string",
            ),
          }
        : {}),
    };
    nodes.push(node);
  }

  const wires: SopWire[] = [];
  for (const item of wiresRaw) {
    if (!isPlainObject(item)) continue;
    const fromStep =
      typeof item.from_step === "number" ? item.from_step : Number.NaN;
    const toStep = typeof item.to_step === "number" ? item.to_step : Number.NaN;
    wires.push({
      from_step: fromStep,
      to_step: toStep,
      ...(typeof item.class === "string" ? { class: item.class } : {}),
      ...(typeof item.flow_role === "string"
        ? { flow_role: item.flow_role as SopFlowRole }
        : {}),
    });
  }

  const diagnostics = Array.isArray(parsed.diagnostics)
    ? parsed.diagnostics
        .filter(isPlainObject)
        .map((d) => ({
          severity: typeof d.severity === "string" ? d.severity : undefined,
          message: typeof d.message === "string" ? d.message : undefined,
        }))
    : undefined;

  return {
    doc: {
      nodes,
      wires,
      ...(diagnostics ? { diagnostics } : {}),
    },
  };
}

/** Serializes a `SopGraphDoc` into formatted JSON string. */
export function serializeSopGraph(doc: SopGraphDoc): string {
  return JSON.stringify(doc, null, 2);
}

function extractSopNodeToolRefs(node: SopNode): string[] {
  const refs: string[] = [];
  if (typeof node.tool === "string" && node.tool.trim()) {
    refs.push(node.tool.trim());
  }
  for (const list of [node.tools, node.allowed_tools, node.suggested_tools]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) {
        refs.push(item.trim());
      }
    }
  }
  if (typeof node.subtitle === "string" && node.subtitle.trim()) {
    for (const token of node.subtitle.split(/\s+/)) {
      const cleaned = token.replace(/^[,;.()]+|[,;.()]+$/g, "");
      if (cleaned.startsWith("tool:")) {
        const name = cleaned.slice("tool:".length).trim();
        if (name) refs.push(name);
      } else if (cleaned.startsWith("tools:")) {
        for (const name of cleaned.slice("tools:".length).split(",")) {
          if (name.trim()) refs.push(name.trim());
        }
      }
    }
  }
  for (const pins of [node.inputs, node.outputs]) {
    if (!Array.isArray(pins)) continue;
    for (const pin of pins) {
      if (!pin || typeof pin.name !== "string") continue;
      if (pin.name.startsWith("tool:")) {
        const name = pin.name.slice("tool:".length).trim();
        if (name) refs.push(name);
      } else if (
        typeof pin.data_type === "string" &&
        pin.data_type.toLowerCase() === "tool" &&
        pin.name.trim()
      ) {
        refs.push(pin.name.trim());
      }
    }
  }
  return refs;
}

/**
 * Validates a `SopGraphDoc` on the client before saving, mirroring `trigger_domain.rs`:
 * - Rejects `edges` misuse, empty nodes, non-executable-only graphs, duplicate steps, empty titles.
 * - Detects dangling wires, self-loops, invalid `flow_role`.
 * - Runs Kahn's topological sort cycle detection over non-failure flow wires.
 * - Runs undirected BFS to detect isolated/disconnected nodes when >1 node exists.
 * - Blocks forbidden host/shell tools (`run_shell`, `file_write`, `execute_command`, etc.)
 *   and checks against optional `allowedTools` whitelist.
 */
export function validateSopGraphClient(
  doc: SopGraphDoc | Record<string, unknown>,
  allowedTools?: readonly string[],
): SopValidationResult {
  const errors: SopValidationIssue[] = [];
  const warnings: SopValidationIssue[] = [];

  if (!isPlainObject(doc)) {
    return {
      valid: false,
      errors: [{ code: "invalid_shape", message: "sop_graph_json must be an object" }],
      warnings,
    };
  }

  if ("edges" in doc && !("wires" in doc)) {
    errors.push({
      code: "edges_not_allowed",
      message: "sop_graph_json uses 'wires' instead of 'edges'",
    });
  }

  const nodes = Array.isArray(doc.nodes) ? (doc.nodes as SopNode[]) : [];
  const wires = Array.isArray(doc.wires) ? (doc.wires as SopWire[]) : [];

  if (nodes.length === 0) {
    errors.push({
      code: "empty_nodes",
      message: "sop_graph_json.nodes must contain at least one executable step",
    });
    return { valid: false, errors, warnings };
  }

  const stepIds = new Set<number>();
  let executableSteps = 0;

  for (const node of nodes) {
    if (
      typeof node.step !== "number" ||
      !Number.isInteger(node.step) ||
      node.step < 0
    ) {
      errors.push({
        code: "invalid_step",
        message: "each SOP node must define a non-negative integer 'step'",
      });
      continue;
    }
    if (!node.title || !node.title.trim()) {
      errors.push({
        code: "empty_title",
        step: node.step,
        message: `SOP node step ${node.step} must have a non-empty title`,
      });
    }
    if (stepIds.has(node.step)) {
      errors.push({
        code: "duplicate_step",
        step: node.step,
        message: `duplicate SOP node step id ${node.step}`,
      });
    } else {
      stepIds.add(node.step);
    }
    if ((node.kind ?? "step") !== "trigger") {
      executableSteps += 1;
    }
  }

  if (executableSteps === 0) {
    errors.push({
      code: "no_executable_step",
      message: "sop_graph_json must contain at least one executable 'step' node",
    });
  }

  const inDegree = new Map<number, number>();
  const flowAdj = new Map<number, number[]>();
  const undirectedAdj = new Map<number, number[]>();
  for (const id of stepIds) {
    inDegree.set(id, 0);
    flowAdj.set(id, []);
    undirectedAdj.set(id, []);
  }

  for (const wire of wires) {
    const from = wire.from_step;
    const to = wire.to_step;
    if (!stepIds.has(from) || !stepIds.has(to)) {
      errors.push({
        code: "dangling_wire",
        message: `SOP wire ${String(from)} -> ${String(to)} references missing step node`,
      });
      continue;
    }
    if (from === to) {
      errors.push({
        code: "self_loop",
        step: from,
        message: `SOP self-loop detected on step ${from}`,
      });
      continue;
    }
    if (wire.flow_role !== undefined && !VALID_SOP_FLOW_ROLES.has(wire.flow_role)) {
      errors.push({
        code: "invalid_flow_role",
        message: `SOP wire ${from} -> ${to} has invalid flow_role '${String(wire.flow_role)}'`,
      });
    }
    const wireClass = wire.class ?? "flow";
    if (wireClass === "flow" && wire.flow_role !== "failure") {
      flowAdj.get(from)?.push(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
    undirectedAdj.get(from)?.push(to);
    undirectedAdj.get(to)?.push(from);
  }

  // 1. Kahn's topological sort cycle detection
  const queue: number[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head];
    head += 1;
    visited += 1;
    for (const next of flowAdj.get(curr) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }
  if (visited < stepIds.size) {
    const cyclic = Array.from(inDegree.entries())
      .filter(([, deg]) => deg > 0)
      .map(([step]) => step)
      .sort((a, b) => a - b);
    errors.push({
      code: "cycle_detected",
      message: `SOP graph contains a cycle involving step(s): ${cyclic.join(", ")}`,
    });
  }

  // 2. Undirected BFS isolated node detection when multiple nodes exist
  if (stepIds.size > 1) {
    const sortedSteps = Array.from(stepIds).sort((a, b) => a - b);
    const start = sortedSteps[0];
    const seen = new Set<number>([start]);
    const bfs: number[] = [start];
    let bfsHead = 0;
    while (bfsHead < bfs.length) {
      const curr = bfs[bfsHead];
      bfsHead += 1;
      for (const next of undirectedAdj.get(curr) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          bfs.push(next);
        }
      }
    }
    if (seen.size < stepIds.size) {
      const isolated = sortedSteps.filter((id) => !seen.has(id));
      errors.push({
        code: "isolated_nodes",
        message: `SOP graph contains isolated or disconnected node(s): ${isolated.join(", ")}`,
      });
    }
  }

  // 3. Tool security & whitelist check
  const allowedSet =
    allowedTools !== undefined ? new Set(allowedTools.map((t) => t.trim())) : null;
  for (const node of nodes) {
    for (const toolName of extractSopNodeToolRefs(node)) {
      if (isForbiddenSopToolClient(toolName)) {
        errors.push({
          code: "forbidden_tool",
          step: node.step,
          message: `SOP step ${node.step} references forbidden host/shell tool '${toolName}'`,
        });
      } else if (allowedSet && !allowedSet.has(toolName)) {
        errors.push({
          code: "unauthorized_tool",
          step: node.step,
          message: `SOP step ${node.step} references unauthorized tool '${toolName}'`,
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

const CORE_PLUGIN_TOOLS_MAP: Record<
  string,
  Partial<Record<string, readonly string[]>>
> = {
  "core.kb": {
    read: ["core.kb.search", "core.kb.read", "core.kb.list"],
    write: ["core.kb.create", "core.kb.update"],
    admin: ["core.kb.delete"],
  },
  "core.tables": {
    read: ["core.tables.list", "core.tables.query", "core.tables.read"],
    write: ["core.tables.write", "core.tables.create_row", "core.tables.update_row"],
    admin: ["core.tables.delete_row", "core.tables.alter_schema"],
  },
  "core.projects": {
    read: ["core.projects.list", "core.projects.read"],
    write: ["core.projects.create_task", "core.projects.update_task"],
    admin: ["core.projects.delete_task"],
  },
  "core.gitkb": {
    read: ["core.gitkb.search", "core.gitkb.read"],
    write: ["core.gitkb.sync"],
    admin: ["core.gitkb.push"],
  },
};

/**
 * Computes the list of tool identifiers authorized by a bot's enabled `BotPluginBinding[]`
 * so the SOP graph validator can warn/block unauthorized tools before saving.
 */
export function computeAllowedToolsForBindings(
  bindings: readonly BotPluginBinding[],
): string[] {
  const allowed = new Set<string>();
  for (const b of bindings) {
    if (!b.enabled) continue;
    const pluginId = b.plugin_id.trim();
    if (!pluginId) continue;
    const caps = b.allowed_capabilities.map((c) => c.trim().toLowerCase());
    const hasWildcard = caps.includes("*");
    const mapped = CORE_PLUGIN_TOOLS_MAP[pluginId];

    if (mapped) {
      for (const [capKey, tools] of Object.entries(mapped)) {
        if (!tools) continue;
        if (hasWildcard || caps.includes(capKey)) {
          for (const t of tools) allowed.add(t);
        }
      }
    }

    for (const cap of caps) {
      if (!cap || cap === "*") continue;
      allowed.add(`${pluginId}.${cap}`);
    }
    if (caps.length > 0) {
      allowed.add(pluginId);
    }
  }
  return Array.from(allowed).sort();
}

export function formatTriggerDateTime(iso?: string | null): string {
  if (!iso) return "未记录";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "未记录";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function hasActiveDutyTrigger(
  triggers: readonly BotTriggerDto[],
  botId: string,
): boolean {
  return triggers.some(
    (tr) =>
      tr.bot_id === botId &&
      tr.enabled &&
      (tr.kind === "cron" || tr.kind === "event"),
  );
}

/* ── Real-time SSE Streaming Reducers (bot_reply_delta / bot_tool_step / bot_activity) ── */

export interface BotStreamingReply {
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  bot_name: string;
  content: string;
  thinking?: string;
  thinking_done?: boolean;
  thinking_started_at?: number;
  thinking_elapsed_ms?: number;
  done: boolean;
  updated_at: string;
}

export function reduceBotReplyDelta(
  state: Record<string, BotStreamingReply>,
  ev: BotReplyDeltaEvent,
): Record<string, BotStreamingReply> {
  const key = `${ev.thread_id}:${ev.bot_id}`;
  const prev = state[key];
  const nextContent = prev && !prev.done ? `${prev.content}${ev.delta}` : ev.delta;
  const now = Date.now();
  const hasPrevThinking = Boolean(prev?.thinking);
  const thinkingDone =
    hasPrevThinking && (Boolean(ev.delta) || Boolean(ev.done))
      ? true
      : prev?.thinking_done;
  const thinkingElapsed =
    thinkingDone && !prev?.thinking_done && prev?.thinking_started_at
      ? Math.max(100, now - prev.thinking_started_at)
      : prev?.thinking_elapsed_ms;
  return {
    ...state,
    [key]: {
      thread_id: ev.thread_id,
      bot_id: ev.bot_id,
      bot_slug: ev.bot_slug || prev?.bot_slug || "bot",
      bot_name: ev.bot_name || prev?.bot_name || ev.bot_slug || "AI 同事",
      content: nextContent,
      thinking: prev && !prev.done ? prev.thinking : undefined,
      thinking_done: prev && !prev.done ? thinkingDone : undefined,
      thinking_started_at: prev && !prev.done ? prev.thinking_started_at : undefined,
      thinking_elapsed_ms: prev && !prev.done ? thinkingElapsed : undefined,
      done: Boolean(ev.done),
      updated_at: new Date().toISOString(),
    },
  };
}

export function reduceBotThinkingDelta(
  state: Record<string, BotStreamingReply>,
  ev: BotThinkingDeltaEvent,
  now = Date.now(),
): Record<string, BotStreamingReply> {
  const threadId = ev.thread_id || ev.room_id;
  if (!threadId || !ev.bot_id) return state;
  const key = `${threadId}:${ev.bot_id}`;
  const prev = state[key];
  const activePrev = prev && !prev.done ? prev : undefined;
  const startedAt =
    activePrev?.thinking_started_at ??
    (typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0
      ? now - ev.elapsed_ms
      : now);
  const elapsedMs =
    typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0
      ? ev.elapsed_ms
      : Math.max(100, now - startedAt);
  return {
    ...state,
    [key]: {
      thread_id: threadId,
      bot_id: ev.bot_id,
      bot_slug: ev.bot_slug || activePrev?.bot_slug || "bot",
      bot_name: ev.bot_name || activePrev?.bot_name || ev.bot_slug || "AI 同事",
      content: activePrev?.content ?? "",
      thinking: `${activePrev?.thinking ?? ""}${ev.delta}`,
      thinking_done: Boolean(ev.done),
      thinking_started_at: startedAt,
      thinking_elapsed_ms: elapsedMs,
      done: false,
      updated_at: new Date(now).toISOString(),
    },
  };
}

export function clearCompletedStreamsForThread(
  state: Record<string, BotStreamingReply>,
  threadId: string,
): Record<string, BotStreamingReply> {
  let changed = false;
  const next: Record<string, BotStreamingReply> = {};
  for (const [k, v] of Object.entries(state)) {
    if (v.thread_id === threadId && v.done) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : state;
}

export function reduceBotToolStep(
  state: Record<string, ToolTraceStep[]>,
  ev: BotToolStepEvent,
): Record<string, ToolTraceStep[]> {
  const prevList = state[ev.thread_id] ?? [];
  const normalizedStatus = normalizeToolStepStatus(ev.status);
  const stepId = `${ev.bot_id}:${ev.tool_name}:${ev.approval_id ?? "live"}`;
  const nextStep: ToolTraceStep = {
    id: stepId,
    toolName: ev.tool_name,
    summary: ev.summary || ev.tool_name,
    status: normalizedStatus,
    approvalId: ev.approval_id ?? null,
  };
  const existingIdx = prevList.findIndex(
    (s) =>
      s.id === stepId ||
      (s.toolName === ev.tool_name && s.status === "running"),
  );
  const nextList =
    existingIdx >= 0
      ? prevList.map((s, i) => (i === existingIdx ? nextStep : s))
      : [...prevList, nextStep];
  return {
    ...state,
    [ev.thread_id]: nextList,
  };
}

const ATTENTION_DOT_RANK: Record<BotAttentionDot, number> = {
  none: 0,
  unread: 1,
  pending_approval: 2,
  failed: 3,
};

export function reduceBotAttentionDots(
  state: Record<string, BotAttentionDot>,
  ev: BotActivityEvent,
): Record<string, BotAttentionDot> {
  const raw = String(ev.attention_dot ?? "").trim().toLowerCase();
  const dot: BotAttentionDot =
    raw === "failed" || raw === "error"
      ? "failed"
      : raw === "pending_approval" || raw === "needs-you" || raw === "needs_you"
        ? "pending_approval"
        : raw === "unread"
          ? "unread"
          : "none";
  if (dot === "none") return state;
  const next = { ...state };
  const apply = (id?: string | null) => {
    if (!id) return;
    const cur = next[id] ?? "none";
    if (ATTENTION_DOT_RANK[dot] >= ATTENTION_DOT_RANK[cur]) {
      next[id] = dot;
    }
  };
  apply(ev.bot_id);
  apply(ev.thread_id);
  return next;
}

/* ── C9: Plan Read-Only, Work Capsule, and Bot Local Harness Binding ─── */

export type WorktreeModeOption = "side_by_side" | "always" | "off";

export const WORKTREE_MODE_OPTIONS: readonly WorktreeModeOption[] = [
  "side_by_side",
  "always",
  "off",
];

export type LocalProjectAccessMode = "read_only" | "edit";

export interface BotLocalProjectBinding {
  path: string;
  access: LocalProjectAccessMode;
}

export interface BotLocalHarnessFields {
  bound_node_slug?: string | null;
  local_projects_json?: BotLocalProjectBinding[] | null;
  worktree_mode?: WorktreeModeOption | null;
  max_concurrent_tasks?: number | null;
}

export type CreateBotRequestWithHarness = CreateBotRequest & BotLocalHarnessFields;
export type UpdateBotRequestWithHarness = UpdateBotRequest & BotLocalHarnessFields;

export type WorkTaskPhase =
  | "turn"
  | "background"
  | "awaiting_user"
  | "awaiting_external"
  | "settling";

export type WorkTaskStoppedBy = "user" | "bot" | "system" | "watchdog";

export interface BotWorkTaskFields {
  phase?: WorkTaskPhase | null;
  after_task_id?: string | null;
  worktree_branch?: string | null;
  stopped_by?: WorkTaskStoppedBy | null;
  report_delivered_at?: string | null;
}

export type BotTeamTaskWithWorkCapsule = BotTeamTask & BotWorkTaskFields;

export interface WorkCapsuleSummary {
  readonly pendingApprovals: number;
  readonly runningCount: number;
  readonly queuedCount: number;
  readonly undeliveredReports: number;
  readonly activeTaskTitle: string | null;
  readonly headline: string;
}

export function normalizeWorktreeMode(raw?: string | null): WorktreeModeOption {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "always" || norm === "off" || norm === "side_by_side") {
    return norm;
  }
  return "side_by_side";
}

export function formatWorktreeModeLabel(raw?: string | null): string {
  const mode = normalizeWorktreeMode(raw);
  if (mode === "always") return "始终隔离";
  if (mode === "off") return "关闭";
  return "同仓并发隔离";
}

export function clampMaxConcurrentTasks(raw?: number | null): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 3;
  return Math.max(1, Math.min(16, Math.round(raw)));
}

export function parseBotLocalProjects(raw: unknown): BotLocalProjectBinding[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: BotLocalProjectBinding[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { path?: unknown; access?: unknown };
    const p = typeof rec.path === "string" ? rec.path.trim() : "";
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const access: LocalProjectAccessMode =
      rec.access === "edit" ? "edit" : "read_only";
    out.push({ path: p, access });
  }
  return out;
}

const SENSITIVE_PROJECT_SEGMENTS = [
  ".ssh",
  ".env",
  ".aws",
  ".gnupg",
  "keychains",
  ".kube",
  ".git-credentials",
];

function normalizePosixPrefix(p: string): string {
  const trimmed = p.trim().replace(/\\/g, "/");
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/**
 * Fail-Closed validation for Bot `local_projects_json` paths before saving.
 * Rejects relative paths, `..` traversal, sensitive credential segments, and
 * any directory outside `trustedFolders` when `FolderTrustStore` grants are provided.
 */
export function validateBotLocalProjectPath(
  rawPath: string,
  trustedFolders?: readonly string[] | null,
): { readonly valid: boolean; readonly normalized: string; readonly reason?: string } {
  const normalized = normalizePosixPrefix(rawPath);
  if (!normalized) {
    return { valid: false, normalized: "", reason: "请输入项目目录路径" };
  }
  const isAbs = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
  if (!isAbs) {
    return { valid: false, normalized, reason: "必须填写绝对路径（例如 /Users/you/repo）" };
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((s) => s === "..")) {
    return { valid: false, normalized, reason: "禁止包含 .. 路径穿越" };
  }
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_PROJECT_SEGMENTS.some((bad) => lower === bad || lower.startsWith(".env."))) {
      return { valid: false, normalized, reason: `禁止授权敏感目录或凭据段「${seg}」` };
    }
  }
  if (trustedFolders !== undefined && trustedFolders !== null) {
    const trustedClean = trustedFolders.map(normalizePosixPrefix).filter(Boolean);
    const allowed = trustedClean.some(
      (root) => normalized === root || normalized.startsWith(`${root}/`),
    );
    if (!allowed) {
      return {
        valid: false,
        normalized,
        reason: "目录未在 FolderTrustStore 授权列表中（Fail-Closed 已拦截）",
      };
    }
  }
  return { valid: true, normalized };
}

/**
 * Evaluates whether an engine can truthfully run a read-only `/plan` thread.
 * Built-in `zeroclaw` physically removes write tools; external CLIs require OS
 * read-only confinement and are disabled rather than offering fake read-only.
 */
export function evaluatePlanReadOnlySupport(
  engine: string,
  osSandboxAvailable: boolean,
): { readonly allowed: boolean; readonly reason?: string } {
  const norm = engine.trim().toLowerCase();
  if (!norm || norm === "zeroclaw" || norm === "builtin") {
    return { allowed: true };
  }
  if (osSandboxAvailable) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `外部引擎 ${formatHarnessEngineLabel(engine)} 当前无法启用系统只读沙箱，拒绝假只读`,
  };
}

export function taskPhaseLabel(phase?: string | null): string {
  switch ((phase ?? "").trim().toLowerCase()) {
    case "turn":
      return "推理执行";
    case "background":
      return "后台子进程";
    case "awaiting_user":
      return "等待你确认";
    case "awaiting_external":
      return "等待外部";
    case "settling":
      return "收口简报";
    default:
      return "推理执行";
  }
}

export function taskPhaseTone(
  phase?: string | null,
): "neutral" | "accent" | "warning" | "danger" | "success" {
  switch ((phase ?? "").trim().toLowerCase()) {
    case "awaiting_user":
      return "warning";
    case "background":
    case "turn":
      return "accent";
    case "settling":
      return "success";
    default:
      return "neutral";
  }
}

export function summarizeWorkCapsule(
  tasks: readonly BotTeamTaskWithWorkCapsule[],
  pendingApprovals = 0,
): WorkCapsuleSummary {
  const running = tasks.filter((t) => t.status.toLowerCase() === "running");
  const queued = tasks.filter((t) => {
    const s = t.status.toLowerCase();
    return s === "pending" || s === "queued";
  });
  const undelivered = tasks.filter((t) => {
    const s = t.status.toLowerCase();
    return (s === "completed" || s === "failed") && !t.report_delivered_at;
  });
  const activeTaskTitle = running[0]?.title ?? null;

  let headline = "工作箱空闲";
  if (pendingApprovals > 0) {
    headline = `待审批 · ${pendingApprovals}`;
  } else if (running.length > 1) {
    headline = `运行中 · ${running[0].title} 等 ${running.length} 项`;
  } else if (running.length === 1) {
    headline = `运行中 · ${running[0].title}`;
  } else if (queued.length > 0) {
    headline = `排队中 · ${queued.length} 项任务`;
  } else if (undelivered.length > 0) {
    headline = `待投递简报 · ${undelivered.length}`;
  }

  return {
    pendingApprovals,
    runningCount: running.length,
    queuedCount: queued.length,
    undeliveredReports: undelivered.length,
    activeTaskTitle,
    headline,
  };
}
