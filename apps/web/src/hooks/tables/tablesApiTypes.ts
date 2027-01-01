import type {
  FieldId,
  OrgId,
  RecordId,
  SpaceId,
  TableId,
  UserId,
} from '../../api/types';

export type FieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'select'
  | 'multi_select'
  | 'url'
  | 'email';

export type StrongFieldType =
  | FieldType
  | 'date_range'
  | 'member'
  | 'relation'
  | 'rollup'
  | 'formula';

export interface SelectOptionItem {
  label: string;
  color?: string | null;
}

export interface DateRangeValue {
  start: string;
  end?: string | null;
  reminder_at?: string | null;
}

export type TableViewKind =
  | 'grid'
  | 'kanban'
  | 'calendar'
  | 'gallery'
  | 'dashboard';

export type TableFilterLogicOp = 'and' | 'or';

export type TableFilterOperator =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'not_contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_empty'
  | 'is_not_empty'
  | 'in';

export interface TableFilterCondition {
  field: string;
  op: TableFilterOperator;
  value?: unknown;
}

export interface TableFilterGroup {
  op: TableFilterLogicOp;
  conditions: Array<TableFilterCondition | TableFilterGroup>;
}

export interface TableSortRule {
  field: string;
  dir?: 'asc' | 'desc';
}

export interface TableGroupByConfig {
  field: string;
  collapsed_groups?: string[];
}

export interface TableViewConfig {
  id: string;
  name: string;
  kind: TableViewKind;
  group_by_field?: string | null;
  group_by?: TableGroupByConfig | string | null;
  date_field?: string | null;
  cover_field?: string | null;
  sort_field?: string | null;
  sort_dir?: string | null;
  sorts?: TableSortRule[] | null;
  filter_field?: string | null;
  filter_value?: string | null;
  filter_group?: TableFilterGroup | null;
  [extraKey: string]: unknown;
}

export interface TableSummary {
  id: TableId;
  org_id: OrgId;
  space_id: SpaceId;
  slug: string;
  name: string;
  description: string;
  icon: string;
  record_count: number;
  field_count: number;
  views?: TableViewConfig[];
  views_json?: unknown;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface TableFieldView {
  id: FieldId;
  table_id: TableId;
  org_id: OrgId;
  space_id: SpaceId;
  key: string;
  name: string;
  field_type: FieldType;
  required: boolean;
  options_json: Record<string, unknown>;
  position: number;
  width_px: number;
  created_at: string;
}

export interface TableDetail {
  table: TableSummary;
  fields: TableFieldView[];
}

export interface CreateFieldRequest {
  name: string;
  key?: string | null;
  field_type: FieldType;
  required?: boolean | null;
  options_json?: Record<string, unknown> | null;
  position?: number | null;
  width_px?: number | null;
}

export interface UpdateFieldRequest {
  name?: string | null;
  field_type?: FieldType | null;
  required?: boolean | null;
  options_json?: Record<string, unknown> | null;
  position?: number | null;
  width_px?: number | null;
}

export interface CreateTableRequest {
  space_id: SpaceId;
  name: string;
  description?: string | null;
  icon?: string | null;
  fields?: CreateFieldRequest[] | null;
  views?: TableViewConfig[];
}

export interface UpdateTableRequest {
  name?: string | null;
  description?: string | null;
  icon?: string | null;
  views?: TableViewConfig[];
}

export interface UpdateTableViewsRequest {
  views: unknown[];
}

export interface UpdateTableViewsResponse {
  table_id: TableId;
  views: unknown[];
}

export interface TableRecordView {
  id: RecordId;
  table_id: TableId;
  space_id: SpaceId;
  data: Record<string, unknown>;
  body_markdown?: string;
  version?: number;
  created_by?: UserId | null;
  updated_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateRecordRequest {
  data: Record<string, unknown>;
  body_markdown?: string;
}

export interface UpdateRecordRequest {
  data: Record<string, unknown>;
  body_markdown?: string;
  expected_version?: number;
}

export interface RecordMarkdownProjection {
  record_id: RecordId;
  filename: string;
  source_uri: string;
  markdown: string;
}

export interface TableObsidianExportResponse {
  table_id: TableId;
  table_slug: string;
  table_name: string;
  files: RecordMarkdownProjection[];
}

export interface QueryRecordsParams {
  q?: string | null;
  filter_field?: string | null;
  filter_value?: string | null;
  filter_group?: TableFilterGroup | string | null;
  sorts?: TableSortRule[] | string | null;
  view_id?: string | null;
  sort_field?: string | null;
  sort_dir?: 'asc' | 'desc' | null;
  limit?: number | null;
  offset?: number | null;
}

export interface QueryRecordsResponse {
  records: TableRecordView[];
  total: number;
  truncated?: boolean;
}

export interface BulkImportRecordsRequest {
  records: Record<string, unknown>[];
}

export interface BulkImportRecordsResponse {
  inserted: number;
}

export type AggregateFilterOp =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains';

export interface AggregateFilter {
  field: string;
  op: AggregateFilterOp;
  value: unknown;
}

export type AggregateTimeBucket = 'day' | 'week' | 'month';

export interface AggregateGroupBy {
  field: string;
  time_bucket?: AggregateTimeBucket | null;
}

export type AggregateMetricOp = 'count' | 'sum' | 'avg' | 'min' | 'max';

export interface AggregateMetric {
  alias: string;
  op: AggregateMetricOp;
  field?: string | null;
}

export type AggregateSortDir = 'asc' | 'desc';

export interface AggregateSort {
  by: string;
  dir?: AggregateSortDir | null;
}

export interface TableAggregateRequest {
  filters?: AggregateFilter[];
  group_by?: AggregateGroupBy | null;
  metrics: AggregateMetric[];
  sort?: AggregateSort | null;
  limit?: number | null;
}

export interface TableAggregateRow {
  group: unknown;
  metrics: Record<string, unknown>;
}

export interface TableAggregateResponse {
  table_id: TableId;
  rows: TableAggregateRow[];
  total_groups: number;
}
