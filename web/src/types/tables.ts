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

export interface CellSource {
  // Canonical Go tables.CellSource schema fields (accepted by Huma strict validation)
  uri?: string;
  file_id?: string;
  page?: number;
  bbox?: number[];
  confidence?: number;
  anchor?: string;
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
