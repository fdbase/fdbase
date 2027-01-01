import { apiFetch } from './client';
import type { ApprovalId, OrgId, SpaceId, UserId } from './types';

export type WorkflowId = string;
export type WorkflowRunId = string;
export type WorkflowStepRunId = string;

export type WorkflowTriggerKind = 'manual' | 'webhook' | 'schedule' | 'event';

export type WorkflowStepKind =
  | 'compute'
  | 'condition'
  | 'write_action'
  | 'notify'
  | 'tool_call'
  | 'ai_prompt'
  | 'http_request'
  | 'delay';

export type WorkflowRunStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type WorkflowStepStatus =
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'skipped';

export interface WorkflowStepSpec {
  step_key: string;
  name: string;
  kind: WorkflowStepKind;
  depends_on: string[];
  requires_approval: boolean;
  config_json: unknown;
  when?: unknown;
  timeout_secs?: number | null;
  max_retries?: number | null;
  continue_on_error?: boolean;
}

export interface WorkflowDefinitionSummary {
  id: WorkflowId;
  org_id: OrgId;
  space_id: SpaceId;
  name: string;
  description: string;
  trigger_kind: WorkflowTriggerKind;
  trigger_config_json: unknown;
  steps: WorkflowStepSpec[];
  enabled: boolean;
  has_webhook_secret: boolean;
  version: number;
  next_run_at?: string | null;
  last_run_at?: string | null;
  created_by: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateWorkflowRequest {
  space_id: SpaceId;
  name: string;
  description?: string | null;
  trigger_kind?: WorkflowTriggerKind | null;
  trigger_config_json?: unknown;
  steps: WorkflowStepSpec[];
  enabled?: boolean | null;
  webhook_secret?: string | null;
}

export interface UpdateWorkflowRequest {
  name?: string | null;
  description?: string | null;
  trigger_kind?: WorkflowTriggerKind | null;
  trigger_config_json?: unknown;
  steps?: WorkflowStepSpec[] | null;
  enabled?: boolean | null;
  webhook_secret?: string | null;
}

export interface WorkflowStepRunSummary {
  id: WorkflowStepRunId;
  run_id: WorkflowRunId;
  step_key: string;
  step_name: string;
  kind: WorkflowStepKind;
  step_order?: number;
  status: WorkflowStepStatus;
  attempt_count: number;
  input_json: unknown;
  output_json: unknown;
  error_message: string | null;
  approval_id: ApprovalId | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface WorkflowRunSummary {
  id: WorkflowRunId;
  workflow_id: WorkflowId;
  org_id: OrgId;
  space_id: SpaceId;
  trigger_kind: WorkflowTriggerKind;
  status: WorkflowRunStatus;
  workflow_version?: number;
  idempotency_key?: string | null;
  input_json: unknown;
  output_json: unknown;
  checkpoint_json?: unknown;
  current_step_key: string | null;
  waiting_approval_id: ApprovalId | null;
  error_message: string | null;
  triggered_by: UserId | null;
  started_at: string;
  finished_at: string | null;
}

export interface WorkflowRunDetail {
  run: WorkflowRunSummary;
  steps: WorkflowStepRunSummary[];
}

export interface TriggerWorkflowRequest {
  input_json?: unknown;
  idempotency_key?: string | null;
}

export interface ResumeWorkflowRequest {
  step_run_id?: WorkflowStepRunId | null;
  approved?: boolean | null;
  note?: string | null;
}

export interface CancelWorkflowRunRequest {
  reason?: string | null;
}

export interface RetryWorkflowRunRequest {
  from_scratch?: boolean;
}

function buildQuery(
  params: Record<string, string | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value.trim().length > 0) {
      search.set(key, value);
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listWorkflows(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<WorkflowDefinitionSummary[]>(`/api/v1/workflows${qs}`, {
    method: 'GET',
    signal,
  });
}

export function getWorkflow(
  id: WorkflowId,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary> {
  return apiFetch<WorkflowDefinitionSummary>(
    `/api/v1/workflows/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function createWorkflow(
  req: CreateWorkflowRequest,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary> {
  return apiFetch<WorkflowDefinitionSummary>('/api/v1/workflows', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateWorkflow(
  id: WorkflowId,
  req: UpdateWorkflowRequest,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary> {
  return apiFetch<WorkflowDefinitionSummary>(
    `/api/v1/workflows/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteWorkflow(
  id: WorkflowId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/workflows/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function triggerWorkflow(
  id: WorkflowId,
  inputJson?: unknown,
  options?: { idempotencyKey?: string | null; signal?: AbortSignal },
): Promise<WorkflowRunDetail> {
  const payload: TriggerWorkflowRequest = {};
  if (inputJson !== undefined) {
    payload.input_json = inputJson;
  }
  const trimmedKey = options?.idempotencyKey?.trim();
  if (trimmedKey) {
    payload.idempotency_key = trimmedKey;
  }
  return apiFetch<WorkflowRunDetail>(
    `/api/v1/workflows/${encodeURIComponent(id)}/trigger`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: options?.signal,
    },
  );
}

export function listWorkflowRuns(
  spaceId: SpaceId,
  workflowId?: WorkflowId,
  signal?: AbortSignal,
): Promise<WorkflowRunSummary[]> {
  const qs = buildQuery({
    space_id: spaceId,
    workflow_id: workflowId,
  });
  return apiFetch<WorkflowRunSummary[]>(`/api/v1/workflows/runs${qs}`, {
    method: 'GET',
    signal,
  });
}

export function getWorkflowRun(
  runId: WorkflowRunId,
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiFetch<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${encodeURIComponent(runId)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function resumeWorkflowRun(
  runId: WorkflowRunId,
  req: ResumeWorkflowRequest,
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiFetch<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${encodeURIComponent(runId)}/resume`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function cancelWorkflowRun(
  runId: WorkflowRunId,
  req?: CancelWorkflowRunRequest,
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiFetch<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${encodeURIComponent(runId)}/cancel`,
    {
      method: 'POST',
      body: JSON.stringify(req ?? {}),
      signal,
    },
  );
}

export function retryWorkflowRun(
  runId: WorkflowRunId,
  req?: RetryWorkflowRunRequest,
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiFetch<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${encodeURIComponent(runId)}/retry`,
    {
      method: 'POST',
      body: JSON.stringify(req ?? { from_scratch: false }),
      signal,
    },
  );
}
