/**
 * tableDashboardHelpers.ts — Pure Table Dashboard layout, server aggregate DTO mapping,
 * arbitrary JSON `row.group` stringification, and local widget resolution helpers.
 */
import { Storage } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  CanvasLayout,
  CanvasRecord,
  CanvasWidgetItem,
  ResolvedWidgetData,
  TableAggregateRequest,
  TableAggregateResponse,
  TableRecord,
  TableSchema,
  WidgetChartPoint,
} from "../../lib/types";
import {
  type ExtendedFieldMeta,
  formatDateRangeValue,
  parseDateRangeValue,
  resolveExtendedFieldKind,
} from "./tableContract";
import { evaluateFormulaExpression, evaluateRollupValue } from "./tableFormulaEngine";

function isZh(): boolean {
  return resolvedLocale() === "zh-CN";
}

export function dashboardStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.dashboard.v1.${spaceId}.${tableId}`;
}

export function createDefaultTableDashboardLayout(table: TableSchema): CanvasLayout {
  const selectField = table.fields.find((f) => f.type === "select" || f.type === "multi_select");
  const numberField = table.fields.find((f) => f.type === "number");
  const groupField = selectField ?? table.fields.find((f) => f.type === "date" || f.type === "text");

  const widgets: CanvasWidgetItem[] = [
    {
      id: `td-stat-${table.id}`,
      source_id: `table.${table.id}.summary`,
      title: isZh() ? `${table.name} · 概览` : `${table.name} · Summary`,
      icon: "table-2",
      size: "2x1",
      supported_sizes: ["1x1", "2x1", "4x1"],
      x: 0,
      y: 0,
      appearance: { surface: "default" },
      config: { table_id: table.id, mode: "summary" },
    },
    {
      id: `td-chart-${table.id}`,
      source_id: `table.${table.id}`,
      title: groupField
        ? isZh()
          ? `按${groupField.name}分布`
          : `By ${groupField.name}`
        : isZh()
          ? `${table.name} · 分布`
          : `${table.name} · Distribution`,
      icon: "blocks",
      size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      x: 2,
      y: 0,
      appearance: { surface: "default" },
      config: {
        table_id: table.id,
        chart_type: "bar",
        agg_op: numberField ? "sum" : "count",
        metric_field: numberField?.key ?? null,
        group_by: groupField?.key ?? null,
      },
    },
  ];
  return { version: 1, columns: 4, widgets };
}

export function createLocalTableCanvasRecord(spaceId: string, table: TableSchema): CanvasRecord {
  return {
    id: `local-table-view-${table.id}`,
    space_id: spaceId,
    scope_type: "table_view",
    title: isZh() ? `${table.name} 仪表盘` : `${table.name} Dashboard`,
    layout: createDefaultTableDashboardLayout(table),
    revision: 1,
    is_default: true,
    updated_at: new Date().toISOString(),
  };
}

export async function loadLocalTableCanvas(
  spaceId: string,
  tableId: string,
): Promise<CanvasRecord | null> {
  try {
    const raw = await Storage.getItem(dashboardStorageKey(spaceId, tableId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CanvasRecord;
    return parsed && parsed.layout && Array.isArray(parsed.layout.widgets) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveLocalTableCanvas(spaceId: string, tableId: string, canvas: CanvasRecord): void {
  try {
    void Storage.setItem(dashboardStorageKey(spaceId, tableId), JSON.stringify(canvas));
  } catch {
    // ignore storage errors
  }
}

function resolveNumericCellValue(
  table: TableSchema,
  rec: TableRecord,
  fieldKey: string,
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>,
): number | null {
  const field = table.fields.find((f) => f.key === fieldKey);
  const meta = fieldMetaByKey?.[fieldKey];
  if (field && meta) {
    const kind = resolveExtendedFieldKind(field, meta);
    if (kind === "rollup") {
      const evaluated = evaluateRollupValue(rec, meta, relatedRecordsByTable ?? {}, table.fields);
      if (evaluated.numericValue !== null && Number.isFinite(evaluated.numericValue)) {
        return evaluated.numericValue;
      }
    } else if (kind === "formula") {
      const evaluated = evaluateFormulaExpression(meta.formula?.expression ?? "", rec, table.fields);
      if (evaluated.ok && typeof evaluated.value === "number" && Number.isFinite(evaluated.value)) {
        return evaluated.value;
      }
    }
  }
  const raw = rec.cells[fieldKey];
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function computeTableChartPoints(
  table: TableSchema,
  records: TableRecord[],
  config?: Record<string, unknown>,
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>,
): WidgetChartPoint[] {
  if (records.length === 0) return [];
  const groupBy = typeof config?.group_by === "string" && config.group_by ? config.group_by : null;
  const aggOp = (typeof config?.agg_op === "string" ? config.agg_op : "count") as
    | "count"
    | "sum"
    | "avg"
    | "min"
    | "max";
  const numField =
    (typeof config?.metric_field === "string"
      ? table.fields.find((f) => f.key === config.metric_field)
      : null) ?? table.fields.find((f) => f.type === "number");

  const buckets = new Map<string, number[]>();
  const ungroupedLabel = isZh() ? "未分组" : "Other";
  const allLabel = isZh() ? "全部" : "All";

  for (const rec of records) {
    const groupKey = groupBy
      ? stringifyAggregateGroupValue(rec.cells[groupBy], ungroupedLabel)
      : allLabel;
    const list = buckets.get(groupKey) ?? [];
    if (aggOp === "count" || !numField) {
      list.push(1);
    } else {
      const n = resolveNumericCellValue(table, rec, numField.key, fieldMetaByKey, relatedRecordsByTable);
      if (n !== null) list.push(n);
    }
    buckets.set(groupKey, list);
  }

  const points: WidgetChartPoint[] = [];
  for (const [label, vals] of buckets.entries()) {
    let y = 0;
    if (aggOp === "count" || !numField) y = vals.length;
    else if (vals.length > 0) {
      if (aggOp === "sum") y = vals.reduce((a, b) => a + b, 0);
      else if (aggOp === "avg") y = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
      else if (aggOp === "min") y = Math.min(...vals);
      else if (aggOp === "max") y = Math.max(...vals);
    }
    points.push({ x: label, y });
  }
  return points.slice(0, 8);
}

/** Builds a `POST /api/v1/tables/{id}/aggregate` request payload (`group_by: { field, time_bucket? }`). */
export function buildAggregateRequestForWidget(
  table: TableSchema,
  widget: CanvasWidgetItem,
): TableAggregateRequest | null {
  if (
    widget.config?.mode === "summary" ||
    widget.source_id.endsWith(".summary") ||
    widget.source_id === "builtin.workspace_stats" ||
    widget.source_id === "builtin.countdown"
  ) {
    return null;
  }
  const groupBy =
    typeof widget.config?.group_by === "string" && widget.config.group_by.trim()
      ? widget.config.group_by.trim()
      : null;
  const rawBucket = widget.config?.time_bucket;
  const timeBucket =
    rawBucket === "day" || rawBucket === "week" || rawBucket === "month" ? rawBucket : undefined;
  const rawOp = typeof widget.config?.agg_op === "string" ? widget.config.agg_op : "count";
  const op: "count" | "sum" | "avg" | "min" | "max" =
    rawOp === "sum" || rawOp === "avg" || rawOp === "min" || rawOp === "max" ? rawOp : "count";
  const metricField =
    typeof widget.config?.metric_field === "string" && widget.config.metric_field.trim()
      ? widget.config.metric_field.trim()
      : (table.fields.find((f) => f.type === "number")?.key ?? null);

  return {
    group_by: groupBy
      ? { field: groupBy, ...(timeBucket ? { time_bucket: timeBucket } : {}) }
      : null,
    metrics: [
      {
        op: op === "count" || !metricField ? "count" : op,
        field: op === "count" ? null : metricField,
        alias: "value",
      },
    ],
    limit: 8,
  };
}

/** Safely stringifies arbitrary JSON `row.group` values without ever returning `"[object Object]"`. */
export function stringifyAggregateGroupValue(raw: unknown, ungroupedLabel: string): string {
  if (raw === null || raw === undefined) return ungroupedLabel;
  if (typeof raw === "string") return raw.trim() || ungroupedLabel;
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : ungroupedLabel;
  if (typeof raw === "boolean") return raw ? t("common.yes") : t("common.no");
  if (Array.isArray(raw)) {
    return raw.map((item) => stringifyAggregateGroupValue(item, "")).filter(Boolean).join(", ") || ungroupedLabel;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.start === "string") return formatDateRangeValue(parseDateRangeValue(obj)) || ungroupedLabel;
    if (typeof obj.label === "string" && obj.label.trim()) return obj.label.trim();
    if (typeof obj.name === "string" && obj.name.trim()) return obj.name.trim();
    if (typeof obj.id === "string" && obj.id.trim()) return obj.id.trim();
    try {
      const json = JSON.stringify(obj);
      return json && json !== "{}" ? json : ungroupedLabel;
    } catch {
      return ungroupedLabel;
    }
  }
  return String(raw);
}

/** Converts a `TableAggregateResponse` into chart points for BentoGrid widgets. */
export function mapAggregateResponseToPoints(res: TableAggregateResponse): WidgetChartPoint[] {
  const ungrouped = isZh() ? "未分组" : "Other";
  return (res.rows ?? []).slice(0, 8).map((row) => {
    const rawMetric =
      row.metrics && "value" in row.metrics
        ? row.metrics.value
        : Object.values(row.metrics ?? {})[0];
    const numeric =
      typeof rawMetric === "number"
        ? rawMetric
        : typeof rawMetric === "string" && rawMetric.trim() !== ""
          ? Number(rawMetric)
          : 0;
    return {
      x: stringifyAggregateGroupValue(row.group, ungrouped),
      y: Number.isFinite(numeric) ? Math.round(numeric * 100) / 100 : 0,
    };
  });
}

/** Pure local resolver for table dashboard widgets, driven by live `records`. */
export function resolveTableDashboardWidgets(
  widgets: readonly CanvasWidgetItem[],
  table: TableSchema,
  records: TableRecord[],
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>,
): Record<string, ResolvedWidgetData> {
  const out: Record<string, ResolvedWidgetData> = {};
  const numberField = table.fields.find((f) => f.type === "number");
  const boolField = table.fields.find((f) => f.type === "boolean");

  let numSum = 0;
  let numCount = 0;
  if (numberField) {
    for (const r of records) {
      const v = resolveNumericCellValue(table, r, numberField.key, fieldMetaByKey, relatedRecordsByTable);
      if (v !== null) {
        numSum += v;
        numCount += 1;
      }
    }
  }
  const checkedCount = boolField ? records.filter((r) => Boolean(r.cells[boolField.key])).length : 0;

  for (const w of widgets) {
    if (w.config?.mode === "summary" || w.source_id.endsWith(".summary") || w.source_id === "builtin.workspace_stats") {
      const items: { label: string; value: string }[] = [
        { label: isZh() ? "记录总数" : "Total Records", value: String(records.length) },
        { label: isZh() ? "字段数" : "Fields", value: String(table.fields.length) },
      ];
      if (numberField) {
        items.push({
          label: isZh() ? `${numberField.name}合计` : `${numberField.name} Sum`,
          value: String(Math.round(numSum * 100) / 100),
        });
        items.push({
          label: isZh() ? `${numberField.name}均值` : `${numberField.name} Avg`,
          value: numCount > 0 ? String(Math.round((numSum / numCount) * 100) / 100) : "0",
        });
      } else if (boolField) {
        items.push({
          label: isZh() ? `${boolField.name}已完成` : `${boolField.name} Checked`,
          value: `${checkedCount}/${records.length}`,
        });
      }
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || (isZh() ? `${table.name} · 概览` : `${table.name} · Summary`),
        icon: w.icon || "table-2",
        spec: { kind: "stat_grid", items },
      };
      continue;
    }

    if (w.source_id === "builtin.countdown") {
      const cfg = (w.config ?? {}) as { label?: string; target_at?: string; sublabel?: string };
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.countdown"),
        icon: w.icon || "bell",
        spec: {
          kind: "countdown",
          label: cfg.label || table.name,
          target_at: cfg.target_at || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          sublabel: cfg.sublabel,
          unit: "days",
        },
      };
      continue;
    }

    const chartType =
      (w.config?.chart_type as "bar" | "line" | "area" | "donut" | undefined) ?? "bar";
    const points = computeTableChartPoints(table, records, w.config, fieldMetaByKey, relatedRecordsByTable);
    out[w.id] = {
      widget_id: w.id,
      status: "ok",
      title: w.title || table.name,
      icon: w.icon || "table-2",
      spec: {
        kind: "chart",
        chart_type: chartType,
        empty_text: t("widget.chart.empty"),
        series: points.length > 0 ? [{ name: table.name, data: points }] : [],
      },
    };
  }
  return out;
}
