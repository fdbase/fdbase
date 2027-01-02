/**
 * TableDashboardView — Full Feishu BI Dashboard view (14 widget types persisted in
 * `view.dashboard_config`, server scatter/wordcloud/grouped aggregate integration +
 * local fallback, plus backward-compatible helper re-exports).
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { dataRefreshTick, pushToast } from "../../lib/store";
import type {
  TableDashboardBiWidgetConfig,
  TableDashboardConfig,
  TableRecord,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import type { ExtendedFieldMeta } from "./tableContract";
import {
  buildBiWidgetAggregateRequest,
  createDefaultBiDashboardConfig,
  mergeAggregateResponseIntoBiData,
  normalizeDashboardConfig,
  type ResolvedBiWidgetData,
  resolveBiWidgetLocally,
} from "./tableDashboardBiHelpers";
import { BiWidgetCard, BiWidgetConfigDialog } from "./TableDashboardBiWidgets";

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
  dashboardConfig?: TableDashboardConfig | null;
  savedViews?: readonly TableSavedView[];
  onSaveDashboardConfig?: (next: TableDashboardConfig) => Promise<void> | void;
  onJumpToView?: (viewId: string | null, viewMode?: TableViewMode | null) => void;
}

const RECORD_DEBOUNCE_MS = 220;

function isZh(): boolean {
  return resolvedLocale() === "zh-CN";
}

export function TableDashboardView(props: TableDashboardViewProps): JSX.Element {
  const localConfig = signal<TableDashboardConfig>({ widgets: [] });
  const resolvedBiMap = signal<Record<string, ResolvedBiWidgetData>>({});
  const aggregateError = signal<string | null>(null);
  const refreshing = signal<boolean>(false);
  const editMode = signal<boolean>(false);
  const dialogOpen = signal<boolean>(false);
  const editingWidget = signal<TableDashboardBiWidgetConfig | null>(null);

  let loadedTableId: string | null = null;
  let lastRefreshTick = dataRefreshTick();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveSeq = 0;

  cleanup(() => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  });

  const activeWidgets = computed<TableDashboardBiWidgetConfig[]>(() => localConfig().widgets);

  const resolveAllWidgets = async (
    cfg: TableDashboardConfig,
    table: TableSchema,
    records: readonly TableRecord[],
  ) => {
    const seq = ++resolveSeq;
    aggregateError.set(null);

    const nextMap: Record<string, ResolvedBiWidgetData> = {};
    for (const w of cfg.widgets) {
      nextMap[w.id] = resolveBiWidgetLocally(table, records, w);
    }

    const errors: string[] = [];
    await Promise.all(
      cfg.widgets.map(async (w) => {
        const req = buildBiWidgetAggregateRequest(table, w);
        if (!req) return;
        try {
          const res = await apiClient.aggregateTable(table.id, req);
          nextMap[w.id] = mergeAggregateResponseIntoBiData(w, res, nextMap[w.id]);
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

    if (seq !== resolveSeq || props.table.id !== table.id) return;
    if (errors.length > 0) aggregateError.set(errors[0]);
    resolvedBiMap.set(nextMap);
  };

  effect(() => {
    const table = props.table;
    const extCfg = normalizeDashboardConfig(props.dashboardConfig);
    const tick = dataRefreshTick();

    if (loadedTableId !== table.id) {
      loadedTableId = table.id;
      lastRefreshTick = tick;
      const initial = extCfg ?? createDefaultBiDashboardConfig(table, props.fieldMetaByKey);
      localConfig.set(initial);
      void resolveAllWidgets(initial, table, props.records);
      return;
    }

    if (extCfg && JSON.stringify(extCfg) !== JSON.stringify(localConfig())) {
      localConfig.set(extCfg);
      void resolveAllWidgets(extCfg, table, props.records);
    }

    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      void resolveAllWidgets(localConfig(), table, props.records);
    }
  });

  effect(() => {
    const recs = props.records;
    const tbl = props.table;
    if (loadedTableId !== tbl.id) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void resolveAllWidgets(localConfig(), tbl, recs);
    }, RECORD_DEBOUNCE_MS);
  });

  const persistConfig = async (next: TableDashboardConfig, toastMsg?: string) => {
    localConfig.set(next);
    await resolveAllWidgets(next, props.table, props.records);
    await props.onSaveDashboardConfig?.(next);
    if (toastMsg) pushToast({ title: toastMsg, severity: "neutral" });
  };

  const handleSaveWidget = (widget: TableDashboardBiWidgetConfig) => {
    const cur = localConfig().widgets;
    const exists = cur.some((w) => w.id === widget.id);
    const nextWidgets = exists
      ? cur.map((w) => (w.id === widget.id ? widget : w))
      : [...cur, widget];
    void persistConfig(
      { widgets: nextWidgets },
      exists
        ? isZh() ? `已更新「${widget.title}」` : `Updated "${widget.title}"`
        : t("widget.addedToast", { title: widget.title }),
    );
  };

  const handleRemoveWidget = (id: string) => {
    const cur = localConfig().widgets;
    const target = cur.find((w) => w.id === id);
    void persistConfig(
      { widgets: cur.filter((w) => w.id !== id) },
      target ? t("widget.removedToast", { title: target.title }) : undefined,
    );
  };

  const handleManualRefresh = async () => {
    refreshing.set(true);
    try {
      await resolveAllWidgets(localConfig(), props.table, props.records);
    } finally {
      refreshing.set(false);
    }
  };

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="table-dashboard-view">
      {/* Toolbar */}
      <View class="flex-row items-center justify-between px-6 py-3 border-b border-border/60 gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneIcon name="layout-dashboard" size={14} class="tint-ink-secondary" />
          <Text class="text-sm font-medium text-ink-secondary truncate tabular-nums" testID="table-dashboard-subtitle">
            {isZh()
              ? `${props.table.name} · BI 仪表盘（${props.records.length} 条记录 · ${activeWidgets().length} 个组件）`
              : `${props.table.name} · BI Dashboard (${props.records.length} records · ${activeWidgets().length} widgets)`}
          </Text>
          <If when={Boolean(aggregateError())}>
            <View
              testID="table-dashboard-agg-error"
              class="flex-row items-center gap-1 px-2 py-0.5 rounded-[5px] bg-warning/15 border border-warning/35"
            >
              <ToneIcon name="alert-circle" size={12} class="tint-warning shrink-0" />
              <Text class="text-sm text-warning truncate max-w-[220px]">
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
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] disabled:opacity-50"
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
              onPress={() =>
                void persistConfig(
                  createDefaultBiDashboardConfig(props.table, props.fieldMetaByKey),
                  t("home.layoutReset"),
                )
              }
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
            onPress={() => {
              editingWidget.set(null);
              dialogOpen.set(true);
            }}
          />
        </View>
      </View>

      {/* BI Widget Grid */}
      <Scroll class="flex-1" contentClass="p-6 gap-4">
        <If
          when={activeWidgets().length > 0}
          else={
            <View
              style={G2}
              testID="table-dashboard-empty"
              class="rounded-[18px] bg-surface border border-border/60 p-8 items-center gap-3"
            >
              <Text class="text-base font-medium text-foreground">
                {isZh() ? "此仪表盘暂无卡片" : "No dashboard widgets yet"}
              </Text>
              <ToneButton
                label={t("home.addWidget")}
                variant="primary"
                size="sm"
                onPress={() => {
                  editingWidget.set(null);
                  dialogOpen.set(true);
                }}
              />
            </View>
          }
        >
          <View class="flex-row flex-wrap gap-4" testID="table-dashboard-bi-grid">
            <Each of={activeWidgets()} key={(w) => w.id}>
              {(widget) => {
                const resolved = () =>
                  resolvedBiMap()[widget().id] ??
                  resolveBiWidgetLocally(props.table, props.records, widget());
                return (
                  <BiWidgetCard
                    widget={widget()}
                    data={resolved()}
                    table={props.table}
                    records={props.records}
                    savedViews={props.savedViews}
                    editMode={editMode()}
                    onEdit={(w) => {
                      editingWidget.set(w);
                      dialogOpen.set(true);
                    }}
                    onRemove={handleRemoveWidget}
                    onJumpToView={props.onJumpToView}
                  />
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>

      <If when={dialogOpen()}>
        <BiWidgetConfigDialog
          open={dialogOpen()}
          table={props.table}
          savedViews={props.savedViews}
          initial={editingWidget()}
          onClose={() => dialogOpen.set(false)}
          onSave={handleSaveWidget}
        />
      </If>
    </View>
  );
}
