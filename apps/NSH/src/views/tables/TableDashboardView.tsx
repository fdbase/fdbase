/**
 * TableDashboardView — Phase 2 (T10) 5th view ("仪表盘") for structured tables.
 * Pure aggregate DTO/resolution helpers live in `./tableDashboardHelpers.ts` (re-exported here).
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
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
  TableRecord,
  TableSchema,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import { BentoGrid } from "../home/BentoGrid";
import {
  findNextFreeSlot,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
  shiftWidgetOrder,
} from "../home/defaults";
import { WidgetGallerySheet } from "../home/WidgetGallerySheet";
import type { ExtendedFieldMeta } from "./tableContract";
import {
  buildAggregateRequestForWidget,
  createDefaultTableDashboardLayout,
  createLocalTableCanvasRecord,
  loadLocalTableCanvas,
  mapAggregateResponseToPoints,
  resolveTableDashboardWidgets,
  saveLocalTableCanvas,
} from "./tableDashboardHelpers";

export {
  buildAggregateRequestForWidget,
  mapAggregateResponseToPoints,
  resolveTableDashboardWidgets,
  stringifyAggregateGroupValue,
} from "./tableDashboardHelpers";

export interface TableDashboardViewProps {
  spaceId: string;
  table: TableSchema;
  tables: TableSchema[];
  records: TableRecord[];
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
}

const SSE_THROTTLE_MS = 300;
const RECORD_DEBOUNCE_MS = 220;

function isZh(): boolean {
  return resolvedLocale() === "zh-CN";
}

export function TableDashboardView(props: TableDashboardViewProps): JSX.Element {
  const canvas = signal<CanvasRecord | null>(null);
  const remoteAvailable = signal<boolean>(false);
  const resolvedMap = signal<Record<string, ResolvedWidgetData>>({});
  const aggregateError = signal<string | null>(null);
  const loading = signal<boolean>(true);
  const refreshing = signal<boolean>(false);
  const editMode = signal<boolean>(false);
  const galleryOpen = signal<boolean>(false);
  const undoStack = signal<CanvasLayout[]>([]);
  const canvasHostWidth = signal<number>(0);

  let loadedTableId: string | null = null;
  let lastRefreshTick = dataRefreshTick();
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let recordDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveSeq = 0;

  cleanup(() => {
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (recordDebounceTimer) {
      clearTimeout(recordDebounceTimer);
      recordDebounceTimer = null;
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
    const seq = ++resolveSeq;
    aggregateError.set(null);

    if (tryRemote && !target.id.startsWith("local-table-view-")) {
      try {
        const res = await apiClient.resolveCanvas(target.id, { layout: target.layout });
        if (seq !== resolveSeq || props.table.id !== table.id) return;
        if (Array.isArray(res.widgets) && res.widgets.length > 0) {
          const nextMap: Record<string, ResolvedWidgetData> = {};
          for (const item of res.widgets) nextMap[item.widget_id] = item;
          resolvedMap.set(nextMap);
          return;
        }
      } catch {
        // fall through to direct POST /api/v1/tables/{id}/aggregate + local fallback
      }
    }

    const baseMap = resolveTableDashboardWidgets(
      target.layout.widgets,
      table,
      records,
      props.fieldMetaByKey,
      props.relatedRecordsByTable,
    );

    const chartWidgets = target.layout.widgets.filter((w) =>
      Boolean(buildAggregateRequestForWidget(table, w)),
    );
    const errors: string[] = [];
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
          } catch (err) {
            const status =
              err && typeof err === "object" && "status" in err
                ? (err as { status?: number }).status
                : undefined;
            if (status !== 404) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        }),
      );
    }

    if (seq !== resolveSeq || props.table.id !== table.id) return;
    if (errors.length > 0) aggregateError.set(errors[0]);
    resolvedMap.set(baseMap);
  };

  const loadDashboard = async (spaceId: string, table: TableSchema, records: TableRecord[], silent = false) => {
    if (!silent) loading.set(true);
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
      if (!silent) loading.set(false);
    }
  };

  const handleManualRefresh = async () => {
    refreshing.set(true);
    try {
      const cur = canvas();
      if (cur) await resolveCanvasData(cur, props.table, props.records, remoteAvailable());
      else await loadDashboard(props.spaceId, props.table, props.records, true);
    } finally {
      refreshing.set(false);
    }
  };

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
        if (cur) void resolveCanvasData(cur, props.table, props.records, remoteAvailable());
        else void loadDashboard(spaceId, props.table, props.records, true);
      }, SSE_THROTTLE_MS);
    }
  });

  effect(() => {
    const recs = props.records;
    const tbl = props.table;
    void props.fieldMetaByKey;
    void props.relatedRecordsByTable;
    const cur = canvas();
    if (!cur || loadedTableId !== tbl.id) return;
    if (recordDebounceTimer) clearTimeout(recordDebounceTimer);
    recordDebounceTimer = setTimeout(() => {
      recordDebounceTimer = null;
      const latestCanvas = canvas();
      if (!latestCanvas || loadedTableId !== tbl.id) return;
      void resolveCanvasData(latestCanvas, tbl, recs, remoteAvailable());
    }, RECORD_DEBOUNCE_MS);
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
      { ...current.layout, widgets: packGrid([...current.layout.widgets, created], 4) },
      t("widget.addedToast", { title: created.title || created.source_id }),
    );
  };

  const activeWidgets = computed<CanvasWidgetItem[]>(() => canvas()?.layout.widgets ?? []);
  const bentoContainerWidth = computed<number | undefined>(() => {
    const hostW = canvasHostWidth();
    return hostW > 0 ? Math.max(280, hostW - 48) : undefined;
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
        if (nextW > 0 && Math.abs(nextW - canvasHostWidth()) > 2) canvasHostWidth.set(nextW);
      }}
    >
      <View class="flex-row items-center justify-between px-6 py-3 border-b border-border/60 gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneIcon name="layout-dashboard" size={14} class="tint-ink-secondary" />
          <Text class="text-xs font-medium text-ink-secondary truncate tabular-nums" testID="table-dashboard-subtitle">
            {isZh()
              ? `${props.table.name} · 专属仪表盘（${props.records.length} 条记录）`
              : `${props.table.name} · Dashboard (${props.records.length} records)`}
          </Text>
          <If when={Boolean(aggregateError())}>
            <View
              testID="table-dashboard-agg-error"
              class="flex-row items-center gap-1 px-2 py-0.5 rounded-[5px] bg-warning/15 border border-warning/35"
            >
              <ToneIcon name="alert-circle" size={11} class="tint-warning shrink-0" />
              <Text class="text-xs text-warning truncate max-w-[220px]">
                {isZh() ? `聚合接口降级本地计算：${aggregateError()}` : `Local fallback: ${aggregateError()}`}
              </Text>
            </View>
          </If>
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
            <ToneButton label={t("home.editLayout")} variant="secondary" size="sm" testID="table-dashboard-edit-btn" onPress={() => editMode.set(true)} />
          </If>
          <If when={editMode()}>
            <ToneButton
              label={t("home.resetDefault")}
              variant="ghost"
              size="sm"
              testID="table-dashboard-reset-btn"
              onPress={() => void persistLayout(createDefaultTableDashboardLayout(props.table), t("home.layoutReset"))}
            />
            <ToneButton label={t("home.doneEditing")} variant="primary" size="sm" testID="table-dashboard-done-btn" onPress={() => editMode.set(false)} />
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

      <Scroll class="flex-1" contentClass="p-6 w-full">
        <View class="w-full" style={bentoContainerStyle()}>
          <If
            when={activeWidgets().length > 0}
            else={
              <View style={G2} testID="table-dashboard-empty" class="rounded-[18px] bg-surface border border-border/60 p-8 items-center gap-3">
                <Text class="text-sm font-medium text-foreground">
                  {isZh() ? "此仪表盘暂无卡片" : "No dashboard widgets yet"}
                </Text>
                <ToneButton label={t("home.addWidget")} variant="primary" size="sm" onPress={() => galleryOpen.set(true)} />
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
                if (cur) void persistLayout({ ...cur.layout, widgets: moveWidgetToCell(cur.layout.widgets, id, x, y, 4) });
              }}
              onResizeWidget={(id, size: WidgetSize) => {
                const cur = canvas();
                if (cur) void persistLayout({ ...cur.layout, widgets: resizeWidget(cur.layout.widgets, id, size, 4) });
              }}
              onSurfaceChange={(id, surface: WidgetSurface) => {
                const cur = canvas();
                if (cur) {
                  void persistLayout({
                    ...cur.layout,
                    widgets: cur.layout.widgets.map((w) => (w.id === id ? { ...w, appearance: { ...w.appearance, surface } } : w)),
                  });
                }
              }}
              onRemoveWidget={(id) => {
                const cur = canvas();
                if (!cur) return;
                const removed = cur.layout.widgets.find((w) => w.id === id);
                void persistLayout(
                  { ...cur.layout, widgets: packGrid(cur.layout.widgets.filter((w) => w.id !== id), 4) },
                  removed ? t("widget.removedToast", { title: removed.title || removed.source_id }) : undefined,
                );
              }}
              onShiftOrder={(id, delta) => {
                const cur = canvas();
                if (cur) void persistLayout({ ...cur.layout, widgets: shiftWidgetOrder(cur.layout.widgets, id, delta, 4) });
              }}
              onRetry={() => void loadDashboard(props.spaceId, props.table, props.records, false)}
            />
          </If>
        </View>
      </Scroll>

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
