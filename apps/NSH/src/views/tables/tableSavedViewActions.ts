/**
 * tableSavedViewActions — Saved-view apply/reset/save/persist/delete handlers
 * extracted from `TableCanvas`.
 */
import type { DataTableSort } from "nsh/base";
import { t } from "../../lib/i18n";
import { activeSpaceId, currentUser, pushToast } from "../../lib/store";
import type {
  TableDashboardConfig,
  TableFormConfig,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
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
  ganttEndDateField: SignalBox<string | null>;
  hierarchyEnabled: SignalBox<boolean>;
  viewLocked: SignalBox<boolean>;
  viewOwnerUserId: SignalBox<string | null>;
  activeFormConfig: SignalBox<TableFormConfig | null>;
  activeDashboardConfig: SignalBox<TableDashboardConfig | null>;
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
    deps.ganttEndDateField.set(sv.end_date_field ?? null);
    deps.hierarchyEnabled.set(Boolean(sv.hierarchy_enabled));
    deps.viewLocked.set(Boolean(sv.locked));
    deps.viewOwnerUserId.set(sv.owner_user_id ?? null);
    deps.activeFormConfig.set(sv.form_config ?? null);
    deps.activeDashboardConfig.set(sv.dashboard_config ?? null);
    if (sv.frozen_columns) deps.frozenColumnKeys.set(sv.frozen_columns);
    const tbl = deps.activeTable();
    const hiddenSource = sv.hidden_fields ?? sv.hidden_columns;
    if (hiddenSource && tbl) {
      deps.hiddenColumnKeys.set(sanitizeHiddenColumnKeys(tbl.fields, hiddenSource));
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
    deps.ganttEndDateField.set(null);
    deps.hierarchyEnabled.set(false);
    deps.viewLocked.set(false);
    deps.viewOwnerUserId.set(null);
    deps.activeFormConfig.set(null);
    deps.activeDashboardConfig.set(null);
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
      hidden_fields: deps.hiddenColumnKeys(),
      hierarchy_enabled: deps.hierarchyEnabled(),
      locked: deps.viewLocked(),
      ...(deps.viewOwnerUserId() ? { owner_user_id: deps.viewOwnerUserId() } : {}),
      ...(deps.kanbanGroupByField() ? { kanban_group_by: deps.kanbanGroupByField() } : {}),
      ...(deps.calendarDateField() ? { calendar_date_field: deps.calendarDateField() } : {}),
      ...(deps.ganttEndDateField() ? { end_date_field: deps.ganttEndDateField() } : {}),
      ...(deps.activeFormConfig() ? { form_config: deps.activeFormConfig() } : {}),
      ...(deps.activeDashboardConfig() ? { dashboard_config: deps.activeDashboardConfig() } : {}),
    };
  };

  const upsertActiveViewPatch = async (patch: Partial<ExtendedTableSavedView>) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const activeId = deps.activeSavedViewId();
    const existing = activeId ? deps.savedViews().find((v) => v.id === activeId) : null;
    if (existing) {
      const updated = { ...buildCurrentViewPayload(existing.id, existing.name), ...patch };
      const next = deps.savedViews().map((v) => (v.id === existing.id ? updated : v));
      await deps.persistSavedViews(activeSpaceId(), tbl.id, next);
      return;
    }
    const created: ExtendedTableSavedView = {
      ...buildCurrentViewPayload(`sv-${Date.now().toString(36)}`, tbl.name),
      ...patch,
    };
    const next = [...deps.savedViews(), created];
    deps.activeSavedViewId.set(created.id);
    await deps.persistSavedViews(activeSpaceId(), tbl.id, next);
  };

  const handleToggleViewLock = () => {
    const next = !deps.viewLocked();
    deps.viewLocked.set(next);
    void upsertActiveViewPatch({ locked: next });
  };

  const handleTogglePersonalView = () => {
    const nextOwner = deps.viewOwnerUserId() ? null : (currentUser().id || "local-user");
    deps.viewOwnerUserId.set(nextOwner);
    void upsertActiveViewPatch({ owner_user_id: nextOwner });
  };

  const handleToggleHierarchy = () => {
    const next = !deps.hierarchyEnabled();
    deps.hierarchyEnabled.set(next);
    if (deps.activeSavedViewId()) {
      void upsertActiveViewPatch({ hierarchy_enabled: next });
    }
  };

  const handleSaveFormConfig = async (next: TableFormConfig) => {
    deps.activeFormConfig.set(next);
    await upsertActiveViewPatch({ viewMode: "form", kind: "form", form_config: next });
  };

  const handleSaveDashboardConfig = async (next: TableDashboardConfig) => {
    deps.activeDashboardConfig.set(next);
    await upsertActiveViewPatch({ viewMode: "dashboard", kind: "dashboard", dashboard_config: next });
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
    handleToggleViewLock,
    handleTogglePersonalView,
    handleToggleHierarchy,
    handleSaveFormConfig,
    handleSaveDashboardConfig,
  };
}
