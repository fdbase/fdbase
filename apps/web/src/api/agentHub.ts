/* ==========================================================================
   ADR-0008 Unified AI Hub (core.agent) API Client & Graceful Fallbacks
   Aligned 1:1 with agent-runtime contract (#25).
   ========================================================================== */

import { apiFetch } from './client';
import { updateConversation } from './endpoints';
import type {
  ApprovalId,
  ApprovalSummary,
  ConversationId,
  ConversationSummary,
  ExecutorTargetDto,
  MessageId,
  SpaceId,
} from './types';

export type AgentDotPriority = 'needs_you' | 'failed' | 'unread' | null;
export type WorkerLifecycleStatus = 'running' | 'completed' | 'blocked';

export interface WorkerConversationSummary {
  readonly conversation: ConversationSummary;
  readonly parent_conversation_id: ConversationId;
  readonly status: WorkerLifecycleStatus;
  readonly batch_id?: string | null;
  readonly bot_id?: string | null;
  readonly executor?: ExecutorTargetDto | null;
  readonly closure_summary?: string | null;
  readonly blocked_reason?: string | null;
  readonly dot_priority: AgentDotPriority;
}

export interface SupervisorWorkCapsule {
  readonly pending_approvals: number;
  readonly running_count: number;
  readonly queued_count: number;
  readonly undelivered_reports: number;
  readonly active_task_title?: string | null;
  readonly headline: string;
}

export interface SpaceSupervisorResponse {
  readonly space_id: SpaceId;
  readonly conversation: ConversationSummary;
  readonly active_worker_count: number;
  readonly blocked_worker_count: number;
  readonly workers: readonly WorkerConversationSummary[];
  readonly work_capsule?: SupervisorWorkCapsule | null;
  readonly dot_priority: AgentDotPriority;
  readonly fallback?: boolean;
}

export interface DispatchSupervisorWorkerItem {
  readonly title: string;
  readonly prompt: string;
  readonly bot_id?: string | null;
  readonly executor?: ExecutorTargetDto | null;
}

export interface DispatchSupervisorRequest {
  readonly batch_id?: string | null;
  readonly tasks: readonly DispatchSupervisorWorkerItem[];
}

export interface DispatchSupervisorResponse {
  readonly space_id: SpaceId;
  readonly supervisor_conversation_id: ConversationId;
  readonly batch_id: string;
  readonly workers: readonly WorkerConversationSummary[];
}

export interface NeedsYouApprovalEntry {
  readonly approval: ApprovalSummary;
  readonly source: 'chat' | 'bots' | 'workflows' | 'plan' | 'system' | string;
  readonly allow_always_stripped: boolean;
  readonly held_ceiling?: 'deny' | 'read' | 'ask' | 'auto' | 'allow' | null;
}

export interface NeedsYouWaitingWorkflowEntry {
  readonly run_id: string;
  readonly workflow_id: string;
  readonly status: string;
  readonly trigger_source: string;
  readonly started_at: string;
  readonly pending_approval_id?: ApprovalId | null;
}

export interface NeedsYouResponse {
  readonly space_id: SpaceId;
  readonly total_count: number;
  readonly dot_priority: AgentDotPriority;
  readonly pending_approvals: readonly NeedsYouApprovalEntry[];
  readonly blocked_workers: readonly WorkerConversationSummary[];
  readonly waiting_workflows: readonly NeedsYouWaitingWorkflowEntry[];
  readonly fallback?: boolean;
}

export interface SwitchExecutorRequest {
  readonly engine?: 'zeroclaw' | 'react' | 'claude' | 'codex' | 'pi' | 'acp' | string;
  readonly provider_id?: string | null;
  readonly model?: string | null;
  readonly compute_node_id?: string | null;
  readonly project_root?: string | null;
  readonly reasoning_effort?: 'off' | 'low' | 'medium' | 'high' | 'auto' | string;
  readonly approval_mode?: 'ask' | 'auto' | 'read_only' | 'guarded' | string;
  readonly reason?: string | null;
}

export interface ExecutorHandoffRecap {
  readonly summary_markdown: string;
  readonly recent_user_lines: readonly string[];
  readonly open_task_anchors: readonly string[];
  readonly space_memory_pointer: string;
  readonly byte_len: number;
}

export interface SwitchExecutorResponse {
  readonly conversation?: ConversationSummary | null;
  readonly previous_executor?: ExecutorTargetDto | null;
  readonly active_executor: ExecutorTargetDto;
  readonly handoff_recap?: ExecutorHandoffRecap | null;
  readonly handoff_message_id?: MessageId | null;
  readonly fallback?: boolean;
}

export interface RewindConversationRequest {
  readonly target_message_id: MessageId;
  readonly existing_draft?: string | null;
}

export interface RewindConversationResponse {
  readonly conversation_id: ConversationId;
  readonly target_message_id: MessageId;
  readonly recalled_content: string;
  readonly restored_draft: string;
  readonly rewound_message_ids: readonly MessageId[];
  readonly rewound_count: number;
  readonly remaining_message_count: number;
  readonly fallback?: boolean;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val : null;
}

export function normalizeAgentDot(raw: unknown): AgentDotPriority {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase().replace(/-/g, '_');
  if (v === 'needs_you' || v === 'needsyou' || v === 'pending_approval') {
    return 'needs_you';
  }
  if (v === 'failed' || v === 'error') {
    return 'failed';
  }
  if (v === 'unread') {
    return 'unread';
  }
  return null;
}

export function isFallbackHttpStatus(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('status' in err)) return false;
  const status = (err as { status?: unknown }).status;
  return status === 404 || status === 405 || status === 501;
}

function normalizeWorkerEntry(raw: unknown, fallbackParentId: ConversationId): WorkerConversationSummary | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const conv = (asRecord(rec.conversation) ?? rec) as unknown as ConversationSummary;
  if (!conv || typeof conv.id !== 'string') return null;
  const rawStatus = asString(rec.status ?? conv.worker_status);
  const status: WorkerLifecycleStatus =
    rawStatus === 'blocked' ? 'blocked' : rawStatus === 'completed' ? 'completed' : 'running';
  return {
    conversation: conv,
    parent_conversation_id: (asString(rec.parent_conversation_id ?? conv.parent_conversation_id) ?? fallbackParentId) as ConversationId,
    status,
    batch_id: asString(rec.batch_id ?? conv.batch_id),
    bot_id: asString(rec.bot_id ?? conv.bot_id),
    executor: (asRecord(rec.executor ?? conv.active_executor) as ExecutorTargetDto | null) ?? null,
    closure_summary: asString(rec.closure_summary),
    blocked_reason: asString(rec.blocked_reason),
    dot_priority: normalizeAgentDot(rec.dot_priority ?? conv.attention_dot),
  };
}

export async function fetchSpaceSupervisor(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<SpaceSupervisorResponse> {
  const raw = await apiFetch<unknown>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/agent/supervisor`,
    { method: 'GET', signal },
  );
  const rec = asRecord(raw) ?? {};
  const conversation = (asRecord(rec.conversation) ?? rec) as unknown as ConversationSummary;
  const rawWorkers = Array.isArray(rec.workers) ? rec.workers : [];
  const workers = rawWorkers
    .map((w) => normalizeWorkerEntry(w, conversation.id))
    .filter((w): w is WorkerConversationSummary => w !== null);

  return {
    space_id: (asString(rec.space_id) ?? spaceId) as SpaceId,
    conversation,
    active_worker_count:
      typeof rec.active_worker_count === 'number'
        ? rec.active_worker_count
        : workers.filter((w) => w.status === 'running').length,
    blocked_worker_count:
      typeof rec.blocked_worker_count === 'number'
        ? rec.blocked_worker_count
        : workers.filter((w) => w.status === 'blocked').length,
    workers,
    work_capsule: asRecord(rec.work_capsule) as SupervisorWorkCapsule | null,
    dot_priority: normalizeAgentDot(rec.dot_priority ?? conversation.attention_dot),
  };
}

export async function dispatchSupervisorWorkers(
  spaceId: SpaceId,
  body: DispatchSupervisorRequest,
  signal?: AbortSignal,
): Promise<DispatchSupervisorResponse> {
  return apiFetch<DispatchSupervisorResponse>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/agent/supervisor/dispatch`,
    { method: 'POST', body: JSON.stringify(body), signal },
  );
}

export async function fetchSpaceNeedsYou(
  spaceId: SpaceId,
  fallbackApprovals: readonly ApprovalSummary[] = [],
  fallbackWorkers: readonly WorkerConversationSummary[] = [],
  signal?: AbortSignal,
): Promise<NeedsYouResponse> {
  try {
    const raw = await apiFetch<unknown>(
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/agent/needs-you`,
      { method: 'GET', signal },
    );
    const rec = asRecord(raw) ?? {};
    const pendingApprovals: NeedsYouApprovalEntry[] = Array.isArray(rec.pending_approvals)
      ? (rec.pending_approvals as NeedsYouApprovalEntry[])
      : [];
    const blockedWorkers: WorkerConversationSummary[] = Array.isArray(rec.blocked_workers)
      ? rec.blocked_workers
          .map((w) => normalizeWorkerEntry(w, '' as ConversationId))
          .filter((w): w is WorkerConversationSummary => w !== null)
      : [];
    const waitingWorkflows: NeedsYouWaitingWorkflowEntry[] = Array.isArray(rec.waiting_workflows)
      ? (rec.waiting_workflows as NeedsYouWaitingWorkflowEntry[])
      : [];
    const computedTotal =
      pendingApprovals.length + blockedWorkers.length + waitingWorkflows.length;
    const totalCount =
      typeof rec.total_count === 'number' ? rec.total_count : computedTotal;

    return {
      space_id: (asString(rec.space_id) ?? spaceId) as SpaceId,
      total_count: totalCount,
      dot_priority:
        normalizeAgentDot(rec.dot_priority) ?? (totalCount > 0 ? 'needs_you' : null),
      pending_approvals: pendingApprovals,
      blocked_workers: blockedWorkers,
      waiting_workflows: waitingWorkflows,
    };
  } catch (err) {
    if (!isFallbackHttpStatus(err)) throw err;
    const pendingApprovals: NeedsYouApprovalEntry[] = fallbackApprovals
      .filter((a) => a.status === 'pending' && a.space_id === spaceId)
      .map((approval) => ({
        approval,
        source: approval.conversation_id ? 'chat' : 'system',
        allow_always_stripped: Boolean(approval.allow_always_stripped),
        held_ceiling: null,
      }));
    const blockedWorkers = fallbackWorkers.filter(
      (w) => w.conversation.space_id === spaceId && w.status === 'blocked',
    );
    const total = pendingApprovals.length + blockedWorkers.length;
    return {
      space_id: spaceId,
      total_count: total,
      dot_priority: total > 0 ? 'needs_you' : null,
      pending_approvals: pendingApprovals,
      blocked_workers: blockedWorkers,
      waiting_workflows: [],
      fallback: true,
    };
  }
}

export async function switchConversationExecutor(
  spaceId: SpaceId,
  conversationId: ConversationId,
  body: SwitchExecutorRequest,
  signal?: AbortSignal,
): Promise<SwitchExecutorResponse> {
  try {
    const raw = await apiFetch<unknown>(
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/conversations/${encodeURIComponent(conversationId)}/switch-executor`,
      { method: 'POST', body: JSON.stringify(body), signal },
    );
    const rec = asRecord(raw) ?? {};
    const activeExecutor = (asRecord(rec.active_executor) ?? body) as ExecutorTargetDto;
    return {
      conversation: (asRecord(rec.conversation) as ConversationSummary | null) ?? null,
      previous_executor: (asRecord(rec.previous_executor) as ExecutorTargetDto | null) ?? null,
      active_executor: activeExecutor,
      handoff_recap: (asRecord(rec.handoff_recap) as ExecutorHandoffRecap | null) ?? null,
      handoff_message_id: asString(rec.handoff_message_id) as MessageId | null,
    };
  } catch (err) {
    if (!isFallbackHttpStatus(err)) throw err;
    const isCloud = !body.compute_node_id && (!body.engine || body.engine === 'zeroclaw' || body.engine === 'react');
    if (isCloud && (body.model !== undefined || body.provider_id !== undefined)) {
      await updateConversation(
        conversationId,
        {
          provider_id: body.provider_id ?? null,
          model_override: body.model ?? null,
        },
        signal,
      );
    }
    return {
      conversation: null,
      active_executor: {
        engine: body.engine,
        provider_id: body.provider_id ?? null,
        model: body.model ?? null,
        compute_node_id: body.compute_node_id ?? null,
        project_root: body.project_root ?? null,
        reasoning_effort: body.reasoning_effort ?? null,
        approval_mode: body.approval_mode ?? null,
      },
      handoff_recap: null,
      handoff_message_id: null,
      fallback: true,
    };
  }
}

export async function rewindConversation(
  spaceId: SpaceId,
  conversationId: ConversationId,
  body: RewindConversationRequest,
  fallbackText = '',
  signal?: AbortSignal,
): Promise<RewindConversationResponse> {
  try {
    const raw = await apiFetch<unknown>(
      `/api/v1/spaces/${encodeURIComponent(spaceId)}/chat/conversations/${encodeURIComponent(conversationId)}/rewind`,
      { method: 'POST', body: JSON.stringify(body), signal },
    );
    const rec = asRecord(raw) ?? {};
    const recalled = asString(rec.recalled_content) ?? fallbackText;
    const restored = asString(rec.restored_draft) ?? recalled;
    return {
      conversation_id: (asString(rec.conversation_id) ?? conversationId) as ConversationId,
      target_message_id: (asString(rec.target_message_id) ?? body.target_message_id) as MessageId,
      recalled_content: recalled,
      restored_draft: restored,
      rewound_message_ids: Array.isArray(rec.rewound_message_ids)
        ? (rec.rewound_message_ids as MessageId[])
        : [body.target_message_id],
      rewound_count: typeof rec.rewound_count === 'number' ? rec.rewound_count : 1,
      remaining_message_count:
        typeof rec.remaining_message_count === 'number' ? rec.remaining_message_count : 0,
    };
  } catch (err) {
    if (!isFallbackHttpStatus(err)) throw err;
    const merged = body.existing_draft?.trim()
      ? `${fallbackText}\n\n${body.existing_draft.trim()}`
      : fallbackText;
    return {
      conversation_id: conversationId,
      target_message_id: body.target_message_id,
      recalled_content: fallbackText,
      restored_draft: merged,
      rewound_message_ids: [body.target_message_id],
      rewound_count: 1,
      remaining_message_count: 0,
      fallback: true,
    };
  }
}
