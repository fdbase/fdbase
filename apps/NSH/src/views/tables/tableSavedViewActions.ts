/**
 * tableSavedViewActions — Saved-view apply/reset/save/persist/delete handlers
 * extracted from `TableCanvas`.
 */
import type { DataTableSort } from "nsh/base";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { TableSavedView, TableSchema, TableViewMode } from "../../lib/types";
import { animateLayout } from "../../ui";
import type {
  TableFilterGroup,
  TableGroupByConfig,
  TableSortRule,
} from "../workspace/workspaceData";
import type { ExtendedTableSavedView } from "./tableContract";
import { sanitizeHiddenColumnKeys } from "./tableGridHelpers";

interface SignalBox<T> {
  (): T;
  set(v: T): void;
}

export interface TableSavedViewDeps {
  activeTable: () => TableSchema | null;
  effectiveSorts: () => TableSortRule[];
  savedViews: SignalBox<ExtendedTableSavedView[]>;
  activeSavedViewId: SignalBox<string | null>;
  viewMode: SignalBox<TableViewMode>;
  filterBarOpen: SignalBox<boolean>;
  filterFieldKey: SignalBox<string>;
  filterValueRaw: SignalBox<string>;
  filterValueCommitted: SignalBox<string>;
  searchRaw: SignalBox<string>;
  searchCommitted: SignalBox<string>;
  advancedFilterGroup: SignalBox<TableFilterGroup | null>;
  advancedSorts: SignalBox<TableSortRule[]>;
  groupByConfig: SignalBox<TableGroupByConfig | null>;
  kanbanGroupByField: SignalBox<string | null>;
  calendarDateField: SignalBox<string | null>;
  frozenColumnKeys: SignalBox<string[]>;
  hiddenColumnKeys: SignalBox<string[]>;
  tableSort: SignalBox<DataTableSort | null>;
  saveViewDialogOpen: SignalBox<boolean>;
  saveViewName: SignalBox<string>;
  saveViewError: SignalBox<string | null>;
  persistSavedViews: (
    spaceId: string,
    tableId: string,
    next: ExtendedTableSavedView[],
  ) => Promise<void>;
}

export function createTableSavedViewActions(deps: TableSavedViewDeps) {
  const handleApplySavedView = (sv: ExtendedTableSavedView) => {
    animateLayout(150);
    deps.activeSavedViewId.set(sv.id);
    deps.viewMode.set(sv.viewMode);
    deps.filterFieldKey.set(sv.filterField || "__all__");
    deps.filterValueRaw.set(sv.filterValue || "");
    deps.filterValueCommitted.set(sv.filterValue || "");
    deps.searchRaw.set(sv.searchQuery || "");
    deps.searchCommitted.set(sv.searchQuery || "");
    deps.advancedFilterGroup.set(sv.filter_group ?? null);
    deps.advancedSorts.set(sv.sorts ?? []);
    deps.groupByConfig.set(sv.group_by ?? null);
    deps.kanbanGroupByField.set(sv.kanban_group_by ?? null);
    deps.calendarDateField.set(sv.calendar_date_field ?? null);
    if (sv.frozen_columns) deps.frozenColumnKeys.set(sv.frozen_columns);
    const tbl = deps.activeTable();
    if (sv.hidden_columns && tbl) {
      deps.hiddenColumnKeys.set(sanitizeHiddenColumnKeys(tbl.fields, sv.hidden_columns));
    }
    const primarySort = sv.sorts?.[0];
    deps.tableSort.set(
      primarySort
        ? {
            key: primarySort.field,
            direction: primarySort.dir === "desc" ? "descending" : "ascending",
          }
        : sv.sortKey && sv.sortDirection
          ? { key: sv.sortKey, direction: sv.sortDirection }
          : null,
    );
    if (
      sv.filterField !== "__all__" ||
      sv.filterValue ||
      sv.searchQuery ||
      (sv.filter_group && sv.filter_group.conditions.length > 0) ||
      (sv.sorts && sv.sorts.length > 0) ||
      sv.group_by?.field
    ) {
      deps.filterBarOpen.set(true);
    }
  };

  const handleResetToDefaultView = () => {
    animateLayout(150);
    deps.activeSavedViewId.set(null);
    deps.viewMode.set(deps.activeTable()?.default_view ?? "grid");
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
    deps.tableSort.set(null);
  };

  const buildCurrentViewPayload = (id: string, name: string): ExtendedTableSavedView => {
    const sort = deps.tableSort();
    const advSorts = deps.effectiveSorts();
    const currentMode = deps.viewMode();
    return {
      id,
      name,
      viewMode: currentMode,
      kind: currentMode,
      filterField: deps.filterFieldKey(),
      filterValue: deps.filterValueCommitted() || deps.filterValueRaw(),
      searchQuery: deps.searchCommitted() || deps.searchRaw(),
      sortKey: advSorts[0]?.field ?? sort?.key ?? null,
      sortDirection: advSorts[0]
        ? advSorts[0].dir === "desc"
          ? "descending"
          : "ascending"
        : (sort?.direction ?? null),
      filter_group: deps.advancedFilterGroup(),
      sorts: advSorts,
      group_by: deps.groupByConfig(),
      frozen_columns: deps.frozenColumnKeys(),
      hidden_columns: deps.hiddenColumnKeys(),
      ...(deps.kanbanGroupByField() ? { kanban_group_by: deps.kanbanGroupByField() } : {}),
      ...(deps.calendarDateField() ? { calendar_date_field: deps.calendarDateField() } : {}),
    };
  };

  const handlePersistCurrentAdvancedView = () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const activeId = deps.activeSavedViewId();
    if (activeId) {
      const existing = deps.savedViews().find((v) => v.id === activeId);
      if (existing) {
        const updated = buildCurrentViewPayload(existing.id, existing.name);
        const next = deps.savedViews().map((v) => (v.id === existing.id ? updated : v));
        void deps.persistSavedViews(activeSpaceId(), tbl.id, next);
        pushToast({
          title: t("tables.savedViews.savedToast", { name: existing.name }),
          severity: "success",
        });
        return;
      }
    }
    deps.saveViewName.set("");
    deps.saveViewError.set(null);
    deps.saveViewDialogOpen.set(true);
  };

  const handleConfirmSaveView = () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const name = deps.saveViewName().trim();
    if (!name) {
      deps.saveViewError.set(t("tables.savedViews.enterName"));
      return;
    }
    const created = buildCurrentViewPayload(`sv-${Date.now().toString(36)}`, name);
    const next = [...deps.savedViews(), created];
    void deps.persistSavedViews(activeSpaceId(), tbl.id, next);
    deps.activeSavedViewId.set(created.id);
    deps.saveViewDialogOpen.set(false);
    deps.saveViewName.set("");
    deps.saveViewError.set(null);
    pushToast({ title: t("tables.savedViews.savedToast", { name }), severity: "success" });
  };

  const handleDeleteSavedView = (sv: TableSavedView) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const next = deps.savedViews().filter((v) => v.id !== sv.id);
    void deps.persistSavedViews(activeSpaceId(), tbl.id, next);
    if (deps.activeSavedViewId() === sv.id) deps.activeSavedViewId.set(null);
    pushToast({ title: t("tables.savedViews.deletedToast", { name: sv.name }), severity: "neutral" });
  };

  return {
    handleApplySavedView,
    handleResetToDefaultView,
    handlePersistCurrentAdvancedView,
    handleConfirmSaveView,
    handleDeleteSavedView,
  };
}
