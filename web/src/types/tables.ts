// --- M3: Multi-Dimensional Tables (Base) ---

export type TableFieldType =
  | "text"
  | "number"
  | "currency"
  | "percent"
  | "single_select"
  | "select"
  | "multi_select"
  | "checkbox"
  | "date"
  | "datetime"
  | "email"
  | "url"
  | "user"
  | "attachment"
  | "formula"
  | "ai"
  | "link"
  | "lookup"
  | "relation"
  | "rollup"
  | "auto_number"
  | string;

export interface TableSummary {
  id: string;
  org_id?: string;
  space_id?: string;
  slug: string;
  name: string;
  description?: string;
  primary_field_id?: string | null;
  approval_lock_fields?: string[];
  created_at?: string;
  updated_at?: string;
}

export interface TableField {
  id: string;
  table_id?: string;
  field_key: string;
  name: string;
  type: TableFieldType;
  ai_block_preset?: string | null;
  options?: Record<string, unknown>;
  position?: number;
  indexed?: boolean;
  sensitive?: boolean;
}

export type TableViewKind =
  | "grid"
  | "kanban"
  | "calendar"
  | "gallery"
  | "gantt"
  | "form"
  | "dashboard";

export interface TableView {
  id: string;
  table_id?: string;
  name: string;
  kind: TableViewKind;
  config?: Record<string, unknown>;
  position?: number;
}

export interface TableDetailResponse {
  table: TableSummary;
  fields: TableField[];
  views: TableView[];
}

export interface CellSourceCitation {
  uri?: string;
  rel_path?: string;
  title?: string;
  field_key?: string;
  quote?: string;
  snippet?: string;
  page?: number;
}

export interface CellSource {
  // Canonical Go tables.CellSource schema fields (accepted by Huma strict validation)
  uri?: string;
  file_id?: string;
  page?: number;
  bbox?: number[];
  confidence?: number;
  anchor?: string;
  // AI column provenance metadata (Wave 2 AICellProvenance)
  field_key?: string;
  source_type?: string;
  model?: string;
  prompt_hash?: string;
  citations?: Array<string | CellSourceCitation>;
  generated_at?: string;
  source_fields?: string[];
  source_title?: string;
  run_id?: string;
  updated_at?: string;
  // Extended/display compatibility aliases
  rel_path?: string;
  path?: string;
  source_uri?: string;
  title?: string;
  total_pages?: number;
  sheet?: string;
  row?: number;
  snippet?: string;
  excerpt?: string;
  flag?: string;
  anomaly?: boolean;
  reason?: string;
}

export interface TableRecord {
  id: string;
  table_id?: string;
  space_id?: string;
  auto_number: number;
  data: Record<string, unknown>;
  computed?: Record<string, unknown>;
  cell_sources?: Record<string, CellSource>;
  recalc_status?: "idle" | "calculating";
  data_version: number;
  locked?: boolean;
  updated_by_type?: string;
  search_score?: number;
  match_snippet?: string;
  match_kind?: string;
  created_at?: string;
  updated_at?: string;
}

export interface TableQueryRequest {
  limit?: number;
  offset?: number;
  filter?: Record<string, unknown>;
  sort?: Array<{ field: string; dir: "asc" | "desc" }>;
}

export interface TableQueryResponse {
  items: TableRecord[];
  total: number;
  fields?: TableField[];
  search_mode?: string;
  search_scores?: Record<string, number>;
  search_snippets?: Record<string, string>;
}

export interface BatchOperation {
  record_id?: string;
  expected_data_version?: number;
  data: Record<string, unknown>;
  cell_sources?: Record<string, CellSource>;
}

export interface BatchCellException {
  row_index?: number;
  record_id?: string;
  field_key: string;
  field_name?: string;
  code: string;
  severity: "error" | "warning" | string;
  message: string;
  value?: unknown;
  confidence?: number;
}

export interface BatchProposalSummary {
  total_rows: number;
  insert_count: number;
  update_count: number;
  exception_rows: number;
  exception_cells: number;
}

export interface BatchDiffCell {
  field_key: string;
  before?: unknown;
  after?: unknown;
  confidence?: number;
  anomaly?: boolean;
  reason?: string;
  source?: CellSource;
}

export interface BatchDiffItem {
  row_index?: number;
  record_id?: string;
  auto_number?: number;
  data_version?: number;
  action?: "insert" | "create" | "update" | "upsert";
  row_label?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  before_data?: Record<string, unknown>;
  after_data?: Record<string, unknown>;
  preview_computed?: Record<string, unknown>;
  data?: Record<string, unknown>;
  cells?: BatchDiffCell[];
  cell_sources?: Record<string, CellSource>;
  exceptions?: BatchCellException[];
  has_exception?: boolean;
  anomaly?: boolean;
  exception_reason?: string;
}

export interface BatchProposeResponse {
  batch_id: string;
  proposal_id?: string;
  table_id?: string;
  rows?: BatchDiffItem[];
  items?: BatchDiffItem[];
  diffs?: BatchDiffItem[];
  changes?: BatchDiffItem[];
  total_changes?: number;
  exception_count?: number;
  summary?: string | BatchProposalSummary;
  summary_text?: string;
  created_at?: string;
}

export interface BatchCommitResponse {
  batch_id: string;
  applied?: number;
  created?: number;
  updated?: number;
}

export interface BatchUndoResponse {
  batch_id?: string;
  undo_batch_id?: string;
  deleted?: number;
  undone?: number;
  restored?: number;
  revisions_created?: number;
}

// --- Wave 3: 30s Feishu Zero-Downtime Takeover & Shadow Diff Reconciliation ---

export interface TakeoverSourceStats {
  record_count: number;
  field_count?: number;
  relation_field_count?: number;
  formula_field_count?: number;
  attachment_count?: number;
  sampled_rows?: number;
  sample_checksum_sha256?: string;
  source_app_token?: string;
  source_table_id?: string;
  collected_at?: string;
}

export interface TakeoverDiscoverRequest {
  connector_instance_id?: string;
  source_url?: string;
  connector_slug?: string;
  space_slug?: string;
  source_table?: string;
  include_views?: boolean;
  config?: Record<string, unknown>;
}

export interface TakeoverParsedRef {
  kind: "base" | "wiki" | string;
  app_token?: string;
  wiki_token?: string;
  table_id?: string;
  view_id?: string;
  host?: string;
}

export interface TakeoverDiscoveredField {
  field_key: string;
  source_field_id?: string;
  name: string;
  type: TableFieldType;
  source_type?: string;
  required?: boolean;
  primary?: boolean;
  read_only?: boolean;
  description?: string;
  options?: Record<string, unknown>;
  relation?: Record<string, unknown>;
  currency_code?: string;
  precision?: number;
}

export interface TakeoverSuggestedView {
  name: string;
  kind: TableViewKind | string;
  recommended: boolean;
  reason?: string;
  config?: Record<string, unknown>;
}

export interface TakeoverDiscoveredTable {
  source_table: string;
  source_app_id?: string;
  name: string;
  description?: string;
  primary_key_field?: string;
  cursor_field?: string;
  estimated_rows: number;
  fields: TakeoverDiscoveredField[];
  suggested_views: TakeoverSuggestedView[];
  shadow_stats?: TakeoverSourceStats;
}

export interface TakeoverDiscoverResponse {
  status: "discovered" | "preflight_only" | string;
  source_system: string;
  connector_instance_id?: string;
  connector_slug?: string;
  source_app_id?: string;
  sidecar_available: boolean;
  sidecar_error?: string;
  parsed_ref?: TakeoverParsedRef;
  tables: TakeoverDiscoveredTable[];
  fields: TakeoverDiscoveredField[];
  suggested_views: TakeoverSuggestedView[];
  estimated_rows: number;
  shadow_stats?: TakeoverSourceStats;
  discovered_at: string;
}

export interface TakeoverReconcileRequest {
  source_stats?: TakeoverSourceStats;
  sample_limit?: number;
  max_sample_diffs?: number;
}

export type TakeoverCheckDimension =
  | "row_parity"
  | "relation_integrity"
  | "formula_health"
  | "attachment_integrity"
  | string;

export type TakeoverCheckStatus = "pass" | "warn" | "fail" | string;

export interface TakeoverSampleDiff {
  record_id?: string;
  field_key?: string;
  reason: string;
  expected?: unknown;
  actual?: unknown;
}

export interface TakeoverReconcileCheck {
  dimension: TakeoverCheckDimension;
  status: TakeoverCheckStatus;
  score: number;
  expected: number;
  actual: number;
  message: string;
  sample_diffs?: TakeoverSampleDiff[];
}

export interface ShadowDiffReport {
  table_id: string;
  backing_mode: string;
  storage_tier?: string;
  readiness_score: number;
  ready_for_cutover: boolean;
  checked_at: string;
  source_stats?: TakeoverSourceStats;
  checks: TakeoverReconcileCheck[];
  summary: string;
}

export interface TakeoverCutoverRequest {
  force?: boolean;
  reason?: string;
  connector_slug?: string;
  source_stats?: TakeoverSourceStats;
}

export interface TakeoverAuditSnapshot {
  cutover_at: string;
  previous_backing_mode: string;
  previous_connector_slug?: string;
  reconcile_score: number;
  ready_for_cutover: boolean;
  forced?: boolean;
  force_reason?: string;
  actor_id: string;
  actor_type?: string;
}

export interface TakeoverCutoverResponse {
  table_id: string;
  status: "cutover_completed" | "already_native" | string;
  already_native: boolean;
  backing_mode: string;
  audit?: TakeoverAuditSnapshot;
  table?: TableSummary;
  message: string;
}
