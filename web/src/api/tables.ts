import { requestJSON, signalInit, unwrapItems, type ApiRequestOptions } from "../lib/http.ts";
import type {
  BatchCommitResponse,
  BatchOperation,
  BatchProposeResponse,
  BatchUndoResponse,
  SampleInstallResponse,
  SampleKitInfo,
  ShadowDiffReport,
  TableDetailResponse,
  TableField,
  TableFieldType,
  TableQueryRequest,
  TableQueryResponse,
  TableRecord,
  TableSummary,
  TakeoverCutoverRequest,
  TakeoverCutoverResponse,
  TakeoverDiscoverRequest,
  TakeoverDiscoverResponse,
  TakeoverReconcileRequest,
} from "../types.ts";

export const tablesApi = {
  async listTables(slug: string, options?: ApiRequestOptions): Promise<TableSummary[]> {
    const data = await requestJSON<{ items?: TableSummary[] } | TableSummary[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/tables`,
      signalInit(options),
    );
    return unwrapItems(data);
  },

  async createTable(
    slug: string,
    input: { slug: string; name: string; description?: string },
  ): Promise<TableSummary> {
    const data = await requestJSON<{ table?: TableSummary } & Partial<TableSummary>>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/tables`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.table ?? data) as TableSummary;
  },

  async getTable(tableId: string, options?: ApiRequestOptions): Promise<TableDetailResponse> {
    const data = await requestJSON<TableDetailResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}`,
      signalInit(options),
    );
    return {
      table: data.table,
      fields: data.fields ?? [],
      views: data.views ?? [],
    };
  },

  async createTableField(
    tableId: string,
    input: {
      field_key: string;
      name: string;
      type: TableFieldType;
      options?: Record<string, unknown>;
      sensitive?: boolean;
    },
  ): Promise<TableField> {
    const data = await requestJSON<{ field?: TableField } & Partial<TableField>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return (data.field ?? data) as TableField;
  },

  deleteTableField(
    tableId: string,
    fieldId: string,
    force = false,
  ): Promise<{ deleted?: boolean }> {
    const qs = force ? "?force=true" : "";
    return requestJSON<{ deleted?: boolean }>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}${qs}`,
      { method: "DELETE" },
    );
  },

  queryTableRecordsRaw<T = TableQueryResponse>(
    tableId: string,
    payload: Record<string, unknown>,
    options?: ApiRequestOptions,
  ): Promise<T> {
    return requestJSON<T>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/query`,
      {
        method: "POST",
        body: JSON.stringify(payload),
        ...signalInit(options),
      },
      options,
    );
  },

  async queryTableRecords(
    tableId: string,
    input: TableQueryRequest = {},
    options?: ApiRequestOptions,
  ): Promise<TableQueryResponse> {
    const data = await this.queryTableRecordsRaw<TableQueryResponse>(
      tableId,
      {
        limit: input.limit ?? 100,
        offset: input.offset ?? 0,
        ...(input.filter ? { filter: input.filter } : {}),
        ...(input.sort && input.sort.length > 0 ? { sort: input.sort } : {}),
      },
      options,
    );
    return {
      items: data.items ?? [],
      total: data.total ?? data.items?.length ?? 0,
      fields: data.fields,
    };
  },

  async createTableRecord(
    tableId: string,
    dataPayload: Record<string, unknown>,
  ): Promise<TableRecord> {
    const data = await requestJSON<{ record?: TableRecord } & Partial<TableRecord>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records`,
      {
        method: "POST",
        body: JSON.stringify({ data: dataPayload }),
      },
    );
    return (data.record ?? data) as TableRecord;
  },

  async updateTableRecord(
    tableId: string,
    recordId: string,
    dataPayload: Record<string, unknown>,
    expectedVersion?: number,
  ): Promise<TableRecord> {
    const data = await requestJSON<{ record?: TableRecord } & Partial<TableRecord>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          data: dataPayload,
          ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
        }),
      },
    );
    return (data.record ?? data) as TableRecord;
  },

  async patchTableRecordCells(
    tableId: string,
    recordId: string,
    input: {
      cells: Record<string, unknown>;
      expected_data_version?: number;
      base_field_hash?: string;
      base_field_hashes?: Record<string, string>;
      batch_id?: string;
      skip_recalc?: boolean;
    },
  ): Promise<TableRecord> {
    const data = await requestJSON<{ record?: TableRecord } & Partial<TableRecord>>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/cells`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    return (data.record ?? data) as TableRecord;
  },

  proposeTableBatch(
    tableId: string,
    input: { operations: BatchOperation[]; summary?: string },
  ): Promise<BatchProposeResponse> {
    return requestJSON<BatchProposeResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/propose`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  commitTableBatch(
    tableId: string,
    input: { batch_id: string; operations?: BatchOperation[]; summary?: string },
  ): Promise<BatchCommitResponse> {
    return requestJSON<BatchCommitResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/commit`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  undoTableBatch(tableId: string, batchId: string): Promise<BatchUndoResponse> {
    return requestJSON<BatchUndoResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/batches/${encodeURIComponent(batchId)}/undo`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  getTableExportUrl(tableId: string): string {
    return `/api/v1/tables/${encodeURIComponent(tableId)}/export.xlsx`;
  },

  async listSamples(): Promise<SampleKitInfo[]> {
    const data = await requestJSON<{ items?: SampleKitInfo[] } | SampleKitInfo[]>(
      "/api/v1/samples",
    );
    return unwrapItems(data);
  },

  installSampleKit(slug: string, kit: string): Promise<SampleInstallResponse> {
    return requestJSON<SampleInstallResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/samples/${encodeURIComponent(kit)}/install`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
  },

  discoverTableTakeover(
    input: TakeoverDiscoverRequest,
    options?: ApiRequestOptions,
  ): Promise<TakeoverDiscoverResponse> {
    return requestJSON<TakeoverDiscoverResponse>(
      "/api/v1/tables/takeover/discover",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...signalInit(options),
      },
      options,
    );
  },

  reconcileTableTakeover(
    tableId: string,
    input: TakeoverReconcileRequest = {},
    options?: ApiRequestOptions,
  ): Promise<ShadowDiffReport> {
    return requestJSON<ShadowDiffReport>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/takeover/reconcile`,
      {
        method: "POST",
        body: JSON.stringify(input),
        ...signalInit(options),
      },
      options,
    );
  },

  cutoverTableTakeover(
    tableId: string,
    input: TakeoverCutoverRequest = {},
    options?: ApiRequestOptions,
  ): Promise<TakeoverCutoverResponse> {
    return requestJSON<TakeoverCutoverResponse>(
      `/api/v1/tables/${encodeURIComponent(tableId)}/takeover/cutover`,
      {
        method: "POST",
        body: JSON.stringify(input),
        ...signalInit(options),
      },
      options,
    );
  },
};
