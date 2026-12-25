/**
 * Pure aggregation, KPI calculation, and slice-export helpers for `TablesDashboardView`.
 *
 * Strictly free of `@/` path aliases and `#hex` color literals so `node --test` can import directly.
 */

import type { TableAggregateBucket, TableColumnSummary } from "../../lib/api-data.ts";
import {
  computeLocalColumnSummary,
  getRecordFieldValue,
  type DashboardMetricFn,
  type DashboardViewConfig,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  extractNumericValue,
  formatCellValue,
  isFormulaField,
  isNumericFieldType,
  isSingleSelectField,
  resolveSelectChoice,
} from "./table-format.ts";

export interface DashboardBucketPoint {
  rawKey: string;
  label: string;
  count: number;
  value: number;
  sharePct: number;
}

export interface DashboardKpiItem {
  id: string;
  label: string;
  value: number;
  suffix?: string;
  prefix?: string;
  decimals?: number;
  sublabel?: string;
}

export interface ResolvedDashboardConfig {
  groupField: TableField | null;
  metric: DashboardMetricFn;
  metricField: TableField | null;
}

export function resolveDashboardConfig(
  fields: ReadonlyArray<TableField>,
  config: DashboardViewConfig = {},
): ResolvedDashboardConfig {
  const groupable = fields.filter(
    (f) => !isFormulaField(f) && f.type !== "auto_number" && f.type !== "attachment",
  );
  const numericFields = fields.filter(
    (f) => isNumericFieldType(f) || f.type === "formula" || f.type === "rollup",
  );

  const groupField =
    (config.group_by ? groupable.find((f) => f.field_key === config.group_by) : undefined) ??
    groupable.find((f) => isSingleSelectField(f)) ??
    groupable[0] ??
    null;

  const metric: DashboardMetricFn = config.metric ?? "count";
  const metricField =
    metric === "count"
      ? null
      : ((config.metric_field
          ? numericFields.find((f) => f.field_key === config.metric_field)
          : undefined) ??
        numericFields[0] ??
        null);

  return { groupField, metric, metricField };
}

/**
 * Normalizes server `TableAggregateBucket[]` (or computes a local fallback from visible rows)
 * into sorted, chart-ready `DashboardBucketPoint[]`.
 */
export function buildDashboardBuckets(params: {
  serverBuckets?: ReadonlyArray<TableAggregateBucket> | null;
  records: ReadonlyArray<TableRecord>;
  groupField: TableField | null;
  metric: DashboardMetricFn;
  metricField: TableField | null;
  locale: string;
}): DashboardBucketPoint[] {
  const { serverBuckets, records, groupField, metric, metricField, locale } = params;
  const ungrouped = locale.startsWith("zh") ? "未分组" : "Ungrouped";

  const formatKeyLabel = (rawKey: string): string => {
    if (!rawKey) return ungrouped;
    if (groupField && isSingleSelectField(groupField)) {
      return resolveSelectChoice(groupField, rawKey, locale)?.displayLabel ?? rawKey;
    }
    return rawKey;
  };

  let rawPoints: Array<{ rawKey: string; label: string; count: number; value: number }> = [];

  if (serverBuckets && serverBuckets.length > 0) {
    rawPoints = serverBuckets.map((b) => {
      const val =
        metric === "count"
          ? b.count
          : metric === "sum"
            ? (b.sum ?? b.value ?? b.count)
            : metric === "avg"
              ? (b.avg ?? b.value ?? 0)
              : metric === "min"
                ? (b.min ?? b.value ?? 0)
                : (b.max ?? b.value ?? 0);
      return {
        rawKey: b.key ?? "",
        label: formatKeyLabel(b.key ?? ""),
        count: b.count,
        value: Number.isFinite(val) ? val : 0,
      };
    });
  } else if (groupField) {
    const groups = new Map<
      string,
      { count: number; sum: number; numCount: number; min: number; max: number }
    >();
    for (const rec of records) {
      const rawGroup = getRecordFieldValue(rec, groupField);
      let key = "";
      if (rawGroup !== null && rawGroup !== undefined && String(rawGroup).trim() !== "") {
        key = isSingleSelectField(groupField)
          ? (resolveSelectChoice(groupField, rawGroup, locale)?.value ?? String(rawGroup))
          : formatCellValue(groupField, rawGroup, rec, locale);
      }
      let acc = groups.get(key);
      if (!acc) {
        acc = {
          count: 0,
          sum: 0,
          numCount: 0,
          min: Number.POSITIVE_INFINITY,
          max: Number.NEGATIVE_INFINITY,
        };
        groups.set(key, acc);
      }
      acc.count += 1;
      if (metricField) {
        const n = extractNumericValue(getRecordFieldValue(rec, metricField));
        if (n !== null) {
          acc.sum += n;
          acc.numCount += 1;
          if (n < acc.min) acc.min = n;
          if (n > acc.max) acc.max = n;
        }
      }
    }

    rawPoints = Array.from(groups.entries()).map(([rawKey, acc]) => {
      let value = acc.count;
      if (metric === "sum") value = acc.sum;
      else if (metric === "avg") value = acc.numCount > 0 ? acc.sum / acc.numCount : 0;
      else if (metric === "min") value = acc.numCount > 0 ? acc.min : 0;
      else if (metric === "max") value = acc.numCount > 0 ? acc.max : 0;
      return {
        rawKey,
        label: formatKeyLabel(rawKey),
        count: acc.count,
        value,
      };
    });
  }

  rawPoints.sort((a, b) => b.value - a.value || b.count - a.count);
  const totalVal = rawPoints.reduce((acc, item) => acc + Math.max(0, item.value), 0);

  return rawPoints.map((item) => ({
    ...item,
    sharePct: totalVal > 0 ? Number(((Math.max(0, item.value) / totalVal) * 100).toFixed(1)) : 0,
  }));
}

const DASHBOARD_KPI_COPY = {
  zh: {
    totalRecords: "总记录数",
    avg: "均值",
    sum: "合计",
    filled: (pct: string) => `已填 ${pct}%`,
  },
  en: {
    totalRecords: "Total Records",
    avg: "Avg",
    sum: "Sum",
    filled: (pct: string) => `${pct}% filled`,
  },
} as const;

/**
 * Builds up to 4 cross-column KPI summary cards from server `column_summaries` or local rows.
 */
export function buildDashboardKpiCards(params: {
  fields: ReadonlyArray<TableField>;
  records: ReadonlyArray<TableRecord>;
  totalRecords: number;
  columnSummaries?: Readonly<Record<string, TableColumnSummary>>;
  locale: string;
}): DashboardKpiItem[] {
  const { fields, records, totalRecords, columnSummaries, locale } = params;
  const copy = locale.startsWith("zh") ? DASHBOARD_KPI_COPY.zh : DASHBOARD_KPI_COPY.en;

  const items: DashboardKpiItem[] = [
    {
      id: "kpi-total",
      label: copy.totalRecords,
      value: totalRecords,
      decimals: 0,
    },
  ];

  const numericCandidates = fields.filter((f) => isNumericFieldType(f)).slice(0, 3);

  for (const field of numericCandidates) {
    const summary = columnSummaries?.[field.field_key] ?? computeLocalColumnSummary(field, records);
    const isPct = field.type === "percent";
    const metricVal = isPct ? (summary.avg ?? 0) : (summary.sum ?? 0);
    const displayVal =
      isPct && metricVal > -1 && metricVal < 1 && metricVal !== 0 ? metricVal * 100 : metricVal;
    items.push({
      id: `kpi-${field.field_key}`,
      label: isPct ? `${field.name} (${copy.avg})` : `${field.name} (${copy.sum})`,
      value: Number.isFinite(displayVal) ? displayVal : 0,
      suffix: isPct ? "%" : undefined,
      decimals: isPct ? 1 : 2,
      sublabel: copy.filled(summary.percent_filled.toFixed(0)),
    });
  }

  return items;
}

/**
 * Serializes dashboard aggregate buckets to RFC 4180 CSV for one-click slice export.
 */
export function serializeDashboardBucketsToCsv(
  groupName: string,
  metricLabel: string,
  buckets: ReadonlyArray<DashboardBucketPoint>,
): string {
  const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = [[esc(groupName), "Count", esc(metricLabel), "Share %"].join(",")];
  for (const b of buckets) {
    lines.push([esc(b.label), String(b.count), String(b.value), `${b.sharePct}%`].join(","));
  }
  return `\ufeff${lines.join("\r\n")}`;
}
