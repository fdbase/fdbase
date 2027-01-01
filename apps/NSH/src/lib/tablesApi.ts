/**
 * Structured Tables API client methods (`/api/v1/tables/*`) extracted from `api.ts`.
 */
import {
  extractSelectOptions,
  normalizeSavedView,
  optionItemsToColorMap,
  serializeSavedViewForServer,
} from "../views/tables/tableContract";
import type {
  RecordMarkdownProjection,
  TableField,
  TableFieldType,
  TableObsidianExportResponse,
  TableRecord,
  TableSavedView,
  TableSchema,
} from "./types";

type JsonRequester = <T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; headers?: Record<string, string>; rawBody?: BodyInit },
) => Promise<T>;

type TextRequester = (
  method: string,
  path: string,
  opts?: { signal?: AbortSignal; accept?: string; headers?: Record<string, string> },
) => Promise<string>;

interface ServerTableSummary {
  id: string;
  space_id: string;
  slug?: string;
  name: string;
  description?: string | null;
  views?: unknown[];
  views_json?: unknown;
  record_count?: number;
  field_count?: number;
  updated_at: string;
}

interface ServerTableField {
  id: string;
  key: string;
  name: string;
  field_type: string;
  required?: boolean;
  options_json?: Record<string, unknown>;
  position?: number;
  width_px?: number;
}

interface ServerTableDetail {
  table: ServerTableSummary;
  fields: ServerTableField[];
}

interface ServerTableRecord {
  id: string;
  table_id: string;
  data?: Record<string, unknown>;
  cells?: Record<string, unknown>;
  body_markdown?: string;
  version?: number;
  created_at?: string;
  updated_at: string;
}

function toServerFieldType(raw: string): Exclude<TableFieldType, "relation"> {
  switch (raw) {
    case "number":
    case "boolean":
    case "date":
    case "select":
    case "multi_select":
    case "url":
    case "email":
      return raw;
    case "date_range":
      return "date";
    case "checkbox":
      return "boolean";
    case "person":
    case "member":
    case "relation":
    case "rollup":
    case "formula":
      return "text";
    default:
      return "text";
  }
}

export function mapFieldType(raw: string, optionsJson?: Record<string, unknown>): TableFieldType {
  if (
    raw === "relation" ||
    optionsJson?.semantic_type === "relation" ||
    optionsJson?.kind === "relation"
  ) {
    return "relation";
  }
  return toServerFieldType(raw);
}

function mapSemanticFieldType(
  raw: string,
  optionsJson?: Record<string, unknown>,
): TableField["semantic_type"] {
  const sem = optionsJson?.semantic_type ?? optionsJson?.kind;
  if (
    sem === "date_range" ||
    sem === "member" ||
    sem === "rollup" ||
    sem === "formula" ||
    sem === "relation"
  ) {
    return sem;
  }
  if (
    raw === "date_range" ||
    raw === "member" ||
    raw === "rollup" ||
    raw === "formula" ||
    raw === "relation"
  ) {
    return raw;
  }
  return undefined;
}

function mapServerField(f: ServerTableField): TableField {
  const optionItems = extractSelectOptions(f.options_json);
  const options = optionItems.length > 0 ? optionItems.map((o) => o.label) : undefined;
  const optionColors = optionItems.length > 0 ? optionItemsToColorMap(optionItems) : undefined;
  const relationTarget =
    typeof f.options_json?.target_table_id === "string" && f.options_json.target_table_id.trim()
      ? f.options_json.target_table_id.trim()
      : typeof f.options_json?.relation_target === "string" && f.options_json.relation_target.trim()
        ? f.options_json.relation_target.trim()
        : null;
  const semanticType = mapSemanticFieldType(f.field_type, f.options_json);
  return {
    id: f.id,
    key: f.key,
    name: f.name,
    type: mapFieldType(f.field_type, f.options_json),
    ...(semanticType ? { semantic_type: semanticType } : {}),
    width: f.width_px || 150,
    ...(typeof f.position === "number" ? { position: f.position } : {}),
    required: f.required,
    options,
    ...(optionColors ? { option_colors: optionColors } : {}),
    ...(f.options_json ? { options_json: f.options_json } : {}),
    relation_target: relationTarget,
  };
}

function mapServerSavedViews(summary: ServerTableSummary): TableSavedView[] | undefined {
  const source = Array.isArray(summary.views_json)
    ? summary.views_json
    : Array.isArray(summary.views)
      ? summary.views
      : null;
  if (!source) return undefined;
  const out = source
    .map((raw, idx) => normalizeSavedView(raw, idx))
    .filter((v): v is NonNullable<typeof v> => Boolean(v));
  return out as unknown as TableSavedView[];
}

function mapTableSummary(summary: ServerTableSummary): TableSchema {
  return {
    id: summary.id,
    space_id: summary.space_id,
    slug: summary.slug,
    name: summary.name,
    description: summary.description ?? null,
    fields: [],
    views: mapServerSavedViews(summary),
    record_count: summary.record_count,
    field_count: summary.field_count,
    updated_at: summary.updated_at,
  };
}

function mapTableDetail(detail: ServerTableDetail): TableSchema {
  const sortedFields = [...(detail.fields ?? [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(mapServerField);
  return {
    id: detail.table.id,
    space_id: detail.table.space_id,
    slug: detail.table.slug,
    name: detail.table.name,
    description: detail.table.description ?? null,
    fields: sortedFields,
    views: mapServerSavedViews(detail.table),
    record_count: detail.table.record_count,
    field_count: detail.table.field_count,
    updated_at: detail.table.updated_at,
  };
}

function mapTableRecord(rec: ServerTableRecord): TableRecord {
  const raw = (rec.data ?? rec.cells ?? {}) as TableRecord["cells"];
  return {
    id: rec.id,
    table_id: rec.table_id,
    cells: raw,
    body_markdown: rec.body_markdown ?? "",
    ...(typeof rec.version === "number" ? { version: rec.version } : {}),
    created_at: rec.created_at,
    updated_at: rec.updated_at,
  };
}

export function createTablesApi(request: JsonRequester, requestText: TextRequester) {
  return {
    /** Lists table summaries for a space without N+1 detail fan-out. Call `getTable(id)` when opening a table. */
    listTables: async (spaceId: string): Promise<{ tables: TableSchema[] }> => {
      const raw = await request<ServerTableSummary[] | { tables: ServerTableSummary[] }>(
        "GET",
        `/api/v1/tables?space_id=${encodeURIComponent(spaceId)}`,
      );
      const list = Array.isArray(raw) ? raw : raw.tables ?? [];
      return { tables: list.map(mapTableSummary) };
    },

    getTable: (tableId: string) =>
      request<ServerTableDetail>("GET", `/api/v1/tables/${encodeURIComponent(tableId)}`).then(
        mapTableDetail,
      ),

    createTable: (
      spaceId: string,
      body: {
        name: string;
        description?: string;
        fields?: {
          key: string;
          name: string;
          field_type: TableFieldType | "checkbox" | "person";
          options_json?: Record<string, unknown>;
        }[];
      },
    ) =>
      request<ServerTableDetail>("POST", "/api/v1/tables", {
        space_id: spaceId,
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.fields
          ? {
              fields: body.fields.map((f) => ({
                ...f,
                field_type: toServerFieldType(f.field_type),
                ...(f.field_type === "relation"
                  ? {
                      options_json: {
                        ...(f.options_json ?? {}),
                        semantic_type: "relation",
                      },
                    }
                  : {}),
              })),
            }
          : {}),
      }).then(mapTableDetail),

    updateTable: (tableId: string, body: { name?: string; description?: string }) =>
      request<ServerTableSummary>("PATCH", `/api/v1/tables/${encodeURIComponent(tableId)}`, body),

    saveTableViews: async (
      tableId: string,
      views: unknown[],
    ): Promise<{ table_id: string; views: unknown[] }> => {
      const serializedViews = views.map(serializeSavedViewForServer);
      const raw = await request<{ table_id?: string; views?: unknown[] } | unknown[]>(
        "PATCH",
        `/api/v1/tables/${encodeURIComponent(tableId)}/views`,
        { views: serializedViews },
      );
      if (Array.isArray(raw)) {
        return { table_id: tableId, views: raw };
      }
      return {
        table_id: raw?.table_id ?? tableId,
        views: Array.isArray(raw?.views) ? raw.views : serializedViews,
      };
    },

    deleteTable: (tableId: string) =>
      request<void>("DELETE", `/api/v1/tables/${encodeURIComponent(tableId)}`),

    createTableField: (
      tableId: string,
      body: {
        key: string;
        name: string;
        field_type: TableFieldType | "checkbox" | "person";
        required?: boolean;
        options_json?: Record<string, unknown>;
        position?: number;
        width_px?: number;
      },
    ) =>
      request<ServerTableField>(
        "POST",
        `/api/v1/tables/${encodeURIComponent(tableId)}/fields`,
        {
          ...body,
          field_type: toServerFieldType(body.field_type),
          ...(body.field_type === "relation"
            ? {
                options_json: {
                  ...(body.options_json ?? {}),
                  semantic_type: "relation",
                },
              }
            : {}),
        },
      ).then(mapServerField),

    updateTableField: (
      tableId: string,
      fieldId: string,
      body: {
        name?: string;
        field_type?: TableFieldType | "checkbox" | "person";
        required?: boolean;
        options_json?: Record<string, unknown>;
        position?: number;
        width_px?: number;
      },
    ) =>
      request<ServerTableField>(
        "PATCH",
        `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
        {
          ...body,
          ...(body.field_type !== undefined
            ? { field_type: toServerFieldType(body.field_type) }
            : {}),
          ...(body.field_type === "relation"
            ? {
                options_json: {
                  ...(body.options_json ?? {}),
                  semantic_type: "relation",
                },
              }
            : {}),
        },
      ).then(mapServerField),

    deleteTableField: (tableId: string, fieldId: string) =>
      request<void>(
        "DELETE",
        `/api/v1/tables/${encodeURIComponent(tableId)}/fields/${encodeURIComponent(fieldId)}`,
      ),

    listTableRecords: async (
      tableId: string,
      params?: {
        q?: string;
        filter_field?: string;
        filter_value?: string;
        filter_group?: unknown;
        sorts?: Array<{ field: string; dir: "asc" | "desc" }>;
        view_id?: string;
        sort_field?: string;
        sort_dir?: "asc" | "desc";
        limit?: number;
        offset?: number;
      },
    ): Promise<{ records: TableRecord[]; total: number; truncated?: boolean }> => {
      const qs = new URLSearchParams();
      if (params?.q) qs.set("q", params.q);
      if (params?.filter_field) qs.set("filter_field", params.filter_field);
      if (params?.filter_value) qs.set("filter_value", params.filter_value);
      if (params?.filter_group) qs.set("filter_group", JSON.stringify(params.filter_group));
      if (params?.sorts && params.sorts.length > 0) qs.set("sorts", JSON.stringify(params.sorts));
      if (params?.view_id) qs.set("view_id", params.view_id);
      if (params?.sort_field) qs.set("sort_field", params.sort_field);
      if (params?.sort_dir) qs.set("sort_dir", params.sort_dir);
      if (typeof params?.limit === "number") qs.set("limit", String(params.limit));
      if (typeof params?.offset === "number") qs.set("offset", String(params.offset));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = await request<{ records?: ServerTableRecord[]; total?: number; truncated?: boolean }>(
        "GET",
        `/api/v1/tables/${encodeURIComponent(tableId)}/records${suffix}`,
      );
      const records = (res.records ?? []).map(mapTableRecord);
      return {
        records,
        total: typeof res.total === "number" ? res.total : records.length,
        ...(typeof res.truncated === "boolean" ? { truncated: res.truncated } : {}),
      };
    },

    createTableRecord: (
      tableId: string,
      body: { cells?: TableRecord["cells"]; data?: Record<string, unknown>; body_markdown?: string },
    ) =>
      request<ServerTableRecord>("POST", `/api/v1/tables/${encodeURIComponent(tableId)}/records`, {
        data: body.data ?? body.cells ?? {},
        ...(body.body_markdown !== undefined ? { body_markdown: body.body_markdown } : {}),
      }).then(mapTableRecord),

    updateTableRecord: (
      tableId: string,
      recordId: string,
      body: {
        cells?: TableRecord["cells"];
        data?: Record<string, unknown>;
        body_markdown?: string;
        expected_version?: number;
      },
    ) =>
      request<ServerTableRecord>(
        "PATCH",
        `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
        {
          data: body.data ?? body.cells ?? {},
          ...(body.body_markdown !== undefined ? { body_markdown: body.body_markdown } : {}),
          ...(typeof body.expected_version === "number"
            ? { expected_version: body.expected_version }
            : {}),
        },
      ).then(mapTableRecord),

    deleteTableRecord: (tableId: string, recordId: string) =>
      request<void>(
        "DELETE",
        `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      ),

    bulkImportTableRecords: (tableId: string, records: Record<string, unknown>[]) =>
      request<{ inserted: number }>(
        "POST",
        `/api/v1/tables/${encodeURIComponent(tableId)}/records/import`,
        { records },
      ),

    exportTableCsv: (tableId: string, signal?: AbortSignal) =>
      requestText("GET", `/api/v1/tables/${encodeURIComponent(tableId)}/export.csv`, {
        signal,
        headers: { Accept: "text/csv" },
      }),

    /** Lossless Obsidian Markdown + YAML Frontmatter export bundle for an entire table (OpenAPI). */
    exportTableObsidian: (tableId: string, signal?: AbortSignal) =>
      request<TableObsidianExportResponse>(
        "GET",
        `/api/v1/tables/${encodeURIComponent(tableId)}/export/obsidian`,
        undefined,
        { signal },
      ),

    /** Lossless Obsidian Markdown + YAML Frontmatter projection for a single table record (OpenAPI). */
    exportRecordMarkdown: (tableId: string, recordId: string, signal?: AbortSignal) =>
      request<RecordMarkdownProjection>(
        "GET",
        `/api/v1/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}/markdown`,
        undefined,
        { signal },
      ),
  };
}
