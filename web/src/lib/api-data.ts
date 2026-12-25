import { cloudassetsApi, type AssetConflictResolution } from "../api/cloudassets.ts";
import { meetingsApi } from "../api/meetings.ts";
import { projectsApi } from "../api/projects.ts";
import { tablesApi } from "../api/tables.ts";
import { apiKb } from "./api-kb.ts";
import { apiOps } from "./api-ops.ts";
import { type ApiRequestOptions, requestJSON, unwrapItems } from "./http.ts";
import type {
  BatchOperation,
  BatchProposeResponse,
  CellSource,
  CommentItem,
  CreateMeetingActionItemRequest,
  EnhanceMeetingOptions,
  GitSyncRun,
  MeetingASRStatus,
  MeetingActionItem,
  MeetingAttachment,
  MeetingItem,
  MeetingSpeakerStat,
  PushMeetingActionItemRequest,
  PushMeetingActionItemResponse,
  RenameMeetingSpeakerRequest,
  RetryMeetingTranscribeRequest,
  TableField,
  TableFieldType,
  TableQueryResponse,
  TableRecord,
  TableSummary,
  TableView,
  TableViewKind,
  UpdateMeetingRequest,
  UpdateMeetingSegmentRequest,
} from "@/types";

export interface FileVersionItem {
  id: string;
  file_id?: string;
  rel_path?: string;
  version_no: number;
  size_bytes?: number;
  sha256?: string;
  note?: string;
  created_by?: string;
  created_at?: string;
}

export interface TrashedFileItem {
  id: string;
  space_slug?: string;
  rel_path: string;
  size_bytes: number;
  mime_type?: string;
  version_no?: number;
  deleted_at?: string;
  updated_at?: string;
}

export { cloudassetsApi, type AssetConflictResolution };

export interface GitFileBlob {
  repo_id: string;
  ref: string;
  path: string;
  content: string;
  size_bytes: number;
  language: string;
  is_binary: boolean;
  source_uri: string;
}

export interface TableFieldDependency {
  field_id?: string;
  field_key?: string;
  name?: string;
  type?: string;
  reason?: string;
}

export interface TableViewDependency {
  view_id?: string;
  name?: string;
  kind?: string;
  reason?: string;
}

export interface TableFieldImpact {
  field_id: string;
  field_key: string;
  has_impact: boolean;
  dependent_fields: Array<string | TableFieldDependency>;
  dependent_views: Array<string | TableViewDependency>;
}

export type TableViewKindExtended = TableViewKind | "gallery" | "gantt" | "dashboard";

export interface TablePublicForm {
  id: string;
  table_id: string;
  view_id?: string;
  public_token: string;
  enabled: boolean;
  title: string;
  description: string;
  config: Record<string, unknown>;
  rate_limit_per_min: number;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface CreateTablePublicFormInput {
  view_id?: string;
  title?: string;
  description?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  rate_limit_per_min?: number;
}

export interface UpdateTablePublicFormInput {
  view_id?: string;
  title?: string;
  description?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  rate_limit_per_min?: number;
  rotate_token?: boolean;
}

export interface TableUpdateInput {
  name?: string;
  description?: string;
  primary_field_id?: string;
  approval_lock_fields?: string[];
}

export interface TableViewUpdateInput {
  name?: string;
  kind?: TableViewKindExtended;
  config?: Record<string, unknown>;
  position?: number;
}

export interface TableFieldUpdateInput {
  name?: string;
  type?: TableFieldType;
  ai_block_preset?: string;
  options?: Record<string, unknown>;
  merge_options?: boolean;
  position?: number;
  sensitive?: boolean;
  force?: boolean;
}

export interface TableQueryFilter {
  field: string;
  op:
    | "eq"
    | "neq"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "contains"
    | "not_contains"
    | "starts_with"
    | "is_empty"
    | "is_not_empty"
    | "not_empty"
    | "in"
    | "not_in"
    | string;
  value?: unknown;
}

export interface TableQuerySort {
  field: string;
  desc?: boolean;
  dir?: "asc" | "desc";
}

export interface TableQueryAdvancedInput {
  limit?: number;
  offset?: number;
  cursor?: string;
  search?: string;
  filter_conjunction?: "and" | "or";
  filters?: TableQueryFilter[];
  filter?: Record<string, unknown>;
  sorts?: TableQuerySort[];
  sort?: Array<{ field: string; dir?: "asc" | "desc"; desc?: boolean }>;
  record_ids?: string[];
}

export interface TableColumnSummary {
  field_key: string;
  field_type: string;
  count: number;
  non_empty_count: number;
  empty_count: number;
  percent_filled: number;
  checked_count?: number;
  sum?: number;
  avg?: number;
  min?: number;
  max?: number;
}

export interface TableAggregateAdvancedInput {
  filters?: TableQueryFilter[];
  filter_conjunction?: "and" | "or";
  search?: string;
  group_by?: string;
  metric?: string;
  agg_fn?: string;
  metric_field?: string;
  include_column_summaries?: boolean;
}

export interface TableFormulaFunctionInfo {
  name: string;
  signature: string;
  description: string;
  category?: string;
}

export interface TableFormulaSampleResult {
  record_id: string;
  auto_number: number;
  label: string;
  value: unknown;
  error?: string;
}

export interface TableFormulaPreviewResponse {
  valid: boolean;
  error?: string;
  ast_nodes?: number;
  max_ast_nodes?: number;
  dependencies?: string[];
  functions?: TableFormulaFunctionInfo[];
  samples: TableFormulaSampleResult[];
}

export interface TableBulkRowValue {
  record_id?: string;
  expected_data_version?: number;
  data: Record<string, unknown>;
}

export interface TableBulkRecordsInput {
  action: "update" | "delete" | "duplicate";
  record_ids?: string[];
  patch?: Record<string, unknown>;
  values_list?: TableBulkRowValue[];
}

export interface TableBulkRecordsResponse {
  batch_id: string;
  action: string;
  affected: number;
  inserted: number;
  updated: number;
  deleted: number;
  record_ids: string[];
  records?: TableRecord[];
}

export interface TableAiFillInput {
  mode: "selection" | "empty_only" | "all";
  field_keys?: string[];
  record_ids?: string[];
  prompt_override?: string;
  source_field_keys?: string[];
  model_alias?: string;
  limit?: number;
}

export interface TableAiFillCellResult {
  record_id: string;
  field_key: string;
  value?: unknown;
  skipped?: boolean;
  provenance?: CellSource;
  cell_source?: CellSource;
  data_version?: number;
  error?: string;
}

export interface TableAiFillResponse {
  status: "applied" | "approval_required" | string;
  mode?: string;
  updated_count: number;
  skipped_count: number;
  failed_count: number;
  approval_id?: string;
  batch_id?: string;
  locked_fields?: string[];
  message?: string;
  results?: TableAiFillCellResult[];
}

export interface TableRecordProvenanceResponse {
  table_id: string;
  record_id: string;
  cells?: Record<string, CellSource>;
}

export interface TableRecordsMgetResponse {
  items: TableRecord[];
  missing_ids: string[];
}

export interface TableRecordSearchHit {
  record_id: string;
  table_id: string;
  space_id: string;
  table_name: string;
  table_slug: string;
  auto_number: number;
  data: Record<string, unknown>;
  updated_at: string;
  score: number;
  match_snippet: string;
  match_kind: "fts" | "trgm" | "ilike" | "hybrid_vector" | "scan_fallback" | string;
}

export interface TableRecordsSearchResponse {
  items: TableRecordSearchHit[];
  total: number;
}

export interface TableAiExtractSourceDoc {
  file_id?: string;
  rel_path?: string;
  title?: string;
  uri?: string;
  pages?: number;
}

export interface TableAiExtractInput {
  space_slug?: string;
  file_paths?: string[];
  raw_text?: string;
  query?: string;
  instructions?: string;
  target_fields?: string[];
  mode?: "insert" | "upsert";
  match_field_key?: string;
  model_alias?: string;
}

export interface TableAiExtractResponse extends BatchProposeResponse {
  extract_mode: "llm" | "heuristic_fallback" | string;
  source_documents?: TableAiExtractSourceDoc[];
  warnings?: string[];
}

export type TableDiffProposeResponse = TableAiExtractResponse;

export interface TableImportRowError {
  row: number;
  column?: string;
  field_key?: string;
  raw_value?: string;
  message: string;
}

export interface TableImportPreviewResponse {
  format: "csv" | "xlsx" | string;
  sheet_names?: string[];
  selected_sheet?: string;
  headers: string[];
  total_rows: number;
  suggested_mapping: Record<string, string>;
  sample_rows: Array<Record<string, string>>;
  warnings: TableImportRowError[];
}

export interface TableImportCommitInput {
  csv?: string;
  file?: File;
  format?: "csv" | "xlsx";
  sheet_name?: string;
  column_mapping?: Record<string, string>;
  upsert_key_field?: string;
  skip_invalid_rows?: boolean;
  stage_only?: boolean;
}

export interface TableImportCommitResponse extends TableCsvImportResponse {
  row_errors?: TableImportRowError[];
  staged_proposal?: BatchProposeResponse;
}

export interface TableLinkCandidate {
  id: string;
  auto_number: number;
  display_title: string;
  subtitle?: string;
}

export interface TableLinkCandidatesResponse {
  target_table_id: string;
  target_table_name: string;
  items: TableLinkCandidate[];
}

export interface TableRevisionItem {
  id: number;
  table_id?: string;
  record_id: string;
  batch_id?: string;
  run_id?: string;
  data_version: number;
  before_diff: Record<string, unknown>;
  after_diff: Record<string, unknown>;
  actor_type: string;
  actor_id?: string;
  actor_name?: string;
  created_at: string;
}

export interface TableCsvImportResponse {
  batch_id?: string;
  inserted: number;
  updated: number;
  skipped: number;
  matched_columns?: string[];
  unmatched_columns?: string[];
  record_ids?: string[];
  errors?: string[];
}

export interface TableAggregateBucket {
  key: string;
  count: number;
  value?: number;
  sum?: number;
  avg?: number;
  min?: number;
  max?: number;
}

export interface TableAggregateResponse {
  table_id: string;
  group_by: string;
  metric: string;
  metric_field?: string;
  total_count: number;
  total_sum?: number;
  buckets: TableAggregateBucket[];
  column_summaries?: Record<string, TableColumnSummary>;
}

export type TableAggregateAdvancedResponse = TableAggregateResponse;

export interface MeetingRecipeRunResult {
  recipe_id?: string;
  recipe_name: string;
  meeting_ids: string[];
  summary_md: string;
  action_items: MeetingActionItem[];
  proposed_rows: Array<Record<string, unknown>>;
  target_table_id?: string;
}

export interface ProjectMemberItem {
  project_id: string;
  user_id: string;
  role: string;
  added_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface OrgUserSummary {
  id: string;
  username: string;
  display_name: string;
  email?: string;
  role: string;
  status: string;
}

export const apiData = {
  // --- Spaces / Vault VFS Extended ---
  async listFileVersions(
    spaceSlug: string,
    relPath: string,
    options?: ApiRequestOptions,
  ): Promise<FileVersionItem[]> {
    const qs = new URLSearchParams({ path: relPath });
    const res = await requestJSON<{ items?: FileVersionItem[] | null }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/versions?${qs.toString()}`,
      undefined,
      options,
    );
    return unwrapItems(res);
  },

  async listTrashedFiles(
    spaceSlug: string,
    options?: ApiRequestOptions,
  ): Promise<TrashedFileItem[]> {
    const res = await requestJSON<{ items?: TrashedFileItem[] | null }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/trash`,
      undefined,
      options,
    );
    return unwrapItems(res);
  },

  restoreFile(
    spaceSlug: string,
    input: { file_id?: string; path?: string; version_id?: string },
  ): Promise<TrashedFileItem> {
    const payload: Record<string, string> = {};
    if (input.file_id) payload.file_id = input.file_id;
    if (input.path) payload.path = input.path;
    if (input.version_id) payload.version_id = input.version_id;
    return requestJSON(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/restore`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  moveFile(
    spaceSlug: string,
    input: { from_path: string; to_path: string },
  ): Promise<{ from_path?: string; to_path?: string }> {
    return requestJSON(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/move`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  reindexFile(spaceSlug: string, path: string): Promise<{ queued?: boolean; indexed?: boolean }> {
    return apiKb.reindexFile<{ queued?: boolean; indexed?: boolean }>(spaceSlug, { path });
  },

  // --- GitKB & CloudAssets Extended ---
  async listGitSyncRuns(repoId: string): Promise<GitSyncRun[]> {
    const res = await requestJSON<{ items?: GitSyncRun[] | null } | GitSyncRun[]>(
      `/api/v1/git-repos/${encodeURIComponent(repoId)}/sync-runs`,
    );
    return unwrapItems(res);
  },

  readGitBlob(repoId: string, path: string, ref?: string): Promise<GitFileBlob> {
    const qs = new URLSearchParams({ path });
    if (ref?.trim()) qs.set("ref", ref.trim());
    return requestJSON<GitFileBlob>(
      `/api/v1/git-repos/${encodeURIComponent(repoId)}/blob?${qs.toString()}`,
    );
  },

  deleteAssetStore: cloudassetsApi.deleteAssetStore,
  listAssetSyncRuns: cloudassetsApi.listAssetSyncRuns,
  resolveAssetConflict: cloudassetsApi.resolveAssetConflict,

  // --- Tables Extended ---
  updateTable(tableId: string, patch: TableUpdateInput): Promise<TableSummary> {
    return requestJSON<TableSummary>(`/api/v1/tables/${encodeURIComponent(tableId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteTable(tableId: string): Promise<void> {
    return requestJSON<void>(`/api/v1/tables/${encodeURIComponent(tableId)}`, {
      method: "DELETE",
    });
  },

  createTableView(
    tableId: string,
    input: { name: string; kind: TableViewKindExtended; config?: Record<string, unknown> },
  ): Promise<TableView> {
    return requestJSON<TableView>(`/api/v1/tables/${encodeURIComponent(tableId)}/views`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  updateTableView(
    tableId: string,
    viewId: string,
    patch: TableViewUpdateInput,
  ): Promise<TableView> {
    return requestJSON<TableView>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
  },

  deleteTableView(tableId: string, viewId: string): Promise<{ deleted?: string }> {
    return requestJSON<{ deleted?: string }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`,
      { method: "DELETE" },
    );
  },

  async listTablePublicForms(
    tableId: string,
    options?: ApiRequestOptions,
  ): Promise<TablePublicForm[]> {
    const res = await requestJSON<{ items?: TablePublicForm[] | null } | TablePublicForm[]>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/public-forms`,
      undefined,
      options,
    );
    return unwrapItems(res);
  },

  createTablePublicForm(
    tableId: string,
    input: CreateTablePublicFormInput,
  ): Promise<TablePublicForm> {
    return requestJSON<TablePublicForm>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/public-forms`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  updateTablePublicForm(
    tableId: string,
    formId: string,
    input: UpdateTablePublicFormInput,
  ): Promise<TablePublicForm> {
    return requestJSON<TablePublicForm>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/public-forms/${encodeURIComponent(formId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
  },

  deleteTablePublicForm(tableId: string, formId: string): Promise<{ deleted?: string }> {
    return requestJSON<{ deleted?: string }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/public-forms/${encodeURIComponent(formId)}`,
      { method: "DELETE" },
    );
  },

  patchTableRecordCells: tablesApi.patchTableRecordCells,

  getFieldImpact(
    tableId: string,
    fieldId: string,
    options?: ApiRequestOptions,
  ): Promise<TableFieldImpact> {
    return requestJSON<TableFieldImpact>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}/impact`,
      undefined,
      options,
    );
  },

  updateTableField(
    tableId: string,
    fieldId: string,
    input: TableFieldUpdateInput,
  ): Promise<TableField> {
    return requestJSON<TableField>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
  },

  async reorderTableFields(tableId: string, fieldIds: string[]): Promise<TableField[]> {
    const res = await requestJSON<{ items?: TableField[] | null } | TableField[]>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/reorder`,
      {
        method: "POST",
        body: JSON.stringify({ field_ids: fieldIds }),
      },
    );
    return unwrapItems(res);
  },

  previewTableFormula(
    tableId: string,
    input: { expression: string; field_key?: string; sample_limit?: number },
    options?: ApiRequestOptions,
  ): Promise<TableFormulaPreviewResponse> {
    return requestJSON<TableFormulaPreviewResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/preview-formula`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      options,
    );
  },

  deleteTableField(
    tableId: string,
    fieldId: string,
    force = false,
  ): Promise<{ deleted?: boolean }> {
    return tablesApi.deleteTableField(tableId, fieldId, force);
  },

  toggleTableFieldIndex(
    tableId: string,
    fieldId: string,
    enable: boolean,
  ): Promise<{ field_id: string; indexed: boolean; index_name?: string }> {
    return requestJSON(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}/index`,
      {
        method: "POST",
        body: JSON.stringify({ enable }),
      },
    );
  },

  queryTableRecords(
    tableId: string,
    input: TableQueryAdvancedInput = {},
    options?: ApiRequestOptions,
  ): Promise<TableQueryResponse & { next_cursor?: string }> {
    return tablesApi.queryTableRecordsRaw<TableQueryResponse & { next_cursor?: string }>(
      tableId,
      input as Record<string, unknown>,
      options,
    );
  },

  bulkTableRecords(
    tableId: string,
    input: TableBulkRecordsInput,
  ): Promise<TableBulkRecordsResponse> {
    return requestJSON<TableBulkRecordsResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/bulk`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  duplicateTableRecord(tableId: string, recordId: string): Promise<TableRecord> {
    return requestJSON<TableRecord>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/duplicate`,
      { method: "POST" },
    );
  },

  getTableRecord(tableId: string, recordId: string): Promise<TableRecord> {
    return requestJSON<TableRecord>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    );
  },

  async mgetTableRecords(
    tableId: string,
    recordIds: string[],
    options?: ApiRequestOptions,
  ): Promise<TableRecordsMgetResponse> {
    const res = await requestJSON<{ items?: TableRecord[] | null; missing_ids?: string[] }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records:mget`,
      {
        method: "POST",
        body: JSON.stringify({ record_ids: recordIds }),
      },
      options,
    );
    return {
      items: Array.isArray(res?.items) ? res.items : [],
      missing_ids: Array.isArray(res?.missing_ids) ? res.missing_ids : [],
    };
  },

  async searchTableRecords(
    tableId: string,
    input: { query: string; limit?: number; index_only?: boolean },
    options?: ApiRequestOptions,
  ): Promise<TableRecordsSearchResponse> {
    const res = await requestJSON<{ items?: TableRecordSearchHit[] | null; total?: number }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records:search`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      options,
    );
    const items = Array.isArray(res?.items) ? res.items : [];
    return {
      items,
      total: typeof res?.total === "number" ? res.total : items.length,
    };
  },

  fillTableAiColumn(
    tableId: string,
    input: TableAiFillInput,
    options?: ApiRequestOptions,
  ): Promise<TableAiFillResponse> {
    return requestJSON<TableAiFillResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/ai/fill`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      options,
    );
  },

  getTableRecordProvenance(
    tableId: string,
    recordId: string,
    options?: ApiRequestOptions,
  ): Promise<TableRecordProvenanceResponse> {
    return requestJSON<TableRecordProvenanceResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/provenance`,
      undefined,
      options,
    );
  },

  deleteTableRecord(tableId: string, recordId: string): Promise<void> {
    return requestJSON<void>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      { method: "DELETE" },
    );
  },

  async listTableRevisions(
    tableId: string,
    options?: { recordId?: string; limit?: number; signal?: AbortSignal },
  ): Promise<TableRevisionItem[]> {
    const qs = new URLSearchParams();
    if (options?.recordId) qs.set("record_id", options.recordId);
    if (options?.limit) qs.set("limit", String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await requestJSON<{ items?: TableRevisionItem[] | null } | TableRevisionItem[]>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/revisions${suffix}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return unwrapItems(res);
  },

  getTableCsvExportUrl(tableId: string): string {
    return `/api/v1/tables/${encodeURIComponent(tableId)}/export/csv`;
  },

  importTableCsv(tableId: string, csv: string): Promise<TableCsvImportResponse> {
    return requestJSON<TableCsvImportResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/import/csv`,
      {
        method: "POST",
        body: JSON.stringify({ csv }),
      },
    );
  },

  previewTableImport(
    tableId: string,
    input: FormData | { csv?: string; file?: File; sheet_name?: string },
  ): Promise<TableImportPreviewResponse> {
    const url = `/api/v1/tables/${encodeURIComponent(tableId)}/import/preview`;
    if (input instanceof FormData) {
      return requestJSON<TableImportPreviewResponse>(url, {
        method: "POST",
        body: input,
      });
    }
    if (input.file) {
      const form = new FormData();
      form.append("file", input.file);
      if (input.sheet_name) form.append("sheet_name", input.sheet_name);
      return requestJSON<TableImportPreviewResponse>(url, {
        method: "POST",
        body: form,
      });
    }
    return requestJSON<TableImportPreviewResponse>(url, {
      method: "POST",
      body: JSON.stringify({
        csv: input.csv ?? "",
        ...(input.sheet_name ? { sheet_name: input.sheet_name } : {}),
      }),
    });
  },

  commitTableImport(
    tableId: string,
    payload: FormData | TableImportCommitInput,
  ): Promise<TableImportCommitResponse> {
    const url = `/api/v1/tables/${encodeURIComponent(tableId)}/import/commit`;
    if (payload instanceof FormData) {
      return requestJSON<TableImportCommitResponse>(url, {
        method: "POST",
        body: payload,
      });
    }
    if (payload.file) {
      const form = new FormData();
      form.append("file", payload.file);
      if (payload.sheet_name) form.append("sheet_name", payload.sheet_name);
      if (payload.column_mapping) {
        form.append("column_mapping", JSON.stringify(payload.column_mapping));
      }
      if (payload.upsert_key_field) form.append("upsert_key_field", payload.upsert_key_field);
      if (payload.skip_invalid_rows !== undefined) {
        form.append("skip_invalid_rows", String(payload.skip_invalid_rows));
      }
      if (payload.stage_only !== undefined) {
        form.append("stage_only", String(payload.stage_only));
      }
      return requestJSON<TableImportCommitResponse>(url, {
        method: "POST",
        body: form,
      });
    }
    return requestJSON<TableImportCommitResponse>(url, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  aiExtractToTable(tableId: string, input: TableAiExtractInput): Promise<TableAiExtractResponse> {
    return requestJSON<TableAiExtractResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/ai-extract`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  searchLinkCandidates(
    tableId: string,
    fieldId: string,
    q?: string,
    options?: ApiRequestOptions,
  ): Promise<TableLinkCandidatesResponse> {
    const qs = new URLSearchParams({ field_id: fieldId });
    if (q?.trim()) qs.set("q", q.trim());
    return requestJSON<TableLinkCandidatesResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/link-candidates?${qs.toString()}`,
      undefined,
      options,
    );
  },

  aggregateTable(
    tableId: string,
    params: { group_by: string; metric?: string; metric_field?: string },
  ): Promise<TableAggregateResponse> {
    const qs = new URLSearchParams({ group_by: params.group_by });
    if (params.metric) qs.set("metric", params.metric);
    if (params.metric_field) qs.set("metric_field", params.metric_field);
    return requestJSON<TableAggregateResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/aggregate?${qs.toString()}`,
    );
  },

  aggregateTableAdvanced(
    tableId: string,
    input: TableAggregateAdvancedInput,
    options?: ApiRequestOptions,
  ): Promise<TableAggregateAdvancedResponse> {
    return requestJSON<TableAggregateAdvancedResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/aggregate`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      options,
    );
  },

  async listTableBatches(
    tableId: string,
    options?: ApiRequestOptions,
  ): Promise<BatchProposeResponse[]> {
    const res = await requestJSON<
      { items?: BatchProposeResponse[] | null } | BatchProposeResponse[]
    >(`/api/v1/tables/${encodeURIComponent(tableId)}/batches`, undefined, options);
    return unwrapItems(res);
  },

  discardTableBatch(tableId: string, batchId: string): Promise<{ deleted?: string }> {
    return requestJSON<{ deleted?: string }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/${encodeURIComponent(batchId)}`,
      { method: "DELETE" },
    );
  },

  // --- Projects Extended ---
  deleteProject(projectId: string): Promise<void> {
    return projectsApi.deleteProject(projectId);
  },

  listProjectMembers(projectId: string): Promise<ProjectMemberItem[]> {
    return projectsApi.listProjectMembers(projectId) as Promise<ProjectMemberItem[]>;
  },

  addProjectMember(
    projectId: string,
    input: { user_id: string; role: string },
  ): Promise<ProjectMemberItem> {
    return projectsApi.upsertProjectMember(projectId, input) as Promise<ProjectMemberItem>;
  },

  removeProjectMember(projectId: string, userId: string): Promise<void> {
    return projectsApi.removeProjectMember(projectId, userId);
  },

  listOrgUsers(): Promise<OrgUserSummary[]> {
    return apiOps.listUsers() as Promise<OrgUserSummary[]>;
  },

  async listSpaceMentionableUsers(
    spaceSlug: string,
    params?: { q?: string; limit?: number },
    options?: ApiRequestOptions,
  ): Promise<OrgUserSummary[]> {
    const qs = new URLSearchParams();
    if (params?.q?.trim()) qs.set("q", params.q.trim());
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await requestJSON<{ items?: OrgUserSummary[] | null } | OrgUserSummary[]>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/mentionable-users${suffix}`,
      undefined,
      options,
    );
    return unwrapItems(res);
  },

  // --- Meetings Extended ---
  getMeetingAudioUrl(id: string): string {
    return meetingsApi.getMeetingAudioUrl(id);
  },

  getMeetingExportUrl(id: string, format: "md" | "srt" | "vtt"): string {
    return meetingsApi.getMeetingExportUrl(id, format);
  },

  getMeetingASRStatus(): Promise<MeetingASRStatus> {
    return meetingsApi.getMeetingASRStatus();
  },

  updateMeeting(id: string, patch: UpdateMeetingRequest): Promise<MeetingItem> {
    return meetingsApi.updateMeeting(id, patch);
  },

  deleteMeeting(id: string): Promise<{ deleted: string }> {
    return meetingsApi.deleteMeeting(id);
  },

  uploadMeetingAudio(id: string, formData: FormData): Promise<MeetingItem> {
    return meetingsApi.uploadMeetingAudio(id, formData);
  },

  retryMeetingTranscribe(id: string, opts?: RetryMeetingTranscribeRequest): Promise<MeetingItem> {
    return meetingsApi.retryMeetingTranscribe(id, opts);
  },

  getMeetingSpeakers(id: string): Promise<MeetingSpeakerStat[]> {
    return meetingsApi.getMeetingSpeakers(id);
  },

  renameMeetingSpeaker(id: string, input: RenameMeetingSpeakerRequest): Promise<MeetingItem> {
    return meetingsApi.renameMeetingSpeaker(id, input);
  },

  updateMeetingSegment(
    id: string,
    segId: string,
    input: UpdateMeetingSegmentRequest,
  ): Promise<MeetingItem> {
    return meetingsApi.updateMeetingSegment(id, segId, input);
  },

  enhanceMeeting(id: string, opts?: EnhanceMeetingOptions): Promise<MeetingItem> {
    return meetingsApi.enhanceMeeting(id, opts);
  },

  listMeetingAttachments(id: string): Promise<MeetingAttachment[]> {
    return meetingsApi.listMeetingAttachments(id);
  },

  uploadMeetingAttachment(
    id: string,
    formData: FormData,
  ): Promise<{ attachment: MeetingAttachment; meeting?: MeetingItem }> {
    return meetingsApi.uploadMeetingAttachment(id, formData);
  },

  deleteMeetingAttachment(id: string, attId: string): Promise<{ deleted: string }> {
    return meetingsApi.deleteMeetingAttachment(id, attId);
  },

  runMeetingRecipe(input: {
    recipe_id: string;
    meeting_ids: string[];
  }): Promise<MeetingRecipeRunResult> {
    return requestJSON<MeetingRecipeRunResult>("/api/v1/meetings/recipes/run", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  createMeetingActionItem(
    meetingId: string,
    input: CreateMeetingActionItemRequest,
  ): Promise<MeetingItem> {
    return meetingsApi.createMeetingActionItem(meetingId, input);
  },

  updateMeetingActionItem(
    meetingId: string,
    itemId: string,
    input: {
      status?: string;
      title?: string;
      owner?: string;
      due_date?: string;
      priority?: string;
    },
  ): Promise<MeetingItem> {
    return meetingsApi.updateMeetingActionItem(meetingId, itemId, input);
  },

  deleteMeetingActionItem(meetingId: string, itemId: string): Promise<MeetingItem> {
    return meetingsApi.deleteMeetingActionItem(meetingId, itemId);
  },

  pushMeetingActionItem(
    meetingId: string,
    itemId: string,
    input: PushMeetingActionItemRequest,
  ): Promise<PushMeetingActionItemResponse> {
    return meetingsApi.pushMeetingActionItem(meetingId, itemId, input);
  },

  // --- Collab Extended ---
  deleteBacklink(spaceSlug: string, backlinkId: string): Promise<{ deleted?: boolean }> {
    return requestJSON<{ deleted?: boolean }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/backlinks/${encodeURIComponent(backlinkId)}`,
      { method: "DELETE" },
    );
  },

  updateComment(commentId: string, body: string): Promise<CommentItem> {
    return projectsApi.patchComment(commentId, { body });
  },

  deleteComment(commentId: string): Promise<void> {
    return requestJSON<void>(`/api/v1/comments/${encodeURIComponent(commentId)}`, {
      method: "DELETE",
    });
  },
};

export type CellSourceWithTitle = CellSource & {
  source_title?: string;
};

export function sanitizeCellSourceForServer(src: CellSourceWithTitle): CellSourceWithTitle {
  const out: CellSourceWithTitle = {};
  const uri = src.uri ?? src.source_uri;
  if (uri && uri.trim()) out.uri = uri.trim();
  if (src.file_id && src.file_id.trim()) out.file_id = src.file_id.trim();
  if (typeof src.page === "number" && Number.isFinite(src.page) && src.page > 0) {
    out.page = Math.trunc(src.page);
  }
  if (Array.isArray(src.bbox) && src.bbox.length > 0) {
    out.bbox = src.bbox.filter((n) => typeof n === "number" && Number.isFinite(n));
  }
  if (typeof src.confidence === "number" && Number.isFinite(src.confidence)) {
    out.confidence = src.confidence;
  }
  const anchor = src.anchor ?? src.snippet ?? src.excerpt;
  if (anchor && anchor.trim()) out.anchor = anchor.trim();
  const title = src.source_title ?? src.title;
  if (title && title.trim()) out.source_title = title.trim();
  return out;
}

export function sanitizeBatchOperationForServer(op: BatchOperation): BatchOperation {
  const out: BatchOperation = { data: op.data };
  if (op.record_id && op.record_id.trim()) out.record_id = op.record_id.trim();
  if (
    typeof op.expected_data_version === "number" &&
    Number.isFinite(op.expected_data_version) &&
    op.expected_data_version > 0
  ) {
    out.expected_data_version = op.expected_data_version;
  }
  if (op.cell_sources) {
    const cleanedSources: Record<string, CellSource> = {};
    for (const [k, v] of Object.entries(op.cell_sources)) {
      if (!v) continue;
      const cleaned = sanitizeCellSourceForServer(v);
      if (Object.keys(cleaned).length > 0) cleanedSources[k] = cleaned;
    }
    if (Object.keys(cleanedSources).length > 0) out.cell_sources = cleanedSources;
  }
  return out;
}
