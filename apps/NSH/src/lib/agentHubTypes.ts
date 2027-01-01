/**
 * ADR-0008 Unified AI Hub (`core.agent`) DTOs and §5 Single-Dot 3-State helpers.
 *
 * Strictly aligned with `agent-runtime` contract (#25) and `kernel-plugins` contract (#26).
 * Kept in a dedicated module to honor the shrink-only file-size ratchet on `lib/types.ts`.
 */
import type { ApprovalItem, ConversationItem } from "./types";

/** Sub-modes inside the single converged AI Hub (`AgentWorkbenchView`). */
export type AgentHubSubMode = "chat" | "needs_you" | "bots" | "workflows";

/**
 * ADR-0008 §5 Constitution #2 — Single-Dot 3-State Priority:
 * `needs_you` (amber) > `failed` (coral) > `unread` (ink) > `null`.
 */
export type AgentDotPriority = "needs_you" | "failed" | "unread" | null;
export type SingleDotState = AgentDotPriority;

export interface SingleDotInput {
  attention_dot?: AgentDotPriority | string | null;
  dot_priority?: AgentDotPriority | string | null;
  needs_you?: boolean;
  needs_approval?: boolean;
  blocked?: boolean;
  failed?: boolean;
  unread?: boolean;
  needsYouCount?: number;
  failedCount?: number;
  unreadCount?: number;
}

/** Resolves canonical single-dot state with strict priority: needs_you > failed > unread. */
export function resolveSingleDotState(input: SingleDotInput): SingleDotState {
  const raw = (input.dot_priority ?? input.attention_dot ?? "").toString().trim().toLowerCase();
  if (
    raw === "needs_you" ||
    raw === "needs-you" ||
    Boolean(input.needs_you) ||
    Boolean(input.needs_approval) ||
    Boolean(input.blocked) ||
    (input.needsYouCount ?? 0) > 0
  ) {
    return "needs_you";
  }
  if (raw === "failed" || Boolean(input.failed) || (input.failedCount ?? 0) > 0) {
    return "failed";
  }
  if (raw === "unread" || Boolean(input.unread) || (input.unreadCount ?? 0) > 0) {
    return "unread";
  }
  return null;
}

/** Maps a `SingleDotState` to Tone UI semantic dot background class. */
export function singleDotColorClass(dot: SingleDotState): string {
  if (dot === "needs_you") return "bg-warning";
  if (dot === "failed") return "bg-dot-failed";
  if (dot === "unread") return "bg-foreground";
  return "";
}

/** Merges multiple dot states keeping the highest-priority state. */
export function mergeSingleDotStates(states: readonly SingleDotState[]): SingleDotState {
  if (states.includes("needs_you")) return "needs_you";
  if (states.includes("failed")) return "failed";
  if (states.includes("unread")) return "unread";
  return null;
}

/* ── Executor Target, Supervisor & Worker DTOs (contract #25) ─────────── */

export interface ExecutorTargetDto {
  engine?: string | null;
  provider_id?: string | null;
  model?: string | null;
  compute_node_id?: string | null;
  project_root?: string | null;
  reasoning_effort?: "off" | "low" | "medium" | "high" | "auto" | string | null;
  approval_mode?: "ask" | "auto" | "read_only" | "plan" | "guarded" | "full" | string | null;
}

export interface AgentWorkCapsuleDto {
  pending_approvals: number;
  running_count: number;
  queued_count: number;
  undelivered_reports: number;
  active_task_title?: string | null;
  headline: string;
}

export interface WorkerConversationSummary {
  conversation: ConversationItem;
  parent_conversation_id: string;
  status: "running" | "completed" | "blocked" | string;
  batch_id?: string | null;
  bot_id?: string | null;
  executor?: ExecutorTargetDto | null;
  closure_summary?: string | null;
  blocked_reason?: string | null;
  dot_priority?: AgentDotPriority;
}

export interface SpaceSupervisorResponse {
  space_id: string;
  conversation: ConversationItem;
  active_worker_count: number;
  blocked_worker_count: number;
  workers: WorkerConversationSummary[];
  work_capsule?: AgentWorkCapsuleDto | null;
  dot_priority?: AgentDotPriority;
}

export interface DispatchWorkerTaskSpec {
  title: string;
  prompt: string;
  bot_id?: string | null;
  executor?: ExecutorTargetDto | null;
}

export interface DispatchSupervisorRequest {
  batch_id?: string | null;
  tasks: DispatchWorkerTaskSpec[];
}

export interface DispatchSupervisorResponse {
  space_id: string;
  supervisor_conversation_id: string;
  batch_id: string;
  workers: WorkerConversationSummary[];
}

/* ── Unified "Needs You" Aggregator (contract #25) ────────────────────── */

export interface NeedsYouApprovalItem {
  approval: ApprovalItem;
  source: "chat" | "bots" | "workflows" | "plan" | "system" | string;
  allow_always_stripped: boolean;
  held_ceiling?: "deny" | "read" | "ask" | "auto" | "allow" | string | null;
}

export interface WaitingWorkflowRunItem {
  run_id: string;
  workflow_id: string;
  status: string;
  trigger_source: string;
  started_at: string;
  pending_approval_id?: string | null;
}

export interface NeedsYouResponse {
  space_id: string;
  total_count: number;
  dot_priority: AgentDotPriority;
  pending_approvals: NeedsYouApprovalItem[];
  blocked_workers: WorkerConversationSummary[];
  waiting_workflows: WaitingWorkflowRunItem[];
}

/* ── Mid-Session Executor Hot-Switch & Rewind (contract #25) ──────────── */

export interface SwitchExecutorRequest {
  engine?: string | null;
  provider_id?: string | null;
  model?: string | null;
  compute_node_id?: string | null;
  project_root?: string | null;
  reasoning_effort?: string | null;
  approval_mode?: string | null;
  reason?: string | null;
}

export interface HandoffRecapDto {
  summary_markdown: string;
  recent_user_lines: string[];
  open_task_anchors: string[];
  space_memory_pointer: string;
  byte_len: number;
}

export interface SwitchExecutorResponse {
  conversation: ConversationItem;
  previous_executor?: ExecutorTargetDto | null;
  active_executor: ExecutorTargetDto;
  handoff_recap: HandoffRecapDto;
  handoff_message_id: string;
}

export interface RewindConversationRequest {
  target_message_id: string;
  existing_draft?: string | null;
}

export interface RewindConversationResponse {
  conversation_id: string;
  target_message_id: string;
  recalled_content: string;
  restored_draft: string;
  rewound_message_ids: string[];
  rewound_count: number;
  remaining_message_count: number;
}
