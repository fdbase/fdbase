/**
 * Pure TypeScript streaming delta coalescing, scroll-follow ownership state machine,
 * reasoning lifecycle, categorized & subagent-nested tool grouping, and bounded summary
 * ticker shared by `ChatStreamPane` & `BotsStreamPane`.
 *
 * Model/effort/queue/error/approval helpers live in `./agentChatHelpers.ts` and are
 * re-exported here for 100% backward compatibility.
 */
import type { ChatToolCall } from "../../lib/types";
import type { ToolTraceStep } from "../bots/MessageRichBlocks";

export * from "./agentChatHelpers";

/* ── 1. Scroll-Aware Adaptive Streaming Delta Coalescer (ZC-02) ───────── */

export interface CoalescedDeltaChunk {
  text: string;
  thinking: string;
}

export interface DeltaCoalescerOptions {
  /** Frame-paced flush window when anchored at bottom (default `16ms`). */
  windowMs?: number;
  /** Relaxed flush window while user is scrolled up reading history (default `80ms`). */
  awayWindowMs?: number;
}

export interface DeltaCoalescer {
  pushText(chunk: string): void;
  pushThinking(chunk: string): void;
  /** Switches between bottom-anchored (`16ms`) and away-from-bottom (`80ms`) pacing. */
  setAwayFromBottom(away: boolean): void;
  getWindowMs(): number;
  flush(): void;
  dispose(): void;
  hasPending(): boolean;
}

export function createDeltaCoalescer(
  onFlush: (chunk: CoalescedDeltaChunk) => void,
  windowOrOpts: number | DeltaCoalescerOptions = 16,
): DeltaCoalescer {
  const baseWindowMs =
    typeof windowOrOpts === "number" ? windowOrOpts : (windowOrOpts.windowMs ?? 16);
  const awayWindowMs =
    typeof windowOrOpts === "number"
      ? Math.max(80, windowOrOpts)
      : (windowOrOpts.awayWindowMs ?? 80);

  let awayFromBottom = false;
  let pendingText = "";
  let pendingThinking = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  const activeWindowMs = () => (awayFromBottom ? awayWindowMs : baseWindowMs);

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
    const ms = activeWindowMs();
    if (ms <= 0) {
      flushNow();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(flushNow, ms);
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
    setAwayFromBottom(away: boolean) {
      const next = Boolean(away);
      if (next === awayFromBottom) return;
      awayFromBottom = next;
      if (!next && (pendingText.length > 0 || pendingThinking.length > 0)) {
        flushNow();
      }
    },
    getWindowMs() {
      return activeWindowMs();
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

/* ── 1b. Pure Scroll-Follow State Machine (ZC-02) ─────────────────────── */

export const BOTTOM_ANCHOR_EPSILON_PX = 48;
export const SCROLL_INTENT_TTL_MS = 1200;

export interface StreamScrollFollowState {
  following: boolean;
  unreadCount: number;
  lastUserScrollAt: number;
}

export type StreamScrollFollowEvent =
  | { type: "scroll"; offsetY: number; now?: number }
  | { type: "new_content"; count?: number }
  | { type: "jump_to_bottom" }
  | { type: "reset" };

export function createInitialStreamScrollFollowState(): StreamScrollFollowState {
  return { following: true, unreadCount: 0, lastUserScrollAt: 0 };
}

export function resolveStreamScrollFollowState(
  prev: StreamScrollFollowState,
  event: StreamScrollFollowEvent,
): StreamScrollFollowState {
  if (event.type === "reset" || event.type === "jump_to_bottom") {
    return { following: true, unreadCount: 0, lastUserScrollAt: 0 };
  }
  if (event.type === "scroll") {
    const isAway = event.offsetY > BOTTOM_ANCHOR_EPSILON_PX;
    if (isAway) {
      return {
        ...prev,
        following: false,
        lastUserScrollAt: event.now ?? Date.now(),
      };
    }
    if (!prev.following || prev.unreadCount > 0) {
      return { following: true, unreadCount: 0, lastUserScrollAt: 0 };
    }
    return prev;
  }
  if (prev.following) return prev;
  const delta = Math.max(1, event.count ?? 1);
  return {
    ...prev,
    unreadCount: prev.unreadCount + delta,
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

  return {
    expanded: prev.userToggled ? prev.expanded : false,
    userToggled: prev.userToggled,
    wasStreaming: false,
  };
}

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

export function formatToolDuration(durationMs?: number | null): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function resolveReasoningLiveSummary(thinking: string): string {
  if (!thinking) return "";
  const lines = thinking.replace(/\r\n?/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? "";
    if (line.length > 0) return line;
  }
  return "";
}

export function resolveReasoningLiveTailExcerpt(thinking: string, maxChars = 72): string {
  const line = resolveReasoningLiveSummary(thinking).replace(/^[-*#>\s]+/, "").trim();
  if (!line) return "";
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(12, maxChars - 1))}…`;
}

/* ── 3. Categorized, Subagent-Nested & Consecutive Tool Grouping (ZC-04/26) */

export type UnifiedToolStatus = "running" | "completed" | "failed" | "pending_approval";

export type ToolStepCategory = "read" | "search" | "edit" | "execute" | "mcp" | "subagent";

export interface UnifiedToolStep {
  id: string;
  name: string;
  summary?: string;
  status: UnifiedToolStatus;
  category?: ToolStepCategory;
  args?: string;
  output?: string;
  error?: string;
  durationMs?: number;
  approvalId?: string | null;
  parentToolCallId?: string | null;
  subagentType?: string | null;
  filePath?: string | null;
  diffPatch?: string | null;
  addedLines?: number;
  deletedLines?: number;
  backgroundTaskId?: string | null;
  childSteps?: UnifiedToolStep[];
  isLive?: boolean;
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

const SUBAGENT_PATTERNS: readonly RegExp[] = [
  /subagent/i,
  /\btask\b/i,
  /\bdelegate\b/i,
  /agent\.spawn/i,
  /invoke_subagent/i,
];

const SHELL_EXEC_PATTERNS: readonly RegExp[] = [
  /\bexec\b/i,
  /\bshell\b/i,
  /\bbash\b/i,
  /\bterminal\b/i,
  /\bcommand\b/i,
  /run_command/i,
];

const EDIT_TOOL_PATTERNS: readonly RegExp[] = [
  /write_file/i,
  /edit_file/i,
  /apply_patch/i,
  /\bwrite\b/i,
  /\bedit\b/i,
  /\bpatch\b/i,
  /\bcreate_file\b/i,
];

const SEARCH_TOOL_PATTERNS: readonly RegExp[] = [
  /\bsearch\b/i,
  /\bgrep\b/i,
  /\bglob\b/i,
  /\bfind\b/i,
  /\bquery\b/i,
  /\brecall\b/i,
];

export function classifyToolStep(
  step: Pick<UnifiedToolStep, "name" | "category" | "subagentType">,
): ToolStepCategory {
  if (step.category) return step.category;
  if (step.subagentType) return "subagent";
  const name = step.name.trim();
  if (SUBAGENT_PATTERNS.some((re) => re.test(name))) return "subagent";
  if (/^mcp[.:/_-]/i.test(name) || name.includes("__")) return "mcp";
  if (SHELL_EXEC_PATTERNS.some((re) => re.test(name))) return "execute";
  if (EDIT_TOOL_PATTERNS.some((re) => re.test(name))) return "edit";
  if (SEARCH_TOOL_PATTERNS.some((re) => re.test(name))) return "search";
  if (READ_SEARCH_PATTERNS.some((re) => re.test(name))) return "read";
  return "mcp";
}

export function isReadOrSearchTool(toolName: string): boolean {
  const clean = toolName.trim();
  if (!clean) return false;
  if (MUTATING_TOOL_PATTERNS.some((re) => re.test(clean))) return false;
  if (SUBAGENT_PATTERNS.some((re) => re.test(clean))) return false;
  return READ_SEARCH_PATTERNS.some((re) => re.test(clean));
}

export function aggregateToolStatuses(statuses: readonly UnifiedToolStatus[]): UnifiedToolStatus {
  if (statuses.some((s) => s === "failed")) return "failed";
  if (statuses.some((s) => s === "pending_approval")) return "pending_approval";
  if (statuses.some((s) => s === "running")) return "running";
  return "completed";
}

export function nestSubagentToolSteps(steps: readonly UnifiedToolStep[]): UnifiedToolStep[] {
  const byId = new Map<string, UnifiedToolStep>();
  const childrenByParent = new Map<string, UnifiedToolStep[]>();
  const roots: UnifiedToolStep[] = [];

  for (const s of steps) {
    byId.set(s.id, s);
  }

  for (const s of steps) {
    const parentId = s.parentToolCallId?.trim();
    if (parentId && byId.has(parentId) && parentId !== s.id) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(s);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(s);
    }
  }

  return roots.map((step) => {
    const nested = childrenByParent.get(step.id);
    if (!nested || nested.length === 0) return step;
    const mergedChildren = [...(step.childSteps ?? []), ...nested];
    return {
      ...step,
      category: "subagent",
      childSteps: mergedChildren,
    };
  });
}

export function groupConsecutiveToolSteps(steps: readonly UnifiedToolStep[]): ToolStepBlock[] {
  const topLevel = nestSubagentToolSteps(steps);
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

  for (const step of topLevel) {
    const groupable =
      isReadOrSearchTool(step.name) &&
      !step.approvalId &&
      step.status !== "pending_approval" &&
      classifyToolStep(step) !== "subagent";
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

export interface TurnWorkSummary {
  totalSteps: number;
  totalDurationMs: number;
  running: boolean;
  failedCount: number;
  editCount: number;
  executeCount: number;
  readSearchCount: number;
  subagentCount: number;
}

export function computeTurnWorkSummary(steps: readonly UnifiedToolStep[]): TurnWorkSummary {
  let totalDurationMs = 0;
  let running = false;
  let failedCount = 0;
  let editCount = 0;
  let executeCount = 0;
  let readSearchCount = 0;
  let subagentCount = 0;

  for (const step of steps) {
    totalDurationMs += step.durationMs ?? 0;
    if (step.status === "running" || step.status === "pending_approval") running = true;
    if (step.status === "failed") failedCount += 1;
    const cat = classifyToolStep(step);
    if (cat === "edit") editCount += 1;
    else if (cat === "execute") executeCount += 1;
    else if (cat === "read" || cat === "search") readSearchCount += 1;
    else if (cat === "subagent") subagentCount += 1;
  }

  return {
    totalSteps: steps.length,
    totalDurationMs,
    running,
    failedCount,
    editCount,
    executeCount,
    readSearchCount,
    subagentCount,
  };
}

export interface BoundedSummaryScroller<T> {
  push(item: T): void;
  dispose(): void;
}

export function createBoundedSummaryScroller<T>(
  onDisplay: (item: T) => void,
  opts?: { stepIntervalMs?: number; maxPending?: number; driftThresholdMs?: number },
): BoundedSummaryScroller<T> {
  const intervalMs = opts?.stepIntervalMs ?? 180;
  const maxPending = Math.max(1, opts?.maxPending ?? 2);
  const driftThresholdMs = opts?.driftThresholdMs ?? 250;

  const queue: T[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt = 0;
  let hasDisplayed = false;

  const scheduleNext = () => {
    if (timer !== null || queue.length === 0) return;
    scheduledAt = Date.now();
    timer = setTimeout(() => {
      timer = null;
      const elapsed = Date.now() - scheduledAt;
      if (elapsed - intervalMs > driftThresholdMs && queue.length > 1) {
        const tail = queue[queue.length - 1];
        queue.length = 0;
        onDisplay(tail);
        return;
      }
      const next = queue.shift();
      if (next !== undefined) {
        onDisplay(next);
      }
      if (queue.length > 0) {
        scheduleNext();
      }
    }, intervalMs);
  };

  return {
    push(item: T) {
      if (!hasDisplayed) {
        hasDisplayed = true;
        onDisplay(item);
        return;
      }
      queue.push(item);
      if (queue.length > maxPending) {
        queue.splice(0, queue.length - maxPending);
      }
      scheduleNext();
    },
    dispose() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      queue.length = 0;
    },
  };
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

function extractArgField(args: unknown, keys: readonly string[]): string | null {
  let obj: Record<string, unknown> | null = null;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    obj = args as Record<string, unknown>;
  } else if (typeof args === "string" && args.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  if (!obj) return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function countDiffLines(patch?: string | null): { added: number; deleted: number } {
  if (!patch) return { added: 0, deleted: 0 };
  let added = 0;
  let deleted = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
  }
  return { added, deleted };
}

export function chatToolCallsToUnifiedSteps(
  calls: readonly ChatToolCall[],
  isLive = false,
): UnifiedToolStep[] {
  return calls.map((tc) => {
    const ext = tc as ChatToolCall & {
      parent_tool_call_id?: string | null;
      parentToolCallId?: string | null;
      subagent_type?: string | null;
      subagentType?: string | null;
      diff?: string | null;
      background_task_id?: string | null;
      backgroundTaskId?: string | null;
    };
    const filePath = extractArgField(tc.args, ["path", "file_path", "filePath", "target_file"]);
    const diffPatch =
      typeof ext.diff === "string"
        ? ext.diff
        : tc.output && /^(diff --git|@@\s|--- |\+\+\+ )/m.test(tc.output)
          ? tc.output
          : null;
    const counts = countDiffLines(diffPatch);
    return {
      id: tc.id,
      name: tc.name,
      summary: tc.summary,
      status: tc.status,
      args: serializeToolField(tc.args),
      output: tc.status === "failed" ? undefined : tc.output,
      error: tc.error ?? (tc.status === "failed" ? tc.output : undefined),
      durationMs: tc.duration_ms,
      approvalId: null,
      parentToolCallId: ext.parent_tool_call_id ?? ext.parentToolCallId ?? null,
      subagentType:
        ext.subagent_type ??
        ext.subagentType ??
        extractArgField(tc.args, ["subagent_type", "subagentType", "agent"]),
      filePath,
      diffPatch,
      addedLines: counts.added,
      deletedLines: counts.deleted,
      backgroundTaskId:
        ext.background_task_id ??
        ext.backgroundTaskId ??
        extractArgField(tc.args, ["task_id", "taskId", "backgroundTaskId"]),
      isLive,
    };
  });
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
  /((?:["']?\b[a-z0-9_.-]{0,24}(?:token|secret|password|passwd|pwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[a-z0-9_.-]{0,24}["']?)\s*[:=]\s*)(?:(["'])(?:\\.|(?!\2)[^\\\r\n])*\2|(?:Bearer\s+)?[^\s,;'"}\]]+)/gi;

export function isSensitiveApprovalKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

export function redactSensitiveApprovalText(text: string): string {
  if (!text || (!text.includes(":") && !text.includes("="))) return text ?? "";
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
