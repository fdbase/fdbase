import type { FieldType, RecordId, TableId, TableRecordView } from './tablesApiTypes';

export interface AttachmentItem {
  file_id?: string | null;
  name: string;
  url: string;
  mime_type?: string | null;
  size?: number | null;
}

export interface LocationValue {
  address?: string | null;
  lat?: number | null;
  lng?: number | null;
}

export type ButtonActionType = 'workflow' | 'webhook' | 'open_url' | 'ai_fill';
export type RatingIconKind = 'star' | 'heart' | 'flame';
export type BarcodeFormatKind = 'qr' | 'code128' | 'ean13';
export type AiOutputFormatKind = 'text' | 'json' | 'select';

export interface FormViewConfig {
  title?: string;
  description?: string;
  visible_field_keys?: string[];
  required_field_keys?: string[];
  submit_label?: string;
  success_message?: string;
  allow_public_submit?: boolean;
  [extraKey: string]: unknown;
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

export type AggregateMode = 'grouped' | 'wordcloud' | 'scatter';

export interface AggregateScatterPoint {
  x: number;
  y: number;
  label?: string | null;
}

export interface AggregateWordFrequency {
  word: string;
  count: number;
}

export interface TableAggregateRequest {
  filters?: AggregateFilter[];
  group_by?: AggregateGroupBy | null;
  metrics?: AggregateMetric[];
  sort?: AggregateSort | null;
  limit?: number | null;
  mode?: AggregateMode | null;
  x_field?: string | null;
  y_field?: string | null;
  label_field?: string | null;
  text_field?: string | null;
}

export interface TableAggregateRow {
  group: unknown;
  metrics: Record<string, unknown>;
}

export interface TableAggregateResponse {
  table_id: TableId;
  rows: TableAggregateRow[];
  total_groups: number;
  scatter_points?: AggregateScatterPoint[] | null;
  word_frequencies?: AggregateWordFrequency[] | null;
}

export type DashboardWidgetType =
  | 'kpi'
  | 'bar'
  | 'horizontal_bar'
  | 'line'
  | 'area'
  | 'pie'
  | 'donut'
  | 'funnel'
  | 'scatter'
  | 'combo'
  | 'wordcloud'
  | 'progress'
  | 'text'
  | 'view_embed';

export interface DashboardWidgetConfig {
  id: string;
  type: DashboardWidgetType;
  title: string;
  span?: 1 | 2;
  group_by_field?: string;
  time_bucket?: AggregateTimeBucket | null;
  metric_field?: string;
  metric_op?: AggregateMetricOp;
  secondary_metric_field?: string;
  secondary_metric_op?: AggregateMetricOp;
  x_field?: string;
  y_field?: string;
  label_field?: string;
  text_field?: string;
  target_value?: number;
  note_content?: string;
  embed_view_id?: string;
}

export interface DashboardViewConfig {
  widgets: DashboardWidgetConfig[];
}

export interface TriggerTableButtonRequest {
  params?: Record<string, unknown> | null;
}

export interface TriggerTableButtonResponse {
  ok: boolean;
  action_type: string;
  resolved_url?: string | null;
  run_id?: string | null;
  status_code?: number | null;
  record?: TableRecordView | null;
  message?: string | null;
}

export interface AiFillRecordResponse {
  record: TableRecordView;
  field_key: string;
  value: unknown;
}

export interface BatchAiFillRequest {
  record_ids: RecordId[];
}

export interface BatchAiFillFailure {
  record_id: RecordId;
  error: string;
}

export interface BatchAiFillResponse {
  field_key: string;
  updated: TableRecordView[];
  failed: BatchAiFillFailure[];
}

export interface PublicFormFieldView {
  key: string;
  name: string;
  field_type: FieldType;
  required: boolean;
  options_json: Record<string, unknown>;
}

export interface PublicFormViewResponse {
  table_name: string;
  view_id: string;
  form_config: FormViewConfig;
  fields: PublicFormFieldView[];
}

export interface PublicFormSubmitRequest {
  data: Record<string, unknown>;
  view_id?: string | null;
  passcode?: string | null;
}

export interface PublicFormSubmitResponse {
  record_id: RecordId;
  row_seq?: number | null;
  success_message: string;
}
