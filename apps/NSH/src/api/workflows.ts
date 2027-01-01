/**
 * Typed HTTP API client and domain DTOs for `core.workflows` in FDBase NSH Desktop.
 * Mirrors `fdbase-proto::dto::workflows` and `/api/v1/workflows*` routes 1:1.
 */
import { apiClient, getApiOrigin } from "../lib/api";

export type WorkflowTriggerKind = "manual" | "webhook" | "schedule" | "event";

export type WorkflowStepKind =
  | "compute"
  | "condition"
  | "write_action"
  | "notify"
  | "tool_call"
  | "ai_prompt"
  | "http_request"
  | "delay";

export type WorkflowRunStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled";

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "skipped";

export interface WorkflowStepSpec {
  step_key: string;
  name: string;
  kind: WorkflowStepKind;
  depends_on: string[];
  requires_approval: boolean;
  config_json: Record<string, unknown>;
  when?: unknown;
  timeout_secs?: number | null;
  max_retries?: number | null;
  continue_on_error: boolean;
}

export interface WorkflowDefinitionSummary {
  id: string;
  org_id: string;
  space_id: string;
  name: string;
  description: string;
  trigger_kind: WorkflowTriggerKind;
  trigger_config_json: Record<string, unknown>;
  steps: WorkflowStepSpec[];
  enabled: boolean;
  has_webhook_secret: boolean;
  version: number;
  next_run_at?: string | null;
  last_run_at?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateWorkflowRequest {
  space_id: string;
  name: string;
  description?: string | null;
  trigger_kind?: WorkflowTriggerKind | null;
  trigger_config_json?: Record<string, unknown> | null;
  steps: WorkflowStepSpec[];
  enabled?: boolean | null;
  webhook_secret?: string | null;
}

export interface UpdateWorkflowRequest {
  name?: string | null;
  description?: string | null;
  trigger_kind?: WorkflowTriggerKind | null;
  trigger_config_json?: Record<string, unknown> | null;
  steps?: WorkflowStepSpec[] | null;
  enabled?: boolean | null;
  webhook_secret?: string | null;
}

export interface WorkflowStepRunSummary {
  id: string;
  run_id: string;
  step_key: string;
  step_name: string;
  kind: WorkflowStepKind;
  step_order: number;
  status: WorkflowStepStatus;
  attempt_count: number;
  input_json: unknown;
  output_json: unknown;
  error_message?: string | null;
  approval_id?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
}

export interface WorkflowRunSummary {
  id: string;
  workflow_id: string;
  org_id: string;
  space_id: string;
  trigger_kind: WorkflowTriggerKind;
  status: WorkflowRunStatus;
  workflow_version: number;
  idempotency_key?: string | null;
  input_json: unknown;
  output_json: unknown;
  checkpoint_json?: unknown;
  current_step_key?: string | null;
  waiting_approval_id?: string | null;
  error_message?: string | null;
  triggered_by?: string | null;
  started_at: string;
  finished_at?: string | null;
}

export interface WorkflowRunDetail {
  run: WorkflowRunSummary;
  steps: WorkflowStepRunSummary[];
}

export interface TriggerWorkflowRequest {
  input_json?: unknown;
  idempotency_key?: string | null;
}

export interface TriggerWorkflowOptions {
  async?: boolean;
  signal?: AbortSignal;
}

export interface ListWorkflowRunsOptions {
  workflowId?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface ResumeWorkflowRequest {
  step_run_id?: string | null;
  approved?: boolean | null;
  note?: string | null;
}

export interface CancelWorkflowRunRequest {
  reason?: string | null;
}

export interface RetryWorkflowRunRequest {
  from_scratch?: boolean;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/** Builds the external webhook endpoint URL for a webhook-triggered workflow. */
export function buildWorkflowWebhookUrl(workflowId: string): string {
  return `${getApiOrigin()}/api/v1/workflows/${enc(workflowId)}/webhook`;
}

/** Lists all workflow definitions in the given space. */
export async function listWorkflows(
  spaceId: string,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary[]> {
  const res = await apiClient.get<WorkflowDefinitionSummary[]>(
    `/api/v1/workflows?space_id=${enc(spaceId)}`,
    signal,
  );
  return Array.isArray(res) ? res : [];
}

/** Fetches a single workflow definition by ID. */
export function getWorkflow(
  id: string,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary> {
  return apiClient.get<WorkflowDefinitionSummary>(`/api/v1/workflows/${enc(id)}`, signal);
}

/** Creates a new workflow definition in a space. */
export function createWorkflow(
  req: CreateWorkflowRequest,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary> {
  return apiClient.post<WorkflowDefinitionSummary>("/api/v1/workflows", req, signal);
}

/** Updates an existing workflow definition (bumping its version on the server). */
export function updateWorkflow(
  id: string,
  req: UpdateWorkflowRequest,
  signal?: AbortSignal,
): Promise<WorkflowDefinitionSummary> {
  return apiClient.patch<WorkflowDefinitionSummary>(`/api/v1/workflows/${enc(id)}`, req, signal);
}

/** Deletes a workflow definition, its run history, and any vaulted webhook secret. */
export function deleteWorkflow(id: string, signal?: AbortSignal): Promise<void> {
  return apiClient.del<void>(`/api/v1/workflows/${enc(id)}`, signal);
}

/** Triggers a workflow manually with optional JSON input and idempotency key. */
export function triggerWorkflow(
  id: string,
  req: TriggerWorkflowRequest = {},
  opts?: TriggerWorkflowOptions,
): Promise<WorkflowRunDetail> {
  const qs = opts?.async ? "?async=true" : "";
  return apiClient.post<WorkflowRunDetail>(
    `/api/v1/workflows/${enc(id)}/trigger${qs}`,
    req,
    opts?.signal,
  );
}

/** Lists workflow execution runs for a space, optionally filtered by workflow ID. */
export async function listWorkflowRuns(
  spaceId: string,
  opts?: ListWorkflowRunsOptions,
): Promise<WorkflowRunSummary[]> {
  const params: string[] = [`space_id=${enc(spaceId)}`];
  if (opts?.workflowId) {
    params.push(`workflow_id=${enc(opts.workflowId)}`);
  }
  if (typeof opts?.limit === "number" && Number.isFinite(opts.limit)) {
    params.push(`limit=${Math.max(1, Math.min(200, Math.round(opts.limit)))}`);
  }
  const res = await apiClient.get<WorkflowRunSummary[]>(
    `/api/v1/workflows/runs?${params.join("&")}`,
    opts?.signal,
  );
  return Array.isArray(res) ? res : [];
}

/** Fetches detailed execution state and per-step checkpoints for a workflow run. */
export function getWorkflowRun(
  runId: string,
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiClient.get<WorkflowRunDetail>(`/api/v1/workflows/runs/${enc(runId)}`, signal);
}

/** Resumes a `waiting_approval` workflow run after an approve or reject decision. */
export function resumeWorkflowRun(
  runId: string,
  req: ResumeWorkflowRequest,
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiClient.post<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${enc(runId)}/resume`,
    req,
    signal,
  );
}

/** Cancels an active (`pending`, `running`, or `waiting_approval`) workflow run. */
export function cancelWorkflowRun(
  runId: string,
  req: CancelWorkflowRunRequest = {},
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiClient.post<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${enc(runId)}/cancel`,
    req,
    signal,
  );
}

/** Retries a `failed` or `cancelled` workflow run from checkpoint or from scratch. */
export function retryWorkflowRun(
  runId: string,
  req: RetryWorkflowRunRequest = { from_scratch: false },
  signal?: AbortSignal,
): Promise<WorkflowRunDetail> {
  return apiClient.post<WorkflowRunDetail>(
    `/api/v1/workflows/runs/${enc(runId)}/retry`,
    req,
    signal,
  );
}
