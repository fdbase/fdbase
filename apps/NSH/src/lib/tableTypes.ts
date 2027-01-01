/**
 * tableTypes.ts — Structured multi-dimensional tables DTOs & view models.
 * Re-exported from `./types.ts` so all existing imports remain unchanged.
 */
import type { WidgetAppearance, WidgetPrimitiveSpec, WidgetSize } from "./types";

export type TableViewMode =
  | "grid"
  | "kanban"
  | "gallery"
  | "calendar"
  | "gantt"
  | "form"
  | "dashboard";

export type TableViewKind = TableViewMode;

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

export type TableSemanticFieldType =
  | "date_range"
  | "member"
  | "rollup"
  | "formula"
  | "currency"
  | "progress"
  | "rating"
  | "phone"
  | "barcode"
  | "location"
  | "attachment"
  | "stage"
  | "group"
  | "bi_relation"
  | "lookup"
  | "created_time"
  | "updated_time"
  | "created_by"
  | "updated_by"
  | "auto_number"
  | "button"
  | "ai_field";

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

export interface TableLocationValue {
  address: string;
  lat?: number | null;
  lng?: number | null;
  name?: string | null;
}

export interface TableAttachmentItem {
  file_id?: string | null;
  name: string;
  url: string;
  mime_type?: string | null;
  size?: number | null;
}

export interface TableGroupRef {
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
  | TableLocationValue
  | TableAttachmentItem[]
  | TableGroupRef
  | TableGroupRef[]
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

export interface TableFormConfig {
  title?: string;
  description?: string;
  submit_label?: string;
  success_message?: string;
  allow_public_submit?: boolean;
  visible_field_keys?: string[];
  required_field_keys?: string[];
}

export type TableDashboardBiWidgetType =
  | "kpi"
  | "bar"
  | "horizontal_bar"
  | "line"
  | "area"
  | "pie"
  | "donut"
  | "funnel"
  | "scatter"
  | "combo"
  | "wordcloud"
  | "progress"
  | "text"
  | "view_embed";

export interface TableDashboardBiWidgetConfig {
  id: string;
  type: TableDashboardBiWidgetType;
  title: string;
  span?: 1 | 2;
  group_by?: string | null;
  time_bucket?: "day" | "week" | "month" | null;
  agg_op?: "count" | "sum" | "avg" | "min" | "max";
  metric_field?: string | null;
  secondary_agg_op?: "count" | "sum" | "avg" | "min" | "max";
  secondary_metric_field?: string | null;
  x_field?: string | null;
  y_field?: string | null;
  label_field?: string | null;
  text_field?: string | null;
  target_value?: number | null;
  note_markdown?: string | null;
  embed_view_id?: string | null;
  embed_view_mode?: TableViewMode | null;
}

export interface TableDashboardConfig {
  widgets: TableDashboardBiWidgetConfig[];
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
  end_date_field?: string | null;
  cover_field?: string | null;
  hierarchy_enabled?: boolean;
  locked?: boolean;
  owner_user_id?: string | null;
  hidden_fields?: string[];
  field_widths?: Record<string, number>;
  form_config?: TableFormConfig | null;
  dashboard_config?: TableDashboardConfig | null;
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
  /** Runtime values may also hold structured objects (`TableDateRangeValue`, `TableRelationRef[]`, `TableAttachmentItem[]`, `TableLocationValue`) via `TableCellValue`. */
  cells: Record<string, string | number | boolean | string[] | null>;
  body_markdown?: string;
  version?: number;
  row_seq?: number | null;
  parent_record_id?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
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

export interface TableAggregateScatterPoint {
  x: number;
  y: number;
  label?: string | null;
}

export interface TableAggregateWordFrequency {
  word: string;
  count: number;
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
  mode?: "grouped" | "wordcloud" | "scatter";
  x_field?: string | null;
  y_field?: string | null;
  label_field?: string | null;
  text_field?: string | null;
}

export interface TableAggregateResponse {
  table_id: string;
  rows: { group: unknown; metrics: Record<string, unknown> }[];
  total_groups: number;
  scatter_points?: TableAggregateScatterPoint[];
  word_frequencies?: TableAggregateWordFrequency[];
}

export interface TriggerTableButtonResponse {
  ok: boolean;
  action_type: string;
  resolved_url?: string | null;
  run_id?: string | null;
  status_code?: number | null;
  record?: TableRecord | null;
  message?: string | null;
}

export interface AiFillRecordResponse {
  record: TableRecord;
  field_key: string;
  value: unknown;
}

export interface BatchAiFillFailure {
  record_id: string;
  error: string;
}

export interface BatchAiFillResponse {
  field_key: string;
  updated: TableRecord[];
  failed: BatchAiFillFailure[];
}

export interface CreatedTableShareLinkResponse {
  share_token: string;
  share_path: string;
  summary?: {
    id: string;
    title: string;
    token_prefix?: string;
  };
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
