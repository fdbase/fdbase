/**
 * Pure TypeScript conversation state, Scroll-Aware streaming delta coalescing (ZC-02),
 * scroll follow state reconciliation, reasoning lifecycle & live tail excerpt (ZC-04),
 * categorized tool grouping (`explore`/`change`/`run`) & `parentToolCallId` subagent
 * pairing (ZC-04 & ZC-26), bounded rolling summary controller, model-effort synchronization,
 * queued follow-up message helpers, and bilingual approval presentation (ZC-14)
 * shared by both `ChatStreamPane` and `BotsStreamPane`.
 *
 * Interaction design inspired by zai-org/ZCode (Apache-2.0).
 */
import { localePreference } from "../../lib/i18n";
import type {
  ChatToolCall,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import type { ToolTraceStep } from "../bots/MessageRichBlocks";

/* ── 1. Scroll-Aware Adaptive Streaming Delta Coalescing (ZC-02) ──────── */

/** Default batch window while following the bottom of the stream (16–24ms target). */
export const DEFAULT_FOLLOWING_COALESCE_MS = 20;
/** Relaxed batch window when user has scrolled up (>48px) to preserve wheel budget. */
export const SCROLLED_UP_COALESCE_MS = 80;

export interface CoalescedDeltaChunk {
  text: string;
  thinking: string;
}

export interface DeltaCoalescerOptions {
  /** Legacy/base batch window in ms when following bottom (default 20ms). */
  windowMs?: number;
  /** Explicit batch window while following bottom (16–24ms, default `windowMs ?? 20`). */
  followingWindowMs?: number;
  /** Relaxed batch window when scrolled up away from bottom (default 80ms). */
  scrolledUpWindowMs?: number;
  /** Reactive/callback predicate indicating whether viewport is following bottom. */
  isFollowingBottom?: () => boolean;
}

export interface DeltaCoalescer {
  pushText(chunk: string): void;
  pushThinking(chunk: string): void;
  /** Updates scroll-following state; returning to bottom immediately flushes buffered deltas. */
  setFollowingBottom(following: boolean): void;
  /** Returns the currently active coalescing window in milliseconds. */
  getActiveWindowMs(): number;
  flush(): void;
  dispose(): void;
  hasPending(): boolean;
}

/**
 * Scroll-Aware adaptive delta coalescer (`ZC-02`):
 * - Follows bottom at `16–24ms` (default 20ms) for crisp streaming cadence.
 * - Drops to `80ms` when user scrolls up away from the bottom anchor so scrolling stays smooth.
 * - Immediately flushes buffered deltas on return to bottom, stream completion, or before dispose.
 * - Accepts either a legacy numeric `windowMs` or `DeltaCoalescerOptions`.
 */
export function createDeltaCoalescer(
  onFlush: (chunk: CoalescedDeltaChunk) => void,
  windowMsOrOptions: number | DeltaCoalescerOptions = DEFAULT_FOLLOWING_COALESCE_MS,
): DeltaCoalescer {
  const opts: DeltaCoalescerOptions =
    typeof windowMsOrOptions === "number"
      ? { windowMs: windowMsOrOptions }
      : windowMsOrOptions;

  const followingWindowMs =
    typeof opts.followingWindowMs === "number"
      ? opts.followingWindowMs
      : typeof opts.windowMs === "number"
        ? opts.windowMs
        : DEFAULT_FOLLOWING_COALESCE_MS;

  const scrolledUpWindowMs =
    typeof opts.scrolledUpWindowMs === "number"
      ? opts.scrolledUpWindowMs
      : Math.max(followingWindowMs, SCROLLED_UP_COALESCE_MS);

  let followingBottom = true;
  let pendingText = "";
  let pendingThinking = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const isFollowing = (): boolean => {
    if (typeof opts.isFollowingBottom === "function") {
      return Boolean(opts.isFollowingBottom());
    }
    return followingBottom;
  };

  const getActiveWindowMs = (): number => {
    if (followingWindowMs <= 0) return 0;
    return isFollowing() ? followingWindowMs : scrolledUpWindowMs;
  };

  const flushNow = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (disposed || (!pendingText && !pendingThinking)) return;
    const chunk: CoalescedDeltaChunk = {
      text: pendingText,
      thinking: pendingThinking,
    };
    pendingText = "";
    pendingThinking = "";
    onFlush(chunk);
  };

  const schedule = () => {
    if (disposed) return;
    const delay = getActiveWindowMs();
    if (delay <= 0) {
      flushNow();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(flushNow, delay);
  };

  return {
    pushText(chunk: string) {
      if (!chunk || disposed) return;
      pendingText += chunk;
      schedule();
    },
    pushThinking(chunk: string) {
      if (!chunk || disposed) return;
      pendingThinking += chunk;
      schedule();
    },
    setFollowingBottom(nextFollowing: boolean) {
      const wasFollowing = followingBottom;
      followingBottom = Boolean(nextFollowing);
      if (!wasFollowing && followingBottom) {
        // Returning to bottom flushes immediately so user sees zero lag or dropped chars.
        flushNow();
      }
    },
    getActiveWindowMs,
    flush: flushNow,
    dispose() {
      disposed = true;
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

/* ── 1b. Stream Scroll Follow State Reconciliation (ZC-02) ────────────── */

/** Distance threshold (px) from the bottom edge still considered anchored at bottom. */
export const BOTTOM_ANCHOR_EPSILON_PX = 48;
/** Time window (ms) honoring explicit user upward scroll intent before auto-follow resumes. */
export const SCROLL_INTENT_TTL_MS = 1200;

export interface StreamScrollFollowInput {
  /** Distance from the visual bottom of the timeline in points/pixels (`>= 0`). */
  distanceFromBottomPx: number;
  /** True while user is actively dragging/wheeling the list. */
  isUserDragging?: boolean;
  /** Timestamp (ms) of the most recent explicit upward scroll gesture by the user. */
  lastUserScrollUpAtMs?: number | null;
  /** Current clock timestamp (ms), injectable for deterministic unit tests. */
  nowMs?: number;
  /** Override bottom anchor epsilon (default `BOTTOM_ANCHOR_EPSILON_PX = 48`). */
  epsilonPx?: number;
  /** Override user intent TTL (default `SCROLL_INTENT_TTL_MS = 1200`). */
  intentTtlMs?: number;
}

export interface StreamScrollFollowState {
  atBottom: boolean;
  shouldAutoFollow: boolean;
  showScrollToBottomPill: boolean;
  distanceFromBottomPx: number;
  intentActive: boolean;
}

/**
 * Pure scroll ownership reconciler shared by `ChatStreamPane` and `BotsStreamPane`:
 * - Users scrolled `> 48px` away from bottom keep full scroll control (never stolen by chunks).
 * - Recent upward scroll intent (`< 1200ms`) suppresses auto-follow even near the bottom edge.
 */
export function resolveStreamScrollFollowState(
  input: StreamScrollFollowInput,
): StreamScrollFollowState {
  const epsilon =
    typeof input.epsilonPx === "number" && Number.isFinite(input.epsilonPx)
      ? Math.max(0, input.epsilonPx)
      : BOTTOM_ANCHOR_EPSILON_PX;
  const ttl =
    typeof input.intentTtlMs === "number" && Number.isFinite(input.intentTtlMs)
      ? Math.max(0, input.intentTtlMs)
      : SCROLL_INTENT_TTL_MS;

  const rawDist = Number.isFinite(input.distanceFromBottomPx)
    ? Math.max(0, input.distanceFromBottomPx)
    : 0;
  const atBottom = rawDist <= epsilon;
  const now = typeof input.nowMs === "number" && Number.isFinite(input.nowMs)
    ? input.nowMs
    : Date.now();
  const intentActive =
    typeof input.lastUserScrollUpAtMs === "number" &&
    Number.isFinite(input.lastUserScrollUpAtMs) &&
    now - input.lastUserScrollUpAtMs >= 0 &&
    now - input.lastUserScrollUpAtMs < ttl;

  const shouldAutoFollow = atBottom && !input.isUserDragging && !intentActive;

  return {
    atBottom,
    shouldAutoFollow,
    showScrollToBottomPill: !atBottom,
    distanceFromBottomPx: rawDist,
    intentActive,
  };
}

/* ── 2. Reasoning Elapsed Timer, Tail Excerpt & Collapse State Machine ── */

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
 * Reasoning expansion reducer:
 * - Preserves explicit user toggles across streaming transitions.
 * - Auto-collapses into a compact summary line when streaming transitions true -> false.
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

/**
 * Extracts a single-line compact tail excerpt (`ZC-04`) for the collapsed `<=32px`
 * `ReasoningBlock` pill: strips leading markdown markers (`#`, `-`, `*`, `>`), collapses
 * whitespace, and clips cleanly to `maxChars` showing the freshest tail words.
 */
export function resolveReasoningLiveTailExcerpt(
  thinking: string,
  maxChars = 72,
): string {
  const latest = resolveReasoningLiveSummary(thinking);
  if (!latest) return "";
  const stripped = latest
    .replace(/^(?:#{1,6}|[-*+>]|\d+[.)])\s+/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  const limit = Math.max(12, Math.floor(maxChars));
  if (stripped.length <= limit) return stripped;
  return `…${stripped.slice(stripped.length - (limit - 1)).trimStart()}`;
}

/* ── 3. Categorized Tool Grouping (`explore`/`change`/`run`) & Subagent Pairing ── */

export type UnifiedToolStatus = "running" | "completed" | "failed" | "pending_approval";

export type ToolStepCategory = "explore" | "change" | "run" | "mcp" | "subagent" | "other";

export type GroupableToolCategory = "explore" | "change" | "run";

export type SubagentTypeState = "known" | "general" | "unknown";

export interface ResolvedSubagentType {
  state: SubagentTypeState;
  rawType: string | null;
  label: string;
}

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
  /** Optional parent tool call ID when this tool ran inside a subagent (ZC-26). */
  parentToolCallId?: string | null;
  /** Optional raw `subagent_type` metadata for subagent steps (ZC-26). */
  subagentType?: string | null;
  /** Optional subagent task prompt for `SubagentInspectorPane`. */
  subagentPrompt?: string | null;
  /** Optional subagent final summary for `SubagentInspectorPane`. */
  subagentSummary?: string | null;
  /** Paired child tool calls attached by `pairSubagentToolSteps` (never rendered inline in parent). */
  childSteps?: UnifiedToolStep[];
  /** Explicit semantic hints for specialized tool renderers (ZC-04). */
  category?: ToolStepCategory;
  filePath?: string | null;
  lineRange?: string | null;
  addedLines?: number;
  deletedLines?: number;
  diffPatch?: string | null;
  command?: string | null;
  exitCode?: number | null;
  mcpServer?: string | null;
  mcpTool?: string | null;
}

export type ToolStepBlock =
  | {
      kind: "group";
      id: string;
      category: GroupableToolCategory;
      steps: UnifiedToolStep[];
      status: UnifiedToolStatus;
      totalDurationMs: number;
    }
  | {
      kind: "single";
      id: string;
      step: UnifiedToolStep;
    };

const EXPLORE_PATTERNS: readonly RegExp[] = [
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

const CHANGE_PATTERNS: readonly RegExp[] = [
  /\bwrite\b/i,
  /\bedit\b/i,
  /\bdelete\b/i,
  /\bremove\b/i,
  /\bcreate\b/i,
  /\bupdate\b/i,
  /\bpatch\b/i,
  /\bapply_patch\b/i,
  /\bstr_replace\b/i,
  /\bmulti_edit\b/i,
  /\bcommit\b/i,
  /write_file/i,
  /edit_file/i,
];

const RUN_PATTERNS: readonly RegExp[] = [
  /\bexec\b/i,
  /\bshell\b/i,
  /\bbash\b/i,
  /\bterminal\b/i,
  /\brun\b/i,
  /\bcommand\b/i,
  /shell_exec/i,
  /run_command/i,
];

const SUBAGENT_TOOL_PATTERNS: readonly RegExp[] = [
  /^subagent(?:[._:-]|$)/i,
  /^agent(?:[._:-]|$)/i,
  /^task$/i,
  /^spawn_agent$/i,
  /^invoke_subagent$/i,
  /\bdelegate(?:_task)?\b/i,
];

const GENERAL_SUBAGENT_TYPES = new Set([
  "general",
  "general-purpose",
  "general_purpose",
  "default",
  "assistant",
  "worker",
]);

const KNOWN_SUBAGENT_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  explore: { zh: "代码探索", en: "Explore" },
  explorer: { zh: "代码探索", en: "Explore" },
  plan: { zh: "方案规划", en: "Plan" },
  planner: { zh: "方案规划", en: "Plan" },
  review: { zh: "代码审查", en: "Review" },
  reviewer: { zh: "代码审查", en: "Review" },
  code: { zh: "代码实现", en: "Code" },
  coder: { zh: "代码实现", en: "Code" },
  research: { zh: "深度调研", en: "Research" },
  researcher: { zh: "深度调研", en: "Research" },
  verify: { zh: "测试验证", en: "Verify" },
  verifier: { zh: "测试验证", en: "Verify" },
  shell: { zh: "终端执行", en: "Shell" },
};

/** Parses `mcp__<server>__<tool>` identifiers and strips the `mcp__server__` prefix. */
export function parseMcpToolIdentity(toolName: string): {
  isMcp: boolean;
  server: string | null;
  tool: string;
} {
  const clean = toolName.trim();
  const match = /^mcp__([^_][^]*?)__([^]+)$/i.exec(clean);
  if (match) {
    return {
      isMcp: true,
      server: match[1].trim() || null,
      tool: match[2].trim() || clean,
    };
  }
  const colonMatch = /^mcp:([^:]+):(.+)$/i.exec(clean);
  if (colonMatch) {
    return {
      isMcp: true,
      server: colonMatch[1].trim() || null,
      tool: colonMatch[2].trim() || clean,
    };
  }
  return { isMcp: false, server: null, tool: clean };
}

/**
 * 3-state `subagent_type` resolver (`ZC-26`):
 * - `"known"`: recognized specialist role or explicit custom specialist type
 * - `"general"`: general-purpose / default worker
 * - `"unknown"`: missing / empty type metadata
 */
export function resolveSubagentType(
  raw?: string | null,
  locale?: "zh-CN" | "en",
): ResolvedSubagentType {
  const trimmed = (raw ?? "").trim();
  const isEn = locale === "en";
  if (!trimmed) {
    return {
      state: "unknown",
      rawType: null,
      label: isEn ? "Subagent" : "子代理",
    };
  }
  const key = trimmed.toLowerCase();
  if (GENERAL_SUBAGENT_TYPES.has(key)) {
    return {
      state: "general",
      rawType: trimmed,
      label: isEn ? "General" : "通用子代理",
    };
  }
  const known = KNOWN_SUBAGENT_LABELS[key];
  if (known) {
    return {
      state: "known",
      rawType: trimmed,
      label: isEn ? known.en : known.zh,
    };
  }
  return {
    state: "known",
    rawType: trimmed,
    label: trimmed,
  };
}

/** Returns true when a tool is a read-only / search / inspection tool. */
export function isReadOrSearchTool(toolName: string): boolean {
  const clean = toolName.trim();
  if (!clean) return false;
  if (CHANGE_PATTERNS.some((re) => re.test(clean))) return false;
  if (RUN_PATTERNS.some((re) => re.test(clean))) return false;
  return EXPLORE_PATTERNS.some((re) => re.test(clean));
}

/** Classifies a tool step into its semantic category (`explore`/`change`/`run`/`mcp`/`subagent`/`other`). */
export function classifyToolStepCategory(
  step: Pick<UnifiedToolStep, "name" | "category" | "subagentType" | "mcpServer" | "childSteps">,
): ToolStepCategory {
  if (step.category) return step.category;
  const clean = (step.name ?? "").trim();
  if (
    step.subagentType ||
    (step.childSteps && step.childSteps.length > 0) ||
    SUBAGENT_TOOL_PATTERNS.some((re) => re.test(clean))
  ) {
    return "subagent";
  }
  if (step.mcpServer || parseMcpToolIdentity(clean).isMcp) {
    return "mcp";
  }
  if (CHANGE_PATTERNS.some((re) => re.test(clean))) {
    return "change";
  }
  if (RUN_PATTERNS.some((re) => re.test(clean))) {
    return "run";
  }
  if (EXPLORE_PATTERNS.some((re) => re.test(clean))) {
    return "explore";
  }
  return "other";
}

export function isGroupableCategory(cat: ToolStepCategory): cat is GroupableToolCategory {
  return cat === "explore" || cat === "change" || cat === "run";
}

export function aggregateToolStatuses(statuses: readonly UnifiedToolStatus[]): UnifiedToolStatus {
  if (statuses.some((s) => s === "failed")) return "failed";
  if (statuses.some((s) => s === "pending_approval")) return "pending_approval";
  if (statuses.some((s) => s === "running")) return "running";
  return "completed";
}

/**
 * Pairs child tool steps carrying `parentToolCallId` onto their matching parent subagent step
 * (`ZC-26`), ensuring child tool activity NEVER leaks into the parent conversation timeline.
 */
export function pairSubagentToolSteps(steps: readonly UnifiedToolStep[]): UnifiedToolStep[] {
  if (steps.length === 0) return [];
  const byId = new Map<string, UnifiedToolStep>();
  const childrenByParent = new Map<string, UnifiedToolStep[]>();

  for (const step of steps) {
    byId.set(step.id, step);
  }

  const topLevel: UnifiedToolStep[] = [];
  for (const step of steps) {
    const parentId = step.parentToolCallId?.trim();
    if (parentId && parentId !== step.id && byId.has(parentId)) {
      const bucket = childrenByParent.get(parentId) ?? [];
      bucket.push(step);
      childrenByParent.set(parentId, bucket);
    } else {
      topLevel.push(step);
    }
  }

  if (childrenByParent.size === 0) {
    return topLevel;
  }

  return topLevel.map((step) => {
    const attached = childrenByParent.get(step.id);
    if (!attached || attached.length === 0) return step;
    const mergedChildren = [...(step.childSteps ?? []), ...attached];
    return {
      ...step,
      category: "subagent",
      childSteps: mergedChildren,
    };
  });
}

/**
 * Pairs subagent children via `parentToolCallId` and groups 2+ consecutive same-category
 * (`explore` / `change` / `run`) tool calls (without pending approvals) into collapsible
 * summary blocks while keeping standalone steps, MCP tools, approvals, and subagent rows distinct.
 */
export function groupConsecutiveToolSteps(steps: readonly UnifiedToolStep[]): ToolStepBlock[] {
  const paired = pairSubagentToolSteps(steps);
  const blocks: ToolStepBlock[] = [];
  let buffer: UnifiedToolStep[] = [];
  let bufferCategory: GroupableToolCategory | null = null;

  const flushBuffer = () => {
    if (buffer.length === 0 || !bufferCategory) return;
    if (buffer.length === 1) {
      const only = buffer[0];
      blocks.push({ kind: "single", id: only.id, step: only });
    } else {
      const totalDurationMs = buffer.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
      blocks.push({
        kind: "group",
        id: `group:${bufferCategory}:${buffer[0].id}:${buffer.length}`,
        category: bufferCategory,
        steps: buffer,
        status: aggregateToolStatuses(buffer.map((s) => s.status)),
        totalDurationMs,
      });
    }
    buffer = [];
    bufferCategory = null;
  };

  for (const step of paired) {
    const cat = classifyToolStepCategory(step);
    const groupable =
      isGroupableCategory(cat) &&
      !step.approvalId &&
      step.status !== "pending_approval" &&
      !(step.childSteps && step.childSteps.length > 0);

    if (groupable) {
      if (bufferCategory === null || bufferCategory === cat) {
        bufferCategory = cat;
        buffer.push(step);
      } else {
        flushBuffer();
        bufferCategory = cat;
        buffer.push(step);
      }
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

function parseArgsObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function pickString(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

function pickNumber(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) {
      return v;
    }
  }
  return undefined;
}

export function chatToolCallsToUnifiedSteps(calls: readonly ChatToolCall[]): UnifiedToolStep[] {
  return calls.map((tc) => {
    const extra = tc as ChatToolCall & Record<string, unknown>;
    const argsObj = parseArgsObject(tc.args);
    const mcp = parseMcpToolIdentity(tc.name);

    const parentToolCallId =
      pickString(extra, ["parent_tool_call_id", "parentToolCallId"]) ??
      pickString(argsObj, ["parent_tool_call_id", "parentToolCallId"]);
    const subagentType =
      pickString(extra, ["subagent_type", "subagentType"]) ??
      pickString(argsObj, ["subagent_type", "subagentType"]);
    const subagentPrompt =
      pickString(extra, ["subagent_prompt", "subagentPrompt"]) ??
      pickString(argsObj, ["prompt", "description", "task"]);
    const filePath =
      pickString(extra, ["file_path", "filePath", "path"]) ??
      pickString(argsObj, ["file_path", "filePath", "path", "target_file", "Path"]);
    const command =
      pickString(extra, ["command", "cmd"]) ??
      pickString(argsObj, ["command", "cmd", "CommandLine"]);
    const diffPatch = pickString(extra, ["diff", "diff_patch", "diffPatch", "patch"]);
    const addedLines = pickNumber(extra, ["added_lines", "addedLines", "insertions"]);
    const deletedLines = pickNumber(extra, ["deleted_lines", "deletedLines", "deletions"]);
    const exitCode = pickNumber(extra, ["exit_code", "exitCode"]);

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
      parentToolCallId,
      subagentType,
      subagentPrompt,
      filePath,
      command,
      diffPatch,
      addedLines,
      deletedLines,
      exitCode: exitCode ?? null,
      mcpServer: mcp.server,
      mcpTool: mcp.isMcp ? mcp.tool : null,
    };
  });
}

export function toolTraceStepsToUnifiedSteps(steps: readonly ToolTraceStep[]): UnifiedToolStep[] {
  return steps.map((s) => {
    const mcp = parseMcpToolIdentity(s.toolName);
    return {
      id: s.id,
      name: s.toolName,
      summary: s.summary,
      status: s.status,
      approvalId: s.approvalId ?? null,
      mcpServer: mcp.server,
      mcpTool: mcp.isMcp ? mcp.tool : null,
    };
  });
}

/* ── 3b. Bounded Rolling Summary Controller (ZC-04) ───────────────────── */

export const ROLLING_SUMMARY_INTERVAL_MS = 180;
export const ROLLING_SUMMARY_MAX_PENDING = 2;
export const ROLLING_SUMMARY_DRIFT_THRESHOLD_MS = 250;

export interface RollingSummaryOptions {
  intervalMs?: number;
  maxPending?: number;
  driftThresholdMs?: number;
  now?: () => number;
}

export interface RollingSummaryController {
  push(text: string): void;
  current(): string;
  flush(): void;
  dispose(): void;
}

/**
 * Bounded anti-drift rolling summary scheduler (`ZC-04`):
 * - Steps through rapid consecutive tool summaries at `180ms` cadence.
 * - Caps backlog to `maxPending = 2` (drops stale intermediate entries).
 * - If main-thread timer drift exceeds `250ms`, jumps directly to the latest item.
 */
export function createBoundedRollingSummary(
  onChange: (text: string) => void,
  options?: RollingSummaryOptions,
): RollingSummaryController {
  const intervalMs = options?.intervalMs ?? ROLLING_SUMMARY_INTERVAL_MS;
  const maxPending = Math.max(1, options?.maxPending ?? ROLLING_SUMMARY_MAX_PENDING);
  const driftThresholdMs = options?.driftThresholdMs ?? ROLLING_SUMMARY_DRIFT_THRESHOLD_MS;
  const now = options?.now ?? (() => Date.now());

  let displayed = "";
  let queue: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt = 0;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const emit = (next: string) => {
    if (next === displayed) return;
    displayed = next;
    onChange(next);
  };

  const scheduleNext = () => {
    if (disposed || timer !== null || queue.length === 0) return;
    scheduledAt = now();
    timer = setTimeout(() => {
      timer = null;
      if (disposed || queue.length === 0) return;
      const elapsed = now() - scheduledAt;
      const drift = elapsed - intervalMs;
      if (drift > driftThresholdMs) {
        const latest = queue[queue.length - 1];
        queue = [];
        emit(latest);
        return;
      }
      const next = queue.shift();
      if (next !== undefined) {
        emit(next);
      }
      if (queue.length > 0) {
        scheduleNext();
      }
    }, intervalMs);
  };

  return {
    push(text: string) {
      const clean = text.trim();
      if (!clean || disposed) return;
      if (!displayed) {
        emit(clean);
        return;
      }
      if (queue.length === 0 && clean === displayed) return;
      if (queue.length > 0 && queue[queue.length - 1] === clean) return;
      queue.push(clean);
      if (queue.length > maxPending) {
        queue = queue.slice(queue.length - maxPending);
      }
      scheduleNext();
    },
    current() {
      return displayed;
    },
    flush() {
      clearTimer();
      if (disposed || queue.length === 0) return;
      const latest = queue[queue.length - 1];
      queue = [];
      emit(latest);
    },
    dispose() {
      disposed = true;
      clearTimer();
      queue = [];
    },
  };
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

/* ── 7. Humanized Bilingual Approval & Write-Tool Presentation (ZC-14) ── */

interface BilingualAction {
  zh: string;
  en: string;
}

const SERVER_WRITE_TOOL_ACTIONS_BILINGUAL: Readonly<Record<string, BilingualAction>> = {
  calendar_create_event: { zh: "创建日程", en: "Create calendar event" },
  meetings_create_action_item: { zh: "创建会议行动项", en: "Create meeting action item" },
  memory_ingest: { zh: "写入空间记忆", en: "Write space memory" },
  memory_write: { zh: "写入空间记忆", en: "Write space memory" },
  memory_forget: { zh: "删除空间记忆", en: "Delete space memory" },
  memory_delete: { zh: "删除空间记忆", en: "Delete space memory" },
  node_run_task: { zh: "委托本机节点执行任务", en: "Run task on local node" },
  delegate_local_task: { zh: "委托本机节点执行任务", en: "Run task on local node" },
  table_create_record: { zh: "写入数据表记录", en: "Create table record" },
  tables_create_record: { zh: "写入数据表记录", en: "Create table record" },
  "core.tables.write": { zh: "写入数据表记录", en: "Write table record" },
  "core.kb.write": { zh: "写入知识库文档", en: "Write knowledge page" },
  kb_write: { zh: "写入知识库文档", en: "Write knowledge page" },
  projects_create_task: { zh: "创建项目任务", en: "Create project task" },
  projects_batch_transition_tasks: { zh: "批量流转项目任务", en: "Batch transition project tasks" },
  team_delegate_task: { zh: "委派协作任务", en: "Delegate team task" },
  workflow_trigger: { zh: "触发工作流", en: "Trigger workflow" },
  ontology_execute_action: { zh: "执行本体动作", en: "Execute ontology action" },
  gitkb_sync_push: { zh: "推送代码知识库", en: "Push Git knowledge base" },
  "canvas.apply_layout": { zh: "应用画布布局", en: "Apply canvas layout" },
  "workspace.write": { zh: "写入工作区文件", en: "Write workspace file" },
  "workspace.write_file": { zh: "写入工作区文件", en: "Write workspace file" },
  write_file: { zh: "写入工作区文件", en: "Write workspace file" },
  "workspace.exec": { zh: "执行终端命令", en: "Execute shell command" },
  shell_exec: { zh: "执行终端命令", en: "Execute shell command" },
  bash: { zh: "执行终端命令", en: "Execute shell command" },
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

export function resolveWriteToolAction(
  toolName?: string | null,
  locale: "zh-CN" | "en" = "zh-CN",
): string | null {
  const code = normalizeApprovalToolCode(toolName);
  if (!code) return null;
  const entry =
    SERVER_WRITE_TOOL_ACTIONS_BILINGUAL[code] ??
    SERVER_WRITE_TOOL_ACTIONS_BILINGUAL[code.toLowerCase()];
  if (!entry) return null;
  return locale === "en" ? entry.en : entry.zh;
}

export function resolveWriteToolChineseAction(toolName?: string | null): string | null {
  return resolveWriteToolAction(toolName, "zh-CN");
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
 * Formats server/local HITL approval titles & payload previews into clear localized actions
 * plus a concise tool code, removing `Execute tool: ...`, `in space <uuid>`, and bare UUIDs.
 */
export function formatApprovalPresentation(input: {
  title?: string | null;
  toolName?: string | null;
  payloadPreview?: string | null;
  locale?: "zh-CN" | "en";
}): FormattedApprovalPresentation {
  const effectiveLocale: "zh-CN" | "en" =
    input.locale ?? (localePreference() === "en" ? "en" : "zh-CN");
  const isEn = effectiveLocale === "en";

  const rawTitle = (input.title ?? "").trim();
  const rawPreview = (input.payloadPreview ?? "").trim();

  const execMatch = EXECUTE_TOOL_RE.exec(rawTitle);
  const agentReqMatch = AGENT_WRITE_TOOL_RE.exec(rawPreview);

  const toolCode =
    normalizeApprovalToolCode(input.toolName) ??
    normalizeApprovalToolCode(execMatch?.[1]) ??
    normalizeApprovalToolCode(agentReqMatch?.[1]);

  const localizedAction = resolveWriteToolAction(toolCode, effectiveLocale);
  const fallbackTitle = isEn ? "Execute write action" : "执行写操作";

  let title = rawTitle;
  const titleIsRawToolCode =
    Boolean(execMatch) ||
    !title ||
    (toolCode !== null &&
      (title.toLowerCase() === toolCode.toLowerCase() ||
        title.toLowerCase() === `tool.${toolCode.toLowerCase()}`));

  if (titleIsRawToolCode) {
    title = localizedAction ?? fallbackTitle;
  } else {
    title = stripSpaceUuidArtifacts(title) || localizedAction || fallbackTitle;
  }

  let payloadPreview = rawPreview;
  if (agentReqMatch) {
    const reqTool = normalizeApprovalToolCode(agentReqMatch[1]) ?? toolCode;
    const reqAction = resolveWriteToolAction(reqTool, effectiveLocale) ?? localizedAction;
    const desc = stripSpaceUuidArtifacts(agentReqMatch[2] ?? "");
    if (isEn) {
      if (desc) {
        payloadPreview = desc;
      } else if (reqAction) {
        payloadPreview = `Requesting approval to ${reqAction.toLowerCase()}`;
      } else {
        payloadPreview = "Requesting approval for a sensitive write action";
      }
    } else {
      const hasChineseDesc = /[\u4e00-\u9fff]/.test(desc);
      if (hasChineseDesc) {
        payloadPreview = desc;
      } else if (reqAction) {
        payloadPreview = `请求执行「${reqAction}」，等待人工确认`;
      } else {
        payloadPreview = "请求执行敏感写操作，等待人工确认";
      }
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
