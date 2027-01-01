import type {
  DashboardWidgetConfig,
  DashboardWidgetType,
  TableAggregateResponse,
  TableFieldView,
} from '../../api/types';
import {
  isComputedField,
  isNumericStrongField,
  resolveStrongFieldType,
  safeDisplayUnknown,
} from '../../hooks/tables/tableContract';

export const DASHBOARD_WIDGET_CATALOG: Array<{
  type: DashboardWidgetType;
  label: string;
}> = [
  { type: 'kpi', label: '指标卡 (KPI)' },
  { type: 'bar', label: '柱状图' },
  { type: 'horizontal_bar', label: '条形图' },
  { type: 'line', label: '折线图' },
  { type: 'area', label: '面积图' },
  { type: 'pie', label: '饼图' },
  { type: 'donut', label: '环形图' },
  { type: 'funnel', label: '漏斗图' },
  { type: 'scatter', label: '散点图' },
  { type: 'combo', label: '组合图 (柱+折线)' },
  { type: 'wordcloud', label: '词云图' },
  { type: 'progress', label: '目标进度' },
  { type: 'text', label: '文本说明' },
  { type: 'view_embed', label: '嵌入视图' },
];

export const SERIES_COLOR_TOKENS = [
  'var(--accent-fill)',
  'var(--avatar-blue)',
  'var(--avatar-teal)',
  'var(--avatar-purple)',
  'var(--avatar-orange)',
  'var(--avatar-green)',
  'var(--avatar-pink)',
  'var(--secondary)',
];

export interface SeriesPoint {
  label: string;
  value: number;
  secondary?: number;
  count: number;
}

export function extractNum(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function toSeries(
  data: TableAggregateResponse | null,
  hasMetric: boolean,
  hasSecondary: boolean,
): SeriesPoint[] {
  if (!data) return [];
  return data.rows.map((row) => {
    const label =
      row.group === null || row.group === undefined || row.group === ''
        ? '（空）'
        : safeDisplayUnknown(row.group);
    const count = extractNum(row.metrics.count);
    const value = hasMetric ? extractNum(row.metrics.metric_val) : count;
    const secondary = hasSecondary ? extractNum(row.metrics.secondary_val) : undefined;
    return { label, value, secondary, count };
  });
}

export function buildStarterWidgets(fields: readonly TableFieldView[]): DashboardWidgetConfig[] {
  const groupable = fields.filter((f) => !isComputedField(f));
  const numeric = fields.filter((f) => !isComputedField(f) && isNumericStrongField(f));
  const preferredGroup =
    groupable.find((f) => {
      const s = resolveStrongFieldType(f);
      return s === 'select' || s === 'stage';
    }) ?? groupable[0];
  const preferredNum = numeric[0];

  return [
    {
      id: 'w-kpi-total',
      type: 'kpi',
      title: preferredNum ? `${preferredNum.name}汇总` : '总记录数',
      span: 1,
      group_by_field: preferredGroup?.key,
      metric_field: preferredNum?.key,
      metric_op: preferredNum ? 'sum' : 'count',
    },
    {
      id: 'w-progress',
      type: 'progress',
      title: '阶段目标达成率',
      span: 1,
      group_by_field: preferredGroup?.key,
      metric_field: preferredNum?.key,
      metric_op: preferredNum ? 'sum' : 'count',
      target_value: 100,
    },
    {
      id: 'w-bar',
      type: 'bar',
      title: preferredGroup ? `按「${preferredGroup.name}」分布` : '分组柱状图',
      span: 1,
      group_by_field: preferredGroup?.key,
      metric_field: preferredNum?.key,
      metric_op: preferredNum ? 'sum' : 'count',
    },
    {
      id: 'w-donut',
      type: 'donut',
      title: preferredGroup ? `「${preferredGroup.name}」占比` : '分类环形图',
      span: 1,
      group_by_field: preferredGroup?.key,
      metric_op: 'count',
    },
  ];
}
