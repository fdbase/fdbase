/**
 * tableGridInteraction — Grid cell focus, inline cell editing, keyboard navigation
 * (with CJK IME guards), and TSV clipboard copy/paste handlers extracted from `TableCanvas`.
 */
import { Clipboard, type KeyEvent } from "nsh";
import type { DataTableRef, DataTableSelection } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { animateLayout } from "../../ui";
import {
  type ExtendedFieldMeta,
  isReadOnlyFieldKind,
  resolveExtendedFieldKind,
} from "./tableContract";
import {
  computeTsvPastePatches,
  type GridCellRange,
  parseTsvClipboard,
  serializeCellsToTsv,
} from "./TableGridCellEditor";
import {
  clampCellCoord,
  type GridCellCoord,
  isPrintableDirectTypeKey,
  moveGridCellFocus,
  rawCellToEditableText,
  shouldIgnoreKeyForIme,
} from "./tableGridHelpers";
import type { PatchRecordSafelyFn, SignalRW } from "./tableRowDrawerActions";

export interface TableGridInteractionDeps {
  activeTable: () => TableSchema | null;
  visibleRecords: () => TableRecord[];
  visibleFields: () => TableField[];
  selectedGridRecord: () => TableRecord | null;
  activeInlineField: () => TableField | null;
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  records: SignalRW<TableRecord[]>;
  selectedRowIndex: SignalRW<number | null>;
  inlineBarOpen: SignalRW<boolean>;
  inlineFieldKey: SignalRW<string>;
  inlineEditValue: SignalRW<string>;
  inlineBoolValue: SignalRW<boolean>;
  focusedCell: SignalRW<GridCellCoord | null>;
  selectionRange: SignalRW<GridCellRange | null>;
  editingCell: SignalRW<GridCellCoord | null>;
  editSeedText: SignalRW<string | null>;
  tableSelection: SignalRW<DataTableSelection | null>;
  gridImeComposing: () => boolean;
  getDataTableRef: () => DataTableRef | null;
  patchRecordSafely: PatchRecordSafelyFn;
}

export function createTableGridInteraction(deps: TableGridInteractionDeps) {
  const zh = () => resolvedLocale() === "zh-CN";

  const syncInlineEditor = (rec: TableRecord, field: TableField | null) => {
    if (!field) return;
    deps.inlineFieldKey.set(field.key);
    const raw = rec.cells[field.key];
    deps.inlineEditValue.set(rawCellToEditableText(raw));
    deps.inlineBoolValue.set(Boolean(raw));
  };

  const selectGridRowForEdit = (rowIndex: number, preferredFieldKey?: string, openBar = false) => {
    const target = deps.visibleRecords()[rowIndex];
    const tbl = deps.activeTable();
    if (!target || !tbl) return;
    deps.selectedRowIndex.set(rowIndex);
    if (openBar) {
      if (!deps.inlineBarOpen()) animateLayout(150);
      deps.inlineBarOpen.set(true);
    }
    const field =
      (preferredFieldKey ? tbl.fields.find((f) => f.key === preferredFieldKey) : null) ??
      deps.activeInlineField() ??
      tbl.fields[0] ??
      null;
    syncInlineEditor(target, field);
  };

  const focusGridCell = (row: number, col: number, extendRange = false) => {
    const rows = deps.visibleRecords();
    const fields = deps.visibleFields();
    const clamped = clampCellCoord({ row, col }, rows.length, fields.length);
    if (!clamped) return;
    if (extendRange) {
      const anchor = deps.selectionRange()?.start ?? deps.focusedCell() ?? clamped;
      deps.selectionRange.set({ start: anchor, end: clamped });
    } else {
      deps.selectionRange.set({ start: clamped, end: clamped });
    }
    deps.focusedCell.set(clamped);
    deps.tableSelection.set({ row: clamped.row, column: clamped.col });
    const field = fields[clamped.col];
    selectGridRowForEdit(clamped.row, field?.key, false);
  };

  const handleGridSaveCell = async (
    rec: TableRecord,
    field: TableField,
    nextVal: TableCellValue,
  ) => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const prevSnapshot = { ...rec, cells: { ...rec.cells } };
    const nextCells: TableRecord["cells"] = {
      ...rec.cells,
      [field.key]: nextVal as TableRecord["cells"][string],
    };
    deps.records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    if (deps.selectedGridRecord()?.id === rec.id && deps.activeInlineField()?.key === field.key) {
      deps.inlineEditValue.set(rawCellToEditableText(nextVal));
      deps.inlineBoolValue.set(Boolean(nextVal));
    }
    await deps.patchRecordSafely(
      tbl.id,
      rec.id,
      {
        cells: { [field.key]: nextVal as TableRecord["cells"][string] },
        ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
      },
      prevSnapshot,
    );
  };

  const startInlineCellEdit = (row: number, col: number, seedText: string | null = null) => {
    const rows = deps.visibleRecords();
    const fields = deps.visibleFields();
    const clamped = clampCellCoord({ row, col }, rows.length, fields.length);
    if (!clamped) return;
    const rec = rows[clamped.row];
    const field = fields[clamped.col];
    if (!rec || !field) return;
    focusGridCell(clamped.row, clamped.col);
    const kind = resolveExtendedFieldKind(field, deps.fieldMetaByKey()[field.key]);
    if (isReadOnlyFieldKind(kind)) return;
    if (kind === "boolean") {
      void handleGridSaveCell(rec, field, !Boolean(rec.cells[field.key]));
      return;
    }
    deps.editSeedText.set(seedText);
    deps.editingCell.set(clamped);
  };

  const handleCommitInlineCell = (
    rec: TableRecord,
    field: TableField,
    nextVal: TableCellValue,
    navAfter: "commitDown" | "next" | "prev" | "stay" = "stay",
  ) => {
    const cur = deps.editingCell() ?? deps.focusedCell();
    const kind = resolveExtendedFieldKind(field, deps.fieldMetaByKey()[field.key]);
    // Keep multi-pick popovers open on selection; for select/date/text close cleanly.
    const keepPopoverOpen =
      kind === "multi_select" ||
      kind === "relation" ||
      (kind === "member" && Boolean(deps.fieldMetaByKey()[field.key]?.allowMultipleMembers));
    if (!keepPopoverOpen) {
      deps.editingCell.set(null);
      deps.editSeedText.set(null);
    }

    const prevJson = JSON.stringify(rec.cells[field.key] ?? null);
    const nextJson = JSON.stringify(nextVal ?? null);
    if (prevJson !== nextJson) {
      void handleGridSaveCell(rec, field, nextVal);
    }
    if (!keepPopoverOpen && navAfter !== "stay" && cur) {
      const nextCoord = moveGridCellFocus(
        cur,
        navAfter,
        deps.visibleRecords().length,
        deps.visibleFields().length,
      );
      if (nextCoord) {
        focusGridCell(nextCoord.row, nextCoord.col);
        deps.getDataTableRef()?.select({ row: nextCoord.row, column: nextCoord.col });
      }
      deps.getDataTableRef()?.focus();
    }
  };

  const handleCancelInlineCell = (row: number, col: number) => {
    deps.editingCell.set(null);
    deps.editSeedText.set(null);
    focusGridCell(row, col);
    deps.getDataTableRef()?.focus();
  };

  const handleCopyTsvSelection = async () => {
    const cur = deps.focusedCell();
    if (!cur) return;
    const range = deps.selectionRange() ?? { start: cur, end: cur };
    const tsv = serializeCellsToTsv(deps.visibleRecords(), deps.visibleFields(), range);
    if (!tsv) return;
    try {
      await Clipboard.writeText(tsv);
      pushToast({
        title: zh() ? "已复制单元格区域" : "Copied cells",
        severity: "neutral",
        timeout: 1600,
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "复制失败" : "Copy failed",
        severity: "danger",
      });
    }
  };

  const handlePasteTsvSelection = async () => {
    const tbl = deps.activeTable();
    const cur = deps.focusedCell();
    if (!tbl || !cur) return;
    try {
      const text = await Clipboard.readText();
      if (!text) return;
      const matrix = parseTsvClipboard(text);
      const patches = computeTsvPastePatches(
        deps.visibleRecords(),
        deps.visibleFields(),
        cur,
        matrix,
        deps.fieldMetaByKey(),
      );
      if (patches.length === 0) return;

      const prevById = new Map(deps.records().map((r) => [r.id, { ...r, cells: { ...r.cells } }]));
      const patchMap = new Map(patches.map((p) => [p.recordId, p.cells]));
      deps.records.update((list) =>
        list.map((r) => {
          const nextCells = patchMap.get(r.id);
          return nextCells ? { ...r, cells: nextCells } : r;
        }),
      );
      await Promise.all(
        patches.map((patch) =>
          deps.patchRecordSafely(
            tbl.id,
            patch.recordId,
            {
              cells: patch.deltaCells,
              ...(typeof prevById.get(patch.recordId)?.version === "number"
                ? { expected_version: prevById.get(patch.recordId)!.version }
                : {}),
            },
            prevById.get(patch.recordId),
          ),
        ),
      );
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    }
  };

  const handleGridKeyDown = (e: KeyEvent) => {
    if (shouldIgnoreKeyForIme(e, deps.gridImeComposing())) return;
    if (deps.editingCell()) return;
    const rowCount = deps.visibleRecords().length;
    const colCount = deps.visibleFields().length;
    if (rowCount === 0 || colCount === 0) return;

    const cur = deps.focusedCell();
    if ((e.modifiers.platform || e.modifiers.control) && !e.modifiers.alt) {
      const k = e.key.toLowerCase();
      if (k === "c") {
        void handleCopyTsvSelection();
        return;
      }
      if (k === "v") {
        void handlePasteTsvSelection();
        return;
      }
    }

    if (
      e.key === "ArrowUp" ||
      e.key === "ArrowDown" ||
      e.key === "ArrowLeft" ||
      e.key === "ArrowRight"
    ) {
      const dir =
        e.key === "ArrowUp"
          ? "up"
          : e.key === "ArrowDown"
            ? "down"
            : e.key === "ArrowLeft"
              ? "left"
              : "right";
      const next = moveGridCellFocus(cur, dir, rowCount, colCount);
      if (next) {
        focusGridCell(next.row, next.col, Boolean(e.modifiers.shift));
        deps.getDataTableRef()?.select({ row: next.row, column: next.col });
      }
      return;
    }

    if (e.key === "Tab") {
      const next = moveGridCellFocus(cur, e.modifiers.shift ? "prev" : "next", rowCount, colCount);
      if (next) {
        focusGridCell(next.row, next.col, false);
        deps.getDataTableRef()?.select({ row: next.row, column: next.col });
      }
      return;
    }

    if (e.key === "Escape") {
      deps.focusedCell.set(null);
      deps.selectionRange.set(null);
      deps.tableSelection.set(null);
      return;
    }

    if (e.key === "Enter" || e.key === "F2") {
      const target = cur ?? { row: 0, col: 0 };
      startInlineCellEdit(target.row, target.col, null);
      return;
    }

    if (cur && isPrintableDirectTypeKey(e)) {
      startInlineCellEdit(cur.row, cur.col, e.key);
    }
  };

  return {
    syncInlineEditor,
    selectGridRowForEdit,
    focusGridCell,
    handleGridSaveCell,
    startInlineCellEdit,
    handleCommitInlineCell,
    handleCancelInlineCell,
    handleGridKeyDown,
  };
}
