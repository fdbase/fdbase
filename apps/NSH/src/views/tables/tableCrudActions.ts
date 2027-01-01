/**
 * tableCrudActions — Debounced column resize persistence, record creation,
 * Kanban card moves, inline quick-save, and table create/rename/delete handlers
 * extracted from `TableCanvas`.
 */
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { animateLayout } from "../../ui";
import { getTableStarterPresets, type TableStarterPreset } from "../workspace/workspaceData";
import {
  buildInlineNewRowCells,
  parseInlineCellInput,
  rawCellToEditableText,
} from "./tableGridHelpers";
import type { PatchRecordSafelyFn, SignalRW } from "./tableRowDrawerActions";

export interface TableCrudActionsDeps {
  activeTable: () => TableSchema | null;
  activeTableId: SignalRW<string | null>;
  tables: SignalRW<TableSchema[]>;
  records: SignalRW<TableRecord[]>;
  recordsTotal: SignalRW<number>;
  columnWidths: SignalRW<Record<string, number>>;
  selectedGridRecord: () => TableRecord | null;
  activeInlineField: () => TableField | null;
  inlineCreatingRow: SignalRW<boolean>;
  inlineSaving: SignalRW<boolean>;
  inlineEditValue: SignalRW<string>;
  inlineBoolValue: SignalRW<boolean>;
  createTableOpen: SignalRW<boolean>;
  createTableName: SignalRW<string>;
  createTablePreset: () => TableStarterPreset["key"];
  createTableError: SignalRW<string | null>;
  creatingTable: SignalRW<boolean>;
  createRecOpen: SignalRW<boolean>;
  createRecTitle: SignalRW<string>;
  createRecStatus: SignalRW<string>;
  createRecError: SignalRW<string | null>;
  creatingRec: SignalRW<boolean>;
  renameTableOpen: SignalRW<boolean>;
  renameTableName: SignalRW<string>;
  renameTableError: SignalRW<string | null>;
  renamingTable: SignalRW<boolean>;
  deleteTableTarget: SignalRW<TableSchema | null>;
  deletingTable: SignalRW<boolean>;
  selectTable: (table: TableSchema, notifyParent?: boolean) => void;
  patchRecordSafely: PatchRecordSafelyFn;
  onRecordsCached: (spaceId: string, tableId: string, records: TableRecord[], total: number) => void;
  onTableDeletedFromCache: (spaceId: string, tableId: string) => void;
}

export function createTableCrudActions(deps: TableCrudActionsDeps) {
  const resizeDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const dispose = () => {
    for (const timer of resizeDebounceTimers.values()) clearTimeout(timer);
    resizeDebounceTimers.clear();
  };

  /* ── Debounced Column Resize Persistence ───────────────────────────── */

  const handleColumnResize = (key: string, width: number) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const clamped = Math.max(100, Math.min(520, Math.round(width)));
    const cacheKey = `${tbl.id}:${key}`;
    const prevWidth = deps.columnWidths()[cacheKey];
    deps.columnWidths.update((prev) => ({ ...prev, [cacheKey]: clamped }));

    const field = tbl.fields.find((f) => f.key === key);
    if (!field?.id) return;

    const existingTimer = resizeDebounceTimers.get(cacheKey);
    if (existingTimer) clearTimeout(existingTimer);
    const tableId = tbl.id;
    const fieldId = field.id;
    resizeDebounceTimers.set(
      cacheKey,
      setTimeout(() => {
        resizeDebounceTimers.delete(cacheKey);
        void apiClient.updateTableField(tableId, fieldId, { width_px: clamped }).catch((err) => {
          deps.columnWidths.update((prev) => {
            const next = { ...prev };
            if (prevWidth !== undefined) next[cacheKey] = prevWidth;
            else delete next[cacheKey];
            return next;
          });
          pushToast({
            title: err instanceof Error ? err.message : t("common.updateFailed"),
            severity: "danger",
          });
        });
      }, 350),
    );
  };

  /* ── Record Creation & Kanban / Calendar Mutations ─────────────────── */

  const handleCreateQuickRecordWithCells = async (
    cells: Record<string, TableCellValue>,
  ): Promise<boolean> => {
    const tbl = deps.activeTable();
    if (!tbl) return false;
    try {
      const created = await apiClient.createTableRecord(tbl.id, {
        data: cells as Record<string, unknown>,
        body_markdown: "",
      });
      animateLayout(150);
      deps.records.update((list) => [...list, created]);
      deps.recordsTotal.update((n) => n + 1);
      deps.onRecordsCached(activeSpaceId(), tbl.id, deps.records(), deps.recordsTotal());
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.createRecordFailed"),
        severity: "danger",
      });
      return false;
    }
  };

  const handleCreateInlineRow = async (primaryValue: string): Promise<boolean> => {
    const tbl = deps.activeTable();
    if (!tbl) return false;
    const { cells, primaryField } = buildInlineNewRowCells(tbl.fields, primaryValue);
    if (!primaryField || Object.keys(cells).length === 0) return false;
    deps.inlineCreatingRow.set(true);
    try {
      return await handleCreateQuickRecordWithCells(cells);
    } finally {
      deps.inlineCreatingRow.set(false);
    }
  };

  const handleKanbanMoveCard = async (
    rec: TableRecord,
    groupFieldKey: string,
    nextValue: string,
  ) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const prevSnapshot = { ...rec, cells: { ...rec.cells } };
    const nextCells = { ...rec.cells, [groupFieldKey]: nextValue };
    animateLayout(160);
    deps.records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    await deps.patchRecordSafely(
      tbl.id,
      rec.id,
      {
        cells: { [groupFieldKey]: nextValue },
        ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
      },
      prevSnapshot,
    );
  };

  const handleInlineSaveCellValue = async (field: TableField, nextVal: TableCellValue) => {
    const tbl = deps.activeTable();
    const rec = deps.selectedGridRecord();
    if (!tbl || !rec) return;
    deps.inlineSaving.set(true);
    try {
      const updated = await deps.patchRecordSafely(
        tbl.id,
        rec.id,
        {
          cells: {
            [field.key]: nextVal as TableRecord["cells"][string],
          },
          ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
        },
        rec,
      );
      if (updated) {
        deps.inlineEditValue.set(rawCellToEditableText(updated.cells[field.key]));
        deps.inlineBoolValue.set(Boolean(updated.cells[field.key]));
      }
    } finally {
      deps.inlineSaving.set(false);
    }
  };

  const handleInlineQuickSave = async () => {
    const field = deps.activeInlineField();
    if (!field) return;
    const parsed = parseInlineCellInput(field, deps.inlineEditValue());
    await handleInlineSaveCellValue(field, parsed);
  };

  /* ── Table CRUD ────────────────────────────────────────────────────── */

  const handleCreateTable = async () => {
    const name = deps.createTableName().trim();
    if (!name) {
      deps.createTableError.set(t("tables.enterTableName"));
      return;
    }
    deps.creatingTable.set(true);
    deps.createTableError.set(null);
    const starterPresets = getTableStarterPresets();
    const preset =
      starterPresets.find((p) => p.key === deps.createTablePreset()) ?? starterPresets[0];
    try {
      const created = await apiClient.createTable(activeSpaceId(), {
        name,
        fields: preset.fields,
      });
      animateLayout(160);
      deps.tables.update((list) => [created, ...list]);
      deps.createTableOpen.set(false);
      deps.createTableName.set("");
      deps.selectTable(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.createTableFailed");
      deps.createTableError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      deps.creatingTable.set(false);
    }
  };

  const handleCreateRecord = async () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const titleVal = deps.createRecTitle().trim();
    if (!titleVal) {
      deps.createRecError.set(t("tables.enterContent"));
      return;
    }
    deps.creatingRec.set(true);
    deps.createRecError.set(null);
    const primaryField = tbl.fields.find((f) => f.type === "text") ?? tbl.fields[0];
    const selectField = tbl.fields.find((f) => f.type === "select");
    const cells: TableRecord["cells"] = {};
    if (primaryField) cells[primaryField.key] = titleVal;
    if (selectField && deps.createRecStatus().trim()) {
      cells[selectField.key] = deps.createRecStatus().trim();
    }
    try {
      const created = await apiClient.createTableRecord(tbl.id, {
        data: cells as Record<string, unknown>,
        body_markdown: "",
      });
      animateLayout(160);
      deps.records.update((list) => [created, ...list]);
      deps.recordsTotal.update((n) => n + 1);
      deps.createRecOpen.set(false);
      deps.createRecTitle.set("");
      deps.createRecStatus.set("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.createRecordFailed");
      deps.createRecError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      deps.creatingRec.set(false);
    }
  };

  const handleRenameTable = async () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const name = deps.renameTableName().trim();
    if (!name) {
      deps.renameTableError.set(t("tables.enterTableName"));
      return;
    }
    deps.renamingTable.set(true);
    deps.renameTableError.set(null);
    try {
      const updated = await apiClient.updateTable(tbl.id, { name });
      deps.tables.update((list) =>
        list.map((tb) =>
          tb.id === tbl.id
            ? { ...tb, name: updated.name || name, updated_at: updated.updated_at || tb.updated_at }
            : tb,
        ),
      );
      deps.renameTableOpen.set(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.renameTableFailed");
      deps.renameTableError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      deps.renamingTable.set(false);
    }
  };

  const handleDeleteTable = async () => {
    const target = deps.deleteTableTarget();
    if (!target) return;
    deps.deletingTable.set(true);
    try {
      await apiClient.deleteTable(target.id);
      deps.onTableDeletedFromCache(activeSpaceId(), target.id);
      deps.deleteTableTarget.set(null);
      animateLayout(160);
      const remaining = deps.tables().filter((tb) => tb.id !== target.id);
      deps.tables.set(remaining);
      pushToast({
        title: t("tables.tableDeletedToast", { name: target.name }),
        severity: "neutral",
      });
      if (remaining[0]) {
        deps.selectTable(remaining[0]);
      } else {
        deps.activeTableId.set(null);
        deps.records.set([]);
        deps.recordsTotal.set(0);
      }
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.deleteTableFailed"),
        severity: "danger",
      });
    } finally {
      deps.deletingTable.set(false);
    }
  };

  return {
    dispose,
    handleColumnResize,
    handleCreateQuickRecordWithCells,
    handleCreateInlineRow,
    handleKanbanMoveCard,
    handleInlineSaveCellValue,
    handleInlineQuickSave,
    handleCreateTable,
    handleCreateRecord,
    handleRenameTable,
    handleDeleteTable,
  };
}
