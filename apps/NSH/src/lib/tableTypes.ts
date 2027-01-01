/**
 * tableTypes.ts — Structured multi-dimensional tables DTOs & view models.
 * Re-exported from `./types.ts` so all existing imports remain unchanged.
 */
import type { WidgetAppearance, WidgetPrimitiveSpec, WidgetSize } from "./types";

export type TableViewMode = "grid" | "kanban" | "gallery" | "calendar" | "dashboard";

export type TableFieldType =
  | "text"
  | "number"
  | "boolean"
  | "date"
  | "select"
  | "multi_select"
  | "url"
  | "email"
  | "relation";

export type TableSemanticFieldType = "date_range" | "member" | "rollup" | "formula";

export interface TableDateRangeValue {
  start: string;
  end?: string;
  reminder_at?: string;
}

export interface TableRelationRef {
  id: string;
  label?: string;
}

export interface TableMemberRef {
  id: string;
  name?: string;
}

export type TableCellValue =
  | string
  | number
  | boolean
  | string[]
  | TableRelationRef[]
  | TableDateRangeValue
  | TableMemberRef
  | TableMemberRef[]
  | Record<string, unknown>
  | null;

export interface TableField {
  id?: string;
  key: string;
  name: string;
  type: TableFieldType;
  semantic_type?: TableFieldType | TableSemanticFieldType;
  width?: number;
  position?: number;
  options?: string[];
  option_colors?: Record<string, string>;
  options_json?: Record<string, unknown>;
  required?: boolean;
  relation_target?: string | null;
}

export interface TableSavedView {
  id: string;
  name: string;
  viewMode: TableViewMode;
  filterField: string;
  filterValue: string;
  searchQuery?: string;
  sortKey?: string | null;
  sortDirection?: "ascending" | "descending" | null;
}

export interface TableSchema {
  id: string;
  space_id: string;
  name: string;
  slug?: string;
  description?: string | null;
  fields: TableField[];
  default_view?: TableViewMode;
  views?: TableSavedView[];
  record_count?: number;
  field_count?: number;
  updated_at: string;
}

export interface TableRecord {
  id: string;
  table_id: string;
  title?: string;
  /** Runtime values may also hold structured W20 objects (`TableDateRangeValue`, `TableRelationRef[]`) via `TableCellValue`. */
  cells: Record<string, string | number | boolean | string[] | null>;
  body_markdown?: string;
  version?: number;
  updated_at: string;
  created_at?: string;
}

export interface RecordMarkdownProjection {
  record_id: string;
  filename: string;
  source_uri: string;
  markdown: string;
}

export interface TableObsidianExportResponse {
  table_id: string;
  table_slug: string;
  table_name: string;
  files: RecordMarkdownProjection[];
}

export interface TableAggregateGroupBy {
  field: string;
  time_bucket?: "day" | "week" | "month" | null;
}

export interface TableAggregateFilter {
  field: string;
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains";
  value: unknown;
}

export interface TableAggregateRequest {
  filters?: TableAggregateFilter[];
  group_by?: TableAggregateGroupBy | null;
  metrics: {
    op: "count" | "sum" | "avg" | "min" | "max";
    field?: string | null;
    alias: string;
  }[];
  sort?: {
    by: string;
    dir?: "asc" | "desc";
  } | null;
  limit?: number;
}

export interface TableAggregateResponse {
  table_id: string;
  rows: { group: unknown; metrics: Record<string, unknown> }[];
  total_groups: number;
}

export interface CanvasWidgetSourceItem {
  source_id: string;
  category: "builtin" | "table" | "plugin";
  title: string;
  description?: string;
  icon?: string;
  default_size: WidgetSize;
  supported_sizes: WidgetSize[];
  default_appearance?: WidgetAppearance;
  default_config?: Record<string, unknown>;
  table_id?: string;
  plugin_id?: string;
  widget_type?: string;
  enabled?: boolean;
  uri?: string;
  create_command?: string;
  open_route?: string;
  fields?: TableField[];
}

export interface CanvasSourcesResponse {
  builtins: CanvasWidgetSourceItem[];
  plugins: CanvasWidgetSourceItem[];
  tables: CanvasWidgetSourceItem[];
}

export type ResolvedWidgetStatus = "ok" | "locked" | "unavailable" | "error";

export interface ResolvedWidgetData {
  widget_id: string;
  status: ResolvedWidgetStatus;
  title: string;
  icon?: string;
  spec?: WidgetPrimitiveSpec | null;
  reason?: string;
  error?: string;
  uri?: string;
}

export interface CanvasResolveResponse {
  canvas_id: string;
  revision: number;
  widgets: ResolvedWidgetData[];
}
