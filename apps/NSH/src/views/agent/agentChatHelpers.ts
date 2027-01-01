/**
 * Model/effort synchronization, context window formatting, queued follow-up reducers,
 * structured stream error classification (ZC-29), and humanized approval presentation
 * extracted from `zcodeChatModel.ts` (re-exported by `zcodeChatModel.ts`).
 */
import type { GatewayModelItem, ReasoningEffortLevel } from "../../lib/types";

/* ── 4. Model Selection, Provider Grouping & Effort Sync ──────────────── */

export const REASONING_EFFORT_ORDER: readonly ReasoningEffortLevel[] = [
  "off",
  "low",
  "medium",
  "high",
  "auto",
];

const VALID_EFFORT_SET = new Set<string>(REASONING_EFFORT_ORDER);

export function normalizeReasoningEffort(raw?: string | null): ReasoningEffortLevel | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (clean === "none" || clean === "disabled" || clean === "no") return "off";
  if (VALID_EFFORT_SET.has(clean)) return clean as ReasoningEffortLevel;
  return null;
}

export function getSupportedEffortLevels(
  model?: GatewayModelItem | null,
): ReasoningEffortLevel[] {
  if (!model) return ["off", "low", "medium", "high"];
  const normalized: ReasoningEffortLevel[] = [];
  const seen = new Set<ReasoningEffortLevel>();
  for (const raw of model.supported_effort_levels ?? []) {
    const level = normalizeReasoningEffort(raw);
    if (level && !seen.has(level)) {
      seen.add(level);
      normalized.push(level);
    }
  }
  if (normalized.length > 0) return normalized;
  if (model.capabilities?.thinking) {
    return ["off", "low", "medium", "high"];
  }
  return [];
}

export function syncEffortForModel(
  model: GatewayModelItem | null | undefined,
  currentEffort: ReasoningEffortLevel,
): ReasoningEffortLevel {
  const supported = getSupportedEffortLevels(model);
  if (supported.length === 0) return "off";
  if (supported.includes(currentEffort)) return currentEffort;
  const modelDefault = normalizeReasoningEffort(model?.default_effort);
  if (modelDefault && supported.includes(modelDefault)) return modelDefault;
  const firstActive = supported.find((l) => l !== "off");
  return firstActive ?? supported[0];
}

export function cycleNextEffort(
  supported: readonly ReasoningEffortLevel[],
  current: ReasoningEffortLevel,
): ReasoningEffortLevel {
  if (supported.length === 0) return "off";
  if (supported.length === 1) return supported[0];
  const idx = supported.indexOf(current);
  if (idx < 0) return supported[0];
  return supported[(idx + 1) % supported.length];
}

export function getEffortMeterProgress(
  supported: readonly ReasoningEffortLevel[],
  current: ReasoningEffortLevel,
): { activeSteps: number; totalSteps: number } {
  const activeLevels = supported.filter((l) => l !== "off");
  const totalSteps = Math.max(1, activeLevels.length);
  if (current === "off") return { activeSteps: 0, totalSteps };
  const idx = activeLevels.indexOf(current);
  if (idx < 0) return { activeSteps: 0, totalSteps };
  return { activeSteps: idx + 1, totalSteps };
}

export interface GatewayModelGroup {
  providerId: string;
  providerName: string;
  providerKind: string;
  models: GatewayModelItem[];
}

export interface GroupedGatewayModelsResult {
  recent: GatewayModelItem[];
  groups: GatewayModelGroup[];
  totalMatches: number;
}

export function groupGatewayModels(
  models: readonly GatewayModelItem[],
  query: string,
  recentIds: readonly string[] = [],
): GroupedGatewayModelsResult {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? models.filter(
        (m) =>
          m.display_name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider_name.toLowerCase().includes(q) ||
          m.provider_kind.toLowerCase().includes(q),
      )
    : [...models];

  const byId = new Map<string, GatewayModelItem>();
  for (const m of filtered) {
    byId.set(m.id, m);
  }

  const recent: GatewayModelItem[] = [];
  if (!q) {
    for (const rid of recentIds) {
      const hit = byId.get(rid);
      if (hit && !recent.some((r) => r.id === hit.id)) {
        recent.push(hit);
      }
    }
  }

  const groupMap = new Map<string, GatewayModelGroup>();
  for (const m of filtered) {
    const key = m.provider_id || m.provider_name || m.provider_kind || "default";
    let grp = groupMap.get(key);
    if (!grp) {
      grp = {
        providerId: key,
        providerName: m.provider_name || m.provider_kind || "Models",
        providerKind: m.provider_kind || "custom",
        models: [],
      };
      groupMap.set(key, grp);
    }
    grp.models.push(m);
  }

  return {
    recent: recent.slice(0, 3),
    groups: Array.from(groupMap.values()),
    totalMatches: filtered.length,
  };
}

export function resolveDefaultGatewayModel(
  models: readonly GatewayModelItem[],
): GatewayModelItem | null {
  if (models.length === 0) return null;
  return models.find((m) => m.is_default) ?? models[0];
}

/* ── 5. Context Window Formatting ─────────────────────────────────────── */

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k >= 100 ? `${Math.round(k)}K` : `${k.toFixed(k >= 10 ? 0 : 1)}K`;
  }
  return String(Math.round(tokens));
}

export function computeContextUsageDisplay(
  usedTokens: number,
  contextWindow: number,
): { label: string; ratio: number; tone: "neutral" | "warning" | "danger" } | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  const safeUsed = Math.max(0, Number.isFinite(usedTokens) ? usedTokens : 0);
  const ratio = Math.min(1, safeUsed / contextWindow);
  const pct = Math.round(ratio * 100);
  const tone: "neutral" | "warning" | "danger" =
    ratio >= 0.9 ? "danger" : ratio >= 0.75 ? "warning" : "neutral";
  const label =
    safeUsed > 0
      ? `${formatCompactTokens(safeUsed)} / ${formatCompactTokens(contextWindow)} (${pct}%)`
      : formatCompactTokens(contextWindow);
  return { label, ratio, tone };
}

/* ── 6. Queued Follow-Up Messages ─────────────────────────────────────── */

export interface QueuedMessageItem {
  id: string;
  text: string;
  createdAt: number;
}

let queueSeq = 0;

export function enqueueFollowUp(
  queue: readonly QueuedMessageItem[],
  text: string,
  now = Date.now(),
): QueuedMessageItem[] {
  const clean = text.trim();
  if (!clean) return [...queue];
  queueSeq += 1;
  return [...queue, { id: `q-${now}-${queueSeq}`, text: clean, createdAt: now }];
}

export function dequeueFollowUp(
  queue: readonly QueuedMessageItem[],
): { next: QueuedMessageItem | null; rest: QueuedMessageItem[] } {
  if (queue.length === 0) return { next: null, rest: [] };
  return { next: queue[0], rest: queue.slice(1) };
}

export function removeQueuedFollowUp(
  queue: readonly QueuedMessageItem[],
  id: string,
): QueuedMessageItem[] {
  return queue.filter((item) => item.id !== id);
}

/* ── 7. Structured Stream Error Classification (ZC-29) ────────────────── */

export type StreamErrorKind =
  | "rate_limited"
  | "auth_failed"
  | "quota_exhausted"
  | "model_not_found"
  | "network"
  | "unknown";

export interface StreamRecoveryErrorInfo {
  kind: StreamErrorKind;
  message: string;
  code?: string;
  httpStatus?: number;
  retryAfterSecs?: number;
  providerId?: string;
  traceId?: string;
  rawDetail?: string;
  partialPreserved?: boolean;
  messageId?: string;
}

export function classifyStreamError(input: {
  message?: string;
  code?: string;
  status?: number;
  retryAfterSecs?: number;
  data?: unknown;
  providerId?: string;
  partialPreserved?: boolean;
  messageId?: string;
}): StreamRecoveryErrorInfo {
  const dataObj =
    input.data && typeof input.data === "object"
      ? (input.data as Record<string, unknown>)
      : {};
  const status =
    typeof input.status === "number"
      ? input.status
      : typeof dataObj.http_status === "number"
        ? dataObj.http_status
        : undefined;
  const code = String(input.code ?? dataObj.error_code ?? dataObj.code ?? "").trim() || undefined;
  const msg = String(input.message ?? dataObj.message ?? dataObj.error ?? "").trim();
  const lower = `${code ?? ""} ${msg}`.toLowerCase();
  const retryRaw =
    input.retryAfterSecs ??
    (typeof dataObj.retry_after_secs === "number" ? dataObj.retry_after_secs : undefined) ??
    (typeof dataObj.retry_after_sec === "number" ? dataObj.retry_after_sec : undefined);
  const retryAfterSecs =
    typeof retryRaw === "number" && Number.isFinite(retryRaw) && retryRaw > 0
      ? Math.ceil(retryRaw)
      : undefined;

  let kind: StreamErrorKind = "unknown";
  if (
    lower.includes("quota") ||
    lower.includes("insufficient_quota") ||
    lower.includes("billing") ||
    lower.includes("balance") ||
    lower.includes("credit")
  ) {
    kind = "quota_exhausted";
  } else if (
    status === 429 ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    kind = "rate_limited";
  } else if (
    status === 401 ||
    status === 403 ||
    lower.includes("auth") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid_api_key") ||
    lower.includes("api key")
  ) {
    kind = "auth_failed";
  } else if (
    status === 404 ||
    lower.includes("model_not_found") ||
    lower.includes("no provider") ||
    lower.includes("unknown model")
  ) {
    kind = "model_not_found";
  } else if (
    lower.includes("network") ||
    lower.includes("fetch") ||
    lower.includes("econn") ||
    lower.includes("timeout") ||
    lower.includes("disconnected") ||
    lower.includes("abort")
  ) {
    kind = "network";
  }

  return {
    kind,
    message: msg || code || (status ? `HTTP ${status}` : "Stream interrupted"),
    code,
    httpStatus: status,
    retryAfterSecs,
    providerId:
      input.providerId ??
      (typeof dataObj.provider_id === "string" ? dataObj.provider_id : undefined),
    traceId: typeof dataObj.trace_id === "string" ? dataObj.trace_id : undefined,
    rawDetail:
      Object.keys(dataObj).length > 0
        ? JSON.stringify(dataObj, null, 2)
        : msg || undefined,
    partialPreserved: Boolean(input.partialPreserved),
    messageId: input.messageId,
  };
}

/* ── 8. Humanized Approval & Write-Tool Presentation ──────────────────── */

const SERVER_WRITE_TOOL_ACTIONS: Readonly<Record<string, string>> = {
  calendar_create_event: "创建日程",
  meetings_create_action_item: "创建会议行动项",
  memory_ingest: "写入空间记忆",
  memory_write: "写入空间记忆",
  memory_forget: "删除空间记忆",
  memory_delete: "删除空间记忆",
  node_run_task: "委托本机节点执行任务",
  delegate_local_task: "委托本机节点执行任务",
  table_create_record: "写入数据表记录",
  tables_create_record: "写入数据表记录",
  "core.tables.write": "写入数据表记录",
  "core.kb.write": "写入知识库文档",
  kb_write: "写入知识库文档",
  projects_create_task: "创建项目任务",
  projects_batch_transition_tasks: "批量流转项目任务",
  team_delegate_task: "委派协作任务",
  workflow_trigger: "触发工作流",
  ontology_execute_action: "执行本体动作",
  gitkb_sync_push: "推送代码知识库",
  "canvas.apply_layout": "应用画布布局",
  "workspace.write": "写入工作区文件",
  "workspace.write_file": "写入工作区文件",
  write_file: "写入工作区文件",
  "workspace.exec": "执行终端命令",
  shell_exec: "执行终端命令",
  bash: "执行终端命令",
};

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const IN_SPACE_UUID_RE =
  /\s*\bin\s+space\s+['"]?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]?/gi;
const EXECUTE_TOOL_RE = /^Execute\s+tool:\s*([a-zA-Z0-9_.-]+)\s*$/i;
const AGENT_WRITE_TOOL_RE =
  /^Agent\s+requested\s+write\s+tool\s+['"]([^'"]+)['"](?:\s*\(([^)]*)\))?(?:\s+in\s+space\s+['"]?[0-9a-f-]+['"]?)?\.?$/i;

export function normalizeApprovalToolCode(raw?: string | null): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/^tool\./i, "").trim();
  return cleaned || null;
}

export function resolveWriteToolChineseAction(toolName?: string | null): string | null {
  const code = normalizeApprovalToolCode(toolName);
  if (!code) return null;
  return SERVER_WRITE_TOOL_ACTIONS[code] ?? SERVER_WRITE_TOOL_ACTIONS[code.toLowerCase()] ?? null;
}

export function stripSpaceUuidArtifacts(text: string): string {
  return text
    .replace(IN_SPACE_UUID_RE, "")
    .replace(UUID_RE, "")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.;:!?，。；：！？])/g, "$1")
    .trim();
}

export interface FormattedApprovalPresentation {
  title: string;
  toolCode: string | null;
  payloadPreview: string;
}

export function formatApprovalPresentation(input: {
  title?: string | null;
  toolName?: string | null;
  payloadPreview?: string | null;
}): FormattedApprovalPresentation {
  const rawTitle = (input.title ?? "").trim();
  const rawPreview = (input.payloadPreview ?? "").trim();

  const execMatch = EXECUTE_TOOL_RE.exec(rawTitle);
  const agentReqMatch = AGENT_WRITE_TOOL_RE.exec(rawPreview);

  const toolCode =
    normalizeApprovalToolCode(input.toolName) ??
    normalizeApprovalToolCode(execMatch?.[1]) ??
    normalizeApprovalToolCode(agentReqMatch?.[1]);

  const chineseAction = resolveWriteToolChineseAction(toolCode);

  let title = rawTitle;
  const titleIsRawToolCode =
    Boolean(execMatch) ||
    !title ||
    (toolCode !== null &&
      (title.toLowerCase() === toolCode.toLowerCase() ||
        title.toLowerCase() === `tool.${toolCode.toLowerCase()}`));

  if (titleIsRawToolCode) {
    title = chineseAction ?? "执行写操作";
  } else {
    title = stripSpaceUuidArtifacts(title) || chineseAction || "执行写操作";
  }

  let payloadPreview = rawPreview;
  if (agentReqMatch) {
    const reqTool = normalizeApprovalToolCode(agentReqMatch[1]) ?? toolCode;
    const reqAction = resolveWriteToolChineseAction(reqTool) ?? chineseAction;
    const desc = stripSpaceUuidArtifacts(agentReqMatch[2] ?? "");
    const hasChineseDesc = /[\u4e00-\u9fff]/.test(desc);
    if (hasChineseDesc) {
      payloadPreview = desc;
    } else if (reqAction) {
      payloadPreview = `请求执行「${reqAction}」，等待人工确认`;
    } else {
      payloadPreview = "请求执行敏感写操作，等待人工确认";
    }
  } else if (payloadPreview) {
    payloadPreview = stripSpaceUuidArtifacts(payloadPreview);
  }

  return {
    title,
    toolCode,
    payloadPreview,
  };
}
