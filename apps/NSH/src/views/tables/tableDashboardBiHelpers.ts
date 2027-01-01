/**
 * tableDashboardBiHelpers.ts — Full Feishu BI Dashboard 14-widget specs,
 * server aggregate request builders (grouped / scatter / wordcloud / combo),
 * local fallback resolvers, and `view.dashboard_config` persistence normalization.
 */
import { resolvedLocale } from "../../lib/i18n";
import type {
  TableAggregateRequest,
  TableAggregateResponse,
  TableAggregateScatterPoint,
  TableAggregateWordFrequency,
  TableDashboardBiWidgetConfig,
  TableDashboardBiWidgetType,
  TableDashboardConfig,
  TableRecord,
  TableSchema,
} from "../../lib/types";
import { type ExtendedFieldMeta, isNumericFieldKind, resolveExtendedFieldKind } from "./tableFieldTypes";
import { stringifyAggregateGroupValue } from "./tableDashboardHelpers";

export interface BiWidgetTypeMeta {
  type: TableDashboardBiWidgetType;
  labelZh: string;
  labelEn: string;
}

export const BI_WIDGET_TYPES: readonly BiWidgetTypeMeta[] = [
  { type: "kpi", labelZh: "指标卡 (KPI)", labelEn: "KPI Card" },
  { type: "bar", labelZh: "柱状图", labelEn: "Vertical Bar" },
  { type: "horizontal_bar", labelZh: "条形图", labelEn: "Horizontal Bar" },
  { type: "line", labelZh: "折线图", labelEn: "Line Chart" },
  { type: "area", labelZh: "面积图", labelEn: "Area Chart" },
  { type: "pie", labelZh: "饼图", labelEn: "Pie Chart" },
  { type: "donut", labelZh: "环形图", labelEn: "Donut Chart" },
  { type: "funnel", labelZh: "漏斗图", labelEn: "Funnel Chart" },
  { type: "scatter", labelZh: "散点图", labelEn: "Scatter Plot" },
  { type: "combo", labelZh: "组合图 (柱+折线)", labelEn: "Combo (Bar+Line)" },
  { type: "wordcloud", labelZh: "词云图", labelEn: "Word Cloud" },
  { type: "progress", labelZh: "目标进度", labelEn: "Progress Goal" },
  { type: "text", labelZh: "文本说明", labelEn: "Text Note" },
  { type: "view_embed", labelZh: "嵌入视图", labelEn: "Embedded View" },
] as const;

const BI_WIDGET_TYPE_SET = new Set<string>(BI_WIDGET_TYPES.map((w) => w.type));

export interface ResolvedBiWidgetData {
  widgetId: string;
  type: TableDashboardBiWidgetType;
  primaryValue?: number;
  targetValue?: number;
  buckets: { label: string; value: number; secondary?: number }[];
  scatterPoints: TableAggregateScatterPoint[];
  wordFrequencies: TableAggregateWordFrequency[];
  noteMarkdown?: string;
}

export function createDefaultBiDashboardConfig(
  table: TableSchema,
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
): TableDashboardConfig {
  const zh = resolvedLocale() === "zh-CN";
  const numField = table.fields.find((f) =>
    isNumericFieldKind(resolveExtendedFieldKind(f, fieldMetaByKey?.[f.key])),
  );
  const groupField =
    table.fields.find((f) => {
      const k = resolveExtendedFieldKind(f, fieldMetaByKey?.[f.key]);
      return k === "select" || k === "stage" || k === "multi_select";
    }) ?? table.fields[0];

  return {
    widgets: [
      {
        id: `bi-kpi-${table.id}`,
        type: "kpi",
        title: zh ? `${table.name} · 记录总数` : `${table.name} · Total Records`,
        span: 1,
        agg_op: numField ? "sum" : "count",
        metric_field: numField?.key ?? null,
      },
      {
        id: `bi-bar-${table.id}`,
        type: "bar",
        title: groupField
          ? zh ? `按${groupField.name}分布` : `By ${groupField.name}`
          : zh ? "分布统计" : "Distribution",
        span: 1,
        group_by: groupField?.key ?? null,
        agg_op: "count",
      },
    ],
  };
}

export function normalizeDashboardConfig(raw: unknown): TableDashboardConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.widgets)) return null;
  const widgets: TableDashboardBiWidgetConfig[] = [];
  for (let i = 0; i < obj.widgets.length; i += 1) {
    const item = obj.widgets[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawType = typeof rec.type === "string" ? rec.type : "bar";
    const type: TableDashboardBiWidgetType = BI_WIDGET_TYPE_SET.has(rawType)
      ? (rawType as TableDashboardBiWidgetType)
      : "bar";
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `bi-${i}`;
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : type;
    widgets.push({
      id,
      type,
      title,
      span: rec.span === 2 ? 2 : 1,
      group_by: typeof rec.group_by === "string" ? rec.group_by : null,
      time_bucket:
        rec.time_bucket === "day" || rec.time_bucket === "week" || rec.time_bucket === "month"
          ? rec.time_bucket
          : null,
      agg_op:
        rec.agg_op === "sum" || rec.agg_op === "avg" || rec.agg_op === "min" || rec.agg_op === "max"
          ? rec.agg_op
          : "count",
      metric_field: typeof rec.metric_field === "string" ? rec.metric_field : null,
      secondary_agg_op:
        rec.secondary_agg_op === "sum" ||
        rec.secondary_agg_op === "avg" ||
        rec.secondary_agg_op === "min" ||
        rec.secondary_agg_op === "max"
          ? rec.secondary_agg_op
          : "count",
      secondary_metric_field:
        typeof rec.secondary_metric_field === "string" ? rec.secondary_metric_field : null,
      x_field: typeof rec.x_field === "string" ? rec.x_field : null,
      y_field: typeof rec.y_field === "string" ? rec.y_field : null,
      label_field: typeof rec.label_field === "string" ? rec.label_field : null,
      text_field: typeof rec.text_field === "string" ? rec.text_field : null,
      target_value: typeof rec.target_value === "number" ? rec.target_value : null,
      note_markdown: typeof rec.note_markdown === "string" ? rec.note_markdown : null,
      embed_view_id: typeof rec.embed_view_id === "string" ? rec.embed_view_id : null,
      embed_view_mode: typeof rec.embed_view_mode === "string" ? (rec.embed_view_mode as TableDashboardBiWidgetConfig["embed_view_mode"]) : null,
    });
  }
  return { widgets };
}

/** Builds a `POST /api/v1/tables/{id}/aggregate` payload for any server-backed BI widget. */
export function buildBiWidgetAggregateRequest(
  table: TableSchema,
  widget: TableDashboardBiWidgetConfig,
): TableAggregateRequest | null {
  if (widget.type === "text" || widget.type === "view_embed") return null;

  if (widget.type === "scatter") {
    const numFields = table.fields.filter((f) => f.type === "number");
    const xField = widget.x_field || numFields[0]?.key || null;
    const yField = widget.y_field || numFields[1]?.key || numFields[0]?.key || null;
    if (!xField || !yField) return null;
    return {
      mode: "scatter",
      x_field: xField,
      y_field: yField,
      ...(widget.label_field ? { label_field: widget.label_field } : {}),
      metrics: [],
      limit: 120,
    };
  }

  if (widget.type === "wordcloud") {
    const textField =
      widget.text_field ||
      table.fields.find((f) => f.type === "text" || f.type === "multi_select")?.key ||
      table.fields[0]?.key ||
      null;
    if (!textField) return null;
    return {
      mode: "wordcloud",
      text_field: textField,
      metrics: [],
      limit: 40,
    };
  }

  const op = widget.agg_op ?? "count";
  const metricField = op === "count" ? null : (widget.metric_field ?? null);
  const metrics: TableAggregateRequest["metrics"] = [
    { op: op === "count" || !metricField ? "count" : op, field: op === "count" ? null : metricField, alias: "primary" },
  ];

  if (widget.type === "combo") {
    const secOp = widget.secondary_agg_op ?? "avg";
    const secField = secOp === "count" ? null : (widget.secondary_metric_field ?? metricField);
    metrics.push({
      op: secOp === "count" || !secField ? "count" : secOp,
      field: secOp === "count" ? null : secField,
      alias: "secondary",
    });
  }

  const needsGroup = widget.type !== "kpi" && widget.type !== "progress";
  return {
    mode: "grouped",
    group_by:
      needsGroup && widget.group_by
        ? {
            field: widget.group_by,
            ...(widget.time_bucket ? { time_bucket: widget.time_bucket } : {}),
          }
        : null,
    metrics,
    limit: 12,
  };
}

function aggNumbers(vals: number[], op: string): number {
  if (op === "count") return vals.length;
  if (vals.length === 0) return 0;
  if (op === "sum") return Math.round(vals.reduce((a, b) => a + b, 0) * 100) / 100;
  if (op === "avg") return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
  if (op === "min") return Math.min(...vals);
  if (op === "max") return Math.max(...vals);
  return vals.length;
}

function numFromRecord(rec: TableRecord, fieldKey: string | null | undefined): number | null {
  if (!fieldKey) return null;
  const raw = rec.cells[fieldKey];
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Pure local fallback computation for all 14 BI widget types. */
export function resolveBiWidgetLocally(
  table: TableSchema,
  records: readonly TableRecord[],
  widget: TableDashboardBiWidgetConfig,
): ResolvedBiWidgetData {
  const ungrouped = resolvedLocale() === "zh-CN" ? "未分组" : "Other";
  if (widget.type === "text") {
    return {
      widgetId: widget.id,
      type: widget.type,
      buckets: [],
      scatterPoints: [],
      wordFrequencies: [],
      noteMarkdown: widget.note_markdown ?? "",
    };
  }
  if (widget.type === "view_embed") {
    return { widgetId: widget.id, type: widget.type, buckets: [], scatterPoints: [], wordFrequencies: [] };
  }
  if (widget.type === "scatter") {
    const numFields = table.fields.filter((f) => f.type === "number");
    const xf = widget.x_field || numFields[0]?.key;
    const yf = widget.y_field || numFields[1]?.key || numFields[0]?.key;
    const pts: TableAggregateScatterPoint[] = [];
    for (const r of records) {
      const x = numFromRecord(r, xf);
      const y = numFromRecord(r, yf);
      if (x !== null && y !== null) {
        const lbl = widget.label_field ? String(r.cells[widget.label_field] ?? "") : undefined;
        pts.push({ x, y, ...(lbl ? { label: lbl } : {}) });
      }
    }
    return { widgetId: widget.id, type: widget.type, buckets: [], scatterPoints: pts.slice(0, 100), wordFrequencies: [] };
  }
  if (widget.type === "wordcloud") {
    const tf = widget.text_field || table.fields.find((f) => f.type === "text")?.key || table.fields[0]?.key;
    const freq = new Map<string, number>();
    if (tf) {
      for (const r of records) {
        const raw = r.cells[tf];
        const text = Array.isArray(raw) ? raw.join(" ") : String(raw ?? "");
        for (const tok of text.split(/[\s,，、;；/|]+/).map((s) => s.trim()).filter((s) => s.length >= 2)) {
          freq.set(tok, (freq.get(tok) ?? 0) + 1);
        }
      }
    }
    const words = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([word, count]) => ({ word, count }));
    return { widgetId: widget.id, type: widget.type, buckets: [], scatterPoints: [], wordFrequencies: words };
  }

  const op = widget.agg_op ?? "count";
  const mf = widget.metric_field ?? null;
  if (widget.type === "kpi" || widget.type === "progress") {
    const nums =
      op === "count" || !mf
        ? records.map(() => 1)
        : records.map((r) => numFromRecord(r, mf)).filter((v): v is number => v !== null);
    const primaryValue = aggNumbers(nums, op === "count" || !mf ? "count" : op);
    return {
      widgetId: widget.id,
      type: widget.type,
      primaryValue,
      targetValue: widget.target_value ?? 100,
      buckets: [],
      scatterPoints: [],
      wordFrequencies: [],
    };
  }

  const secOp = widget.secondary_agg_op ?? "count";
  const secMf = widget.secondary_metric_field ?? mf;
  const groups = new Map<string, { primary: number[]; secondary: number[] }>();
  for (const r of records) {
    const key = widget.group_by ? stringifyAggregateGroupValue(r.cells[widget.group_by], ungrouped) : ungrouped;
    const entry = groups.get(key) ?? { primary: [], secondary: [] };
    if (op === "count" || !mf) entry.primary.push(1);
    else {
      const n = numFromRecord(r, mf);
      if (n !== null) entry.primary.push(n);
    }
    if (widget.type === "combo") {
      if (secOp === "count" || !secMf) entry.secondary.push(1);
      else {
        const n2 = numFromRecord(r, secMf);
        if (n2 !== null) entry.secondary.push(n2);
      }
    }
    groups.set(key, entry);
  }
  const buckets = [...groups.entries()].slice(0, 12).map(([label, g]) => ({
    label,
    value: aggNumbers(g.primary, op === "count" || !mf ? "count" : op),
    ...(widget.type === "combo"
      ? { secondary: aggNumbers(g.secondary, secOp === "count" || !secMf ? "count" : secOp) }
      : {}),
  }));
  if (widget.type === "funnel") buckets.sort((a, b) => b.value - a.value);
  return { widgetId: widget.id, type: widget.type, buckets, scatterPoints: [], wordFrequencies: [] };
}

/** Merges server `POST /api/v1/tables/{id}/aggregate` response onto a resolved BI widget payload. */
export function mergeAggregateResponseIntoBiData(
  widget: TableDashboardBiWidgetConfig,
  res: TableAggregateResponse,
  fallback: ResolvedBiWidgetData,
): ResolvedBiWidgetData {
  const ungrouped = resolvedLocale() === "zh-CN" ? "未分组" : "Other";
  if (widget.type === "scatter" && Array.isArray(res.scatter_points)) {
    return { ...fallback, scatterPoints: res.scatter_points };
  }
  if (widget.type === "wordcloud" && Array.isArray(res.word_frequencies)) {
    return { ...fallback, wordFrequencies: res.word_frequencies };
  }
  if (!Array.isArray(res.rows) || res.rows.length === 0) return fallback;
  if (widget.type === "kpi" || widget.type === "progress") {
    const first = res.rows[0];
    const rawVal = first?.metrics?.primary ?? Object.values(first?.metrics ?? {})[0];
    const num = Number(rawVal);
    return Number.isFinite(num) ? { ...fallback, primaryValue: num } : fallback;
  }
  const buckets = res.rows.slice(0, 12).map((row) => {
    const v1 = Number(row.metrics?.primary ?? Object.values(row.metrics ?? {})[0] ?? 0);
    const v2 = row.metrics && "secondary" in row.metrics ? Number(row.metrics.secondary) : undefined;
    return {
      label: stringifyAggregateGroupValue(row.group, ungrouped),
      value: Number.isFinite(v1) ? Math.round(v1 * 100) / 100 : 0,
      ...(v2 !== undefined && Number.isFinite(v2) ? { secondary: Math.round(v2 * 100) / 100 } : {}),
    };
  });
  if (widget.type === "funnel") buckets.sort((a, b) => b.value - a.value);
  return { ...fallback, buckets };
}
