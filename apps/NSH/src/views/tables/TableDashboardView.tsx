/**
 * TableDashboardView — Phase 2 (T10) 5th view ("仪表盘") for structured tables.
 *
 * Reads/writes `widget_canvases(scope_type='table_view', table_id=table.id)` with
 * graceful isolated local Storage fallback (`fdbase.table.dashboard.v1.<spaceId>.<tableId>`).
 * Reuses BentoGrid, WidgetCardShell, WidgetPrimitives, and WidgetGallerySheet directly,
 * and silently refreshes live table metrics whenever records or `dataRefreshTick` change.
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Storage, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import { normalizeServerCanvasRecord } from "../../lib/canvasWireAdapter";
import { resolvedLocale, t } from "../../lib/i18n";
import { dataRefreshTick, pushToast } from "../../lib/store";
import type {
  CanvasLayout,
  CanvasRecord,
  CanvasSourcesResponse,
  CanvasWidgetItem,
  ResolvedWidgetData,
  TableAggregateRequest,
  TableAggregateResponse,
  TableRecord,
  TableSchema,
  WidgetChartPoint,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import { Button } from "nsh/base";
import { BentoGrid } from "../home/BentoGrid";
import {
  findNextFreeSlot,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
  shiftWidgetOrder,
} from "../home/defaults";
import { WidgetGallerySheet } from "../home/WidgetGallerySheet";
import {
  evaluateFormulaExpression,
  evaluateRollupValue,
  type ExtendedFieldMeta,
  resolveExtendedFieldKind,
} from "./TableFieldWidgets";

export interface TableDashboardViewProps {
  spaceId: string;
  table: TableSchema;
  tables: TableSchema[];
  records: TableRecord[];
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
}

const SSE_THROTTLE_MS = 300;

function dashboardStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.dashboard.v1.${spaceId}.${tableId}`;
}

function isZh(): boolean {
  return resolvedLocale() === "zh-CN";
}

function createDefaultTableDashboardLayout(table: TableSchema): CanvasLayout {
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

  return {
    version: 1,
    columns: 4,
    widgets,
  };
}

function createLocalTableCanvasRecord(spaceId: string, table: TableSchema): CanvasRecord {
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

async function loadLocalTableCanvas(
  spaceId: string,
  tableId: string,
): Promise<CanvasRecord | null> {
  try {
    const raw = await Storage.getItem(dashboardStorageKey(spaceId, tableId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CanvasRecord;
    if (parsed && parsed.layout && Array.isArray(parsed.layout.widgets)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function saveLocalTableCanvas(spaceId: string, tableId: string, canvas: CanvasRecord): void {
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
      const evaluated = evaluateRollupValue(
        rec,
        meta,
        relatedRecordsByTable ?? {},
        table.fields,
      );
      if (evaluated.numericValue !== null && Number.isFinite(evaluated.numericValue)) {
        return evaluated.numericValue;
      }
    } else if (kind === "formula") {
      const evaluated = evaluateFormulaExpression(
        meta.formula?.expression ?? "",
        rec,
        table.fields,
      );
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
    let groupKey = allLabel;
    if (groupBy) {
      const raw = rec.cells[groupBy];
      if (Array.isArray(raw)) {
        groupKey = raw.length > 0 ? String(raw[0]) : ungroupedLabel;
      } else if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        groupKey = String(raw).trim();
      } else {
        groupKey = ungroupedLabel;
      }
    }
    const list = buckets.get(groupKey) ?? [];
    if (aggOp === "count" || !numField) {
      list.push(1);
    } else {
      const n = resolveNumericCellValue(
        table,
        rec,
        numField.key,
        fieldMetaByKey,
        relatedRecordsByTable,
      );
      if (n !== null) list.push(n);
    }
    buckets.set(groupKey, list);
  }

  const points: WidgetChartPoint[] = [];
  for (const [label, vals] of buckets.entries()) {
    let y = 0;
    if (aggOp === "count" || !numField) {
      y = vals.length;
    } else if (vals.length > 0) {
      if (aggOp === "sum") y = vals.reduce((a, b) => a + b, 0);
      else if (aggOp === "avg") y = Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100;
      else if (aggOp === "min") y = Math.min(...vals);
      else if (aggOp === "max") y = Math.max(...vals);
    }
    points.push({ x: label, y });
  }
  return points.slice(0, 8);
}

/** Builds a `POST /api/v1/tables/{id}/aggregate` request payload for a chart widget. */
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
  const rawOp = typeof widget.config?.agg_op === "string" ? widget.config.agg_op : "count";
  const op: "count" | "sum" | "avg" | "min" | "max" =
    rawOp === "sum" || rawOp === "avg" || rawOp === "min" || rawOp === "max" ? rawOp : "count";
  const metricField =
    typeof widget.config?.metric_field === "string" && widget.config.metric_field.trim()
      ? widget.config.metric_field.trim()
      : (table.fields.find((f) => f.type === "number")?.key ?? null);

  return {
    group_by: groupBy,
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

/** Converts a `TableAggregateResponse` into chart points for BentoGrid widgets. */
export function mapAggregateResponseToPoints(res: TableAggregateResponse): WidgetChartPoint[] {
  const ungrouped = isZh() ? "未分组" : "Other";
  return (res.rows ?? []).slice(0, 8).map((row) => {
    const firstMetric =
      typeof row.metrics?.value === "number"
        ? row.metrics.value
        : (Object.values(row.metrics ?? {})[0] ?? 0);
    return {
      x: row.group && row.group.trim() ? row.group.trim() : ungrouped,
      y: Number.isFinite(firstMetric) ? Math.round(firstMetric * 100) / 100 : 0,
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
      const v = resolveNumericCellValue(
        table,
        r,
        numberField.key,
        fieldMetaByKey,
        relatedRecordsByTable,
      );
      if (v !== null) {
        numSum += v;
        numCount += 1;
      }
    }
  }
  const checkedCount = boolField
    ? records.filter((r) => Boolean(r.cells[boolField.key])).length
    : 0;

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
        spec: {
          kind: "stat_grid",
          items,
        },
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
    const points = computeTableChartPoints(
      table,
      records,
      w.config,
      fieldMetaByKey,
      relatedRecordsByTable,
    );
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

export function TableDashboardView(props: TableDashboardViewProps): JSX.Element {
  const canvas = signal<CanvasRecord | null>(null);
  const remoteAvailable = signal<boolean>(false);
  const resolvedMap = signal<Record<string, ResolvedWidgetData>>({});
  const loading = signal<boolean>(true);
  const refreshing = signal<boolean>(false);
  const editMode = signal<boolean>(false);
  const galleryOpen = signal<boolean>(false);
  const undoStack = signal<CanvasLayout[]>([]);
  const canvasHostWidth = signal<number>(0);

  let loadedTableId: string | null = null;
  let lastRefreshTick = dataRefreshTick();
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  });

  const dashboardSources = computed<CanvasSourcesResponse>(() => {
    const tbl = props.table;
    return {
      builtins: [
        {
          source_id: `table.${tbl.id}.summary`,
          category: "builtin",
          title: isZh() ? `${tbl.name} · 指标概览` : `${tbl.name} · Summary`,
          description: isZh() ? "实时展示本表记录数与数值字段汇总" : "Live record count and numeric totals",
          icon: "table-2",
          default_size: "2x1",
          supported_sizes: ["1x1", "2x1", "4x1"],
          default_appearance: { surface: "default" },
          default_config: { table_id: tbl.id, mode: "summary" },
        },
        {
          source_id: "builtin.countdown",
          category: "builtin",
          title: t("widget.default.countdown"),
          icon: "bell",
          default_size: "1x1",
          supported_sizes: ["1x1", "2x1"],
          default_appearance: { surface: "inverted" },
        },
      ],
      tables: [
        {
          source_id: `table.${tbl.id}`,
          category: "table",
          title: tbl.name,
          description: tbl.description ?? undefined,
          icon: "table-2",
          default_size: "2x1",
          supported_sizes: ["1x1", "2x1", "2x2"],
          default_appearance: { surface: "default" },
          table_id: tbl.id,
          fields: tbl.fields,
          default_config: {
            table_id: tbl.id,
            chart_type: "bar",
            agg_op: "count",
            group_by: tbl.fields.find((f) => f.type === "select")?.key ?? "",
          },
        },
      ],
      plugins: [],
    };
  });

  const resolveCanvasData = async (
    target: CanvasRecord,
    table: TableSchema,
    records: TableRecord[],
    tryRemote: boolean,
  ) => {
    if (tryRemote && !target.id.startsWith("local-table-view-")) {
      try {
        const res = await apiClient.resolveCanvas(target.id, { layout: target.layout });
        if (Array.isArray(res.widgets) && res.widgets.length > 0) {
          const nextMap: Record<string, ResolvedWidgetData> = {};
          for (const item of res.widgets) {
            nextMap[item.widget_id] = item;
          }
          resolvedMap.set(nextMap);
          return;
        }
      } catch {
        // fall through to direct POST /api/v1/tables/{id}/aggregate + local fallback
      }
    }

    // Start from deterministic local aggregation so UI is instant and never blank
    const baseMap = resolveTableDashboardWidgets(
      target.layout.widgets,
      table,
      records,
      props.fieldMetaByKey,
      props.relatedRecordsByTable,
    );

    // Enrich chart widgets live via `POST /api/v1/tables/{id}/aggregate` (W24)
    const chartWidgets = target.layout.widgets.filter((w) =>
      Boolean(buildAggregateRequestForWidget(table, w)),
    );
    if (chartWidgets.length > 0) {
      await Promise.all(
        chartWidgets.map(async (w) => {
          const req = buildAggregateRequestForWidget(table, w);
          if (!req) return;
          try {
            const aggRes = await apiClient.aggregateTable(table.id, req);
            const points = mapAggregateResponseToPoints(aggRes);
            const existingChart = baseMap[w.id]?.spec;
            const localHasNonZero =
              existingChart?.kind === "chart" &&
              existingChart.series.some((s) => s.data.some((pt) => pt.y !== 0));
            const remoteHasNonZero = points.some((pt) => pt.y !== 0);
            if (points.length > 0 && (remoteHasNonZero || !localHasNonZero)) {
              const chartType =
                (w.config?.chart_type as "bar" | "line" | "area" | "donut" | undefined) ?? "bar";
              baseMap[w.id] = {
                widget_id: w.id,
                status: "ok",
                title: w.title || table.name,
                icon: w.icon || "table-2",
                spec: {
                  kind: "chart",
                  chart_type: chartType,
                  empty_text: t("widget.chart.empty"),
                  series: [{ name: table.name, data: points }],
                },
              };
            }
          } catch {
            // keep local fallback seamlessly
          }
        }),
      );
    }

    resolvedMap.set(baseMap);
  };

  const handleManualRefresh = async () => {
    refreshing.set(true);
    try {
      const cur = canvas();
      if (cur) {
        await resolveCanvasData(cur, props.table, props.records, remoteAvailable());
      } else {
        await loadDashboard(props.spaceId, props.table, props.records, true);
      }
    } finally {
      refreshing.set(false);
    }
  };

  const loadDashboard = async (spaceId: string, table: TableSchema, records: TableRecord[], silent = false) => {
    if (!silent) {
      loading.set(true);
    }
    try {
      const qs = new URLSearchParams({
        space_id: spaceId,
        scope_type: "table_view",
        table_id: table.id,
      });
      let chosen: CanvasRecord | null = null;
      let isRemote = false;
      try {
        const raw = await apiClient.get<unknown[] | { canvases?: unknown[] }>(
          `/api/v1/canvases?${qs.toString()}`,
        );
        const list = Array.isArray(raw) ? raw : raw?.canvases ?? [];
        if (list.length > 0) {
          chosen = normalizeServerCanvasRecord(list[0]);
          isRemote = true;
        }
      } catch {
        isRemote = false;
      }

      if (!chosen) {
        chosen = (await loadLocalTableCanvas(spaceId, table.id)) ?? createLocalTableCanvasRecord(spaceId, table);
      }

      remoteAvailable.set(isRemote);
      canvas.set(chosen);
      loadedTableId = table.id;
      await resolveCanvasData(chosen, table, records, isRemote);
    } finally {
      if (!silent) {
        loading.set(false);
      }
    }
  };

  // Initial load & table switch + 300ms throttled SSE refresh
  effect(() => {
    const spaceId = props.spaceId;
    const table = props.table;
    const tick = dataRefreshTick();

    if (loadedTableId !== table.id) {
      lastRefreshTick = tick;
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      const currentRecords = props.records;
      void Promise.resolve().then(() => loadDashboard(spaceId, table, currentRecords, false));
      return;
    }

    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      if (throttleTimer) clearTimeout(throttleTimer);
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        const cur = canvas();
        if (cur) {
          void resolveCanvasData(cur, props.table, props.records, remoteAvailable());
        } else {
          void loadDashboard(spaceId, props.table, props.records, true);
        }
      }, SSE_THROTTLE_MS);
    }
  });

  // Reactive silent re-aggregation whenever table records or relation/rollup metadata change
  effect(() => {
    const recs = props.records;
    const tbl = props.table;
    const _meta = props.fieldMetaByKey;
    const _related = props.relatedRecordsByTable;
    void _meta;
    void _related;
    const cur = canvas();
    if (!cur || loadedTableId !== tbl.id) return;
    void Promise.resolve().then(() => resolveCanvasData(cur, tbl, recs, remoteAvailable()));
  });

  const persistLayout = async (nextLayout: CanvasLayout, toastMessage?: string) => {
    const current = canvas();
    if (!current) return;
    undoStack.update((s) => [...s.slice(-9), current.layout]);

    const optimistic: CanvasRecord = {
      ...current,
      layout: nextLayout,
      revision: current.revision + 1,
      updated_at: new Date().toISOString(),
    };
    canvas.set(optimistic);
    saveLocalTableCanvas(props.spaceId, props.table.id, optimistic);

    if (remoteAvailable() && !current.id.startsWith("local-table-view-")) {
      try {
        const saved = await apiClient.updateCanvas(current.id, {
          layout: nextLayout,
          expected_revision: current.revision,
        });
        canvas.set(saved);
        saveLocalTableCanvas(props.spaceId, props.table.id, saved);
        await resolveCanvasData(saved, props.table, props.records, true);
      } catch {
        await resolveCanvasData(optimistic, props.table, props.records, false);
      }
    } else {
      await resolveCanvasData(optimistic, props.table, props.records, false);
    }

    if (toastMessage) {
      pushToast({
        title: toastMessage,
        severity: "neutral",
        actionLabel: t("common.undo"),
        onAction: () => void handleUndo(),
        timeout: 6000,
      });
    }
  };

  const handleUndo = async () => {
    const current = canvas();
    if (!current) return;
    if (remoteAvailable() && !current.id.startsWith("local-table-view-")) {
      try {
        const undone = await apiClient.undoCanvas(current.id);
        canvas.set(undone);
        saveLocalTableCanvas(props.spaceId, props.table.id, undone);
        await resolveCanvasData(undone, props.table, props.records, true);
        pushToast({ title: t("home.layoutUndone"), severity: "neutral" });
        return;
      } catch {
        // fall back to local stack
      }
    }
    const stack = undoStack();
    if (stack.length === 0) return;
    const prev = stack[stack.length - 1];
    undoStack.set(stack.slice(0, -1));
    await persistLayout(prev);
  };

  const handleResetDefault = () => {
    void persistLayout(
      createDefaultTableDashboardLayout(props.table),
      t("home.layoutReset"),
    );
  };

  const handleAddWidget = (item: Omit<CanvasWidgetItem, "id" | "x" | "y">) => {
    const current = canvas();
    if (!current) return;
    const slot = findNextFreeSlot(current.layout.widgets, item.size, 4);
    const created: CanvasWidgetItem = {
      ...item,
      id: `td-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      x: slot.x,
      y: slot.y,
    };
    void persistLayout(
      {
        ...current.layout,
        widgets: packGrid([...current.layout.widgets, created], 4),
      },
      t("widget.addedToast", { title: created.title || created.source_id }),
    );
  };

  const activeWidgets = computed<CanvasWidgetItem[]>(() => canvas()?.layout.widgets ?? []);

  const bentoContainerWidth = computed<number | undefined>(() => {
    const hostW = canvasHostWidth();
    if (hostW <= 0) return undefined;
    return Math.max(280, hostW - 48);
  });

  const bentoContainerStyle = computed<{ width?: number }>(() => {
    const w = bentoContainerWidth();
    return w ? { width: w } : {};
  });

  return (
    <View
      class="flex-1 flex-col bg-background overflow-hidden"
      testID="table-dashboard-view"
      onLayout={(ev) => {
        const nextW = Math.round(ev.bounds.size.width);
        if (nextW > 0 && Math.abs(nextW - canvasHostWidth()) > 2) {
          canvasHostWidth.set(nextW);
        }
      }}
    >
      {/* Compact Dashboard Toolbar */}
      <View class="flex-row items-center justify-between px-6 py-3 border-b border-border/60 gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneIcon name="layout-dashboard" size={14} class="tint-ink-secondary" />
          <Text class="text-xs font-medium text-ink-secondary truncate tabular-nums" testID="table-dashboard-subtitle">
            {isZh()
              ? `${props.table.name} · 专属仪表盘（${props.records.length} 条记录）`
              : `${props.table.name} · Dashboard (${props.records.length} records)`}
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Button
            testID="table-dashboard-refresh-btn"
            accessibilityLabel={isZh() ? "刷新指标" : "Refresh dashboard"}
            tooltip={<ToneTooltip label={isZh() ? "刷新指标" : "Refresh dashboard"} />}
            disabled={refreshing()}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            onPress={() => void handleManualRefresh()}
          >
            <ToneIcon name="refresh-cw" size={13} class="tint-ink-secondary" />
          </Button>
          <If when={!editMode()}>
            <ToneButton
              label={t("home.editLayout")}
              variant="secondary"
              size="sm"
              testID="table-dashboard-edit-btn"
              onPress={() => editMode.set(true)}
            />
          </If>
          <If when={editMode()}>
            <ToneButton
              label={t("home.resetDefault")}
              variant="ghost"
              size="sm"
              testID="table-dashboard-reset-btn"
              onPress={handleResetDefault}
            />
            <ToneButton
              label={t("home.doneEditing")}
              variant="primary"
              size="sm"
              testID="table-dashboard-done-btn"
              onPress={() => editMode.set(false)}
            />
          </If>
          <ToneButton
            label={t("home.addWidget")}
            variant={editMode() ? "secondary" : "primary"}
            size="sm"
            testID="table-dashboard-add-widget-btn"
            onPress={() => galleryOpen.set(true)}
          />
        </View>
      </View>

      {/* Bento Dashboard Canvas */}
      <Scroll class="flex-1" contentClass="p-6 w-full">
        <View class="w-full" style={bentoContainerStyle()}>
        <If
          when={activeWidgets().length > 0}
          else={
            <View
              style={G2}
              testID="table-dashboard-empty"
              class="rounded-[18px] bg-surface border border-border/60 p-8 items-center gap-3"
            >
              <Text class="text-sm font-medium text-foreground">
                {isZh() ? "此仪表盘暂无卡片" : "No dashboard widgets yet"}
              </Text>
              <ToneButton
                label={t("home.addWidget")}
                variant="primary"
                size="sm"
                onPress={() => galleryOpen.set(true)}
              />
            </View>
          }
        >
          <BentoGrid
            widgets={activeWidgets()}
            resolvedMap={resolvedMap()}
            loading={loading()}
            editMode={editMode()}
            containerWidth={bentoContainerWidth()}
            minFourColWidth={760}
            onMoveWidget={(id, x, y) => {
              const cur = canvas();
              if (!cur) return;
              void persistLayout({
                ...cur.layout,
                widgets: moveWidgetToCell(cur.layout.widgets, id, x, y, 4),
              });
            }}
            onResizeWidget={(id, size: WidgetSize) => {
              const cur = canvas();
              if (!cur) return;
              void persistLayout({
                ...cur.layout,
                widgets: resizeWidget(cur.layout.widgets, id, size, 4),
              });
            }}
            onSurfaceChange={(id, surface: WidgetSurface) => {
              const cur = canvas();
              if (!cur) return;
              void persistLayout({
                ...cur.layout,
                widgets: cur.layout.widgets.map((w) =>
                  w.id === id ? { ...w, appearance: { ...w.appearance, surface } } : w,
                ),
              });
            }}
            onRemoveWidget={(id) => {
              const cur = canvas();
              if (!cur) return;
              const removed = cur.layout.widgets.find((w) => w.id === id);
              void persistLayout(
                {
                  ...cur.layout,
                  widgets: packGrid(
                    cur.layout.widgets.filter((w) => w.id !== id),
                    4,
                  ),
                },
                removed
                  ? t("widget.removedToast", { title: removed.title || removed.source_id })
                  : undefined,
              );
            }}
            onShiftOrder={(id, delta) => {
              const cur = canvas();
              if (!cur) return;
              void persistLayout({
                ...cur.layout,
                widgets: shiftWidgetOrder(cur.layout.widgets, id, delta, 4),
              });
            }}
            onRetry={() => void loadDashboard(props.spaceId, props.table, props.records, false)}
          />
        </If>
        </View>
      </Scroll>

      {/* Reused WidgetGallerySheet scoped to this table */}
      <WidgetGallerySheet
        open={galleryOpen()}
        sources={dashboardSources()}
        tables={[props.table]}
        onClose={() => galleryOpen.set(false)}
        onAddWidget={handleAddWidget}
      />
    </View>
  );
}
