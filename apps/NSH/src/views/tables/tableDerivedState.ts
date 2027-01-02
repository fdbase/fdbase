/**
 * tableDerivedState — Single-pass memoized computed projections for `TableCanvas`:
 * - Active & sibling table resolution + effective chrome metadata / breadcrumbs
 * - Memoized formula/rollup enrichment (`derivedBatch`)
 * - Combined legacy + advanced filter/sort/group-by pipelines
 * - Visible column ordering (hidden + frozen) and formatted `DataTable` columns/rows
 */
import { computed } from "nsh";
import type { DataTableColumn } from "nsh/base";
import { t } from "../../lib/i18n";
import type { TableField, TableRecord, TableSchema } from "../../lib/types";
import type { ChromeBreadcrumb, PageChromeMeta } from "../workspace/chrome/WorkspacePageChrome";
import {
  applyAdvancedTableQuery,
  type TableFilterGroup,
  type TableSortRule,
} from "../workspace/workspaceData";
import { formatStrongCellValue } from "./tableContract";
import { groupRecordsByConfig } from "./TableFilterSortBar";
import {
  computeTableDerivedBatch,
  type TableDerivedBatchResult,
} from "./tableFormulaEngine";
import { applyFrozenColumnOrder, getVisibleFields } from "./tableGridHelpers";
import type { TableCanvasState } from "./tableCanvasState";

export interface TableDerivedChromeGetters {
  getNodeMeta: () => PageChromeMeta | null | undefined;
  getExternalBreadcrumbs: () => ChromeBreadcrumb[] | null | undefined;
}

export function createTableDerivedState(
  state: TableCanvasState,
  getters: TableDerivedChromeGetters,
) {
  const activeTable = computed<TableSchema | null>(() => {
    const id = state.activeTableId();
    if (!id) return null;
    return state.tables().find((tb) => tb.id === id) ?? null;
  });

  const siblingTables = computed<TableSchema[]>(() => {
    const id = state.activeTableId();
    return state.tables().filter((tb) => tb.id !== id);
  });

  const effectiveIcon = computed<string | null>(() => {
    const meta = getters.getNodeMeta();
    if (meta && meta.icon !== undefined) return meta.icon ?? null;
    return state.localIcon();
  });

  const effectiveCoverUrl = computed<string | null>(() => {
    const meta = getters.getNodeMeta();
    if (meta && meta.coverUrl !== undefined) {
      return meta.coverUrl ?? null;
    }
    return state.localCoverUrl();
  });

  const effectiveCoverPosition = computed<number>(() => {
    const meta = getters.getNodeMeta();
    if (meta && typeof meta.coverPosition === "number") {
      return meta.coverPosition;
    }
    return state.localCoverPosition();
  });

  const effectiveIsPinned = computed<boolean>(() => {
    const meta = getters.getNodeMeta();
    if (meta && typeof meta.isPinned === "boolean") {
      return meta.isPinned;
    }
    return state.localIsPinned();
  });

  const tableBreadcrumbs = computed<ChromeBreadcrumb[]>(() => {
    const external = getters.getExternalBreadcrumbs();
    if (external && external.length > 0) {
      return external;
    }
    const tbl = activeTable();
    if (!tbl) return [];
    return [
      { id: "tables-root", title: t("tables.title") },
      { id: tbl.id, title: tbl.name, icon: effectiveIcon() ?? "icon:table-2" },
    ];
  });

  const derivedBatch = computed<TableDerivedBatchResult>(() => {
    const tbl = activeTable();
    if (!tbl) return { enrichedRecords: [], computedCellMap: new Map() };
    return computeTableDerivedBatch(
      state.records(),
      tbl.fields,
      state.fieldMetaByKey(),
      state.relatedRecordsByTable(),
    );
  });

  const effectiveFilterGroup = computed<TableFilterGroup | null>(() => {
    const base = state.advancedFilterGroup();
    const legacyField = state.filterFieldKey() === "__all__" ? "" : state.filterFieldKey();
    const legacyVal = state.filterValueCommitted().trim();
    if (!legacyField || !legacyVal) return base;
    const legacyCond = { field: legacyField, op: "contains" as const, value: legacyVal };
    if (!base || base.conditions.length === 0) {
      return { op: "and", conditions: [legacyCond] };
    }
    return { op: "and", conditions: [legacyCond, base] };
  });

  const effectiveSorts = computed<TableSortRule[]>(() => {
    const adv = state.advancedSorts();
    if (adv.length > 0) return adv;
    const sort = state.tableSort();
    if (sort?.key && sort.direction) {
      return [{ field: sort.key, dir: sort.direction === "descending" ? "desc" : "asc" }];
    }
    return [];
  });

  const visibleRecords = computed<TableRecord[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return applyAdvancedTableQuery(derivedBatch().enrichedRecords, tbl.fields, {
      query: state.searchCommitted(),
      filterGroup: effectiveFilterGroup(),
      sorts: effectiveSorts(),
    });
  });

  const groupedGridSections = computed(() => {
    const tbl = activeTable();
    const gb = state.groupByConfig();
    if (!tbl || !gb?.field) return [];
    return groupRecordsByConfig(visibleRecords(), tbl.fields, gb);
  });

  const selectedGridRecord = computed<TableRecord | null>(() => {
    const idx = state.selectedRowIndex();
    if (idx === null) return null;
    return visibleRecords()[idx] ?? null;
  });

  const visibleFields = computed<TableField[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    const shown = getVisibleFields(tbl.fields, state.hiddenColumnKeys());
    return applyFrozenColumnOrder(shown, state.frozenColumnKeys());
  });

  const dataTableColumns = computed<DataTableColumn[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    const widths = state.columnWidths();
    const fields = visibleFields();
    return fields.map((field, index) => ({
      key: field.key,
      title: field.name,
      width: widths[`${tbl.id}:${field.key}`] ?? Math.max(field.width ?? 150, 120),
      minWidth: 100,
      maxWidth: 520,
      grow: index === 0 ? 2 : 1,
      fitPadding: 24,
      sortable: false,
      resizable: true,
      align: field.type === "number" ? "end" : "start",
      headerClass: "px-2 text-sm font-medium text-ink-secondary",
      cellClass:
        field.type === "number"
          ? "px-0 text-base text-foreground tabular-nums"
          : "px-0 text-base text-foreground",
    }));
  });

  const dataTableRows = computed<Record<string, string>[]>(() => {
    const tbl = activeTable();
    const fields = visibleFields();
    if (!tbl || fields.length === 0) return [];
    const metaMap = state.fieldMetaByKey();
    const relMap = state.relatedRecordsByTable();
    const members = state.spaceMembers();
    const computedMap = derivedBatch().computedCellMap;
    return visibleRecords().map((rec) => {
      const row: Record<string, string> = {};
      for (const field of fields) {
        const cached = computedMap.get(`${rec.id}:${field.key}`);
        if (cached) {
          row[field.key] = cached.display;
        } else {
          row[field.key] = formatStrongCellValue(field, rec.cells[field.key], {
            meta: metaMap[field.key],
            spaceMembers: members,
            relatedRecordsByTable: relMap,
          });
        }
      }
      return row;
    });
  });

  const activeInlineField = computed<TableField | null>(() => {
    const tbl = activeTable();
    if (!tbl || tbl.fields.length === 0) return null;
    const key = state.inlineFieldKey();
    return tbl.fields.find((f) => f.key === key) ?? tbl.fields[0] ?? null;
  });

  const hasMoreRecords = computed<boolean>(() => state.records().length < state.recordsTotal());

  return {
    activeTable,
    siblingTables,
    effectiveIcon,
    effectiveCoverUrl,
    effectiveCoverPosition,
    effectiveIsPinned,
    tableBreadcrumbs,
    derivedBatch,
    effectiveFilterGroup,
    effectiveSorts,
    visibleRecords,
    groupedGridSections,
    selectedGridRecord,
    visibleFields,
    dataTableColumns,
    dataTableRows,
    activeInlineField,
    hasMoreRecords,
  };
}

export type TableDerivedState = ReturnType<typeof createTableDerivedState>;
