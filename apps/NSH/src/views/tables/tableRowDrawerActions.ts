/**
 * tableRowDrawerActions — Row-as-Page drawer lifecycle (open, debounced live cell sync,
 * zero-data-loss flush on close/Escape, explicit save, and table-bound undo delete).
 */
import type { DataTableSelection, RichEditorSession } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { pushToast, toastUndo } from "../../lib/store";
import type { TableCellValue, TableRecord, TableSchema } from "../../lib/types";
import { animateLayout } from "../../ui";
import { getRecordTitle } from "../workspace/workspaceData";
import { type ExtendedFieldMeta, sanitizePartialRecordPatch } from "./tableContract";
import type { GridCellCoord } from "./tableGridHelpers";

export interface SignalRW<T> {
  (): T;
  set(v: T): void;
  update(fn: (prev: T) => T): void;
}

export type PatchRecordSafelyFn = (
  tableId: string,
  recordId: string,
  payload: {
    cells?: TableRecord["cells"];
    body_markdown?: string;
    expected_version?: number;
  },
  rollbackSnapshot?: TableRecord,
) => Promise<TableRecord | null>;

export interface TableRowDrawerDeps {
  activeTable: () => TableSchema | null;
  activeTableId: () => string | null;
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  records: SignalRW<TableRecord[]>;
  recordsTotal: SignalRW<number>;
  editingCell: SignalRW<GridCellCoord | null>;
  editSeedText: SignalRW<string | null>;
  tableSelection: SignalRW<DataTableSelection | null>;
  selectedRowIndex: SignalRW<number | null>;
  drawerRecord: SignalRW<TableRecord | null>;
  drawerDraftCells: SignalRW<TableRecord["cells"]>;
  drawerSaving: SignalRW<boolean>;
  drawerLiveSyncing: SignalRW<boolean>;
  drawerComposing: () => boolean;
  rowEditorSession: RichEditorSession;
  patchRecordSafely: PatchRecordSafelyFn;
}

export function createTableRowDrawerActions(deps: TableRowDrawerDeps) {
  const zh = () => resolvedLocale() === "zh-CN";

  let liveSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingLiveSync: {
    tableId: string;
    recordId: string;
    cells: TableRecord["cells"];
    expectedVersion?: number;
  } | null = null;
  let drawerInitialCells: TableRecord["cells"] = {};
  let drawerInitialBody = "";
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearLiveSyncTimer = () => {
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
  };

  const dispose = () => {
    clearLiveSyncTimer();
    pendingLiveSync = null;
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
  };

  const openRowDrawer = (record: TableRecord) => {
    deps.editingCell.set(null);
    deps.editSeedText.set(null);
    pendingLiveSync = null;
    clearLiveSyncTimer();
    deps.drawerRecord.set(record);
    deps.drawerDraftCells.set({ ...record.cells });
    drawerInitialCells = { ...record.cells };
    drawerInitialBody = record.body_markdown ?? "";
    deps.rowEditorSession.setContent(drawerInitialBody, "markdown");
  };

  const flushPendingDrawerChanges = () => {
    const tbl = deps.activeTable();
    const rec = deps.drawerRecord();
    clearLiveSyncTimer();
    const pending = pendingLiveSync;
    pendingLiveSync = null;

    if (!tbl || !rec) return;
    const currentBody = deps.rowEditorSession.getMarkdown();
    const bodyDirty = currentBody !== drawerInitialBody;
    const dirtyCells = pending
      ? pending.cells
      : sanitizePartialRecordPatch(
          deps.drawerDraftCells(),
          tbl.fields,
          deps.fieldMetaByKey(),
          drawerInitialCells,
        );
    if (Object.keys(dirtyCells).length === 0 && !bodyDirty) return;

    const targetTableId = pending?.tableId ?? tbl.id;
    const targetRecId = pending?.recordId ?? rec.id;
    const expectedVersion = pending?.expectedVersion ?? rec.version;

    // Optimistically reflect body_markdown locally too
    if (bodyDirty && deps.activeTableId() === targetTableId) {
      const optimisticCells = { ...deps.drawerDraftCells() };
      deps.records.update((list) =>
        list.map((r) =>
          r.id === targetRecId ? { ...r, cells: optimisticCells, body_markdown: currentBody } : r,
        ),
      );
    }

    deps.drawerLiveSyncing.set(true);
    void deps
      .patchRecordSafely(
        targetTableId,
        targetRecId,
        {
          cells: dirtyCells,
          ...(bodyDirty ? { body_markdown: currentBody } : {}),
          ...(typeof expectedVersion === "number" ? { expected_version: expectedVersion } : {}),
        },
        rec,
      )
      .finally(() => {
        deps.drawerLiveSyncing.set(false);
      });
  };

  const closeRowDrawer = () => {
    flushPendingDrawerChanges();
    deps.drawerRecord.set(null);
  };

  const handleDrawerLiveCellChange = (fieldKey: string, val: TableCellValue) => {
    const tbl = deps.activeTable();
    const rec = deps.drawerRecord();
    if (!tbl || !rec) return;

    const prevSnapshot = { ...rec, cells: { ...rec.cells } };
    const nextCells: TableRecord["cells"] = {
      ...deps.drawerDraftCells(),
      [fieldKey]: val as TableRecord["cells"][string],
    };
    deps.drawerDraftCells.set(nextCells);
    deps.records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    deps.drawerRecord.set({ ...rec, cells: nextCells });

    clearLiveSyncTimer();
    deps.drawerLiveSyncing.set(true);
    const prevPendingForRec =
      pendingLiveSync && pendingLiveSync.tableId === tbl.id && pendingLiveSync.recordId === rec.id
        ? pendingLiveSync.cells
        : {};
    pendingLiveSync = {
      tableId: tbl.id,
      recordId: rec.id,
      cells: {
        ...prevPendingForRec,
        [fieldKey]: val as TableRecord["cells"][string],
      },
      expectedVersion: rec.version,
    };

    liveSyncTimer = setTimeout(() => {
      liveSyncTimer = null;
      const job = pendingLiveSync;
      pendingLiveSync = null;
      if (!job) {
        deps.drawerLiveSyncing.set(false);
        return;
      }
      void deps
        .patchRecordSafely(
          job.tableId,
          job.recordId,
          {
            cells: job.cells,
            ...(typeof job.expectedVersion === "number"
              ? { expected_version: job.expectedVersion }
              : {}),
          },
          prevSnapshot,
        )
        .then((updated) => {
          if (updated && deps.drawerRecord()?.id === updated.id) {
            drawerInitialCells = { ...updated.cells };
          }
        })
        .finally(() => {
          deps.drawerLiveSyncing.set(false);
        });
    }, 320);
  };

  const handleSaveRowDrawer = async () => {
    const tbl = deps.activeTable();
    const rec = deps.drawerRecord();
    if (!tbl || !rec || deps.drawerComposing()) return;
    clearLiveSyncTimer();
    const pending = pendingLiveSync;
    pendingLiveSync = null;
    deps.drawerSaving.set(true);
    const dirtyCells = sanitizePartialRecordPatch(
      { ...(pending?.cells ?? {}), ...deps.drawerDraftCells() },
      tbl.fields,
      deps.fieldMetaByKey(),
      drawerInitialCells,
    );
    const nextBody = deps.rowEditorSession.getMarkdown();

    try {
      const updated = await deps.patchRecordSafely(
        tbl.id,
        rec.id,
        {
          cells: dirtyCells,
          body_markdown: nextBody,
          ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
        },
        rec,
      );
      if (updated) {
        drawerInitialCells = { ...updated.cells };
        drawerInitialBody = updated.body_markdown ?? nextBody;
        deps.drawerRecord.set(null);
      }
    } finally {
      deps.drawerSaving.set(false);
    }
  };

  const handleDeleteDrawerRecord = () => {
    const tbl = deps.activeTable();
    const rec = deps.drawerRecord();
    if (!tbl || !rec) return;
    clearLiveSyncTimer();
    pendingLiveSync = null;

    const deletedTableId = tbl.id;
    const deletedTableName = tbl.name;
    const snapshot = { ...rec };
    const prevIdx = deps.records().findIndex((r) => r.id === rec.id);
    animateLayout(160);
    deps.records.update((list) => list.filter((r) => r.id !== rec.id));
    deps.recordsTotal.update((n) => Math.max(0, n - 1));
    deps.drawerRecord.set(null);
    deps.tableSelection.set(null);
    deps.selectedRowIndex.set(null);

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteTableRecord(deletedTableId, snapshot.id).catch((err) => {
        pushToast({
          title: err instanceof Error ? err.message : zh() ? "删除失败" : "Delete failed",
          severity: "danger",
        });
        if (deps.activeTableId() === deletedTableId) {
          deps.records.update((list) => {
            if (list.some((r) => r.id === snapshot.id)) return list;
            const next = [...list];
            const idx = prevIdx >= 0 && prevIdx <= next.length ? prevIdx : 0;
            next.splice(idx, 0, snapshot);
            return next;
          });
          deps.recordsTotal.update((n) => n + 1);
        }
      });
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(t("tables.deletedToast", { title: getRecordTitle(snapshot, tbl.fields) }), () => {
      const pending = pendingDeleteTimers.get(snapshot.id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(snapshot.id);
      }
      // Strictly bound to deletedTableId so undo NEVER inserts into another table
      if (deps.activeTableId() === deletedTableId) {
        animateLayout(160);
        deps.records.update((list) => {
          if (list.some((r) => r.id === snapshot.id)) return list;
          const next = [...list];
          const idx = prevIdx >= 0 && prevIdx <= next.length ? prevIdx : 0;
          next.splice(idx, 0, snapshot);
          return next;
        });
        deps.recordsTotal.update((n) => n + 1);
      } else {
        pushToast({
          title: zh()
            ? `已恢复「${deletedTableName}」中的记录`
            : `Restored record in "${deletedTableName}"`,
          severity: "neutral",
        });
      }
    });
  };

  return {
    dispose,
    openRowDrawer,
    flushPendingDrawerChanges,
    closeRowDrawer,
    handleDrawerLiveCellChange,
    handleSaveRowDrawer,
    handleDeleteDrawerRecord,
  };
}
