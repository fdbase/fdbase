import { useCallback } from "react";

import { ApiError, type ApiRequestOptions } from "@/api";
import { useI18n } from "@/lib/i18n";
import { type ExtraDataKey, translateExtraData } from "@/lib/locales/extra-data";
import type {
  AssetSyncRun,
  BatchOperation,
  BatchProposeResponse,
  CellSource,
  CommentItem,
  GitSyncRun,
  MeetingActionItem,
  MeetingItem,
  TableField,
  TableRecord,
  TableView,
  TableViewKind,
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
}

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
  deleteTable(tableId: string): Promise<void> {
    return requestDataJSON<void>(`/api/v1/tables/${encodeURIComponent(tableId)}`, {
      method: "DELETE",
    });
  },

  createTableView(
    tableId: string,
    input: { name: string; kind: TableViewKind; config?: Record<string, unknown> },
  ): Promise<TableView> {
    return requestDataJSON<TableView>(`/api/v1/tables/${encodeURIComponent(tableId)}/views`, {
      method: "POST",
      body: JSON.stringify(input),
    });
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
    input: {
      name?: string;
      options?: Record<string, unknown>;
      sensitive?: boolean;
    },
  ): Promise<TableField> {
    return requestDataJSON<TableField>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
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
  runMeetingRecipe(input: {
    recipe_id: string;
    meeting_ids: string[];
  }): Promise<MeetingRecipeRunResult> {
    return requestDataJSON<MeetingRecipeRunResult>("/api/v1/meetings/recipes/run", {
      method: "POST",
      body: JSON.stringify(input),
    });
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

export function sanitizeCellSourceForServer(src: CellSource): CellSource {
  const out: CellSource = {};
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
