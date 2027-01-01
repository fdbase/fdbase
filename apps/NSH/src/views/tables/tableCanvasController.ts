/**
 * tableCanvasController — Orchestrates all `TableCanvas` side effects, persistence,
 * data loading, record/field/table CRUD, row drawer lifecycle, grid interaction,
 * Feishu actions, saved views, and CSV/Obsidian import/export.
 *
 * Called synchronously inside `TableCanvas(props)` so `effect(...)` and `cleanup(...)`
 * bind directly to the component's reactive owner without top-level `props.*` snapshots.
 */
import { cleanup, effect } from "nsh";
import { activeSpaceId, dataRefreshTick, newItemRequest } from "../../lib/store";
import type { TableCanvasState } from "./tableCanvasState";
import { createTableCrudActions } from "./tableCrudActions";
import {
  createTableDataLoader,
  deleteTableSessionCache,
  writeTableSessionCache,
} from "./tableDataLoader";
import type { TableDerivedState } from "./tableDerivedState";
import { createTableExportActions } from "./tableExportActions";
import {
  createTableFeishuActions,
  createTableRecordPatcher,
} from "./tableFeishuActions";
import { createTableFieldActions } from "./tableFieldActions";
import { createTableGridInteraction } from "./tableGridInteraction";
import { createRelationLinkOpener } from "./tableRelationLink";
import { createTableRowDrawerActions } from "./tableRowDrawerActions";
import { createTableSavedViewActions } from "./tableSavedViewActions";
import { createTableStoragePrefs } from "./tableStoragePrefs";

export interface TableCanvasControllerGetters {
  getTableId: () => string | null;
  getHideSidebar: () => boolean;
  getOnSelectTableId: () => ((tableId: string) => void) | undefined;
  getOnUpdateNodeMeta: () =>
    | ((patch: {
        icon?: string | null;
        cover_url?: string | null;
        cover_position?: number;
        is_pinned?: boolean;
      }) => void)
    | undefined;
}

export function createTableCanvasController(
  state: TableCanvasState,
  derived: TableDerivedState,
  getters: TableCanvasControllerGetters,
) {
  const storagePrefs = createTableStoragePrefs({
    ...state,
    ...derived,
    onFieldMetaCached: (spaceId, tableId, fieldMeta) =>
      writeTableSessionCache(spaceId, tableId, { fieldMeta }),
    ensureRelatedRecords: (targetTableId) => dataLoader.ensureRelatedRecords(targetTableId),
    getOnUpdateNodeMeta: getters.getOnUpdateNodeMeta,
  });

  const dataLoader = createTableDataLoader({
    ...state,
    ...derived,
    getPropTableId: getters.getTableId,
    getOnSelectTableId: getters.getOnSelectTableId,
    onTableLoadStartPrefs: (spaceId, tableId) => {
      state.ganttEndDateField.set(null);
      state.hierarchyEnabled.set(false);
      state.viewLocked.set(false);
      state.viewOwnerUserId.set(null);
      state.activeFormConfig.set(null);
      state.activeDashboardConfig.set(null);
      void storagePrefs.loadFrozenColumnsForTable(spaceId, tableId);
      void storagePrefs.loadPropertyOrderForTable(spaceId, tableId);
      void storagePrefs.loadLocalTableChrome(tableId);
    },
    onTableLoadedHydratePrefs: (spaceId, tableId, fields, views) => {
      void storagePrefs.loadSavedViewsForTable(spaceId, tableId, views);
      void storagePrefs.hydrateFieldMetaFromFields(spaceId, tableId, fields);
      void storagePrefs.loadHiddenColumnsForTable(spaceId, tableId, fields);
    },
  });

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void _tick;
    void Promise.resolve().then(() => {
      void storagePrefs.loadRowPageMode(spaceId);
      void dataLoader.loadSpaceMembersForSpace(spaceId);
      void dataLoader.loadTablesForSpace(spaceId);
    });
  });

  effect(() => {
    const targetId = getters.getTableId();
    if (!targetId) return;
    if (state.activeTableId() === targetId) return;
    const matched = state.tables().find((tb) => tb.id === targetId);
    if (matched) {
      void Promise.resolve().then(() => {
        if (state.activeTableId() === targetId) return;
        dataLoader.selectTable(matched, false);
      });
    }
  });

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "tables" || (req.route === "workspace" && getters.getHideSidebar())) {
        void Promise.resolve().then(() => {
          if (derived.activeTable()) {
            state.createRecTitle.set("");
            state.createRecStatus.set("");
            state.createRecError.set(null);
            state.createRecOpen.set(true);
          } else {
            state.createTableName.set("");
            state.createTableError.set(null);
            state.createTableOpen.set(true);
          }
        });
      }
    }
  });

  const patchRecordSafely = createTableRecordPatcher({
    ...state,
    ...derived,
    onRecordsCached: (spaceId, tableId, nextRecords) =>
      writeTableSessionCache(spaceId, tableId, { records: nextRecords }),
    reloadTable: (tableId) => dataLoader.loadRecordsForTable(tableId),
  });

  const fieldActions = createTableFieldActions({
    ...state,
    ...derived,
    persistFieldMeta: storagePrefs.persistFieldMeta,
    persistHiddenColumns: storagePrefs.persistHiddenColumns,
    persistFrozenColumns: storagePrefs.persistFrozenColumns,
    ensureRelatedRecords: dataLoader.ensureRelatedRecords,
  });

  const rowDrawerActions = createTableRowDrawerActions({
    ...state,
    ...derived,
    patchRecordSafely,
  });
  cleanup(() => rowDrawerActions.dispose());

  const gridInteraction = createTableGridInteraction({
    ...state,
    ...derived,
    getDataTableRef: () => state.dataTableRef.current,
    patchRecordSafely,
  });

  const crudActions = createTableCrudActions({
    ...state,
    ...derived,
    selectTable: dataLoader.selectTable,
    patchRecordSafely,
    onRecordsCached: (spaceId, tableId, nextRecords, total) =>
      writeTableSessionCache(spaceId, tableId, { records: nextRecords, total }),
    onTableDeletedFromCache: (spaceId, tableId) => deleteTableSessionCache(spaceId, tableId),
  });
  cleanup(() => crudActions.dispose());

  const feishuActions = createTableFeishuActions({
    ...state,
    ...derived,
    onRecordsCached: (spaceId, tableId, nextRecords, total) =>
      writeTableSessionCache(spaceId, tableId, { records: nextRecords, total }),
  });

  const savedViewActions = createTableSavedViewActions({
    ...state,
    ...derived,
    persistSavedViews: storagePrefs.persistSavedViews,
  });

  const exportActions = createTableExportActions({
    activeTable: derived.activeTable,
    fieldMetaByKey: state.fieldMetaByKey,
    enrichedRecords: () => derived.derivedBatch().enrichedRecords,
    drawerRecord: state.drawerRecord,
    drawerDraftCells: state.drawerDraftCells,
    getRowMarkdown: () => state.rowEditorSession.getMarkdown(),
    setImporting: (importing) => state.importingRecords.set(importing),
    reloadRecords: dataLoader.loadRecordsForTable,
  });

  const openRelationLink = createRelationLinkOpener({
    tables: state.tables,
    selectTable: dataLoader.selectTable,
  });

  const openFieldManager = () => {
    fieldActions.resetFieldDialogDraft();
    state.fieldDialogOpen.set(true);
  };

  const openRenameTable = () => {
    const tbl = derived.activeTable();
    if (!tbl) return;
    state.renameTableName.set(tbl.name);
    state.renameTableError.set(null);
    state.renameTableOpen.set(true);
  };

  return {
    ...storagePrefs,
    ...dataLoader,
    patchRecordSafely,
    ...fieldActions,
    ...rowDrawerActions,
    ...gridInteraction,
    ...crudActions,
    ...feishuActions,
    ...savedViewActions,
    ...exportActions,
    openRelationLink,
    openFieldManager,
    openRenameTable,
  };
}

export type TableCanvasController = ReturnType<typeof createTableCanvasController>;
