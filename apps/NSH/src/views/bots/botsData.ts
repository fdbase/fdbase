/**
 * Pure domain constants, presets, capability matrix metadata, and formatting helpers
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
  BotThinkingDeltaEvent,
  BotThreadSummary,
  BotToolStepEvent,
  BotTriggerDto,
  BotTriggerEventType,
  BotTriggerKind,
  CreateBotRequest,
  UpdateBotRequest,
} from "../../lib/types";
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

export type BotSummaryWithHarness = BotSummary & {
  local_harness_binding?: LocalHarnessBinding | null;
};

export type CreateBotPayloadWithHarness = CreateBotRequest & {
  local_harness_binding?: LocalHarnessBinding | null;
};

export type UpdateBotPayloadWithHarness = UpdateBotRequest & {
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

export interface BotRolePreset {
  id: "dev" | "researcher" | "analyst";
  label: string;
  defaultName: string;
  defaultSlug: string;
  defaultEngine: HarnessEngineOption;
  description: string;
  systemPrompt: string;
}

export const DEFAULT_HARNESS_ENGINE = "zeroclaw" as const;

export type HarnessEngineOption = "zeroclaw" | "claude" | "codex" | "pi" | "react";

export const HARNESS_ENGINES: readonly HarnessEngineOption[] = [
  "zeroclaw",
  "claude",
  "codex",
  "pi",
  "react",
];

/**
 * Normalizes a persisted or API `harness_engine` value to an editable option.
 * - Omitted / blank / legacy `"builtin"` aliases map cleanly to `"zeroclaw"` (ADR-0007).
 * - Legacy `"react"` remains selectable as the lightweight fallback engine.
 */
export function normalizeHarnessEngine(raw?: string | null): HarnessEngineOption {
  const norm = (raw ?? "").trim().toLowerCase();
  if (!norm || norm === "builtin" || norm === "zeroclaw") {
    return DEFAULT_HARNESS_ENGINE;
  }
  if (norm === "claude" || norm === "codex" || norm === "pi" || norm === "react") {
    return norm;
  }
  return DEFAULT_HARNESS_ENGINE;
}

/**
 * Concise, Tone UI-aligned display label for any `harness_engine` value,
 * gracefully handling `"zeroclaw"`, legacy `"builtin"`, `"react"`, and external harnesses.
 */
export function formatHarnessEngineLabel(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  const norm = trimmed.toLowerCase();
  if (!norm || norm === "zeroclaw" || norm === "builtin") {
    return "内置 ZeroClaw（默认）";
  }
  if (norm === "react") return "轻量 ReAct";
  if (norm === "claude") return "Claude";
  if (norm === "codex") return "Codex";
  if (norm === "pi") return "Pi";
  if (norm === "acp") return "ACP";
  if (norm === "pty") return "PTY";
  return trimmed;
}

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
    defaultEngine: "zeroclaw",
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
    const step = typeof rec.step === "number" && Number.isFinite(rec.step) ? rec.step : i + 1;
    extracted.push({ step, title });
  }
  if (extracted.length === 0) return null;

  extracted.sort((a, b) => a.step - b.step);
  const nodeTitles = extracted.map((n) => n.title);
  const head = nodeTitles.slice(0, 3).join(" → ");
  const detailText = nodeTitles.length > 3 ? `${head} 等 ${nodeTitles.length} 步` : head;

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
    promptTemplate: "汇总过去 24 小时空间内新增文档、关键进展与待跟进事项，输出简洁早报。",
  },
  {
    id: "hourly-patrol",
    label: "每小时巡检 0 * * * *",
    name: "每小时巡检",
    kind: "cron",
    cronExpr: "0 * * * *",
    eventType: null,
    promptTemplate: "巡检当前空间的任务进度与数据表异常，仅在发现风险或阻塞时给出提醒。",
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
    (tr) => tr.bot_id === botId && tr.enabled && (tr.kind === "cron" || tr.kind === "event"),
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
    hasPrevThinking && (Boolean(ev.delta) || Boolean(ev.done)) ? true : prev?.thinking_done;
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
    (typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0 ? now - ev.elapsed_ms : now);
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
    (s) => s.id === stepId || (s.toolName === ev.tool_name && s.status === "running"),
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
