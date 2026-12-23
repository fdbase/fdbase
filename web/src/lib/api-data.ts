import { useCallback } from "react";

import { ApiError, type ApiRequestOptions } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import { type ExtraDataKey, translateExtraData } from "@/lib/locales/extra-data";
import type {
  AssetSyncRun,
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

function extractErrorMessage(
  status: number,
  rawText: string,
): { message: string; detail?: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { message: `HTTP ${status}` };
  try {
    const parsed = JSON.parse(trimmed) as {
      detail?: string;
      title?: string;
      message?: string;
      error?: string;
      errors?: Array<{ message?: string; location?: string }>;
    };
    const firstErr = parsed.errors?.[0]?.message;
    const detail = parsed.detail || firstErr || parsed.message || parsed.error;
    const message = detail || parsed.title || `HTTP ${status}`;
    return { message, detail };
  } catch {
    return { message: trimmed };
  }
}

async function requestDataJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body && typeof init.body === "string"
        ? { "Content-Type": "application/json" }
        : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const { message, detail } = extractErrorMessage(res.status, text);
    throw new ApiError(res.status, message, detail);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text.trim()) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

function unwrapItems<T>(payload: { items?: T[] | null } | T[] | null | undefined): T[] {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.items)) return payload.items;
  return [];
}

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

export type AssetConflictResolution = "keep_local" | "keep_remote" | "keep_both";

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

export type TableViewKindExtended = TableViewKind | "gallery";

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
    const res = await requestDataJSON<{ items?: FileVersionItem[] | null }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/versions?${qs.toString()}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return unwrapItems(res);
  },

  async listTrashedFiles(
    spaceSlug: string,
    options?: ApiRequestOptions,
  ): Promise<TrashedFileItem[]> {
    const res = await requestDataJSON<{ items?: TrashedFileItem[] | null }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/trash`,
      options?.signal ? { signal: options.signal } : undefined,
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
    return requestDataJSON(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/restore`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  moveFile(
    spaceSlug: string,
    input: { from_path: string; to_path: string },
  ): Promise<{ from_path?: string; to_path?: string }> {
    return requestDataJSON(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/move`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  reindexFile(spaceSlug: string, path: string): Promise<{ queued?: boolean; indexed?: boolean }> {
    return requestDataJSON(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/reindex`, {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },

  // --- GitKB & CloudAssets Extended ---
  async listGitSyncRuns(repoId: string): Promise<GitSyncRun[]> {
    const res = await requestDataJSON<{ items?: GitSyncRun[] | null } | GitSyncRun[]>(
      `/api/v1/git-repos/${encodeURIComponent(repoId)}/sync-runs`,
    );
    return unwrapItems(res);
  },

  readGitBlob(repoId: string, path: string, ref?: string): Promise<GitFileBlob> {
    const qs = new URLSearchParams({ path });
    if (ref?.trim()) qs.set("ref", ref.trim());
    return requestDataJSON<GitFileBlob>(
      `/api/v1/git-repos/${encodeURIComponent(repoId)}/blob?${qs.toString()}`,
    );
  },

  deleteAssetStore(storeId: string): Promise<void> {
    return requestDataJSON<void>(`/api/v1/asset-stores/${encodeURIComponent(storeId)}`, {
      method: "DELETE",
    });
  },

  async listAssetSyncRuns(storeId: string): Promise<AssetSyncRun[]> {
    const res = await requestDataJSON<{ items?: AssetSyncRun[] | null } | AssetSyncRun[]>(
      `/api/v1/asset-stores/${encodeURIComponent(storeId)}/sync-runs`,
    );
    return unwrapItems(res);
  },

  resolveAssetConflict(
    spaceSlug: string,
    fileId: string,
    resolution: AssetConflictResolution,
  ): Promise<Record<string, unknown>> {
    return requestDataJSON(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/asset-conflicts/${encodeURIComponent(fileId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ resolution }),
      },
    );
  },

  // --- Tables Extended ---
  updateTable(tableId: string, patch: TableUpdateInput): Promise<TableSummary> {
    return requestDataJSON<TableSummary>(`/api/v1/tables/${encodeURIComponent(tableId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteTable(tableId: string): Promise<void> {
    return requestDataJSON<void>(`/api/v1/tables/${encodeURIComponent(tableId)}`, {
      method: "DELETE",
    });
  },

  createTableView(
    tableId: string,
    input: { name: string; kind: TableViewKindExtended; config?: Record<string, unknown> },
  ): Promise<TableView> {
    return requestDataJSON<TableView>(`/api/v1/tables/${encodeURIComponent(tableId)}/views`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  updateTableView(
    tableId: string,
    viewId: string,
    patch: TableViewUpdateInput,
  ): Promise<TableView> {
    return requestDataJSON<TableView>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
  },

  deleteTableView(tableId: string, viewId: string): Promise<{ deleted?: string }> {
    return requestDataJSON<{ deleted?: string }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`,
      { method: "DELETE" },
    );
  },

  getFieldImpact(
    tableId: string,
    fieldId: string,
    options?: ApiRequestOptions,
  ): Promise<TableFieldImpact> {
    return requestDataJSON<TableFieldImpact>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}/impact`,
      options?.signal ? { signal: options.signal } : undefined,
    );
  },

  updateTableField(
    tableId: string,
    fieldId: string,
    input: TableFieldUpdateInput,
  ): Promise<TableField> {
    return requestDataJSON<TableField>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
  },

  async reorderTableFields(tableId: string, fieldIds: string[]): Promise<TableField[]> {
    const res = await requestDataJSON<{ items?: TableField[] | null } | TableField[]>(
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
    return requestDataJSON<TableFormulaPreviewResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/preview-formula`,
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
  },

  deleteTableField(
    tableId: string,
    fieldId: string,
    force = false,
  ): Promise<{ deleted?: boolean }> {
    const qs = force ? "?force=true" : "";
    return requestDataJSON<{ deleted?: boolean }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}${qs}`,
      { method: "DELETE" },
    );
  },

  toggleTableFieldIndex(
    tableId: string,
    fieldId: string,
    enable: boolean,
  ): Promise<{ field_id: string; indexed: boolean; index_name?: string }> {
    return requestDataJSON(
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
    return requestDataJSON<TableQueryResponse & { next_cursor?: string }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/query`,
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
  },

  bulkTableRecords(
    tableId: string,
    input: TableBulkRecordsInput,
  ): Promise<TableBulkRecordsResponse> {
    return requestDataJSON<TableBulkRecordsResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/bulk`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  duplicateTableRecord(tableId: string, recordId: string): Promise<TableRecord> {
    return requestDataJSON<TableRecord>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/duplicate`,
      { method: "POST" },
    );
  },

  getTableRecord(tableId: string, recordId: string): Promise<TableRecord> {
    return requestDataJSON<TableRecord>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    );
  },

  deleteTableRecord(tableId: string, recordId: string): Promise<void> {
    return requestDataJSON<void>(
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
    const res = await requestDataJSON<{ items?: TableRevisionItem[] | null } | TableRevisionItem[]>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/revisions${suffix}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return unwrapItems(res);
  },

  getTableCsvExportUrl(tableId: string): string {
    return `/api/v1/tables/${encodeURIComponent(tableId)}/export/csv`;
  },

  importTableCsv(tableId: string, csv: string): Promise<TableCsvImportResponse> {
    return requestDataJSON<TableCsvImportResponse>(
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
      return requestDataJSON<TableImportPreviewResponse>(url, {
        method: "POST",
        body: input,
      });
    }
    if (input.file) {
      const form = new FormData();
      form.append("file", input.file);
      if (input.sheet_name) form.append("sheet_name", input.sheet_name);
      return requestDataJSON<TableImportPreviewResponse>(url, {
        method: "POST",
        body: form,
      });
    }
    return requestDataJSON<TableImportPreviewResponse>(url, {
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
      return requestDataJSON<TableImportCommitResponse>(url, {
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
      return requestDataJSON<TableImportCommitResponse>(url, {
        method: "POST",
        body: form,
      });
    }
    return requestDataJSON<TableImportCommitResponse>(url, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  aiExtractToTable(tableId: string, input: TableAiExtractInput): Promise<TableAiExtractResponse> {
    return requestDataJSON<TableAiExtractResponse>(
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
    return requestDataJSON<TableLinkCandidatesResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/link-candidates?${qs.toString()}`,
      options?.signal ? { signal: options.signal } : undefined,
    );
  },

  aggregateTable(
    tableId: string,
    params: { group_by: string; metric?: string; metric_field?: string },
  ): Promise<TableAggregateResponse> {
    const qs = new URLSearchParams({ group_by: params.group_by });
    if (params.metric) qs.set("metric", params.metric);
    if (params.metric_field) qs.set("metric_field", params.metric_field);
    return requestDataJSON<TableAggregateResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/aggregate?${qs.toString()}`,
    );
  },

  aggregateTableAdvanced(
    tableId: string,
    input: TableAggregateAdvancedInput,
    options?: ApiRequestOptions,
  ): Promise<TableAggregateAdvancedResponse> {
    return requestDataJSON<TableAggregateAdvancedResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/aggregate`,
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
  },

  async listTableBatches(
    tableId: string,
    options?: ApiRequestOptions,
  ): Promise<BatchProposeResponse[]> {
    const res = await requestDataJSON<
      { items?: BatchProposeResponse[] | null } | BatchProposeResponse[]
    >(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches`,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return unwrapItems(res);
  },

  discardTableBatch(tableId: string, batchId: string): Promise<{ deleted?: string }> {
    return requestDataJSON<{ deleted?: string }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/${encodeURIComponent(batchId)}`,
      { method: "DELETE" },
    );
  },

  // --- Projects Extended ---
  deleteProject(projectId: string): Promise<void> {
    return requestDataJSON<void>(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
    });
  },

  async listProjectMembers(projectId: string): Promise<ProjectMemberItem[]> {
    const res = await requestDataJSON<{ items?: ProjectMemberItem[] | null }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
    );
    return unwrapItems(res);
  },

  addProjectMember(
    projectId: string,
    input: { user_id: string; role: string },
  ): Promise<ProjectMemberItem> {
    return requestDataJSON<ProjectMemberItem>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  removeProjectMember(projectId: string, userId: string): Promise<void> {
    return requestDataJSON<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  },

  async listOrgUsers(): Promise<OrgUserSummary[]> {
    const res = await requestDataJSON<{ items?: OrgUserSummary[] | null }>("/api/v1/users");
    return unwrapItems(res);
  },

  // --- Meetings Extended ---
  getMeetingAudioUrl(id: string): string {
    return `/api/v1/meetings/${encodeURIComponent(id)}/audio`;
  },

  getMeetingExportUrl(id: string, format: "md" | "srt" | "vtt"): string {
    return `/api/v1/meetings/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`;
  },

  getMeetingASRStatus(): Promise<MeetingASRStatus> {
    return requestDataJSON<MeetingASRStatus>("/api/v1/meetings/asr/status");
  },

  updateMeeting(id: string, patch: UpdateMeetingRequest): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteMeeting(id: string): Promise<{ deleted: string }> {
    return requestDataJSON<{ deleted: string }>(`/api/v1/meetings/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  uploadMeetingAudio(id: string, formData: FormData): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(`/api/v1/meetings/${encodeURIComponent(id)}/audio`, {
      method: "POST",
      body: formData,
    });
  },

  retryMeetingTranscribe(id: string, opts?: RetryMeetingTranscribeRequest): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(`/api/v1/meetings/${encodeURIComponent(id)}/transcribe`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    });
  },

  async getMeetingSpeakers(id: string): Promise<MeetingSpeakerStat[]> {
    const res = await requestDataJSON<
      { items?: MeetingSpeakerStat[] | null } | MeetingSpeakerStat[]
    >(`/api/v1/meetings/${encodeURIComponent(id)}/speakers`);
    return unwrapItems(res);
  },

  renameMeetingSpeaker(id: string, input: RenameMeetingSpeakerRequest): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(
      `/api/v1/meetings/${encodeURIComponent(id)}/speakers/rename`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  updateMeetingSegment(
    id: string,
    segId: string,
    input: UpdateMeetingSegmentRequest,
  ): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(
      `/api/v1/meetings/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
  },

  enhanceMeeting(id: string, opts?: EnhanceMeetingOptions): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(`/api/v1/meetings/${encodeURIComponent(id)}/enhance`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    });
  },

  async listMeetingAttachments(id: string): Promise<MeetingAttachment[]> {
    const res = await requestDataJSON<{ items?: MeetingAttachment[] | null } | MeetingAttachment[]>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments`,
    );
    return unwrapItems(res);
  },

  uploadMeetingAttachment(
    id: string,
    formData: FormData,
  ): Promise<{ attachment: MeetingAttachment; meeting?: MeetingItem }> {
    return requestDataJSON<{ attachment: MeetingAttachment; meeting?: MeetingItem }>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments`,
      {
        method: "POST",
        body: formData,
      },
    );
  },

  deleteMeetingAttachment(id: string, attId: string): Promise<{ deleted: string }> {
    return requestDataJSON<{ deleted: string }>(
      `/api/v1/meetings/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attId)}`,
      { method: "DELETE" },
    );
  },

  runMeetingRecipe(input: {
    recipe_id: string;
    meeting_ids: string[];
  }): Promise<MeetingRecipeRunResult> {
    return requestDataJSON<MeetingRecipeRunResult>("/api/v1/meetings/recipes/run", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  createMeetingActionItem(
    meetingId: string,
    input: CreateMeetingActionItemRequest,
  ): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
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
    return requestDataJSON<MeetingItem>(
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
  },

  deleteMeetingActionItem(meetingId: string, itemId: string): Promise<MeetingItem> {
    return requestDataJSON<MeetingItem>(
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}`,
      { method: "DELETE" },
    );
  },

  pushMeetingActionItem(
    meetingId: string,
    itemId: string,
    input: PushMeetingActionItemRequest,
  ): Promise<PushMeetingActionItemResponse> {
    return requestDataJSON<PushMeetingActionItemResponse>(
      `/api/v1/meetings/${encodeURIComponent(meetingId)}/action-items/${encodeURIComponent(itemId)}/push`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  // --- Collab Extended ---
  deleteBacklink(spaceSlug: string, backlinkId: string): Promise<{ deleted?: boolean }> {
    return requestDataJSON<{ deleted?: boolean }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/backlinks/${encodeURIComponent(backlinkId)}`,
      { method: "DELETE" },
    );
  },

  updateComment(commentId: string, body: string): Promise<CommentItem> {
    return requestDataJSON<CommentItem>(`/api/v1/comments/${encodeURIComponent(commentId)}`, {
      method: "PATCH",
      body: JSON.stringify({ body }),
    });
  },

  deleteComment(commentId: string): Promise<void> {
    return requestDataJSON<void>(`/api/v1/comments/${encodeURIComponent(commentId)}`, {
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

export function useDataT() {
  const { locale } = useI18n();
  return useCallback(
    (key: ExtraDataKey, vars?: Record<string, string | number>) =>
      translateExtraData(locale, key, vars),
    [locale],
  );
}
