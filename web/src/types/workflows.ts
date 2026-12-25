// --- M3: HITL Approvals & Impact Metrics ---

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";
export type ApprovalKind =
  | "tool_l3"
  | "workflow_gate"
  | "extract_import"
  | "dev_work_publish"
  | "git_write"
  | string;

export interface ApprovalItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  conversation_id?: string | null;
  run_id?: string | null;
  kind: ApprovalKind;
  status: ApprovalStatus;
  title?: string;
  risk_level?: "low" | "medium" | "high" | "critical";
  context_summary: Record<string, unknown>;
  payload?: Record<string, unknown>;
  requested_by?: string | null;
  decided_by?: string | null;
  decision_note?: string;
  decided_at?: string | null;
  expires_at?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface ImpactSummaryResponse {
  docs_processed: number;
  exceptions_blocked: number;
  approvals_decided: number;
  pending_approvals?: number;
  estimated_hours_saved: number;
  days?: number;
}

// --- M3: Sample Kits ---

export interface SampleKitInfo {
  kit?: string;
  slug?: string;
  id?: string;
  name: string;
  name_zh?: string;
  description?: string;
  description_zh?: string;
  tables_count?: number;
  files_count?: number;
  approvals_count?: number;
}

export interface SampleInstallResponse {
  installed: boolean;
  tables_created: number;
  files_created: number;
  approvals_created: number;
}

// --- M4: Boss Dual Ledger, Ops Support Bundle & GDPR DSAR ---

export interface DualLedgerSpaceCost {
  space_id?: string;
  space_slug?: string;
  space_name?: string;
  name?: string;
  cost_cents: number;
  total_tokens?: number;
  requests?: number;
}

export interface DualLedgerModelCost {
  model: string;
  provider?: string;
  cost_cents: number;
  total_tokens?: number;
  requests?: number;
  cached_tokens?: number;
}

export interface DualLedgerCostLedger {
  total_cost_cents: number;
  total_tokens: number;
  cache_saved_cents: number;
  local_ratio: number;
  by_space: DualLedgerSpaceCost[];
  by_model: DualLedgerModelCost[];
  security_events: number;
}

export interface DualLedgerImpactLedger {
  documents_processed: number;
  risks_blocked: number;
  approvals_decided: number;
  pending_approvals: number;
  estimated_hours_saved: number;
}

export interface DualLedgerResponse {
  base_currency: string;
  days: number;
  cost_ledger: DualLedgerCostLedger;
  impact_ledger: DualLedgerImpactLedger;
}

export interface DSARExportResponse {
  exported_at?: string;
  user?: Record<string, unknown>;
  spaces?: unknown[];
  conversations?: unknown[];
  messages?: unknown[];
  approvals?: unknown[];
  audit_logs?: unknown[];
  [key: string]: unknown;
}

export interface DSAREraseResponse {
  certificate_id: string;
  erased_at: string;
  counts: Record<string, number>;
}

// --- M4: Automations (Workflows) & Multi-Country Holidays ---

export type WorkflowTriggerType =
  | "schedule"
  | "event"
  | "webhook"
  | "table_change"
  | "file_ingested"
  | "manual"
  | string;
export type WorkflowStepType =
  | "notify"
  | "http_webhook"
  | "http_request"
  | "table_upsert"
  | "approval_gate"
  | "agent_prompt"
  | "condition"
  | "kb_search"
  | "switch"
  | "merge"
  | "code"
  | "tool"
  | "llm_classify"
  | "llm_extract"
  | "llm_chat"
  | "wait_timer"
  | "wait_webhook"
  | "iteration"
  | "loop"
  | "sub_workflow"
  | "end"
  | string;

// --- Workflow v2 DAG Graph & Ecosystem Types ---

export type WorkflowNodeClass = "root" | "executable" | "branch" | "container" | "response";

export type WorkflowErrorStrategy =
  | "stop"
  | "continue"
  | "error_branch"
  | "default_value"
  | "fail_run"
  | "continue_default"
  | "route_error_edge";

export type WorkflowJoinPolicy = "all" | "any" | "n_of_m";

export interface WorkflowNodePosition {
  x: number;
  y: number;
}

export interface WorkflowRetryPolicy {
  max_retries: number;
  backoff_ms: number;
  jitter?: boolean;
}

export interface WorkflowErrorPolicy {
  strategy?: "fail_run" | "continue_default" | "route_error_edge" | string;
  default_output?: unknown;
}

export interface WorkflowNode {
  id: string;
  name: string;
  type: WorkflowStepType;
  class?: WorkflowNodeClass;
  parent_id?: string;
  position: WorkflowNodePosition;
  disabled?: boolean;
  config: Record<string, unknown>;
  credentials?: Record<string, string>;
  retry?: WorkflowRetryPolicy;
  on_error?: WorkflowErrorStrategy;
  error_policy?: WorkflowErrorPolicy;
  default_output?: Record<string, unknown>;
  join_mode?: WorkflowJoinPolicy;
  join_required?: number;
  pin_data?: unknown;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  source_handle?: string;
  target_handle?: string;
}

export interface WorkflowGraphViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface WorkflowVariable {
  name: string;
  type: string;
  default_value?: unknown;
  required?: boolean;
  description?: string;
}

export interface WorkflowDAGSettings {
  max_steps?: number;
  max_duration_sec?: number;
  max_concurrency?: number;
  error_workflow_id?: string;
}

export interface WorkflowGraph {
  schema_version?: number;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  variables?: WorkflowVariable[];
  settings?: WorkflowDAGSettings;
  viewport?: WorkflowGraphViewport;
}

export type WorkflowNodeEcosystem =
  | "native"
  | "ontology"
  | "mcp"
  | "openapi"
  | "dify"
  | "activepieces"
  | "n8n_community"
  | string;

export interface WorkflowNodeCatalogItem {
  id: string;
  type: string;
  tool_name?: string;
  name: string;
  name_zh?: string;
  name_en?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  category: string;
  ecosystem?: WorkflowNodeEcosystem;
  class?: WorkflowNodeClass;
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  credential_schema?: Record<string, unknown>;
  dynamic_options?: boolean;
  source_handles?: string[];
  default_config?: Record<string, unknown>;
}

export interface WorkflowCredentialSummary {
  id: string;
  org_id?: string;
  space_id?: string;
  slug?: string;
  name: string;
  kind?: string;
  provider_kind?: string;
  provider_type?: string;
  allowed_domains?: string[];
  created_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateWorkflowCredentialRequest {
  name: string;
  slug?: string;
  kind: string;
  provider_kind?: string;
  provider_type?: string;
  secret: Record<string, unknown> | string;
  allowed_domains?: string[];
}

export interface PartialRunRequest {
  target_node_id: string;
  base_run_id?: string;
  trigger_event?: Record<string, unknown>;
  pin_data?: Record<string, unknown>;
  dirty_nodes?: string[];
  graph?: WorkflowGraph;
}

export interface WorkflowStepConfig {
  agent_profile_id?: string;
  model_alias?: string;
  engine?: string;
  conversation_id?: string;
  timeout_seconds?: number;
  channel_slugs?: string[];
  prompt?: string;
  title?: string;
  body?: string;
  digest_by_user?: boolean;
  [key: string]: unknown;
}

export interface WorkflowStep {
  type: WorkflowStepType;
  name?: string;
  agent_profile_id?: string;
  model_alias?: string;
  engine?: string;
  conversation_id?: string;
  timeout_seconds?: number;
  channel_slugs?: string[];
  config?: WorkflowStepConfig;
}

export interface WorkflowSchedulePreviewRequest {
  cron_expr: string;
  timezone?: string;
  holiday_country?: string;
  workdays_only?: boolean;
  count?: number;
}

export interface WorkflowSchedulePreviewOccurrence {
  run_at: string;
  local_time?: string;
  weekday?: string;
  skipped_holidays?: Array<{ date: string; name?: string; reason?: string }>;
  adjusted?: boolean;
  note?: string;
}

export interface WorkflowSchedulePreviewResponse {
  valid: boolean;
  cron_expr: string;
  timezone: string;
  holiday_country?: string;
  workdays_only?: boolean;
  next_runs: string[];
  occurrences?: WorkflowSchedulePreviewOccurrence[];
  error?: string;
}

export interface WorkflowSchedule {
  id?: string;
  workflow_id?: string;
  cron_expr: string;
  timezone: string;
  holiday_country?: string;
  workdays_only: boolean;
  misfire_policy?: string;
  next_run_at?: string | null;
  enabled?: boolean;
}

export interface WorkflowLatestRun {
  id: string;
  workflow_id?: string;
  space_id?: string;
  status: WorkflowRunStatus;
  depth?: number;
  current_step_index?: number;
  error?: string;
  waiting_approval_id?: string;
  nodes?: WorkflowNodeRun[];
  started_at?: string;
  finished_at?: string | null;
  created_at?: string;
}

export interface WorkflowItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  name: string;
  description?: string;
  run_as_service_principal: boolean;
  trigger_type: WorkflowTriggerType;
  trigger_config?: Record<string, unknown>;
  steps: WorkflowStep[];
  schema_version?: number;
  graph?: WorkflowGraph | null;
  published_as_tool?: boolean;
  tool_schema?: Record<string, unknown>;
  schedule?: WorkflowSchedule | null;
  enabled: boolean;
  version?: number;
  latest_run?: WorkflowLatestRun | null;
  last_run?: WorkflowLatestRun | null;
  created_at?: string;
  updated_at?: string;
}

export interface CreateWorkflowRequest {
  name: string;
  run_as_service_principal?: boolean;
  trigger_type: WorkflowTriggerType;
  trigger_config?: Record<string, unknown>;
  steps: WorkflowStep[];
  schema_version?: number;
  graph?: WorkflowGraph;
  published_as_tool?: boolean;
  tool_schema?: Record<string, unknown>;
  enabled?: boolean;
  schedule?: {
    cron_expr: string;
    timezone: string;
    holiday_country?: string;
    workdays_only: boolean;
    misfire_policy?: string;
  };
}

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting"
  | "succeeded"
  | "partial_succeeded"
  | "failed"
  | "deduped"
  | string;

export interface WorkflowNodeRun {
  id?: string;
  run_id?: string;
  node_id?: string;
  step_id?: string;
  step_index: number;
  step_type: string;
  status: string;
  branch_key?: string;
  branch_handle?: string;
  iteration_index?: number;
  parent_node_run_id?: string;
  output_blob_uri?: string;
  attempt?: number;
  output?: Record<string, unknown>;
  output_json?: Record<string, unknown>;
  error?: string;
  started_at?: string;
  finished_at?: string | null;
  created_at?: string;
}

export interface WorkflowRunItem {
  id: string;
  workflow_id: string;
  space_id?: string;
  status: WorkflowRunStatus;
  depth: number;
  dedupe_key?: string;
  current_step_index: number;
  engine_version?: number;
  is_partial_run?: boolean;
  target_node_id?: string;
  error?: string;
  trigger_event?: Record<string, unknown>;
  nodes?: WorkflowNodeRun[];
  started_at?: string;
  finished_at?: string | null;
  created_at?: string;
}

export interface HolidayCheckResponse {
  country?: string;
  country_code?: string;
  date?: string;
  is_workday: boolean;
  name: string;
  source: string;
}
