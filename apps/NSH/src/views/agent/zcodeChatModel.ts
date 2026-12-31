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
