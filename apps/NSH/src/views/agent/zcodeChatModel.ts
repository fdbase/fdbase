/**
 * Pure TypeScript conversation state, streaming coalescing, reasoning lifecycle,
 * consecutive read/search tool grouping, model-effort synchronization, and queued
 * follow-up message helpers shared by both `ChatStreamPane` and `BotsStreamPane`.
 *
 * Interaction design inspired by zai-org/ZCode (Apache-2.0).
 */
import type {
  ChatToolCall,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import type { ToolTraceStep } from "../bots/MessageRichBlocks";

/* ── 1. Streaming Delta Coalescing / Batching ─────────────────────────── */

export interface CoalescedDeltaChunk {
  text: string;
  thinking: string;
}

export interface DeltaCoalescer {
  pushText(chunk: string): void;
  pushThinking(chunk: string): void;
  flush(): void;
  dispose(): void;
  hasPending(): boolean;
}

/**
 * Coalesces rapid streaming `text` and `thinking` deltas into frame-paced batches
 * (default 16ms) to minimize signal write churn while preserving ordering.
 */
export function createDeltaCoalescer(
  onFlush: (chunk: CoalescedDeltaChunk) => void,
  windowMs = 16,
): DeltaCoalescer {
  let pendingText = "";
  let pendingThinking = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flushNow = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pendingText && !pendingThinking) return;
    const chunk: CoalescedDeltaChunk = {
      text: pendingText,
      thinking: pendingThinking,
    };
    pendingText = "";
    pendingThinking = "";
    onFlush(chunk);
  };

  const schedule = () => {
    if (windowMs <= 0) {
      flushNow();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(flushNow, windowMs);
  };

  return {
    pushText(chunk: string) {
      if (!chunk) return;
      pendingText += chunk;
      schedule();
    },
    pushThinking(chunk: string) {
      if (!chunk) return;
      pendingThinking += chunk;
      schedule();
    },
    flush: flushNow,
    dispose() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pendingText = "";
      pendingThinking = "";
    },
    hasPending() {
      return pendingText.length > 0 || pendingThinking.length > 0;
    },
  };
}

/* ── 2. Reasoning Elapsed Timer & Auto-Collapse State Machine ─────────── */

export interface ReasoningCollapseState {
  expanded: boolean;
  userToggled: boolean;
  wasStreaming: boolean;
}

export function createInitialReasoningCollapseState(streaming: boolean): ReasoningCollapseState {
  return {
    expanded: streaming,
    userToggled: false,
    wasStreaming: streaming,
  };
}

export type ReasoningCollapseEvent =
  | { type: "sync_streaming"; streaming: boolean }
  | { type: "toggle" };

/**
 * ZCode reasoning expansion invariant:
 * - Auto-expanded while streaming (unless the user explicitly toggled it).
 * - Auto-collapses into a compact summary line once streaming transitions true -> false,
 *   without overriding an explicit manual user toggle.
 */
export function reduceReasoningCollapseState(
  prev: ReasoningCollapseState,
  event: ReasoningCollapseEvent,
): ReasoningCollapseState {
  if (event.type === "toggle") {
    return {
      ...prev,
      expanded: !prev.expanded,
      userToggled: true,
    };
  }

  const nextStreaming = event.streaming;
  if (nextStreaming === prev.wasStreaming) {
    return prev;
  }

  if (nextStreaming) {
    return {
      expanded: prev.userToggled ? prev.expanded : true,
      userToggled: prev.userToggled,
      wasStreaming: true,
    };
  }

  // Transitioned from streaming -> finished: auto-collapse unless user manually interacted.
  return {
    expanded: prev.userToggled ? prev.expanded : false,
    userToggled: prev.userToggled,
    wasStreaming: false,
  };
}

/** Formats reasoning elapsed duration with crisp tabular-friendly precision (e.g. `3.4s`, `1m 12s`). */
export function formatReasoningElapsed(elapsedMs?: number | null): string {
  if (elapsedMs === null || elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs <= 0) {
    return "";
  }
  const totalSec = elapsedMs / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return `${mins}m ${remSec}s`;
}

/** Formats a tool call duration cleanly (e.g. `140ms`, `2.3s`). */
export function formatToolDuration(durationMs?: number | null): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

/** Extracts the latest non-empty line from streaming reasoning text for collapsed live preview. */
export function resolveReasoningLiveSummary(thinking: string): string {
  if (!thinking) return "";
  const lines = thinking.replace(/\r\n?/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? "";
    if (line.length > 0) return line;
  }
  return "";
}

/* ── 3. Consecutive Read/Search Tool Grouping ─────────────────────────── */

export type UnifiedToolStatus = "running" | "completed" | "failed" | "pending_approval";

export interface UnifiedToolStep {
  id: string;
  name: string;
  summary?: string;
  status: UnifiedToolStatus;
  args?: string;
  output?: string;
  error?: string;
  durationMs?: number;
  approvalId?: string | null;
}

export type ToolStepBlock =
  | {
      kind: "group";
      id: string;
      steps: UnifiedToolStep[];
      status: UnifiedToolStatus;
      totalDurationMs: number;
    }
  | {
      kind: "single";
      id: string;
      step: UnifiedToolStep;
    };

const READ_SEARCH_PATTERNS: readonly RegExp[] = [
  /\bread\b/i,
  /\bsearch\b/i,
  /\bgrep\b/i,
  /\bglob\b/i,
  /\bfind\b/i,
  /\blist\b/i,
  /\bls\b/i,
  /\bview\b/i,
  /\bget\b/i,
  /\bfetch\b/i,
  /\binspect\b/i,
  /\bstatus\b/i,
  /\bdiff\b/i,
  /\bquery\b/i,
  /\brecall\b/i,
  /read_file/i,
  /list_dir/i,
  /kb\.search/i,
  /kb\.read/i,
  /kb\.list/i,
  /memory\.recall/i,
];

const MUTATING_TOOL_PATTERNS: readonly RegExp[] = [
  /\bwrite\b/i,
  /\bedit\b/i,
  /\bdelete\b/i,
  /\bremove\b/i,
  /\bcreate\b/i,
  /\bupdate\b/i,
  /\bexec\b/i,
  /\bshell\b/i,
  /\bbash\b/i,
  /\brun\b/i,
  /\bpatch\b/i,
  /\bcommit\b/i,
];

/** Returns true when a tool is a read-only / search / inspection tool eligible for consecutive grouping. */
export function isReadOrSearchTool(toolName: string): boolean {
  const clean = toolName.trim();
  if (!clean) return false;
  if (MUTATING_TOOL_PATTERNS.some((re) => re.test(clean))) return false;
  return READ_SEARCH_PATTERNS.some((re) => re.test(clean));
}

export function aggregateToolStatuses(statuses: readonly UnifiedToolStatus[]): UnifiedToolStatus {
  if (statuses.some((s) => s === "failed")) return "failed";
  if (statuses.some((s) => s === "pending_approval")) return "pending_approval";
  if (statuses.some((s) => s === "running")) return "running";
  return "completed";
}

/**
 * Groups 2+ consecutive read/search tool calls (without pending approvals) into a
 * collapsible summary group card while preserving standalone mutating/approval steps.
 */
export function groupConsecutiveToolSteps(steps: readonly UnifiedToolStep[]): ToolStepBlock[] {
  const blocks: ToolStepBlock[] = [];
  let buffer: UnifiedToolStep[] = [];

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    if (buffer.length === 1) {
      const only = buffer[0];
      blocks.push({ kind: "single", id: only.id, step: only });
    } else {
      const totalDurationMs = buffer.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
      blocks.push({
        kind: "group",
        id: `group:${buffer[0].id}:${buffer.length}`,
        steps: buffer,
        status: aggregateToolStatuses(buffer.map((s) => s.status)),
        totalDurationMs,
      });
    }
    buffer = [];
  };

  for (const step of steps) {
    const groupable =
      isReadOrSearchTool(step.name) &&
      !step.approvalId &&
      step.status !== "pending_approval";
    if (groupable) {
      buffer.push(step);
    } else {
      flushBuffer();
      blocks.push({ kind: "single", id: step.id, step });
    }
  }
  flushBuffer();
  return blocks;
}

function serializeToolField(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") return val.trim() ? val : undefined;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

export function chatToolCallsToUnifiedSteps(calls: readonly ChatToolCall[]): UnifiedToolStep[] {
  return calls.map((tc) => ({
    id: tc.id,
    name: tc.name,
    summary: tc.summary,
    status: tc.status,
    args: serializeToolField(tc.args),
    output: tc.status === "failed" ? undefined : tc.output,
    error: tc.error ?? (tc.status === "failed" ? tc.output : undefined),
    durationMs: tc.duration_ms,
    approvalId: null,
  }));
}

export function toolTraceStepsToUnifiedSteps(steps: readonly ToolTraceStep[]): UnifiedToolStep[] {
  return steps.map((s) => ({
    id: s.id,
    name: s.toolName,
    summary: s.summary,
    status: s.status,
    approvalId: s.approvalId ?? null,
  }));
}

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

/** Resolves normalized, ordered reasoning effort levels supported by a gateway model. */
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

/**
 * Synchronizes reasoning effort when switching models:
 * - Preserves current effort if the newly selected model supports it.
 * - Falls back to the model's `default_effort` if valid.
 * - Otherwise picks the first non-off supported level (or `"off"` if thinking unsupported).
 */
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

/** Cycles cleanly to the next supported reasoning effort level. */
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

/** Computes progress bar step count for compact effort meter (0 when `off`). */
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

/** Filters gateway models by query and groups them by provider, with an optional recent list. */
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

/* ── 7. Humanized Approval & Write-Tool Presentation ──────────────────── */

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

/** Strips debug `in space <uuid>` phrases and bare UUIDs while keeping readable content intact. */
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

/**
 * Formats server/local HITL approval titles & payload previews into clear Chinese actions
 * plus a concise tool code, removing `Execute tool: ...`, `in space <uuid>`, and bare UUIDs.
 */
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

/* ── 8. Seen Asymmetric Motion Gate & 360ms Streaming Collapse Exit ─────── */

export const PEER_MESSAGE_ENTER_MS = 220;
export const SELF_MESSAGE_ENTER_MS = 360;
export const STREAM_COLLAPSE_EXIT_MS = 360;

export interface MessageMotionDecision {
  animate: boolean;
  durationMs: number;
  easing: [number, number, number, number];
  translateY: [number, number];
  scale: [number, number];
}

export interface SeenMotionGate {
  seed(ids: readonly string[]): void;
  has(id: string): boolean;
  resolve(input: { id: string; isUser: boolean; isAtBottom: boolean }): MessageMotionDecision;
  clear(): void;
}

export function createSeenMotionGate(): SeenMotionGate {
  const seen = new Set<string>();
  return {
    seed(ids: readonly string[]) {
      for (const id of ids) {
        if (id) seen.add(id);
      }
    },
    has(id: string) {
      return seen.has(id);
    },
    resolve({ id, isUser, isAtBottom }) {
      if (seen.has(id)) {
        return {
          animate: false,
          durationMs: 0,
          easing: [0.23, 1, 0.32, 1],
          translateY: [0, 0],
          scale: [1, 1],
        };
      }
      seen.add(id);
      if (isUser) {
        return {
          animate: true,
          durationMs: SELF_MESSAGE_ENTER_MS,
          easing: [0.33, 1, 0.68, 1],
          translateY: [10, 0],
          scale: [1, 1],
        };
      }
      if (!isAtBottom) {
        return {
          animate: false,
          durationMs: 0,
          easing: [0.23, 1, 0.32, 1],
          translateY: [0, 0],
          scale: [1, 1],
        };
      }
      return {
        animate: true,
        durationMs: PEER_MESSAGE_ENTER_MS,
        easing: [0.23, 1, 0.32, 1],
        translateY: [10, 0],
        scale: [0.96, 1],
      };
    },
    clear() {
      seen.clear();
    },
  };
}

export interface StreamingExitState {
  visible: boolean;
  exiting: boolean;
}

export function reduceStreamingExitState(
  prev: StreamingExitState,
  event: { type: "stream_change"; active: boolean } | { type: "exit_done" },
): StreamingExitState {
  if (event.type === "exit_done") {
    return prev.exiting ? { visible: false, exiting: false } : prev;
  }
  if (event.active) {
    return { visible: true, exiting: false };
  }
  if (prev.visible && !prev.exiting) {
    return { visible: true, exiting: true };
  }
  return prev;
}

/* ── 9. Approval Redaction (••••), 64 KiB Cap & Adjacent Settled Folding ─ */

export const APPROVAL_PAYLOAD_MAX_BYTES = 64 * 1024;
export const REDACTION_MASK = "••••";

const SENSITIVE_KEY_RE =
  /(?:^|[_.\-\s])(token|secret|password|passwd|pwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)(?:$|[_.\-\s])/i;

const INLINE_SENSITIVE_KV_RE =
  /((?:["']?[a-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[a-z0-9_.-]*["']?)\s*[:=]\s*)(?:(["'])(?:\\.|(?!\2)[^\\\r\n])*\2|(?:Bearer\s+)?[^\s,;'"}\]]+)/gi;

export function isSensitiveApprovalKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

export function redactSensitiveApprovalText(text: string): string {
  if (!text) return "";
  return text.replace(
    INLINE_SENSITIVE_KV_RE,
    (_full, prefix: string, quote?: string) =>
      quote ? `${prefix}${quote}${REDACTION_MASK}${quote}` : `${prefix}${REDACTION_MASK}`,
  );
}

export function redactSensitiveApprovalValue(value: unknown, depth = 0): unknown {
  if (depth > 10 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveApprovalText(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveApprovalValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveApprovalKey(k)
        ? REDACTION_MASK
        : redactSensitiveApprovalValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function utf8ByteLen(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export interface TruncatedApprovalPayload {
  text: string;
  truncated: boolean;
  omittedBytes: number;
  omittedLines: number;
  totalBytes: number;
}

export function truncateApprovalPayload(
  raw: string,
  maxBytes = APPROVAL_PAYLOAD_MAX_BYTES,
): TruncatedApprovalPayload {
  const totalBytes = utf8ByteLen(raw);
  if (totalBytes <= maxBytes) {
    return { text: raw, truncated: false, omittedBytes: 0, omittedLines: 0, totalBytes };
  }
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8ByteLen(raw.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && raw.charCodeAt(lo - 1) >= 0xd800 && raw.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }
  const kept = raw.slice(0, lo);
  const dropped = raw.slice(lo);
  const omittedBytes = Math.max(0, totalBytes - utf8ByteLen(kept));
  const omittedLines = dropped ? dropped.split(/\r?\n/).length : 0;
  return {
    text: `${kept}\n… 已省略 ${omittedBytes} 字节（约 ${omittedLines} 行，上限 64 KiB）`,
    truncated: true,
    omittedBytes,
    omittedLines,
    totalBytes,
  };
}

export function formatApprovalPayloadWithRedaction(
  payload: unknown,
  maxBytes = APPROVAL_PAYLOAD_MAX_BYTES,
): TruncatedApprovalPayload | null {
  if (payload === null || payload === undefined) return null;
  let rendered = "";
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      rendered = JSON.stringify(redactSensitiveApprovalValue(parsed), null, 2);
    } catch {
      rendered = redactSensitiveApprovalText(trimmed);
    }
  } else {
    try {
      rendered = JSON.stringify(redactSensitiveApprovalValue(payload), null, 2);
    } catch {
      rendered = redactSensitiveApprovalText(String(payload));
    }
  }
  if (!rendered.trim()) return null;
  return truncateApprovalPayload(rendered, maxBytes);
}

export type SettledApprovalOutcome =
  | "allow_once"
  | "allow_always"
  | "denied"
  | "failed"
  | "cancelled"
  | "expired";

export interface SettledApprovalSummaryItem {
  id: string;
  title: string;
  toolCode?: string | null;
  outcome: SettledApprovalOutcome;
  payloadPreview?: string;
}

export type CollapsedSettledApprovalEntry<
  T extends SettledApprovalSummaryItem = SettledApprovalSummaryItem,
> =
  | { kind: "single"; item: T }
  | {
      kind: "group";
      id: string;
      items: T[];
      headline: string;
      summaryOutcome: SettledApprovalOutcome;
      summaryStatusLabel: string | null;
    };

const SETTLED_SEVERITY: Readonly<Record<SettledApprovalOutcome, number>> = {
  failed: 5,
  denied: 4,
  allow_always: 3,
  cancelled: 2,
  expired: 1,
  allow_once: 0,
};

export function formatSettledOutcomeLabel(outcome: SettledApprovalOutcome): string | null {
  switch (outcome) {
    case "allow_once":
      return null;
    case "allow_always":
      return "始终允许";
    case "denied":
      return "已拒绝";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "expired":
      return "已过期";
  }
}

export function mapApprovalStatusToOutcome(status: string): SettledApprovalOutcome {
  const s = status.toLowerCase();
  if (s === "failed" || s === "error") return "failed";
  if (s === "rejected" || s === "denied" || s === "deny") return "denied";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (s === "expired") return "expired";
  if (s === "allow_workspace" || s === "allow_always") return "allow_always";
  return "allow_once";
}

export function collapseAdjacentSettledApprovals<T extends SettledApprovalSummaryItem>(
  items: readonly T[],
): CollapsedSettledApprovalEntry<T>[] {
  if (items.length === 0) return [];
  if (items.length === 1) return [{ kind: "single", item: items[0] }];
  let worst: SettledApprovalOutcome = "allow_once";
  for (const item of items) {
    if (SETTLED_SEVERITY[item.outcome] > SETTLED_SEVERITY[worst]) {
      worst = item.outcome;
    }
  }
  return [
    {
      kind: "group",
      id: `settled-group-${items[0].id}-${items.length}`,
      items: [...items],
      headline: `已执行 ${items.length} 项审批操作`,
      summaryOutcome: worst,
      summaryStatusLabel: formatSettledOutcomeLabel(worst),
    },
  ];
}

/* ── 10. Double-Esc (500ms) Scope Stack, Smart Paste & Per-Key Drafts ──── */

export const DOUBLE_ESC_WINDOW_MS = 500;

export type DoubleEscAction = "ignored" | "armed" | "stop";

export interface DoubleEscInput {
  nowMs: number;
  isStreaming: boolean;
  hasBlockingOverlay: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

export interface DoubleEscController {
  handleEscape(input: DoubleEscInput): DoubleEscAction;
  reset(): void;
  isArmed(nowMs?: number): boolean;
}

export function createDoubleEscController(windowMs = DOUBLE_ESC_WINDOW_MS): DoubleEscController {
  let armedAtMs: number | null = null;
  return {
    handleEscape(input: DoubleEscInput): DoubleEscAction {
      if (input.repeat || input.isComposing) return "ignored";
      if (input.hasBlockingOverlay || !input.isStreaming) {
        armedAtMs = null;
        return "ignored";
      }
      if (armedAtMs !== null && input.nowMs - armedAtMs <= windowMs) {
        armedAtMs = null;
        return "stop";
      }
      armedAtMs = input.nowMs;
      return "armed";
    },
    reset() {
      armedAtMs = null;
    },
    isArmed(nowMs = Date.now()) {
      return armedAtMs !== null && nowMs - armedAtMs <= windowMs;
    },
  };
}

export function classifyClipboardPaste(input: {
  hasImage: boolean;
  hasPlainText: boolean;
}): "image" | "text" {
  return input.hasImage && !input.hasPlainText ? "image" : "text";
}

export class ComposerDraftStore {
  private readonly map = new Map<string, string>();
  get(key: string): string {
    return this.map.get(key) ?? "";
  }
  set(key: string, value: string): void {
    if (!key) return;
    if (!value) this.map.delete(key);
    else this.map.set(key, value);
  }
  clear(key: string): void {
    this.map.delete(key);
  }
}

export const sharedNshDraftStore = new ComposerDraftStore();
