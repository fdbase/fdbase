/**
 * tableDataLoader — Session cache, paginated records loader (stale-switch guarded),
 * space tables/members/related-records loading, table selection, and sequence-tracked
 * optimistic record patching extracted from `TableCanvas`.
 */
import type { DataTableSelection, DataTableSort } from "nsh/base";
import { ApiError, apiClient } from "../../lib/api";
import { resolvedLocale } from "../../lib/i18n";
import { activeRouteParams, activeSpaceId, currentUser, pushToast } from "../../lib/store";
import type {
  TableField,
  TableRecord,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
import type {
  TableFilterGroup,
  TableGroupByConfig,
  TableSortRule,
} from "../workspace/workspaceData";
import type {
  ExtendedFieldMeta,
  ExtendedTableSavedView,
  SpaceMemberOption,
} from "./tableContract";
import type { GridCellRange } from "./TableGridCellEditor";
import type { GridCellCoord } from "./tableGridHelpers";
import type { SignalRW } from "./tableRowDrawerActions";

export const PAGE_SIZE = 100;

export interface TableSessionCacheEntry {
  schema?: TableSchema;
  records: TableRecord[];
  total: number;
  fieldMeta: Record<string, ExtendedFieldMeta>;
}

/** Module-level cache so switching between pages and tables in WorkspaceView restores state instantaneously. */
const tableSessionCache = new Map<string, TableSessionCacheEntry>();

export function tableCacheKey(spaceId: string, tableId: string): string {
  return `${spaceId}:${tableId}`;
}

export function writeTableSessionCache(
  spaceId: string,
  tableId: string,
  patch: Partial<TableSessionCacheEntry>,
): void {
  const key = tableCacheKey(spaceId, tableId);
  const prev = tableSessionCache.get(key) ?? { records: [], total: 0, fieldMeta: {} };
  tableSessionCache.set(key, { ...prev, ...patch });
}

export function deleteTableSessionCache(spaceId: string, tableId: string): void {
  tableSessionCache.delete(tableCacheKey(spaceId, tableId));
}

export interface TableDataLoaderDeps {
  activeTable: () => TableSchema | null;
  activeTableId: SignalRW<string | null>;
  tables: SignalRW<TableSchema[]>;
  records: SignalRW<TableRecord[]>;
  recordsTotal: SignalRW<number>;
  loading: SignalRW<boolean>;
  loadingMore: SignalRW<boolean>;
  viewMode: SignalRW<TableViewMode>;
  savedViews: SignalRW<ExtendedTableSavedView[]>;
  activeSavedViewId: SignalRW<string | null>;
  fieldMetaByKey: SignalRW<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable: SignalRW<Record<string, TableRecord[]>>;
  spaceMembers: SignalRW<SpaceMemberOption[]>;
  tableSort: SignalRW<DataTableSort | null>;
  tableSelection: SignalRW<DataTableSelection | null>;
  selectedRowIndex: SignalRW<number | null>;
  inlineBarOpen: SignalRW<boolean>;
  inlineFieldKey: SignalRW<string>;
  focusedCell: SignalRW<GridCellCoord | null>;
  selectionRange: SignalRW<GridCellRange | null>;
  editingCell: SignalRW<GridCellCoord | null>;
  editSeedText: SignalRW<string | null>;
  filterFieldKey: SignalRW<string>;
  filterValueRaw: SignalRW<string>;
  filterValueCommitted: SignalRW<string>;
  searchRaw: SignalRW<string>;
  searchCommitted: SignalRW<string>;
  advancedFilterGroup: SignalRW<TableFilterGroup | null>;
  advancedSorts: SignalRW<TableSortRule[]>;
  groupByConfig: SignalRW<TableGroupByConfig | null>;
  kanbanGroupByField: SignalRW<string | null>;
  calendarDateField: SignalRW<string | null>;
  getPropTableId: () => string | null;
  getOnSelectTableId: () => ((tableId: string) => void) | undefined;
  onTableLoadedHydratePrefs: (
    spaceId: string,
    tableId: string,
    fields: TableField[],
    views?: TableSavedView[],
  ) => void;
  onTableLoadStartPrefs: (spaceId: string, tableId: string) => void;
}

export function createTableDataLoader(deps: TableDataLoaderDeps) {
  const zh = () => resolvedLocale() === "zh-CN";
  let tableLoadSeq = 0;
  let spaceLoadSeq = 0;
  const relatedLoadingIds = new Set<string>();

  const loadSpaceMembersForSpace = async (spaceId: string) => {
    try {
      const raw = await apiClient.get<
        Array<{
          user_id?: string;
          id?: string;
          display_name?: string;
          name?: string;
          email?: string;
          role?: string;
        }>
      >(`/api/v1/spaces/${encodeURIComponent(spaceId)}/members`);
      if (Array.isArray(raw) && raw.length > 0) {
        deps.spaceMembers.set(
          raw.map((m, idx) => ({
            id: String(m.user_id ?? m.id ?? `m-${idx}`),
            name: String(m.display_name ?? m.name ?? m.email ?? `Member ${idx + 1}`),
            email: m.email,
            role: m.role,
          })),
        );
        return;
      }
    } catch {
      // Fallback to signed-in user when space members endpoint is unavailable
    }
    const me = currentUser();
    deps.spaceMembers.set([
      {
        id: me.id || "local-user",
        name: me.name || me.email || "Me",
        email: me.email,
        role: me.role,
      },
    ]);
  };

  const ensureRelatedRecords = (targetTableId: string) => {
    if (!targetTableId) return;
    if (targetTableId === deps.activeTableId()) {
      deps.relatedRecordsByTable.update((prev) => ({ ...prev, [targetTableId]: deps.records() }));
      return;
    }
    if (deps.relatedRecordsByTable()[targetTableId] || relatedLoadingIds.has(targetTableId)) return;
    relatedLoadingIds.add(targetTableId);

    const existingSchema = deps.tables().find((tb) => tb.id === targetTableId);
    const schemaPromise =
      existingSchema && existingSchema.fields.length === 0
        ? apiClient.getTable(targetTableId).then((detail) => {
            deps.tables.update((list) => list.map((tb) => (tb.id === detail.id ? detail : tb)));
          })
        : Promise.resolve();

    void Promise.all([
      schemaPromise,
      apiClient.listTableRecords(targetTableId, { limit: PAGE_SIZE, offset: 0 }).then((res) => {
        deps.relatedRecordsByTable.update((prev) => ({
          ...prev,
          [targetTableId]: res.records ?? [],
        }));
      }),
    ])
      .catch((err) => {
        const status = err instanceof ApiError ? err.status : undefined;
        if (status !== 404) {
          pushToast({
            title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
            severity: "danger",
          });
        }
      })
      .finally(() => {
        relatedLoadingIds.delete(targetTableId);
      });
  };

  const loadRecordsForTable = async (tableId: string, serverViews?: TableSavedView[]) => {
    const seq = ++tableLoadSeq;
    const spaceId = activeSpaceId();
    const cached = tableSessionCache.get(tableCacheKey(spaceId, tableId));

    if (cached) {
      if (cached.schema) {
        deps.tables.update((list) =>
          list.map((tb) => (tb.id === tableId ? cached.schema! : tb)),
        );
      }
      deps.records.set(cached.records);
      deps.recordsTotal.set(cached.total);
      deps.fieldMetaByKey.set(cached.fieldMeta);
    } else {
      deps.loading.set(true);
    }

    deps.tableSelection.set(null);
    deps.selectedRowIndex.set(null);
    deps.inlineBarOpen.set(false);
    deps.focusedCell.set(null);
    deps.selectionRange.set(null);
    deps.editingCell.set(null);
    deps.editSeedText.set(null);

    deps.onTableLoadStartPrefs(spaceId, tableId);

    try {
      // Single GET /tables/{id} + paginated GET /tables/{id}/records?limit=100&offset=0 in parallel
      const [detailRes, recsRes] = await Promise.all([
        apiClient.getTable(tableId).catch((err) => {
          const existing = deps.tables().find((tb) => tb.id === tableId);
          if (existing && existing.fields.length > 0) return existing;
          throw err;
        }),
        apiClient.listTableRecords(tableId, { limit: PAGE_SIZE, offset: 0 }),
      ]);

      // Guard against stale async completion after switching tables
      if (seq !== tableLoadSeq || deps.activeTableId() !== tableId) return;

      deps.tables.update((list) =>
        list.some((tb) => tb.id === detailRes.id)
          ? list.map((tb) => (tb.id === detailRes.id ? detailRes : tb))
          : [detailRes, ...list],
      );
      deps.inlineFieldKey.set(detailRes.fields[0]?.key ?? "");

      const nextRecords = recsRes.records ?? [];
      const nextTotal = typeof recsRes.total === "number" ? recsRes.total : nextRecords.length;
      deps.records.set(nextRecords);
      deps.recordsTotal.set(nextTotal);
      writeTableSessionCache(spaceId, tableId, {
        schema: detailRes,
        records: nextRecords,
        total: nextTotal,
      });

      deps.onTableLoadedHydratePrefs(
        spaceId,
        tableId,
        detailRes.fields,
        detailRes.views ?? serverViews,
      );
    } catch (err) {
      if (seq !== tableLoadSeq || deps.activeTableId() !== tableId) return;
      deps.records.set([]);
      deps.recordsTotal.set(0);
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
        severity: "danger",
      });
    } finally {
      if (seq === tableLoadSeq && deps.activeTableId() === tableId) {
        deps.loading.set(false);
      }
    }
  };

  const handleLoadMoreRecords = async () => {
    const tbl = deps.activeTable();
    if (!tbl || deps.loadingMore()) return;
    const currentCount = deps.records().length;
    if (currentCount >= deps.recordsTotal()) return;
    const tableId = tbl.id;
    const seq = tableLoadSeq;
    deps.loadingMore.set(true);
    try {
      const res = await apiClient.listTableRecords(tableId, {
        limit: PAGE_SIZE,
        offset: currentCount,
      });
      if (seq !== tableLoadSeq || deps.activeTableId() !== tableId) return;
      const existingIds = new Set(deps.records().map((r) => r.id));
      const appended = (res.records ?? []).filter((r) => !existingIds.has(r.id));
      const merged = [...deps.records(), ...appended];
      const nextTotal = typeof res.total === "number" ? res.total : merged.length;
      deps.records.set(merged);
      deps.recordsTotal.set(nextTotal);
      writeTableSessionCache(activeSpaceId(), tableId, { records: merged, total: nextTotal });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
        severity: "danger",
      });
    } finally {
      deps.loadingMore.set(false);
    }
  };

  const loadTablesForSpace = async (spaceId: string) => {
    const seq = ++spaceLoadSeq;
    deps.loading.set(true);
    let list: TableSchema[] = [];
    try {
      const res = await apiClient.listTables(spaceId);
      if (seq !== spaceLoadSeq) return;
      // Preserve already-fetched full schemas from cache so fields don't blank during refresh
      list = (res.tables ?? []).map((summary) => {
        const cached = tableSessionCache.get(tableCacheKey(spaceId, summary.id));
        return cached?.schema ? { ...summary, fields: cached.schema.fields } : summary;
      });
    } catch (err) {
      if (seq !== spaceLoadSeq) return;
      list = [];
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
        severity: "danger",
      });
    }
    const propTableId = deps.getPropTableId();
    const routeTableId = activeRouteParams().tableId;
    const currentId = deps.activeTableId();
    const chosen =
      (propTableId ? list.find((tb) => tb.id === propTableId) : null) ??
      (routeTableId ? list.find((tb) => tb.id === routeTableId) : null) ??
      (currentId ? list.find((tb) => tb.id === currentId) : null) ??
      list[0] ??
      null;
    if (chosen) {
      // Set activeTableId BEFORE tables.set(list) so the controlled `props.tableId` effect
      // does not fire a redundant second loadRecordsForTable(chosen.id).
      deps.activeTableId.set(chosen.id);
      deps.tables.set(list);
      deps.viewMode.set(chosen.default_view ?? "grid");
      deps.inlineFieldKey.set(chosen.fields[0]?.key ?? "");
      await loadRecordsForTable(chosen.id, chosen.views);
    } else {
      deps.activeTableId.set(null);
      deps.tables.set(list);
      deps.records.set([]);
      deps.recordsTotal.set(0);
      deps.savedViews.set([]);
      deps.loading.set(false);
    }
  };

  const selectTable = (tbl: TableSchema, notifyParent = true) => {
    deps.activeTableId.set(tbl.id);
    deps.viewMode.set(tbl.default_view ?? "grid");
    deps.tableSort.set(null);
    deps.selectedRowIndex.set(null);
    deps.inlineBarOpen.set(false);
    deps.inlineFieldKey.set(tbl.fields[0]?.key ?? "");
    deps.filterFieldKey.set("__all__");
    deps.filterValueRaw.set("");
    deps.filterValueCommitted.set("");
    deps.searchRaw.set("");
    deps.searchCommitted.set("");
    deps.advancedFilterGroup.set(null);
    deps.advancedSorts.set([]);
    deps.groupByConfig.set(null);
    deps.kanbanGroupByField.set(null);
    deps.calendarDateField.set(null);
    deps.activeSavedViewId.set(null);
    if (notifyParent) deps.getOnSelectTableId()?.(tbl.id);
    void loadRecordsForTable(tbl.id, tbl.views);
  };

  return {
    loadSpaceMembersForSpace,
    ensureRelatedRecords,
    loadRecordsForTable,
    handleLoadMoreRecords,
    loadTablesForSpace,
    selectTable,
  };
}
